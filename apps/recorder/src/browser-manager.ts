import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, Menu, WebContentsView, session, shell } from 'electron'
import { readBookmarks, writeBookmarks, type Bookmark } from './bookmark-store.js'
import { CaptureSession, type CaptureSink } from './capture.js'
import { ExtensionStore, type BrowserExtension } from './extension-store.js'
import { RecordingBuffer } from './recording-buffer.js'
import type { ExchangePayload } from './uploader.js'

export const BROWSER_CHROME_HEIGHT = 88
// 与 browser.html 的 .bookmark-sidebar 宽度保持一致，给 WebContentsView 留出侧栏空间。
const BOOKMARK_SIDEBAR_WIDTH = 320
const BOOKMARK_SIDEBAR_FRACTION = 0.5
const PARTITION = 'persist:webxport-browser'
const EXTENSIONS_URL = 'webxport://extensions'
const UPLOAD_BATCH_ITEMS = 20
const UPLOAD_BATCH_BASE64 = 40 * 1024 * 1024
const ERR_ABORTED = -3

interface NavigationError {
  readonly url: string
  readonly code: string
}

interface PageTab {
  readonly kind: 'page'
  readonly id: string
  readonly view: WebContentsView
  readonly extensionHost: string | null
  title: string
  url: string
  loading: boolean
  navigationError: NavigationError | null
}

type BrowserTab = PageTab | { readonly kind: 'extensions'; readonly id: string }

type BrowserResult = { ok: boolean; message?: string }

export interface BrowserRecordingState {
  status: 'idle' | 'recording' | 'stopped' | 'saving'
  count: number
  startedAt: number | null
  environments: { id: string; name: string }[]
  error: string | null
  uploaded: number
  total: number
  truncated: boolean
}

export interface BrowserState {
  tabs: {
    id: string
    kind: BrowserTab['kind']
    title: string
    url: string
    active: boolean
    loading: boolean
    navigationError: NavigationError | null
    canGoBack: boolean
    canGoForward: boolean
  }[]
  activeTabId: string | null
  activeBookmark: { url: string; saved: boolean } | null
  bookmarkSidebar: { open: boolean; bookmarks: readonly Bookmark[] }
  extensions: { items: BrowserExtension[]; error: string | null }
  recording: BrowserRecordingState
  download: { filename: string; state: string } | null
}

export interface BrowserManagerDeps {
  readonly getServerUrl: () => string | null
  readonly getDeviceToken: () => string | null
  readonly getConsoleWindow: () => BrowserWindow | null
  readonly navigateConsole: (path: string) => void
}

const IDLE_RECORDING: BrowserRecordingState = {
  status: 'idle',
  count: 0,
  startedAt: null,
  environments: [],
  error: null,
  uploaded: 0,
  total: 0,
  truncated: false,
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return 'about:blank'
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  if (/^(about|file):/i.test(trimmed)) return trimmed
  return `https://${trimmed}`
}

function isExtensionsUrl(raw: string): boolean {
  return raw.trim().toLowerCase().replace(/\/$/, '') === EXTENSIONS_URL
}

function isExtensionPage(raw: string, host: string): boolean {
  const url = URL.parse(raw)
  return url?.protocol === 'chrome-extension:' && url.host === host
}

function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin
  } catch {
    return false
  }
}

function httpOrigin(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.origin
  } catch {
    return null
  }
}

async function responseError(response: Response): Promise<Error> {
  const text = await response.text()
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } }
    if (typeof parsed.error?.message === 'string') return new Error(parsed.error.message)
  } catch {
    // 保留原始文本
  }
  return new Error(`服务端返回 HTTP ${response.status}：${text.slice(0, 300)}`)
}

