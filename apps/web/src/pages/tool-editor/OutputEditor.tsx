import { useState } from 'react'
import { JSONPath } from 'jsonpath-plus'
import type { JsonValue } from '@webxport/core/browser'
import { apiRequest, messageOf } from '../../api'
import { Notice } from '../../components/ui'
import type { ExchangeDetail } from '../../types'
import { stepUrlText, type MutableSpec } from './helpers'

interface OutputEditorProps {
  spec: MutableSpec
  onEdit: (mutate: (draft: MutableSpec) => void) => void
}

export function OutputEditor(props: OutputEditorProps): React.JSX.Element {
  const { spec, onEdit } = props
  const [preview, setPreview] = useState<string | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const httpSteps = spec.steps.filter((step) => step.kind === 'http')
  const outputStep = spec.steps.find((step) => step.id === spec.output.fromStep)

  const runPreview = async (): Promise<void> => {
    setPreview(null)
    setPreviewError(null)
    if (spec.output.kind !== 'json') return
    if (outputStep === undefined || outputStep.kind !== 'http') {
      setPreviewError('输出步骤不存在')
      return
    }
    if (outputStep.sourceExchangeId === undefined) {
      setPreviewError('这个步骤没有关联录制，无法预览')
      return
    }
    setPreviewing(true)
    try {
      const response = await apiRequest<{ exchange: ExchangeDetail }>(
        `/api/exchanges/${outputStep.sourceExchangeId}`,
        'GET',
        undefined,
      )
      const body = response.exchange.responseBody
      if (body.kind !== 'text' || !(body.contentType ?? '').toLowerCase().includes('json')) {
        setPreviewError('录制响应不是 JSON')
        return
      }
      const parsed = JSON.parse(body.text ?? '') as JsonValue
      const matches = JSONPath({ path: spec.output.jsonPath, json: parsed, wrap: true }) as unknown as unknown[]
      if (matches.length === 0) {
        setPreviewError('JSONPath 没有匹配到任何值')
        return
      }
      setPreview(JSON.stringify(matches.length === 1 ? matches[0] : matches, null, 2))
    } catch (previewFailure) {
      setPreviewError(messageOf(previewFailure))
    } finally {
      setPreviewing(false)
    }
  }

  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-head">
          <div>
            <h2>输出</h2>
            <div className="small muted" style={{ marginTop: 3 }}>
              决定 AI 最终拿到的是裁剪后的 JSON，还是一个可下载文件。
            </div>
          </div>
          <div className="row">
            <select
              className="select"
              style={{ width: 120 }}
              value={spec.output.kind}
              onChange={(event) => {
                const kind = event.target.value
                onEdit((draft) => {
                  if (kind === 'artifact') {
                    draft.output = { kind: 'artifact', fromStep: draft.output.fromStep }
                  } else {
                    draft.output = {
                      kind: 'json',
                      fromStep: draft.output.fromStep,
                      jsonPath: '$',
                      maxBytes: 100_000,
                    }
                  }
                })
              }}
            >
              <option value="json">JSON</option>
              <option value="artifact">文件</option>
            </select>
            {spec.output.kind === 'json' ? (
              <button className="btn btn-sm" type="button" disabled={previewing} onClick={() => void runPreview()}>
                {previewing ? '预览中…' : '用录制响应预览'}
              </button>
            ) : null}
          </div>
        </div>
        <div className="panel-body stack">
          <div className="form-row">
            <label className="field">
              <span className="field-label">输出来自步骤</span>
              <select
                className="select"
                value={spec.output.fromStep}
                onChange={(event) =>
                  onEdit((draft) => {
                    draft.output.fromStep = event.target.value
                  })
                }
              >
                {httpSteps.map((step) => (
                  <option key={step.id} value={step.id}>
                    {step.id} · {step.request.method} {stepUrlText(step.request.url)}
                  </option>
                ))}
              </select>
            </label>
            {spec.output.kind === 'json' ? (
              <>
                <label className="field">
                  <span className="field-label">JSONPath</span>
                  <input
                    className="input input-mono"
                    value={spec.output.jsonPath}
                    onChange={(event) =>
                      onEdit((draft) => {
                        if (draft.output.kind !== 'json') return
                        draft.output.jsonPath = event.target.value
                      })
                    }
                  />
                </label>
                <label className="field">
                  <span className="field-label">最大字节数</span>
                  <input
                    className="input"
                    type="number"
                    min={1024}
                    value={spec.output.maxBytes}
                    onChange={(event) =>
                      onEdit((draft) => {
                        if (draft.output.kind !== 'json') return
                        draft.output.maxBytes = Number(event.target.value)
                      })
                    }
                  />
                </label>
              </>
            ) : (
              <label className="field">
                <span className="field-label">文件名（可选）</span>
                <input
                  className="input input-mono"
                  placeholder="orders.csv"
                  value={spec.output.filename ?? ''}
                  onChange={(event) =>
                    onEdit((draft) => {
                      if (draft.output.kind !== 'artifact') return
                      draft.output.filename = event.target.value === '' ? undefined : event.target.value
                    })
                  }
                />
              </label>
            )}
          </div>
          {spec.output.kind === 'artifact' ? (
            <Notice kind="info">
              文件会保存到服务端并返回一个 7 天有效的签名链接。目标响应过大时优先使用这种输出。
            </Notice>
          ) : (
            <div className="small muted">
              超过上限时会截断数组并标注 truncated；需要完整数据时请改用文件输出。
            </div>
          )}
          {previewError === null ? null : <Notice kind="error">{previewError}</Notice>}
          {preview === null ? null : <pre className="code code-tall">{preview}</pre>}
        </div>
      </div>
    </div>
  )
}
