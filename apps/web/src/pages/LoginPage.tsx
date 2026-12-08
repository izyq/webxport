import { useEffect, useState, type FormEvent } from 'react'
import { apiRequest, messageOf } from '../api'
import { Field, Notice } from '../components/ui'
import type { InitialCredentials } from '../webxport'

export function LoginPage(props: { onLoggedIn: () => Promise<void> }): React.JSX.Element {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [initial, setInitial] = useState<InitialCredentials | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const canSwitchServer = typeof window !== 'undefined' && window.webxport?.openServerSetup !== undefined

  useEffect(() => {
    const loader = window.webxport?.initialCredentials
    if (loader === undefined) return
    void loader()
      .then((credentials) => {
        if (credentials !== null) setInitial(credentials)
      })
      .catch(() => undefined)
  }, [])

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await apiRequest('/api/auth/login', 'POST', { email, password })
      await window.webxport?.clearInitialCredentials?.().catch(() => undefined)
      await props.onLoggedIn()
    } catch (loginError) {
      setError(messageOf(loginError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="login">
      <div className="login-art">
        <div className="login-brand">
          <span className="brand-mark" />
          webxport
        </div>
        <div>
          <div className="login-headline">把一次操作，变成 AI 能调用的工具。</div>
          <p className="login-sub">
            在受控浏览器里完成查询或导出，捕获真实接口，参数化成多步流程。登录态只来自你的环境变量。
          </p>
        </div>
        <div className="signal" aria-hidden="true">
          <div className="signal-line">
            <span className="live-dot">●</span> REC 00:14
          </div>
          <div className="signal-line">
            <span>GET&nbsp;&nbsp;/api/orders?status=paid</span>
            <span>200</span>
          </div>
          <div className="signal-line">
            <span>POST&nbsp;/api/exports</span>
            <span>200</span>
          </div>
          <div className="signal-line">
            <span>GET&nbsp;&nbsp;/api/exports/t1</span>
            <span>200</span>
          </div>
          <div className="signal-line">
            <span>GET&nbsp;&nbsp;/files/t1.csv</span>
            <span>200</span>
          </div>
        </div>
      </div>
      <div className="login-form-wrap">
        <form className="login-form" onSubmit={(event) => void submit(event)}>
          <h1>登录控制台</h1>
          <p className="muted small">使用管理员账号进入工作区。</p>
          {initial === null ? null : (
            <Notice kind="info">
              <div className="stack-sm">
                <div>
                  首次启动已生成管理员账号：
                  <div className="mono" style={{ marginTop: 4 }}>
                    邮箱：{initial.email}
                    <br />
                    密码：{initial.password}
                  </div>
                </div>
                <div className="row-between">
                  <span className="small">登录后可在「账号设置」修改密码。</span>
                  <button
                    className="btn btn-sm"
                    type="button"
                    onClick={() => {
                      setEmail(initial.email)
                      setPassword(initial.password)
                    }}
                  >
                    填入
                  </button>
                </div>
              </div>
            </Notice>
          )}
          {error === null ? null : <Notice kind="error">{error}</Notice>}
          <Field label="邮箱">
            <input
              className="input"
              type="email"
              autoComplete="username"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
            />
          </Field>
          <Field label="密码">
            <input
              className="input"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
          </Field>
          <button className="btn btn-primary" type="submit" disabled={busy}>
            {busy ? '登录中…' : '登录'}
          </button>
          {canSwitchServer ? (
            <button
              className="btn btn-ghost btn-sm"
              type="button"
              onClick={() => void window.webxport?.openServerSetup?.()}
            >
              切换服务器地址
            </button>
          ) : null}
        </form>
      </div>
    </div>
  )
}
