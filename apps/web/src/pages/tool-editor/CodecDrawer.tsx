import { useState } from 'react'
import {
  CODECS,
  detectCodecs,
  encodeChain,
  makeEncodedValue,
  setAtPath,
  type Codec,
  type JsonValue,
} from '@webxport/core/browser'
import { JsonTree } from '../../components/JsonTree'
import { Modal, Notice } from '../../components/ui'
import { inputTemplate } from './helpers'

export interface CodecDrawerProps {
  title: string
  value: JsonValue
  codecs: readonly Codec[]
  onSave: (value: JsonValue, codecs: Codec[]) => void
  onClose: () => void
  onRequestParam: (suggestedName: string, apply: (name: string, description: string) => void) => void
}

interface NestedEdit {
  path: (string | number)[]
  value: JsonValue
  codecs: Codec[]
}

function rawPreview(value: JsonValue, codecs: readonly Codec[]): { text: string | null; error: string | null } {
  if (codecs.length === 0) {
    if (typeof value === 'string') return { text: value, error: null }
    return { text: null, error: '没有编码配方时，值必须是字符串' }
  }
  try {
    return { text: encodeChain(value, codecs), error: null }
  } catch (error) {
    return { text: null, error: error instanceof Error ? error.message : String(error) }
  }
}

function decodedLabel(codecs: readonly Codec[], value: JsonValue): string {
  const last = codecs[codecs.length - 1]
  if (last === 'json') return 'JSON'
  if (last === 'form') return 'form'
  if (typeof value === 'string') return '文本'
  if (Array.isArray(value)) return '数组'
  if (value !== null && typeof value === 'object') return '对象'
  return typeof value
}

/** 解析/编辑一个可编码值的抽屉。 */
export function CodecDrawer(props: CodecDrawerProps): React.JSX.Element {
  const [draftValue, setDraftValue] = useState<JsonValue>(props.value)
  const [draftCodecs, setDraftCodecs] = useState<Codec[]>([...props.codecs])
  const [pendingCodec, setPendingCodec] = useState<Codec>('base64')
  const [error, setError] = useState<string | null>(null)
  const [nested, setNested] = useState<NestedEdit | null>(null)

  const preview = rawPreview(draftValue, draftCodecs)
  const available = CODECS.filter((codec) => !draftCodecs.includes(codec))

  const addCodec = (): void => {
    if (available.length === 0) return
    setDraftCodecs((current) => [...current, pendingCodec])
    setError(null)
  }

  const detect = (): void => {
    const raw = preview.text
    if (raw === null) {
      setError(preview.error)
      return
    }
    const detected = detectCodecs(raw)
    if (detected.codecs.length === 0) {
      setError('没有识别到可以解开的编码层')
      return
    }
    setDraftValue(detected.value)
    setDraftCodecs(detected.codecs)
    setError(null)
  }

  const save = (): void => {
    if (preview.error !== null) {
      setError(preview.error)
      return
    }
    props.onSave(draftValue, draftCodecs)
  }

  return (
    <>
      <Modal
        title={props.title}
        onClose={props.onClose}
        maxWidth={780}
        footer={
          <>
            <button className="btn" type="button" onClick={props.onClose}>
              取消
            </button>
            <button className="btn btn-primary" type="button" onClick={save} disabled={preview.error !== null}>
              保存编码
            </button>
          </>
        }
      >
        <div className="stack" style={{ maxHeight: '70vh', overflow: 'auto', paddingRight: 4 }}>
          {error === null ? null : <Notice kind="error">{error}</Notice>}

          <div>
            <div className="subhead">
              <h3>编码配方</h3>
              <button className="btn btn-sm" type="button" onClick={detect}>
                自动识别
              </button>
            </div>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              {draftCodecs.length === 0 ? (
                <span className="small muted">没有编码层，值会按原字符串发送</span>
              ) : (
                draftCodecs.map((codec, index) => (
                  <span className="chip" key={`${codec}-${index}`}>
                    {codec}
                    <button
                      className="btn btn-ghost btn-sm"
                      style={{ height: 18, padding: '0 4px' }}
                      type="button"
                      onClick={() =>
                        setDraftCodecs((current) =>
                          current.filter((_item, position) => position !== index),
                        )
                      }
                    >
                      ×
                    </button>
                  </span>
                ))
              )}
              {available.length === 0 ? null : (
                <>
                  <select
                    className="select"
                    style={{ width: 120 }}
                    value={pendingCodec}
                    onChange={(event) => setPendingCodec(event.target.value as Codec)}
                  >
                    {available.map((codec) => (
                      <option key={codec} value={codec}>
                        {codec}
                      </option>
                    ))}
                  </select>
                  <button className="btn btn-sm" type="button" onClick={addCodec}>
                    添加一层
                  </button>
                </>
              )}
            </div>
            <div className="small muted" style={{ marginTop: 6 }}>
              解码顺序从左到右；重放时反向编码。URL 外层的百分号编码由 URL 构造自动处理，不需要写进配方。
            </div>
          </div>

          <div>
            <div className="subhead">
              <h3>解码后的值</h3>
              <span className="chip muted">{decodedLabel(draftCodecs, draftValue)}</span>
            </div>
            {typeof draftValue !== 'string' ? (
              <JsonTree
                value={draftValue}
                onChange={(path, next) =>
                  setDraftValue((current) => setAtPath(current, path, next))
                }
                onParameterize={(path, _current) => {
                  const suggested = path.length > 0 ? String(path[path.length - 1]) : 'param'
                  props.onRequestParam(suggested, (name) => {
                    setDraftValue((current) => setAtPath(current, path, inputTemplate(name)))
                  })
                }}
                onEditEncoded={(path, value, codecs) =>
                  setNested({ path: [...path], value, codecs: [...codecs] })
                }
              />
            ) : (
              <div className="stack-sm">
                <textarea
                  className="textarea input-mono"
                  rows={6}
                  value={draftValue}
                  onChange={(event) => setDraftValue(event.target.value)}
                />
                <button
                  className="btn btn-sm"
                  type="button"
                  onClick={() =>
                    props.onRequestParam('param', (name) => {
                      setDraftValue(inputTemplate(name))
                    })
                  }
                >
                  参数化整个值
                </button>
              </div>
            )}
          </div>

          <div>
            <div className="subhead">
              <h3>重新编码预览</h3>
            </div>
            {preview.error === null ? (
              <pre className="code">{preview.text}</pre>
            ) : (
              <Notice kind="error">{preview.error}</Notice>
            )}
          </div>
        </div>
      </Modal>

      {nested === null ? null : (
        <CodecDrawer
          title={`${props.title} · 内层编码`}
          value={nested.value}
          codecs={nested.codecs}
          onClose={() => setNested(null)}
          onRequestParam={props.onRequestParam}
          onSave={(value, codecs) => {
            setDraftValue((current) =>
              setAtPath(current, nested.path, makeEncodedValue(codecs, value)),
            )
            setNested(null)
          }}
        />
      )}
    </>
  )
}
