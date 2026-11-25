import { detectCodecs, type Codec } from './codec.js'
import type { JsonValue } from './spec.js'

export interface QueryParamSpec {
  readonly name: string
  readonly value: JsonValue
  readonly codecs: readonly Codec[]
}

export interface StructuredUrlSpec {
  readonly kind: 'structured'
  readonly base: string
  readonly query: readonly QueryParamSpec[]
  readonly hash?: string
}

export interface RawQueryPart {
  readonly name: string
  readonly value: string
}

export interface RawUrlParts {
  readonly base: string
  readonly hash: string
  readonly params: readonly RawQueryPart[]
}

export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** 手动拆 URL，避免 URL API 编码掉模板里的 {{ }}。 */
export function splitRawUrl(raw: string): RawUrlParts {
  const hashIndex = raw.indexOf('#')
  const hash = hashIndex >= 0 ? raw.slice(hashIndex) : ''
  const withoutHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw
  const queryIndex = withoutHash.indexOf('?')
  const base = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash
  const query = queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : ''
  const params: RawQueryPart[] = []
  if (query !== '') {
    for (const part of query.split('&')) {
      if (part === '') continue
      const equals = part.indexOf('=')
      if (equals < 0) {
        params.push({ name: safeDecodeURIComponent(part), value: '' })
      } else {
        params.push({
          name: safeDecodeURIComponent(part.slice(0, equals)),
          value: safeDecodeURIComponent(part.slice(equals + 1)),
        })
      }
    }
  }
  return { base, hash, params }
}

export type AutoEncodePredicate = (codecs: readonly Codec[]) => boolean

/**
 * 把录制到的 URL 拆成结构化形式，并对每个 query 值探测内层编码。
 * URL 外层的百分号编码由 URL 构造过程隐式处理，不写进 codecs。
 * autoEncode 返回 false 时保留传输层解码后的原始字符串，避免改变格式。
 */
export function parseUrlToSpec(
  raw: string,
  autoEncode: AutoEncodePredicate,
): StructuredUrlSpec {
  const parts = splitRawUrl(raw)
  const query: QueryParamSpec[] = []
  for (const param of parts.params) {
    const detection = detectCodecs(param.value)
    if (autoEncode(detection.codecs)) {
      query.push({
        name: param.name,
        value: detection.value,
        codecs: detection.codecs,
      })
    } else {
      query.push({ name: param.name, value: param.value, codecs: [] })
    }
  }
  return {
    kind: 'structured',
    base: parts.base,
    query,
    ...(parts.hash === '' ? {} : { hash: parts.hash }),
  }
}
