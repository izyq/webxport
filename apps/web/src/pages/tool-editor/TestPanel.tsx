import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import type { JsonValue } from '@webxport/core/browser'
import { apiRequest, messageOf, shortPath } from '../../api'
import { Notice } from '../../components/ui'
import type { RunnerResult } from '../../types'
import { defaultInputValues, type MutableSpec } from './helpers'

interface TestPanelProps {
  toolId: string
  spec: MutableSpec
}

export function TestPanel(props: TestPanelProps): React.JSX.Element {
  const { spec } = props
  const signature = Object.keys(spec.inputSchema.properties).join(',')
  const specSignature = JSON.stringify(spec)
  const [values, setValues] = useState<Record<string, string>>(() => defaultInputValues(spec))
  const [completed, setCompleted] = useState<{ specSignature: string; result: RunnerResult } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const result = completed?.specSignature === specSignature ? completed.result : null

  useEffect(() => {
    setValues(defaultInputValues(spec))
    setError(null)
  }, [signature])

  useEffect(() => {
    setCompleted(null)
    setError(null)
  }, [specSignature])

  const run = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setCompleted(null)
    const inputs: Record<string, JsonValue> = {}
    for (const [name, property] of Object.entries(spec.inputSchema.properties)) {
      const raw = values[name] ?? ''
      if (raw === '' && !spec.inputSchema.required.includes(name)) continue
      if (property.type === 'number') {
        const numeric = Number(raw)
        if (!Number.isFinite(numeric)) {
          setError(`参数 ${name} 必须是数字`)
          setBusy(false)
          return
        }
        inputs[name] = numeric
      } else if (property.type === 'boolean') {
        inputs[name] = raw === 'true'
      } else {
        inputs[name] = raw
      }
    }
    try {
      const response = await apiRequest<{ result: RunnerResult }>(
        `/api/tools/${props.toolId}/test`,
        'POST',
        { inputs, spec },
      )
      setCompleted({ specSignature, result: response.result })
    } catch (runError) {
      setError(messageOf(runError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-head">
          <div>
            <h2>试运行</h2>
            <div className="small muted" style={{ marginTop: 3 }}>
              使用服务端和当前环境变量执行，测试的是未保存的编辑结果。
            </div>
          </div>
          <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void run()}>
            {busy ? '执行中…' : '运行'}
          </button>
        </div>
        <div className="panel-body stack">
          {Object.keys(spec.inputSchema.properties).length === 0 ? (
            <div className="small muted">这个工具没有输入参数。</div>
          ) : (
            <div className="form-row">
              {Object.entries(spec.inputSchema.properties).map(([name, property]) => {
                const required = spec.inputSchema.required.includes(name)
                const value = values[name] ?? ''
                return (
                  <label className="field" key={name}>
                    <span className="field-label">
                      {name}
                      {required ? <span style={{ color: 'var(--record)' }}> *</span> : null}
                      <span className="mono muted" style={{ marginLeft: 6 }}>
                        {property.type}
                      </span>
                    </span>
                    {property.enum !== undefined ? (
                      <select
                        className="select"
                        value={value}
                        onChange={(event) =>
                          setValues((current) => ({ ...current, [name]: event.target.value }))
                        }
                      >
                        <option value="">选择</option>
                        {property.enum.map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                      </select>
                    ) : property.type === 'boolean' ? (
                      <label className="check">
                        <input
                          type="checkbox"
                          checked={value === 'true'}
                          onChange={(event) =>
                            setValues((current) => ({
                              ...current,
                              [name]: event.target.checked ? 'true' : 'false',
                            }))
                          }
                        />
                        <span className="small muted">{property.description}</span>
                      </label>
                    ) : (
                      <input
                        className="input input-mono"
                        type={property.type === 'number' ? 'number' : 'text'}
                        value={value}
                        placeholder={property.description}
                        onChange={(event) =>
                          setValues((current) => ({ ...current, [name]: event.target.value }))
                        }
                      />
                    )}
                  </label>
                )
              })}
            </div>
          )}
          {error === null ? null : <Notice kind="error">{error}</Notice>}
        </div>
      </div>

      {result === null ? null : (
        <div className="panel">
          <div className="panel-head">
            <h2>执行结果</h2>
            <div className="row">
              <span className={`chip ${result.ok ? 'ok' : 'live'}`}>
                {result.ok ? '成功' : '失败'}
              </span>
              <span className="small muted">{result.durationMs} ms</span>
              <Link className="btn btn-sm" to={`/runs/${result.runId}`}>
                查看运行记录
              </Link>
            </div>
          </div>
          <div className="panel-body stack">
            {result.ok ? null : (
              <Notice kind="error">
                <span className="mono">{result.errorCode}</span> · {result.errorMessage}
              </Notice>
            )}
            {result.steps.length === 0 ? null : (
              <div className="trace">
                {result.steps.map((step, index) => (
                  <div className="trace-row" key={`${step.stepId}-${index}`}>
                    <span className="mono muted">{String(index + 1).padStart(2, '0')}</span>
                    <div style={{ minWidth: 0 }}>
                      <div className="row">
                        <span className="mono small">{step.stepId}</span>
                        {step.kind === 'poll' ? <span className="chip muted">轮询</span> : null}
                        {step.error === null ? null : (
                          <span className="small" style={{ color: 'var(--error)' }}>
                            {step.error}
                          </span>
                        )}
                      </div>
                      <div className="mono small muted" style={{ wordBreak: 'break-all' }}>
                        {step.method === null ? '' : `${step.method} `}
                        {step.url === null ? '' : shortPath(step.url)}
                      </div>
                      {Object.keys(step.extracted).length === 0 ? null : (
                        <div className="mono small muted" style={{ marginTop: 3 }}>
                          输出 {JSON.stringify(step.extracted)}
                        </div>
                      )}
                      {step.scriptLogs === undefined || step.scriptLogs.length === 0 ? null : (
                        <details>
                          <summary className="small">脚本日志（{step.scriptLogs.length} 行）</summary>
                          <pre className="code">{step.scriptLogs.join('\n')}</pre>
                        </details>
                      )}
                    </div>
                    <span className={`trace-status ${step.status !== null && step.status < 400 ? 'ok' : 'bad'}`}>
                      {step.status ?? '—'}
                    </span>
                    <span className="num muted">{step.durationMs} ms</span>
                  </div>
                ))}
              </div>
            )}
            {result.artifact === null ? null : (
              <div className="row-between">
                <div>
                  <div className="mono">{result.artifact.filename}</div>
                  <div className="small muted">
                    {result.artifact.contentType} · {result.artifact.size} 字节
                  </div>
                </div>
                <a className="btn" href={result.artifact.url} download>
                  下载文件
                </a>
              </div>
            )}
            {result.output === null ? null : (
              <pre className="code code-tall">{JSON.stringify(result.output, null, 2)}</pre>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
