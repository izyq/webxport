import type { Event, WebContents } from 'electron'
import type { ExchangePayload } from './uploader.js'

const MAX_BODY_BYTES = 5 * 1024 * 1024
const RECORDED_TYPES = new Set(['XHR', 'Fetch', 'Document'])

interface PendingRequest {
  readonly method: string
  readonly url: string
  readonly type: string
  readonly requestHeaders: Record<string, string>
  readonly extraHeaders: Record<string, string>
  readonly postData: string | null
  readonly postDataEntries: readonly { readonly bytes?: string }[]
  readonly startedAt: number
  status: number | null
  responseHeaders: Record<string, string>
  extraResponseHeaders: Record<string, string>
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
}

interface HeadersParams {
  requestId: string
  headers: Record<string, string>
  statusCode?: number
}

interface ResponseReceivedParams {
  requestId: string
  type?: string
  response: { status: number; headers: Record<string, string>; mimeType?: string }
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
 * 只保留每个请求的首跳（重定向后续跳转由重放引擎自行跟随）。
 */
export class CaptureSession {
  private readonly webContents: WebContents
  private readonly sink: CaptureSink
  private readonly onExchange: (count: number) => void
  private pending = new Map<string, PendingRequest>()
  private seq = 0
  private count = 0
  private active = false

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
    if (method === 'Network.requestWillBeSentExtraInfo') {
      const extra = params as HeadersParams
      const pending = this.pending.get(this.key(extra.requestId, sessionId))
      if (pending === undefined) return
      Object.assign(pending.extraHeaders, extra.headers)
      return
    }
    if (method === 'Network.responseReceived') {
      const received = params as ResponseReceivedParams
      const pending = this.pending.get(this.key(received.requestId, sessionId))
      if (pending === undefined) return
      pending.status = received.response.status
      Object.assign(pending.responseHeaders, received.response.headers)
      return
    }
    if (method === 'Network.responseReceivedExtraInfo') {
      const extra = params as HeadersParams
      const pending = this.pending.get(this.key(extra.requestId, sessionId))
      if (pending === undefined) return
      if (extra.statusCode !== undefined) pending.status = extra.statusCode
      Object.assign(pending.extraResponseHeaders, extra.headers)
      return
    }
    if (method === 'Network.loadingFinished') {
      const finished = params as { requestId: string }
      void this.finish(finished.requestId, sessionId)
      return
    }
    if (method === 'Network.loadingFailed') {
      const failed = params as { requestId: string }
      this.pending.delete(this.key(failed.requestId, sessionId))
    }
  }

  private key(requestId: string, sessionId: string | undefined): string {
    return `${sessionId === undefined || sessionId === '' ? 'root' : sessionId}:${requestId}`
  }

  private onRequest(params: RequestWillBeSentParams, sessionId: string | undefined): void {
    if (params.redirectResponse !== undefined) return
    const type = params.type ?? 'Other'
    if (!RECORDED_TYPES.has(type)) return
    const url = params.request.url
    if (!/^https?:\/\//i.test(url)) return
    this.pending.set(this.key(params.requestId, sessionId), {
      method: params.request.method.toUpperCase(),
      url,
      type,
      requestHeaders: params.request.headers,
      extraHeaders: {},
      postData: params.request.postData ?? null,
      postDataEntries: params.request.postDataEntries ?? [],
      startedAt: Date.now(),
      status: null,
      responseHeaders: {},
      extraResponseHeaders: {},
    })
  }

  private async finish(requestId: string, sessionId: string | undefined): Promise<void> {
    const key = this.key(requestId, sessionId)
    const pending = this.pending.get(key)
    if (pending === undefined) return
    this.pending.delete(key)

    let responseBody: Buffer | null = null
    let responseTruncated = false
    const childSession = sessionId === undefined || sessionId === '' ? null : sessionId
    try {
      const result = (childSession === null
        ? await this.webContents.debugger.sendCommand('Network.getResponseBody', { requestId })
        : await this.webContents.debugger.sendCommand(
            'Network.getResponseBody',
            { requestId },
            childSession,
          )) as ResponseBodyResult
      const buffer = result.base64Encoded
        ? Buffer.from(result.body, 'base64')
        : Buffer.from(result.body, 'utf8')
      if (buffer.length > MAX_BODY_BYTES) {
        responseBody = buffer.subarray(0, MAX_BODY_BYTES)
        responseTruncated = true
      } else {
        responseBody = buffer
      }
    } catch (error) {
      console.warn('[webxport] 读取响应体失败', requestId, pending.url, error)
      responseBody = null
    }

    const requestHeaders = mergeHeaders(pending.extraHeaders, pending.requestHeaders)
    const responseHeaders = mergeHeaders(pending.extraResponseHeaders, pending.responseHeaders)
    const requestBody = encodeRequestBody(pending)
    const exchange: ExchangePayload = {
      seq: this.seq,
      type: pending.type,
      method: pending.method,
      url: pending.url,
      requestHeaders: headerPairs(requestHeaders),
      requestBodyBase64: requestBody.base64,
      requestContentType: requestHeaders['content-type'] ?? null,
      status: pending.status,
      responseHeaders: headerPairs(responseHeaders),
      responseBodyBase64: responseBody === null ? null : responseBody.toString('base64'),
      responseContentType: responseHeaders['content-type'] ?? null,
      startedAt: pending.startedAt,
      durationMs: Date.now() - pending.startedAt,
      requestBodyTruncated: requestBody.truncated,
      responseBodyTruncated: responseTruncated,
    }
    this.seq += 1
    this.count += 1
    this.sink.push(exchange)
    this.onExchange(this.count)
  }

  async start(): Promise<void> {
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

  async stop(): Promise<void> {
    if (!this.active) return
    this.active = false
    this.webContents.debugger.removeListener('message', this.listener)
    if (this.webContents.debugger.isAttached()) {
      try {
        this.webContents.debugger.detach()
      } catch {
        // 窗口已经销毁时 detach 会失败，忽略即可
      }
    }
    this.pending.clear()
    await this.sink.close()
  }

  getCount(): number {
    return this.count
  }
}