/** 管理独立的通用录制浏览器窗口、标签页、缓冲和保存。 */
export class BrowserManager {
  private readonly deps: BrowserManagerDeps
  private window: BrowserWindow | null = null
  private opening: Promise<BrowserResult> | null = null
  private tabs: BrowserTab[] = []
  private activeTabId: string | null = null
  private bookmarks: Bookmark[] = []
  private bookmarkSidebarOpen = false
  private captures = new Map<string, CaptureSession>()
  private buffer: RecordingBuffer | null = null
  private recording: BrowserRecordingState = { ...IDLE_RECORDING }
  private viewsHidden = false
  private download: { filename: string; state: string } | null = null
  private extensions: ExtensionStore | null = null
  private installingExtension = false
  private broadcastTimer: NodeJS.Timeout | null = null

  constructor(deps: BrowserManagerDeps) {
    this.deps = deps
  }

  isOpen(): boolean {
    return this.window !== null && !this.window.isDestroyed()
  }

  async open(): Promise<BrowserResult> {
    if (this.opening !== null) return this.opening
    if (this.isOpen()) {
      this.window?.show()
      this.window?.focus()
      return { ok: true }
    }
    this.opening = this.openWindow().finally(() => { this.opening = null })
    return this.opening
  }

  private async openWindow(): Promise<BrowserResult> {
    await this.configureSession().ready
    this.bookmarks = readBookmarks()
    const window = new BrowserWindow({
      width: 1320,
      height: 880,
      title: 'webxport 浏览器',
      backgroundColor: '#11150f',
      webPreferences: {
        preload: path.join(__dirname, 'browser-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    })
    this.window = window
    window.on('resize', () => {
      this.layout()
    })
    window.on('closed', () => {
      this.dispose()
    })
    try {
      await window.loadFile(path.join(__dirname, 'browser.html'))
      await this.createTab('about:blank', true)
      return { ok: true }
    } catch (error) {
      if (!window.isDestroyed()) window.destroy()
      return { ok: false, message: error instanceof Error ? error.message : '无法打开浏览器' }
    }
  }

  state(): BrowserState {
    const bookmarkTab = this.activeBookmarkTab()
    return {
      tabs: this.tabs.map((tab) => ({
        id: tab.id,
        kind: tab.kind,
        title: tab.kind === 'page' ? tab.title : '插件',
        url: tab.kind === 'page' ? tab.url : EXTENSIONS_URL,
        active: tab.id === this.activeTabId,
        loading: tab.kind === 'page' && tab.loading,
        navigationError: tab.kind === 'page' ? tab.navigationError : null,
        canGoBack: tab.kind === 'page' && !tab.view.webContents.isDestroyed() &&
          tab.view.webContents.navigationHistory.canGoBack(),
        canGoForward: tab.kind === 'page' && !tab.view.webContents.isDestroyed() &&
          tab.view.webContents.navigationHistory.canGoForward(),
      })),
      activeTabId: this.activeTabId,
      activeBookmark: bookmarkTab === null ? null : {
        url: bookmarkTab.url,
        saved: this.bookmarks.some((bookmark) => bookmark.url === bookmarkTab.url),
      },
      bookmarkSidebar: { open: this.bookmarkSidebarOpen, bookmarks: this.bookmarks },
      extensions: { items: this.extensions?.list() ?? [], error: this.extensions?.error ?? null },
      recording: { ...this.recording, environments: [...this.recording.environments] },
      download: this.download,
    }
  }

  async newTab(rawUrl: string | null): Promise<{ ok: boolean }> {
    if (!this.isOpen()) return { ok: false }
    if (rawUrl !== null && isExtensionsUrl(rawUrl)) return this.openExtensions()
    await this.createTab(rawUrl === null ? 'about:blank' : normalizeUrl(rawUrl), true)
    this.broadcast()
    return { ok: true }
  }

  async closeTab(id: string): Promise<{ ok: boolean }> {
    const index = this.tabs.findIndex((tab) => tab.id === id)
    if (index < 0) return { ok: false }
    const tab = this.tabs[index]
    if (tab === undefined) return { ok: false }
    this.tabs.splice(index, 1)
    if (tab.kind === 'page') {
      const capture = this.captures.get(id)
      this.captures.delete(id)
      if (capture !== undefined) void capture.stop().catch(() => undefined)
      if (this.isOpen()) this.window?.contentView.removeChildView(tab.view)
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
    }
    if (this.activeTabId === id) {
      const next = this.tabs[Math.min(index, this.tabs.length - 1)]
      this.activeTabId = next?.id ?? null
      if (next !== undefined) this.activateTab(next)
    }
    if (this.tabs.length === 0) {
      this.window?.close()
      return { ok: true }
    }
    this.broadcast()
    return { ok: true }
  }

  selectTab(id: string): { ok: boolean } {
    const tab = this.tabs.find((item) => item.id === id)
    if (tab === undefined) return { ok: false }
    this.activeTabId = id
    this.activateTab(tab)
    this.broadcast()
    return { ok: true }
  }

  navigate(rawUrl: string): { ok: boolean; message?: string } {
    const tab = this.activeTab()
    if (tab === null) return { ok: false, message: '没有活动标签页' }
    if (isExtensionsUrl(rawUrl)) {
      void this.openExtensions()
      return { ok: true }
    }
    if (tab.kind === 'page' && tab.extensionHost !== null && isExtensionPage(rawUrl, tab.extensionHost)) {
      void tab.view.webContents.loadURL(rawUrl.trim()).catch(() => undefined)
      return { ok: true }
    }
    let url: string
    try {
      url = normalizeUrl(rawUrl)
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'URL 不合法' }
    }
    if (!/^(https?|about|file):/i.test(url)) {
      return { ok: false, message: '只支持 http/https 地址' }
    }
    if (tab.kind === 'extensions' || tab.extensionHost !== null) {
      void this.newTab(url)
    } else {
      void tab.view.webContents.loadURL(url).catch(() => undefined)
    }
    return { ok: true }
  }

  back(): void {
    const tab = this.activeTab()
    const history = tab?.kind === 'page' ? tab.view.webContents.navigationHistory : undefined
    if (history?.canGoBack() === true) history.goBack()
  }

  forward(): void {
    const tab = this.activeTab()
    const history = tab?.kind === 'page' ? tab.view.webContents.navigationHistory : undefined
    if (history?.canGoForward() === true) history.goForward()
  }

  reload(): void {
    const tab = this.activeTab()
    if (tab?.kind !== 'page') return
    const contents = tab.view.webContents
    const failedUrl = tab.navigationError?.url
    if (failedUrl && failedUrl !== contents.getURL()) {
      void contents.loadURL(failedUrl).catch(() => undefined)
    } else {
      contents.reload()
    }
  }

  isBrowserChrome(event: Electron.IpcMainInvokeEvent): boolean {
    return event.sender === this.window?.webContents && event.senderFrame === event.sender.mainFrame &&
      event.senderFrame?.url === pathToFileURL(path.join(__dirname, 'browser.html')).href
  }

  extensionMenuItems(): Electron.MenuItemConstructorOptions[] {
    return [
      { label: '管理插件', click: () => this.runExtensionMenuAction(() => this.openExtensions()) },
      { label: '安装插件…', click: () => this.runExtensionMenuAction(() => this.installExtension()) },
      { label: '打开插件目录', click: () => this.runExtensionMenuAction(() => this.openExtensionDirectory()) },
    ]
  }

  showExtensionMenu(x: number, y: number): void {
    const window = this.window
    if (window === null || window.isDestroyed()) return
    const items = this.extensionMenuItems()
    const installed = this.extensions?.list() ?? []
    if (installed.length > 0) items.push({ type: 'separator' })
    for (const extension of installed) {
      items.push({
        label: extension.name,
        submenu: [
          { label: '打开', enabled: extension.url !== null, click: () => {
            this.runExtensionMenuAction(() => this.openExtension(extension.id))
          } },
          { label: '移除…', click: () => {
            this.runExtensionMenuAction(() => this.removeExtension(extension.id))
          } },
        ],
      })
    }
    Menu.buildFromTemplate(items).popup({ window, x, y })
  }

  async openExtensions(): Promise<BrowserResult> {
    const result = await this.open()
    if (!result.ok) return result
    let tab = this.tabs.find((item) => item.kind === 'extensions')
    if (tab === undefined) {
      tab = { kind: 'extensions', id: randomUUID() }
      this.tabs.push(tab)
    }
    return this.selectTab(tab.id)
  }

  async installExtension(): Promise<BrowserResult> {
    if (this.installingExtension) return { ok: false, message: '正在安装插件，请稍候' }
    this.installingExtension = true
    try {
      return await this.extensionAction(async () => {
        const opened = await this.openExtensions()
        if (!opened.ok || this.window === null) throw new Error(opened.message ?? '无法打开插件管理页')
        const selected = await dialog.showOpenDialog(this.window, {
          title: '选择解压插件目录',
          buttonLabel: '安装',
          properties: ['openDirectory'],
        })
        if (selected.canceled || selected.filePaths[0] === undefined) return
        await this.configureSession().install(selected.filePaths[0])
      })
    } finally {
      this.installingExtension = false
    }
  }

  async removeExtension(id: string): Promise<BrowserResult> {
    return this.extensionAction(async () => {
      const window = this.window
      const store = this.extensions
      const extension = store?.get(id)
      if (store === null || extension === undefined) throw new Error('该插件已移除')
      if (window === null || window.isDestroyed()) return
      const { response } = await dialog.showMessageBox(window, {
        type: 'question',
        message: `移除「${extension.name}」？`,
        detail: '将卸载插件并删除用户插件目录中的安装副本。',
        buttons: ['取消', '移除'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      if (response !== 1) return
      const host = await store.remove(id)
      if (host === undefined) return
      for (const tab of this.tabs.filter((item) => item.kind === 'page' && item.extensionHost === host)) {
        await this.closeTab(tab.id)
      }
    })
  }

  async openExtension(id: string): Promise<BrowserResult> {
    return this.extensionAction(async () => {
      const extension = this.extensions?.get(id)
      if (!extension?.url) throw new Error('此插件没有可打开的页面')
      const host = new URL(extension.url).host
      const tab = this.tabs.find((item) => item.kind === 'page' && item.extensionHost === host)
      if (tab === undefined) {
        await this.createTab(extension.url, true, host)
      } else {
        this.selectTab(tab.id)
      }
    })
  }

  async openExtensionDirectory(): Promise<BrowserResult> {
    return this.extensionAction(async () => {
      const store = this.configureSession()
      await store.ensureDirectory()
      const error = await shell.openPath(store.directory)
      if (error !== '') throw new Error(error)
    })
  }

  private async extensionAction(action: () => Promise<void>): Promise<BrowserResult> {
    try {
      await action()
      this.broadcast()
      return { ok: true }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '插件操作失败' }
    }
  }

  private runExtensionMenuAction(action: () => Promise<BrowserResult>): void {
    void action().then((result) => {
      if (!result.ok) dialog.showErrorBox('插件操作失败', result.message ?? '请重试')
    })
  }

  toggleBookmark(url: string): { ok: boolean; message?: string } {
    const tab = this.activeBookmarkTab()
    if (tab === null || tab.url !== url) return { ok: false, message: '请等待网页加载完成' }

    if (this.bookmarks.some((bookmark) => bookmark.url === url)) return this.removeBookmark(url)
    const title = tab.view.webContents.getTitle().trim() || url
    return this.saveBookmarks([{ url, title }, ...this.bookmarks])
  }

  removeBookmark(url: string): { ok: boolean; message?: string } {
    const next = this.bookmarks.filter((bookmark) => bookmark.url !== url)
    if (next.length === this.bookmarks.length) return { ok: true }
    return this.saveBookmarks(next)
  }

  setBookmarkSidebarOpen(open: boolean): void {
    this.bookmarkSidebarOpen = open
    this.layout()
    this.broadcast()
  }

  private saveBookmarks(next: Bookmark[]): { ok: boolean; message?: string } {
    try {
      writeBookmarks(next)
    } catch (error) {
      console.error('[webxport] 保存收藏夹失败', error)
      return { ok: false, message: '保存收藏夹失败' }
    }
    this.bookmarks = next
    this.broadcast()
    return { ok: true }
  }

  async startRecording(): Promise<{ ok: boolean; message?: string }> {
    if (this.recording.status === 'recording') return { ok: true }
    if (this.deps.getDeviceToken() === null) {
      return { ok: false, message: '请先在控制台完成桌面端配对' }
    }
    if (this.deps.getServerUrl() === null) {
      return { ok: false, message: '还没有配置服务端地址' }
    }
    if (this.buffer !== null) {
      await this.stopCaptures()
      this.buffer.clear()
    }
    this.viewsHidden = false
    this.layout()
    this.buffer = new RecordingBuffer((count, truncated) => {
      this.recording = { ...this.recording, count, truncated }
      this.scheduleBroadcast()
    })
    this.recording = {
      ...IDLE_RECORDING,
      status: 'recording',
      startedAt: Date.now(),
    }
    const buffer = this.buffer
    for (const tab of this.tabs) {
      await this.startTabCapture(tab, buffer)
    }
    this.broadcast()
    return { ok: true }
  }

  async stopRecording(): Promise<{ ok: boolean; message?: string }> {
    if (this.recording.status === 'idle') return { ok: true }
    if (this.recording.status === 'stopped') {
      // 在保存卡片里重试获取环境
      const environments = await this.fetchEnvironments()
      this.recording = {
        ...this.recording,
        environments: environments.list,
        error: environments.error,
      }
      this.broadcast()
      return { ok: environments.error === null, message: environments.error ?? undefined }
    }
    if (this.recording.status === 'saving') {
      return { ok: false, message: '正在保存，请稍候' }
    }
    await this.stopCaptures()
    const environments = await this.fetchEnvironments()
    this.recording = {
      ...this.recording,
      status: 'stopped',
      environments: environments.list,
      error: environments.error,
      total: this.buffer?.count() ?? 0,
    }
    this.viewsHidden = true
    this.layout()
    this.broadcast()
    return { ok: environments.error === null, message: environments.error ?? undefined }
  }

  async discardRecording(): Promise<{ ok: boolean }> {
    if (this.recording.status === 'saving') return { ok: false }
    await this.stopCaptures()
    this.buffer?.clear()
    this.buffer = null
    this.recording = { ...IDLE_RECORDING }
    this.viewsHidden = false
    this.layout()
    this.broadcast()
    return { ok: true }
  }

  async saveRecording(input: {
    name: string
    environmentId: string
    newEnvironmentName: string
  }): Promise<{ ok: boolean; message?: string; recordingId?: string }> {
    if (this.recording.status !== 'stopped' || this.buffer === null) {
      return { ok: false, message: '当前没有待保存的录制' }
    }
    const serverUrl = this.deps.getServerUrl()
    const deviceToken = this.deps.getDeviceToken()
    if (serverUrl === null || deviceToken === null) {
      return { ok: false, message: '桌面端尚未配对' }
    }
    const items = this.buffer.items()
    if (items.length === 0) {
      return { ok: false, message: '这次录制没有捕获到请求' }
    }
    const creatingEnvironment = input.newEnvironmentName.trim() !== ''
    if (input.name.trim() === '' || (!creatingEnvironment && input.environmentId === '')) {
      return {
        ok: false,
        message: creatingEnvironment ? '请填写名称和新环境名称' : '请填写名称并选择环境',
      }
    }
    this.recording = {
      ...this.recording,
      status: 'saving',
      error: null,
      uploaded: 0,
      total: items.length,
    }
    this.broadcast()
    try {
      const environmentId = creatingEnvironment
        ? await this.createRecordingEnvironment(input.newEnvironmentName.trim(), items)
        : input.environmentId
      const created = await fetch(`${serverUrl}/api/recordings`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          environmentId,
          name: input.name.trim(),
        }),
      })
      if (!created.ok) throw await responseError(created)
      const payload = (await created.json()) as { recording?: { id?: unknown } }
      const recordingId = payload.recording?.id
      if (typeof recordingId !== 'string') {
        throw new Error('服务端返回的录制结果不合法')
      }
      let uploaded = 0
      for (const batch of this.batches(items)) {
        const response = await fetch(
          `${serverUrl}/api/recordings/${encodeURIComponent(recordingId)}/exchanges`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${deviceToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ exchanges: batch }),
          },
        )
        if (!response.ok) throw await responseError(response)
        uploaded += batch.length
        this.recording = { ...this.recording, uploaded }
        this.broadcast()
      }
      const stopped = await fetch(
        `${serverUrl}/api/recordings/${encodeURIComponent(recordingId)}/stop`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${deviceToken}`,
            'Content-Type': 'application/json',
          },
          body: '{}',
        },
      )
      if (!stopped.ok) throw await responseError(stopped)
      this.buffer.clear()
      this.buffer = null
      this.recording = { ...IDLE_RECORDING }
      this.viewsHidden = false
      this.layout()
      this.broadcast()
      this.deps.navigateConsole(`/recordings/${recordingId}/analyze`)
      return { ok: true, recordingId }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.recording = { ...this.recording, status: 'stopped', error: message }
      this.broadcast()
      return { ok: false, message }
    }
  }

  /** 保存录制时按捕获到的域名直接创建环境，省去先去控制台建环境的步骤。 */
  private async createRecordingEnvironment(
    name: string,
    items: readonly ExchangePayload[],
  ): Promise<string> {
    const serverUrl = this.deps.getServerUrl()
    const deviceToken = this.deps.getDeviceToken()
    if (serverUrl === null || deviceToken === null) {
      throw new Error('桌面端尚未配对')
    }
    const origins = [
      ...new Set(
        items
          .map((item) => httpOrigin(item.url))
          .filter((origin): origin is string => origin !== null),
      ),
    ]
    const firstOrigin = origins[0]
    if (firstOrigin === undefined) {
      throw new Error('录制里没有 http/https 请求，无法自动创建环境')
    }
    const active = this.activeTab()
    const activeUrl = active?.kind === 'page' ? active.url : ''
    const startUrl = httpOrigin(activeUrl) === null ? `${firstOrigin}/` : activeUrl
    const response = await fetch(`${serverUrl}/api/desktop/environments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name, startUrl }),
    })
    if (!response.ok) throw await responseError(response)
    const payload = (await response.json()) as { environment?: { id?: unknown } }
    const environmentId = payload.environment?.id
    if (typeof environmentId !== 'string') {
      throw new Error('服务端返回的环境结果不合法')
    }
    return environmentId
  }

  openWorkbench(): void {
    const consoleWindow = this.deps.getConsoleWindow()
    if (consoleWindow === null || consoleWindow.isDestroyed()) return
    consoleWindow.show()
    consoleWindow.focus()
  }

  private batches(items: readonly ExchangePayload[]): ExchangePayload[][] {
    const result: ExchangePayload[][] = []
    let current: ExchangePayload[] = []
    let size = 0
    for (const item of items) {
      const itemSize =
        (item.requestBodyBase64?.length ?? 0) + (item.responseBodyBase64?.length ?? 0)
      if (current.length > 0 && (current.length >= UPLOAD_BATCH_ITEMS || size + itemSize > UPLOAD_BATCH_BASE64)) {
        result.push(current)
        current = []
        size = 0
      }
      current.push(item)
      size += itemSize
    }
    if (current.length > 0) result.push(current)
    return result
  }

  private activeTab(): BrowserTab | null {
    return this.tabs.find((tab) => tab.id === this.activeTabId) ?? null
  }

  private activeBookmarkTab(): PageTab | null {
    const tab = this.activeTab()
    if (
      tab?.kind !== 'page' || tab.view.webContents.isDestroyed() || tab.loading ||
      tab.navigationError !== null || httpOrigin(tab.url) === null
    ) return null
    return tab
  }

  private async createTab(url: string, activate: boolean, extensionHost: string | null = null): Promise<PageTab> {
    if (this.window === null) {
      throw new Error('浏览器窗口不存在')
    }
    const window = this.window
    const id = randomUUID()
    const view = new WebContentsView({
      webPreferences: {
        partition: PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    const tab: PageTab = {
      kind: 'page',
      id,
      view,
      extensionHost,
      title: '新标签页',
      url: 'about:blank',
      loading: false,
      navigationError: null,
    }
    this.tabs.push(tab)
    window.contentView.addChildView(view)
    view.setVisible(false)
    this.setupTabEvents(tab)
    view.webContents.setWindowOpenHandler(({ url: nextUrl }) => {
      if (extensionHost !== null && isExtensionPage(nextUrl, extensionHost)) {
        void this.createTab(nextUrl, true, extensionHost)
      } else if (/^https?:/i.test(nextUrl)) {
        void this.newTab(nextUrl)
      }
      return { action: 'deny' }
    })
    await view.webContents.loadURL('about:blank').catch(() => undefined)
    if (this.recording.status === 'recording' && this.buffer !== null) {
      await this.startTabCapture(tab, this.buffer)
    }
    if (url !== 'about:blank' && !view.webContents.isDestroyed()) {
      await view.webContents.loadURL(url).catch(() => undefined)
    }
    if (activate && this.tabs.includes(tab)) {
      this.activeTabId = id
      this.activateTab(tab)
    }
    this.layout()
    this.broadcast()
    return tab
  }

  private activateTab(tab: BrowserTab): void {
    this.layout()
    if (this.viewsHidden) return
    if (tab.kind === 'extensions') this.window?.webContents.focus()
    else if (tab.navigationError === null && !tab.view.webContents.isDestroyed()) tab.view.webContents.focus()
  }

  private setupTabEvents(tab: PageTab): void {
    const webContents = tab.view.webContents
    const update = (): void => {
      if (webContents.isDestroyed()) return
      tab.title = webContents.getTitle() || '新标签页'
      tab.url = webContents.getURL()
      tab.loading = webContents.isLoading()
      this.scheduleBroadcast()
    }
    webContents.on('did-start-loading', update)
    webContents.on('did-stop-loading', update)
    webContents.on('did-navigate', update)
    webContents.on('did-navigate-in-page', update)
    webContents.on('page-title-updated', update)
    webContents.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument || tab.navigationError === null) return
      tab.navigationError = null
      this.layout()
      this.broadcast()
    })
    webContents.on('did-fail-load', (_event, errorCode, description, url, isMainFrame) => {
      if (!isMainFrame || errorCode === ERR_ABORTED) return
      tab.navigationError = { url, code: description || String(errorCode) }
      update()
      this.layout()
      this.broadcast()
    })
    webContents.on('will-navigate', (event, url) => {
      if (tab.extensionHost !== null) {
        if (isExtensionPage(url, tab.extensionHost)) return
        event.preventDefault()
        if (/^https?:/i.test(url)) void this.newTab(url)
      } else if (!/^(https?|about|file):/i.test(url)) {
        event.preventDefault()
      }
    })
    webContents.on('destroyed', () => {
      if (this.tabs.includes(tab)) void this.closeTab(tab.id)
    })
  }

  private layout(): void {
    if (this.window === null || this.window.isDestroyed()) return
    const size = this.window.getContentSize()
    const width = size[0] ?? 0
    const height = size[1] ?? 0
    const sidebarWidth = this.bookmarkSidebarOpen
      ? Math.ceil(Math.min(BOOKMARK_SIDEBAR_WIDTH, width * BOOKMARK_SIDEBAR_FRACTION))
      : 0
    for (const tab of this.tabs) {
      if (tab.kind !== 'page' || tab.view.webContents.isDestroyed()) continue
      tab.view.setBounds({
        x: 0,
        y: BROWSER_CHROME_HEIGHT,
        width: width - sidebarWidth,
        height: Math.max(0, height - BROWSER_CHROME_HEIGHT),
      })
      tab.view.setVisible(tab.id === this.activeTabId && !this.viewsHidden && tab.navigationError === null)
    }
  }

  private async startTabCapture(tab: BrowserTab, buffer: RecordingBuffer): Promise<void> {
    if (tab.kind !== 'page' || tab.extensionHost !== null || tab.view.webContents.isDestroyed() ||
      this.captures.has(tab.id)) return
    const serverUrl = this.deps.getServerUrl()
    const serverOrigin = serverUrl === null ? null : new URL(serverUrl).origin
    const sink: CaptureSink = {
      start: () => undefined,
      push: (exchange) => {
        if (serverOrigin !== null && sameOrigin(exchange.url, serverOrigin)) return
        buffer.push(exchange)
      },
      close: async () => undefined,
    }
    const capture = new CaptureSession(tab.view.webContents, sink, () => undefined)
    try {
      await capture.start()
      this.captures.set(tab.id, capture)
    } catch (error) {
      console.error('[webxport] 标签页捕获启动失败', tab.id, error)
    }
  }

  private async stopCaptures(): Promise<void> {
    const captures = [...this.captures.values()]
    this.captures.clear()
    await Promise.all(captures.map((capture) => capture.stop().catch(() => undefined)))
  }

  private async fetchEnvironments(): Promise<{
    list: { id: string; name: string }[]
    error: string | null
  }> {
    const serverUrl = this.deps.getServerUrl()
    const deviceToken = this.deps.getDeviceToken()
    if (serverUrl === null || deviceToken === null) {
      return { list: [], error: '桌面端尚未配对' }
    }
    try {
      const response = await fetch(`${serverUrl}/api/desktop/environments`, {
        headers: { Authorization: `Bearer ${deviceToken}` },
      })
      if (!response.ok) throw await responseError(response)
      const payload = (await response.json()) as {
        environments?: { id?: unknown; name?: unknown }[]
      }
      const list = (payload.environments ?? [])
        .filter(
          (item): item is { id: string; name: string } =>
            typeof item.id === 'string' && typeof item.name === 'string',
        )
        .map((item) => ({ id: item.id, name: item.name }))
      return { list, error: null }
    } catch (error) {
      return {
        list: [],
        error: error instanceof Error ? error.message : '获取环境列表失败',
      }
    }
  }

  private configureSession(): ExtensionStore {
    if (this.extensions !== null) return this.extensions
    const targetSession = session.fromPartition(PARTITION)
    const [chromiumMajor] = process.versions.chrome.split('.')
    targetSession.setUserAgent(
      `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromiumMajor}.0.0.0 Safari/537.36`,
    )
    targetSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false)
    })
    targetSession.on('will-download', (_event, item) => {
      this.download = { filename: item.getFilename(), state: 'downloading' }
      this.broadcast()
      item.on('done', (_doneEvent, state) => {
        this.download = { filename: item.getFilename(), state }
        this.broadcast()
      })
    })
    this.extensions = new ExtensionStore(path.join(app.getPath('userData'), 'extensions'), targetSession)
    return this.extensions
  }

  private scheduleBroadcast(): void {
    if (this.broadcastTimer !== null) return
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null
      this.broadcast()
    }, 250)
  }

  private broadcast(): void {
    if (this.window === null || this.window.isDestroyed()) return
    const webContents = this.window.webContents
    if (webContents.isDestroyed()) return
    webContents.send('browser:state', this.state())
  }

  private dispose(): void {
    for (const capture of this.captures.values()) {
      void capture.stop().catch(() => undefined)
    }
    this.captures.clear()
    const tabs = this.tabs
    this.tabs = []
    this.activeTabId = null
    this.buffer = null
    this.recording = { ...IDLE_RECORDING }
    this.viewsHidden = false
    this.bookmarkSidebarOpen = false
    this.window = null
    for (const tab of tabs) {
      if (tab.kind === 'page' && !tab.view.webContents.isDestroyed()) tab.view.webContents.close()
    }
    if (this.broadcastTimer !== null) {
      clearTimeout(this.broadcastTimer)
      this.broadcastTimer = null
    }
  }
}
