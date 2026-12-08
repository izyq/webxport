import { useState } from 'react'
import { downloadToolBundle, messageOf } from '../api'
import { EmptyState, Field, Modal, Notice, StatusChip } from '../components/ui'
import type { Environment, ToolSummary } from '../types'

interface ToolBundleExportModalProps {
  environments: Environment[]
  tools: ToolSummary[]
  initialEnvironmentId: string
  onClose: () => void
  onExported: (message: string) => void
}

/** 导出分两步：先选择环境与工具，再确认明文变量与凭证风险。 */
export function ToolBundleExportModal(props: ToolBundleExportModalProps): React.JSX.Element {
  const [environmentId, setEnvironmentId] = useState(
    props.environments.some((environment) => environment.id === props.initialEnvironmentId)
      ? props.initialEnvironmentId
      : (props.environments[0]?.id ?? ''),
  )
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set())
  const [step, setStep] = useState<'select' | 'confirm'>('select')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const environment = props.environments.find((item) => item.id === environmentId)
  const environmentTools = props.tools.filter((tool) => tool.environmentId === environmentId)
  const selectedTools = environmentTools.filter((tool) => selectedIds.has(tool.id))
  const allSelected =
    environmentTools.length > 0 && environmentTools.every((tool) => selectedIds.has(tool.id))

  const toggleTool = (toolId: string): void => {
    setSelectedIds((current) => {
      const next = new Set(current)
      if (next.has(toolId)) next.delete(toolId)
      else next.add(toolId)
      return next
    })
  }

  const download = async (): Promise<void> => {
    if (environment === undefined || selectedTools.length === 0) return
    setBusy(true)
    setError(null)
    try {
      await downloadToolBundle(
        environment.id,
        selectedTools.map((tool) => tool.id),
      )
      props.onExported('工具包已开始下载，文件包含明文环境变量，请妥善保管')
      props.onClose()
    } catch (downloadError) {
      setError(messageOf(downloadError))
    } finally {
      setBusy(false)
    }
  }

  const footer =
    step === 'select' ? (
      <>
        <button className="btn" type="button" onClick={props.onClose}>
          取消
        </button>
        <button
          className="btn btn-primary"
          type="button"
          disabled={environment === undefined || selectedTools.length === 0}
          onClick={() => {
            setError(null)
            setStep('confirm')
          }}
        >
          下一步
        </button>
      </>
    ) : (
      <>
        <button className="btn" type="button" onClick={() => setStep('select')} disabled={busy}>
          上一步
        </button>
        <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void download()}>
          {busy ? '导出中…' : '确认并下载'}
        </button>
      </>
    )

  return (
    <Modal
      title={step === 'select' ? '导出工具包' : '确认导出内容'}
      maxWidth={760}
      onClose={props.onClose}
      footer={footer}
    >
      {error === null ? null : <Notice kind="error">{error}</Notice>}
      {step === 'select' ? (
        <>
          <Field
            label="来源环境"
            hint="一个工具包只包含一个环境中的工具，并携带该环境的全部变量名和值。"
          >
            <select
              className="select"
              value={environmentId}
              onChange={(event) => {
                setEnvironmentId(event.target.value)
                setSelectedIds(new Set())
                setError(null)
              }}
            >
              <option value="">选择环境</option>
              {props.environments.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </Field>
          {props.environments.length === 0 ? (
            <Notice kind="warn">还没有环境，请先创建环境并添加工具。</Notice>
          ) : null}
          {environment === undefined ? null : (
            <section className="bundle-section">
              <div className="subhead">
                <div>
                  <strong>选择工具</strong>
                  <div className="small muted">
                    该环境共 {environment.varCount} 个变量、{environmentTools.length} 个工具
                  </div>
                </div>
                <button
                  className="btn btn-ghost btn-sm"
                  type="button"
                  disabled={environmentTools.length === 0}
                  onClick={() =>
                    setSelectedIds(
                      allSelected
                        ? new Set()
                        : new Set(environmentTools.map((tool) => tool.id)),
                    )
                  }
                >
                  {allSelected ? '取消全选' : '全选'}
                </button>
              </div>
              {environmentTools.length === 0 ? (
                <EmptyState title="此环境还没有工具" />
              ) : (
                <div className="bundle-list">
                  {environmentTools.map((tool) => (
                    <label className="bundle-row bundle-row-check" key={tool.id}>
                      <input
                        type="checkbox"
                        checked={selectedIds.has(tool.id)}
                        onChange={() => toggleTool(tool.id)}
                      />
                      <span className="bundle-row-main">
                        <strong>{tool.name}</strong>
                        <span className="small muted mono">{tool.slug}</span>
                      </span>
                      <StatusChip status={tool.status} />
                      <span className="small muted">
                        {tool.currentVersionId === null ? '未发布' : '已发布'}
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </section>
          )}
        </>
      ) : (
        <>
          <Notice kind="warn">
            即将导出 <strong>{environment?.varCount ?? 0} 个环境变量的真实值（明文）</strong>
            ，以及所选工具的请求模板和脚本。请求与脚本中可能包含账号、Token 或其他凭证；下载文件为
            .webxport.json 明文 JSON，请仅在可信设备上保存和传输。
          </Notice>
          <section className="bundle-section">
            <div className="subhead">
              <strong>导出清单</strong>
              <span className="small muted">
                {environment?.name ?? ''} · {selectedTools.length} 个工具
              </span>
            </div>
            <div className="bundle-list">
              {selectedTools.map((tool) => (
                <div className="bundle-row" key={tool.id}>
                  <span className="bundle-row-main">
                    <strong>{tool.name}</strong>
                    <span className="small muted mono">{tool.slug}</span>
                  </span>
                  <StatusChip status={tool.status} />
                  <span className="small muted">
                    {tool.currentVersionId === null ? '无发布版' : '含发布版'}
                  </span>
                </div>
              ))}
            </div>
          </section>
          <div className="small muted">
            工具包不会包含录制、历史版本、运行记录、生成文件、账号、会话或 API Key。
          </div>
        </>
      )}
    </Modal>
  )
}
