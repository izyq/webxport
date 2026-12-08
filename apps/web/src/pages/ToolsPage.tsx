import { useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { apiRequest, formatTime, messageOf } from '../api'
import { ToolBundleExportModal } from '../components/ToolBundleExportModal'
import { ToolBundleImportModal } from '../components/ToolBundleImportModal'
import { EmptyState, Field, Modal, Notice, PageHeader, Spinner, StatusChip } from '../components/ui'
import type { Environment, ToolSummary } from '../types'

export function ToolsPage(): React.JSX.Element {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const filterEnvironmentId = searchParams.get('environmentId') ?? ''
  const bundleMode = searchParams.get('bundle')
  const [tools, setTools] = useState<ToolSummary[] | null>(null)
  const [environments, setEnvironments] = useState<Environment[]>([])
  const [error, setError] = useState<string | null>(null)
  const [bundleNotice, setBundleNotice] = useState<string | null>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [environmentId, setEnvironmentId] = useState('')
  const [busy, setBusy] = useState(false)
  const [modalError, setModalError] = useState<string | null>(null)
  const filterEnvironment = environments.find((environment) => environment.id === filterEnvironmentId)
  const visibleTools = filterEnvironmentId === ''
    ? tools
    : (tools?.filter((tool) => tool.environmentId === filterEnvironmentId) ?? null)

  const loadData = async (): Promise<void> => {
    try {
      const [toolsResponse, envResponse] = await Promise.all([
        apiRequest<{ tools: ToolSummary[] }>('/api/tools', 'GET', undefined),
        apiRequest<{ environments: Environment[] }>('/api/environments', 'GET', undefined),
      ])
      setTools(toolsResponse.tools)
      setEnvironments(envResponse.environments)
      if (envResponse.environments.length === 1 && envResponse.environments[0] !== undefined) {
        setEnvironmentId(envResponse.environments[0].id)
      }
    } catch (loadError) {
      setError(messageOf(loadError))
    }
  }

  useEffect(() => {
    void loadData()
  }, [])

  useEffect(() => {
    if (bundleMode === 'export') {
      setExportOpen(true)
      setImportOpen(false)
    } else if (bundleMode === 'import') {
      setImportOpen(true)
      setExportOpen(false)
    }
  }, [bundleMode])

  const openBundle = (mode: 'export' | 'import'): void => {
    const next = new URLSearchParams(searchParams)
    next.set('bundle', mode)
    setSearchParams(next)
    setBundleNotice(null)
    setExportOpen(mode === 'export')
    setImportOpen(mode === 'import')
  }

  const closeBundle = (): void => {
    setExportOpen(false)
    setImportOpen(false)
    if (searchParams.has('bundle')) {
      const next = new URLSearchParams(searchParams)
      next.delete('bundle')
      setSearchParams(next)
    }
  }

  const create = async (): Promise<void> => {
    setBusy(true)
    setModalError(null)
    try {
      const response = await apiRequest<{ tool: { tool: { id: string } } }>(
        '/api/tools',
        'POST',
        { name, description, environmentId },
      )
      setCreating(false)
      navigate({ pathname: `/tools/${response.tool.tool.id}`, search: searchParams.toString() })
    } catch (createError) {
      setModalError(messageOf(createError))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (tool: ToolSummary): Promise<void> => {
    if (!window.confirm(`删除工具「${tool.name}」？已发布的版本和运行记录会一并删除。`)) return
    try {
      await apiRequest(`/api/tools/${tool.id}`, 'DELETE', undefined)
      setTools((current) =>
        current === null ? null : current.filter((item) => item.id !== tool.id),
      )
    } catch (removeError) {
      setError(messageOf(removeError))
    }
  }

  return (
    <div className="page">
      <PageHeader
        title="工具"
        subtitle="每个工具是一段可版本化的多步接口流程，通过 MCP 暴露给 AI 调用。"
        actions={
          <>
            {tools === null ? null : (
              <label className="row">
                <span className="field-label nowrap">筛选环境</span>
                <select
                  className="select"
                  value={filterEnvironmentId}
                  onChange={(event) => {
                    const id = event.target.value
                    setSearchParams(id === '' ? {} : { environmentId: id })
                  }}
                >
                  <option value="">全部环境</option>
                  {filterEnvironmentId !== '' && filterEnvironment === undefined ? (
                    <option value={filterEnvironmentId} disabled>环境不存在</option>
                  ) : null}
                  {environments.map((environment) => (
                    <option key={environment.id} value={environment.id}>
                      {environment.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button className="btn" type="button" onClick={() => openBundle('export')}>
              导出工具包
            </button>
            <button className="btn" type="button" onClick={() => openBundle('import')}>
              导入工具包
            </button>
            <button
              className="btn btn-primary"
              type="button"
              onClick={() => {
                if (filterEnvironment !== undefined) setEnvironmentId(filterEnvironment.id)
                setCreating(true)
              }}
            >
              新建工具
            </button>
          </>
        }
      />
      {error === null ? null : <Notice kind="error">{error}</Notice>}
      {bundleNotice === null ? null : <Notice kind="ok">{bundleNotice}</Notice>}
      {visibleTools === null ? (
        <Spinner />
      ) : visibleTools.length === 0 ? (
        <div className="panel">
          {filterEnvironmentId === '' ? (
            <EmptyState title="还没有工具">
              从一次录制生成工具，是这里最常见的起点；也可以先建一个空白工具手动配置。
            </EmptyState>
          ) : (
            <EmptyState title={filterEnvironment === undefined ? '环境不存在' : '此环境还没有工具'} />
          )}
        </div>
      ) : (
        <div className="panel table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>名称</th>
                <th>标识</th>
                <th>环境</th>
                <th>状态</th>
                <th>版本</th>
                <th>更新时间</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {visibleTools.map((tool) => (
                <tr
                  key={tool.id}
                  className="clickable"
                  onClick={() => navigate({ pathname: `/tools/${tool.id}`, search: searchParams.toString() })}
                >
                  <td>
                    <strong>{tool.name}</strong>
                    {tool.description === '' ? null : (
                      <div className="small muted" style={{ maxWidth: 460 }}>
                        {tool.description}
                      </div>
                    )}
                  </td>
                  <td className="mono">{tool.slug}</td>
                  <td className="small">{tool.environmentName}</td>
                  <td>
                    <StatusChip status={tool.status} />
                  </td>
                  <td className="small muted">
                    {tool.currentVersionId === null ? '未发布' : '已发布'}
                  </td>
                  <td className="small muted">{formatTime(tool.updatedAt)}</td>
                  <td style={{ textAlign: 'right' }}>
                    <button
                      className="btn btn-ghost btn-sm"
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation()
                        void remove(tool)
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
          title="新建工具"
          onClose={() => setCreating(false)}
          footer={
            <>
              <button className="btn" type="button" onClick={() => setCreating(false)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                type="button"
                disabled={busy || name.trim() === '' || environmentId === ''}
                onClick={() => void create()}
              >
                {busy ? '创建中…' : '创建'}
              </button>
            </>
          }
        >
          {modalError === null ? null : <Notice kind="error">{modalError}</Notice>}
          <Field label="名称" hint="例如：按状态导出订单">
            <input
              className="input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoFocus
            />
          </Field>
          <Field label="描述" hint="这段描述会直接展示给 AI，写清楚工具做什么、返回什么。">
            <textarea
              className="textarea"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </Field>
          <Field label="环境">
            <select
              className="select"
              value={environmentId}
              onChange={(event) => setEnvironmentId(event.target.value)}
            >
              <option value="">选择环境</option>
              {environments.map((environment) => (
                <option key={environment.id} value={environment.id}>
                  {environment.name}
                </option>
              ))}
            </select>
          </Field>
          {environments.length === 0 ? (
            <Notice kind="warn">还没有环境，先去「环境」页创建一个。</Notice>
          ) : null}
        </Modal>
      ) : null}

      {exportOpen && tools !== null ? (
        <ToolBundleExportModal
          environments={environments}
          tools={tools}
          initialEnvironmentId={filterEnvironmentId}
          onClose={closeBundle}
          onExported={setBundleNotice}
        />
      ) : null}

      {importOpen && tools !== null ? (
        <ToolBundleImportModal
          environments={environments}
          initialEnvironmentId={filterEnvironmentId}
          onClose={closeBundle}
          onImported={() => {
            void loadData()
          }}
        />
      ) : null}
    </div>
  )
}
