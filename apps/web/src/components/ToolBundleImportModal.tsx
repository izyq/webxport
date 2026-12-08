import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { ApiError, apiRequest, messageOf } from '../api'
import { Field, Modal, Notice, StatusChip } from '../components/ui'
import type {
  ApiKeySummary,
  BundleToolAction,
  BundleVariableAction,
  Environment,
  ToolBundleChoices,
  ToolBundleConfirmResponse,
  ToolBundlePreview,
  ToolBundleResult,
  ToolBundleResultTool,
  ToolBundleTarget,
  ToolBundleToolPreview,
  ToolBundleVariablePreview,
} from '../types'

const MAX_BUNDLE_BYTES = 10 * 1024 * 1024

interface ToolBundleImportModalProps {
  environments: Environment[]
  initialEnvironmentId: string
  onClose: () => void
  onImported: () => void
}

interface LoadedBundle {
  readonly fileName: string
  readonly value: unknown
  readonly sourceName: string
  readonly suggestedName: string
}

function isBundleEnvelope(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const environment = record.environment
  return (
    record.format === 'webxport-capability-bundle' &&
    record.formatVersion === 1 &&
    environment !== null &&
    typeof environment === 'object' &&
    Array.isArray(record.variables) &&
    Array.isArray(record.tools)
  )
}

function sourceNameOf(value: unknown): string {
  if (value === null || typeof value !== 'object') return ''
  const environment = (value as Record<string, unknown>).environment
  if (environment === null || typeof environment !== 'object') return ''
  const name = (environment as Record<string, unknown>).name
  return typeof name === 'string' ? name.trim() : ''
}

/** 新环境默认使用来源名称；重名时追加可读后缀，避免用户误以为会合并。 */
function suggestedNewName(sourceName: string, environments: readonly Environment[]): string {
  if (sourceName === '') return ''
  const names = new Set(environments.map((environment) => environment.name))
  if (!names.has(sourceName)) return sourceName
  for (let index = 1; ; index += 1) {
    const suffix = index === 1 ? '（导入）' : `（导入 ${index}）`
    const candidate = `${sourceName.slice(0, 100 - suffix.length)}${suffix}`
    if (!names.has(candidate)) return candidate
  }
}

function countToolActions(
  tools: readonly ToolBundleToolPreview[],
  actions: Readonly<Record<string, BundleToolAction>>,
): Record<BundleToolAction, number> {
  return tools.reduce<Record<BundleToolAction, number>>(
    (counts, tool) => {
      const action = actions[tool.sourceSlug] ?? tool.action
      return { ...counts, [action]: counts[action] + 1 }
    },
    { create: 0, copy: 0, skip: 0 },
  )
}

function countVariableActions(
  variables: readonly ToolBundleVariablePreview[],
  actions: Readonly<Record<string, BundleVariableAction>>,
): Record<BundleVariableAction, number> {
  return variables.reduce<Record<BundleVariableAction, number>>(
    (counts, variable) => {
      const action = actions[variable.name] ?? variable.action
      return { ...counts, [action]: counts[action] + 1 }
    },
    { create: 0, keep: 0, override: 0, skip: 0 },
  )
}

function variableActionsOf(
  variables: readonly ToolBundleVariablePreview[],
): Record<string, BundleVariableAction> {
  return Object.fromEntries(variables.map((variable) => [variable.name, variable.action]))
}

function toolActionsOf(
  tools: readonly ToolBundleToolPreview[],
): Record<string, BundleToolAction> {
  return Object.fromEntries(tools.map((tool) => [tool.sourceSlug, tool.action]))
}

function choicesFrom(
  preview: ToolBundlePreview,
  variableActions: Readonly<Record<string, BundleVariableAction>>,
  toolActions: Readonly<Record<string, BundleToolAction>>,
): ToolBundleChoices {
  return {
    variables: preview.variables.map((variable) => ({
      name: variable.name,
      action: variableActions[variable.name] ?? variable.action,
    })),
    tools: preview.tools.map((tool) => ({
      slug: tool.sourceSlug,
      action: toolActions[tool.sourceSlug] ?? tool.action,
    })),
  }
}

/** 内网普通 HTTP 下没有 crypto.randomUUID，使用 getRandomValues 生成随机键。 */
function newIdempotencyKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  let suffix = ''
  for (const byte of bytes) suffix += byte.toString(16).padStart(2, '0')
  return `webxport-import-${suffix}`
}

