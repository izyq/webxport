import { useEffect, type ReactNode } from 'react'
import { Link } from 'react-router-dom'

export function PageHeader(props: {
  title: ReactNode
  subtitle?: ReactNode
  actions?: ReactNode
}): React.JSX.Element {
  return (
    <div className="page-head">
      <div className="page-title">
        <h1>{props.title}</h1>
        {props.subtitle === undefined ? null : <div className="page-sub">{props.subtitle}</div>}
      </div>
      {props.actions === undefined ? null : <div className="page-actions">{props.actions}</div>}
    </div>
  )
}

export function BackLink(props: { to: string; children: ReactNode }): React.JSX.Element {
  return (
    <Link className="back-link" to={props.to}>
      <span aria-hidden="true">←</span> {props.children}
    </Link>
  )
}

export function Modal(props: {
  title: ReactNode
  children: ReactNode
  footer?: ReactNode
  onClose: () => void
  maxWidth?: number
}): React.JSX.Element {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') props.onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [props])

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) props.onClose()
      }}
    >
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        style={props.maxWidth === undefined ? undefined : { maxWidth: props.maxWidth }}
      >
        <div className="modal-head">
          <h2>{props.title}</h2>
          <button className="btn btn-ghost btn-sm" type="button" onClick={props.onClose}>
            关闭
          </button>
        </div>
        <div className="modal-body">{props.children}</div>
        {props.footer === undefined ? null : <div className="modal-foot">{props.footer}</div>}
      </div>
    </div>
  )
}

export function Field(props: {
  label: string
  hint?: ReactNode
  children: ReactNode
}): React.JSX.Element {
  return (
    <label className="field">
      <span className="field-label">{props.label}</span>
      {props.children}
      {props.hint === undefined ? null : <span className="small muted">{props.hint}</span>}
    </label>
  )
}

export function Notice(props: {
  kind: 'info' | 'ok' | 'warn' | 'error'
  children: ReactNode
}): React.JSX.Element {
  return <div className={`notice ${props.kind}`}>{props.children}</div>
}

export function EmptyState(props: { title: string; children?: ReactNode }): React.JSX.Element {
  return (
    <div className="empty">
      <strong>{props.title}</strong>
      {props.children}
    </div>
  )
}

export function MethodBadge(props: { method: string }): React.JSX.Element {
  const method = props.method.toLowerCase()
  return <span className={`method ${method}`}>{props.method.toUpperCase()}</span>
}

export function StatusChip(props: { status: string }): React.JSX.Element {
  if (props.status === 'enabled') return <span className="chip ok">已发布</span>
  if (props.status === 'disabled') return <span className="chip muted">已停用</span>
  if (props.status === 'active') return <span className="chip live">录制中</span>
  if (props.status === 'stopped') return <span className="chip">已结束</span>
  if (props.status === 'succeeded') return <span className="chip ok">成功</span>
  if (props.status === 'failed') return <span className="chip live">失败</span>
  if (props.status === 'running') return <span className="chip draft">执行中</span>
  return <span className="chip draft">草稿</span>
}

export function Spinner(props: { label?: string }): React.JSX.Element {
  return <div className="loading">{props.label ?? '加载中'}</div>
}
