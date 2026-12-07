import { useEffect, useState } from 'react'
import { apiRequest, formatTime, messageOf } from '../api'
import { EmptyState, Field, Modal, Notice, PageHeader, Spinner } from '../components/ui'
import type { ApiKeySummary } from '../types'

export function KeysPage(): React.JSX.Element {
  const [keys, setKeys] = useState<ApiKeySummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [envWrite, setEnvWrite] = useState(true)
  const [mcp, setMcp] = useState(true)
  const [busy, setBusy] = useState(false)
  const [createdToken, setCreatedToken] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const load = async (): Promise<void> => {
    try {
      const response = await apiRequest<{ keys: ApiKeySummary[] }>('/api/keys', 'GET', undefined)
      setKeys(response.keys)
    } catch (loadError) {
      setError(messageOf(loadError))
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const create = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const scopes: string[] = []
      if (envWrite) scopes.push('env:write')
      if (mcp) scopes.push('mcp')
      const response = await apiRequest<{ key: { token: string } }>('/api/keys', 'POST', {
        name,
        scopes,
      })
      setCreatedToken(response.key.token)
      setCreating(false)
      setName('')
      setCopied(false)
      await load()
    } catch (createError) {
      setError(messageOf(createError))
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (key: ApiKeySummary): Promise<void> => {
    if (!window.confirm(`撤销 API Key「${key.name}」？使用它的外部系统会立即失效。`)) return
    try {
      await apiRequest(`/api/keys/${key.id}`, 'DELETE', undefined)
      await load()
    } catch (revokeError) {
      setError(messageOf(revokeError))
    }
  }

  const copy = async (): Promise<void> => {
    if (createdToken === null) return
    await navigator.clipboard.writeText(createdToken)
    setCopied(true)
  }

  return (
    <div className="page">
      <PageHeader
        title="API Key"
        subtitle="用于 MCP 客户端连接、正式业务 API 调用，以及外部系统推送环境变量。密钥只在创建时显示一次。"
        actions={
          <button className="btn btn-primary" type="button" onClick={() => setCreating(true)}>
            创建 API Key
          </button>
        }
      />
      {error === null ? null : <Notice kind="error">{error}</Notice>}
      {createdToken === null ? null : (
        <div style={{ marginBottom: 16 }}>
          <Notice kind="warn">
            <div className="row-between">
              <span>请立即复制并保存，关闭后不会再次显示。</span>
              <button className="btn btn-sm" type="button" onClick={() => void copy()}>
                {copied ? '已复制' : '复制密钥'}
              </button>
            </div>
            <div className="code" style={{ marginTop: 8 }}>
              {createdToken}
            </div>
          </Notice>
        </div>
      )}
      {keys === null ? (
        <Spinner />
      ) : keys.length === 0 ? (
        <div className="panel">
          <EmptyState title="还没有 API Key">
            给 MCP 客户端或正式业务 API 创建一个带 mcp 权限的 Key；给外部令牌刷新系统创建一个带 env:write 权限的 Key。
          </EmptyState>
        </div>
      ) : (
        <div className="panel table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>名称</th>
                <th>前缀</th>
                <th>权限</th>
                <th>最近使用</th>
                <th>创建时间</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {keys.map((key) => (
                <tr key={key.id}>
                  <td>
                    <strong>{key.name}</strong>
                  </td>
                  <td className="mono">{key.prefix}…</td>
                  <td>
                    <div className="row" style={{ flexWrap: 'wrap' }}>
                      {key.scopes.map((scope) => (
                        <span className="chip" key={scope}>
                          {scope}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td className="small muted">
                    {key.lastUsedAt === null ? '从未使用' : formatTime(key.lastUsedAt)}
                  </td>
                  <td className="small muted">{formatTime(key.createdAt)}</td>
                  <td>
                    <button
                      className="btn btn-ghost btn-sm"
                      type="button"
                      onClick={() => void revoke(key)}
                    >
                      撤销
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {creating ? (
        <Modal
          title="创建 API Key"
          onClose={() => setCreating(false)}
          footer={
            <>
              <button className="btn" type="button" onClick={() => setCreating(false)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                type="button"
                disabled={busy || name.trim() === '' || (!envWrite && !mcp)}
                onClick={() => void create()}
              >
                {busy ? '创建中…' : '创建'}
              </button>
            </>
          }
        >
          <Field label="名称" hint="例如：Claude Desktop、令牌刷新服务">
            <input
              className="input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoFocus
            />
          </Field>
          <label className="check">
            <input
              type="checkbox"
              checked={envWrite}
              onChange={(event) => setEnvWrite(event.target.checked)}
            />
            <span>
              env:write
              <span className="small muted" style={{ display: 'block' }}>
                允许通过 API 批量更新环境变量。
              </span>
            </span>
          </label>
          <label className="check">
            <input type="checkbox" checked={mcp} onChange={(event) => setMcp(event.target.checked)} />
            <span>
              mcp
              <span className="small muted" style={{ display: 'block' }}>
                允许连接 /mcp 和调用正式业务 API 中已发布的工具。
              </span>
            </span>
          </label>
        </Modal>
      ) : null}
    </div>
  )
}
