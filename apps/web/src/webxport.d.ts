import type { DesktopStatus } from './types'

export interface WebxportBridge {
  status: () => Promise<DesktopStatus>
  pair: (token: string) => Promise<{ ok: boolean; deviceName?: string; message?: string }>
  openBrowser: () => Promise<{ ok: boolean; message?: string }>
  onNavigate: (callback: (path: string) => void) => void
}

declare global {
  interface Window {
    webxport?: WebxportBridge
  }
}

export {}
