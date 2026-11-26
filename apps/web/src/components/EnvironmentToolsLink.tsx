import { Link } from 'react-router-dom'
import type { Environment } from '../types'

export function EnvironmentToolsLink(props: {
  environment: Environment
  compact?: boolean
}): React.JSX.Element {
  const { environment, compact } = props

  return (
    <Link
      className={`btn environment-tools-link${compact ? ' btn-sm' : ''}`}
      to={`/tools?environmentId=${encodeURIComponent(environment.id)}`}
      aria-label={`查看工具：${environment.name}，共 ${environment.toolCount} 个`}
      onClick={(event) => event.stopPropagation()}
    >
      查看工具
      <span className="environment-tools-count">{environment.toolCount}</span>
      <span className="mono" aria-hidden="true">→</span>
    </Link>
  )
}
