import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiRequest, formatTime, messageOf } from '../api'
import { useDesktopStatus } from '../components/DesktopIndicator'
import { EmptyState, Notice, PageHeader, Spinner, StatusChip } from '../components/ui'
import type { Recording } from '../types'

export function RecordingsPage(): React.JSX.Element {
  const navigate = useNavigate()
  const desktop = useDesktopStatus()
  const [recordings, setRecordings] = useState<Recording[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [opening, setOpening] = useState(false)

  useEffect(() => {
    const load = async (): Promise<void> => {
      try {
        const response = await apiRequest<{ recordings: Recording[] }>(
          '/api/recordings',
          'GET',
          undefined,
        )
        setRecordings(response.recordings)
      } catch (loadError) {
        setError(messageOf(loadError))
      }
    }
    void load()
  }, [])

  const canOpen = desktop.available && desktop.status?.connected === true

  const openBrowser = async (): Promise<void> => {
    if (window.webxport === undefined) return
    setOpening(true)
    setError(null)
    try {
      const result = await window.webxport.openBrowser()
      if (!result.ok) setError(result.message ?? '浏览器打开失败')
    } catch (openError) {
      setError(messageOf(openError))
    } finally {
      setOpening(false)
    }
  }

  const remove = async (recording: Recording): Promise<void> => {
    if (!window.confirm(`删除录制「${recording.name}」？捕获的请求和关联的 AI 分析会一并删除。`)) {
      return
    }
    try {
      await apiRequest(`/api/recordings/${recording.id}`, 'DELETE', undefined)
      setRecordings((current) =>
        current === null ? null : current.filter((item) => item.id !== recording.id),
      )
    } catch (removeError) {
      setError(messageOf(removeError))
    }
  }

  return (
    <div className="page">
      <PageHeader
        title="录制"
        subtitle="在桌面浏览器里点击录制，完成操作后保存到某个环境，再交给 AI 或手工整理成工具。"
        actions={
          <button
            className="btn btn-primary"
            type="button"
            onClick={() => void openBrowser()}
            disabled={!canOpen || opening}
          >
            {opening ? '打开中…' : '打开浏览器'}
          </button>
        }
      />
      {error === null ? null : <Notice kind="error">{error}</Notice>}
      {desktop.available ? null : (
        <Notice kind="warn">
          录制需要桌面应用。请从 webxport 桌面端打开控制台，浏览器窗口才会出现录制按钮。
        </Notice>
      )}
      {desktop.available && !canOpen ? (
        <Notice kind="warn">先在左下角点击「连接桌面端」完成配对，然后才能打开录制浏览器。</Notice>
      ) : null}
      {recordings === null ? (
        <Spinner />
      ) : recordings.length === 0 ? (
        <div className="panel">
          <EmptyState title="还没有录制">
            连接桌面端后打开浏览器，点击顶部「录制」，完成一次查询或导出，停止后选择环境保存。
          </EmptyState>
        </div>
      ) : (
        <div className="panel table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>名称</th>
                <th>环境</th>
                <th>状态</th>
                <th className="num">请求数</th>
                <th>开始时间</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {recordings.map((recording) => (
                <tr
                  key={recording.id}
                  className="clickable"
                  onClick={() => navigate(`/recordings/${recording.id}`)}
                >
                  <td>
                    <strong>{recording.name}</strong>
                  </td>
                  <td className="small">{recording.environmentName}</td>
                  <td>
                    <StatusChip status={recording.status} />
                  </td>
                  <td className="num">{recording.exchangeCount}</td>
                  <td className="small muted">{formatTime(recording.createdAt)}</td>
                  <td style={{ textAlign: 'right' }}>
                    <button
                      className="btn btn-ghost btn-sm"
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation()
                        void remove(recording)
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
    </div>
  )
}
