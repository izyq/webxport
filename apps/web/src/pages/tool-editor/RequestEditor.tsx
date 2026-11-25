import { useMemo, useState } from 'react'
import { JSONPath } from 'jsonpath-plus'
import {
  getAtPath,
  makeEncodedValue,
  parseUrlToSpec,
  pathToText,
  readEncodedValue,
  setAtPath,
  type Extractor,
  type JsonValue,
  type ToolSpec,
} from '@webxport/core/browser'
import { JsonTree } from '../../components/JsonTree'
import { Notice } from '../../components/ui'
import type { ExchangeDetail } from '../../types'
import { CodecDrawer } from './CodecDrawer'
import { ScriptEditor } from './ScriptEditor'
import {
  editStepScript,
  inputTemplate,
  shouldAutoEncode,
  structuredQuery,
  type MutableHttpStep,
  type MutableSpec,
} from './helpers'

interface RequestEditorProps {
  toolId: string
  spec: ToolSpec
  step: MutableHttpStep
  onEdit: (mutate: (draft: MutableSpec) => void) => void
  onRequestParam: (
    suggestedName: string,
    apply: (name: string, description: string) => void,
  ) => void
  onRequestEnv: (suggestedPrefix: string, apply: (template: string) => void) => void
  envVarNames: string[]
  sourceExchange: ExchangeDetail | null
  sourceLoading: boolean
}

type CodecTarget =
  | { kind: 'query'; index: number }
  | { kind: 'bodyLeaf'; path: (string | number)[] }
  | { kind: 'formField'; index: number }
  | { kind: 'body' }
  | null

function recordedJson(exchange: ExchangeDetail | null): JsonValue | null {
  if (exchange === null || exchange.responseBody.kind !== 'text') return null
  const contentType = exchange.responseBody.contentType ?? ''
  if (!contentType.toLowerCase().includes('json')) return null
  try {
    return JSON.parse(exchange.responseBody.text ?? '') as JsonValue
  } catch {
    return null
  }
}

function valuePreview(value: JsonValue): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > 70 ? `${text.slice(0, 70)}…` : text
}

