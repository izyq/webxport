import { randomUUID } from 'node:crypto'
import {
  applyBindingSuggestion,
  isSensitiveHeader,
  parsePathText,
  parseToolSpec,
  setDecodedAtPath,
  SpecValidationError,
  type DeepMutable,
  type HttpStepSpec,
  type JsonValue,
  type ToolSpec,
} from '@webxport/core'
import { badRequest, conflict, notFound } from '../api-errors.js'
import {
  assertToolSegmentAvailable,
  deriveToolSegment,
  toolApiPath,
  uniqueToolSegment,
} from '../api-path.js'
import { decryptString, encryptString } from '../crypto.js'
import { upsertEnvVars, type EnvVarValue } from '../env-vars.js'
import {
  isUniqueConstraintError,
  many,
  one,
  run,
  type AnalysisSessionRow,
  type Db,
  type EnvironmentRow,
  type EnvVarRow,
  type ExchangeRow,
  type RecordingRow,
  type ToolRow,
} from '../db.js'
import type { RouteDeps } from '../route-deps.js'
import {
  buildToolSpec,
  envNameForHeader,
  exchangeRowToInput,
  isValidEnvName,
  splitCredentialValue,
  type BuiltToolSpec,
  type ExchangeInput,
} from '../tool-builder.js'
import { deriveSlug, uniqueSlug } from '../tool-slug.js'
import { aiChat, parseAiJson } from './client.js'
import { buildAnalysisDigest, type AnalysisDigest } from './digest.js'
import {
  analysisToolSlugSchema,
  buildPlanMessages,
  parsePlan,
  type AnalysisPlan,
  type CandidateLocation,
  type CandidateParam,
  type EnvBinding,
} from './plan.js'
import { requireAiCredentials } from './settings.js'

type MutableSpec = DeepMutable<ToolSpec>
type MutableStep = DeepMutable<ToolSpec['steps'][number]>

export interface AnalysisQuestionOption {
  readonly id: string
  readonly label: string
  readonly detail?: string
}

export type AnalysisQuestion =
  | {
      readonly id: string
      readonly kind: 'multi_select'
      readonly title: string
      readonly description?: string
      readonly options: readonly AnalysisQuestionOption[]
      readonly default?: readonly string[]
    }
  | {
      readonly id: string
      readonly kind: 'single_select'
      readonly title: string
      readonly description?: string
      readonly options: readonly AnalysisQuestionOption[]
      readonly default?: string
    }
  | {
      readonly id: string
      readonly kind: 'text'
      readonly title: string
      readonly description?: string
      readonly placeholder?: string
      readonly default?: string
    }
  | {
      readonly id: string
      readonly kind: 'confirm'
      readonly title: string
      readonly description?: string
      readonly default?: boolean
    }

export interface AnalysisApiPath {
  readonly environmentSegment: string
  readonly toolSegment: string
  readonly path: string
  readonly locked: boolean
}

