import type { Event, WebContents } from 'electron'
import type { ExchangePayload } from './uploader.js'

const MAX_BODY_BYTES = 5 * 1024 * 1024
const MAX_EARLY_REQUESTS = 1024
const STOP_DRAIN_MS = 250
const RECORDED_TYPES = new Set(['XHR', 'Fetch', 'Document'])

type Headers = Record<string, string>

interface PendingRequest {
  readonly method: string
  readonly url: string
  readonly type: string
  readonly requestHeaders: Headers
  readonly postData: string | null
  readonly postDataEntries: readonly { readonly bytes?: string }[]
  readonly startedAt: number
}

interface ExtraInfo {
  readonly request: Headers[]
  readonly response: HeadersParams[]
}

interface RequestChain {
  readonly firstRequest: PendingRequest
  readonly extra: ExtraInfo
  readonly redirectHasExtraInfo: boolean[]
  response?: ResponseReceivedParams
  finished?: { readonly at: number; body?: CapturedBody }
}

interface CapturedBody {
  readonly base64: string | null
  readonly truncated: boolean
}

interface RequestWillBeSentParams {
  requestId: string
  type?: string
  request: {
    url: string
    method: string
    headers: Record<string, string>
    postData?: string
    postDataEntries?: { bytes?: string }[]
  }
  redirectResponse?: unknown
  redirectHasExtraInfo?: boolean
}

interface HeadersParams {
  requestId: string
  headers: Record<string, string>
  statusCode?: number
}

interface ResponseReceivedParams {
  requestId: string
  hasExtraInfo?: boolean
  response: { status: number; headers: Headers }
}

interface AttachedToTargetParams {
  sessionId: string
  targetInfo: { type?: string }
}

interface ResponseBodyResult {
  body: string
  base64Encoded: boolean
}

function mergeHeaders(
  primary: Record<string, string>,
  fallback: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const [name, value] of Object.entries(primary)) {
    if (name.startsWith(':')) continue
    merged[name.toLowerCase()] = value
  }
  for (const [name, value] of Object.entries(fallback)) {
    const key = name.toLowerCase()
    if (key.startsWith(':') || key in merged) continue
    merged[key] = value
  }
  return merged
}

function headerPairs(headers: Record<string, string>): [string, string][] {
  return Object.entries(headers).filter(([name]) => !name.startsWith(':'))
}

function encodeRequestBody(pending: PendingRequest): {
  base64: string | null
  truncated: boolean
} {
  if (pending.postData !== null && pending.postData !== '') {
    const buffer = Buffer.from(pending.postData, 'utf8')
    if (buffer.length > MAX_BODY_BYTES) {
      return { base64: buffer.subarray(0, MAX_BODY_BYTES).toString('base64'), truncated: true }
    }
    return { base64: buffer.toString('base64'), truncated: false }
  }
  if (pending.postDataEntries.length > 0) {
    const parts = pending.postDataEntries
      .map((entry) => (entry.bytes === undefined ? Buffer.alloc(0) : Buffer.from(entry.bytes, 'base64')))
    const buffer = Buffer.concat(parts)
    if (buffer.length > MAX_BODY_BYTES) {
      return { base64: buffer.subarray(0, MAX_BODY_BYTES).toString('base64'), truncated: true }
    }
    return buffer.length === 0 ? { base64: null, truncated: false } : { base64: buffer.toString('base64'), truncated: false }
  }
  return { base64: null, truncated: false }
}

/** 捕获结果的去向：流式上传或本地缓冲。 */
export interface CaptureSink {
  start(): void
  push(exchange: ExchangePayload): void
  close(): Promise<void>
}

/**
 * 通过 CDP Network 域捕获受控浏览器里的 XHR/Fetch/Document 请求。
 * 保存首跳请求和最终响应，重放引擎会自行跟随重定向。
 */
export class CaptureSession {
  private readonly webContents: WebContents
  private readonly sink: CaptureSink
  private readonly onExchange: (count: number) => void
  private readonly pending = new Map<string, RequestChain>()
  private readonly earlyExtraInfo = new Map<string, ExtraInfo>()
  private seq = 0
  private count = 0
  private active = false
  private stopping: Promise<void> | null = null
  private onDrained: (() => void) | null = null

  constructor(
    webContents: WebContents,
    sink: CaptureSink,
    onExchange: (count: number) => void,
  ) {
    this.webContents = webContents
    this.sink = sink
    this.onExchange = onExchange
  }

