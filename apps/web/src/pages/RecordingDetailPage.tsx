import { Fragment, useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { apiRequest, formatBytes, formatTime, messageOf, shortPath } from '../api'
import { ExchangeSelectionActions } from '../components/ExchangeSelectionActions'
import {
  BackLink,
  Field,
  MethodBadge,
  Modal,
  Notice,
  Spinner,
  StatusChip,
} from '../components/ui'
import type {
  BodyView,
  CreateFromRecordingResponse,
  ExchangeDetail,
  ExchangeSummary,
  Recording,
} from '../types'

function BodyPanel(props: { body: BodyView; label: string }): React.JSX.Element {
  const { body } = props
  return (
    <div>
      <div className="subhead">
        <h3>{props.label}</h3>
        <span className="small muted">
          {body.contentType ?? '无 content-type'} · {formatBytes(body.size)}
          {body.truncated ? ' · 已截断' : ''}
        </span>
      </div>
      {body.kind === 'none' ? (
        <div className="muted small">没有内容</div>
      ) : body.kind === 'base64' ? (
        <div className="muted small">二进制内容不在界面中展开。</div>
      ) : (
        <pre className="code">{body.text ?? ''}</pre>
      )}
    </div>
  )
}

function HeadersPanel(props: { title: string; headers: [string, string][] }): React.JSX.Element {
  return (
    <div>
      <div className="subhead">
        <h3>{props.title}</h3>
        <span className="small muted">{props.headers.length} 项</span>
      </div>
      <div className="header-list">
        {props.headers.map(([name, value], index) => (
          <div className="header-line" key={`${name}-${index}`}>
            <span>{name}</span>
            <span>{value}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

export function RecordingDetailPage(): React.JSX.Element {
  const params = useParams<{ id: string }>()
  const id = params.id ?? ''
  const navigate = useNavigate()
  const [recording, setRecording] = useState<Recording | null>(null)
  const [exchanges, setExchanges] = useState<ExchangeSummary[] | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [expanded, setExpanded] = useState<string | null>(null)
  const [detail, setDetail] = useState<ExchangeDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [generating, setGenerating] = useState(false)
  const [toolName, setToolName] = useState('')
  const [busy, setBusy] = useState(false)
  const [modalError, setModalError] = useState<string | null>(null)
  const selectedInitialized = useRef(false)

  const load = async (): Promise<void> => {
    try {
      const [recordingResponse, exchangeResponse] = await Promise.all([
        apiRequest<{ recording: Recording }>(`/api/recordings/${id}`, 'GET', undefined),
        apiRequest<{ exchanges: ExchangeSummary[] }>(
          `/api/recordings/${id}/exchanges`,
          'GET',
          undefined,
        ),
      ])
      setRecording(recordingResponse.recording)
      setExchanges(exchangeResponse.exchanges)
      if (!selectedInitialized.current) {
        selectedInitialized.current = true
        setSelected(
          new Set(
            exchangeResponse.exchanges
              .filter((exchange) => exchange.type === 'XHR' || exchange.type === 'Fetch')
              .map((exchange) => exchange.id),
          ),
        )
      }
    } catch (loadError) {
      setError(messageOf(loadError))
    }
  }

  useEffect(() => {
    selectedInitialized.current = false
    void load()
  }, [id])

  useEffect(() => {
    if (recording?.status !== 'active') return
    const timer = window.setInterval(() => {
      void load()
    }, 2000)
    return () => {
      window.clearInterval(timer)
    }
  }, [recording?.status, id])

  const openDetail = async (exchangeId: string): Promise<void> => {
    if (expanded === exchangeId) {
      setExpanded(null)
      setDetail(null)
      return
    }
    setExpanded(exchangeId)
    setDetail(null)
    setDetailLoading(true)
    try {
      const response = await apiRequest<{ exchange: ExchangeDetail }>(
        `/api/exchanges/${exchangeId}`,
        'GET',
        undefined,
      )
      setDetail(response.exchange)
    } catch (detailError) {
      setError(messageOf(detailError))
    } finally {
      setDetailLoading(false)
    }
  }

  const toggle = (exchangeId: string): void => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(exchangeId)) next.delete(exchangeId)
      else next.add(exchangeId)
      return next
    })
  }

  const stop = async (): Promise<void> => {
    try {
      await apiRequest(`/api/recordings/${id}/stop`, 'POST', {})
      await load()
    } catch (stopError) {
      setError(messageOf(stopError))
    }
  }

  const remove = async (): Promise<void> => {
    if (recording === null) return
    if (!window.confirm(`删除录制「${recording.name}」？已捕获的请求会一并删除。`)) return
    try {
      await apiRequest(`/api/recordings/${id}`, 'DELETE', undefined)
      navigate('/recordings')
    } catch (removeError) {
      setError(messageOf(removeError))
    }
  }

  const generate = async (): Promise<void> => {
    if (recording === null || exchanges === null) return
    const exchangeIds = exchanges
      .filter((exchange) => selected.has(exchange.id))
      .map((exchange) => exchange.id)
    if (exchangeIds.length === 0) {
      setModalError('至少选择一个请求')
      return
    }
    setBusy(true)
    setModalError(null)
    try {
      const response = await apiRequest<CreateFromRecordingResponse>(
        '/api/tools/from-recording',
        'POST',
        {
          environmentId: recording.environmentId,
          name: toolName,
          exchangeIds,
        },
      )
      setGenerating(false)
      navigate(`/tools/${response.tool.tool.id}`, {
        state: {
          warnings: response.warnings,
          envVars: response.envVars,
          suggestions: response.suggestions,
        },
      })
    } catch (generateError) {
      setModalError(messageOf(generateError))
    } finally {
      setBusy(false)
    }
  }

  if (recording === null || exchanges === null) {
    return (
      <div className="page">
        <BackLink to="/recordings">录制</BackLink>
        {error === null ? <Spinner /> : <Notice kind="error">{error}</Notice>}
      </div>
    )
  }

  return (
    <div className="page">
      <BackLink to="/recordings">录制</BackLink>
      <div className="page-head">
        <div className="page-title">
          <h1>
            {recording.name} <StatusChip status={recording.status} />
          </h1>
          <div className="page-sub">
            {recording.environmentName} · {exchanges.length} 个请求 ·{' '}
            {formatTime(recording.createdAt)}
          </div>
        </div>
        <div className="page-actions">
          {recording.status === 'active' ? (
            <button className="btn" type="button" onClick={() => void stop()}>
              停止录制
            </button>
          ) : null}
          <button className="btn" type="button" onClick={() => void remove()}>
            删除
          </button>
          {selected.size === 0 ? (
            <button className="btn" type="button" disabled>
              AI 解析
            </button>
          ) : (
            <Link
              className="btn"
              to={`/recordings/${recording.id}/analyze?exchanges=${encodeURIComponent(
                [...selected].join(','),
              )}`}
            >
              AI 解析
            </Link>
          )}
          <button
            className="btn btn-primary"
            type="button"
            disabled={selected.size === 0}
            onClick={() => {
              setToolName(recording.name)
              setGenerating(true)
            }}
          >
            生成工具
          </button>
        </div>
      </div>

      {error === null ? null : <Notice kind="error">{error}</Notice>}
      {recording.status === 'active' ? (
        <div style={{ marginBottom: 14 }}>
          <Notice kind="info">
            正在录制。请在录制窗口中完成一次完整操作，然后停止录制。
            {recording.observedOrigins.length === 0
              ? ''
              : ` 已观察到：${recording.observedOrigins.join('、')}`}
          </Notice>
        </div>
      ) : null}

      {exchanges.length === 0 ? (
        <div className="panel">
          <div className="empty">
            <strong>还没有捕获到请求</strong>
            录制窗口中发生的 XHR / Fetch 请求会出现在这里。
          </div>
        </div>
      ) : (
        <div className="panel table-wrap">
          <div className="panel-head">
            <h2>录制请求</h2>
            <ExchangeSelectionActions
              exchanges={exchanges}
              selectedCount={selected.size}
              onChange={setSelected}
            />
          </div>
          <table className="table">
            <thead>
              <tr>
                <th style={{ width: 36 }} />
                <th style={{ width: 48 }}>#</th>
                <th>请求</th>
                <th>类型</th>
                <th>状态</th>
                <th className="num">大小</th>
                <th className="num">耗时</th>
              </tr>
            </thead>
            <tbody>
              {exchanges.map((exchange) => (
                <Fragment key={exchange.id}>
                  <tr
                    className={`clickable${expanded === exchange.id ? ' selected' : ''}`}
                    onClick={() => void openDetail(exchange.id)}
                  >
                    <td onClick={(event) => event.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={selected.has(exchange.id)}
                        onChange={() => toggle(exchange.id)}
                      />
                    </td>
                    <td className="mono muted">{exchange.seq}</td>
                    <td>
                      <div className="row">
                        <MethodBadge method={exchange.method} />
                        <span className="mono" title={exchange.url}>
                          {shortPath(exchange.url)}
                        </span>
                      </div>
                    </td>
                    <td className="small muted">{exchange.type}</td>
                    <td className="mono">{exchange.status ?? '—'}</td>
                    <td className="num">{formatBytes(exchange.responseBodySize)}</td>
                    <td className="num">{exchange.durationMs === null ? '—' : `${exchange.durationMs} ms`}</td>
                  </tr>
                  {expanded === exchange.id ? (
                    <tr key={`${exchange.id}-detail`}>
                      <td colSpan={7} style={{ padding: 0 }}>
                        <div className="exchange-detail">
                          {detailLoading || detail === null ? (
                            <div className="muted small">加载请求详情…</div>
                          ) : (
                            <div className="two-col">
                              <div className="stack-sm">
                                <HeadersPanel title="请求头" headers={detail.requestHeaders} />
                                <BodyPanel body={detail.requestBody} label="请求体" />
                              </div>
                              <div className="stack-sm">
                                <HeadersPanel title="响应头" headers={detail.responseHeaders} />
                                <BodyPanel body={detail.responseBody} label="响应体" />
                              </div>
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {generating ? (
        <Modal
          title="生成工具"
          onClose={() => setGenerating(false)}
          footer={
            <>
              <button className="btn" type="button" onClick={() => setGenerating(false)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                type="button"
                disabled={busy || toolName.trim() === ''}
                onClick={() => void generate()}
              >
                {busy ? '生成中…' : `生成（${selected.size} 步）`}
              </button>
            </>
          }
        >
          {modalError === null ? null : <Notice kind="error">{modalError}</Notice>}
          <Field
            label="工具名称"
            hint="选中请求会按顺序组成步骤；凭证请求头会自动创建环境变量并绑定，生成后可以直接试跑。"
          >
            <input
              className="input"
              value={toolName}
              onChange={(event) => setToolName(event.target.value)}
              autoFocus
            />
          </Field>
        </Modal>
      ) : null}
    </div>
  )
}
