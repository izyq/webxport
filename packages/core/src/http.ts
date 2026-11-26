import { Agent, fetch, type Dispatcher } from 'undici'
import {
  ResponseTooLargeError,
  RunTimeoutError,
  ToolRunError,
  UnsupportedUrlError,
  WebxportError,
} from './errors.js'
import type { JsonValue } from './spec.js'

export interface HttpPolicy {
  readonly maxRedirects: number
  readonly maxResponseBytes: number
}

export interface ResolvedHttpRequest {
  readonly method: string
  readonly url: string
  readonly headers: readonly (readonly [string, string])[]
  readonly body: Buffer | null
  readonly timeoutMs: number
  readonly allowInvalidJson?: boolean
}

export interface HttpResponseData {
  readonly url: string
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: Buffer
  readonly bodyKind: 'json' | 'text' | 'binary'
  readonly json: JsonValue | null
}

const HOP_BY_HOP_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'accept-encoding',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
])

function findWebxportError(error: unknown): WebxportError | null {
  let current: unknown = error
  const seen = new Set<unknown>()
  for (let depth = 0; depth < 6; depth += 1) {
    if (current === null || typeof current !== 'object' || seen.has(current)) return null
    seen.add(current)
    if (current instanceof WebxportError) return current
    current = (current as { cause?: unknown }).cause
  }
  return null
}

function describeFetchCause(error: unknown): string {
  let current: unknown = error
  const seen = new Set<unknown>()
  let detail = ''
  for (let depth = 0; depth < 6; depth += 1) {
    if (current === null || typeof current !== 'object' || seen.has(current)) break
    seen.add(current)
    const code = (current as { code?: unknown }).code
    const message = (current as { message?: unknown }).message
    if (typeof code === 'string' && typeof message === 'string' && message !== '') {
      detail = `${code}: ${message}`
    }
    current = (current as { cause?: unknown }).cause
  }
  return detail
}

function assertHttpUrl(url: string): void {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch (error) {
    throw new ToolRunError(null, `请求地址不是合法 URL：${url}`, error)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UnsupportedUrlError(url, `只允许 http/https 协议，当前是 ${parsed.protocol}`)
  }
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

type FetchResponse = Awaited<ReturnType<typeof fetch>>

function headersToRecord(headers: FetchResponse['headers']): Record<string, string> {
  const record: Record<string, string> = {}
  headers.forEach((value, name) => {
    const key = name.toLowerCase()
    const existing = record[key]
    record[key] = existing === undefined ? value : `${existing}, ${value}`
  })
  return record
}

async function readLimitedBody(response: FetchResponse, limitBytes: number): Promise<Buffer> {
  const body = response.body
  if (body === null) return Buffer.alloc(0)
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value === undefined) continue
    total += value.byteLength
    if (total > limitBytes) {
      await reader.cancel()
      throw new ResponseTooLargeError(response.url, limitBytes)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
}

function looksLikeText(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 1024)
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0) return false
  }
  return true
}

export function isTextHttpBody(buffer: Buffer, contentType: string): boolean {
  const lower = contentType.toLowerCase()
  return (
    lower.includes('json') ||
    lower.startsWith('text/') ||
    lower.includes('application/xml') ||
    lower.includes('application/x-www-form-urlencoded') ||
    lower.includes('application/javascript') ||
    (lower === '' && looksLikeText(buffer))
  )
}

function parseBody(
  buffer: Buffer,
  contentType: string,
  url: string,
  allowInvalidJson: boolean,
): Pick<HttpResponseData, 'bodyKind' | 'json'> {
  const lower = contentType.toLowerCase()
  if (lower.includes('json')) {
    if (buffer.length === 0) return { bodyKind: 'json', json: null }
    try {
      return { bodyKind: 'json', json: JSON.parse(buffer.toString('utf8')) as JsonValue }
    } catch (error) {
      if (allowInvalidJson) return { bodyKind: 'text', json: null }
      const excerpt = buffer.toString('utf8').slice(0, 300)
      throw new ToolRunError(null, `响应声明为 JSON 但解析失败（${url}）：${excerpt}`, error)
    }
  }
  return { bodyKind: isTextHttpBody(buffer, contentType) ? 'text' : 'binary', json: null }
}

