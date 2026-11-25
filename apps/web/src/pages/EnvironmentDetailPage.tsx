import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { apiRequest, formatTime, messageOf } from '../api'
import { BackLink, EmptyState, Field, Modal, Notice, PageHeader, Spinner } from '../components/ui'
import type { Environment, EnvVar } from '../types'

export function EnvironmentDetailPage(): React.JSX.Element {
  const params = useParams<{ id: string }>()
  const navigate = useNavigate()
  const id = params.id ?? ''
  const [environment, setEnvironment] = useState<Environment | null>(null)
  const [vars, setVars] = useState<EnvVar[]>([])
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const [name, setName] = useState('')
  const [startUrl, setStartUrl] = useState('')
  const [originsText, setOriginsText] = useState('')
  const [allowPrivateNetwork, setAllowPrivateNetwork] = useState(false)

  const [varName, setVarName] = useState('')
  const [varValue, setVarValue] = useState('')
  const [varBusy, setVarBusy] = useState(false)

  const [editingVar, setEditingVar] = useState<EnvVar | null>(null)
  const [editValue, setEditValue] = useState('')
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)

  const applyEnvironment = (next: Environment): void => {
    setEnvironment(next)
    setName(next.name)
    setStartUrl(next.startUrl)
    setOriginsText(next.allowedOrigins.join('\n'))
    setAllowPrivateNetwork(next.allowPrivateNetwork)
  }

  const load = async (): Promise<void> => {
    try {
      const [environmentResponse, varsResponse] = await Promise.all([
        apiRequest<{ environment: Environment }>(`/api/environments/${id}`, 'GET', undefined),
        apiRequest<{ vars: EnvVar[] }>(`/api/environments/${id}/vars`, 'GET', undefined),
      ])
      applyEnvironment(environmentResponse.environment)
      setVars(varsResponse.vars)
    } catch (loadError) {
      setError(messageOf(loadError))
    }
  }

  useEffect(() => {
    void load()
  }, [id])

  const save = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const allowedOrigins = originsText
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
      const response = await apiRequest<{ environment: Environment }>(
        `/api/environments/${id}`,
        'PATCH',
        { name, startUrl, allowedOrigins, allowPrivateNetwork },
      )
      applyEnvironment(response.environment)
      setNotice('环境已保存')
    } catch (saveError) {
      setError(messageOf(saveError))
    } finally {
      setSaving(false)
    }
  }

  const saveVar = async (): Promise<void> => {
    setVarBusy(true)
    setError(null)
    setNotice(null)
    try {
      const response = await apiRequest<{ vars: EnvVar[] }>(
        `/api/environments/${id}/vars`,
        'PUT',
        { vars: [{ name: varName.trim(), value: varValue }] },
      )
      setVars(response.vars)
      setVarName('')
      setVarValue('')
      setNotice('环境变量已更新')
    } catch (varError) {
      setError(messageOf(varError))
    } finally {
      setVarBusy(false)
    }
  }

  const saveEditedVar = async (): Promise<void> => {
    if (editingVar === null) return
    setEditBusy(true)
    setEditError(null)
    try {
      const response = await apiRequest<{ vars: EnvVar[] }>(
        `/api/environments/${id}/vars`,
        'PUT',
        { vars: [{ name: editingVar.name, value: editValue }] },
      )
      setVars(response.vars)
      setNotice(`环境变量 ${editingVar.name} 已更新`)
      setEditingVar(null)
      setEditValue('')
    } catch (editFailure) {
      setEditError(messageOf(editFailure))
    } finally {
      setEditBusy(false)
    }
  }

  const removeVar = async (variable: EnvVar): Promise<void> => {
    if (!window.confirm(`删除环境变量 ${variable.name}？`)) return
    try {
      await apiRequest(
        `/api/environments/${id}/vars/${encodeURIComponent(variable.name)}`,
        'DELETE',
        undefined,
      )
      setVars((current) => current.filter((item) => item.name !== variable.name))
    } catch (removeError) {
      setError(messageOf(removeError))
    }
  }

  const removeEnvironment = async (): Promise<void> => {
    if (environment === null) return
    if (!window.confirm(`删除环境「${environment.name}」？关联的录制和工具也会被删除。`)) return
    try {
      await apiRequest(`/api/environments/${id}`, 'DELETE', undefined)
      navigate('/environments')
    } catch (removeError) {
      setError(messageOf(removeError))
    }
  }

  if (environment === null) {
    return (
      <div className="page">
        <BackLink to="/environments">环境</BackLink>
        {error === null ? <Spinner /> : <Notice kind="error">{error}</Notice>}
      </div>
    )
  }

  return (
    <div className="page">
      <BackLink to="/environments">环境</BackLink>
      <PageHeader
        title={environment.name}
        subtitle={`${environment.varCount} 个变量 · ${environment.toolCount} 个工具`}
        actions={
          <>
            <button className="btn" type="button" onClick={() => void removeEnvironment()}>
              删除环境
            </button>
            <button
              className="btn btn-primary"
              type="button"
              onClick={() => void save()}
              disabled={saving}
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </>
        }
      />
      <div className="stack">
        {notice === null ? null : <Notice kind="ok">{notice}</Notice>}
        {error === null ? null : <Notice kind="error">{error}</Notice>}

        <section className="panel">
          <div className="panel-head">
            <h2>基本信息</h2>
          </div>
          <div className="panel-body stack">
            <div className="form-row">
              <Field label="名称">
                <input className="input" value={name} onChange={(event) => setName(event.target.value)} />
              </Field>
              <Field label="起始地址">
                <input
                  className="input input-mono"
                  value={startUrl}
                  onChange={(event) => setStartUrl(event.target.value)}
                />
              </Field>
            </div>
            <Field
              label="允许访问的域名"
              hint="每行一个 origin，服务端重放只会访问这里的地址。重定向的每一跳都会重新校验。"
            >
              <textarea
                className="textarea input-mono"
                rows={4}
                value={originsText}
                onChange={(event) => setOriginsText(event.target.value)}
              />
            </Field>
            <label className="check">
              <input
                type="checkbox"
                checked={allowPrivateNetwork}
                onChange={(event) => setAllowPrivateNetwork(event.target.checked)}
              />
              <span>
                允许访问内网地址
                <span className="small muted" style={{ display: 'block' }}>
                  开启后不再拦截 127.0.0.1、10.x、192.168.x 等私网目标。
                </span>
              </span>
            </label>
          </div>
        </section>

        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>环境变量</h2>
              <div className="small muted" style={{ marginTop: 3 }}>
                工具里通过 {'{{ env.NAME }}'} 引用。如果工具写成 Authorization: Bearer {'{{ env.NAME }}'}，变量值只填 token，不要带 Bearer 前缀；值写入后不会再回显。
              </div>
            </div>
          </div>
          <div className="panel-body stack">
            <div className="kv-row-header vars">
              <span>名称</span>
              <span>值</span>
              <span>更新时间</span>
              <span />
            </div>
            {vars.length === 0 ? (
              <EmptyState title="还没有变量">
                登录态、API Token 都放在这里，由你或外部系统通过 API 维护。
              </EmptyState>
            ) : (
              vars.map((variable) => (
                <div className="kv-row vars" key={variable.name}>
                  <span className="mono">{variable.name}</span>
                  <span className="mono muted">{variable.masked}</span>
                  <span className="small muted">{formatTime(variable.updatedAt)}</span>
                  <div className="row">
                    <button
                      className="btn btn-sm"
                      type="button"
                      onClick={() => {
                        setEditingVar(variable)
                        setEditValue('')
                        setEditError(null)
                      }}
                    >
                      编辑
                    </button>
                    <button
                      className="btn btn-ghost btn-sm"
                      type="button"
                      onClick={() => void removeVar(variable)}
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))
            )}
            <div className="kv-row vars" style={{ marginTop: 8 }}>
              <input
                className="input input-mono"
                placeholder="NAME"
                value={varName}
                onChange={(event) => setVarName(event.target.value)}
              />
              <input
                className="input input-mono"
                placeholder="值"
                type="password"
                value={varValue}
                onChange={(event) => setVarValue(event.target.value)}
              />
              <button
                className="btn"
                type="button"
                disabled={varBusy || varName.trim() === '' || varValue === ''}
                onClick={() => void saveVar()}
              >
                {varBusy ? '保存中…' : '保存变量'}
              </button>
            </div>
            <Notice kind="info">
              外部系统可以携带带 <span className="mono">env:write</span> 权限的 API Key 调用{' '}
              <span className="mono">PUT /api/environments/{environment.id}/vars</span>{' '}
              批量刷新令牌，不需要登录控制台。
            </Notice>
          </div>
        </section>
      </div>

      {editingVar === null ? null : (
        <Modal
          title={`编辑环境变量 ${editingVar.name}`}
          onClose={() => setEditingVar(null)}
          footer={
            <>
              <button className="btn" type="button" onClick={() => setEditingVar(null)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                type="button"
                disabled={editBusy || editValue === ''}
                onClick={() => void saveEditedVar()}
              >
                {editBusy ? '保存中…' : '保存新值'}
              </button>
            </>
          }
        >
          {editError === null ? null : <Notice kind="error">{editError}</Notice>}
          <Notice kind="info">
            当前值不会回显。保存后立即覆盖旧值，正在使用它的工具下一次调用就会读到新值。
          </Notice>
          <Field label="新值">
            <input
              className="input input-mono"
              type="password"
              value={editValue}
              autoFocus
              onChange={(event) => setEditValue(event.target.value)}
            />
          </Field>
          <div className="small muted">
            名称不可修改，工具通过 {'{{ env.' + editingVar.name + ' }}'} 引用它；如需改名，请删除后重新创建。
          </div>
        </Modal>
      )}
    </div>
  )
}
