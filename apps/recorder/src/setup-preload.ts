import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('setup', {
  current: () => ipcRenderer.invoke('setup:current'),
  save: (url: string) => ipcRenderer.invoke('setup:save', url),
  cancel: () => ipcRenderer.invoke('setup:cancel'),
})