function buildRedirectRequest(
  current: { method: string; url: string; headers: [string, string][]; body: Buffer | null },
  status: number,
  location: string,
): { method: string; url: string; headers: [string, string][]; body: Buffer | null } {
  const nextUrl = new URL(location, current.url).toString()
  const method = current.method.toUpperCase()
  const mustSwitchToGet =
    status === 303 || ((status === 301 || status === 302) && method === 'POST')
  if (!mustSwitchToGet) {
    return { method: current.method, url: nextUrl, headers: current.headers, body: current.body }
  }
  const headers = current.headers.filter(([name]) => {
    const lower = name.toLowerCase()
    return lower !== 'content-type' && lower !== 'content-length'
  })
  return { method: 'GET', url: nextUrl, headers, body: null }
}

/**
 * 按环境策略执行一次 HTTP 请求（含重定向跟随），不做业务层重试。
 * 白名单和私网限制已取消，仅保留 http/https 协议校验和响应大小限制。
 */
export async function performRequest(
  request: ResolvedHttpRequest,
  policy: HttpPolicy,
  cancellation?: AbortSignal,
): Promise<HttpResponseData> {
  const agent = new Agent()
  const timeout = AbortSignal.timeout(request.timeoutMs)
  const signal = cancellation === undefined ? timeout : AbortSignal.any([timeout, cancellation])
  try {
    let current: {
      method: string
      url: string
      headers: [string, string][]
      body: Buffer | null
    } = {
      method: request.method.toUpperCase(),
      url: request.url,
      headers: request.headers.map(([name, value]): [string, string] => [name, value]),
      body: request.body,
    }
    let redirects = 0

    for (;;) {
      assertHttpUrl(current.url)
      const headers = current.headers
        .filter(([name]) => !HOP_BY_HOP_HEADERS.has(name.toLowerCase()))
        .map(([name, value]): [string, string] => [name, value])

      const hasBody = current.body !== null && current.body.length > 0
      const init = {
        method: current.method,
        headers,
        redirect: 'manual' as const,
        signal,
        dispatcher: agent as Dispatcher,
        ...(hasBody ? { body: new Uint8Array(current.body as Buffer) } : {}),
      }

      let response: FetchResponse
      try {
        response = await fetch(current.url, init)
      } catch (error) {
        const blocked = findWebxportError(error)
        if (blocked !== null) throw blocked
        if (signal.aborted) {
          throw new RunTimeoutError(null, `请求超时（${request.timeoutMs}ms）：${current.url}`)
        }
        const detail = describeFetchCause(error)
        throw new ToolRunError(
          null,
          `请求失败：${current.method} ${current.url}${detail === '' ? '' : `（${detail}）`}`,
          error,
        )
      }

      const location = response.headers.get('location')
      if (isRedirectStatus(response.status) && location !== null) {
        await response.body?.cancel()
        redirects += 1
        if (redirects > policy.maxRedirects) {
          throw new ToolRunError(
            null,
            `重定向超过 ${policy.maxRedirects} 次：${request.url}`,
            undefined,
          )
        }
        current = buildRedirectRequest(current, response.status, location)
        continue
      }

      const buffer = await readLimitedBody(response, policy.maxResponseBytes)
      const headersRecord = headersToRecord(response.headers)
      const contentType = headersRecord['content-type'] ?? ''
      const parsed = parseBody(buffer, contentType, current.url, request.allowInvalidJson === true)

      return {
        url: current.url,
        status: response.status,
        headers: headersRecord,
        body: buffer,
        bodyKind: parsed.bodyKind,
        json: parsed.json,
      }
    }
  } catch (error) {
    if (timeout.aborted && !(error instanceof WebxportError)) {
      throw new RunTimeoutError(null, `请求超时（${request.timeoutMs}ms）：${request.url}`)
    }
    throw error
  } finally {
    // 每次请求使用独立 Agent，直接销毁，避免等待 keep-alive 连接自然关闭
    agent.destroy()
  }
}
