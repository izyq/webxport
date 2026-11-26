import {
  ExtractError,
  ResponseTooLargeError,
  RunTimeoutError,
  ScriptError,
  TemplateError,
  ToolRunError,
  UnsupportedUrlError,
  UpstreamHttpError,
  WebxportError,
} from './errors.js'
import { ENCODED_KEY, encodeChain, encodeTransportValue, isEncodedValue } from './codec.js'
import type { StepTrace } from './runner-types.js'
import { extractValue, readJsonPath } from './extract.js'
import { performRequest, type HttpPolicy, type HttpResponseData, type ResolvedHttpRequest } from './http.js'
import { redactText, secretsFromEnv } from './redact.js'
import { runHttpScript, type ScriptEnvWrite } from './scripts.js'
import type { FormFieldSpec, HttpStepSpec, JsonValue, PollStepSpec, ScriptPhase, ToolSpec } from './spec.js'
import { validateInputs } from './spec.js'
import {
  resolveTemplateString,
  resolveTemplateValue,
  type StepTemplateValues,
  type TemplateContext,
} from './template.js'

const STEP_TIMEOUT_MS = 30_000
const RETRY_BASE_DELAY_MS = 300

export interface EngineDeps {
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<void>
}

export function createSystemDeps(): EngineDeps {
  return {
    now: () => Date.now(),
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  }
}

export interface JsonRunOutput {
  readonly kind: 'json'
  readonly value: JsonValue
  readonly truncated: boolean
  readonly bytes: number
}

export interface ArtifactRunOutput {
  readonly kind: 'artifact'
  readonly body: Buffer
  readonly contentType: string
  readonly filename: string
}

export type ToolRunOutput = JsonRunOutput | ArtifactRunOutput

export interface ToolRunSuccess {
  readonly ok: true
  readonly output: ToolRunOutput
  readonly steps: readonly StepTrace[]
  readonly durationMs: number
}

export interface ToolRunFailure {
  readonly ok: false
  readonly error: WebxportError
  readonly steps: readonly StepTrace[]
  readonly durationMs: number
}

export type ToolRunResult = ToolRunSuccess | ToolRunFailure

export interface RunToolOptions {
  readonly spec: ToolSpec
  readonly inputs: JsonValue
  readonly env: Readonly<Record<string, string>>
  readonly policy: HttpPolicy
  readonly deps: EngineDeps
  readonly onEnvWrites?: (writes: readonly ScriptEnvWrite[]) => void | Promise<void>
}

interface StepRuntime {
  readonly spec: HttpStepSpec
  readonly originalRequest: ResolvedHttpRequest
  request: ResolvedHttpRequest
  response: HttpResponseData | null
  extracted: Record<string, JsonValue>
  pendingOutput: Record<string, JsonValue> | null
}

interface ResolvedBody {
  readonly buffer: Buffer
  readonly contentType: string | null
}

/** 展开 JSON body 里的编码包装：先处理内层，再逐层编码回字符串。 */
function encodeJsonBodyValue(value: JsonValue): JsonValue {
  if (isEncodedValue(value)) {
    const inner = value[ENCODED_KEY]
    const decoded = encodeJsonBodyValue(inner.value)
    return encodeChain(decoded, inner.codecs)
  }
  if (Array.isArray(value)) return value.map((item) => encodeJsonBodyValue(item))
  if (value !== null && typeof value === 'object') {
    const result: Record<string, JsonValue> = {}
    for (const [key, child] of Object.entries(value)) {
      result[key] = encodeJsonBodyValue(child)
    }
    return result
  }
  return value
}

function resolveFormBody(body: Extract<NonNullable<HttpStepSpec['request']['body']>, { kind: 'form' }>, context: TemplateContext): ResolvedBody {
  const params = new URLSearchParams()
  const first = body.fields[0]
  if (first !== undefined) {
    if (Array.isArray(first)) {
      for (const [name, value] of body.fields as readonly (readonly [string, string])[]) {
        params.append(name, resolveTemplateString(value, context))
      }
    } else {
      for (const field of body.fields as readonly FormFieldSpec[]) {
        const resolved = resolveTemplateValue(field.value, context)
        params.append(field.name, encodeTransportValue(resolved, field.codecs))
      }
    }
  }
  return {
    buffer: Buffer.from(params.toString(), 'utf8'),
    contentType: 'application/x-www-form-urlencoded',
  }
}

