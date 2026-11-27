const api = window.webxportBrowser
const $ = (id) => document.getElementById(id)

const tabstrip = $('tabstrip')
const address = $('address')
const scheme = $('scheme')
const back = $('back')
const forward = $('forward')
const reload = $('reload')
const bookmarkToggle = $('bookmark-toggle')
const bookmarks = $('bookmarks')
const bookmarkSidebar = $('bookmark-sidebar')
const bookmarkClose = $('bookmark-close')
const bookmarkCount = $('bookmark-count')
const bookmarkList = $('bookmark-list')
const bookmarkEmpty = $('bookmark-empty')
const plugins = $('plugins')
const extensionsPage = $('extensions-page')
const extensionsList = $('extensions-list')
const extensionsEmpty = $('extensions-empty')
const extensionsError = $('extensions-error')
const extensionsInstall = $('extensions-install')
const extensionsDirectory = $('extensions-directory')
const navigationError = $('navigation-error')
const navigationErrorMessage = $('navigation-error-message')
const navigationErrorUrl = $('navigation-error-url')
const navigationErrorCode = $('navigation-error-code')
const navigationRetry = $('navigation-retry')
const record = $('record')
const recordLabel = $('record-label')
const recordMeta = $('record-meta')
const workbench = $('workbench')
const download = $('download')
const overlay = $('overlay')
const saveName = $('save-name')
const saveEnv = $('save-env')
const saveNewEnvRow = $('save-new-env-row')
const saveNewEnv = $('save-new-env')
const saveHint = $('save-hint')
const refreshEnv = $('refresh-env')
const saveError = $('save-error')
const saveProgress = $('save-progress')
const discard = $('discard')
const save = $('save')

let state = null
let overlayName = ''
let lastStatus = 'idle'
let downloadTimer = null
let changingBookmark = false
let changingExtension = false
let extensionActionError = ''
let renderedExtensions = ''

