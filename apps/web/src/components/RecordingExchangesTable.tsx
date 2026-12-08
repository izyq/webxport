import { Fragment, useEffect, useState } from 'react'
import { apiRequest, formatBytes, messageOf, shortPath } from '../api'
import type { BodyView, ExchangeDetail, ExchangeSummary } from '../types'
import { MethodBadge, Notice } from './ui'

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

function ExchangeDetailRow({ exchangeId }: { exchangeId: string }): React.JSX.Element {
  const [result, setResult] = useState<{ detail: ExchangeDetail } | { error: string } | null>(null)

  useEffect(() => {
    let active = true
    const load = async (): Promise<void> => {
      try {
        const { exchange } = await apiRequest<{ exchange: ExchangeDetail }>(
          `/api/exchanges/${exchangeId}`,
          'GET',
          undefined,
        )
        if (active) setResult({ detail: exchange })
      } catch (error) {
        if (active) setResult({ error: messageOf(error) })
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [exchangeId])

  return (
    <tr>
      <td colSpan={7} style={{ padding: 0 }}>
        <div className="exchange-detail">
          {result === null ? (
            <div className="muted small">加载请求详情…</div>
          ) : 'error' in result ? (
            <Notice kind="error">{result.error}</Notice>
          ) : (
            <div className="two-col">
              <div className="stack-sm">
                <HeadersPanel title="请求头" headers={result.detail.requestHeaders} />
                <BodyPanel body={result.detail.requestBody} label="请求体" />
              </div>
              <div className="stack-sm">
                <HeadersPanel title="响应头" headers={result.detail.responseHeaders} />
                <BodyPanel body={result.detail.responseBody} label="响应体" />
              </div>
            </div>
          )}
        </div>
      </td>
    </tr>
  )
}

export function RecordingExchangesTable({ exchanges, selected, onToggle }: {
  exchanges: readonly ExchangeSummary[]
  selected: ReadonlySet<string>
  onToggle: (id: string) => void
}): React.JSX.Element {
  const [expanded, setExpanded] = useState<string | null>(null)
  const toggleDetail = (id: string): void => {
    setExpanded((current) => (current === id ? null : id))
  }
  return (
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
              onClick={() => toggleDetail(exchange.id)}
            >
              <td onClick={(event) => event.stopPropagation()}>
                <input
                  type="checkbox"
                  aria-label={`选择请求 ${exchange.seq}`}
                  checked={selected.has(exchange.id)}
                  onChange={() => onToggle(exchange.id)}
                />
              </td>
              <td className="mono muted">{exchange.seq}</td>
              <td>
                <button
                  className="row exchange-request"
                  type="button"
                  aria-expanded={expanded === exchange.id}
                >
                  <MethodBadge method={exchange.method} />
                  <span className="mono" title={exchange.url}>
                    {shortPath(exchange.url)}
                  </span>
                </button>
              </td>
              <td className="small muted">{exchange.type}</td>
              <td className="mono">{exchange.status ?? '—'}</td>
              <td className="num">{formatBytes(exchange.responseBodySize)}</td>
              <td className="num">{exchange.durationMs === null ? '—' : `${exchange.durationMs} ms`}</td>
            </tr>
            {expanded === exchange.id ? <ExchangeDetailRow exchangeId={exchange.id} /> : null}
          </Fragment>
        ))}
      </tbody>
    </table>
  )
}
