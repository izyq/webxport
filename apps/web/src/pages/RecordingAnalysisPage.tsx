import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import type { JsonValue } from '@webxport/core/browser'
import { apiRequest, messageOf, shortPath } from '../api'
import { isValidToolSegment } from '../api-segment'
import { ExchangeSelectionActions } from '../components/ExchangeSelectionActions'
import {
  BackLink,
  EmptyState,
  MethodBadge,
  Modal,
  Notice,
  PageHeader,
  Spinner,
} from '../components/ui'
import type {
  AiSettings,
  AnalysisQuestion,
  AnalysisSession,
  ExchangeSummary,
  Recording,
} from '../types'
import { stepUrlText } from './tool-editor/helpers'

const MAX_ANALYSIS_REQUESTS = 200

function initialAnswers(
  questions: readonly AnalysisQuestion[],
  stored: Record<string, JsonValue>,
): Record<string, JsonValue> {
  const answers: Record<string, JsonValue> = { ...stored }
  for (const question of questions) {
    if (answers[question.id] !== undefined) continue
    if (question.kind === 'multi_select') answers[question.id] = [...(question.default ?? [])]
    else if (question.kind === 'single_select') answers[question.id] = question.default ?? ''
    else if (question.kind === 'text') answers[question.id] = question.default ?? ''
    else answers[question.id] = question.default ?? false
  }
  return answers
}

function QuestionCard(props: {
  question: AnalysisQuestion
  value: JsonValue | undefined
  onChange: (value: JsonValue) => void
}): React.JSX.Element {
  const { question, value } = props
  const allSelected = question.kind === 'multi_select' &&
    Array.isArray(value) && question.options.every((option) => value.includes(option.id))
  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h2>{question.title}</h2>
          {question.description === undefined ? null : (
            <div className="small muted" style={{ marginTop: 3 }}>
              {question.description}
            </div>
          )}
        </div>
        <div className="row">
          <span className="chip muted">
            {question.kind === 'multi_select'
              ? '多选'
              : question.kind === 'single_select'
                ? '单选'
                : question.kind === 'confirm'
                  ? '确认'
                  : '补充'}
          </span>
          {question.kind === 'multi_select' && question.options.length > 0 ? (
            <button
              className="btn btn-sm"
              type="button"
              onClick={() => props.onChange(allSelected ? [] : question.options.map((option) => option.id))}
            >
              {allSelected ? '取消全选' : '全选'}
            </button>
          ) : null}
        </div>
      </div>
      <div className="panel-body">
        {question.kind === 'multi_select' ? (
          <div className="stack-sm">
            {question.options.map((option) => {
              const selected = Array.isArray(value) ? value.includes(option.id) : false
              return (
                <label className="check" key={option.id}>
                  <input
                    type="checkbox"
                    checked={selected}
                    onChange={() => {
                      const current = Array.isArray(value)
                        ? value.filter((item): item is string => typeof item === 'string')
                        : []
                      props.onChange(
                        selected
                          ? current.filter((item) => item !== option.id)
                          : [...current, option.id],
                      )
                    }}
                  />
                  <span>
                    <span className="mono">{option.label}</span>
                    {option.detail === undefined ? null : (
                      <span className="small muted" style={{ display: 'block' }}>
                        {option.detail}
                      </span>
                    )}
                  </span>
                </label>
              )
            })}
          </div>
        ) : question.kind === 'single_select' ? (
          <div className="stack-sm">
            {question.options.map((option) => (
              <label className="check" key={option.id}>
                <input
                  type="radio"
                  name={question.id}
                  checked={value === option.id}
                  onChange={() => props.onChange(option.id)}
                />
                <span>
                  <span className="mono">{option.label}</span>
                  {option.detail === undefined ? null : (
                    <span className="small muted" style={{ display: 'block' }}>
                      {option.detail}
                    </span>
                  )}
                </span>
              </label>
            ))}
          </div>
        ) : question.kind === 'text' ? (
          <input
            className="input"
            value={typeof value === 'string' ? value : ''}
            placeholder={question.placeholder ?? ''}
            onChange={(event) => props.onChange(event.target.value)}
          />
        ) : (
          <label className="check">
            <input
              type="checkbox"
              checked={value === true}
              onChange={(event) => props.onChange(event.target.checked)}
            />
            <span>确认</span>
          </label>
        )}
      </div>
    </div>
  )
}

