import { useCallback, useEffect, useState } from 'react'
import { Link, NavLink, Navigate, Route, Routes, useNavigate } from 'react-router-dom'
import { apiRequest } from './api'
import { DesktopIndicator } from './components/DesktopIndicator'
import { Spinner } from './components/ui'
import { AccountSettingsPage } from './pages/AccountSettingsPage'
import { AiSettingsPage } from './pages/AiSettingsPage'
import { EnvironmentsPage } from './pages/EnvironmentsPage'
import { EnvironmentDetailPage } from './pages/EnvironmentDetailPage'
import { KeysPage } from './pages/KeysPage'
import { LoginPage } from './pages/LoginPage'
import { RecordingAnalysisPage } from './pages/RecordingAnalysisPage'
import { RecordingDetailPage } from './pages/RecordingDetailPage'
import { RecordingsPage } from './pages/RecordingsPage'
import { RunDetailPage } from './pages/RunDetailPage'
import { RunsPage } from './pages/RunsPage'
import { ToolEditorPage } from './pages/ToolEditorPage'
import { ToolsPage } from './pages/ToolsPage'
import type { User } from './types'

interface AppState {
  readonly phase: 'loading' | 'anonymous' | 'ready'
  readonly user: User | null
}

const NAV_ITEMS: { to: string; label: string; end: boolean }[] = [
  { to: '/tools', label: '工具', end: false },
  { to: '/recordings', label: '录制', end: false },
  { to: '/environments', label: '环境', end: false },
  { to: '/runs', label: '运行记录', end: false },
  { to: '/keys', label: 'API Key', end: false },
  { to: '/settings/ai', label: 'AI 设置', end: false },
  { to: '/settings/account', label: '账号设置', end: false },
]

export function App(): React.JSX.Element {
  const [state, setState] = useState<AppState>({ phase: 'loading', user: null })
  const navigate = useNavigate()

  const load = useCallback(async (): Promise<void> => {
    try {
      const response = await apiRequest<{ user: User }>('/api/auth/me', 'GET', undefined)
      setState({ phase: 'ready', user: response.user })
    } catch {
      setState({ phase: 'anonymous', user: null })
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const handler = (): void => {
      setState({ phase: 'anonymous', user: null })
      navigate('/')
    }
    window.addEventListener('webxport:unauthorized', handler)
    return () => {
      window.removeEventListener('webxport:unauthorized', handler)
    }
  }, [navigate])

  useEffect(() => {
    const bridge = window.webxport
    if (bridge === undefined) return
    bridge.onNavigate((path) => {
      navigate(path)
    })
  }, [navigate])

  const logout = async (): Promise<void> => {
    await apiRequest('/api/auth/logout', 'POST', {}).catch(() => undefined)
    setState({ phase: 'anonymous', user: null })
  }

  if (state.phase === 'loading') return <Spinner label="webxport" />
  if (state.phase === 'anonymous' || state.user === null) {
    return (
      <LoginPage
        onLoggedIn={async () => {
          await load()
        }}
      />
    )
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" />
          <span className="brand-name">webxport</span>
        </div>
        <nav className="nav">
          {NAV_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-foot">
          <DesktopIndicator />
          <div className="row-between">
            <Link
              className="sidebar-user"
              to="/settings/account"
              title={`${state.user.email}（点击修改密码）`}
            >
              {state.user.email}
            </Link>
            <button className="btn btn-ghost btn-sm" type="button" onClick={() => void logout()}>
              退出
            </button>
          </div>
        </div>
      </aside>
      <main className="main">
        <Routes>
          <Route path="/" element={<Navigate to="/tools" replace />} />
          <Route path="/tools" element={<ToolsPage />} />
          <Route path="/tools/:id" element={<ToolEditorPage />} />
          <Route path="/recordings" element={<RecordingsPage />} />
          <Route path="/recordings/:id" element={<RecordingDetailPage />} />
          <Route path="/recordings/:id/analyze" element={<RecordingAnalysisPage />} />
          <Route path="/environments" element={<EnvironmentsPage />} />
          <Route path="/environments/:id" element={<EnvironmentDetailPage />} />
          <Route path="/runs" element={<RunsPage />} />
          <Route path="/runs/:id" element={<RunDetailPage />} />
          <Route path="/keys" element={<KeysPage />} />
          <Route path="/settings/ai" element={<AiSettingsPage />} />
          <Route path="/settings/account" element={<AccountSettingsPage user={state.user} />} />
          <Route path="*" element={<Navigate to="/tools" replace />} />
        </Routes>
      </main>
    </div>
  )
}