function resolveBody(step: HttpStepSpec, context: TemplateContext): ResolvedBody | null {
  const body = step.request.body
  if (body === null) return null
  if (body.kind === 'json') {
    const resolved = resolveTemplateValue(body.value, context)
    const encoded = encodeJsonBodyValue(resolved)
    return { buffer: Buffer.from(JSON.stringify(encoded), 'utf8'), contentType: 'application/json' }
  }
  if (body.kind === 'form') {
    return resolveFormBody(body, context)
  }
  if (body.kind === 'encoded') {
    const resolved = resolveTemplateValue(body.value, context)
    const encoded = encodeChain(resolved, body.codecs)
    return { buffer: Buffer.from(encoded, 'utf8'), contentType: body.contentType }
  }
  return { buffer: Buffer.from(body.base64, 'base64'), contentType: body.contentType }
}

function resolveUrl(urlSpec: HttpStepSpec['request']['url'], context: TemplateContext): string {
  if (typeof urlSpec === 'string') {
    return resolveTemplateString(urlSpec, context)
  }
  const base = resolveTemplateString(urlSpec.base, context)
  const query: string[] = []
  for (const param of urlSpec.query) {
    const name = resolveTemplateString(param.name, context)
    const value = resolveTemplateValue(param.value, context)
    const encoded = encodeTransportValue(value, param.codecs)
    query.push(`${encodeURIComponent(name)}=${encodeURIComponent(encoded)}`)
  }
  const hash = urlSpec.hash === undefined ? '' : `#${resolveTemplateString(urlSpec.hash, context)}`
  return `${base}${query.length === 0 ? '' : `?${query.join('&')}`}${hash}`
}

function hasHeader(headers: readonly (readonly [string, string])[], name: string): boolean {
  return headers.some(([headerName]) => headerName.toLowerCase() === name.toLowerCase())
}

function resolveRequest(step: HttpStepSpec, context: TemplateContext, timeoutMs: number): ResolvedHttpRequest {
  const url = resolveUrl(step.request.url, context)
  if (!/^https?:\/\//i.test(url)) {
    throw new TemplateError(`步骤 ${step.id} 解析后的 URL 不是 http(s) 地址：${url}`)
  }
  if (/[\r\n]/.test(url)) {
    throw new TemplateError(`步骤 ${step.id} 解析后的 URL 含有换行符`)
  }
  const headers: [string, string][] = step.request.headers.map(([name, value]) => {
    const resolved = resolveTemplateString(value, context)
    if (/[\r\n]/.test(resolved)) {
      throw new TemplateError(`步骤 ${step.id} 的请求头 ${name} 解析后含有换行符`)
    }
    return [name, resolved]
  })
  const body = resolveBody(step, context)
  if (body !== null && body.contentType !== null && !hasHeader(headers, 'content-type')) {
    headers.push(['Content-Type', body.contentType])
  }
  return {
    method: step.request.method.toUpperCase(),
    url,
    headers,
    body: body === null ? null : body.buffer,
    timeoutMs,
  }
}

function isAcceptedStatus(status: number, acceptStatus: readonly number[] | undefined): boolean {
  if (acceptStatus === undefined) return status >= 200 && status < 300
  return acceptStatus.includes(status)
}

function responseExcerpt(response: HttpResponseData, secrets: readonly string[]): string {
  const raw = response.body.subarray(0, 2000).toString('utf8')
  const compact = raw.replace(/\s+/g, ' ').trim()
  return redactText(compact.length > 300 ? `${compact.slice(0, 300)}…` : compact, secrets)
}

function jsonEquals(left: JsonValue, right: JsonValue): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false
    return left.every((item, index) => jsonEquals(item, right[index] ?? null))
  }
  if (
    left !== null &&
    right !== null &&
    typeof left === 'object' &&
    !Array.isArray(left) &&
    typeof right === 'object' &&
    !Array.isArray(right)
  ) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every(
      (key) => Object.hasOwn(right, key) && jsonEquals(left[key] ?? null, right[key] ?? null),
    )
  }
  return false
}

function errorToWebxport(error: unknown, stepId: string | null): WebxportError {
  if (error instanceof WebxportError) return error
  return new ToolRunError(stepId, error instanceof Error ? error.message : String(error), error)
}

