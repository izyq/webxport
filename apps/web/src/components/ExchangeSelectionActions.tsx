import type { ExchangeSummary } from '../types'

interface ExchangeSelectionActionsProps {
  exchanges: readonly ExchangeSummary[]
  selectedCount: number
  onChange: (selected: Set<string>) => void
}

export function ExchangeSelectionActions({
  exchanges,
  selectedCount,
  onChange,
}: ExchangeSelectionActionsProps): React.JSX.Element {
  return (
    <div className="row" style={{ flexWrap: 'wrap', justifyContent: 'flex-end' }}>
      <span className="small muted" style={{ whiteSpace: 'nowrap' }} aria-live="polite">
        已选 {selectedCount} / {exchanges.length}
      </span>
      <button
        className="btn btn-sm"
        type="button"
        disabled={exchanges.length === 0 || selectedCount === exchanges.length}
        onClick={() => onChange(new Set(exchanges.map((exchange) => exchange.id)))}
      >
        全选
      </button>
      <button
        className="btn btn-sm"
        type="button"
        disabled={selectedCount === 0}
        onClick={() => onChange(new Set())}
      >
        取消全选
      </button>
    </div>
  )
}