  private readonly listener = (
    _event: Event,
    method: string,
    params: unknown,
    sessionId?: string,
  ): void => {
    if (method === 'Network.requestWillBeSentExtraInfo' || method === 'Network.responseReceivedExtraInfo') {
      const event = params as HeadersParams
      const key = this.key(event.requestId, sessionId)
      const chain = this.pending.get(key)
      const extra = chain?.extra ?? this.getEarlyExtraInfo(key)
      if (extra === undefined) return
      if (method === 'Network.requestWillBeSentExtraInfo') extra.request.push(event.headers)
      else extra.response.push(event)
      if (chain !== undefined) this.publishIfReady(key, chain)
      return
    }
    if (!this.active) return
    if (method === 'Target.attachedToTarget') {
      const attached = params as AttachedToTargetParams
      void this.webContents.debugger
        .sendCommand(
          'Network.enable',
          { maxTotalBufferSize: 100 * 1024 * 1024, maxResourceBufferSize: 10 * 1024 * 1024 },
          attached.sessionId,
        )
        .catch((error: unknown) => {
          console.warn('[webxport] 子会话 Network.enable 失败', error)
        })
      void this.webContents.debugger
        .sendCommand(
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
          attached.sessionId,
        )
        .catch(() => undefined)
      return
    }
    if (method === 'Network.requestWillBeSent') {
      this.onRequest(params as RequestWillBeSentParams, sessionId)
      return
    }
    if (method === 'Network.responseReceived') {
      const received = params as ResponseReceivedParams
      const key = this.key(received.requestId, sessionId)
      const chain = this.pending.get(key)
      if (chain !== undefined) {
        chain.response = received
        this.publishIfReady(key, chain)
      }
      return
    }
    if (method === 'Network.loadingFinished') {
      const finished = params as { requestId: string }
      void this.finish(finished.requestId, sessionId)
      return
    }
    if (method === 'Network.loadingFailed') {
      const failed = params as { requestId: string }
      const key = this.key(failed.requestId, sessionId)
      this.pending.delete(key)
      this.earlyExtraInfo.delete(key)
    }
  }

  private key(requestId: string, sessionId: string | undefined): string {
    return `${sessionId === undefined || sessionId === '' ? 'root' : sessionId}:${requestId}`
  }