async function requestWithRetry(
  prepare: () => Promise<{ request: ResolvedHttpRequest; output: Record<string, JsonValue> }>,
  onSend: (request: ResolvedHttpRequest) => void,
  policy: HttpPolicy,
  deps: EngineDeps,
  deadline: number,
): Promise<{ request: ResolvedHttpRequest; response: HttpResponseData; preOutput: Record<string, JsonValue> }> {
  for (let attempt = 1; ; attempt += 1) {
    let retry = false
    try {
      const { request, output } = await prepare()
      retry = attempt < 3 && (request.method === 'GET' || request.method === 'HEAD')
      onSend(request)
      const response = await performRequest(request, policy)
      if (response.status < 500 || !retry) return { request, response, preOutput: output }
    } catch (error) {
      if (
        !retry ||
        error instanceof ScriptError ||
        error instanceof RunTimeoutError ||
        error instanceof UpstreamHttpError ||
        error instanceof ExtractError ||
        error instanceof UnsupportedUrlError ||
        error instanceof ResponseTooLargeError
      ) {
        throw error
      }
    }
    const remaining = deadline - deps.now()
    if (remaining > 0) await deps.sleep(Math.min(RETRY_BASE_DELAY_MS * attempt, remaining))
  }
}

function runExtractors(
  step: HttpStepSpec,
  response: HttpResponseData,
  scriptOutput: Readonly<Record<string, JsonValue>>,
): Record<string, JsonValue> {
  const extracted: Record<string, JsonValue> = {}
  for (const [name, extractor] of Object.entries(step.extract)) {
    if (!Object.hasOwn(scriptOutput, name)) {
      extracted[name] = extractValue(extractor, response, step.id, name)
    }
  }
  return { ...extracted, ...scriptOutput }
}

function toStepTemplateValues(
  status: number,
  extracted: Readonly<Record<string, JsonValue>>,
): StepTemplateValues {
  return { status, ...extracted }
}

interface StepExecution {
  readonly options: RunToolOptions
  readonly context: TemplateContext & {
    readonly env: Record<string, string>
    readonly steps: Record<string, StepTemplateValues>
  }
  readonly deadline: number
  readonly secrets: Set<string>
  readonly logs: string[]
}

async function runStepScript(
  step: HttpStepSpec,
  phase: ScriptPhase,
  request: ResolvedHttpRequest,
  response: HttpResponseData | null,
  execution: StepExecution,
  polling = false,
) {
  const code = step.scripts?.[phase]?.code
  if (code === undefined) return { request, output: {} }
  const { options, context, deadline, logs, secrets } = execution
  const result = await runHttpScript({
    stepId: step.id, phase, code, request, response, context, deadline, logs,
    policy: options.policy, now: options.deps.now,
  })
  if (polling && !/^(GET|HEAD)$/.test(result.request.method)) {
    throw new ScriptError(step.id, phase, '轮询请求的 method 必须是 GET 或 HEAD')
  }
  if (result.envWrites.length > 0) {
    for (const { value } of result.envWrites) secrets.add(value)
    try {
      await options.onEnvWrites?.(result.envWrites)
    } catch (error) {
      throw new ScriptError(step.id, phase, '写回环境变量失败', error)
    }
    for (const { name, value } of result.envWrites) context.env[name] = value
    if (options.deps.now() >= deadline) {
      throw new RunTimeoutError(step.id, '写回环境变量后工具执行时间已用完')
    }
  }
  return result
}

async function sendStep(
  step: HttpStepSpec,
  originalRequest: ResolvedHttpRequest,
  execution: StepExecution,
  polling: boolean,
  onSend: (request: ResolvedHttpRequest) => void,
) {
  const { options, deadline } = execution
  return requestWithRetry(async () => {
    if (options.deps.now() >= deadline) {
      throw new RunTimeoutError(step.id, '工具执行时间已用完')
    }
    const { request, output } = await runStepScript(step, 'pre', originalRequest, null, execution, polling)
    const remaining = deadline - options.deps.now()
    if (remaining <= 0) throw new RunTimeoutError(step.id, '工具执行时间已用完')
    return {
      request: {
        ...request,
        timeoutMs: Math.max(1, Math.min(STEP_TIMEOUT_MS, Math.ceil(remaining))),
        ...(step.scripts?.post === undefined ? {} : { allowInvalidJson: true }),
      },
      output,
    }
  }, onSend, options.policy, options.deps, deadline)
}

