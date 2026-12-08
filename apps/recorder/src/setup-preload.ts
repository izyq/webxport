import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('setup', {
  current: () => ipcRenderer.invoke('setup:current'),
  hasBundledServer: () => ipcRenderer.invoke('setup:has-bundled-server'),
  save: (url: string) => ipcRenderer.invoke('setup:save', url),
  cancel: () => ipcRenderer.invoke('setup:cancel'),
})
