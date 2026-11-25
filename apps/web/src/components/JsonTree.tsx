import { isEncodedValue, readEncodedValue, type Codec, type JsonValue } from '@webxport/core/browser'
import type { ReactNode } from 'react'

export interface JsonTreeProps {
  value: JsonValue
  onChange: (path: readonly (string | number)[], next: JsonValue) => void
  onParameterize: (path: readonly (string | number)[], current: string) => void
  onEditEncoded?: (path: readonly (string | number)[], value: JsonValue, codecs: readonly Codec[]) => void
}

function pathKey(path: readonly (string | number)[]): string {
  return path.length === 0 ? '$' : path.map((segment) => String(segment)).join('/')
}

function isRef(value: string): boolean {
  return value.includes('{{')
}

function Leaf(props: {
  value: JsonValue
  path: readonly (string | number)[]
  onChange: JsonTreeProps['onChange']
  onParameterize: JsonTreeProps['onParameterize']
}): React.JSX.Element {
  const { value, path } = props
  if (typeof value === 'boolean') {
    return (
      <label className="check">
        <input
          type="checkbox"
          checked={value}
          onChange={(event) => props.onChange(path, event.target.checked)}
        />
        <span className="mono">{value ? 'true' : 'false'}</span>
      </label>
    )
  }
  if (value === null) {
    return (
      <>
        <span className="mono muted">null</span>
        <button
          className="tiny-btn"
          type="button"
          onClick={() => props.onParameterize(path, '')}
        >
          参数
        </button>
      </>
    )
  }
  if (typeof value === 'number') {
    return (
      <>
        <input
          className="json-leaf-input"
          value={String(value)}
          onChange={(event) => {
            const text = event.target.value
            props.onChange(path, /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : text)
          }}
        />
        <button
          className="tiny-btn"
          type="button"
          onClick={() => props.onParameterize(path, String(value))}
        >
          参数
        </button>
      </>
    )
  }
  if (typeof value !== 'string') {
    return <></>
  }
  return (
    <>
      <input
        className="json-leaf-input"
        value={value}
        style={isRef(value) ? { color: 'var(--action)' } : undefined}
        onChange={(event) => props.onChange(path, event.target.value)}
      />
      <button
        className="tiny-btn"
        type="button"
        onClick={() => props.onParameterize(path, value)}
      >
        参数
      </button>
    </>
  )
}

function encodedPreview(value: JsonValue): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > 90 ? `${text.slice(0, 90)}…` : text
}

function Node(props: {
  value: JsonValue
  path: readonly (string | number)[]
  label: ReactNode
  onChange: JsonTreeProps['onChange']
  onParameterize: JsonTreeProps['onParameterize']
  onEditEncoded?: JsonTreeProps['onEditEncoded']
}): React.JSX.Element {
  const { value, path, label } = props
  if (isEncodedValue(value)) {
    const inner = readEncodedValue(value)
    return (
      <div className="json-row">
        {label}
        <span className="chip muted">{inner === null ? '编码' : inner.codecs.join(' → ')}</span>
        <span className="mono muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {inner === null ? '' : encodedPreview(inner.value)}
        </span>
        {inner !== null && props.onEditEncoded !== undefined ? (
          <button
            className="tiny-btn always"
            type="button"
            onClick={() => props.onEditEncoded?.(path, inner.value, inner.codecs)}
          >
            编辑编码
          </button>
        ) : null}
      </div>
    )
  }
  if (value === null || typeof value !== 'object') {
    return (
      <div className="json-row">
        {label}
        <Leaf
          value={value}
          path={path}
          onChange={props.onChange}
          onParameterize={props.onParameterize}
        />
      </div>
    )
  }
  const entries: [string, JsonValue][] = Array.isArray(value)
    ? value.map((item, index) => [String(index), item])
    : Object.entries(value)
  return (
    <div>
      <div className="json-row">
        {label}
        <span className="mono muted">{Array.isArray(value) ? '[' : '{'}</span>
      </div>
      <div className="json-node">
        {entries.length === 0 ? (
          <span className="mono muted">空</span>
        ) : (
          entries.map(([key, child]) => (
            <Node
              key={`${pathKey(path)}/${key}`}
              value={child}
              path={[...path, Array.isArray(value) ? Number(key) : key]}
              label={<span className="json-key mono">{key}:</span>}
              onChange={props.onChange}
              onParameterize={props.onParameterize}
              onEditEncoded={props.onEditEncoded}
            />
          ))
        )}
      </div>
      <div className="json-row">
        <span className="mono muted">{Array.isArray(value) ? ']' : '}'}</span>
      </div>
    </div>
  )
}

/** JSON body 的可视化编辑树，叶子可以一键参数化。 */
export function JsonTree(props: JsonTreeProps): React.JSX.Element {
  return (
    <div className="json-tree">
      <Node
        value={props.value}
        path={[]}
        label={null}
        onChange={props.onChange}
        onParameterize={props.onParameterize}
        onEditEncoded={props.onEditEncoded}
      />
    </div>
  )
}
