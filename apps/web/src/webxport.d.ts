import type { DesktopStatus } from './types'

export interface InitialCredentials {
  readonly email: string
  readonly password: string
}

export interface WebxportBridge {
  status: () => Promise<DesktopStatus>
  pair: (token: string) => Promise<{ ok: boolean; deviceName?: string; message?: string }>
  openBrowser: () => Promise<{ ok: boolean; message?: string }>
  openServerSetup?: () => Promise<void>
  initialCredentials?: () => Promise<InitialCredentials | null>
  clearInitialCredentials?: () => Promise<void>
  onNavigate: (callback: (path: string) => void) => void
}

declare global {
  interface Window {
    webxport?: WebxportBridge
  }
}

export {}
