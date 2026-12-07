import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import {
  buildCurlCommand,
  sampleInputBody,
  type BindingSuggestion,
  type JsonValue,
  type ToolSpec,
} from '@webxport/core/browser'
import { apiRequest, messageOf } from '../api'
import { isValidToolSegment } from '../api-segment'
import { BackLink, Field, MethodBadge, Modal, Notice, Spinner, StatusChip } from '../components/ui'
import type { ExchangeDetail, ToolEditorData } from '../types'
import { InputsEditor } from './tool-editor/InputsEditor'
import { OutputEditor } from './tool-editor/OutputEditor'
import { RequestEditor } from './tool-editor/RequestEditor'
import { TestPanel } from './tool-editor/TestPanel'
import {
  addInputProperty,
  applySuggestion,
  cloneSpec,
  commitSpec,
  createStarterSpec,
  inputTemplate,
  normalizeSpecForEditor,
  stepUrlText,
  removeStep,
  uniqueInputName,
  uniqueStepId,
  type MutableHttpStep,
  type MutablePollStep,
  type MutableSpec,
} from './tool-editor/helpers'

type Tab = 'request' | 'inputs' | 'output' | 'test'

type DialogState =
  | {
      kind: 'param'
      suggestedName: string
      apply: (name: string, description: string) => void
    }
  | {
      kind: 'env'
      suggestedPrefix: string
      apply: (template: string) => void
    }
  | null

interface NavigationState {
  warnings?: string[]
  envVars?: string[]
  suggestions?: BindingSuggestion[]
}

function equalsText(value: JsonValue): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

function parseEqualsText(text: string): JsonValue {
  try {
    return JSON.parse(text) as JsonValue
  } catch {
    return text
  }
}

