import { BlockList, isIP } from 'node:net'
import { lookup as dnsLookup } from 'node:dns'
import { Agent, fetch, type Dispatcher } from 'undici'
import {
  EgressBlockedError,
  ResponseTooLargeError,
  RunTimeoutError,
  ToolRunError,
  WebxportError,
} from './errors.js'
import type { JsonValue } from './spec.js'

export interface HttpPolicy {
  readonly allowedOrigins: readonly string[]
  readonly allowPrivateNetwork: boolean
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

const PRIVATE_ADDRESSES = new BlockList()

for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE_ADDRESSES.addSubnet(address, prefix, 'ipv4')
}

PRIVATE_ADDRESSES.addAddress('::', 'ipv6')
PRIVATE_ADDRESSES.addAddress('::1', 'ipv6')
PRIVATE_ADDRESSES.addSubnet('fc00::', 7, 'ipv6')
PRIVATE_ADDRESSES.addSubnet('fe80::', 10, 'ipv6')

function normalizeAddress(address: string): { address: string; family: 'ipv4' | 'ipv6' } | null {
  const family = isIP(address)
  if (family === 4) return { address, family: 'ipv4' }
  if (family !== 6) return null
  const lower = address.toLowerCase()
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
  if (mapped !== null) {
    return { address: mapped[1] ?? '', family: 'ipv4' }
  }
  return { address: lower, family: 'ipv6' }
}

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

function isPrivateAddress(address: string): boolean {
  const normalized = normalizeAddress(address)
  if (normalized === null) return true
  return PRIVATE_ADDRESSES.check(normalized.address, normalized.family)
}

function normalizeOrigin(origin: string): string {
  return new URL(origin).origin
}

export function isOriginAllowed(url: string, allowedOrigins: readonly string[]): boolean {
  try {
    const origin = new URL(url).origin
    return allowedOrigins.some((allowed) => normalizeOrigin(allowed) === origin)
  } catch {
    return false
  }
}

function assertUrlAllowed(url: string, policy: HttpPolicy): void {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch (error) {
    throw new ToolRunError(null, `请求地址不是合法 URL：${url}`, error)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new EgressBlockedError(url, `只允许 http/https 协议，当前是 ${parsed.protocol}`)
  }
  if (!isOriginAllowed(parsed.origin, policy.allowedOrigins)) {
    throw new EgressBlockedError(
      url,
      `目标 origin ${parsed.origin} 不在环境白名单内（${policy.allowedOrigins.join(', ') || '空'}）`,
    )
  }
  const literal = normalizeAddress(parsed.hostname.replace(/^\[|\]$/g, ''))
  if (literal !== null && !policy.allowPrivateNetwork && isPrivateAddress(literal.address)) {
    throw new EgressBlockedError(url, `目标解析到内网地址 ${literal.address}`)
  }
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | ReadonlyArray<{ address: string; family: number }>,
  family?: number,
) => void

function createGuardedAgent(policy: HttpPolicy): Agent {
  const lookup = (hostname: string, options: { all?: boolean }, callback: LookupCallback): void => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error !== null) {
        callback(error, '', 0)
        return
      }
      const list = Array.isArray(addresses) ? addresses : [addresses]
      if (list.length === 0) {
        callback(new Error(`DNS 没有返回 ${hostname} 的地址`), '', 0)
        return
      }
      if (!policy.allowPrivateNetwork) {
        for (const entry of list) {
          if (isPrivateAddress(entry.address)) {
            callback(
              new EgressBlockedError(
                `http://${hostname}`,
                `目标解析到内网地址 ${entry.address}。如果目标通过 VPN/代理访问，请在环境设置中开启「允许内网」`,
              ),
              '',
              0,
            )
            return
          }
        }
      }
      const first = list[0]
      if (first === undefined) {
        callback(new Error(`DNS 没有返回 ${hostname} 的地址`), '', 0)
        return
      }
      if (options.all === true) {
        callback(null, list)
        return
      }
      callback(null, first.address, first.family)
    })
  }
  return new Agent({ connect: { lookup: lookup as never } })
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
 * 所有出站请求都必须经过这里，保证白名单和私网拦截无法被绕过。
 */
export async function performRequest(
  request: ResolvedHttpRequest,
  policy: HttpPolicy,
  cancellation?: AbortSignal,
): Promise<HttpResponseData> {
  const agent = createGuardedAgent(policy)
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
      assertUrlAllowed(current.url, policy)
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
