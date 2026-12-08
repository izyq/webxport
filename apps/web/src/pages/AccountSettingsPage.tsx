import { useState, type FormEvent } from 'react'
import { apiRequest, formatTime, messageOf } from '../api'
import { Field, Notice, PageHeader } from '../components/ui'
import type { User } from '../types'

const MIN_PASSWORD_LENGTH = 8

export function AccountSettingsPage(props: { user: User }): React.JSX.Element {
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    setError(null)
    setNotice(null)

    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      setError(`新密码至少需要 ${MIN_PASSWORD_LENGTH} 位`)
      return
    }
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致')
      return
    }

    setBusy(true)
    try {
      await apiRequest('/api/auth/password', 'POST', { currentPassword, newPassword })
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      setNotice('密码已修改，其他浏览器会话已下线。')
    } catch (changeError) {
      setError(messageOf(changeError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page">
      <PageHeader title="账号设置" subtitle="查看当前管理员信息并修改控制台登录密码。" />
      <div className="stack" style={{ maxWidth: 640 }}>
        {notice === null ? null : <Notice kind="ok">{notice}</Notice>}
        {error === null ? null : <Notice kind="error">{error}</Notice>}

        <section className="panel">
          <div className="panel-head">
            <h2>管理员信息</h2>
          </div>
          <div className="panel-body stack-sm">
            <div className="row-between">
              <span className="small muted">管理员邮箱</span>
              <span className="mono">{props.user.email}</span>
            </div>
            <div className="row-between">
              <span className="small muted">创建时间</span>
              <span className="small">{formatTime(props.user.createdAt)}</span>
            </div>
          </div>
        </section>

        <section className="panel">
          <div className="panel-head">
            <h2>修改密码</h2>
          </div>
          <form className="panel-body stack" onSubmit={(event) => void submit(event)}>
            <Field label="当前密码">
              <input
                className="input"
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                required
              />
            </Field>
            <div className="form-row">
              <Field label="新密码" hint={`至少 ${MIN_PASSWORD_LENGTH} 位字符。`}>
                <input
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  minLength={MIN_PASSWORD_LENGTH}
                  value={newPassword}
                  onChange={(event) => setNewPassword(event.target.value)}
                  required
                />
              </Field>
              <Field label="确认新密码">
                <input
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  minLength={MIN_PASSWORD_LENGTH}
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                  required
                />
              </Field>
            </div>
            <div className="row">
              <button className="btn btn-primary" type="submit" disabled={busy}>
                {busy ? '保存中…' : '修改密码'}
              </button>
            </div>
          </form>
        </section>
      </div>
    </div>
  )
}