function scriptVersionLabel(version: 'published' | 'draft'): string {
  return version === 'published' ? '发布版' : '草稿'
}

function scriptPhaseLabel(phase: 'pre' | 'post'): string {
  return phase === 'pre' ? '请求前' : '响应后'
}

function variableActionAllowed(
  variable: ToolBundleVariablePreview,
  mode: 'existing' | 'new',
  action: BundleVariableAction,
): boolean {
  if (mode === 'new') return action === 'create'
  return variable.existsInTarget
    ? action === 'keep' || action === 'override'
    : action === 'create' || action === 'skip'
}

function toolActionAllowed(tool: ToolBundleToolPreview, action: BundleToolAction): boolean {
  if (action === 'skip') return true
  const hasConflict = tool.conflicts.slug || tool.conflicts.apiSegment
  return hasConflict ? action === 'copy' : action === 'create'
}

/** 刷新预览时沿用仍然合法的旧选择，只对失真的项回退到新默认值。 */
function preservedActions(
  next: ToolBundlePreview,
  previousVariables: Readonly<Record<string, BundleVariableAction>>,
  previousTools: Readonly<Record<string, BundleToolAction>>,
): {
  variables: Record<string, BundleVariableAction>
  tools: Record<string, BundleToolAction>
  preserved: boolean
} {
  let preserved = false
  const variables: Record<string, BundleVariableAction> = {}
  for (const variable of next.variables) {
    const prior = previousVariables[variable.name]
    if (
      prior !== undefined &&
      variableActionAllowed(variable, next.target.mode, prior)
    ) {
      variables[variable.name] = prior
      preserved = true
    } else {
      variables[variable.name] = variable.action
    }
  }
  const tools: Record<string, BundleToolAction> = {}
  for (const tool of next.tools) {
    const prior = previousTools[tool.sourceSlug]
    if (prior !== undefined && toolActionAllowed(tool, prior)) {
      tools[tool.sourceSlug] = prior
      preserved = true
    } else {
      tools[tool.sourceSlug] = tool.action
    }
  }
  return { variables, tools, preserved }
}

function variableActionLabel(action: BundleVariableAction): string {
  if (action === 'create') return '新增'
  if (action === 'keep') return '沿用目标值'
  if (action === 'override') return '覆盖目标值'
  return '跳过'
}

function segmentSourceLabel(source: 'target' | 'bundle' | 'generated'): string {
  if (source === 'target') return '沿用目标环境路径段'
  if (source === 'bundle') return '沿用包内环境路径段'
  return '包内路径段不可用，已生成新段'
}

function conflictLabel(tool: ToolBundleToolPreview): string {
  if (tool.conflicts.slug && tool.conflicts.apiSegment) return 'MCP 标识与 API 路径均冲突'
  if (tool.conflicts.slug) return 'MCP 标识冲突'
  if (tool.conflicts.apiSegment) return 'API 路径冲突'
  return ''
}

function toolStateLabel(tool: ToolBundleToolPreview): string {
  const parts: string[] = []
  if (tool.status === 'enabled') parts.push('导入后启用')
  else if (tool.status === 'disabled') parts.push('导入后停用')
  else parts.push('导入后保持草稿')
  if (tool.hasPublishedSpec) parts.push('含发布版')
  if (tool.hasDraftSpec) parts.push('含草稿')
  return parts.join(' · ')
}

function resultToolState(tool: ToolBundleResultTool): string {
  if (tool.status === 'skipped') return '已跳过'
  if (tool.status === 'enabled') return '已启用'
  if (tool.status === 'disabled') return '已停用'
  return '草稿'
}