function evaluateCondition(
  response: HttpResponseData,
  condition: { readonly path: string; readonly equals: JsonValue },
  stepId: string,
): boolean {
  if (response.bodyKind !== 'json') {
    throw new ExtractError(
      `轮询步骤 ${stepId} 需要 JSON 响应，实际 content-type 是 ${response.headers['content-type'] ?? '(空)'}`,
    )
  }
  const matches = readJsonPath(response.json ?? null, condition.path)
  if (matches.length === 0) {
    throw new ExtractError(`轮询步骤 ${stepId} 的条件 ${condition.path} 没有匹配到任何值`)
  }
  return matches.some((value) => jsonEquals(value, condition.equals))
}

function truncateJsonOutput(
  value: JsonValue,
  maxBytes: number,
): { readonly value: JsonValue; readonly truncated: boolean; readonly bytes: number } {
  const serialized = JSON.stringify(value)
  const bytes = Buffer.byteLength(serialized, 'utf8')
  if (bytes <= maxBytes) {
    return { value, truncated: false, bytes }
  }
  if (Array.isArray(value)) {
    const items: JsonValue[] = []
    let size = 2
    for (const item of value) {
      const itemSize = Buffer.byteLength(JSON.stringify(item) ?? 'null', 'utf8') + (items.length > 0 ? 1 : 0)
      if (size + itemSize > maxBytes) break
      items.push(item)
      size += itemSize
    }
    return {
      value: {
        truncated: true,
        totalItems: value.length,
        items,
        hint: '结果超过输出上限，已截断；请收窄查询条件或改用文件输出',
      },
      truncated: true,
      bytes,
    }
  }
  if (typeof value === 'string') {
    return {
      value: {
        truncated: true,
        preview: value.slice(0, maxBytes),
        hint: '结果超过输出上限，已截断；请收窄查询条件或改用文件输出',
      },
      truncated: true,
      bytes,
    }
  }
  return {
    value: {
      truncated: true,
      preview: serialized.slice(0, maxBytes),
      hint: '结果超过输出上限，已截断；请收窄查询条件或改用文件输出',
    },
    truncated: true,
    bytes,
  }
}

function safeFilename(name: string): string {
  const cleaned = name.replace(/[/\\\u0000-\u001f]/g, '_').trim().slice(0, 128)
  return cleaned.length > 0 ? cleaned : 'result'
}

