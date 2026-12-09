const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const NAME = 'Extension Smoke Test'
const activeTab = (state) => state.tabs.find((tab) => tab.active)

async function until(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await check()
    if (value) return value
    await delay(50)
  }
  assert.fail(`Timed out: ${check}`)
}

function runInNewProcesses() {
  const root = mkdtempSync(join(tmpdir(), 'webxport-extensions-smoke-'))
  const source = join(root, 'unpacked')
  mkdirSync(source)
  writeFileSync(join(source, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: NAME,
    version: '1.0',
    action: { default_popup: 'popup.html' },
    content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['content.js'] }],
  }))
  writeFileSync(join(source, 'popup.html'), '<title>Plugin page</title><h1>Plugin page</h1>')
  writeFileSync(join(source, 'content.js'), 'document.documentElement.dataset.pluginSmoke = "loaded"')
  try {
    for (const phase of ['install', 'remove', 'verify']) {
      const result = spawnSync(require('electron'), [__filename, root, phase], {
        stdio: 'inherit',
        timeout: 30000,
        killSignal: 'SIGKILL',
      })
      if (result.error) throw result.error
      assert.equal(result.status, 0, `${phase} process exited with ${result.status ?? result.signal}`)
    }
    console.log('EXTENSIONS SMOKE PASSED')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function exercise({ app, BrowserWindow, dialog, Menu, session, shell, WebContentsView }) {
  const [, , root, phase] = process.argv
  const userData = join(root, 'webxport-recorder')
  const directory = join(userData, 'extensions')
  let selected = join(root, 'unpacked')
  let confirmRemoval = false
  let openedDirectory = null
  let toolbarMenu = null
  app.setPath('appData', root)
  dialog.showOpenDialog = async (_window, options) => {
    assert.deepEqual(options.properties, ['openDirectory'])
    return { canceled: false, filePaths: [selected] }
  }
  dialog.showMessageBox = async () => ({ response: confirmRemoval ? 1 : 0 })
  shell.openPath = async (opened) => { openedDirectory = opened; return '' }
  Menu.prototype.popup = function () { toolbarMenu = this }

  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end('<title>Test site</title>')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/`
  mkdirSync(userData, { recursive: true })
  writeFileSync(join(userData, 'config.json'), JSON.stringify({ serverUrl: url }))
  require('../dist/main.cjs')
  await app.whenReady()
  const appMenu = await until(() => Menu.getApplicationMenu()?.items.find((item) => item.label === '插件')?.submenu)
  appMenu.items.find((item) => item.label === '管理插件').click()

  const browser = await until(() => BrowserWindow.getAllWindows().find((window) =>
    window.webContents.getURL().endsWith('/browser.html') && !window.webContents.isLoading()))
  const evaluate = (code) => browser.webContents.executeJavaScript(code).catch((error) => {
    throw new Error(`${phase}: ${code}`, { cause: error })
  })
  const click = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`)
  const api = (call) => evaluate(`window.webxportBrowser.${call}`)
  const state = () => api('getState()')
  const selectManager = async () => {
    const tab = (await state()).tabs.find((item) => item.kind === 'extensions')
    assert.equal((await api(`selectTab(${JSON.stringify(tab.id)})`)).ok, true)
  }
  const openWebPage = async () => {
    const existing = new Set(browser.contentView.children)
    assert.equal((await api(`newTab(${JSON.stringify(url)})`)).ok, true)
    return browser.contentView.children.find((view) =>
      view instanceof WebContentsView && !existing.has(view) && view.webContents.getURL() === url).webContents
  }
  const extensionApi = session.fromPartition('persist:webxport-browser').extensions
  await until(async () => activeTab(await state())?.url === 'webxport://extensions')
  await until(() => evaluate('!document.getElementById("extensions-page").hidden'))

  if (phase === 'install') {
    await click('#plugins')
    const menu = await until(() => toolbarMenu)
    assert.deepEqual(menu.items.map((item) => item.label), ['管理插件', '安装插件…', '打开插件目录'])
    menu.items[0].click()
    assert.equal((await state()).tabs.filter((tab) => tab.kind === 'extensions').length, 1)
    menu.items[1].click()
    await until(() => evaluate('document.querySelector(".extensions-row h2")?.textContent'))
    assert.equal(readdirSync(directory).length, 1)
    assert.equal((await api('installExtension()')).ok, false, 'duplicate install was accepted')
    selected = root
    assert.equal((await api('installExtension()')).ok, false, 'invalid source was accepted')
    assert.equal((await api('openExtensionDirectory()')).ok, true)
    assert.equal(openedDirectory, directory)

    await click(`[aria-label="打开 ${NAME}"]`)
    await until(async () => activeTab(await state())?.title === 'Plugin page')
    const plugin = browser.contentView.children.find((view) =>
      view instanceof WebContentsView && view.webContents.getURL().startsWith('chrome-extension:'))
    assert.equal(await plugin.webContents.executeJavaScript('document.querySelector("h1").textContent'), 'Plugin page')
    assert.equal(await plugin.webContents.executeJavaScript('typeof window.webxportBrowser'), 'undefined')
    assert.equal(await (await openWebPage()).executeJavaScript('document.documentElement.dataset.pluginSmoke'), 'loaded')
    assert.equal(session.defaultSession.extensions.getAllExtensions().length, 0)
    assert.equal(extensionApi.getAllExtensions()[0].name, NAME)
  } else if (phase === 'remove') {
    const [installed] = (await state()).extensions.items
    assert.equal(installed.name, NAME)
    assert.equal(await (await openWebPage()).executeJavaScript('document.documentElement.dataset.pluginSmoke'), 'loaded')
    await selectManager()
    const id = JSON.stringify(installed.id)
    assert.equal((await api(`openExtension(${id})`)).ok, true)
    await selectManager()
    assert.equal((await api(`removeExtension(${id})`)).ok, true)
    assert.equal((await state()).extensions.items.length, 1, 'cancel did not preserve the extension')
    confirmRemoval = true
    await click(`[aria-label="移除 ${NAME}"]`)
    await until(async () => (await state()).extensions.items.length === 0)
    await until(async () => !(await state()).tabs.some((tab) => tab.url.startsWith('chrome-extension:')))
    assert.equal(extensionApi.getAllExtensions().length, 0)
    assert.equal(await (await openWebPage()).executeJavaScript('document.documentElement.dataset.pluginSmoke'), undefined)
    assert.ok(existsSync(join(root, 'unpacked', 'manifest.json')))
  } else {
    assert.deepEqual((await state()).extensions.items, [])
    assert.deepEqual(readdirSync(directory), [])
    assert.equal(extensionApi.getAllExtensions().length, 0)
  }
  server.close()
  app.exit(0)
}

if (process.versions.electron) {
  const electron = require('electron')
  exercise(electron).catch((error) => {
    console.error(error)
    electron.app.exit(1)
  })
} else {
  runInNewProcesses()
}
