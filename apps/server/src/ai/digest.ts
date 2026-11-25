import { detectCodecs, isSensitiveHeader, type JsonValue } from '@webxport/core'
import type { BlobStore } from '../blob-store.js'
import { many, one, type Db, type EnvironmentRow, type EnvVarRow, type ExchangeRow, type RecordingRow } from '../db.js'
import { parseFormFields } from '../tool-builder.js'

const MAX_EXCHANGES = 30
const MAX_TEXT_CHARS = 2500
const MAX_HEADER_CHARS = 300
const TOTAL_BUDGET = 60_000

export interface DigestBody {
  readonly contentType: string | null
  readonly size: number
  readonly kind: 'empty' | 'json' | 'form' | 'text' | 'binary'
  readonly value?: JsonValue
  readonly text?: string
  readonly decoded?: { readonly codecs: string[]; readonly value: JsonValue }
  readonly truncated?: boolean
}

export interface DigestExchange {
  readonly index: number
  readonly method: string
  readonly url: string
  readonly requestHeaders: readonly (readonly [string, string])[]
  readonly requestBody: DigestBody
  readonly status: number | null
  readonly responseHeaders: readonly (readonly [string, string])[]
  readonly responseContentType: string | null
  readonly responseBody: DigestBody
}

export interface AnalysisDigest {
  readonly recording: { readonly name: string }
  readonly environment: { readonly name: string; readonly envVarNames: readonly string[] }
  readonly exchanges: readonly DigestExchange[]
  readonly truncated: boolean
}

function parsePairs(raw: string): [string, string][] {
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed)) return []
  return parsed.filter(
    (item): item is [string, string] =>
      Array.isArray(item) &&
      item.length === 2 &&
      typeof item[0] === 'string' &&
      typeof item[1] === 'string',
  )
}

/** 凭证头保留完整值（用于自动创建环境变量），其他头按长度截断。 */
export function digestHeaders(
  headers: readonly (readonly [string, string])[],
): [string, string][] {
  return headers.map(([name, value]) => [
    name,
    isSensitiveHeader(name) || value.length <= MAX_HEADER_CHARS
      ? value
      : `${value.slice(0, MAX_HEADER_CHARS)}…`,
  ])
}

function truncateJson(value: JsonValue, depth: number): JsonValue {
  if (depth > 6) return '[深度截断]'
  if (typeof value === 'string') {
    return value.length > 400 ? `${value.slice(0, 400)}…` : value
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, 12).map((item) => truncateJson(item, depth + 1))
    if (value.length > 12) items.push(`… 共 ${value.length} 项`)
    return items
  }
  const entries = Object.entries(value)
  const result: Record<string, JsonValue> = {}
  for (const [key, child] of entries.slice(0, 30)) {
    result[key] = truncateJson(child, depth + 1)
  }
  if (entries.length > 30) result['…'] = `还有 ${entries.length - 30} 个字段`
  return result
}

function bodyDigest(
  blobs: BlobStore,
  ref: string | null,
  contentType: string | null,
  size: number,
): DigestBody {
  if (ref === null || size === 0) {
    return { contentType, size, kind: 'empty' }
  }
  const buffer = blobs.get(ref)
  const lower = (contentType ?? '').toLowerCase()
  if (lower.includes('json')) {
    try {
      const parsed = JSON.parse(buffer.toString('utf8')) as JsonValue
      return { contentType, size, kind: 'json', value: truncateJson(parsed, 0) }
    } catch {
      // 按文本处理
    }
  }
  if (lower.includes('application/x-www-form-urlencoded')) {
    const valuesByName = new Map<string, JsonValue[]>()
    for (const { name, value } of parseFormFields(buffer.toString('utf8'))) {
      const values = valuesByName.get(name)
      if (values === undefined) valuesByName.set(name, [value])
      else values.push(value)
    }
    const value = Object.fromEntries(
      [...valuesByName].map(([name, values]) => [name, values.length === 1 ? values[0] ?? null : values]),
    )
    return { contentType, size, kind: 'form', value: truncateJson(value, 0) }
  }
  let hasNul = false
  for (let index = 0; index < Math.min(buffer.length, 2048); index += 1) {
    if (buffer[index] === 0) {
      hasNul = true
      break
    }
  }
  if (hasNul) {
    return { contentType, size, kind: 'binary' }
  }
  const text = buffer.toString('utf8')
  const truncated = text.length > MAX_TEXT_CHARS
  const shown = truncated ? `${text.slice(0, MAX_TEXT_CHARS)}…` : text
  const detected = detectCodecs(text)
  if (detected.codecs.length > 0) {
    return {
      contentType,
      size,
      kind: 'text',
      text: shown,
      decoded: {
        codecs: detected.codecs,
        value: truncateJson(detected.value, 0),
      },
      truncated,
    }
  }
  return {
    contentType,
    size,
    kind: 'text',
    text: shown,
    truncated,
  }
}

function exchangeDigest(
  blobs: BlobStore,
  row: ExchangeRow,
  index: number,
  budget: { remaining: number },
): DigestExchange {
  const requestHeaders = parsePairs(row.request_headers)
  const responseHeaders = parsePairs(row.response_headers)
  let requestBody = bodyDigest(
    blobs,
    row.request_body_blob,
    row.request_content_type,
    row.request_body_size,
  )
  let responseBody = bodyDigest(
    blobs,
    row.response_body_blob,
    row.response_content_type,
    row.response_body_size,
  )
  const estimate =
    JSON.stringify(requestHeaders).length +
    JSON.stringify(responseHeaders).length +
    JSON.stringify(requestBody).length +
    JSON.stringify(responseBody).length
  if (estimate > budget.remaining) {
    requestBody = { contentType: row.request_content_type, size: row.request_body_size, kind: 'empty', text: '[省略]' }
    responseBody = { contentType: row.response_content_type, size: row.response_body_size, kind: 'empty', text: '[省略]' }
    budget.remaining -= 200
  } else {
    budget.remaining -= estimate
  }
  return {
    index,
    method: row.method,
    url: row.url,
    requestHeaders: digestHeaders(requestHeaders),
    requestBody,
    status: row.status,
    responseHeaders: digestHeaders(responseHeaders),
    responseContentType: row.response_content_type,
    responseBody,
  }
}

/** 把选中的录制请求压缩成 AI 可读的工作流摘要；凭证头保留原值。 */
export function buildAnalysisDigest(
  db: Db,
  blobs: BlobStore,
  recording: RecordingRow,
  rows: readonly ExchangeRow[],
): { digest: AnalysisDigest; environment: EnvironmentRow } {
  const environment = one<EnvironmentRow>(
    db,
    'SELECT * FROM environments WHERE id = @id',
    { id: recording.environment_id },
  )
  if (environment === undefined) {
    throw new Error(`录制 ${recording.id} 的环境不存在`)
  }
  const envVars = many<EnvVarRow>(
    db,
    'SELECT name FROM env_vars WHERE environment_id = @id ORDER BY name',
    { id: environment.id },
  )
  const budget = { remaining: TOTAL_BUDGET }
  const limited = rows.slice(0, MAX_EXCHANGES)
  const exchanges = limited.map((row, index) => exchangeDigest(blobs, row, index, budget))
  return {
    digest: {
      recording: { name: recording.name },
      environment: {
        name: environment.name,
        envVarNames: envVars.map((row) => row.name),
      },
      exchanges,
      truncated: rows.length > limited.length || budget.remaining <= 0,
    },
    environment,
  }
}
