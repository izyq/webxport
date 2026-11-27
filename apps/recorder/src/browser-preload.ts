import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('webxportBrowser', {
  getState: () => ipcRenderer.invoke('browser:state'),
  onState: (callback: (state: unknown) => void) => {
    ipcRenderer.on('browser:state', (_event, state: unknown) => {
      callback(state)
    })
  },
  newTab: (url: string | null) => ipcRenderer.invoke('browser:new-tab', url),
  closeTab: (id: string) => ipcRenderer.invoke('browser:close-tab', id),
  selectTab: (id: string) => ipcRenderer.invoke('browser:select-tab', id),
  navigate: (url: string) => ipcRenderer.invoke('browser:navigate', url),
  back: () => ipcRenderer.invoke('browser:back'),
  forward: () => ipcRenderer.invoke('browser:forward'),
  reload: () => ipcRenderer.invoke('browser:reload'),
  toggleBookmark: (url: string) => ipcRenderer.invoke('browser:toggle-bookmark', url),
  removeBookmark: (url: string) => ipcRenderer.invoke('browser:remove-bookmark', url),
  setBookmarkSidebar: (open: boolean) => ipcRenderer.invoke('browser:set-bookmark-sidebar', open),
  showExtensionMenu: (x: number, y: number) => ipcRenderer.invoke('browser:extension-menu', x, y),
  installExtension: () => ipcRenderer.invoke('browser:extension-install'),
  removeExtension: (id: string) => ipcRenderer.invoke('browser:extension-remove', id),
  openExtension: (id: string) => ipcRenderer.invoke('browser:extension-open', id),
  openExtensionDirectory: () => ipcRenderer.invoke('browser:extension-directory'),
  startRecording: () => ipcRenderer.invoke('browser:start-recording'),
  stopRecording: () => ipcRenderer.invoke('browser:stop-recording'),
  discardRecording: () => ipcRenderer.invoke('browser:discard-recording'),
  saveRecording: (input: unknown) => ipcRenderer.invoke('browser:save-recording', input),
  openWorkbench: () => ipcRenderer.invoke('browser:open-workbench'),
})
