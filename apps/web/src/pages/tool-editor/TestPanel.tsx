import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import type { JsonValue } from '@webxport/core/browser'
import { apiRequest, messageOf, shortPath } from '../../api'
import { Notice } from '../../components/ui'
import type { RunnerResult } from '../../types'
import type { MutableSpec } from './helpers'

interface TestPanelProps {
  toolId: string
  spec: MutableSpec
}

export function TestPanel(props: TestPanelProps): React.JSX.Element {
  const { spec } = props
  const inputNames = Object.keys(spec.inputSchema.properties)
  const signature = inputNames.join(',')
  const specSignature = JSON.stringify(spec)
  const [values, setValues] = useState<Record<string, string | undefined>>({})
  const [completed, setCompleted] = useState<{ specSignature: string; result: RunnerResult } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [defaultsNotice, setDefaultsNotice] = useState<string | null>(null)
  const [loadingDefaults, setLoadingDefaults] = useState(false)
  const [busy, setBusy] = useState(false)
  const result = completed?.specSignature === specSignature ? completed.result : null

  useEffect(() => {
    setValues({})
    setError(null)
  }, [signature])

  useEffect(() => {
    setCompleted(null)
    setError(null)
    setDefaultsNotice(null)
  }, [specSignature])

  const fillDefaults = async (): Promise<void> => {
    setLoadingDefaults(true)
    setError(null)
    setDefaultsNotice(null)
    try {
      const { defaults } = await apiRequest<{ defaults: Record<string, string | number | boolean> }>(
        `/api/tools/${props.toolId}/test/defaults`,
        'POST',
        { spec },
      )
      const entries = Object.entries(defaults)
      if (entries.length === 0) {
        setDefaultsNotice('当前参数没有可用的录制值。')
        return
      }
      setValues((current) => ({
        ...current,
        ...Object.fromEntries(entries.map(([name, value]) => [name, String(value)])),
      }))
    } catch (defaultsError) {
      setError(messageOf(defaultsError))
    } finally {
      setLoadingDefaults(false)
    }
  }

  const run = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setDefaultsNotice(null)
    setCompleted(null)
    const inputs: Record<string, JsonValue> = {}
    for (const [name, property] of Object.entries(spec.inputSchema.properties)) {
      const value = Object.hasOwn(values, name) ? values[name] : undefined
      if (value === undefined && !spec.inputSchema.required.includes(name)) continue
      const raw = value ?? ''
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
          <div className="row">
            <button
              className="btn"
              type="button"
              title="填入录制时的参数值"
              disabled={inputNames.length === 0 || busy || loadingDefaults}
              onClick={() => void fillDefaults()}
            >
              {loadingDefaults ? '读取中…' : '默认值'}
            </button>
            <button className="btn btn-primary" type="button" disabled={busy || loadingDefaults} onClick={() => void run()}>
              {busy ? '执行中…' : '运行'}
            </button>
          </div>
        </div>
        <div className="panel-body stack">
          {inputNames.length === 0 ? (
            <div className="small muted">这个工具没有输入参数。</div>
          ) : (
            <div className="form-row">
              {Object.entries(spec.inputSchema.properties).map(([name, property]) => {
                const required = spec.inputSchema.required.includes(name)
                const value = Object.hasOwn(values, name) ? values[name] ?? '' : ''
                const changeValue = (next: string): void => {
                  setValues((current) => ({ ...current, [name]: next === '' ? undefined : next }))
                }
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
                        disabled={loadingDefaults}
                        onChange={(event) => changeValue(event.target.value)}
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
                          disabled={loadingDefaults}
                          onChange={(event) => changeValue(event.target.checked ? 'true' : 'false')}
                        />
                        <span className="small muted">{property.description}</span>
                      </label>
                    ) : (
                      <input
                        className="input input-mono"
                        type={property.type === 'number' ? 'number' : 'text'}
                        value={value}
                        placeholder={property.description}
                        disabled={loadingDefaults}
                        onChange={(event) => changeValue(event.target.value)}
                      />
                    )}
                  </label>
                )
              })}
            </div>
          )}
          {defaultsNotice === null ? null : <Notice kind="info">{defaultsNotice}</Notice>}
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
