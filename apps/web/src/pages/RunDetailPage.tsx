import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { apiRequest, formatBytes, formatTime, messageOf, shortPath } from '../api'
import { BackLink, Notice, Spinner, StatusChip } from '../components/ui'
import type { RunDetailResponse } from '../types'

export function RunDetailPage(): React.JSX.Element {
  const params = useParams<{ id: string }>()
  const id = params.id ?? ''
  const [detail, setDetail] = useState<RunDetailResponse | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const load = async (): Promise<void> => {
      try {
        const response = await apiRequest<RunDetailResponse>(`/api/runs/${id}`, 'GET', undefined)
        setDetail(response)
      } catch (loadError) {
        setError(messageOf(loadError))
      }
    }
    void load()
  }, [id])

  if (detail === null) {
    return (
      <div className="page">
        <BackLink to="/runs">运行记录</BackLink>
        {error === null ? <Spinner /> : <Notice kind="error">{error}</Notice>}
      </div>
    )
  }

  const { run, steps, artifact } = detail
  const duration = run.finishedAt === null ? null : Math.max(0, run.finishedAt - run.startedAt)

  return (
    <div className="page">
      <BackLink to="/runs">运行记录</BackLink>
      <div className="page-head">
        <div className="page-title">
          <h1>{run.toolName}</h1>
          <div className="page-sub">
            <span className="mono">{run.toolSlug}</span> · {formatTime(run.startedAt)} ·{' '}
            {run.trigger === 'mcp'
              ? 'MCP 调用'
              : run.trigger === 'api'
                ? 'HTTP API 调用'
                : '编辑器试运行'}
          </div>
        </div>
        <div className="page-actions">
          <StatusChip status={run.status} />
          <Link className="btn" to={`/tools/${run.toolId}`}>
            打开工具
          </Link>
        </div>
      </div>

      {run.errorMessage === null ? null : (
        <div style={{ marginBottom: 16 }}>
          <Notice kind="error">
            <span className="mono">{run.errorCode}</span> · {run.errorMessage}
          </Notice>
        </div>
      )}

      <div className="stack">
        <section className="panel">
          <div className="panel-head">
            <h2>调用参数</h2>
            <span className="small muted">{duration === null ? '' : `${duration} ms`}</span>
          </div>
          <div className="panel-body">
            <pre className="code">{JSON.stringify(run.inputs, null, 2)}</pre>
          </div>
        </section>

        <section className="panel">
          <div className="panel-head">
            <h2>步骤轨迹</h2>
            <span className="small muted">{steps.length} 步</span>
          </div>
          <div className="panel-body">
            {steps.length === 0 ? (
              <div className="muted small">执行开始前就失败了，没有产生步骤。</div>
            ) : (
              <div className="trace">
                {steps.map((step, index) => (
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
                      {step.extracted === null ? null : (
                        <div className="mono small muted" style={{ marginTop: 3 }}>
                          输出 {JSON.stringify(step.extracted)}
                        </div>
                      )}
                    </div>
                    <span className={`trace-status ${step.status !== null && step.status < 400 ? 'ok' : 'bad'}`}>
                      {step.status ?? '—'}
                    </span>
                    <span className="num muted">
                      {step.durationMs === null ? '—' : `${step.durationMs} ms`}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-head">
            <h2>输出</h2>
          </div>
          <div className="panel-body">
            {artifact === null ? null : (
              <div className="row-between" style={{ marginBottom: 12 }}>
                <div>
                  <div className="mono">{artifact.filename}</div>
                  <div className="small muted">
                    {artifact.contentType} · {formatBytes(artifact.size)} · 链接 7 天内有效
                  </div>
                </div>
                <a className="btn btn-primary" href={artifact.url} download>
                  下载文件
                </a>
              </div>
            )}
            {run.outputJson === null ? (
              artifact === null ? (
                <div className="muted small">没有输出。</div>
              ) : null
            ) : (
              <pre className="code code-tall">{JSON.stringify(run.outputJson, null, 2)}</pre>
            )}
          </div>
        </section>
      </div>
    </div>
  )
}