function filenameFromDisposition(header: string | undefined): string | null {
  if (header === undefined) return null
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (utf8?.[1] !== undefined) {
    try {
      return decodeURIComponent(utf8[1])
    } catch {
      return utf8[1]
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header)
  return plain?.[1] ?? null
}

function extensionFor(contentType: string): string {
  const lower = contentType.toLowerCase()
  if (lower.includes('json')) return '.json'
  if (lower.includes('csv')) return '.csv'
  if (lower.includes('pdf')) return '.pdf'
  if (lower.includes('zip')) return '.zip'
  if (lower.includes('xml')) return '.xml'
  if (lower.startsWith('text/')) return '.txt'
  return '.bin'
}

function buildOutput(spec: ToolSpec, runtime: StepRuntime): ToolRunOutput {
  const response = runtime.response
  if (response === null) {
    throw new ToolRunError(runtime.spec.id, `输出步骤 ${runtime.spec.id} 没有响应`, undefined)
  }
  if (spec.output.kind === 'json') {
    if (response.bodyKind !== 'json') {
      throw new ExtractError(
        `输出步骤 ${runtime.spec.id} 的响应不是 JSON，content-type 为 ${response.headers['content-type'] ?? '(空)'}`,
      )
    }
    const matches = readJsonPath(response.json ?? null, spec.output.jsonPath)
    if (matches.length === 0) {
      throw new ExtractError(`输出 JSONPath ${spec.output.jsonPath} 没有匹配到任何值`)
    }
    const value: JsonValue = matches.length === 1 ? (matches[0] ?? null) : matches
    return { kind: 'json', ...truncateJsonOutput(value, spec.output.maxBytes) }
  }
  const contentType = response.headers['content-type'] ?? 'application/octet-stream'
  const dispositionName = filenameFromDisposition(response.headers['content-disposition'])
  const suggested = spec.output.filename ?? dispositionName
  const filename = safeFilename(
    suggested === null
      ? `result${extensionFor(contentType)}`
      : suggested.includes('.')
        ? suggested
        : `${suggested}${extensionFor(contentType)}`,
  )
  return { kind: 'artifact', body: response.body, contentType, filename }
}

function traceForHttp(
  step: HttpStepSpec,
  request: ResolvedHttpRequest | null,
  response: HttpResponseData | null,
  extracted: Readonly<Record<string, JsonValue>>,
  durationMs: number,
  error: string | null,
  scriptLogs: readonly string[],
): StepTrace {
  return {
    stepId: step.id,
    kind: 'http',
    method: request?.method ?? step.request.method.toUpperCase(),
    url: request?.url ?? null,
    status: response?.status ?? null,
    durationMs,
    responseBytes: response?.body.length ?? 0,
    extracted,
    pollAttempts: null,
    error,
    ...(scriptLogs.length === 0 ? {} : { scriptLogs }),
  }
}

/**
 * 执行一个完整的 Tool Spec。
 * 预期内的失败（上游错误、抽取失败、超时）通过返回值表达，并带回已执行的步骤轨迹；
 * 只有编程错误才会抛异常。
 */
export async function executeTool(options: RunToolOptions): Promise<ToolRunResult> {
  const startedAt = options.deps.now()
  const secrets = new Set(secretsFromEnv(options.env))
  const traces: StepTrace[] = []
  const deadline = startedAt + options.spec.timeoutMs
  let inputs: Record<string, JsonValue>

  try {
    inputs = validateInputs(options.spec.inputSchema, options.inputs)
  } catch (error) {
    return {
      ok: false,
      error: errorToWebxport(error, null),
      steps: traces,
      durationMs: options.deps.now() - startedAt,
    }
  }

  const stepValues: Record<string, StepTemplateValues> = {}
  const context: StepExecution['context'] = {
    inputs,
    env: Object.assign(Object.create(null) as Record<string, string>, options.env),
    steps: stepValues,
  }
  const runtimes = new Map<string, StepRuntime>()
  const pollSources = new Set(options.spec.steps.flatMap((step) => step.kind === 'poll' ? [step.sourceStepId] : []))

  for (const step of options.spec.steps) {
    if (options.deps.now() >= deadline) {
      return {
        ok: false,
        error: new RunTimeoutError(step.id, `工具执行超过 ${options.spec.timeoutMs}ms`),
        steps: traces,
        durationMs: options.deps.now() - startedAt,
      }
    }

    if (step.kind === 'http') {
      let sent: ResolvedHttpRequest | null = null
      let response: HttpResponseData | null = null
      const stepStartedAt = options.deps.now()
      const logs: string[] = []
      const execution = { options, context, deadline, secrets, logs }
      const polling = pollSources.has(step.id)
      const deferScripts = polling && step.scripts !== undefined
      try {
        const originalRequest = resolveRequest(step, context, STEP_TIMEOUT_MS)
        const attempt = await sendStep(step, originalRequest, execution, polling, (request) => {
          sent = request
        })
        const { request } = attempt
        response = attempt.response
        const post = deferScripts ? null : await runStepScript(step, 'post', request, response, execution)
        if (!isAcceptedStatus(response.status, step.acceptStatus)) {
          throw new UpstreamHttpError(
            step.id,
            response.status,
            responseExcerpt(response, [...secrets]),
          )
        }
        const extracted = deferScripts ? {} : runExtractors(step, response, { ...attempt.preOutput, ...post?.output })
        if (!deferScripts) stepValues[step.id] = toStepTemplateValues(response.status, extracted)
        runtimes.set(step.id, {
          spec: step, originalRequest, request, response, extracted,
          pendingOutput: deferScripts ? attempt.preOutput : null,
        })
        traces.push(
          traceForHttp(step, request, response, extracted, options.deps.now() - stepStartedAt, null, logs),
        )
      } catch (error) {
        const failure = errorToWebxport(error, step.id)
        traces.push(
          traceForHttp(
            step,
            sent,
            response,
            {},
            options.deps.now() - stepStartedAt,
            failure.message,
            logs,
          ),
        )
        return {
          ok: false,
          error: failure,
          steps: traces,
          durationMs: options.deps.now() - startedAt,
        }
      }
      continue
    }

    const pollStartedAt = options.deps.now()
    const source = runtimes.get(step.sourceStepId)
    if (source === undefined) {
      return {
        ok: false,
        error: new ToolRunError(step.id, `轮询源步骤 ${step.sourceStepId} 尚未执行`, undefined),
        steps: traces,
        durationMs: options.deps.now() - startedAt,
      }
    }
    const logs: string[] = []
    const pollResult = await runPoll(step, source, { options, context, deadline, secrets, logs })
    traces.push({
      stepId: step.id,
      kind: 'poll',
      method: source.request.method,
      url: source.request.url,
      status: pollResult.status,
      durationMs: options.deps.now() - pollStartedAt,
      responseBytes: pollResult.responseBytes,
      extracted: pollResult.error === null ? source.extracted : {},
      pollAttempts: pollResult.attempts,
      error: pollResult.error?.message ?? null,
      ...(logs.length === 0 ? {} : { scriptLogs: logs }),
    })
    if (pollResult.error !== null) {
      return { ok: false, error: pollResult.error, steps: traces, durationMs: options.deps.now() - startedAt }
    }
  }

  try {
    const runtime = runtimes.get(options.spec.output.fromStep)
    if (runtime === undefined) {
      throw new ToolRunError(null, `输出步骤 ${options.spec.output.fromStep} 没有执行`, undefined)
    }
    const output = buildOutput(options.spec, runtime)
    return {
      ok: true,
      output,
      steps: traces,
      durationMs: options.deps.now() - startedAt,
    }
  } catch (error) {
    const failure = errorToWebxport(error, options.spec.output.fromStep)
    return {
      ok: false,
      error: failure,
      steps: traces,
      durationMs: options.deps.now() - startedAt,
    }
  }
}

interface PollResult {
  readonly error: WebxportError | null
  readonly attempts: number
  readonly status: number | null
  readonly responseBytes: number
}

async function runPoll(
  step: PollStepSpec,
  source: StepRuntime,
  execution: StepExecution,
): Promise<PollResult> {
  const { options, context, secrets } = execution
  const deadline = Math.min(execution.deadline, options.deps.now() + step.timeoutMs)
  const pollExecution = { ...execution, deadline }
  let attempts = 0
  let lastResponse: HttpResponseData | null = null
  let initial = source.pendingOutput !== null && source.response !== null
    ? { response: source.response, preOutput: source.pendingOutput }
    : null
  source.pendingOutput = null
  const result = (error: WebxportError | null): PollResult => ({
    error,
    attempts,
    status: lastResponse?.status ?? null,
    responseBytes: lastResponse?.body.length ?? 0,
  })

  try {
    for (;;) {
      if (options.deps.now() >= deadline) {
        throw new RunTimeoutError(step.id, `轮询步骤 ${step.id} 在 ${step.timeoutMs}ms 内未满足条件`)
      }
      let candidate = initial
      initial = null
      if (candidate === null) {
        attempts += 1
        candidate = await sendStep(source.spec, source.originalRequest, pollExecution, true, (request) => {
          source.request = request
        })
      }
      const { response, preOutput } = candidate
      lastResponse = response
      if (!isAcceptedStatus(response.status, source.spec.acceptStatus)) {
        throw new UpstreamHttpError(source.spec.id, response.status, responseExcerpt(response, [...secrets]))
      }
      if (step.failIf !== undefined && evaluateCondition(response, step.failIf, step.id)) {
        throw new ToolRunError(step.id, `轮询步骤 ${step.id} 命中失败条件 ${step.failIf.path}`, undefined)
      }
      if (evaluateCondition(response, step.until, step.id)) {
        const post = await runStepScript(source.spec, 'post', source.request, response, pollExecution)
        const extracted = runExtractors(source.spec, response, { ...preOutput, ...post.output })
        source.response = response
        source.extracted = extracted
        context.steps[source.spec.id] = toStepTemplateValues(response.status, extracted)
        return result(null)
      }
      const remaining = deadline - options.deps.now()
      if (remaining > 0) await options.deps.sleep(Math.min(step.intervalMs, remaining))
    }
  } catch (error) {
    return result(errorToWebxport(error, step.id))
  }
}

/** 从 Content-Disposition 推导文件名，供编辑器预览时复用。 */
export function suggestArtifactFilename(contentDisposition: string | undefined): string | null {
  return filenameFromDisposition(contentDisposition)
}

/** 判断响应状态是否被接受，供测试和编辑器复用。 */
export function isAcceptedHttpStatus(
  status: number,
  acceptStatus: readonly number[] | undefined,
): boolean {
  return isAcceptedStatus(status, acceptStatus)
}
