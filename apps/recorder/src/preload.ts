import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('webxport', {
  status: () => ipcRenderer.invoke('webxport:status'),
  pair: (token: string) => ipcRenderer.invoke('webxport:pair', token),
  openBrowser: () => ipcRenderer.invoke('webxport:open-browser'),
  openServerSetup: () => ipcRenderer.invoke('webxport:open-server-setup'),
  initialCredentials: () => ipcRenderer.invoke('webxport:initial-credentials'),
  clearInitialCredentials: () => ipcRenderer.invoke('webxport:clear-initial-credentials'),
  onNavigate: (callback: (path: string) => void) => {
    ipcRenderer.on('webxport:navigate', (_event, pathname: unknown) => {
      if (typeof pathname === 'string') callback(pathname)
    })
  },
})
