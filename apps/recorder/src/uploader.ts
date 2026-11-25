export interface ExchangePayload {
  readonly seq: number
  readonly type: string
  readonly method: string
  readonly url: string
  readonly requestHeaders: [string, string][]
  readonly requestBodyBase64: string | null
  readonly requestContentType: string | null
  readonly status: number | null
  readonly responseHeaders: [string, string][]
  readonly responseBodyBase64: string | null
  readonly responseContentType: string | null
  readonly startedAt: number
  readonly durationMs: number | null
  readonly requestBodyTruncated: boolean
  readonly responseBodyTruncated: boolean
}

const BATCH_SIZE = 20
const MAX_BATCH_BASE64 = 48 * 1024 * 1024
const MAX_QUEUE = 500
const FLUSH_INTERVAL_MS = 1000

/** 批量把捕获结果推送到服务端；失败时保留队列，下一轮重试。 */
export class ExchangeUploader {
  private readonly baseUrl: string
  private readonly deviceToken: string
  private readonly recordingId: string
  private queue: ExchangePayload[] = []
  private sending = false
  private timer: NodeJS.Timeout | null = null

  constructor(baseUrl: string, deviceToken: string, recordingId: string) {
    this.baseUrl = baseUrl
    this.deviceToken = deviceToken
    this.recordingId = recordingId
  }

  start(): void {
    if (this.timer !== null) return
    this.timer = setInterval(() => {
      void this.flush()
    }, FLUSH_INTERVAL_MS)
    this.timer.unref()
  }

  push(exchange: ExchangePayload): void {
    this.queue.push(exchange)
    if (this.queue.length > MAX_QUEUE) {
      this.queue = this.queue.slice(this.queue.length - MAX_QUEUE)
    }
    if (this.queue.length >= BATCH_SIZE) {
      void this.flush()
    }
  }

  async flush(): Promise<void> {
    if (this.sending || this.queue.length === 0) return
    this.sending = true
    try {
      while (this.queue.length > 0) {
        const batch: ExchangePayload[] = []
        let batchSize = 0
        while (this.queue.length > 0 && batch.length < BATCH_SIZE) {
          const next = this.queue[0]
          if (next === undefined) break
          const nextSize =
            (next.requestBodyBase64?.length ?? 0) + (next.responseBodyBase64?.length ?? 0)
          if (batch.length > 0 && batchSize + nextSize > MAX_BATCH_BASE64) break
          batch.push(next)
          batchSize += nextSize
          this.queue.shift()
        }
        const response = await fetch(
          `${this.baseUrl}/api/recordings/${encodeURIComponent(this.recordingId)}/exchanges`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${this.deviceToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ exchanges: batch }),
          },
        )
        if (!response.ok) {
          const detail = await response.text()
          this.queue.unshift(...batch)
          throw new Error(`上传捕获结果失败：HTTP ${response.status} ${detail.slice(0, 300)}`)
        }
      }
    } catch (error) {
      console.error('[webxport] 捕获结果上传失败，将在下一轮重试', error)
    } finally {
      this.sending = false
    }
  }

  async close(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    await this.flush()
  }
}
