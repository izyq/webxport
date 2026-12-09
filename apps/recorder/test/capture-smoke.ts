import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, WebContentsView } from 'electron'
import { BrowserManager } from '../src/browser-manager.js'
import { CaptureSession } from '../src/capture.js'
import { ExchangeUploader, type ExchangePayload } from '../src/uploader.js'
import { assertCaptureExtraInfo } from './capture-extra-info.js'

const received: ExchangePayload[] = []
const userData = mkdtempSync(join(tmpdir(), 'webxport-capture-smoke-'))
app.setPath('userData', userData)
app.once('quit', () => rmSync(userData, { recursive: true, force: true }))

const PAGE = `<!doctype html>
<html>
  <head><title>capture-test</title></head>
  <body>
    <script>
      fetch('/api/one')
        .then(() => fetch('/api/two', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Test': 'abc' },
          body: JSON.stringify({ a: 1 }),
        }))
        .then(() => fetch('/redirect'))
        .then(() => { document.title = 'done:' + location.origin })
        .catch((error) => { document.title = 'error:' + error.message })
    </script>
  </body>
</html>`

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) return
    await sleep(100)
  }
}

async function assertNavigationError(base: string, allowRetry: () => void): Promise<void> {
  const manager = new BrowserManager({
    getServerUrl: () => null,
    getDeviceToken: () => null,
    getConsoleWindow: () => null,
    navigateConsole: () => undefined,
  })
  ipcMain.handle('browser:state', () => manager.state())
  ipcMain.handle('browser:reload', () => manager.reload())
  await manager.open()
  const browser = BrowserWindow.getAllWindows().find((window) =>
    window.webContents.getURL().endsWith('/browser.html'),
  )
  assert.ok(browser)
  const view = browser.contentView.children.find((child) =>
    child instanceof WebContentsView && child.webContents !== browser.webContents,
  )
  assert.ok(view instanceof WebContentsView)
  const activeTab = () => manager.state().tabs.find((tab) => tab.active)
  const panelText = (): Promise<string> => browser.webContents.executeJavaScript(`
    document.getElementById('navigation-error').innerText
  `)

  try {
    const url = `${base}/navigation-retry`
    const failed = once(view.webContents, 'did-fail-load')
    manager.navigate(url)
    const [, , code, failedUrl, isMainFrame] = await failed
    assert.equal(isMainFrame, true)
    assert.equal(failedUrl, url)
    assert.equal(code, 'ERR_EMPTY_RESPONSE')
    assert.deepEqual(activeTab()?.navigationError, { url, code })
    assert.match(await panelText(), /ERR_EMPTY_RESPONSE/)

    allowRetry()
    const recovered = once(view.webContents, 'did-navigate')
    await browser.webContents.executeJavaScript(`document.getElementById('navigation-retry').click()`)
    const [, recoveredUrl, status] = await recovered
    assert.equal(recoveredUrl, url)
    assert.equal(status, 200)
    assert.equal(activeTab()?.navigationError, null)

    const failedFrame = once(view.webContents, 'did-fail-load')
    manager.navigate(`${base}/navigation-frame`)
    const [, , frameCode, , mainFrame] = await failedFrame
    assert.equal(frameCode, 'ERR_EMPTY_RESPONSE')
    assert.equal(mainFrame, false)
    assert.equal(activeTab()?.navigationError, null)
    assert.equal(await browser.webContents.executeJavaScript(`document.getElementById('navigation-error').hidden`), true)
  } finally {
    browser.destroy()
    ipcMain.removeHandler('browser:state')
    ipcMain.removeHandler('browser:reload')
  }
}