export function ToolEditorPage(): React.JSX.Element {
  const params = useParams<{ id: string }>()
  const navigate = useNavigate()
  const id = params.id ?? ''
  const location = useLocation()
  const toolsPath = `/tools${location.search}`
  const navState = location.state as NavigationState | null
  const exchangeCache = useRef(new Map<string, ExchangeDetail>())

  const [detail, setDetail] = useState<ToolEditorData | null>(null)
  const [spec, setSpec] = useState<ToolSpec | null>(null)
  const [baseline, setBaseline] = useState<ToolSpec | null>(null)
  const specRef = useRef<ToolSpec | null>(null)
  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [apiSegment, setApiSegment] = useState('')
  const [description, setDescription] = useState('')
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
  const [tab, setTab] = useState<Tab>(
    navState?.suggestions !== undefined && navState.suggestions.length > 0 ? 'inputs' : 'request',
  )
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [warnings, setWarnings] = useState<string[]>(navState?.warnings ?? [])
  const [suggestions, setSuggestions] = useState<BindingSuggestion[]>(navState?.suggestions ?? [])
  const envVars = navState?.envVars ?? []
  const [saving, setSaving] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [sourceExchange, setSourceExchange] = useState<ExchangeDetail | null>(null)
  const [sourceLoading, setSourceLoading] = useState(false)
  const [dialog, setDialog] = useState<DialogState>(null)
  const [paramName, setParamName] = useState('')
  const [paramDescription, setParamDescription] = useState('')
  const [envName, setEnvName] = useState('')
  const [envPrefix, setEnvPrefix] = useState('')
  const [versionsOpen, setVersionsOpen] = useState(false)
  const [versions, setVersions] = useState<
    { id: string; version: number; createdAt: number; current: boolean }[] | null
  >(null)
  const [curlOpen, setCurlOpen] = useState(false)
  const [curlApiKey, setCurlApiKey] = useState('')

  const applyLoaded = (data: ToolEditorData): void => {
    setDetail(data)
    setName(data.tool.name)
    setSlug(data.tool.slug)
    setApiSegment(data.tool.apiSegment)
    setDescription(data.tool.description)
    const initial = normalizeSpecForEditor(
      data.draftSpec ?? createStarterSpec(data.environment.id, data.environment.startUrl),
    )
    specRef.current = initial
    setSpec(initial)
    setBaseline(initial)
    setSelectedStepId(initial.steps[0]?.id ?? null)
  }

  const load = async (): Promise<void> => {
    try {
      const data = await apiRequest<ToolEditorData>(`/api/tools/${id}`, 'GET', undefined)
      applyLoaded(data)
    } catch (loadError) {
      setError(messageOf(loadError))
    }
  }

  useEffect(() => {
    void load()
  }, [id])

  useEffect(() => {
    if (spec === null) return
    if (selectedStepId !== null && spec.steps.some((step) => step.id === selectedStepId)) return
    setSelectedStepId(spec.steps[0]?.id ?? null)
  }, [spec, selectedStepId])

  const selectedStep = spec?.steps.find((step) => step.id === selectedStepId) ?? null
  const sourceId = selectedStep?.kind === 'http' ? selectedStep.sourceExchangeId : undefined

  useEffect(() => {
    if (sourceId === undefined) {
      setSourceExchange(null)
      return
    }
    const cached = exchangeCache.current.get(sourceId)
    if (cached !== undefined) {
      setSourceExchange(cached)
      return
    }
    let cancelled = false
    setSourceLoading(true)
    apiRequest<{ exchange: ExchangeDetail }>(`/api/exchanges/${sourceId}`, 'GET', undefined)
      .then((response) => {
        exchangeCache.current.set(sourceId, response.exchange)
        if (!cancelled) setSourceExchange(response.exchange)
      })
      .catch((exchangeError: unknown) => {
        if (!cancelled) setError(messageOf(exchangeError))
      })
      .finally(() => {
        if (!cancelled) setSourceLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [sourceId])

  const dirty = useMemo(() => {
    if (detail === null || spec === null || baseline === null) return false
    return (
      JSON.stringify(spec) !== JSON.stringify(baseline) ||
      name !== detail.tool.name ||
      slug !== detail.tool.slug ||
      apiSegment !== detail.tool.apiSegment ||
      description !== detail.tool.description
    )
  }, [detail, spec, baseline, name, slug, apiSegment, description])

  useEffect(() => {
    if (!dirty) return
    const handler = (event: BeforeUnloadEvent): void => {
      event.preventDefault()
    }
    window.addEventListener('beforeunload', handler)
    return () => {
      window.removeEventListener('beforeunload', handler)
    }
  }, [dirty])

  const commitNextSpec = (next: ToolSpec): void => {
    specRef.current = next
    setSpec(next)
  }

  const editSpec = (mutate: (draft: MutableSpec) => void): void => {
    const current = specRef.current
    if (current === null) return
    const draft = cloneSpec(current)
    mutate(draft)
    commitNextSpec(commitSpec(draft))
  }

  const openParamDialog = (
    suggestedName: string,
    apply: (paramName: string, paramDescription: string) => void,
  ): void => {
    setParamName(spec === null ? suggestedName : uniqueInputName(cloneSpec(spec), suggestedName))
    setParamDescription('')
    setDialog({ kind: 'param', suggestedName, apply })
  }

  const openEnvDialog = (suggestedPrefix: string, apply: (template: string) => void): void => {
    setEnvName(detail?.envVarNames[0] ?? '')
    setEnvPrefix(suggestedPrefix)
    setDialog({ kind: 'env', suggestedPrefix, apply })
  }

  const confirmDialog = (): void => {
    if (dialog === null) return
    if (dialog.kind === 'param') {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(paramName)) {
        setError('参数名必须以字母开头，只包含字母、数字和下划线')
        return
      }
      const description =
        paramDescription.trim() === '' ? `参数 ${paramName}` : paramDescription.trim()
      editSpec((draft) => {
        addInputProperty(draft, paramName, 'string', description)
      })
      dialog.apply(paramName, description)
    } else {
      if (envName === '') {
        setError('请选择环境变量')
        return
      }
      const template = `${envPrefix}{{ env.${envName} }}`
      dialog.apply(template)
    }
    setDialog(null)
  }

  const save = async (): Promise<boolean> => {
    if (spec === null) return false
    if (!isValidToolSegment(apiSegment)) {
      setError('工具段只能包含英文字母、数字、下划线（_）、连字符（-）和点号（.），且必须以字母或数字开头')
      return false
    }
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const response = await apiRequest<ToolEditorData>(`/api/tools/${id}`, 'PUT', {
        name,
        slug,
        apiSegment,
        description,
        draftSpec: spec,
      })
      setDetail((current) => ({
        ...response,
        currentVersion: current?.currentVersion ?? null,
      }))
      setName(response.tool.name)
      setSlug(response.tool.slug)
      setApiSegment(response.tool.apiSegment)
      setDescription(response.tool.description)
      if (response.draftSpec !== null) {
        setBaseline(response.draftSpec)
        specRef.current = response.draftSpec
        setSpec(response.draftSpec)
      }
      setNotice('草稿已保存')
      return true
    } catch (saveError) {
      setError(messageOf(saveError))
      return false
    } finally {
      setSaving(false)
    }
  }

  const publish = async (): Promise<void> => {
    setPublishing(true)
    setError(null)
    setNotice(null)
    try {
      const saved = await save()
      if (!saved) return
      const response = await apiRequest<{
        versionId: string
        version: number
        apiPath: string
      }>(`/api/tools/${id}/publish`, 'POST', {})
      setNotice(
        `已发布 v${response.version}，MCP 客户端现在可以调用；正式 API 端点 ${response.apiPath} 已固定。`,
      )
      await load()
    } catch (publishError) {
      setError(messageOf(publishError))
    } finally {
      setPublishing(false)
    }
  }

  const disable = async (): Promise<void> => {
    if (!window.confirm('停用后 MCP 客户端将不再看到这个工具，已发布版本保留。继续？')) return
    try {
      await apiRequest(`/api/tools/${id}/disable`, 'POST', {})
      setNotice('工具已停用')
      await load()
    } catch (disableError) {
      setError(messageOf(disableError))
    }
  }

  const remove = async (): Promise<void> => {
    if (detail === null) return
    if (!window.confirm(`删除工具「${detail.tool.name}」？已发布的版本和运行记录会一并删除。`)) {
      return
    }
    try {
      await apiRequest(`/api/tools/${id}`, 'DELETE', undefined)
      navigate(toolsPath)
    } catch (removeError) {
      setError(messageOf(removeError))
    }
  }

  const applyBindingSuggestion = (suggestion: BindingSuggestion): void => {
    const current = specRef.current
    if (current === null) return
    try {
      commitNextSpec(applySuggestion(current, suggestion))
      setSuggestions((items) => items.filter((item) => item !== suggestion))
      setNotice(
        `已把 step ${suggestion.stepId} 的值绑定到 ${suggestion.sourceStepId}.${suggestion.extractName}`,
      )
    } catch (applyError) {
      setError(messageOf(applyError))
    }
  }

  const addStep = (): void => {
    if (detail === null) return
    editSpec((draft) => {
      const stepId = uniqueStepId(draft)
      draft.steps.push({
        kind: 'http',
        id: stepId,
        request: {
          method: 'GET',
          url: detail.environment.startUrl,
          headers: [],
          body: null,
        },
        extract: {},
      })
    })
  }

  const addPoll = (): void => {
    if (selectedStep === null || selectedStep.kind !== 'http' || spec === null) return
    const used = new Set(spec.steps.map((step) => step.id))
    let pollIndex = 1
    while (used.has(`poll${pollIndex}`)) pollIndex += 1
    const pollId = `poll${pollIndex}`
    const sourceStepId = selectedStep.id
    editSpec((draft) => {
      const index = draft.steps.findIndex((step) => step.id === sourceStepId)
      if (index < 0) return
      const poll: MutablePollStep = {
        kind: 'poll',
        id: pollId,
        sourceStepId,
        until: { path: '$.status', equals: 'done' },
        intervalMs: 1000,
        timeoutMs: 60_000,
      }
      draft.steps.splice(index + 1, 0, poll)
    })
    setSelectedStepId(pollId)
  }

  const moveStep = (direction: -1 | 1): void => {
    if (selectedStepId === null) return
    editSpec((draft) => {
      const index = draft.steps.findIndex((step) => step.id === selectedStepId)
      const target = index + direction
      if (index < 0 || target < 0 || target >= draft.steps.length) return
      const [item] = draft.steps.splice(index, 1)
      if (item !== undefined) draft.steps.splice(target, 0, item)
    })
  }

  const deleteStep = (): void => {
    if (selectedStepId === null) return
    if (!window.confirm(`删除步骤 ${selectedStepId}？引用它的模板会失效。`)) return
    editSpec((draft) => {
      removeStep(draft, selectedStepId)
    })
  }

  if (detail === null || spec === null) {
    return (
      <div className="page">
        <BackLink to={toolsPath}>工具</BackLink>
        {error === null ? <Spinner /> : <Notice kind="error">{error}</Notice>}
      </div>
    )
  }

  const methodEditable = selectedStep?.kind === 'http'
  const canCopyCurl =
    detail.tool.status === 'enabled' &&
    detail.tool.currentVersionId !== null &&
    detail.publishedSpec !== null
  const curlCommand =
    detail.publishedSpec === null
      ? null
      : buildCurlCommand({
          url: detail.apiUrl,
          apiKey: curlApiKey.trim() === '' ? '<API_KEY>' : curlApiKey.trim(),
          body: sampleInputBody(detail.publishedSpec.inputSchema),
        })

  const openCurl = (): void => {
    setCurlApiKey('')
    setCurlOpen(true)
  }

  const closeCurl = (): void => {
    setCurlOpen(false)
    setCurlApiKey('')
  }

  const copyCurl = async (command: string): Promise<void> => {
    try {
      if (navigator.clipboard === undefined) {
        throw new Error('当前浏览器不支持剪贴板 API，请手动选择命令复制')
      }
      await navigator.clipboard.writeText(command)
      setNotice('Curl 命令已复制到剪贴板')
      closeCurl()
    } catch (copyError) {
      setError(messageOf(copyError))
    }
  }

  return (
    <div className="page">
      <BackLink to={toolsPath}>工具</BackLink>
      <div className="editor-head">
        <div className="grow">
          <input
            className="tool-title-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            aria-label="工具名称"
          />
          <div className="editor-meta">
            <StatusChip status={detail.tool.status} />
            {dirty ? <span className="chip draft">未保存</span> : null}
            <span className="small muted">标识</span>
            <input
              className="input input-mono"
              style={{ width: 220, height: 28 }}
              value={slug}
              onChange={(event) => setSlug(event.target.value)}
              aria-label="工具标识"
            />
            <span className="small muted">
              {detail.currentVersion === null
                ? '尚未发布'
                : `当前 v${detail.currentVersion.version}`}
            </span>
            <button
              className="btn btn-ghost btn-sm"
              type="button"
              onClick={() => {
                setVersionsOpen(true)
                setVersions(null)
                void apiRequest<{
                  versions: { id: string; version: number; createdAt: number; current: boolean }[]
                }>(`/api/tools/${detail.tool.id}/versions`, 'GET', undefined)
                  .then((response) => setVersions(response.versions))
                  .catch((versionError: unknown) => setError(messageOf(versionError)))
              }}
            >
              版本历史
            </button>
            <Link className="small" to={`/runs?toolId=${detail.tool.id}`}>
              运行记录
            </Link>
          </div>
          <input
            className="input"
            style={{ marginTop: 8 }}
            value={description}
            placeholder="工具描述：这段文字会直接给 AI 看"
            onChange={(event) => setDescription(event.target.value)}
          />
          <div className="row" style={{ marginTop: 8, flexWrap: 'wrap' }}>
            <span className="field-label nowrap">正式 API</span>
            <span className="mono small muted">
              POST /api/{detail.environment.apiSegment}/
            </span>
            <input
              className="input input-mono"
              style={{ width: 200, height: 28 }}
              value={apiSegment}
              disabled={detail.tool.currentVersionId !== null}
              onChange={(event) => setApiSegment(event.target.value)}
              aria-label="正式 API 工具段"
            />
            {detail.tool.currentVersionId === null ? (
              <span className="small muted">首次发布前可修改工具段</span>
            ) : (
              <span className="chip muted">端点已固定</span>
            )}
          </div>
        </div>
        <div className="page-actions">
          <button className="btn" type="button" disabled={saving} onClick={() => void save()}>
            {saving ? '保存中…' : '保存草稿'}
          </button>
          <button className="btn" type="button" onClick={() => setTab('test')}>
            测试
          </button>
          <button
            className="btn"
            type="button"
            disabled={!canCopyCurl}
            title={
              canCopyCurl
                ? '使用当前发布版本的 inputSchema 生成 Curl 命令'
                : '只有已启用且已发布的工具可以复制 Curl'
            }
            onClick={openCurl}
          >
            复制 Curl
          </button>
          {canCopyCurl ? null : (
            <span className="small muted">发布并启用后可复制 Curl</span>
          )}
          <button
            className="btn btn-primary"
            type="button"
            disabled={publishing}
            onClick={() => void publish()}
          >
            {publishing ? '发布中…' : '发布'}
          </button>
          {detail.tool.status === 'enabled' ? (
            <button className="btn" type="button" onClick={() => void disable()}>
              停用
            </button>
          ) : null}
          <button className="btn btn-danger" type="button" onClick={() => void remove()}>
            删除
          </button>
        </div>
      </div>

      {warnings.length === 0 ? null : (
        <div style={{ marginBottom: 12 }}>
          <Notice kind="warn">
            <div className="row-between">
              <div>
                {warnings.map((warning) => (
                  <div key={warning}>{warning}</div>
                ))}
              </div>
              <button
                className="btn btn-ghost btn-sm"
                type="button"
                onClick={() => setWarnings([])}
              >
                知道了
              </button>
            </div>
          </Notice>
        </div>
      )}
      {envVars.length === 0 ? null : (
        <div style={{ marginBottom: 12 }}>
          <Notice kind="ok">
            已根据录制自动创建/更新环境变量：
            {envVars.map((name) => (
              <span className="mono" key={name}>
                {' '}
                {name}
              </span>
            ))}
            。令牌过期后可以在
            <Link to={`/environments/${detail.environment.id}`}> 环境页 </Link>
            更新。
          </Notice>
        </div>
      )}
      {notice === null ? null : (
        <div style={{ marginBottom: 12 }}>
          <Notice kind="ok">{notice}</Notice>
        </div>
      )}
      {error === null ? null : (
        <div style={{ marginBottom: 12 }}>
          <Notice kind="error">{error}</Notice>
        </div>
      )}

      <div className="editor-grid">
        <aside className="panel steps-panel">
          <div className="panel-head">
            <h2>步骤</h2>
            <button className="btn btn-ghost btn-sm" type="button" onClick={addStep}>
              添加
            </button>
          </div>
          <div className="steps-list">
            {spec.steps.map((step, index) => (
              <div
                key={step.id}
                className={`step-item${step.id === selectedStepId ? ' active' : ''}`}
                onClick={() => {
                  setSelectedStepId(step.id)
                  setTab('request')
                }}
              >
                <div className="step-connector" />
                <span className="step-index">{String(index + 1).padStart(2, '0')}</span>
                <div className="step-body">
                  <div className="row">
                    {step.kind === 'http' ? (
                      <MethodBadge method={step.request.method} />
                    ) : (
                      <span className="chip muted">轮询</span>
                    )}
                  </div>
                  <span className="step-path" title={step.kind === 'http' ? stepUrlText(step.request.url) : step.sourceStepId}>
                    {step.kind === 'http' ? stepUrlText(step.request.url) : `→ ${step.sourceStepId}`}
                  </span>
                  <span className="step-sub">
                    {step.kind === 'http'
                      ? `${Object.keys(step.extract).length} 项抽取`
                      : `${step.intervalMs} ms / ${step.timeoutMs} ms`}
                  </span>
                </div>
              </div>
            ))}
          </div>
          <div className="panel-body-tight row" style={{ borderTop: '1px solid var(--line)' }}>
            <button
              className="btn btn-sm"
              type="button"
              disabled={!methodEditable || !/^(GET|HEAD)$/.test(selectedStep?.kind === 'http' ? selectedStep.request.method : '')}
              onClick={addPoll}
              title="在当前 GET/HEAD 步骤后插入轮询"
            >
              加轮询
            </button>
            <button className="btn btn-sm btn-icon" type="button" onClick={() => moveStep(-1)} title="上移">
              ↑
            </button>
            <button className="btn btn-sm btn-icon" type="button" onClick={() => moveStep(1)} title="下移">
              ↓
            </button>
            <button className="btn btn-ghost btn-sm" type="button" onClick={deleteStep}>
              删除
            </button>
          </div>
        </aside>

        <div className="editor-main">
          <div className="tabs">
            <button className={`tab${tab === 'request' ? ' active' : ''}`} type="button" onClick={() => setTab('request')}>
              请求
            </button>
            <button className={`tab${tab === 'inputs' ? ' active' : ''}`} type="button" onClick={() => setTab('inputs')}>
              参数
            </button>
            <button className={`tab${tab === 'output' ? ' active' : ''}`} type="button" onClick={() => setTab('output')}>
              输出
            </button>
            <button className={`tab${tab === 'test' ? ' active' : ''}`} type="button" onClick={() => setTab('test')}>
              测试
            </button>
          </div>

          {tab === 'request' ? (
            selectedStep === null ? (
              <div className="panel">
                <div className="empty">选择左侧的一个步骤开始编辑。</div>
              </div>
            ) : selectedStep.kind === 'http' ? (
              <RequestEditor
                toolId={detail.tool.id}
                spec={spec}
                step={selectedStep as MutableHttpStep}
                onEdit={editSpec}
                onRequestParam={openParamDialog}
                onRequestEnv={openEnvDialog}
                envVarNames={detail.envVarNames}
                sourceExchange={sourceExchange}
                sourceLoading={sourceLoading}
              />
            ) : (
              <PollEditor step={selectedStep} spec={spec} onEdit={editSpec} />
            )
          ) : null}

          {tab === 'inputs' ? (
            <div className="stack">
              {suggestions.length === 0 ? null : (
                <div className="panel">
                  <div className="panel-head">
                    <div>
                      <h2>来自录制的绑定建议</h2>
                      <div className="small muted" style={{ marginTop: 3 }}>
                        这些值在后一个请求里重复出现，可能是上一步的输出。
                      </div>
                    </div>
                  </div>
                  <div className="panel-body">
                    {suggestions.map((suggestion, index) => (
                      <div className="suggest" key={`${suggestion.stepId}-${index}`}>
                        <div>
                          <div>
                            <span className="mono">{suggestion.stepId}</span>
                            {suggestion.target === 'url' ? ' 的 URL 中' : ' 的 body 中'}{' '}
                            <span className="mono">{suggestion.value}</span> 来自{' '}
                            <span className="mono">{suggestion.sourceStepId}</span> 的{' '}
                            <span className="mono">{suggestion.sourceJsonPath}</span>
                          </div>
                          <div className="small muted">
                            应用后会新增输出 {suggestion.extractName}，并把该值替换成引用。
                          </div>
                        </div>
                        <button className="btn btn-sm" type="button" onClick={() => applyBindingSuggestion(suggestion)}>
                          应用
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <InputsEditor spec={cloneSpec(spec)} onEdit={editSpec} />
            </div>
          ) : null}

          {tab === 'output' ? <OutputEditor spec={cloneSpec(spec)} onEdit={editSpec} /> : null}
          {tab === 'test' ? <TestPanel toolId={detail.tool.id} spec={cloneSpec(spec)} /> : null}
        </div>
      </div>

      {curlOpen && curlCommand !== null ? (
        <Modal
          title="复制 Curl"
          maxWidth={760}
          onClose={closeCurl}
          footer={
            <>
              <button className="btn" type="button" onClick={closeCurl}>
                关闭
              </button>
              <button
                className="btn btn-primary"
                type="button"
                onClick={() => void copyCurl(curlCommand)}
              >
                复制命令
              </button>
            </>
          }
        >
          <Field
            label="API Key"
            hint="留空时命令使用占位 <API_KEY>。粘贴的真实 Key 只保存在当前页面内存，不会上传或持久化。"
          >
            <input
              className="input input-mono"
              type="password"
              autoComplete="off"
              value={curlApiKey}
              placeholder="<API_KEY>（可粘贴真实 Key）"
              onChange={(event) => setCurlApiKey(event.target.value)}
              autoFocus
            />
          </Field>
          <Field
            label="Curl 命令"
            hint={`调用正式 API，使用当前发布版本 v${detail.currentVersion?.version ?? '?'} 的 inputSchema；草稿修改需发布后才会反映。`}
          >
            <textarea
              className="textarea input-mono"
              style={{ minHeight: 180 }}
              rows={9}
              readOnly
              value={curlCommand}
            />
          </Field>
          <Notice kind="info">
            命令会以 <span className="mono">application/json</span> 提交示例请求体，所有输入字段均已包含。
          </Notice>
        </Modal>
      ) : null}

      {versionsOpen ? (
        <Modal title="版本历史" onClose={() => setVersionsOpen(false)}>
          {versions === null ? (
            <div className="small muted">加载中…</div>
          ) : versions.length === 0 ? (
            <div className="small muted">还没有发布过版本。</div>
          ) : (
            <div className="kv-list">
              {versions.map((version) => (
                <div className="kv-row" key={version.id}>
                  <span className="mono">v{version.version}</span>
                  <span className="small muted">
                    {new Date(version.createdAt).toLocaleString('zh-CN')}
                  </span>
                  <span>{version.current ? <span className="chip ok">当前</span> : null}</span>
                </div>
              ))}
            </div>
          )}
        </Modal>
      ) : null}

      {dialog === null ? null : (
        <Modal
          title={dialog.kind === 'param' ? '新建输入参数' : '绑定环境变量'}
          onClose={() => setDialog(null)}
          footer={
            <>
              <button className="btn" type="button" onClick={() => setDialog(null)}>
                取消
              </button>
              <button className="btn btn-primary" type="button" onClick={confirmDialog}>
                确定
              </button>
            </>
          }
        >
          {dialog.kind === 'param' ? (
            <>
              <Field label="参数名" hint="会出现在 MCP 工具的参数表里。">
                <input
                  className="input input-mono"
                  value={paramName}
                  onChange={(event) => setParamName(event.target.value)}
                  autoFocus
                />
              </Field>
              <Field label="描述">
                <input
                  className="input"
                  value={paramDescription}
                  onChange={(event) => setParamDescription(event.target.value)}
                  placeholder={`参数 ${paramName}`}
                />
              </Field>
              <Notice kind="info">
                值会变成 <span className="mono">{inputTemplate(paramName || 'name')}</span>。
              </Notice>
            </>
          ) : (
            <>
              <Field label="环境变量">
                <select
                  className="select input-mono"
                  value={envName}
                  onChange={(event) => setEnvName(event.target.value)}
                >
                  {detail.envVarNames.map((variable) => (
                    <option key={variable} value={variable}>
                      {variable}
                    </option>
                  ))}
                </select>
              </Field>
              {detail.envVarNames.length === 0 ? (
                <Notice kind="warn">
                  这个环境还没有变量。先到{' '}
                  <Link to={`/environments/${detail.environment.id}`}>环境页</Link> 添加。
                </Notice>
              ) : null}
              <Field label="前缀" hint="例如 Authorization 头通常需要 Bearer 前缀。">
                <input
                  className="input input-mono"
                  value={envPrefix}
                  onChange={(event) => setEnvPrefix(event.target.value)}
                />
              </Field>
              <Notice kind="info">
                将写入 <span className="mono">{`${envPrefix}{{ env.${envName || 'NAME'} }}`}</span>
              </Notice>
            </>
          )}
        </Modal>
      )}
    </div>
  )
}

function PollEditor(props: {
  step: MutablePollStep
  spec: ToolSpec
  onEdit: (mutate: (draft: MutableSpec) => void) => void
}): React.JSX.Element {
  const { step, spec, onEdit } = props
  const candidates = spec.steps.filter(
    (item): item is MutableHttpStep =>
      item.kind === 'http' && /^(GET|HEAD)$/.test(item.request.method.toUpperCase()),
  )
  const editPoll = (mutate: (target: MutablePollStep) => void): void => {
    onEdit((draft) => {
      const target = draft.steps.find((item) => item.id === step.id)
      if (target !== undefined && target.kind === 'poll') mutate(target)
    })
  }

  return (
    <div className="panel">
      <div className="panel-head">
        <h2>轮询步骤</h2>
        <span className="small muted">重复执行上一个状态请求，直到条件满足</span>
      </div>
      <div className="panel-body stack">
        <div className="form-row">
          <label className="field">
            <span className="field-label">轮询的步骤</span>
            <select
              className="select"
              value={step.sourceStepId}
              onChange={(event) =>
                editPoll((target) => {
                  target.sourceStepId = event.target.value
                })
              }
            >
              {candidates.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.id} · {candidate.request.method} {stepUrlText(candidate.request.url)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">间隔（ms）</span>
            <input
              className="input"
              type="number"
              min={100}
              value={step.intervalMs}
              onChange={(event) =>
                editPoll((target) => {
                  target.intervalMs = Number(event.target.value)
                })
              }
            />
          </label>
          <label className="field">
            <span className="field-label">超时（ms）</span>
            <input
              className="input"
              type="number"
              min={1000}
              value={step.timeoutMs}
              onChange={(event) =>
                editPoll((target) => {
                  target.timeoutMs = Number(event.target.value)
                })
              }
            />
          </label>
        </div>
        <div className="form-row">
          <label className="field">
            <span className="field-label">完成条件 JSONPath</span>
            <input
              className="input input-mono"
              value={step.until.path}
              onChange={(event) =>
                editPoll((target) => {
                  target.until.path = event.target.value
                })
              }
            />
          </label>
          <label className="field">
            <span className="field-label">等于</span>
            <input
              className="input input-mono"
              value={equalsText(step.until.equals)}
              onChange={(event) =>
                editPoll((target) => {
                  target.until.equals = parseEqualsText(event.target.value)
                })
              }
            />
          </label>
        </div>
        <Notice kind="info">
          轮询步骤会复用 {step.sourceStepId} 的请求和鉴权头，不会重复执行带副作用的请求。
        </Notice>
      </div>
    </div>
  )
}