  private onRequest(params: RequestWillBeSentParams, sessionId: string | undefined): void {
    const key = this.key(params.requestId, sessionId)
    const early = this.earlyExtraInfo.get(key)
    this.earlyExtraInfo.delete(key)
    const chain = this.pending.get(key)
    if (params.redirectResponse !== undefined) {
      if (chain !== undefined) {
        chain.redirectHasExtraInfo.push(params.redirectHasExtraInfo === true)
        chain.response = undefined
      }
      return
    }
    if (chain !== undefined) return
    const type = params.type ?? 'Other'
    if (!RECORDED_TYPES.has(type)) return
    const url = params.request.url
    if (!/^https?:\/\//i.test(url)) return
    this.pending.set(key, {
      firstRequest: {
        method: params.request.method.toUpperCase(),
        url,
        type,
        requestHeaders: params.request.headers,
        postData: params.request.postData ?? null,
        postDataEntries: params.request.postDataEntries ?? [],
        startedAt: Date.now(),
      },
      extra: early ?? { request: [], response: [] },
      redirectHasExtraInfo: [],
    })
  }

  private getEarlyExtraInfo(key: string): ExtraInfo | undefined {
    if (!this.active) return undefined
    const existing = this.earlyExtraInfo.get(key)
    if (existing !== undefined) return existing
    if (this.earlyExtraInfo.size >= MAX_EARLY_REQUESTS) {
      const oldest = this.earlyExtraInfo.keys().next().value
      if (oldest !== undefined) this.earlyExtraInfo.delete(oldest)
    }
    const extra = { request: [], response: [] }
    this.earlyExtraInfo.set(key, extra)
    return extra
  }

  private async finish(requestId: string, sessionId: string | undefined): Promise<void> {
    const key = this.key(requestId, sessionId)
    this.earlyExtraInfo.delete(key)
    const chain = this.pending.get(key)
    if (chain === undefined || chain.finished !== undefined) return
    const finished: NonNullable<RequestChain['finished']> = { at: Date.now() }
    chain.finished = finished

    const childSession = sessionId === undefined || sessionId === '' ? null : sessionId
    try {
      const result = (childSession === null
        ? await this.webContents.debugger.sendCommand('Network.getResponseBody', { requestId })
        : await this.webContents.debugger.sendCommand(
            'Network.getResponseBody',
            { requestId },
            childSession,
          )) as ResponseBodyResult
      if (this.pending.get(key) !== chain) return
      const buffer = result.base64Encoded
        ? Buffer.from(result.body, 'base64')
        : Buffer.from(result.body, 'utf8')
      finished.body = {
        base64: buffer.subarray(0, MAX_BODY_BYTES).toString('base64'),
        truncated: buffer.length > MAX_BODY_BYTES,
      }
    } catch (error) {
      if (this.pending.get(key) !== chain) return
      console.warn('[webxport] 读取响应体失败', requestId, chain.firstRequest.url, error)
      finished.body = { base64: null, truncated: false }
    }
    this.publishIfReady(key, chain)
  }

  private publishIfReady(key: string, chain: RequestChain, force = false): void {
    const finished = chain.finished
    if (finished === undefined || this.pending.get(key) !== chain) return

    // 缺少响应事件时仍可能收到补充头，沿用 DevTools 在完成事件上的处理。
    const finalHasExtra = chain.response?.hasExtraInfo ?? true
    const firstHasExtra = chain.redirectHasExtraInfo[0] ?? finalHasExtra
    // 两类 ExtraInfo 各自按跳转顺序到达。没有 ExtraInfo 的跳不占数组位置。
    const precedingExtras = chain.redirectHasExtraInfo.filter(Boolean).length
    const requestExtra = firstHasExtra === false ? undefined : chain.extra.request[0]
    const responseExtra = finalHasExtra === false ? undefined : chain.extra.response[precedingExtras]
    if (!force && (finished.body === undefined ||
      (firstHasExtra && requestExtra === undefined) ||
      (finalHasExtra && responseExtra === undefined))) return

    this.pending.delete(key)
    const pending = chain.firstRequest
    const requestHeaders = mergeHeaders(requestExtra ?? {}, pending.requestHeaders)
    const responseHeaders = mergeHeaders(responseExtra?.headers ?? {}, chain.response?.response.headers ?? {})
    const requestBody = encodeRequestBody(pending)
    const exchange: ExchangePayload = {
      seq: this.seq,
      type: pending.type,
      method: pending.method,
      url: pending.url,
      requestHeaders: headerPairs(requestHeaders),
      requestBodyBase64: requestBody.base64,
      requestContentType: requestHeaders['content-type'] ?? null,
      status: responseExtra?.statusCode ?? chain.response?.response.status ?? null,
      responseHeaders: headerPairs(responseHeaders),
      responseBodyBase64: finished.body?.base64 ?? null,
      responseContentType: responseHeaders['content-type'] ?? null,
      startedAt: pending.startedAt,
      durationMs: finished.at - pending.startedAt,
      requestBodyTruncated: requestBody.truncated,
      responseBodyTruncated: finished.body?.truncated ?? false,
    }
    this.seq += 1
    this.count += 1
    this.sink.push(exchange)
    this.onExchange(this.count)
    if (this.pending.size === 0) this.onDrained?.()
  }

  async start(): Promise<void> {
    if (this.stopping !== null) await this.stopping
    if (this.active) return
    this.active = true
    if (!this.webContents.debugger.isAttached()) {
      this.webContents.debugger.attach('1.3')
    }
    this.webContents.debugger.on('message', this.listener)
    await this.webContents.debugger.sendCommand('Network.enable', {
      maxTotalBufferSize: 100 * 1024 * 1024,
      maxResourceBufferSize: 10 * 1024 * 1024,
    })
    await this.webContents.debugger.sendCommand('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    })
    this.sink.start()
  }

  stop(): Promise<void> {
    if (this.stopping !== null) return this.stopping
    if (!this.active) return Promise.resolve()
    this.active = false
    for (const [key, chain] of this.pending) {
      if (chain.finished === undefined) this.pending.delete(key)
    }
    this.stopping = this.finishStop().finally(() => { this.stopping = null })
    return this.stopping
  }

  private async finishStop(): Promise<void> {
    if (this.pending.size > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, STOP_DRAIN_MS)
        this.onDrained = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      this.onDrained = null
    }
    this.webContents.debugger.removeListener('message', this.listener)
    for (const [key, chain] of this.pending) this.publishIfReady(key, chain, true)
    if (this.webContents.debugger.isAttached()) {
      try {
        this.webContents.debugger.detach()
      } catch {
        // 窗口已经销毁时 detach 会失败，忽略即可
      }
    }
    this.earlyExtraInfo.clear()
    await this.sink.close()
  }

  getCount(): number {
    return this.count
  }
}