export function RecordingAnalysisPage(): React.JSX.Element {
  const params = useParams<{ id: string }>()
  const id = params.id ?? ''
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const presetParam = searchParams.get('exchanges') ?? ''
  const [recording, setRecording] = useState<Recording | null>(null)
  const [exchanges, setExchanges] = useState<ExchangeSummary[] | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const selectionInitialized = useRef(false)
  const [settings, setSettings] = useState<AiSettings | null>(null)
  const [session, setSession] = useState<AnalysisSession | null | undefined>(undefined)
  const [answers, setAnswers] = useState<Record<string, JsonValue>>({})
  const [toolSegment, setToolSegment] = useState('')
  const toolSegmentTouched = useRef(false)
  const [starting, setStarting] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [applying, setApplying] = useState(false)
  const [confirmPublish, setConfirmPublish] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const applySession = (next: AnalysisSession): void => {
    setSession(next)
    setAnswers(initialAnswers(next.questions, next.answers))
    if (!toolSegmentTouched.current) setToolSegment(next.api.toolSegment)
  }

  const toggle = (exchangeId: string): void => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(exchangeId)) next.delete(exchangeId)
      else next.add(exchangeId)
      return next
    })
  }

  useEffect(() => {
    selectionInitialized.current = false
    const load = async (): Promise<void> => {
      try {
        const [recordingResponse, exchangeResponse, sessionResponse, settingsResponse] =
          await Promise.all([
            apiRequest<{ recording: Recording }>(`/api/recordings/${id}`, 'GET', undefined),
            apiRequest<{ exchanges: ExchangeSummary[] }>(
              `/api/recordings/${id}/exchanges`,
              'GET',
              undefined,
            ),
            apiRequest<{ session: AnalysisSession | null }>(
              `/api/recordings/${id}/analysis`,
              'GET',
              undefined,
            ),
            apiRequest<{ settings: AiSettings }>('/api/settings/ai', 'GET', undefined),
          ])
        setRecording(recordingResponse.recording)
        setExchanges(exchangeResponse.exchanges)
        setSettings(settingsResponse.settings)
        setSession(sessionResponse.session)
        if (sessionResponse.session !== null) {
          setAnswers(initialAnswers(sessionResponse.session.questions, sessionResponse.session.answers))
          setToolSegment(sessionResponse.session.api.toolSegment)
        }
        if (!selectionInitialized.current) {
          selectionInitialized.current = true
          const preset = presetParam
            .split(',')
            .map((item) => item.trim())
            .filter((item) => item !== '')
          const presetSet = new Set(preset)
          const initial =
            preset.length > 0
              ? exchangeResponse.exchanges.filter((item) => presetSet.has(item.id))
              : exchangeResponse.exchanges.filter(
                  (item) => item.type === 'XHR' || item.type === 'Fetch',
                )
          setSelected(new Set(initial.map((item) => item.id)))
        }
      } catch (loadError) {
        setError(messageOf(loadError))
      }
    }
    void load()
  }, [id, presetParam])

  const startAnalysis = async (): Promise<void> => {
    const exchangeIds =
      exchanges === null
        ? []
        : exchanges
            .filter((exchange) => selected.has(exchange.id))
            .map((exchange) => exchange.id)
    if (exchangeIds.length === 0) {
      setError('至少选择一个请求再开始分析')
      return
    }
    if (exchangeIds.length > MAX_ANALYSIS_REQUESTS) {
      setError(`单次最多分析 ${MAX_ANALYSIS_REQUESTS} 个请求，请减少勾选项。`)
      return
    }
    setStarting(true)
    setError(null)
    setNotice(null)
    toolSegmentTouched.current = false
    try {
      const response = await apiRequest<{ session: AnalysisSession }>(
        `/api/recordings/${id}/analyze`,
        'POST',
        { exchangeIds },
      )
      applySession(response.session)
      if (response.session.status === 'failed') {
        setError(response.session.error ?? 'AI 分析失败')
      }
    } catch (startError) {
      setError(messageOf(startError))
    } finally {
      setStarting(false)
    }
  }

  const submitAnswers = async (): Promise<void> => {
    if (session === null || session === undefined) return
    setSubmitting(true)
    setError(null)
    setNotice(null)
    try {
      const response = await apiRequest<{ session: AnalysisSession }>(
        `/api/analysis/${session.id}/answers`,
        'POST',
        { answers },
      )
      applySession(response.session)
      setNotice('已根据卡片选择生成草稿，下面可以检查或发布。')
    } catch (submitError) {
      setError(messageOf(submitError))
    } finally {
      setSubmitting(false)
    }
  }

  const apply = async (publish: boolean): Promise<void> => {
    if (session === null || session === undefined) return
    if (!isValidToolSegment(toolSegment)) {
      setError('工具段只能包含英文字母、数字、下划线（_）、连字符（-）和点号（.），且必须以字母或数字开头')
      return
    }
    setApplying(true)
    setError(null)
    setNotice(null)
    try {
      const response = await apiRequest<{
        toolId: string
        slug: string
        apiPath: string
        published: boolean
      }>(`/api/analysis/${session.id}/apply`, 'POST', { publish, toolSegment })
      setConfirmPublish(false)
      navigate(`/tools/${response.toolId}`)
    } catch (applyError) {
      setError(messageOf(applyError))
      setConfirmPublish(false)
    } finally {
      setApplying(false)
    }
  }

  if (recording === null || session === undefined) {
    return (
      <div className="page">
        <BackLink to="/recordings">录制</BackLink>
        {error === null ? <Spinner /> : <Notice kind="error">{error}</Notice>}
      </div>
    )
  }

  const configured =
    settings !== null &&
    settings.baseUrl.trim() !== '' &&
    settings.model.trim() !== '' &&
    (settings.provider === 'local' || settings.hasKey)
  const plan = session?.plan ?? null
  const spec = session?.spec ?? null
  const showSelection = session === null || session.status === 'failed'
  const exceedsAnalysisLimit = selected.size > MAX_ANALYSIS_REQUESTS
  const canAnalyze = !starting && selected.size > 0 && !exceedsAnalysisLimit

  return (
    <div className="page">
      <BackLink to={`/recordings/${recording.id}`}>录制</BackLink>
      <PageHeader
        title={`${recording.name} · AI 分析`}
        subtitle="AI 读取录制摘要，生成工具草稿；不确定的参数、环境和输出通过卡片确认。"
        actions={
          <>
            <Link className="btn" to="/settings/ai">
              AI 设置
            </Link>
            {session === null || session === undefined ? null : (
              <button
                className="btn"
                type="button"
                disabled={showSelection ? !canAnalyze : starting || selected.size === 0}
                onClick={() => {
                  if (!window.confirm('重新分析会生成一个新的分析会话，继续？')) return
                  void startAnalysis()
                }}
              >
                重新分析
              </button>
            )}
          </>
        }
      />
      {notice === null ? null : <Notice kind="ok">{notice}</Notice>}
      {error === null ? null : <Notice kind="error">{error}</Notice>}

      {showSelection ? (
        <section className="panel" style={{ marginTop: 14 }}>
          <div className="panel-head">
            <div>
              <h2>选择要分析的请求</h2>
              <div className="small muted" style={{ marginTop: 3 }}>
                只有勾选的请求会进入 AI 摘要和工具步骤；默认选中 XHR / Fetch。
              </div>
            </div>
            <ExchangeSelectionActions
              exchanges={exchanges ?? []}
              selectedCount={selected.size}
              onChange={setSelected}
            />
          </div>
          <div className="panel-body stack">
            {exceedsAnalysisLimit ? (
              <Notice kind="warn">单次最多分析 {MAX_ANALYSIS_REQUESTS} 个请求，请减少勾选项。</Notice>
            ) : null}
            {exchanges === null ? (
              <Spinner />
            ) : exchanges.length === 0 ? (
              <div className="small muted">这次录制没有捕获到请求。</div>
            ) : (
              <div className="table-wrap" style={{ maxHeight: 360, overflowY: 'auto' }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th style={{ width: 36 }} />
                      <th style={{ width: 48 }}>#</th>
                      <th>请求</th>
                      <th>类型</th>
                      <th>状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {exchanges.map((exchange) => (
                      <tr
                        key={exchange.id}
                        className="clickable"
                        onClick={() => toggle(exchange.id)}
                      >
                        <td onClick={(event) => event.stopPropagation()}>
                          <input
                            type="checkbox"
                            checked={selected.has(exchange.id)}
                            onChange={() => toggle(exchange.id)}
                          />
                        </td>
                        <td className="mono muted">{exchange.seq}</td>
                        <td>
                          <div className="row">
                            <MethodBadge method={exchange.method} />
                            <span className="mono" title={exchange.url}>
                              {shortPath(exchange.url)}
                            </span>
                          </div>
                        </td>
                        <td className="small muted">{exchange.type}</td>
                        <td className="mono">{exchange.status ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      ) : null}

      {session === null ? (
        <div className="panel" style={{ marginTop: 14 }}>
          <div className="panel-body stack">
            {configured ? (
              <Notice kind="info">
                当前模型：{settings?.provider} · {settings?.model}
                {settings?.provider === 'local' ? '（本地）' : ''}
              </Notice>
            ) : (
              <Notice kind="warn">
                还没有配置可用的 AI 模型。先到 <Link to="/settings/ai">AI 设置</Link>{' '}
                填写服务地址、模型和（非本地模型的）API Key。
              </Notice>
            )}
            <EmptyState title="这次录制还没有 AI 分析">
              分析会识别请求里的候选参数、跨步骤的动态值、凭证头绑定和输出方式，然后生成一张张确认卡片。
            </EmptyState>
            <div className="row">
              <button
                className="btn btn-primary"
                type="button"
                disabled={!configured || !canAnalyze}
                onClick={() => void startAnalysis()}
              >
                {starting ? '分析中…' : '开始 AI 解析'}
              </button>
              {starting ? <span className="small muted">模型调用可能需要几十秒</span> : null}
            </div>
          </div>
        </div>
      ) : session.status === 'analyzing' || starting ? (
        <div className="panel" style={{ marginTop: 14 }}>
          <div className="panel-body">
            <div className="row">
              <span className="dot live" />
              <span>正在读取录制并调用模型，请稍候…</span>
            </div>
          </div>
        </div>
      ) : session.status === 'failed' ? (
        <div className="panel" style={{ marginTop: 14 }}>
          <div className="panel-body stack">
            <Notice kind="error">分析失败：{session.error ?? '未知错误'}</Notice>
            <div className="row">
              <button
                className="btn btn-primary"
                type="button"
                disabled={!canAnalyze}
                onClick={() => void startAnalysis()}
              >
                重试
              </button>
              <Link className="btn" to="/settings/ai">
                检查 AI 设置
              </Link>
            </div>
          </div>
        </div>
      ) : (
        <div className="stack" style={{ marginTop: 14 }}>
          {plan === null ? null : (
            <section className="panel">
              <div className="panel-head">
                <div>
                  <h2>{plan.tool.name}</h2>
                  <div className="small muted" style={{ marginTop: 3 }}>
                    {plan.tool.description}
                  </div>
                </div>
                <span className="chip muted">
                  {session.provider} · {session.model}
                </span>
              </div>
              <div className="panel-body">
                <div className="trace">
                  {plan.steps.map((step) => (
                    <div className="trace-row" key={step.index}>
                      <span className="mono muted">
                        {String(step.index + 1).padStart(2, '0')}
                      </span>
                      <div style={{ minWidth: 0 }}>
                        <div>{step.purpose || '步骤'}</div>
                        {step.candidateParams.length === 0 ? null : (
                          <div className="small muted" style={{ marginTop: 3 }}>
                            候选参数：
                            {step.candidateParams
                              .map((candidate) => `${candidate.name}（${candidate.location}:${candidate.path}）`)
                              .join('、')}
                          </div>
                        )}
                        {step.extracts.length === 0 ? null : (
                          <div className="small muted" style={{ marginTop: 3 }}>
                            抽取：
                            {step.extracts.map((item) => `${item.name} = ${item.jsonPath}`).join('、')}
                          </div>
                        )}
                      </div>
                      <span className="small muted" />
                      <span className="small muted" />
                    </div>
                  ))}
                </div>
                {plan.envBindings.length === 0 ? null : (
                  <div className="small muted" style={{ marginTop: 8 }}>
                    凭证头建议：{plan.envBindings.map((item) => item.header).join('、')}
                  </div>
                )}
              </div>
            </section>
          )}

          {session.warnings.length === 0 ? null : (
            <Notice kind="warn">
              {session.warnings.map((warning) => (
                <div key={warning}>{warning}</div>
              ))}
            </Notice>
          )}

          {session.questions.map((question) => (
            <QuestionCard
              key={question.id}
              question={question}
              value={answers[question.id]}
              onChange={(value) =>
                setAnswers((current) => ({ ...current, [question.id]: value }))
              }
            />
          ))}

          <div className="row">
            <button
              className="btn btn-primary"
              type="button"
              disabled={submitting}
              onClick={() => void submitAnswers()}
            >
              {submitting ? '生成中…' : '应用选择，生成草稿'}
            </button>
            {session.status === 'applied' && session.toolId !== null ? (
              <Link className="btn" to={`/tools/${session.toolId}`}>
                打开已生成的工具
              </Link>
            ) : null}
          </div>

          {spec === null ? null : (
            <section className="panel">
              <div className="panel-head">
                <h2>生成的工具草稿</h2>
                <span className="small muted">
                  {Object.keys(spec.inputSchema.properties).length} 个参数 · {spec.steps.length} 步 ·{' '}
                  {spec.output.kind === 'artifact' ? '文件输出' : 'JSON 输出'}
                </span>
              </div>
              <div className="panel-body stack">
                <div className="row" style={{ flexWrap: 'wrap' }}>
                  <span className="field-label nowrap">正式 API</span>
                  <span className="mono small muted">
                    POST /api/{session.api.environmentSegment}/
                  </span>
                  <input
                    className="input input-mono"
                    style={{ width: 200, height: 28 }}
                    value={toolSegment}
                    disabled={session.api.locked}
                    onChange={(event) => {
                      toolSegmentTouched.current = true
                      setToolSegment(event.target.value)
                    }}
                    aria-label="正式 API 工具段"
                  />
                  {session.api.locked ? (
                    <span className="chip muted">端点已固定</span>
                  ) : (
                    <span className="small muted">首次发布前可修改工具段</span>
                  )}
                </div>
                <div className="two-col">
                  <div>
                    <div className="subhead">
                      <h3>输入参数</h3>
                    </div>
                    {Object.keys(spec.inputSchema.properties).length === 0 ? (
                      <div className="small muted">没有参数</div>
                    ) : (
                      <div className="stack-sm">
                        {Object.entries(spec.inputSchema.properties).map(([name, property]) => (
                          <div key={name}>
                            <span className="mono">{name}</span>
                            <span className="small muted">
                              {' '}
                              · {property.type} · {property.description}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  <div>
                    <div className="subhead">
                      <h3>步骤</h3>
                    </div>
                    <div className="stack-sm">
                      {spec.steps.map((step, index) =>
                        step.kind === 'http' ? (
                          <div key={step.id} className="small">
                            <span className="mono muted">
                              {String(index + 1).padStart(2, '0')}
                            </span>{' '}
                            <span className="mono">{step.request.method}</span>{' '}
                            <span className="mono">{stepUrlText(step.request.url)}</span>
                            {Object.keys(step.extract).length === 0 ? null : (
                              <span className="small muted">
                                {' '}
                                · 抽取 {Object.keys(step.extract).join(', ')}
                              </span>
                            )}
                          </div>
                        ) : (
                          <div key={step.id} className="small">
                            轮询 {step.sourceStepId}
                          </div>
                        ),
                      )}
                    </div>
                  </div>
                </div>
                <div className="row">
                  <button
                    className="btn"
                    type="button"
                    disabled={applying}
                    onClick={() => void apply(false)}
                  >
                    在编辑器中打开
                  </button>
                  <button
                    className="btn btn-primary"
                    type="button"
                    disabled={applying}
                    onClick={() => setConfirmPublish(true)}
                  >
                    创建并发布
                  </button>
                  {session.toolId === null ? null : (
                    <Link className="btn" to={`/tools/${session.toolId}`}>
                      打开工具
                    </Link>
                  )}
                </div>
              </div>
            </section>
          )}
        </div>
      )}

      {confirmPublish ? (
        <Modal
          title="确认发布"
          onClose={() => setConfirmPublish(false)}
          footer={
            <>
              <button className="btn" type="button" onClick={() => setConfirmPublish(false)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                type="button"
                disabled={applying}
                onClick={() => void apply(true)}
              >
                {applying ? '发布中…' : '确认发布'}
              </button>
            </>
          }
        >
          <Notice kind="info">
            发布后，MCP 客户端会立即看到工具「{plan?.tool.name ?? 'AI 工具'}」，正式 API 端点{' '}
            <span className="mono">
              POST /api/{session?.api.environmentSegment ?? ''}/{toolSegment}
            </span>{' '}
            同时固定。
          </Notice>
          <div className="small muted">
            如果引用的环境变量还没创建，发布会被拒绝；可以先去环境页添加。
          </div>
        </Modal>
      ) : null}
    </div>
  )
}