/** 导入流程：读取文件、选择目标、预览并调整选择、事务确认、展示结果。 */
export function ToolBundleImportModal(props: ToolBundleImportModalProps): React.JSX.Element {
  const navigate = useNavigate()
  const initialEnvironmentId = props.environments.some(
    (environment) => environment.id === props.initialEnvironmentId,
  )
    ? props.initialEnvironmentId
    : (props.environments[0]?.id ?? '')
  const [phase, setPhase] = useState<'file' | 'preview' | 'result'>('file')
  const [content, setContent] = useState<LoadedBundle | null>(null)
  const [targetMode, setTargetMode] = useState<'existing' | 'new'>(
    initialEnvironmentId === '' ? 'new' : 'existing',
  )
  const [targetEnvironmentId, setTargetEnvironmentId] = useState(initialEnvironmentId)
  const [newName, setNewName] = useState('')
  const [preview, setPreview] = useState<ToolBundlePreview | null>(null)
  const [variableActions, setVariableActions] = useState<Record<string, BundleVariableAction>>({})
  const [toolActions, setToolActions] = useState<Record<string, BundleToolAction>>({})
  const [idempotencyKey, setIdempotencyKey] = useState('')
  const [result, setResult] = useState<ToolBundleResult | null>(null)
  const [replayed, setReplayed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)
  const [keys, setKeys] = useState<ApiKeySummary[] | null>(null)
  const [keyError, setKeyError] = useState<string | null>(null)
  const [creatingKey, setCreatingKey] = useState(false)
  const [createdKeyToken, setCreatedKeyToken] = useState<string | null>(null)
  const previewSequence = useRef(0)

  const target: ToolBundleTarget =
    targetMode === 'existing'
      ? { mode: 'existing', environmentId: targetEnvironmentId }
      : { mode: 'new', name: newName.trim() }
  const targetValid =
    targetMode === 'existing' ? targetEnvironmentId !== '' : newName.trim() !== ''

  const loadKeys = async (): Promise<void> => {
    setKeys(null)
    setKeyError(null)
    try {
      const response = await apiRequest<{ keys: ApiKeySummary[] }>(
        '/api/keys',
        'GET',
        undefined,
      )
      setKeys(response.keys)
    } catch (loadError) {
      setKeyError(messageOf(loadError))
    }
  }

  useEffect(() => {
    if (phase !== 'result' || result === null) return
    if (!result.tools.some((tool) => tool.enabled)) return
    void loadKeys()
  }, [phase, result])

  const requestPreview = async (choices: ToolBundleChoices | null): Promise<ToolBundlePreview> => {
    if (content === null) throw new Error('尚未选择工具包文件')
    const body =
      choices === null
        ? { bundle: content.value, target }
        : { bundle: content.value, target, choices }
    const response = await apiRequest<{ preview: ToolBundlePreview }>(
      '/api/tool-bundles/import/preview',
      'POST',
      body,
    )
    return response.preview
  }

  const adoptPreview = (next: ToolBundlePreview): void => {
    setPreview(next)
    setVariableActions(variableActionsOf(next.variables))
    setToolActions(toolActionsOf(next.tools))
    setIdempotencyKey(newIdempotencyKey())
  }

  const loadFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    previewSequence.current += 1
    setError(null)
    setContent(null)
    setPreview(null)
    setResult(null)
    setIdempotencyKey('')
    setKeys(null)
    setKeyError(null)
    setCreatedKeyToken(null)
    if (file.size > MAX_BUNDLE_BYTES) {
      setError(
        `文件「${file.name}」为 ${(file.size / (1024 * 1024)).toFixed(1)} MiB，超过 10 MiB 上限，请选择更小的工具包。`,
      )
      return
    }
    let buffer: ArrayBuffer
    try {
      buffer = await file.arrayBuffer()
    } catch (readError) {
      setError(`无法读取文件「${file.name}」：${messageOf(readError)}`)
      return
    }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    } catch {
      setError(`无法解析「${file.name}」：文件包含非法 UTF-8 字节，请重新导出或选择正确的文件。`)
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      setError(`无法解析「${file.name}」：文件不是有效的 JSON，请重新导出或选择正确的文件。`)
      return
    }
    if (!isBundleEnvelope(parsed)) {
      setError('不支持的包格式：需要 webxport-capability-bundle 且 formatVersion 为 1。')
      return
    }
    const sourceName = sourceNameOf(parsed)
    const suggested = suggestedNewName(sourceName, props.environments)
    const previousSuggestion = content?.suggestedName ?? ''
    setContent({
      fileName: file.name,
      value: parsed,
      sourceName,
      suggestedName: suggested,
    })
    if (suggested !== '') {
      setNewName((current) =>
        current === '' || current === previousSuggestion ? suggested : current,
      )
    }
    if (props.environments.length === 0) setTargetMode('new')
  }

  const startPreview = async (): Promise<void> => {
    if (content === null || !targetValid) return
    setPreviewing(true)
    setError(null)
    try {
      const next = await requestPreview(null)
      adoptPreview(next)
      setPhase('preview')
    } catch (previewError) {
      setError(messageOf(previewError))
    } finally {
      setPreviewing(false)
    }
  }

  const refreshPreview = async (
    current: ToolBundlePreview,
    nextVariables: Record<string, BundleVariableAction>,
    nextTools: Record<string, BundleToolAction>,
  ): Promise<void> => {
    const sequence = previewSequence.current + 1
    previewSequence.current = sequence
    setSyncing(true)
    setError(null)
    try {
      const next = await requestPreview(choicesFrom(current, nextVariables, nextTools))
      if (sequence !== previewSequence.current) return
      setPreview(next)
      setVariableActions(variableActionsOf(next.variables))
      setToolActions(toolActionsOf(next.tools))
      setIdempotencyKey(newIdempotencyKey())
    } catch (refreshError) {
      if (sequence !== previewSequence.current) return
      setVariableActions(variableActionsOf(current.variables))
      setToolActions(toolActionsOf(current.tools))
      setError(messageOf(refreshError))
    } finally {
      if (sequence === previewSequence.current) setSyncing(false)
    }
  }

  /** 状态变化后重新预览，并尽量保留仍然合法的变量与工具选择。 */
  const requestPreservedPreview = async (
    currentVariables: Readonly<Record<string, BundleVariableAction>>,
    currentTools: Readonly<Record<string, BundleToolAction>>,
  ): Promise<ToolBundlePreview> => {
    const defaults = await requestPreview(null)
    const preserved = preservedActions(defaults, currentVariables, currentTools)
    if (!preserved.preserved) return defaults
    return requestPreview(choicesFrom(defaults, preserved.variables, preserved.tools))
  }

  const changeVariableAction = (name: string, action: BundleVariableAction): void => {
    if (preview === null) return
    const next = { ...variableActions, [name]: action }
    setVariableActions(next)
    void refreshPreview(preview, next, toolActions)
  }

  const changeToolAction = (slug: string, action: BundleToolAction): void => {
    if (preview === null) return
    const next = { ...toolActions, [slug]: action }
    setToolActions(next)
    void refreshPreview(preview, variableActions, next)
  }

  const confirmImport = async (): Promise<void> => {
    if (content === null || preview === null || idempotencyKey === '') return
    const choices = choicesFrom(preview, variableActions, toolActions)
    setConfirming(true)
    setError(null)
    try {
      const response = await apiRequest<ToolBundleConfirmResponse>(
        '/api/tool-bundles/import/confirm',
        'POST',
        {
          bundle: content.value,
          target,
          choices,
          previewToken: preview.previewToken,
          idempotencyKey,
        },
      )
      setResult(response.result)
      setReplayed(response.replayed)
      setPhase('result')
      props.onImported()
    } catch (confirmError) {
      if (confirmError instanceof ApiError && confirmError.code === 'PREVIEW_STALE') {
        setError('目标环境、变量或路径占用已变化，已重新生成预览，请确认后再次导入。')
        try {
          const next = await requestPreservedPreview(variableActions, toolActions)
          adoptPreview(next)
        } catch (refreshError) {
          setError(messageOf(refreshError))
        }
      } else if (confirmError instanceof ApiError && confirmError.status === 409) {
        setIdempotencyKey(newIdempotencyKey())
        setError(messageOf(confirmError))
      } else {
        // 同一次确认的失败重试沿用原幂等键，避免请求已落库但响应丢失时重复导入。
        setError(messageOf(confirmError))
      }
    } finally {
      setConfirming(false)
    }
  }

  const copyText = async (key: string, value: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(key)
      window.setTimeout(() => setCopied((current) => (current === key ? null : current)), 1600)
    } catch (copyError) {
      setError(`复制失败：${messageOf(copyError)}`)
    }
  }

  const createMcpKey = async (): Promise<void> => {
    if (result === null) return
    setCreatingKey(true)
    setKeyError(null)
    try {
      const response = await apiRequest<{ key: { token: string } }>('/api/keys', 'POST', {
        name: `MCP · ${result.environment.name}`.slice(0, 100),
        scopes: ['mcp'],
      })
      setCreatedKeyToken(response.key.token)
      await loadKeys()
    } catch (createError) {
      setKeyError(messageOf(createError))
    } finally {
      setCreatingKey(false)
    }
  }

  const existingMcpKey =
    keys === null ? undefined : keys.find((key) => key.scopes.includes('mcp'))
  const previewToolCounts = countToolActions(preview?.tools ?? [], toolActions)
  const previewVariableCounts = countVariableActions(preview?.variables ?? [], variableActions)
  const previewEnabledCount = (preview?.tools ?? []).reduce(
    (count, tool) =>
      count +
      (tool.enabled && (toolActions[tool.sourceSlug] ?? tool.action) !== 'skip' ? 1 : 0),
    0,
  )

  const backToFile = (): void => {
    previewSequence.current += 1
    setPreview(null)
    setPhase('file')
    setError(null)
    setIdempotencyKey('')
    setSyncing(false)
  }

  const footer =
    phase === 'file' ? (
      <>
        <button className="btn" type="button" onClick={props.onClose}>
          取消
        </button>
        <button
          className="btn btn-primary"
          type="button"
          disabled={content === null || !targetValid || previewing}
          onClick={() => void startPreview()}
        >
          {previewing ? '解析中…' : '解析并预览'}
        </button>
      </>
    ) : phase === 'preview' ? (
      <>
        <button className="btn" type="button" onClick={backToFile} disabled={confirming}>
          返回修改
        </button>
        <button
          className="btn btn-primary"
          type="button"
          disabled={confirming || syncing || previewing}
          onClick={() => void confirmImport()}
        >
          {confirming ? '导入中…' : syncing ? '正在复核…' : '确认导入'}
        </button>
      </>
    ) : (
      <button className="btn btn-primary" type="button" onClick={props.onClose}>
        完成
      </button>
    )

  return (
    <Modal
      title={
        phase === 'file' ? '导入工具包' : phase === 'preview' ? '预览导入内容' : '导入结果'
      }
      maxWidth={960}
      onClose={props.onClose}
      footer={footer}
    >
      {error === null ? null : <Notice kind="error">{error}</Notice>}

      {phase === 'file' ? (
        <>
          <Field
            label="工具包文件"
            hint="支持 UTF-8 编码的 .webxport.json 文件，最大 10 MiB。文件解析失败时不会展示文件内容。"
          >
            <input
              className="input"
              type="file"
              accept="application/json,.webxport.json"
              onChange={(event) => void loadFile(event)}
            />
          </Field>
          {content === null ? null : (
            <div className="small muted">
              已选择 <span className="mono">{content.fileName}</span>
              {content.sourceName === '' ? null : `，来源环境「${content.sourceName}」`}。
              下一步将解析工具、变量与路径冲突。
            </div>
          )}
          <section className="bundle-section">
            <div className="subhead">
              <strong>导入目标</strong>
            </div>
            <div className="bundle-target-options">
              <label className="check">
                <input
                  type="radio"
                  name="bundle-target"
                  checked={targetMode === 'existing'}
                  onChange={() => setTargetMode('existing')}
                />
                <span>添加到已有环境</span>
              </label>
              <label className="check">
                <input
                  type="radio"
                  name="bundle-target"
                  checked={targetMode === 'new'}
                  onChange={() => setTargetMode('new')}
                />
                <span>创建新环境</span>
              </label>
            </div>
            {targetMode === 'existing' ? (
              <Field label="目标环境" hint="已有环境保留原名称、地址与环境路径段。">
                <select
                  className="select"
                  value={targetEnvironmentId}
                  onChange={(event) => setTargetEnvironmentId(event.target.value)}
                >
                  <option value="">选择环境</option>
                  {props.environments.map((environment) => (
                    <option key={environment.id} value={environment.id}>
                      {environment.name}
                    </option>
                  ))}
                </select>
              </Field>
            ) : (
              <Field
                label="新环境名称"
                hint="名称仅用于控制台展示；新环境优先沿用包内环境路径段，被占用时追加数字，不会因最终名称改变而重新生成。"
              >
                <input
                  className="input"
                  value={newName}
                  onChange={(event) => setNewName(event.target.value)}
                  placeholder="例如：生产环境（导入）"
                />
              </Field>
            )}
            {targetMode === 'existing' && props.environments.length === 0 ? (
              <Notice kind="warn">还没有已有环境，请改用「创建新环境」。</Notice>
            ) : null}
          </section>
        </>
      ) : null}

      {phase === 'preview' && preview !== null ? (
        <>
          <Notice kind="info">
            预览不包含变量真实值。确认导入后，变量、工具与发布版本会在同一个数据库事务中写入；任一步失败会整体回滚。
          </Notice>
          <section className="bundle-section">
            <div className="subhead">
              <strong>目标</strong>
              <button className="btn btn-ghost btn-sm" type="button" onClick={backToFile}>
                修改目标
              </button>
            </div>
            <div className="bundle-summary">
              <span>
                {preview.target.mode === 'new' ? '新建环境' : '已有环境'}
              </span>
              <strong>{preview.target.name}</strong>
              <span className="mono">{preview.target.startUrl}</span>
              <span className="mono">/api/{preview.target.apiSegment}/</span>
              <span className="small muted">{segmentSourceLabel(preview.target.apiSegmentSource)}</span>
            </div>
            {preview.target.nameConflict ? (
              <div className="small bundle-warn-text">
                目标账号已有同名环境；导入会创建新的独立环境「{preview.target.name}」，不会合并到已有环境。
              </div>
            ) : null}
            <div className="row" style={{ flexWrap: 'wrap', marginTop: 8 }}>
              <span className="field-label nowrap">业务域名</span>
              {preview.domains.length === 0 ? (
                <span className="small muted">未识别到 HTTP 请求域名</span>
              ) : (
                preview.domains.map((domain) => (
                  <span className="chip" key={domain}>
                    {domain}
                  </span>
                ))
              )}
            </div>
            {preview.scriptDomains.length === 0 ? null : (
              <div className="stack-sm small">
                <span className="field-label">脚本请求域名（静态识别，不含路径与查询参数）</span>
                {preview.scriptDomains.map((item, index) => (
                  <div key={`${item.toolName}:${item.version}:${item.stepId}:${item.phase}:${item.host}:${index}`}>
                    <span className="mono">{item.host}</span>
                    {' · 工具「'}
                    {item.toolName}
                    {'」 · '}
                    {scriptVersionLabel(item.version)}
                    {' · 步骤 '}
                    <span className="mono">{item.stepId}</span>
                    {' · '}
                    {scriptPhaseLabel(item.phase)}脚本
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="bundle-section">
            <div className="subhead">
              <strong>环境变量</strong>
              <span className="small muted">
                {syncing ? '正在复核引用…' : `共 ${preview.variables.length} 个`}
              </span>
            </div>
            {preview.variables.length === 0 ? (
              <div className="small muted">工具包没有环境变量。</div>
            ) : (
              <div className="bundle-list">
                {preview.variables.map((variable) => {
                  const action = variableActions[variable.name] ?? variable.action
                  return (
                    <div className="bundle-row bundle-row-variable" key={variable.name}>
                      <span className="bundle-row-main">
                        <strong className="mono">{variable.name}</strong>
                        <span className="small muted">
                          {variable.existsInTarget
                            ? '目标环境已有同名变量，默认沿用目标值'
                            : preview.target.mode === 'new'
                              ? '将导入到新环境'
                              : '目标环境缺少此变量'}
                        </span>
                        {action === 'override' ? (
                          <span className="small bundle-warn-text">
                            覆盖会影响目标环境中引用此变量的其他工具。
                          </span>
                        ) : null}
                        {action === 'skip' ? (
                          <span className="small bundle-warn-text">
                            跳过可能导致直接引用此变量的请求模板失败；脚本动态引用无法保证检测。
                          </span>
                        ) : null}
                      </span>
                      {preview.target.mode === 'new' || !variable.existsInTarget ? (
                        <select
                          className="select bundle-action"
                          aria-label={`变量 ${variable.name} 的导入方式`}
                          value={action}
                          onChange={(event) =>
                            changeVariableAction(
                              variable.name,
                              event.target.value as BundleVariableAction,
                            )
                          }
                        >
                          <option value="create">新增</option>
                          {preview.target.mode === 'new' || variable.existsInTarget ? null : (
                            <option value="skip">跳过</option>
                          )}
                        </select>
                      ) : (
                        <select
                          className="select bundle-action"
                          aria-label={`变量 ${variable.name} 的导入方式`}
                          value={action === 'override' ? 'override' : 'keep'}
                          onChange={(event) =>
                            changeVariableAction(
                              variable.name,
                              event.target.value as BundleVariableAction,
                            )
                          }
                        >
                          <option value="keep">沿用目标值</option>
                          <option value="override">用包内值覆盖</option>
                        </select>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </section>

          <section className="bundle-section">
            <div className="subhead">
              <strong>工具</strong>
              <span className="small muted">共 {preview.tools.length} 个</span>
            </div>
            <div className="bundle-list">
              {preview.tools.map((tool) => {
                const action = toolActions[tool.sourceSlug] ?? tool.action
                const conflict = conflictLabel(tool)
                return (
                  <div className="bundle-row bundle-row-tool" key={tool.sourceSlug}>
                    <span className="bundle-row-main">
                      <span className="row" style={{ flexWrap: 'wrap' }}>
                        <strong>{tool.name}</strong>
                        <StatusChip status={tool.status} />
                        <span className="small muted mono">{tool.sourceSlug}</span>
                      </span>
                      <span className="small muted">{toolStateLabel(tool)}</span>
                      {conflict === '' ? null : (
                        <span className="small bundle-warn-text">{conflict}</span>
                      )}
                      {action === 'skip' ? (
                        <span className="small muted">导入后不创建此工具</span>
                      ) : (
                        <span className="small">
                          最终 MCP 名称 <span className="mono">{tool.finalSlug ?? '—'}</span>
                          {tool.apiPath === null ? null : (
                            <>
                              {' · '}API 路径 <span className="mono">{tool.apiPath}</span>
                            </>
                          )}
                        </span>
                      )}
                    </span>
                    <select
                      className="select bundle-action"
                      aria-label={`工具 ${tool.name} 的导入方式`}
                      value={action}
                      onChange={(event) =>
                        changeToolAction(tool.sourceSlug, event.target.value as BundleToolAction)
                      }
                    >
                      {tool.conflicts.slug || tool.conflicts.apiSegment ? (
                        <>
                          <option value="copy">复制并自动改冲突字段</option>
                          <option value="skip">跳过</option>
                        </>
                      ) : (
                        <>
                          <option value="create">使用原标识导入</option>
                          <option value="skip">跳过</option>
                        </>
                      )}
                    </select>
                  </div>
                )
              })}
            </div>
          </section>

          <section className="bundle-section">
            <div className="subhead">
              <strong>实际变化汇总</strong>
            </div>
            <div className="stack-sm small">
              <div>
                工具：新增 {previewToolCounts.create} · 复制 {previewToolCounts.copy} · 跳过{' '}
                {previewToolCounts.skip} · 导入后立即启用 {previewEnabledCount}
              </div>
              <div>
                环境变量：新增 {previewVariableCounts.create} · 保留 {previewVariableCounts.keep} ·
                覆盖 {previewVariableCounts.override} · 跳过 {previewVariableCounts.skip}
              </div>
            </div>
          </section>

          {preview.warnings.length === 0 ? null : (
            <Notice kind="warn">
              <div className="stack-sm">
                {preview.warnings.map((warning) => (
                  <div key={warning}>{warning}</div>
                ))}
              </div>
            </Notice>
          )}
        </>
      ) : null}

      {phase === 'result' && result !== null ? (
        <>
          <Notice kind="ok">
            导入完成：环境「{result.environment.name}」{result.environment.created ? '已创建' : '已复用'}，
            路径段 <span className="mono">/api/{result.environment.apiSegment}/</span>。
            {replayed ? ' 本次为幂等重放，未重复写入数据。' : ''}
          </Notice>
          <section className="bundle-section">
            <div className="subhead">
              <strong>最终入口</strong>
              <span className="small muted">{result.tools.length} 个工具</span>
            </div>
            <div className="bundle-list">
              {result.tools.map((tool) => (
                <div className="bundle-row bundle-row-result" key={tool.sourceSlug}>
                  <span className="bundle-row-main">
                    <span className="row" style={{ flexWrap: 'wrap' }}>
                      <strong>{tool.name}</strong>
                      {tool.status === 'skipped' ? (
                        <span className="chip muted">已跳过</span>
                      ) : (
                        <StatusChip status={tool.status} />
                      )}
                    </span>
                    <span className="small muted">
                      {resultToolState(tool)}
                      {tool.hasPublishedSpec ? ' · 含发布版' : ''}
                      {tool.hasDraftSpec ? ' · 含草稿' : ''}
                    </span>
                    {tool.status === 'skipped' ? null : (
                      <>
                        <span className="small">
                          MCP 名称 <span className="mono">{tool.mcpSlug ?? '—'}</span>
                          {tool.apiPath === null ? null : (
                            <>
                              {' · '}API 路径 <span className="mono">{tool.apiPath}</span>
                            </>
                          )}
                        </span>
                        {tool.enabled ? null : (
                          <span className="small muted">
                            当前为{tool.status === 'disabled' ? '停用' : '草稿'}
                            状态，暂时不能通过 MCP 或正式 API 调用；请打开工具完成发布后再使用。
                          </span>
                        )}
                      </>
                    )}
                  </span>
                  {tool.status === 'skipped' ? null : (
                    <div className="row bundle-result-actions">
                      {tool.enabled && tool.mcpSlug !== null ? (
                        <button
                          className="btn btn-sm"
                          type="button"
                          onClick={() => void copyText(`mcp:${tool.sourceSlug}`, tool.mcpSlug ?? '')}
                        >
                          {copied === `mcp:${tool.sourceSlug}` ? '已复制' : '复制 MCP 名称'}
                        </button>
                      ) : null}
                      {tool.enabled && tool.apiUrl !== null ? (
                        <button
                          className="btn btn-sm"
                          type="button"
                          onClick={() => void copyText(`api:${tool.sourceSlug}`, tool.apiUrl ?? '')}
                        >
                          {copied === `api:${tool.sourceSlug}` ? '已复制' : '复制 API 地址'}
                        </button>
                      ) : null}
                      {tool.id === null ? null : (
                        <button
                          className="btn btn-sm btn-primary"
                          type="button"
                          onClick={() => {
                            props.onClose()
                            navigate(`/tools/${tool.id}`)
                          }}
                        >
                          打开工具
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>
          {result.tools.some((tool) => tool.enabled) ? (
            <section className="bundle-section">
              <div className="subhead">
                <strong>MCP 调用凭据</strong>
              </div>
              {createdKeyToken === null ? null : (
                <Notice kind="warn">
                  <div className="row-between">
                    <span>请立即复制并保存，该密钥只在创建时显示一次。</span>
                    <button
                      className="btn btn-sm"
                      type="button"
                      onClick={() => void copyText('bundle-key', createdKeyToken)}
                    >
                      {copied === 'bundle-key' ? '已复制' : '复制密钥'}
                    </button>
                  </div>
                  <div className="code" style={{ marginTop: 8 }}>
                    {createdKeyToken}
                  </div>
                </Notice>
              )}
              {keyError === null ? null : <Notice kind="error">{keyError}</Notice>}
              {keys === null ? (
                keyError === null ? (
                  <div className="small muted">正在查询现有 API Key…</div>
                ) : (
                  <button className="btn btn-sm" type="button" onClick={() => void loadKeys()}>
                    重新查询
                  </button>
                )
              ) : existingMcpKey === undefined ? (
                <div className="stack-sm">
                  <div className="small muted">
                    当前没有带 mcp 权限的有效 API Key。可在这里显式创建一个仅含 mcp 权限的 Key。
                  </div>
                  <button
                    className="btn btn-primary"
                    type="button"
                    disabled={creatingKey}
                    onClick={() => void createMcpKey()}
                  >
                    {creatingKey ? '创建中…' : '创建 MCP API Key'}
                  </button>
                </div>
              ) : (
                <div className="small">
                  已有可用 Key：<strong>{existingMcpKey.name}</strong> · 前缀{' '}
                  <span className="mono">{existingMcpKey.prefix}…</span>。为保护密钥，已有 Key
                  的明文不会再次展示，可直接使用已保存的密钥。
                </div>
              )}
              <div className="small muted">导入不会自动创建 API Key。</div>
            </section>
          ) : null}
          <section className="bundle-section">
            <div className="subhead">
              <strong>变量处理</strong>
            </div>
            {result.variables.length === 0 ? (
              <div className="small muted">没有变量变更。</div>
            ) : (
              <div className="bundle-list">
                {result.variables.map((variable) => (
                  <div className="bundle-row" key={variable.name}>
                    <span className="mono">{variable.name}</span>
                    <span className="small muted">{variableActionLabel(variable.action)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
          {result.warnings.length === 0 ? null : (
            <Notice kind="warn">
              <div className="stack-sm">
                {result.warnings.map((warning) => (
                  <div key={warning}>{warning}</div>
                ))}
              </div>
            </Notice>
          )}
          <div className="small muted">
            导入不会自动创建 API Key，也不会执行工具脚本或发送业务请求。需要调用 MCP 或正式 API 时，请单独创建带对应权限的 Key。
          </div>
        </>
      ) : null}
    </Modal>
  )
}
