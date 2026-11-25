import { useCallback, useEffect, useState } from 'react'
import { apiRequest, messageOf } from '../api'
import type { DesktopStatus } from '../types'

export function useDesktopStatus(): {
  available: boolean
  status: DesktopStatus | null
  refresh: () => Promise<void>
} {
  const [status, setStatus] = useState<DesktopStatus | null>(null)
  const available = typeof window !== 'undefined' && window.webxport !== undefined

  const refresh = useCallback(async (): Promise<void> => {
    if (window.webxport === undefined) {
      setStatus(null)
      return
    }
    setStatus(await window.webxport.status())
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    const onFocus = (): void => {
      void refresh()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
    }
  }, [refresh])

  return { available, status, refresh }
}

/** 侧栏里的桌面录制器状态与配对入口。 */
export function DesktopIndicator(): React.JSX.Element {
  const { available, status, refresh } = useDesktopStatus()
  const [pairing, setPairing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const pair = async (): Promise<void> => {
    if (window.webxport === undefined) return
    setPairing(true)
    setError(null)
    try {
      const response = await apiRequest<{ token: string }>(
        '/api/desktop/pairing-tokens',
        'POST',
        {},
      )
      const result = await window.webxport.pair(response.token)
      if (!result.ok) {
        setError(result.message ?? '配对失败')
        return
      }
      await refresh()
    } catch (pairError) {
      setError(messageOf(pairError))
    } finally {
      setPairing(false)
    }
  }

  if (!available) {
    return (
      <div className="desktop-state">
        <span className="dot" />
        浏览器模式
      </div>
    )
  }

  if (status?.connected === true) {
    return (
      <div className="desktop-state">
        <span className="dot ok" />
        {status.deviceName ?? '桌面端已连接'}
      </div>
    )
  }

  return (
    <div className="stack-sm">
      <div className="desktop-state">
        <span className="dot warn" />
        桌面端未连接
      </div>
      <button className="btn btn-sm" type="button" onClick={() => void pair()} disabled={pairing}>
        {pairing ? '配对中…' : '连接桌面端'}
      </button>
      {error === null ? null : <span className="small" style={{ color: 'var(--error)' }}>{error}</span>}
    </div>
  )
}
