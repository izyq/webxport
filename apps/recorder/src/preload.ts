import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('webxport', {
  status: () => ipcRenderer.invoke('webxport:status'),
  pair: (token: string) => ipcRenderer.invoke('webxport:pair', token),
  openBrowser: () => ipcRenderer.invoke('webxport:open-browser'),
  onNavigate: (callback: (path: string) => void) => {
    ipcRenderer.on('webxport:navigate', (_event, pathname: unknown) => {
      if (typeof pathname === 'string') callback(pathname)
    })
  },
})