async function main(): Promise<void> {
  await assertCaptureExtraInfo()
  let retryReady = false
  const wireCookies = new Map<string, string | undefined>()
  const server = createServer((request, response) => {
    if (
      request.method === 'POST' &&
      request.url === '/api/recordings/test-recording/exchanges'
    ) {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          exchanges: ExchangePayload[]
        }
        received.push(...parsed.exchanges)
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end('{"accepted":1}')
      })
      return
    }
    if (request.url === '/') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': ['probe=1; Path=/; HttpOnly', 'first=1; Path=/redirect; HttpOnly', 'last=1; Path=/api/one; HttpOnly'],
      })
      response.end(PAGE)
      return
    }
    if (request.url?.startsWith('/cookie-check?') && request.method === 'POST') {
      wireCookies.set(request.url, request.headers.cookie)
      request.resume()
      response.end('ok')
      return
    }
    if (request.url === '/api/one') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ ok: 1 }))
      return
    }
    if (request.url === '/api/two') {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ ok: 2, body: Buffer.concat(chunks).toString('utf8') }))
      })
      return
    }
    if (request.url === '/redirect') {
      wireCookies.set(request.url, request.headers.cookie)
      response.writeHead(302, { Location: '/api/one' })
      response.end()
      return
    }
    if (request.url === '/navigation-frame') {
      response.writeHead(200, { 'Content-Type': 'text/html' })
      response.end('<iframe src="/navigation-unavailable"></iframe>')
      return
    }
    if (request.url === '/navigation-unavailable' || (request.url === '/navigation-retry' && !retryReady)) {
      response.destroy()
      return
    }
    if (request.url === '/navigation-retry') {
      response.writeHead(200)
      response.end('ok')
      return
    }
    response.writeHead(404)
    response.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port
  const base = `http://127.0.0.1:${port}`

  const window = new BrowserWindow({
    show: false,
    webPreferences: { partition: 'capture-smoke', backgroundThrottling: false },
  })
  await window.loadURL('about:blank')
  console.log('renderer ready')
  const uploader = new ExchangeUploader(base, 'test-device-token', 'test-recording')
  const capture = new CaptureSession(window.webContents, uploader, () => undefined)
  await capture.start()
  console.log('capture started')
  await window.loadURL(`${base}/`)
  console.log('page loaded', window.webContents.getTitle(), window.webContents.getURL())
  for (let i = 0; i < 12; i += 1) {
    await sleep(500)
    console.log('tick', i, JSON.stringify(window.webContents.getTitle()), 'received', received.length)
    if (window.webContents.getTitle().startsWith('done')) break
  }
  await window.webContents.executeJavaScript(`
    (async () => {
      function send(i) {
        return new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', '/cookie-check?i=' + i);
          xhr.onload = resolve;
          xhr.onerror = reject;
          xhr.send('probe');
        });
      }
      for (let i = 0; i < 24; i++) await send(i);
      await Promise.all(Array.from({ length: 24 }, (_, i) => send(24 + i)));
    })();
  `)
  await waitFor(() => received.length >= 52, 4500)
  await capture.stop()

  try {
    const one = received.find((item) => item.method === 'GET' && item.url.endsWith('/api/one'))
    const two = received.find((item) => item.method === 'POST' && item.url.endsWith('/api/two'))
    const document = received.find(
      (item) => item.type === 'Document' && item.url === `${base}/`,
    )
    const redirect = received.find((item) => item.url.endsWith('/redirect'))

    assert.ok(document, '应当捕获 Document 请求')
    assert.ok(one, '应当捕获 GET /api/one')
    assert.ok(two, '应当捕获 POST /api/two')
    assert.ok(redirect, '应当捕获重定向的首跳请求')
    assert.equal(new Map(redirect.requestHeaders).get('cookie'), wireCookies.get('/redirect'))
    assert.match(wireCookies.get('/redirect') ?? '', /first=1/)
    assert.equal(redirect.status, 200)
    assert.equal(received.filter((item) => item.url === `${base}/api/one`).length, 1)
    const cookieChecks = received.filter((item) => item.url.startsWith(`${base}/cookie-check?`))
    assert.equal(cookieChecks.length, 48)
    assert.equal(wireCookies.size, 49)
    for (const exchange of cookieChecks) {
      const url = new URL(exchange.url)
      assert.equal(wireCookies.get(url.pathname + url.search), 'probe=1')
      assert.equal(new Map(exchange.requestHeaders).get('cookie'), 'probe=1', url.search)
    }
    assert.equal(one.status, 200)
    assert.equal(two.status, 200)
    assert.equal(
      two.requestHeaders.find(([name]) => name.toLowerCase() === 'x-test')?.[1],
      'abc',
    )
    assert.equal(two.requestContentType, 'application/json')
    assert.ok(one.responseBodyBase64 !== null, '应当捕获 GET /api/one 的响应体')
    assert.match(
      Buffer.from(one.responseBodyBase64, 'base64').toString('utf8'),
      /\"ok\":1/,
    )
    assert.ok(two.responseBodyBase64 !== null, '应当捕获 POST /api/two 的响应体')
    assert.ok(two.requestBodyBase64 !== null)
    assert.deepEqual(
      JSON.parse(Buffer.from(two.requestBodyBase64, 'base64').toString('utf8')) as unknown,
      { a: 1 },
    )
    console.log('capture ok', received.length, 'requests, 48 Cookie headers matched')
    await assertNavigationError(base, () => { retryReady = true })
  } catch (error) {
    console.error('captured', received)
    throw error
  } finally {
    server.closeAllConnections()
    server.close()
    await once(server, 'close').catch(() => undefined)
  }
}

const timeout = setTimeout(() => {
  console.error('capture smoke timeout')
  app.exit(1)
}, 20_000)

app
  .whenReady()
  .then(main)
  .then(() => {
    clearTimeout(timeout)
    console.log('CAPTURE SMOKE PASSED')
    app.exit(0)
  })
  .catch((error: unknown) => {
    clearTimeout(timeout)
    console.error('CAPTURE SMOKE FAILED', error)
    app.exit(1)
  })
