import { useEffect, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { apiRequest, formatTime, messageOf } from '../api'
import { EmptyState, PageHeader, Spinner, StatusChip } from '../components/ui'
import type { RunSummary } from '../types'

export function RunsPage(): React.JSX.Element {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const toolId = searchParams.get('toolId')
  const [runs, setRuns] = useState<RunSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const load = async (): Promise<void> => {
      try {
        const suffix = toolId === null ? '' : `?toolId=${encodeURIComponent(toolId)}`
        const response = await apiRequest<{ runs: RunSummary[] }>(
          `/api/runs${suffix}`,
          'GET',
          undefined,
        )
        setRuns(response.runs)
      } catch (loadError) {
        setError(messageOf(loadError))
      }
    }
    void load()
  }, [toolId])

  return (
    <div className="page">
      <PageHeader
        title="运行记录"
        subtitle="每次 MCP 调用、HTTP API 调用和编辑器试运行都会留下逐步轨迹，便于排查目标系统或参数问题。"
        actions={
          toolId === null ? undefined : (
            <Link className="btn" to="/runs">
              查看全部
            </Link>
          )
        }
      />
      {error === null ? null : <div className="notice error">{error}</div>}
      {runs === null ? (
        <Spinner />
      ) : runs.length === 0 ? (
        <div className="panel">
          <EmptyState title="还没有运行记录">
            发布工具并从 MCP 客户端调用，或者先在编辑器里试运行一次。
          </EmptyState>
        </div>
      ) : (
        <div className="panel table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>时间</th>
                <th>工具</th>
                <th>触发</th>
                <th>状态</th>
                <th className="num">耗时</th>
                <th>错误</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => {
                const duration =
                  run.finishedAt === null ? null : Math.max(0, run.finishedAt - run.startedAt)
                return (
                  <tr
                    key={run.id}
                    className="clickable"
                    onClick={() => navigate(`/runs/${run.id}`)}
                  >
                    <td className="small muted nowrap">{formatTime(run.startedAt)}</td>
                    <td>
                      <strong>{run.toolName}</strong>
                      <span className="mono muted" style={{ marginLeft: 8 }}>
                        {run.toolSlug}
                      </span>
                    </td>
                    <td>
                      <span className="chip muted">
                        {run.trigger === 'mcp' ? 'MCP' : run.trigger === 'api' ? 'HTTP API' : '试运行'}
                      </span>
                    </td>
                    <td>
                      <StatusChip status={run.status} />
                    </td>
                    <td className="num">{duration === null ? '—' : `${duration} ms`}</td>
                    <td className="small muted">{run.errorMessage ?? '—'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
