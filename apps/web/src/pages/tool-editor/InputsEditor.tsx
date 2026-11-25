import { useState } from 'react'
import { Notice } from '../../components/ui'
import { addInputProperty, countInputRefs, type MutableSpec } from './helpers'

interface InputsEditorProps {
  spec: MutableSpec
  onEdit: (mutate: (draft: MutableSpec) => void) => void
}

export function InputsEditor(props: InputsEditorProps): React.JSX.Element {
  const { spec, onEdit } = props
  const [name, setName] = useState('')
  const [type, setType] = useState<'string' | 'number' | 'boolean'>('string')
  const [description, setDescription] = useState('')
  const [error, setError] = useState<string | null>(null)

  const add = (): void => {
    setError(null)
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
      setError('参数名必须以字母开头，只包含字母、数字和下划线')
      return
    }
    if (Object.hasOwn(spec.inputSchema.properties, name)) {
      setError(`参数 ${name} 已存在`)
      return
    }
    onEdit((draft) => {
      addInputProperty(draft, name, type, description.trim() === '' ? `参数 ${name}` : description.trim())
    })
    setName('')
    setDescription('')
  }

  const remove = (paramName: string): void => {
    const references = countInputRefs(spec, paramName)
    if (
      references > 0 &&
      !window.confirm(`参数 ${paramName} 仍被引用 ${references} 次，删除后需要手动修改模板。继续？`)
    ) {
      return
    }
    onEdit((draft) => {
      delete draft.inputSchema.properties[paramName]
      draft.inputSchema.required = draft.inputSchema.required.filter((item) => item !== paramName)
    })
  }

  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-head">
          <div>
            <h2>输入参数</h2>
            <div className="small muted" style={{ marginTop: 3 }}>
              参数会生成 MCP 工具的参数表，AI 调用时按这里填值。
            </div>
          </div>
        </div>
        <div className="panel-body stack">
          {Object.keys(spec.inputSchema.properties).length === 0 ? (
            <div className="small muted">还没有参数。在请求里点击「参数」即可创建。</div>
          ) : (
            <div className="kv-list">
              <div className="kv-row-header">
                <span>名称</span>
                <span>类型 / 描述</span>
                <span>必填</span>
                <span />
              </div>
              {Object.entries(spec.inputSchema.properties).map(([paramName, property]) => (
                <div className="kv-row" key={paramName}>
                  <span className="mono">{paramName}</span>
                  <div className="row">
                    <select
                      className="select"
                      style={{ width: 100 }}
                      value={property.type}
                      onChange={(event) =>
                        onEdit((draft) => {
                          const current = draft.inputSchema.properties[paramName]
                          if (current === undefined) return
                          current.type = event.target.value as 'string' | 'number' | 'boolean'
                        })
                      }
                    >
                      <option value="string">string</option>
                      <option value="number">number</option>
                      <option value="boolean">boolean</option>
                    </select>
                    <input
                      className="input grow"
                      value={property.description}
                      placeholder="说明这个参数"
                      onChange={(event) =>
                        onEdit((draft) => {
                          const current = draft.inputSchema.properties[paramName]
                          if (current === undefined) return
                          current.description = event.target.value
                        })
                      }
                      onBlur={(event) => {
                        if (event.target.value.trim() !== '') return
                        onEdit((draft) => {
                          const current = draft.inputSchema.properties[paramName]
                          if (current === undefined) return
                          current.description = `参数 ${paramName}`
                        })
                      }}
                    />
                  </div>
                  <label className="check small">
                    <input
                      type="checkbox"
                      checked={spec.inputSchema.required.includes(paramName)}
                      onChange={(event) =>
                        onEdit((draft) => {
                          const required = new Set(draft.inputSchema.required)
                          if (event.target.checked) required.add(paramName)
                          else required.delete(paramName)
                          draft.inputSchema.required = [...required]
                        })
                      }
                    />
                    必填
                  </label>
                  <button className="btn btn-ghost btn-sm" type="button" onClick={() => remove(paramName)}>
                    删除
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="kv-row">
            <input
              className="input input-mono"
              placeholder="参数名"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <div className="row">
              <select
                className="select"
                style={{ width: 100 }}
                value={type}
                onChange={(event) => setType(event.target.value as 'string' | 'number' | 'boolean')}
              >
                <option value="string">string</option>
                <option value="number">number</option>
                <option value="boolean">boolean</option>
              </select>
              <input
                className="input grow"
                placeholder="描述"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
              <button className="btn btn-sm" type="button" onClick={add}>
                添加
              </button>
            </div>
            <span />
          </div>
          {error === null ? null : <Notice kind="error">{error}</Notice>}
        </div>
      </div>
    </div>
  )
}
