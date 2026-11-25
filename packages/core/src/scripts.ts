import { validateHeaderName, validateHeaderValue } from 'node:http'
import { performance } from 'node:perf_hooks'
import { Worker } from 'node:worker_threads'
import { ScriptError } from './errors.js'
import { isTextHttpBody, performRequest, type HttpPolicy, type HttpResponseData, type ResolvedHttpRequest } from './http.js'
import { redactText } from './redact.js'
import { isSupportedHttpMethod, MAX_SCRIPT_CODE_BYTES, type JsonValue, type ScriptPhase } from './spec.js'
import type { TemplateContext } from './template.js'

const SCRIPT_TIMEOUT_MS = 10_000
const MAX_SCRIPT_OUTPUT_BYTES = 1024 * 1024
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as FunctionConstructor

export interface ScriptEnvWrite {
  readonly name: string
  readonly value: string
}

function scriptSource(code: string): string {
  return '(async function () {\n"use strict";\n' + code + '\n})'
}

/** 编译脚本文本供 AI 生成接口检查语法。 */
export function checkScriptSyntax(code: string): void {
  if (Buffer.byteLength(code, 'utf8') > MAX_SCRIPT_CODE_BYTES) throw new Error('脚本代码超过 64 KB')
  new AsyncFunction('"use strict";\n' + code)
}

function headerPairs(headers: unknown): [string, string][] {
  if (headers === null || typeof headers !== 'object') {
    throw new Error('请求头必须是键值对数组或对象')
  }
  const pairs: unknown[] = Array.isArray(headers) ? headers : Object.entries(headers)
  return pairs.map((pair) => {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
      throw new Error('请求头的名称和值必须是字符串')
    }
    const [name, value] = pair as [string, string]
    validateHeaderName(name)
    validateHeaderValue(name, value)
    return [name, value]
  })
}

function checkedScriptRequest(
  method: unknown,
  url: unknown,
  headers: unknown,
  body: Buffer | null,
  timeoutMs: number,
): ResolvedHttpRequest {
  if (typeof method !== 'string' || !isSupportedHttpMethod(method.toUpperCase())) {
    throw new Error('脚本请求的 method 不受支持')
  }
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || /[\r\n]/.test(url) || !URL.canParse(url)) {
    throw new Error('脚本请求的 URL 必须是合法的 http(s) 地址且不能含有换行符')
  }
  return { method: method.toUpperCase(), url, headers: headerPairs(headers), body, timeoutMs }
}

function toFetchResponse(response: HttpResponseData) {
  return {
    status: response.status,
    headers: response.headers,
    body: response.bodyKind === 'binary' ? null : response.body.toString('utf8'),
  }
}

function toScriptResponse(response: HttpResponseData) {
  const result = toFetchResponse(response)
  let data = response.json
  if (response.bodyKind === 'text' && result.body !== null) {
    try {
      data = JSON.parse(result.body) as JsonValue
    } catch {
      // 无法解析为 JSON 的文本仍可通过 body 和 text() 读取。
    }
  }
  return { ...result, data }
}

interface ScriptRequestResult {
  readonly method: unknown
  readonly url: unknown
  readonly headers: unknown
  readonly body: unknown
  readonly bodyChanged: boolean
}

type WorkerMessage =
  | { type: 'now' }
  | { type: 'log'; lines: string[] }
  | ({ type: 'envWrite' } & ScriptEnvWrite)
  | { type: 'fetch'; id: number; url: unknown; options: { method?: unknown; headers?: unknown; body?: unknown } }
  | { type: 'fail'; message: string }
  | { type: 'done'; output: Record<string, JsonValue>; request: ScriptRequestResult | null }

interface RunHttpScriptOptions {
  readonly stepId: string
  readonly phase: ScriptPhase
  readonly code: string
  readonly request: ResolvedHttpRequest
  readonly response: HttpResponseData | null
  readonly context: TemplateContext
  readonly policy: HttpPolicy
  readonly now: () => number
  readonly deadline: number
  readonly logs: string[]
}

interface HttpScriptResult {
  readonly request: ResolvedHttpRequest
  readonly output: Record<string, JsonValue>
  readonly envWrites: readonly ScriptEnvWrite[]
}