export interface PublicAnalysisSession {
  readonly id: string
  readonly recordingId: string
  readonly environmentId: string
  readonly status: string
  readonly provider: string
  readonly model: string
  readonly plan: AnalysisPlan | null
  readonly questions: readonly AnalysisQuestion[]
  readonly answers: Record<string, JsonValue>
  readonly spec: ToolSpec | null
  readonly warnings: readonly string[]
  readonly toolId: string | null
  readonly api: AnalysisApiPath
  readonly error: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

interface CandidateEntry {
  readonly id: string
  readonly candidate: CandidateParam
  readonly stepIndex: number
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (value === null) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

/** 展示草稿的正式 API 端点；未创建工具时给出经过环境内去重的建议工具段。 */
function analysisApiPath(
  db: Db,
  row: AnalysisSessionRow,
  plan: AnalysisPlan | null,
): AnalysisApiPath {
  const environment = one<EnvironmentRow>(
    db,
    'SELECT * FROM environments WHERE id = @id',
    { id: row.environment_id },
  )
  if (environment === undefined) {
    return { environmentSegment: '', toolSegment: '', path: '', locked: false }
  }
  const environmentSegment = environment.api_segment ?? ''
  if (row.tool_id !== null) {
    const tool = one<ToolRow>(
      db,
      'SELECT * FROM tools WHERE id = @id AND user_id = @userId',
      { id: row.tool_id, userId: row.user_id },
    )
    if (tool !== undefined) {
      const toolSegment = tool.api_segment ?? ''
      return {
        environmentSegment,
        toolSegment,
        path: toolApiPath(environmentSegment, toolSegment),
        locked: tool.current_version_id !== null,
      }
    }
  }
  const toolSegment = uniqueToolSegment(
    db,
    environment.id,
    deriveToolSegment(plan?.tool.slug ?? '', plan?.tool.name ?? 'tool'),
    null,
  )
  return {
    environmentSegment,
    toolSegment,
    path: toolApiPath(environmentSegment, toolSegment),
    locked: false,
  }
}

export function publicSession(db: Db, row: AnalysisSessionRow): PublicAnalysisSession {
  const spec = parseJson<ToolSpec | null>(row.spec, null)
  const plan = parseJson<AnalysisPlan | null>(row.plan, null)
  return {
    id: row.id,
    recordingId: row.recording_id,
    environmentId: row.environment_id,
    status: row.status,
    provider: row.provider,
    model: row.model,
    plan,
    questions: parseJson<AnalysisQuestion[]>(row.questions, []),
    answers: parseJson<Record<string, JsonValue>>(row.answers, {}),
    spec,
    warnings: parseJson<string[]>(row.warnings, []),
    toolId: row.tool_id,
    api: analysisApiPath(db, row, plan),
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function getSession(
  db: RouteDeps['db'],
  id: string,
  userId: string,
): AnalysisSessionRow {
  const row = one<AnalysisSessionRow>(
    db,
    'SELECT * FROM analysis_sessions WHERE id = @id AND user_id = @userId',
    { id, userId },
  )
  if (row === undefined) throw notFound('分析会话不存在')
  return row
}

export function latestSession(
  db: RouteDeps['db'],
  recordingId: string,
  userId: string,
): PublicAnalysisSession | null {
  const row = one<AnalysisSessionRow>(
    db,
    'SELECT * FROM analysis_sessions WHERE recording_id = @recordingId AND user_id = @userId ORDER BY created_at DESC LIMIT 1',
    { recordingId, userId },
  )
  return row === undefined ? null : publicSession(db, row)
}

function loadRecording(
  deps: RouteDeps,
  userId: string,
  recordingId: string,
  exchangeIds: readonly string[] | null,
): {
  recording: RecordingRow
  environment: EnvironmentRow
  rows: ExchangeRow[]
  inputs: ExchangeInput[]
  envVarNames: string[]
} {
  const recording = one<RecordingRow>(
    deps.db,
    'SELECT * FROM recordings WHERE id = @id AND user_id = @userId',
    { id: recordingId, userId },
  )
  if (recording === undefined) throw notFound('录制不存在')
  const environment = one<EnvironmentRow>(
    deps.db,
    'SELECT * FROM environments WHERE id = @id',
    { id: recording.environment_id },
  )
  if (environment === undefined) throw notFound('录制绑定的环境不存在')
  const allRows = many<ExchangeRow>(
    deps.db,
    'SELECT * FROM exchanges WHERE recording_id = @id ORDER BY seq',
    { id: recording.id },
  )
  let rows: ExchangeRow[]
  if (exchangeIds === null || exchangeIds.length === 0) {
    rows = allRows.filter((row) => row.type.toLowerCase() !== 'document')
  } else {
    const wanted = new Set(exchangeIds)
    rows = allRows.filter((row) => wanted.has(row.id))
    if (rows.length !== wanted.size) {
      throw badRequest('选中的请求不属于这次录制')
    }
  }
  if (rows.length === 0) throw badRequest('这次录制没有可分析的 XHR/Fetch 请求')
  const envVars = many<EnvVarRow>(
    deps.db,
    'SELECT name FROM env_vars WHERE environment_id = @id ORDER BY name',
    { id: environment.id },
  )
  return {
    recording,
    environment,
    rows,
    inputs: rows.map((row) => exchangeRowToInput(deps.blobs, row)),
    envVarNames: envVars.map((row) => row.name),
  }
}

function lastHeaderValue(digest: AnalysisDigest, header: string): string | null {
  const lower = header.toLowerCase()
  for (let index = digest.exchanges.length - 1; index >= 0; index -= 1) {
    const exchange = digest.exchanges[index]
    if (exchange === undefined) continue
    for (const [name, value] of exchange.requestHeaders) {
      if (name.toLowerCase() === lower && value.trim() !== '') return value
    }
  }
  return null
}

function normalizedEnvName(binding: EnvBinding): string {
  const suggested = binding.suggestedEnvName.trim()
  if (suggested === 'skip') return envNameForHeader(binding.header)
  return isValidEnvName(suggested) ? suggested : envNameForHeader(binding.header)
}

function collectEnvBindings(
  plan: AnalysisPlan,
  digest: AnalysisDigest,
): Map<string, EnvBinding> {
  const raw = new Map<string, EnvBinding>()
  for (const binding of plan.envBindings) {
    raw.set(binding.header.toLowerCase(), binding)
  }
  for (const exchange of digest.exchanges) {
    for (const [name] of exchange.requestHeaders) {
      if (!isSensitiveHeader(name)) continue
      const lower = name.toLowerCase()
      if (!raw.has(lower)) {
        raw.set(lower, {
          header: lower,
          suggestedEnvName: envNameForHeader(name),
        })
      }
    }
  }
  const used = new Set<string>()
  const bindings = new Map<string, EnvBinding>()
  for (const [header, binding] of raw) {
    const base = normalizedEnvName(binding)
    let candidate = base
    let index = 2
    while (used.has(candidate)) {
      candidate = `${base}_${index}`
      index += 1
    }
    used.add(candidate)
    const rawValue = lastHeaderValue(digest, header)
    const detected = rawValue === null ? null : splitCredentialValue(header, rawValue)
    bindings.set(header, {
      ...binding,
      suggestedEnvName: candidate,
      prefix:
        detected !== null && detected.prefix !== ''
          ? detected.prefix
          : (binding.prefix ?? ''),
    })
  }
  return bindings
}

function flattenCandidates(plan: AnalysisPlan): CandidateEntry[] {
  const entries: CandidateEntry[] = []
  for (const step of plan.steps) {
    for (const candidate of step.candidateParams) {
      entries.push({
        id: `c${entries.length}`,
        candidate,
        stepIndex: step.index,
      })
    }
  }
  return entries
}

function generateQuestions(
  plan: AnalysisPlan,
  digest: AnalysisDigest,
  envVarNames: readonly string[],
): AnalysisQuestion[] {
  const questions: AnalysisQuestion[] = []
  const candidates = flattenCandidates(plan)
  if (candidates.length > 0) {
    questions.push({
      id: 'params',
      kind: 'multi_select',
      title: '哪些值应该变成输入参数？',
      description: '选中的值会变成工具的 MCP 参数，调用时由 AI 传入。',
      options: candidates.map((entry) => ({
        id: entry.id,
        label: `${entry.candidate.path}${entry.candidate.value === undefined ? '' : ` = ${entry.candidate.value}`}`,
        detail: `参数名 ${entry.candidate.name} · 步骤 ${entry.stepIndex + 1} · ${entry.candidate.description}`,
      })),
      default: candidates.map((entry) => entry.id),
    })
  }

  const bindings = collectEnvBindings(plan, digest)
  for (const binding of bindings.values()) {
    const options: AnalysisQuestionOption[] = envVarNames.map((name) => ({
      id: name,
      label: name,
    }))
    if (!envVarNames.includes(binding.suggestedEnvName)) {
      options.push({
        id: binding.suggestedEnvName,
        label: `${binding.suggestedEnvName}（自动创建）`,
        detail: '应用时用录制里的凭证值创建这个变量',
      })
    }
    options.push({ id: 'skip', label: '暂不绑定' })
    questions.push({
      id: `env:${binding.header.toLowerCase()}`,
      kind: 'single_select',
      title: `请求头 ${binding.header} 绑定哪个环境变量？`,
      description: `所有步骤会使用 ${binding.prefix ?? ''}{{ env.NAME }}；选择新变量时会用录制值自动创建，之后可在环境页更新。`,
      options,
      default: binding.suggestedEnvName,
    })
  }

  questions.push({
    id: 'output',
    kind: 'single_select',
    title: '工具输出怎么返回？',
    description: 'JSON 适合查询结果；文件适合导出操作。',
    options: [
      { id: 'json', label: 'JSON', detail: '按 JSONPath 裁剪后返回给 AI' },
      { id: 'artifact', label: '文件', detail: '保存到服务端并返回签名下载链接' },
    ],
    default: plan.output.kind,
  })
  return questions
}

interface NormalizedAnswersResult {
  readonly answers: Record<string, JsonValue>
}

function normalizeAnswers(
  questions: readonly AnalysisQuestion[],
  raw: JsonValue,
): NormalizedAnswersResult {
  const incoming =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, JsonValue>)
      : {}
  const answers: Record<string, JsonValue> = {}
  for (const question of questions) {
    const value = incoming[question.id]
    if (question.kind === 'multi_select') {
      if (Array.isArray(value)) {
        const options = new Set(question.options.map((option) => option.id))
        answers[question.id] = value.filter(
          (item): item is string => typeof item === 'string' && options.has(item),
        )
      } else if (question.default !== undefined) {
        answers[question.id] = [...question.default]
      }
    } else if (question.kind === 'single_select') {
      const options = new Set(question.options.map((option) => option.id))
      if (typeof value === 'string' && options.has(value)) {
        answers[question.id] = value
      } else if (question.default !== undefined) {
        answers[question.id] = question.default
      }
    } else if (question.kind === 'text') {
      if (typeof value === 'string') answers[question.id] = value
      else if (question.default !== undefined) answers[question.id] = question.default
    } else if (typeof value === 'boolean') {
      answers[question.id] = value
    } else if (question.default !== undefined) {
      answers[question.id] = question.default
    }
  }
  return { answers }
}

function sanitizeInputName(base: string, spec: MutableSpec): string {
  const cleaned = base
    .replace(/[^A-Za-z0-9_]/g, '_')
    .replace(/^[^A-Za-z]+/, '')
  const name = cleaned === '' ? 'param' : cleaned
  let candidate = name
  let index = 2
  while (Object.hasOwn(spec.inputSchema.properties, candidate)) {
    candidate = `${name}${index}`
    index += 1
  }
  return candidate
}

function addInput(
  spec: MutableSpec,
  name: string,
  type: 'string' | 'number' | 'boolean',
  description: string,
): void {
  spec.inputSchema.properties[name] = { type, description }
  if (!spec.inputSchema.required.includes(name)) {
    spec.inputSchema.required.push(name)
  }
}

function warningFor(location: CandidateLocation, path: string, reason: string): string {
  return `未能应用参数 ${location}:${path}：${reason}`
}

function applyCandidate(
  spec: MutableSpec,
  candidate: CandidateParam,
  stepIndex: number,
  template: string,
): string | null {
  const step = spec.steps[stepIndex]
  if (step === undefined || step.kind !== 'http') {
    return warningFor(candidate.location, candidate.path, '目标步骤不是 HTTP 步骤')
  }
  if (candidate.location === 'query') {
    const url = step.request.url
    if (typeof url === 'string') {
      return warningFor(candidate.location, candidate.path, 'URL 不是结构化形式')
    }
    let segments
    try {
      segments = parsePathText(candidate.path)
    } catch (error) {
      return warningFor(candidate.location, candidate.path, String(error))
    }
    const [paramName, ...rest] = segments
    if (typeof paramName !== 'string') {
      return warningFor(candidate.location, candidate.path, 'query 路径必须以参数名开头')
    }
    const matches = url.query.filter((item) => item.name === paramName)
    if (matches.length === 0) {
      return warningFor(candidate.location, candidate.path, `找不到 query 参数 ${paramName}`)
    }
    const param =
      (candidate.value === undefined
        ? undefined
        : matches.find(
            (item) => typeof item.value === 'string' && item.value === candidate.value,
          )) ?? matches[0]
    if (param === undefined) {
      return warningFor(candidate.location, candidate.path, `找不到 query 参数 ${paramName}`)
    }
    if (rest.length === 0) {
      param.value = template
      param.codecs = []
    } else {
      try {
        param.value = setDecodedAtPath(param.value, rest, template)
      } catch (error) {
        return warningFor(candidate.location, candidate.path, String(error))
      }
    }
    return null
  }
  if (candidate.location === 'header') {
    const existing = step.request.headers.find(
      ([name]) => name.toLowerCase() === candidate.path.toLowerCase(),
    )
    if (existing === undefined) {
      step.request.headers.push([candidate.path, template])
    } else {
      existing[1] = template
    }
    return null
  }
  if (candidate.location === 'path') {
    const literal = candidate.value ?? candidate.path
    if (typeof step.request.url === 'string') {
      if (!step.request.url.includes(literal)) {
        return warningFor(candidate.location, candidate.path, 'URL 中找不到该字面量')
      }
      step.request.url = step.request.url.split(literal).join(template)
      return null
    }
    if (!step.request.url.base.includes(literal)) {
      return warningFor(candidate.location, candidate.path, 'URL base 中找不到该字面量')
    }
    step.request.url.base = step.request.url.base.split(literal).join(template)
    return null
  }

  let segments
  try {
    segments = parsePathText(candidate.path)
  } catch (error) {
    return warningFor(candidate.location, candidate.path, String(error))
  }
  const body = step.request.body
  if (body === null) {
    return warningFor(candidate.location, candidate.path, '请求没有 body')
  }
  if (body.kind === 'json' || body.kind === 'encoded') {
    try {
      body.value = setDecodedAtPath(body.value, segments, template)
    } catch (error) {
      return warningFor(candidate.location, candidate.path, String(error))
    }
    return null
  }
  if (body.kind === 'form') {
    const fieldName = segments[0]
    if (typeof fieldName !== 'string') {
      return warningFor(candidate.location, candidate.path, 'form 路径必须以字段名开头')
    }
    const field = body.fields.find((item) =>
      Array.isArray(item) ? item[0] === fieldName : item.name === fieldName,
    )
    if (field === undefined) {
      return warningFor(candidate.location, candidate.path, `找不到 form 字段 ${fieldName}`)
    }
    const rest = segments.slice(1)
    if (Array.isArray(field)) {
      if (rest.length > 0) {
        return warningFor(candidate.location, candidate.path, '旧版 form 字段不支持嵌套路径')
      }
      field[1] = template
      return null
    }
    if (rest.length === 0) {
      field.value = template
      field.codecs = []
    } else {
      try {
        field.value = setDecodedAtPath(field.value, rest, template)
      } catch (error) {
        return warningFor(candidate.location, candidate.path, String(error))
      }
    }
    return null
  }
  return warningFor(candidate.location, candidate.path, '不支持的 body 类型')
}

function stepIdForIndex(spec: MutableSpec, index: number): string {
  const step = spec.steps[index]
  if (step !== undefined) return step.id
  const lastHttp = [...spec.steps].reverse().find((item) => item.kind === 'http')
  return lastHttp?.id ?? ''
}

function applyExtracts(
  spec: MutableSpec,
  plan: AnalysisPlan,
  warnings: string[],
): void {
  for (const step of plan.steps) {
    const target = spec.steps[step.index]
    if (target === undefined || target.kind !== 'http') continue
    for (const extract of step.extracts) {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(extract.name) || extract.name === 'status') {
        warnings.push(`跳过非法抽取名 ${extract.name}`)
        continue
      }
      let name = extract.name
      let suffix = 2
      while (Object.hasOwn(target.extract, name)) {
        name = `${extract.name}${suffix}`
        suffix += 1
      }
      target.extract[name] = {
        from: 'body',
        jsonPath: extract.jsonPath,
        ...(extract.multiple === true ? { multiple: true } : {}),
      }
    }
  }
}

function applyEnvAnswers(
  spec: MutableSpec,
  plan: AnalysisPlan,
  bindings: Map<string, EnvBinding>,
  questions: readonly AnalysisQuestion[],
  answers: Record<string, JsonValue>,
  envVarNames: readonly string[],
  warnings: string[],
): void {
  for (const question of questions) {
    if (!question.id.startsWith('env:')) continue
    const header = question.id.slice('env:'.length)
    const answer = answers[question.id]
    if (typeof answer !== 'string' || answer === '') continue
    const binding =
      bindings.get(header) ??
      plan.envBindings.find((item) => item.header.toLowerCase() === header)
    const displayHeader = binding?.header ?? header
    if (answer === 'skip') {
      for (const step of spec.steps) {
        if (step.kind !== 'http') continue
        step.request.headers = step.request.headers.filter(
          ([name]) => name.toLowerCase() !== header,
        )
      }
      continue
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(answer)) {
      warnings.push(`环境变量名 ${answer} 不合法，跳过 ${header}`)
      continue
    }
    if (!envVarNames.includes(answer)) {
      warnings.push(`环境变量 ${answer} 尚未创建，发布前需要补上`)
    }
    const template = `${binding?.prefix ?? ''}{{ env.${answer} }}`
    for (const step of spec.steps) {
      if (step.kind !== 'http') continue
      const index = step.request.headers.findIndex(
        ([name]) => name.toLowerCase() === header,
      )
      if (index >= 0) {
        const originalName = step.request.headers[index]?.[0] ?? displayHeader
        step.request.headers[index] = [originalName, template]
      } else {
        step.request.headers.push([displayHeader, template])
      }
    }
  }
}

interface EnvCreationResult {
  readonly names: readonly string[]
  readonly warnings: readonly string[]
}

/** 应用卡片答案时，用录制里的凭证值创建尚未存在的环境变量。 */
function ensureAnswerEnvVars(
  deps: RouteDeps,
  environmentId: string,
  digest: AnalysisDigest,
  questions: readonly AnalysisQuestion[],
  answers: Record<string, JsonValue>,
  envVarNames: readonly string[],
): EnvCreationResult {
  const existing = new Set(envVarNames)
  const values: EnvVarValue[] = []
  const created: string[] = []
  const warnings: string[] = []
  for (const question of questions) {
    if (!question.id.startsWith('env:')) continue
    const header = question.id.slice('env:'.length)
    const answer = answers[question.id]
    if (typeof answer !== 'string' || answer === '' || answer === 'skip') continue
    if (!isValidEnvName(answer)) {
      warnings.push(`环境变量名 ${answer} 不合法，无法自动创建`)
      continue
    }
    if (existing.has(answer)) continue
    const rawValue = lastHeaderValue(digest, header)
    if (rawValue === null) {
      warnings.push(`录制里没有 ${header} 的值，环境变量 ${answer} 需要手动创建`)
      continue
    }
    const credential = splitCredentialValue(header, rawValue)
    if (credential.value === '' || credential.value.includes('<redacted>')) {
      warnings.push(`录制里的 ${header} 值不可用，请重新分析后再创建环境变量 ${answer}`)
      continue
    }
    values.push({ name: answer, value: credential.value })
    existing.add(answer)
    created.push(answer)
  }
  if (values.length > 0) {
    upsertEnvVars(deps.db, deps.config.masterKey, environmentId, values)
    warnings.push(`已根据录制创建环境变量：${created.join('、')}`)
  }
  return { names: created, warnings }
}

function applyOutput(
  spec: MutableSpec,
  plan: AnalysisPlan,
  answers: Record<string, JsonValue>,
  warnings: string[],
): void {
  const requested = answers.output
  const kind =
    requested === 'json' || requested === 'artifact' ? requested : plan.output.kind
  const stepId = stepIdForIndex(spec, plan.output.stepIndex)
  if (stepId === '') {
    warnings.push('没有可用的输出步骤')
    return
  }
  if (kind === 'artifact') {
    const filename = plan.output.filename
    spec.output = {
      kind: 'artifact',
      fromStep: stepId,
      ...(filename === undefined || !/^[^/\\\u0000]{1,128}$/.test(filename)
        ? {}
        : { filename }),
    }
    return
  }
  spec.output = {
    kind: 'json',
    fromStep: stepId,
    jsonPath: plan.output.jsonPath ?? '$',
    maxBytes: 100_000,
  }
}

export interface AppliedAnalysis {
  readonly spec: ToolSpec
  readonly warnings: readonly string[]
  readonly valid: boolean
}

function applyAnswersToSpec(
  baseSpec: ToolSpec,
  plan: AnalysisPlan,
  digest: AnalysisDigest,
  questions: readonly AnalysisQuestion[],
  answers: Record<string, JsonValue>,
  envVarNames: readonly string[],
): AppliedAnalysis {
  const spec = JSON.parse(JSON.stringify(baseSpec)) as MutableSpec
  const warnings: string[] = []
  const candidates = flattenCandidates(plan)
  const selectedRaw = answers.params
  const selected = new Set(
    Array.isArray(selectedRaw)
      ? selectedRaw.filter((item): item is string => typeof item === 'string')
      : candidates.map((entry) => entry.id),
  )
  for (const entry of candidates) {
    if (!selected.has(entry.id)) continue
    const name = sanitizeInputName(entry.candidate.name, spec)
    const template = `{{ inputs.${name} }}`
    const warning = applyCandidate(spec, entry.candidate, entry.stepIndex, template)
    if (warning !== null) {
      warnings.push(warning)
      continue
    }
    addInput(spec, name, entry.candidate.type, entry.candidate.description)
  }
  applyExtracts(spec, plan, warnings)
  const bindings = collectEnvBindings(plan, digest)
  applyEnvAnswers(spec, plan, bindings, questions, answers, envVarNames, warnings)
  applyOutput(spec, plan, answers, warnings)

  let valid = true
  try {
    const validated = parseToolSpec(spec)
    return { spec: validated, warnings, valid }
  } catch (error) {
    valid = false
    if (error instanceof SpecValidationError) {
      warnings.push(...error.issues)
    } else {
      warnings.push(error instanceof Error ? error.message : String(error))
    }
    return { spec: spec as unknown as ToolSpec, warnings, valid }
  }
}

function missingEnvVars(
  db: RouteDeps['db'],
  environmentId: string,
  spec: ToolSpec,
): string[] {
  const referenced = new Set<string>()
  for (const match of JSON.stringify(spec).matchAll(/\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) {
    if (match[1] !== undefined) referenced.add(match[1])
  }
  const existing = new Set(
    many<EnvVarRow>(db, 'SELECT name FROM env_vars WHERE environment_id = @id', {
      id: environmentId,
    }).map((row) => row.name),
  )
  return [...referenced].filter((name) => !existing.has(name))
}

function publishExistingTool(
  deps: RouteDeps,
  tool: ToolRow,
  spec: ToolSpec,
): void {
  const missing = missingEnvVars(deps.db, tool.environment_id, spec)
  if (missing.length > 0) {
    throw badRequest(`以下环境变量尚未定义：${missing.join('、')}`)
  }
  const latest =
    one<{ version: number }>(
      deps.db,
      'SELECT MAX(version) AS version FROM tool_versions WHERE tool_id = @toolId',
      { toolId: tool.id },
    )?.version ?? 0
  const version = latest + 1
  const versionId = randomUUID()
  run(
    deps.db,
    `INSERT INTO tool_versions (id, tool_id, version, spec, created_at)
     VALUES (@id, @toolId, @version, @spec, @createdAt)`,
    {
      id: versionId,
      toolId: tool.id,
      version,
      spec: JSON.stringify(spec),
      createdAt: Date.now(),
    },
  )
  run(
    deps.db,
    "UPDATE tools SET status = 'enabled', current_version_id = @versionId, draft_spec = @draft, updated_at = @now WHERE id = @id",
    {
      versionId,
      draft: JSON.stringify(spec),
      now: Date.now(),
      id: tool.id,
    },
  )
}

export function createToolFromSession(
  deps: RouteDeps,
  session: AnalysisSessionRow,
  publish: boolean,
  requestedToolSegment: string | null,
): { toolId: string; slug: string; apiPath: string; published: boolean } {
  const spec = parseJson<ToolSpec | null>(session.spec, null)
  const plan = parseJson<AnalysisPlan | null>(session.plan, null)
  if (spec === null || plan === null) {
    throw badRequest('分析还没有生成工具定义')
  }
  const validated = parseToolSpec(spec)
  const name = plan.tool.name.trim() === '' ? 'AI 工具' : plan.tool.name.trim()
  const description =
    plan.tool.description.trim() === '' ? `由录制生成：${name}` : plan.tool.description.trim()
  const environment = one<EnvironmentRow>(
    deps.db,
    'SELECT * FROM environments WHERE id = @id AND user_id = @userId',
    { id: session.environment_id, userId: session.user_id },
  )
  if (environment === undefined) throw notFound('分析绑定的环境不存在')

  if (session.tool_id !== null) {
    const tool = one<ToolRow>(
      deps.db,
      'SELECT * FROM tools WHERE id = @id AND user_id = @userId',
      { id: session.tool_id, userId: session.user_id },
    )
    if (tool === undefined) throw notFound('分析关联的工具不存在')
    let apiSegment = tool.api_segment ?? ''
    if (requestedToolSegment !== null && requestedToolSegment !== apiSegment) {
      if (tool.current_version_id !== null) {
        throw conflict('正式 API 端点已在首次发布时固定，不能再修改工具段')
      }
      assertToolSegmentAvailable(deps.db, environment, requestedToolSegment, tool.id)
      apiSegment = requestedToolSegment
    }
    if (apiSegment === '') {
      apiSegment = uniqueToolSegment(
        deps.db,
        environment.id,
        deriveToolSegment(tool.slug, name),
        tool.id,
      )
    }
    try {
      deps.db.transaction(() => {
        run(
          deps.db,
          `UPDATE tools SET name = @name, description = @description, draft_spec = @draft,
           api_segment = @apiSegment, updated_at = @now WHERE id = @id`,
          {
            name,
            description,
            draft: JSON.stringify(validated),
            apiSegment,
            now: Date.now(),
            id: tool.id,
          },
        )
        if (publish) publishExistingTool(deps, tool, validated)
        run(
          deps.db,
          "UPDATE analysis_sessions SET status = 'applied', updated_at = @now WHERE id = @id",
          { now: Date.now(), id: session.id },
        )
      })()
    } catch (error) {
      if (isUniqueConstraintError(error, 'tools', ['environment_id', 'api_segment'])) {
        throw conflict(`工具段「${apiSegment}」已被其他请求占用，请重试`)
      }
      throw error
    }
    return {
      toolId: tool.id,
      slug: tool.slug,
      apiPath: toolApiPath(environment.api_segment ?? '', apiSegment),
      published: publish,
    }
  }

  const suggestedSlug = analysisToolSlugSchema.safeParse(plan.tool.slug)
  const slug = uniqueSlug(deps.db, suggestedSlug.success ? suggestedSlug.data : deriveSlug(name))
  let apiSegment: string
  if (requestedToolSegment === null) {
    apiSegment = uniqueToolSegment(deps.db, environment.id, deriveToolSegment(slug, name), null)
  } else {
    assertToolSegmentAvailable(deps.db, environment, requestedToolSegment, null)
    apiSegment = requestedToolSegment
  }
  const toolId = randomUUID()
  const now = Date.now()
  try {
    deps.db.transaction(() => {
      run(
        deps.db,
        `INSERT INTO tools (id, user_id, environment_id, slug, api_segment, name, description, status, draft_spec, current_version_id, created_at, updated_at)
         VALUES (@id, @userId, @environmentId, @slug, @apiSegment, @name, @description, 'draft', @draft, NULL, @createdAt, @updatedAt)`,
        {
          id: toolId,
          userId: session.user_id,
          environmentId: session.environment_id,
          slug,
          apiSegment,
          name,
          description,
          draft: JSON.stringify(validated),
          createdAt: now,
          updatedAt: now,
        },
      )
      const tool = one<ToolRow>(deps.db, 'SELECT * FROM tools WHERE id = @id', { id: toolId })
      if (tool === undefined) throw new Error('工具创建后读取失败')
      if (publish) publishExistingTool(deps, tool, validated)
      run(
        deps.db,
        "UPDATE analysis_sessions SET status = 'applied', tool_id = @toolId, updated_at = @now WHERE id = @id",
        { toolId, now: Date.now(), id: session.id },
      )
    })()
  } catch (error) {
    if (isUniqueConstraintError(error, 'tools', ['environment_id', 'api_segment'])) {
      throw conflict(`工具段「${apiSegment}」已被其他请求占用，请重试`)
    }
    if (isUniqueConstraintError(error, 'tools', ['slug'])) {
      throw conflict('工具标识已被占用，请重试')
    }
    throw error
  }
  return {
    toolId,
    slug,
    apiPath: toolApiPath(environment.api_segment ?? '', apiSegment),
    published: publish,
  }
}

const AI_TIMEOUT_MS = 180_000

function applyAutomaticBindings(built: BuiltToolSpec, warnings: string[]): ToolSpec {
  let spec = built.spec
  for (const suggestion of built.suggestions) {
    try {
      spec = applyBindingSuggestion(spec, suggestion)
    } catch (error) {
      warnings.push(
        `自动绑定 ${suggestion.stepId} 失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  if (built.suggestions.length > 0) {
    warnings.push(`已自动绑定 ${built.suggestions.length} 处跨步骤动态值，可在编辑器中检查。`)
  }
  return spec
}

/** 分析一次录制：构造摘要 → 调用 AI → 生成问题卡片。失败时也保留会话。 */
export async function analyzeRecording(
  deps: RouteDeps,
  userId: string,
  recordingId: string,
  exchangeIds: readonly string[] | null,
): Promise<PublicAnalysisSession> {
  const loaded = loadRecording(deps, userId, recordingId, exchangeIds)
  const credentials = requireAiCredentials(deps.db, deps.config)

  const { digest } = buildAnalysisDigest(deps.db, deps.blobs, loaded.recording, loaded.rows)
  const built = buildToolSpec(loaded.environment.id, loaded.inputs)
  const autoWarnings: string[] = []
  const autoEnvVars = upsertEnvVars(
    deps.db,
    deps.config.masterKey,
    loaded.environment.id,
    built.envVars,
  )
  if (autoEnvVars.length > 0) {
    autoWarnings.push(`已根据录制创建/更新环境变量：${autoEnvVars.join('、')}`)
  }
  const envVarNames = [...new Set([...loaded.envVarNames, ...autoEnvVars])]
  const baseSpec = applyAutomaticBindings(built, autoWarnings)
  const sessionId = randomUUID()
  const now = Date.now()
  run(
    deps.db,
    `INSERT INTO analysis_sessions (
      id, user_id, recording_id, environment_id, status, provider, model, digest,
      plan, questions, answers, spec, warnings, tool_id, error, created_at, updated_at
    ) VALUES (
      @id, @userId, @recordingId, @environmentId, 'analyzing', @provider, @model, @digest,
      NULL, '[]', '{}', @spec, @warnings, NULL, NULL, @createdAt, @updatedAt
    )`,
    {
      id: sessionId,
      userId,
      recordingId: loaded.recording.id,
      environmentId: loaded.environment.id,
      provider: credentials.provider,
      model: credentials.model,
      digest: encryptString(JSON.stringify(digest), deps.config.masterKey),
      spec: JSON.stringify(baseSpec),
      warnings: JSON.stringify(autoWarnings),
      createdAt: now,
      updatedAt: now,
    },
  )

  try {
    const messages = buildPlanMessages(digest)
    let rawText = await aiChat(credentials, messages, AI_TIMEOUT_MS)
    let plan: AnalysisPlan
    try {
      plan = parsePlan(parseAiJson(rawText), loaded.rows.length)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      rawText = await aiChat(
        credentials,
        [
          ...messages,
          { role: 'assistant', content: rawText.slice(0, 6000) },
          {
            role: 'user',
            content: `上次输出无法使用：${reason}。请只返回符合系统提示结构的严格 JSON，不要解释。`,
          },
        ],
        AI_TIMEOUT_MS,
      )
      plan = parsePlan(parseAiJson(rawText), loaded.rows.length)
    }
    const questions = generateQuestions(plan, digest, envVarNames)
    run(
      deps.db,
      `UPDATE analysis_sessions SET status = 'ready', plan = @plan, questions = @questions, updated_at = @updatedAt WHERE id = @id`,
      {
        id: sessionId,
        plan: JSON.stringify(plan),
        questions: JSON.stringify(questions),
        updatedAt: Date.now(),
      },
    )
    return publicSession(deps.db, getSession(deps.db, sessionId, userId))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    run(
      deps.db,
      `UPDATE analysis_sessions SET status = 'failed', error = @error, updated_at = @updatedAt WHERE id = @id`,
      { id: sessionId, error: message, updatedAt: Date.now() },
    )
    return publicSession(deps.db, getSession(deps.db, sessionId, userId))
  }
}

/** 保存卡片答案并生成草稿 spec。 */
export function applyAnalysisAnswers(
  deps: RouteDeps,
  session: AnalysisSessionRow,
  rawAnswers: JsonValue,
): PublicAnalysisSession {
  const plan = parseJson<AnalysisPlan | null>(session.plan, null)
  const questions = parseJson<AnalysisQuestion[]>(session.questions, [])
  let baseSpec = parseJson<ToolSpec | null>(session.spec, null)
  if (plan === null || baseSpec === null) {
    throw badRequest('分析还没有完成')
  }
  const environment = one<EnvironmentRow>(
    deps.db,
    'SELECT * FROM environments WHERE id = @id',
    { id: session.environment_id },
  )
  if (environment === undefined) throw notFound('分析绑定的环境不存在')
  const envVars = many<EnvVarRow>(
    deps.db,
    'SELECT name FROM env_vars WHERE environment_id = @id ORDER BY name',
    { id: environment.id },
  )
  const envVarNames = envVars.map((row) => row.name)
  let digestValue: AnalysisDigest | null = null
  try {
    digestValue = JSON.parse(
      decryptString(session.digest, deps.config.masterKey),
    ) as AnalysisDigest
  } catch {
    digestValue = null
  }
  if (digestValue === null) {
    throw badRequest('分析摘要损坏，请重新分析')
  }
  const automaticWarnings: string[] = []
  if (Object.keys(parseJson<Record<string, JsonValue>>(session.answers, {})).length > 0) {
    const exchangeIds = baseSpec.steps.flatMap((step) =>
      step.kind === 'http' && step.sourceExchangeId !== undefined ? [step.sourceExchangeId] : [],
    )
    const { inputs } = loadRecording(deps, session.user_id, session.recording_id, exchangeIds)
    baseSpec = applyAutomaticBindings(buildToolSpec(environment.id, inputs), automaticWarnings)
  }
  const answers = normalizeAnswers(questions, rawAnswers).answers
  const envCreation = ensureAnswerEnvVars(
    deps,
    environment.id,
    digestValue,
    questions,
    answers,
    envVarNames,
  )
  const applied = applyAnswersToSpec(
    baseSpec,
    plan,
    digestValue,
    questions,
    answers,
    [...new Set([...envVarNames, ...envCreation.names])],
  )
  const existingWarnings = parseJson<string[]>(session.warnings, []).filter(
    (warning) =>
      warning.startsWith('自动绑定') ||
      warning.startsWith('已自动绑定') ||
      warning.startsWith('已根据录制创建'),
  )
  const warnings = [
    ...new Set([...existingWarnings, ...automaticWarnings, ...envCreation.warnings, ...applied.warnings]),
  ]
  run(
    deps.db,
    `UPDATE analysis_sessions SET answers = @answers, spec = @spec, warnings = @warnings, updated_at = @updatedAt WHERE id = @id`,
    {
      id: session.id,
      answers: JSON.stringify(answers),
      spec: JSON.stringify(applied.spec),
      warnings: JSON.stringify(warnings),
      updatedAt: Date.now(),
    },
  )
  return publicSession(deps.db, getSession(deps.db, session.id, session.user_id))
}
