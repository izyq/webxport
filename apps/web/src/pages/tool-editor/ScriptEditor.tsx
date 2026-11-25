import { useState } from 'react'
import type { ScriptPhase, ToolSpec } from '@webxport/core/browser'
import { apiRequest, messageOf } from '../../api'
import { Field, Modal, Notice } from '../../components/ui'
import type { GeneratedScript } from '../../types'

const phaseTitles = { pre: '预请求脚本', post: '请求后脚本' } satisfies Record<ScriptPhase, string>

interface ScriptEditorProps {
  toolId: string
  spec: ToolSpec
  stepId: string
  phase: ScriptPhase
  code: string
  onEdit: (code: string) => void
}

export function ScriptEditor(props: ScriptEditorProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const title = phaseTitles[props.phase]
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>{title}</h2>
        <button className="btn btn-sm" type="button" onClick={() => setOpen(true)}>AI 生成</button>
      </div>
      <div className="panel-body">
        <textarea
          className="textarea input-mono"
          aria-label={title}
          rows={6}
          spellCheck={false}
          placeholder={props.phase === 'pre' ? "ctx.setHeader('X-Timestamp', ctx.now())" : 'return { result: ctx.response.data }'}
          value={props.code}
          onChange={(event) => props.onEdit(event.target.value)}
        />
      </div>
      {open ? (
        <GenerateScriptModal
          {...props}
          title={title}
          onClose={() => setOpen(false)}
          onApply={(code) => {
            props.onEdit(code)
            setOpen(false)
          }}
        />
      ) : null}
    </section>
  )
}

function GenerateScriptModal(props: Pick<ScriptEditorProps, 'toolId' | 'spec' | 'stepId' | 'phase'> & {
  title: string
  onClose: () => void
  onApply: (code: string) => void
}): React.JSX.Element {
  const [requirement, setRequirement] = useState('')
  const [generated, setGenerated] = useState<GeneratedScript | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const generate = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setGenerated(null)
    try {
      setGenerated(await apiRequest<GeneratedScript>(`/api/tools/${props.toolId}/scripts/generate`, 'POST', {
        stepId: props.stepId,
        phase: props.phase,
        requirement: requirement.trim(),
        spec: props.spec,
      }))
    } catch (generationError) {
      setError(messageOf(generationError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={`AI 生成 · ${props.title}`}
      onClose={props.onClose}
      maxWidth={760}
      footer={
        <>
          <button className="btn" type="button" disabled={busy || requirement.trim() === ''} onClick={() => void generate()}>
            {busy ? '生成中…' : '生成'}
          </button>
          <button
            className="btn btn-primary"
            type="button"
            disabled={generated === null}
            onClick={() => { if (generated !== null) props.onApply(generated.code) }}
          >
            应用
          </button>
        </>
      }
    >
      <div className="stack">
        <Field label="脚本要求">
          <textarea
            className="textarea"
            rows={4}
            value={requirement}
            disabled={busy}
            onChange={(event) => {
              setRequirement(event.target.value)
              setGenerated(null)
              setError(null)
            }}
          />
        </Field>
        {error === null ? null : <Notice kind="error">{error}</Notice>}
        {generated === null ? null : (
          <>
            <pre className="code code-tall">{generated.code}</pre>
            <p className="small">{generated.explanation}</p>
          </>
        )}
      </div>
    </Modal>
  )
}