export async function runHttpScript(options: RunHttpScriptOptions): Promise<HttpScriptResult> {
  const { stepId, phase, code, request, response, context, now, deadline } = options
  const timeoutMs = Math.min(SCRIPT_TIMEOUT_MS, deadline - now())
  const wallDeadline = performance.now() + timeoutMs
  if (timeoutMs <= 0) throw new ScriptError(stepId, phase, '工具执行时间已用完')
  try {
    checkScriptSyntax(code)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ScriptError(stepId, phase, error instanceof SyntaxError ? `脚本语法错误：${message}` : message)
  }
  const contentType = request.headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? ''
  const body = request.body !== null && isTextHttpBody(request.body, contentType) ? request.body.toString('utf8') : null
  const clock = new SharedArrayBuffer(16)
  const secrets = new Set(Object.values(context.env))
  const writes = new Map<string, string>()
  const logs: string[] = []
  const cancellation = new AbortController()

  try {
    const worker = new Worker(new URL('./script-worker.cjs', import.meta.url), {
      // 让 import 的拒绝回调在 vm 中生成异常，避免把宿主异常对象传给脚本。
      execArgv: ['--experimental-vm-modules'],
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 512 },
      workerData: {
        clock,
        source: scriptSource(code),
        phase,
        seed: { ...context, request: { method: request.method, url: request.url, headers: request.headers, body }, response: response === null ? null : toScriptResponse(response) },
        maxOutputBytes: MAX_SCRIPT_OUTPUT_BYTES,
      },
    })
    const remaining = (): number => Math.floor(Math.min(wallDeadline - performance.now(), deadline - now()))
    const done = await new Promise<Extract<WorkerMessage, { type: 'done' }>>((resolve, reject) => {
      let settled = false
      const finish = (complete: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        cancellation.abort()
        void worker.terminate().then(complete, reject)
      }
      const expire = (): void => finish(() => reject(new Error(`脚本超时（${timeoutMs}ms）`)))
      const timer = setTimeout(expire, Math.max(0, remaining()))

      const sendFetchResult = async (message: Extract<WorkerMessage, { type: 'fetch' }>): Promise<void> => {
        const { id, url, options: init } = message
        let reply: string
        try {
          const time = remaining()
          if (time <= 0) {
            expire()
            return
          }
          if (init.body !== undefined && typeof init.body !== 'string') {
            throw new Error('ctx.fetch 的 body 必须是字符串')
          }
          const fetchRequest = checkedScriptRequest(
            init.method ?? 'GET',
            url,
            init.headers ?? [],
            init.body === undefined ? null : Buffer.from(init.body, 'utf8'),
            time,
          )
          const result = await performRequest({ ...fetchRequest, allowInvalidJson: true }, options.policy, cancellation.signal)
          const value = { ...toFetchResponse(result), ok: result.status >= 200 && result.status < 300 }
          reply = JSON.stringify({ id, value })
        } catch (error) {
          reply = JSON.stringify({ id, error: error instanceof Error ? error.message : String(error) })
        }
        if (!settled) worker.postMessage(reply)
      }

      worker.on('message', (message: WorkerMessage) => {
        if (settled) return
        switch (message.type) {
          case 'now': {
            const flag = new Int32Array(clock, 0, 1)
            new Float64Array(clock, 8, 1)[0] = now()
            Atomics.store(flag, 0, 1)
            Atomics.notify(flag, 0)
            break
          }
          case 'log':
            logs.push(...message.lines)
            break
          case 'envWrite':
            writes.set(message.name, message.value)
            secrets.add(message.value)
            break
          case 'fetch':
            void sendFetchResult(message)
            break
          case 'fail':
            finish(() => reject(new Error(message.message)))
            break
          case 'done':
            if (remaining() <= 0) expire()
            else finish(() => resolve(message))
            break
        }
      })
      worker.once('error', (error) => finish(() => reject(error)))
      worker.once('exit', (code) => finish(() => reject(new Error(`脚本 Worker 提前退出（${code}）`))))
    })

    let nextRequest = request
    if (done.request !== null) {
      const changed = done.request
      if (changed.bodyChanged && changed.body !== null && typeof changed.body !== 'string') {
        throw new Error('脚本请求的 body 必须是字符串或 null')
      }
      const nextBody = !changed.bodyChanged ? request.body : typeof changed.body === 'string' ? Buffer.from(changed.body, 'utf8') : null
      nextRequest = checkedScriptRequest(changed.method, changed.url, changed.headers, nextBody, request.timeoutMs)
    }
    return {
      request: nextRequest,
      output: done.output,
      envWrites: [...writes].map(([name, value]) => ({ name, value })),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ScriptError(stepId, phase, redactText(message, [...secrets]), error)
  } finally {
    options.logs.push(...logs.map((line) => redactText(line, [...secrets])))
  }
}
