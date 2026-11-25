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
  startRecording: () => ipcRenderer.invoke('browser:start-recording'),
  stopRecording: () => ipcRenderer.invoke('browser:stop-recording'),
  discardRecording: () => ipcRenderer.invoke('browser:discard-recording'),
  saveRecording: (input: unknown) => ipcRenderer.invoke('browser:save-recording', input),
  openWorkbench: () => ipcRenderer.invoke('browser:open-workbench'),
})
