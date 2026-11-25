import type { CaptureSink } from './capture.js'
import type { ExchangePayload } from './uploader.js'

const MAX_EXCHANGES = 5000
const MAX_BYTES = 200 * 1024 * 1024

/** 录制期间保存在内存里的请求缓冲；保存时才创建服务端录制并上传。 */
export class RecordingBuffer implements CaptureSink {
  private entries: ExchangePayload[] = []
  private bytes = 0
  private truncated = false
  private readonly onChange: (count: number, truncated: boolean) => void

  constructor(onChange: (count: number, truncated: boolean) => void) {
    this.onChange = onChange
  }

  start(): void {
    // 缓冲本身不需要启动动作
  }

  push(exchange: ExchangePayload): void {
    const size =
      (exchange.requestBodyBase64?.length ?? 0) + (exchange.responseBodyBase64?.length ?? 0)
    if (this.entries.length >= MAX_EXCHANGES || this.bytes + size > MAX_BYTES) {
      this.truncated = true
      this.onChange(this.entries.length, this.truncated)
      return
    }
    this.entries.push({ ...exchange, seq: this.entries.length })
    this.bytes += size
    this.onChange(this.entries.length, this.truncated)
  }

  async close(): Promise<void> {
    // 缓冲在保存或丢弃时统一清理
  }

  items(): readonly ExchangePayload[] {
    return this.entries
  }

  count(): number {
    return this.entries.length
  }

  size(): number {
    return this.bytes
  }

  wasTruncated(): boolean {
    return this.truncated
  }

  clear(): void {
    this.entries = []
    this.bytes = 0
    this.truncated = false
  }
}
