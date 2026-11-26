import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiRequest, formatTime, messageOf } from '../api'
import { EnvironmentToolsLink } from '../components/EnvironmentToolsLink'
import { EmptyState, Field, Modal, Notice, PageHeader, Spinner } from '../components/ui'
import type { Environment } from '../types'

export function EnvironmentsPage(): React.JSX.Element {
  const navigate = useNavigate()
  const [environments, setEnvironments] = useState<Environment[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [startUrl, setStartUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [modalError, setModalError] = useState<string | null>(null)

  const load = async (): Promise<void> => {
    try {
      const response = await apiRequest<{ environments: Environment[] }>(
        '/api/environments',
        'GET',
        undefined,
      )
      setEnvironments(response.environments)
    } catch (loadError) {
      setError(messageOf(loadError))
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const create = async (): Promise<void> => {
    setBusy(true)
    setModalError(null)
    try {
      const response = await apiRequest<{ environment: Environment }>(
        '/api/environments',
        'POST',
        { name, startUrl },
      )
      setCreating(false)
      setName('')
      setStartUrl('')
      navigate(`/environments/${response.environment.id}`)
    } catch (createError) {
      setModalError(messageOf(createError))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (environment: Environment): Promise<void> => {
    if (!window.confirm(`删除环境「${environment.name}」？关联的录制和工具也会被删除。`)) return
    try {
      await apiRequest(`/api/environments/${environment.id}`, 'DELETE', undefined)
      await load()
    } catch (removeError) {
      setError(messageOf(removeError))
    }
  }

  return (
    <div className="page">
      <PageHeader
        title="环境"
        subtitle="每个环境代表一个被录制的系统，包含独立的登录态变量。"
        actions={
          <button className="btn btn-primary" type="button" onClick={() => setCreating(true)}>
            新建环境
          </button>
        }
      />
      {error === null ? null : <Notice kind="error">{error}</Notice>}
      {environments === null ? (
        <Spinner />
      ) : environments.length === 0 ? (
        <div className="panel">
          <EmptyState title="还没有环境">
            先创建一个环境，把登录态变量放进去，然后开始录制。
          </EmptyState>
        </div>
      ) : (
        <div className="panel table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>名称</th>
                <th>起始地址</th>
                <th className="num">变量</th>
                <th>工具</th>
                <th>更新时间</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {environments.map((environment) => (
                <tr
                  key={environment.id}
                  className="clickable"
                  onClick={() => navigate(`/environments/${environment.id}`)}
                >
                  <td>
                    <strong>{environment.name}</strong>
                  </td>
                  <td className="mono">{environment.startUrl}</td>
                  <td className="num">{environment.varCount}</td>
                  <td>
                    <EnvironmentToolsLink environment={environment} compact />
                  </td>
                  <td className="small muted">{formatTime(environment.updatedAt)}</td>
                  <td>
                    <button
                      className="btn btn-ghost btn-sm"
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation()
                        void remove(environment)
                      }}
                    >
                      删除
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
          title="新建环境"
          onClose={() => setCreating(false)}
          footer={
            <>
              <button className="btn" type="button" onClick={() => setCreating(false)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                type="button"
                disabled={busy || name.trim() === '' || startUrl.trim() === ''}
                onClick={() => void create()}
              >
                {busy ? '创建中…' : '创建'}
              </button>
            </>
          }
        >
          {modalError === null ? null : <Notice kind="error">{modalError}</Notice>}
          <Field label="名称" hint="例如：内部 ERP">
            <input
              className="input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoFocus
            />
          </Field>
          <Field label="起始地址" hint="录制窗口会打开这个地址。">
            <input
              className="input input-mono"
              value={startUrl}
              placeholder="https://erp.example.com"
              onChange={(event) => setStartUrl(event.target.value)}
            />
          </Field>
        </Modal>
      ) : null}
    </div>
  )
}
