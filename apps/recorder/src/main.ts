import { writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app, BrowserWindow, Menu, dialog, ipcMain, shell } from 'electron'
import { BrowserManager } from './browser-manager.js'
import { normalizeServerUrl, readConfig, writeConfig, type AppConfig } from './config-store.js'
import { LocalServerManager, isLoopbackUrl } from './local-server.js'

app.commandLine.appendSwitch('ignore-certificate-errors')
if (process.platform === 'linux' && !app.commandLine.hasSwitch('xdg-portal-required-version')) {
  // 部分 Linux Portal 会忽略目录模式。要求最大版本，让 Electron 使用本机文件选择器。
  app.commandLine.appendSwitch('xdg-portal-required-version', '4294967295')
}
app.setName('webxport-recorder')
app.setPath('userData', path.join(app.getPath('appData'), 'webxport-recorder'))
if (process.platform === 'win32') {
  app.setAppUserModelId('com.webxport.recorder')
}

let config: AppConfig = { serverUrl: null, deviceToken: null, deviceName: null }
let mainWindow: BrowserWindow | null = null
let setupWindow: BrowserWindow | null = null
let quitting = false
const localServer = new LocalServerManager()

function navigateConsole(pathname: string): void {
  if (mainWindow === null || mainWindow.isDestroyed()) return
  mainWindow.show()
  mainWindow.focus()
  mainWindow.webContents.send('webxport:navigate', pathname)
}

const browserManager = new BrowserManager({
  getServerUrl: () => config.serverUrl,
  getDeviceToken: () => config.deviceToken,
  getConsoleWindow: () => mainWindow,
  navigateConsole,
})

function createMainWindow(): void {
  if (config.serverUrl === null) {
    openSetupWindow()
    return
  }
  if (mainWindow !== null) {
    mainWindow.show()
    mainWindow.focus()
    return
  }
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    title: 'webxport',
    backgroundColor: '#eef0ea',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })
  const serverOrigin = new URL(config.serverUrl).origin
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(serverOrigin)) {
      event.preventDefault()
      void shell.openExternal(url)
    }
  })
  const screenshot = process.env.WEBXPORT_SCREENSHOT
  if (screenshot !== undefined) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        void mainWindow?.webContents.capturePage().then((image) => {
          writeFileSync(screenshot, image.toPNG())
          app.quit()
        })
      }, 1200)
    })
  }
  mainWindow.on('closed', () => {
    mainWindow = null
  })
  void mainWindow.loadURL(config.serverUrl)
}

