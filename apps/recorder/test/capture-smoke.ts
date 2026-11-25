import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import { app, BrowserWindow } from 'electron'
import { CaptureSession } from '../src/capture.js'
import { ExchangeUploader, type ExchangePayload } from '../src/uploader.js'

const received: ExchangePayload[] = []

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

async function main(): Promise<void> {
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
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(PAGE)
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
      response.writeHead(302, { Location: '/api/one' })
      response.end()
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
  await sleep(1200)
  await capture.stop()
  await waitFor(() => received.length >= 4, 3000)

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
    console.log('capture ok', received.map((item) => `${item.type} ${item.method} ${item.url} ${item.status}`))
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