export function RequestEditor(props: RequestEditorProps): React.JSX.Element {
  const { step, onEdit } = props
  const [extractName, setExtractName] = useState('')
  const [extractFrom, setExtractFrom] = useState<'body' | 'header' | 'status'>('body')
  const [extractPath, setExtractPath] = useState('$.')
  const [extractMultiple, setExtractMultiple] = useState(false)
  const [extractError, setExtractError] = useState<string | null>(null)
  const [previews, setPreviews] = useState<Record<string, string>>({})
  const [codecTarget, setCodecTarget] = useState<CodecTarget>(null)
  const json = useMemo(() => recordedJson(props.sourceExchange), [props.sourceExchange])

  const url =
    typeof step.request.url === 'string'
      ? parseUrlToSpec(step.request.url, shouldAutoEncode)
      : step.request.url

  const editStep = (mutate: (target: MutableHttpStep) => void): void => {
    onEdit((draft) => {
      const target = draft.steps.find((item) => item.id === step.id)
      if (target !== undefined && target.kind === 'http') mutate(target)
    })
  }

  const parameterizeQuery = (index: number): void => {
    const current = url.query[index]
    if (current === undefined) return
    props.onRequestParam(current.name || 'param', (name, description) => {
      editStep((target) => {
        structuredQuery(target, (structured) => {
          const param = structured.query[index]
          if (param === undefined) return
          param.value = inputTemplate(name)
          param.codecs = []
        })
      })
    })
  }

  const parameterizeHeader = (index: number): void => {
    const header = step.request.headers[index]
    if (header === undefined) return
    props.onRequestParam(header[0].toLowerCase().replace(/-/g, '_'), (name, description) => {
      editStep((target) => {
        const current = target.request.headers[index]
        if (current === undefined) return
        target.request.headers[index] = [current[0], inputTemplate(name)]
      })
    })
  }

  const bindHeaderEnv = (index: number): void => {
    const header = step.request.headers[index]
    if (header === undefined) return
    const suggested = header[1].includes('Bearer ')
      ? 'Bearer '
      : header[0].toLowerCase() === 'authorization'
        ? 'Bearer '
        : ''
    props.onRequestEnv(suggested, (template) => {
      editStep((target) => {
        const current = target.request.headers[index]
        if (current === undefined) return
        target.request.headers[index] = [current[0], template]
      })
    })
  }

  const updateBodyJson = (path: readonly (string | number)[], next: JsonValue): void => {
    editStep((target) => {
      if (target.request.body?.kind !== 'json') return
      target.request.body.value = setAtPath(target.request.body.value, path, next)
    })
  }

  const parameterizeBodyLeaf = (path: readonly (string | number)[], _current: string): void => {
    const suggested = path.length > 0 ? String(path[path.length - 1]) : 'param'
    props.onRequestParam(suggested, (name, description) => {
      editStep((target) => {
        if (target.request.body?.kind !== 'json') return
        target.request.body.value = setAtPath(
          target.request.body.value,
          path,
          inputTemplate(name),
        )
      })
    })
  }

  const addExtractor = (): void => {
    setExtractError(null)
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(extractName)) {
      setExtractError('输出名必须以字母开头，只包含字母、数字和下划线')
      return
    }
    if (extractName === 'status') {
      setExtractError('status 是保留名')
      return
    }
    if (Object.hasOwn(step.extract, extractName)) {
      setExtractError(`输出名 ${extractName} 已存在`)
      return
    }
    if (extractFrom !== 'status' && extractPath.trim() === '') {
      setExtractError(extractFrom === 'body' ? '请填写 JSONPath' : '请填写响应头名称')
      return
    }
    const extractor: Extractor =
      extractFrom === 'body'
        ? { from: 'body', jsonPath: extractPath.trim(), ...(extractMultiple ? { multiple: true } : {}) }
        : extractFrom === 'header'
          ? { from: 'header', name: extractPath.trim() }
          : { from: 'status' }
    editStep((target) => {
      target.extract[extractName] = extractor
    })
    setExtractName('')
    setExtractPath('$.')
    setExtractMultiple(false)
  }

  const previewExtractor = (name: string, extractor: Extractor): void => {
    setPreviews((current) => ({ ...current, [name]: '…' }))
    try {
      if (extractor.from === 'status') {
        setPreviews((current) => ({
          ...current,
          [name]: `录制状态码：${props.sourceExchange?.status ?? '未知'}`,
        }))
        return
      }
      if (extractor.from === 'header') {
        const header = props.sourceExchange?.responseHeaders.find(
          ([headerName]) => headerName.toLowerCase() === extractor.name.toLowerCase(),
        )
        setPreviews((current) => ({
          ...current,
          [name]: header === undefined ? '录制响应里没有这个头' : header[1],
        }))
        return
      }
      if (json === null) {
        setPreviews((current) => ({ ...current, [name]: '录制响应不是 JSON，无法预览' }))
        return
      }
      const matches = JSONPath({ path: extractor.jsonPath, json, wrap: true }) as unknown[]
      setPreviews((current) => ({
        ...current,
        [name]: JSON.stringify(extractor.multiple === true || matches.length !== 1 ? matches : matches[0], null, 2),
      }))
    } catch (previewError) {
      setPreviews((current) => ({
        ...current,
        [name]: `预览失败：${previewError instanceof Error ? previewError.message : String(previewError)}`,
      }))
    }
  }

  const codecDrawer = ((): React.JSX.Element | null => {
    if (codecTarget === null) return null
    if (codecTarget.kind === 'query') {
      const param = url.query[codecTarget.index]
      if (param === undefined) return null
      return (
        <CodecDrawer
          title={`编码 · query.${param.name}`}
          value={param.value}
          codecs={param.codecs}
          onClose={() => setCodecTarget(null)}
          onRequestParam={props.onRequestParam}
          onSave={(value, codecs) => {
            editStep((target) => {
              structuredQuery(target, (structured) => {
                const current = structured.query[codecTarget.index]
                if (current === undefined) return
                current.value = value
                current.codecs = codecs
              })
            })
            setCodecTarget(null)
          }}
        />
      )
    }
    if (codecTarget.kind === 'formField') {
      if (step.request.body?.kind !== 'form') return null
      const field = step.request.body.fields[codecTarget.index]
      if (field === undefined) return null
      return (
        <CodecDrawer
          title={`编码 · form.${field.name}`}
          value={field.value}
          codecs={field.codecs}
          onClose={() => setCodecTarget(null)}
          onRequestParam={props.onRequestParam}
          onSave={(value, codecs) => {
            editStep((target) => {
              if (target.request.body?.kind !== 'form') return
              const current = target.request.body.fields[codecTarget.index]
              if (current === undefined) return
              current.value = value
              current.codecs = codecs
            })
            setCodecTarget(null)
          }}
        />
      )
    }
    if (codecTarget.kind === 'body') {
      if (step.request.body?.kind !== 'encoded') return null
      return (
        <CodecDrawer
          title="编码 · 请求体"
          value={step.request.body.value}
          codecs={step.request.body.codecs}
          onClose={() => setCodecTarget(null)}
          onRequestParam={props.onRequestParam}
          onSave={(value, codecs) => {
            editStep((target) => {
              if (target.request.body?.kind !== 'encoded') return
              target.request.body.value = value
              target.request.body.codecs = codecs
            })
            setCodecTarget(null)
          }}
        />
      )
    }
    if (step.request.body?.kind !== 'json') return null
    const node = getAtPath(step.request.body.value, codecTarget.path)
    const inner = node === undefined ? null : readEncodedValue(node)
    if (inner === null) return null
    return (
      <CodecDrawer
        title={`编码 · ${pathToText(codecTarget.path)}`}
        value={inner.value}
        codecs={inner.codecs}
        onClose={() => setCodecTarget(null)}
        onRequestParam={props.onRequestParam}
        onSave={(value, codecs) => {
          editStep((target) => {
            if (target.request.body?.kind !== 'json') return
            target.request.body.value = setAtPath(
              target.request.body.value,
              codecTarget.path,
              makeEncodedValue(codecs, value),
            )
          })
          setCodecTarget(null)
        }}
      />
    )
  })()

  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-head">
          <h2>请求</h2>
          <span className="small muted">
            步骤 <span className="mono">{step.id}</span>
          </span>
        </div>
        <div className="panel-body stack">
          <div className="row">
            <select
              className="select"
              style={{ width: 100 }}
              value={step.request.method}
              onChange={(event) =>
                editStep((target) => {
                  target.request.method = event.target.value
                })
              }
            >
              {['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].map((method) => (
                <option key={method} value={method}>
                  {method}
                </option>
              ))}
            </select>
            <input
              className="input input-mono grow"
              value={url.base}
              onChange={(event) =>
                editStep((target) => {
                  structuredQuery(target, (structured) => {
                    structured.base = event.target.value
                  })
                })
              }
              spellCheck={false}
            />
          </div>

          <div>
            <div className="subhead">
              <h3>Query</h3>
              <button
                className="btn btn-sm"
                type="button"
                onClick={() =>
                  editStep((target) => {
                    structuredQuery(target, (structured) => {
                      structured.query.push({ name: 'param', value: '', codecs: [] })
                    })
                  })
                }
              >
                添加参数
              </button>
            </div>
            {url.query.length === 0 ? (
              <div className="small muted">没有 query 参数</div>
            ) : (
              <div className="kv-list">
                <div className="kv-row-header">
                  <span>键</span>
                  <span>值</span>
                  <span />
                </div>
                {url.query.map((param, index) => {
                  const plain = param.codecs.length === 0 && typeof param.value === 'string'
                  return (
                    <div className="kv-row" key={`${param.name}-${index}`}>
                      <input
                        className="input input-mono"
                        value={param.name}
                        onChange={(event) =>
                          editStep((target) => {
                            structuredQuery(target, (structured) => {
                              const current = structured.query[index]
                              if (current === undefined) return
                              current.name = event.target.value
                            })
                          })
                        }
                      />
                      <div className="row">
                        {plain ? (
                          <input
                            className="input input-mono grow"
                            value={param.value}
                            onChange={(event) =>
                              editStep((target) => {
                                structuredQuery(target, (structured) => {
                                  const current = structured.query[index]
                                  if (current === undefined) return
                                  current.value = event.target.value
                                })
                              })
                            }
                          />
                        ) : (
                          <div className="row grow">
                            <span className="chip muted">
                              {param.codecs.length === 0 ? '对象' : param.codecs.join(' → ')}
                            </span>
                            <span className="mono small muted">{valuePreview(param.value)}</span>
                          </div>
                        )}
                        {plain ? (
                          <button
                            className="btn btn-sm"
                            type="button"
                            onClick={() => parameterizeQuery(index)}
                          >
                            参数
                          </button>
                        ) : null}
                        <button
                          className="btn btn-sm"
                          type="button"
                          onClick={() => setCodecTarget({ kind: 'query', index })}
                        >
                          编码
                        </button>
                      </div>
                      <button
                        className="btn btn-ghost btn-sm"
                        type="button"
                        onClick={() =>
                          editStep((target) => {
                            structuredQuery(target, (structured) => {
                              structured.query.splice(index, 1)
                            })
                          })
                        }
                      >
                        删除
                      </button>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          <div>
            <div className="subhead">
              <h3>请求头</h3>
              <button
                className="btn btn-sm"
                type="button"
                onClick={() =>
                  editStep((target) => {
                    target.request.headers.push(['X-Header', ''])
                  })
                }
              >
                添加请求头
              </button>
            </div>
            {step.request.headers.length === 0 ? (
              <div className="small muted">没有请求头</div>
            ) : (
              <div className="kv-list">
                {step.request.headers.map((header, index) => (
                  <div className="kv-row" key={`${header[0]}-${index}`}>
                    <input
                      className="input input-mono"
                      value={header[0]}
                      onChange={(event) =>
                        editStep((target) => {
                          const existing = target.request.headers[index]
                          if (existing === undefined) return
                          target.request.headers[index] = [event.target.value, existing[1]]
                        })
                      }
                    />
                    <div className="row">
                      <input
                        className="input input-mono grow"
                        value={header[1]}
                        onChange={(event) =>
                          editStep((target) => {
                            const existing = target.request.headers[index]
                            if (existing === undefined) return
                            target.request.headers[index] = [existing[0], event.target.value]
                          })
                        }
                      />
                      <button
                        className="btn btn-sm"
                        type="button"
                        onClick={() => parameterizeHeader(index)}
                      >
                        参数
                      </button>
                      <button
                        className="btn btn-sm"
                        type="button"
                        onClick={() => bindHeaderEnv(index)}
                      >
                        绑定 env
                      </button>
                    </div>
                    <button
                      className="btn btn-ghost btn-sm"
                      type="button"
                      onClick={() =>
                        editStep((target) => {
                          target.request.headers = target.request.headers.filter(
                            (_item, position) => position !== index,
                          )
                        })
                      }
                    >
                      删除
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="small muted" style={{ marginTop: 6 }}>
              可用的环境变量：{props.envVarNames.length === 0 ? '（环境里还没有变量）' : props.envVarNames.join('、')}
            </div>
          </div>

          <div>
            <div className="subhead">
              <h3>请求体</h3>
              {step.request.body === null ? (
                <button
                  className="btn btn-sm"
                  type="button"
                  onClick={() =>
                    editStep((target) => {
                      target.request.body = { kind: 'json', value: {} }
                    })
                  }
                >
                  添加 JSON body
                </button>
              ) : (
                <button
                  className="btn btn-sm"
                  type="button"
                  onClick={() => {
                    if (!window.confirm('清空这个步骤的请求体？')) return
                    editStep((target) => {
                      target.request.body = null
                    })
                  }}
                >
                  清空
                </button>
              )}
            </div>
            {step.request.body === null ? (
              <div className="small muted">没有请求体</div>
            ) : step.request.body.kind === 'json' ? (
              <JsonTree
                value={step.request.body.value}
                onChange={updateBodyJson}
                onParameterize={parameterizeBodyLeaf}
                onEditEncoded={(path, _value, _codecs) =>
                  setCodecTarget({ kind: 'bodyLeaf', path: [...path] })
                }
              />
            ) : step.request.body.kind === 'form' ? (
              <div className="kv-list">
                {step.request.body.fields.map((field, index) => {
                  const plain = field.codecs.length === 0 && typeof field.value === 'string'
                  return (
                    <div className="kv-row" key={`${field.name}-${index}`}>
                      <input
                        className="input input-mono"
                        value={field.name}
                        onChange={(event) =>
                          editStep((target) => {
                            if (target.request.body?.kind !== 'form') return
                            const existing = target.request.body.fields[index]
                            if (existing === undefined) return
                            existing.name = event.target.value
                          })
                        }
                      />
                      <div className="row">
                        {plain ? (
                          <input
                            className="input input-mono grow"
                            value={typeof field.value === 'string' ? field.value : ''}
                            onChange={(event) =>
                              editStep((target) => {
                                if (target.request.body?.kind !== 'form') return
                                const existing = target.request.body.fields[index]
                                if (existing === undefined) return
                                existing.value = event.target.value
                              })
                            }
                          />
                        ) : (
                          <div className="row grow">
                            <span className="chip muted">
                              {field.codecs.length === 0 ? '对象' : field.codecs.join(' → ')}
                            </span>
                            <span className="mono small muted">{valuePreview(field.value)}</span>
                          </div>
                        )}
                        {plain ? (
                          <button
                            className="btn btn-sm"
                            type="button"
                            onClick={() =>
                              props.onRequestParam(field.name || 'param', (name, description) => {
                                editStep((target) => {
                                  if (target.request.body?.kind !== 'form') return
                                  const existing = target.request.body.fields[index]
                                  if (existing === undefined) return
                                  existing.value = inputTemplate(name)
                                  existing.codecs = []
                                })
                              })
                            }
                          >
                            参数
                          </button>
                        ) : null}
                        <button
                          className="btn btn-sm"
                          type="button"
                          onClick={() => setCodecTarget({ kind: 'formField', index })}
                        >
                          编码
                        </button>
                      </div>
                      <button
                        className="btn btn-ghost btn-sm"
                        type="button"
                        onClick={() =>
                          editStep((target) => {
                            if (target.request.body?.kind !== 'form') return
                            target.request.body.fields.splice(index, 1)
                          })
                        }
                      >
                        删除
                      </button>
                    </div>
                  )
                })}
                <div className="row">
                  <button
                    className="btn btn-sm"
                    type="button"
                    onClick={() =>
                      editStep((target) => {
                        if (target.request.body?.kind !== 'form') return
                        target.request.body.fields.push({ name: 'field', value: '', codecs: [] })
                      })
                    }
                  >
                    添加字段
                  </button>
                </div>
              </div>
            ) : step.request.body.kind === 'encoded' ? (
              <div className="stack-sm">
                <div className="row" style={{ flexWrap: 'wrap' }}>
                  <span className="chip muted">{step.request.body.contentType}</span>
                  <span className="chip">{step.request.body.codecs.join(' → ')}</span>
                  <span className="mono small muted">{valuePreview(step.request.body.value)}</span>
                  <button
                    className="btn btn-sm"
                    type="button"
                    onClick={() => setCodecTarget({ kind: 'body' })}
                  >
                    编辑编码内容
                  </button>
                </div>
                <Notice kind="info">
                  整段请求体会先解析模板，再按配方反向编码后发送。
                </Notice>
              </div>
            ) : (
              <Notice kind="info">
                这是原始请求体（{step.request.body.contentType}）。原始 body 会原样重放，但不能参数化。
              </Notice>
            )}
          </div>
        </div>
      </div>

      {(['pre', 'post'] as const).map((phase) => (
        <ScriptEditor
          key={`${step.id}-${phase}`}
          toolId={props.toolId}
          spec={props.spec}
          stepId={step.id}
          phase={phase}
          code={step.scripts?.[phase]?.code ?? ''}
          onEdit={(code) => onEdit((draft) => editStepScript(draft, step.id, phase, code))}
        />
      ))}

      <div className="panel">
        <div className="panel-head">
          <h2>本步骤输出</h2>
          <span className="small muted">供后续步骤通过 {'{{ steps.' + step.id + '.name }}'} 引用</span>
        </div>
        <div className="panel-body stack">
          {Object.keys(step.extract).length === 0 ? (
            <div className="small muted">还没有抽取输出。</div>
          ) : (
            <div className="kv-list">
              <div className="kv-row-header">
                <span>名称</span>
                <span>来源 / JSONPath</span>
                <span />
              </div>
              {Object.entries(step.extract).map(([name, extractor]) => (
                <div className="kv-row" key={name}>
                  <span className="mono">{name}</span>
                  <div className="row">
                    <span className="chip muted">
                      {extractor.from === 'body'
                        ? 'body'
                        : extractor.from === 'header'
                          ? 'header'
                          : 'status'}
                    </span>
                    <span className="mono small grow">
                      {extractor.from === 'body'
                        ? extractor.jsonPath
                        : extractor.from === 'header'
                          ? extractor.name
                          : ''}
                    </span>
                    {extractor.from === 'body' ? (
                      <label className="check small">
                        <input
                          type="checkbox"
                          checked={extractor.multiple === true}
                          onChange={(event) =>
                            editStep((target) => {
                              const current = target.extract[name]
                              if (current === undefined || current.from !== 'body') return
                              target.extract[name] = event.target.checked
                                ? { from: 'body', jsonPath: current.jsonPath, multiple: true }
                                : { from: 'body', jsonPath: current.jsonPath }
                            })
                          }
                        />
                        列表
                      </label>
                    ) : null}
                  </div>
                  <div className="row">
                    <button
                      className="btn btn-sm"
                      type="button"
                      onClick={() => previewExtractor(name, extractor)}
                    >
                      预览
                    </button>
                    <button
                      className="btn btn-ghost btn-sm"
                      type="button"
                      onClick={() =>
                        editStep((target) => {
                          delete target.extract[name]
                        })
                      }
                    >
                      删除
                    </button>
                  </div>
                  {previews[name] === undefined ? null : (
                    <div style={{ gridColumn: '1 / -1' }}>
                      <pre className="code">{previews[name]}</pre>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="kv-row">
            <input
              className="input input-mono"
              placeholder="输出名，如 orderIds"
              value={extractName}
              onChange={(event) => setExtractName(event.target.value)}
            />
            <div className="row">
              <select
                className="select"
                style={{ width: 110 }}
                value={extractFrom}
                onChange={(event) => {
                  const next = event.target.value as 'body' | 'header' | 'status'
                  setExtractFrom(next)
                  setExtractPath(next === 'body' ? '$.' : '')
                }}
              >
                <option value="body">body</option>
                <option value="header">header</option>
                <option value="status">status</option>
              </select>
              <input
                className="input input-mono grow"
                placeholder={extractFrom === 'header' ? '响应头名称' : '$.data[*].id'}
                value={extractFrom === 'status' ? '' : extractPath}
                disabled={extractFrom === 'status'}
                onChange={(event) => setExtractPath(event.target.value)}
              />
              {extractFrom === 'body' ? (
                <label className="check small nowrap">
                  <input
                    type="checkbox"
                    checked={extractMultiple}
                    onChange={(event) => setExtractMultiple(event.target.checked)}
                  />
                  列表
                </label>
              ) : null}
              <button className="btn btn-sm" type="button" onClick={addExtractor}>
                添加
              </button>
            </div>
            <span />
          </div>
          {extractError === null ? null : <Notice kind="error">{extractError}</Notice>}
        </div>
      </div>

      <details className="panel">
        <summary className="panel-head" style={{ cursor: 'pointer' }}>
          <h2>录制响应</h2>
          <span className="small muted">
            {props.sourceExchange === null
              ? '无关联录制'
              : `${props.sourceExchange.status ?? '—'} · ${props.sourceExchange.responseBody.contentType ?? ''}`}
          </span>
        </summary>
        <div className="panel-body">
          {props.sourceLoading ? (
            <div className="small muted">加载中…</div>
          ) : props.sourceExchange === null ? (
            <div className="small muted">这个步骤没有关联的录制请求。</div>
          ) : props.sourceExchange.responseBody.kind === 'text' ? (
            <pre className="code code-tall">
              {(props.sourceExchange.responseBody.text ?? '').slice(0, 20_000)}
            </pre>
          ) : (
            <div className="small muted">响应不是文本，无法预览。</div>
          )}
        </div>
      </details>

      {codecDrawer}
    </div>
  )
}