function openSetupWindow(): void {
  if (setupWindow !== null) {
    setupWindow.focus()
    return
  }
  setupWindow = new BrowserWindow({
    width: 560,
    height: 430,
    resizable: false,
    title: '连接 webxport',
    backgroundColor: '#eef0ea',
    webPreferences: {
      preload: path.join(__dirname, 'setup-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })
  setupWindow.on('closed', () => {
    setupWindow = null
  })
  void setupWindow.loadFile(path.join(__dirname, 'setup.html'))
}

function registerBrowserIpc(): void {
  ipcMain.handle('webxport:open-browser', async () => browserManager.open())

  ipcMain.handle('browser:state', () => browserManager.state())
  ipcMain.handle('browser:new-tab', async (_event, url: unknown) => {
    if (url !== null && typeof url !== 'string') return { ok: false }
    return await browserManager.newTab(url)
  })
  ipcMain.handle('browser:close-tab', async (_event, id: unknown) => {
    if (typeof id !== 'string') return { ok: false }
    return await browserManager.closeTab(id)
  })
  ipcMain.handle('browser:select-tab', (_event, id: unknown) => {
    if (typeof id !== 'string') return { ok: false }
    return browserManager.selectTab(id)
  })
  ipcMain.handle('browser:navigate', (_event, url: unknown) => {
    if (typeof url !== 'string') return { ok: false, message: 'URL 不合法' }
    return browserManager.navigate(url)
  })
  ipcMain.handle('browser:back', () => {
    browserManager.back()
  })
  ipcMain.handle('browser:forward', () => {
    browserManager.forward()
  })
  ipcMain.handle('browser:reload', () => {
    browserManager.reload()
  })
  ipcMain.handle('browser:toggle-bookmark', (_event, url: unknown) => {
    if (typeof url !== 'string') return { ok: false }
    return browserManager.toggleBookmark(url)
  })
  ipcMain.handle('browser:remove-bookmark', (_event, url: unknown) => {
    if (typeof url !== 'string') return { ok: false }
    return browserManager.removeBookmark(url)
  })
  ipcMain.handle('browser:set-bookmark-sidebar', (_event, open: unknown) => {
    if (typeof open === 'boolean') browserManager.setBookmarkSidebarOpen(open)
  })
  const invalidExtensionRequest = { ok: false, message: '插件操作参数不合法' }
  ipcMain.handle('browser:extension-menu', (event, x: unknown, y: unknown) => {
    if (browserManager.isBrowserChrome(event) && typeof x === 'number' && Number.isSafeInteger(x) &&
      typeof y === 'number' && Number.isSafeInteger(y)) {
      browserManager.showExtensionMenu(x, y)
    }
  })
  ipcMain.handle('browser:extension-install', (event) => (
    browserManager.isBrowserChrome(event) ? browserManager.installExtension() : invalidExtensionRequest
  ))
  ipcMain.handle('browser:extension-remove', (event, id: unknown) => (
    browserManager.isBrowserChrome(event) && typeof id === 'string'
      ? browserManager.removeExtension(id)
      : invalidExtensionRequest
  ))
  ipcMain.handle('browser:extension-open', (event, id: unknown) => (
    browserManager.isBrowserChrome(event) && typeof id === 'string'
      ? browserManager.openExtension(id)
      : invalidExtensionRequest
  ))
  ipcMain.handle('browser:extension-directory', (event) => (
    browserManager.isBrowserChrome(event) ? browserManager.openExtensionDirectory() : invalidExtensionRequest
  ))
  ipcMain.handle('browser:start-recording', async () => browserManager.startRecording())
  ipcMain.handle('browser:stop-recording', async () => browserManager.stopRecording())
  ipcMain.handle('browser:discard-recording', async () => browserManager.discardRecording())
  ipcMain.handle('browser:save-recording', async (_event, raw: unknown) => {
    if (raw === null || typeof raw !== 'object') {
      return { ok: false, message: '保存参数不合法' }
    }
    const input = raw as {
      name?: unknown
      environmentId?: unknown
      newEnvironmentName?: unknown
    }
    if (typeof input.name !== 'string' || typeof input.environmentId !== 'string') {
      return { ok: false, message: '保存参数不合法' }
    }
    if (
      input.newEnvironmentName !== undefined &&
      typeof input.newEnvironmentName !== 'string'
    ) {
      return { ok: false, message: '保存参数不合法' }
    }
    return await browserManager.saveRecording({
      name: input.name,
      environmentId: input.environmentId,
      newEnvironmentName: input.newEnvironmentName ?? '',
    })
  })
  ipcMain.handle('browser:open-workbench', () => {
    browserManager.openWorkbench()
  })
}

function registerIpc(): void {
  registerBrowserIpc()

  ipcMain.handle('webxport:status', () => ({
    connected: config.serverUrl !== null && config.deviceToken !== null,
    serverUrl: config.serverUrl,
    deviceName: config.deviceName,
  }))

  ipcMain.handle('webxport:pair', async (_event, raw: unknown) => {
    if (typeof raw !== 'string' || raw.trim() === '') {
      return { ok: false, message: '配对令牌为空' }
    }
    if (config.serverUrl === null) {
      return { ok: false, message: '还没有配置服务器地址' }
    }
    try {
      const response = await fetch(`${config.serverUrl}/api/desktop/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: raw.trim(), deviceName: os.hostname() }),
      })
      const text = await response.text()
      if (!response.ok) {
        let message = `配对失败（HTTP ${response.status}）`
        try {
          const parsed = JSON.parse(text) as { error?: { message?: string } }
          if (typeof parsed.error?.message === 'string') message = parsed.error.message
        } catch {
          // 保留默认错误
        }
        return { ok: false, message }
      }
      const parsed = JSON.parse(text) as {
        deviceToken?: unknown
        deviceName?: unknown
      }
      if (typeof parsed.deviceToken !== 'string') {
        return { ok: false, message: '服务器返回的配对结果不合法' }
      }
      const deviceName =
        typeof parsed.deviceName === 'string' ? parsed.deviceName : os.hostname()
      config = { ...config, deviceToken: parsed.deviceToken, deviceName }
      writeConfig(config)
      return { ok: true, deviceName }
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : '无法连接服务器',
      }
    }
  })

  ipcMain.handle('webxport:open-server-setup', () => {
    openSetupWindow()
  })

  ipcMain.handle('webxport:initial-credentials', (event) => {
    if (config.serverUrl === null) return null
    const senderUrl = event.senderFrame?.url
    if (typeof senderUrl !== 'string' || !senderUrl.startsWith(new URL(config.serverUrl).origin)) {
      return null
    }
    return localServer.getInitialCredentials()
  })

  ipcMain.handle('webxport:clear-initial-credentials', () => {
    localServer.clearInitialCredentials()
  })

  ipcMain.handle('setup:current', () => config.serverUrl)
  ipcMain.handle('setup:has-bundled-server', () => localServer.hasBundledServer())
  ipcMain.handle('setup:save', async (_event, raw: unknown) => {
    if (typeof raw !== 'string') {
      return { ok: false, message: '请输入服务器地址' }
    }
    try {
      const serverUrl = normalizeServerUrl(raw)
      if (isLoopbackUrl(serverUrl)) {
        await localServer.ensureRunning(serverUrl, { allowFallbackPort: false })
      } else {
        await localServer.stop()
      }
      if (config.serverUrl !== serverUrl) {
        config = { serverUrl, deviceToken: null, deviceName: null }
      } else {
        config = { ...config, serverUrl }
      }
      writeConfig(config)
      setupWindow?.close()
      const previous = mainWindow
      mainWindow = null
      previous?.destroy()
      createMainWindow()
      return { ok: true }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '地址不合法' }
    }
  })
  ipcMain.handle('setup:cancel', () => {
    setupWindow?.close()
    if (mainWindow === null && config.serverUrl === null) {
      app.quit()
    }
  })
}

function buildMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: '服务器设置…', click: () => openSetupWindow() },
        {
          label: '打开浏览器',
          accelerator: 'CmdOrCtrl+Shift+B',
          click: () => {
            void browserManager.open()
          },
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { label: '插件', submenu: browserManager.extensionMenuItems() },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

async function startConsole(): Promise<void> {
  if (config.serverUrl !== null && !isLoopbackUrl(config.serverUrl)) {
    createMainWindow()
    return
  }
  const targetUrl = config.serverUrl ?? 'http://127.0.0.1:8787'
  const allowFallbackPort = config.serverUrl === null
  try {
    const started = await localServer.ensureRunning(targetUrl, { allowFallbackPort })
    if (started !== null) {
      if (config.serverUrl !== started.serverUrl) {
        config = { ...config, serverUrl: started.serverUrl }
        writeConfig(config)
      }
      createMainWindow()
      return
    }
    openSetupWindow()
  } catch (error) {
    dialog.showErrorBox(
      'WebXport 本地服务启动失败',
      error instanceof Error ? error.message : String(error),
    )
    openSetupWindow()
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow !== null) {
      mainWindow.show()
      mainWindow.focus()
    } else if (setupWindow !== null) {
      setupWindow.show()
      setupWindow.focus()
    }
  })

  app.whenReady().then(() => {
    config = readConfig()
    registerIpc()
    buildMenu()
    void startConsole()
  })

  app.on('activate', () => {
    if (mainWindow === null && setupWindow === null) {
      void startConsole()
    }
  })

  app.on('before-quit', (event) => {
    if (quitting || !localServer.hasManagedChild()) return
    event.preventDefault()
    quitting = true
    void localServer.stop().finally(() => {
      app.quit()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