function defaultName() {
  const active = state?.tabs.find((tab) => tab.active)
  if (active?.kind === 'page' && active.title !== '' && active.title !== '新标签页') {
    return active.title
  }
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `录制 ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
}

function elapsed() {
  if (state?.recording.startedAt === null || state === null) return '00:00'
  const seconds = Math.max(0, Math.floor((Date.now() - state.recording.startedAt) / 1000))
  const minutes = Math.floor(seconds / 60)
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

function renderTabs() {
  tabstrip.innerHTML = ''
  for (const tab of state.tabs) {
    const element = document.createElement('div')
    element.className = `tab${tab.active ? ' active' : ''}`
    const title = document.createElement('span')
    title.className = 'tab-title'
    title.textContent = tab.title || '新标签页'
    title.title = tab.url
    const close = document.createElement('button')
    close.className = 'tab-close'
    close.type = 'button'
    close.textContent = '×'
    close.title = '关闭标签页'
    close.addEventListener('click', (event) => {
      event.stopPropagation()
      void api.closeTab(tab.id)
    })
    element.append(title, close)
    element.addEventListener('click', () => {
      void api.selectTab(tab.id)
    })
    tabstrip.append(element)
  }
  const add = document.createElement('button')
  add.className = 'tab-new'
  add.type = 'button'
  add.title = '新建标签页'
  add.textContent = '+'
  add.addEventListener('click', () => {
    void api.newTab(null).then(() => address.focus())
  })
  tabstrip.append(add)
}

function renderToolbar() {
  const active = state.tabs.find((tab) => tab.active)
  reload.disabled = active === undefined || active.kind === 'extensions'
  if (active !== undefined) {
    const url = active.navigationError?.url || active.url
    if (document.activeElement !== address) {
      address.value = url === 'about:blank' ? '' : url
    }
    try {
      scheme.textContent = url.startsWith('about:') ? '' : new URL(url).protocol.replace(':', '')
    } catch {
      scheme.textContent = ''
    }
    back.disabled = !active.canGoBack
    forward.disabled = !active.canGoForward
  } else {
    address.value = ''
    scheme.textContent = ''
    back.disabled = true
    forward.disabled = true
  }

  renderBookmark()
  const status = state.recording.status
  record.classList.toggle('live', status === 'recording')
  recordLabel.textContent =
    status === 'recording' ? '停止录制' : status === 'saving' ? '保存中' : '录制'
  record.disabled = status === 'stopped' || status === 'saving'
  renderRecordMeta()
}

function extensionButton(label, action) {
  const button = document.createElement('button')
  button.className = 'workbench'
  button.type = 'button'
  button.textContent = label
  button.addEventListener('click', () => void runExtensionAction(action))
  return button
}

function createExtensionRow(extension) {
  const row = document.createElement('li')
  row.className = 'extensions-row'
  const details = document.createElement('div')
  details.className = 'extensions-details'
  const name = document.createElement('h2')
  name.textContent = extension.name
  details.append(name)
  if (extension.version) {
    const version = document.createElement('p')
    version.className = 'extensions-version'
    version.textContent = `版本 ${extension.version}`
    details.append(version)
  }
  if (extension.error) {
    const error = document.createElement('p')
    error.className = 'extensions-row-error'
    error.textContent = `加载失败：${extension.error}`
    details.append(error)
  }

  const actions = document.createElement('div')
  actions.className = 'extensions-actions'
  if (extension.url !== null) {
    const open = extensionButton('打开', () => api.openExtension(extension.id))
    open.setAttribute('aria-label', `打开 ${extension.name}`)
    actions.append(open)
  } else if (!extension.error) {
    const noPage = document.createElement('span')
    noPage.className = 'extensions-no-page'
    noPage.textContent = '无独立页面'
    actions.append(noPage)
  }
  const remove = extensionButton('移除…', () => api.removeExtension(extension.id))
  remove.setAttribute('aria-label', `移除 ${extension.name}`)
  actions.append(remove)
  row.append(details, actions)
  return row
}

function renderExtensions() {
  extensionsPage.hidden = !state?.tabs.some((tab) => tab.active && tab.kind === 'extensions')
  if (extensionsPage.hidden) return
  const { items, error } = state.extensions
  const next = JSON.stringify(items)
  if (next !== renderedExtensions) {
    extensionsList.replaceChildren(...items.map(createExtensionRow))
    renderedExtensions = next
  }
  extensionsEmpty.hidden = items.length > 0 || Boolean(error)
  extensionsError.textContent = extensionActionError || error || ''
  extensionsError.hidden = extensionsError.textContent === ''
  for (const button of extensionsPage.querySelectorAll('button')) button.disabled = changingExtension
}

async function runExtensionAction(action) {
  if (changingExtension) return
  const focused = document.activeElement
  changingExtension = true
  extensionActionError = ''
  renderExtensions()
  try {
    const result = await action()
    if (!result.ok) extensionActionError = result.message ?? '插件操作失败'
  } catch (error) {
    extensionActionError = error instanceof Error ? error.message : '插件操作失败'
  } finally {
    changingExtension = false
    renderExtensions()
    if (!extensionsPage.hidden && document.activeElement === document.body && focused instanceof HTMLButtonElement) {
      (focused.isConnected ? focused : extensionsInstall).focus()
    }
  }
}

function renderBookmark() {
  const bookmark = state?.activeBookmark
  const saved = bookmark?.saved === true
  bookmarkToggle.disabled = bookmark == null || changingBookmark
  bookmarkToggle.textContent = saved ? '★' : '☆'
  bookmarkToggle.setAttribute('aria-pressed', String(saved))
  bookmarkToggle.title = saved ? '取消收藏' : '收藏当前网页'
}

function createBookmarkRow(bookmark) {
  const row = document.createElement('li')
  row.className = 'bookmark-row'

  const open = document.createElement('button')
  open.className = 'bookmark-link'
  open.type = 'button'
  open.dataset.url = bookmark.url
  open.title = bookmark.url
  open.addEventListener('click', async () => {
    const result = await api.navigate(bookmark.url)
    if (!result.ok) alert(result.message ?? '无法打开收藏')
  })

  const title = document.createElement('span')
  title.className = 'bookmark-title'
  title.textContent = bookmark.title.trim() || bookmark.url
  const url = new URL(bookmark.url)
  const site = document.createElement('span')
  site.className = 'bookmark-site'
  site.textContent = url.pathname === '/' ? url.host : `${url.host}${url.pathname}`
  open.append(title, site)

  const remove = document.createElement('button')
  remove.className = 'nav-btn bookmark-remove'
  remove.type = 'button'
  remove.textContent = '−'
  remove.title = '移除收藏'
  remove.setAttribute('aria-label', `移除收藏 ${title.textContent}`)
  remove.addEventListener('click', async () => {
    const index = Array.from(bookmarkList.children).indexOf(row)
    const result = await api.removeBookmark(bookmark.url)
    if (!result.ok) {
      alert(result.message ?? '移除收藏失败')
    } else if (!row.isConnected && !bookmarkSidebar.hidden && document.activeElement === document.body) {
      const next = bookmarkList.children[index] ?? bookmarkList.lastElementChild
      const focus = next?.querySelector('.bookmark-link') ?? bookmarkClose
      focus.focus()
    }
  })
  row.append(open, remove)
  return row
}

function renderBookmarkSidebar(previous) {
  const sidebar = state.bookmarkSidebar
  const list = sidebar.bookmarks
  bookmarkSidebar.hidden = !sidebar.open
  bookmarks.setAttribute('aria-expanded', String(sidebar.open))
  if (!sidebar.open) return

  const previousList = previous?.bookmarkSidebar.bookmarks
  const changed = !previous?.bookmarkSidebar.open || list.length !== previousList.length ||
    list.some((item, index) => item.url !== previousList[index].url || item.title !== previousList[index].title)
  if (changed) {
    bookmarkList.replaceChildren(...list.map(createBookmarkRow))
    bookmarkList.hidden = list.length === 0
    bookmarkEmpty.hidden = list.length !== 0
    bookmarkCount.textContent = `${list.length} 个收藏`
  }

  const activeUrl = state.activeBookmark?.url
  if (changed || activeUrl !== previous?.activeBookmark?.url) {
    for (const button of bookmarkList.querySelectorAll('.bookmark-link')) {
      if (button.dataset.url === activeUrl) button.setAttribute('aria-current', 'page')
      else button.removeAttribute('aria-current')
    }
  }
}

function renderNavigationError() {
  const error = state.tabs.find((tab) => tab.active)?.navigationError
  navigationError.hidden = error == null
  if (error == null) return
  navigationErrorMessage.textContent = error.code === 'ERR_SSL_UNRECOGNIZED_NAME_ALERT'
    ? '服务器拒绝了该域名的 HTTPS 连接。'
    : '请检查网址和网络连接，然后重试。'
  navigationErrorUrl.textContent = error.url
  navigationErrorCode.textContent = error.code
}

function renderRecordMeta() {
  if (state === null) return
  const recording = state.recording
  if (recording.status === 'recording') {
    recordMeta.textContent = `REC ${elapsed()} · ${recording.count} 个请求`
  } else if (recording.status === 'stopped') {
    recordMeta.textContent = `${recording.count} 个请求 · 待保存`
  } else if (recording.status === 'saving') {
    recordMeta.textContent = `上传 ${recording.uploaded}/${recording.total}`
  } else {
    recordMeta.textContent = ''
  }
}

function updateSaveButton() {
  if (state === null) return
  const recording = state.recording
  const saving = recording.status === 'saving'
  const creating = saveEnv.value === '__new__'
  const environmentChosen = creating ? saveNewEnv.value.trim() !== '' : saveEnv.value !== ''
  saveNewEnvRow.style.display = creating ? 'flex' : 'none'
  save.disabled =
    saving || overlayName.trim() === '' || !environmentChosen || recording.count === 0
}

function renderOverlay() {
  const recording = state.recording
  const open = recording.status === 'stopped' || recording.status === 'saving'
  overlay.classList.toggle('open', open)
  if (!open) {
    overlayName = ''
    return
  }
  if (recording.status === 'stopped' && lastStatus !== 'stopped') {
    overlayName = defaultName()
    saveNewEnv.value = ''
  }
  lastStatus = recording.status
  $('save-count').textContent = `${recording.count} 个请求${recording.truncated ? ' · 已达缓冲上限' : ''}`

  if (document.activeElement !== saveName) {
    saveName.value = overlayName
  }

  const environments = recording.environments
  const previous = saveEnv.value
  saveEnv.innerHTML = ''
  for (const environment of environments) {
    const option = document.createElement('option')
    option.value = environment.id
    option.textContent = environment.name
    saveEnv.append(option)
  }
  const newOption = document.createElement('option')
  newOption.value = '__new__'
  newOption.textContent = '＋ 新建环境…'
  saveEnv.append(newOption)
  if (previous === '__new__' || environments.some((environment) => environment.id === previous)) {
    saveEnv.value = previous
  }

  saveHint.textContent =
    environments.length === 0
      ? '还没有可用环境，可以直接新建一个；录制中出现的域名会自动加入允许列表。'
      : '保存后会在控制台打开 AI 分析；未保存前不会产生服务端录制。'
  refreshEnv.style.display = environments.length === 0 || recording.error !== null ? 'block' : 'none'

  if (recording.error !== null) {
    saveError.style.display = 'block'
    saveError.textContent = recording.error
  } else {
    saveError.style.display = 'none'
    saveError.textContent = ''
  }

  if (recording.status === 'saving') {
    saveProgress.style.display = 'block'
    saveProgress.textContent = `正在上传 ${recording.uploaded}/${recording.total}…`
  } else {
    saveProgress.style.display = 'none'
    saveProgress.textContent = ''
  }

  const saving = recording.status === 'saving'
  discard.disabled = saving
  updateSaveButton()
  save.textContent = saving ? '保存中…' : '保存并分析'
  saveName.disabled = saving
  saveEnv.disabled = saving
  saveNewEnv.disabled = saving
  refreshEnv.disabled = saving
}

function renderDownload() {
  if (state === null || state.download === null) {
    download.style.display = 'none'
    return
  }
  const labels = {
    downloading: '下载中',
    completed: '下载完成',
    cancelled: '下载取消',
    interrupted: '下载中断',
  }
  download.style.display = 'block'
  download.textContent = `${labels[state.download.state] ?? state.download.state}：${state.download.filename}`
  if (state.download.state !== 'downloading') {
    if (downloadTimer !== null) clearTimeout(downloadTimer)
    downloadTimer = setTimeout(() => {
      download.style.display = 'none'
    }, 6000)
  }
}

function applyState(next) {
  const previous = state
  const previousStatus = state === null ? 'idle' : state.recording.status
  state = next
  renderTabs()
  renderToolbar()
  renderBookmarkSidebar(previous)
  renderExtensions()
  renderNavigationError()
  if (previousStatus === next.recording.status && next.recording.status === 'stopped') {
    renderOverlay()
  } else {
    lastStatus = previousStatus
    renderOverlay()
  }
  renderDownload()
}

back.addEventListener('click', () => void api.back())
forward.addEventListener('click', () => void api.forward())
reload.addEventListener('click', () => void api.reload())
bookmarkToggle.addEventListener('click', async () => {
  const bookmark = state?.activeBookmark
  if (bookmark == null || changingBookmark) return
  changingBookmark = true
  renderBookmark()
  try {
    const result = await api.toggleBookmark(bookmark.url)
    if (!result.ok) alert(result.message ?? '保存收藏夹失败')
  } finally {
    changingBookmark = false
    renderBookmark()
  }
})
bookmarks.addEventListener('click', () => {
  if (state !== null) void api.setBookmarkSidebar(!state.bookmarkSidebar.open)
})
function closeBookmarkSidebar() {
  void api.setBookmarkSidebar(false)
  bookmarks.focus()
}
bookmarkClose.addEventListener('click', closeBookmarkSidebar)
bookmarkSidebar.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeBookmarkSidebar()
})
plugins.addEventListener('click', () => {
  const rect = plugins.getBoundingClientRect()
  void api.showExtensionMenu(Math.round(rect.left), Math.round(rect.bottom))
})
extensionsInstall.addEventListener('click', () => void runExtensionAction(() => api.installExtension()))
extensionsDirectory.addEventListener('click', () => void runExtensionAction(() => api.openExtensionDirectory()))
navigationRetry.addEventListener('click', () => void api.reload())
workbench.addEventListener('click', () => void api.openWorkbench())

record.addEventListener('click', async () => {
  if (state === null) return
  if (state.recording.status === 'recording') {
    const result = await api.stopRecording()
    if (!result.ok) {
      alert(result.message ?? '停止录制失败')
    }
    return
  }
  if (state.recording.status === 'idle') {
    const result = await api.startRecording()
    if (!result.ok) alert(result.message ?? '无法开始录制')
  }
})

address.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    const result = api.navigate(address.value)
    void result.then((response) => {
      if (!response.ok) alert(response.message ?? '地址不合法')
    })
    address.blur()
  }
  if (event.key === 'Escape') {
    const active = state?.tabs.find((tab) => tab.active)
    const url = active?.navigationError?.url || active?.url
    address.value = url === undefined || url === 'about:blank' ? '' : url
    address.blur()
  }
})

saveName.addEventListener('input', () => {
  overlayName = saveName.value
  updateSaveButton()
})

saveEnv.addEventListener('change', () => {
  updateSaveButton()
})

saveNewEnv.addEventListener('input', () => {
  updateSaveButton()
})

refreshEnv.addEventListener('click', () => {
  void api.stopRecording()
})

discard.addEventListener('click', () => {
  if (!window.confirm('丢弃这次录制？缓冲的请求会全部删除。')) return
  void api.discardRecording()
})

save.addEventListener('click', async () => {
  const creatingEnvironment = saveEnv.value === '__new__'
  const result = await api.saveRecording({
    name: overlayName,
    environmentId: creatingEnvironment ? '' : saveEnv.value,
    newEnvironmentName: creatingEnvironment ? saveNewEnv.value.trim() : '',
  })
  if (!result.ok) {
    alert(result.message ?? '保存失败')
  }
})

setInterval(() => {
  if (state !== null && state.recording.status === 'recording') {
    renderRecordMeta()
  }
}, 1000)

api.onState(applyState)
api.getState().then(applyState)
