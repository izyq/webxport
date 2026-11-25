import { CodecError } from './errors.js'
import type { JsonValue } from './spec.js'

/** 第一版支持的编码，数组顺序也是自动检测时的尝试顺序。 */
export const CODECS = ['url', 'base64', 'base64url', 'hex', 'json', 'form'] as const

export type Codec = (typeof CODECS)[number]

const CODEC_SET = new Set<string>(CODECS)

export function isCodec(value: unknown): value is Codec {
  return typeof value === 'string' && CODEC_SET.has(value)
}

/** JSON body 里被编码的叶子用这个包装，编辑器把它当作一个可展开的值。 */
export const ENCODED_KEY = '__webxport_encoded__'

export type EncodedValue = {
  readonly __webxport_encoded__: {
    readonly codecs: Codec[]
    readonly value: JsonValue
  }
}

export interface DecodedValue {
  readonly value: JsonValue
  readonly kind: 'json' | 'form' | 'text'
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/
const BASE64URL_RE = /^[A-Za-z0-9_-]*={0,2}$/
const HEX_RE = /^[0-9a-fA-F]*$/

function bytesToBinary(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return binary
}

function decodeUtf8(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    throw new CodecError(`${label} 解码后不是合法的 UTF-8 文本`, error)
  }
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function normalizeBase64(input: string, urlSafe: boolean): string {
  const trimmed = input.trim()
  if (/\s/.test(trimmed)) {
    throw new CodecError('Base64 内容包含空白字符')
  }
  const pattern = urlSafe ? BASE64URL_RE : BASE64_RE
  if (!pattern.test(trimmed)) {
    throw new CodecError(urlSafe ? '不是合法的 Base64URL' : '不是合法的 Base64')
  }
  let normalized = urlSafe ? trimmed.replace(/-/g, '+').replace(/_/g, '/') : trimmed
  normalized = normalized.replace(/=+$/, '')
  if (normalized.length % 4 === 1) {
    throw new CodecError('Base64 长度不合法')
  }
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  return padded
}

function decodeBase64Text(input: string, urlSafe: boolean): string {
  const padded = normalizeBase64(input, urlSafe)
  let binary: string
  try {
    binary = atob(padded)
  } catch (error) {
    throw new CodecError('Base64 解码失败', error)
  }
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  return decodeUtf8(bytes, 'Base64')
}

function encodeBase64Text(text: string, urlSafe: boolean): string {
  const binary = bytesToBinary(encodeUtf8(text))
  const encoded = btoa(binary)
  if (!urlSafe) return encoded
  return encoded.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeHexText(input: string): string {
  const trimmed = input.trim()
  if (trimmed.length === 0 || trimmed.length % 2 !== 0 || !HEX_RE.test(trimmed)) {
    throw new CodecError('不是合法的十六进制字符串')
  }
  const bytes = new Uint8Array(trimmed.length / 2)
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(trimmed.slice(index * 2, index * 2 + 2), 16)
  }
  return decodeUtf8(bytes, 'Hex')
}

function encodeHexText(text: string): string {
  return Array.from(encodeUtf8(text))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

function decodeUrlText(input: string): string {
  try {
    return decodeURIComponent(input)
  } catch (error) {
    throw new CodecError('URL 解码失败，存在不完整的百分号序列', error)
  }
}

function decodeFormText(input: string): JsonValue {
  const params = new URLSearchParams(input)
  const result: Record<string, JsonValue> = {}
  for (const [key, value] of params.entries()) {
    const existing = result[key]
    if (existing === undefined) {
      result[key] = value
    } else if (Array.isArray(existing)) {
      existing.push(value)
    } else {
      result[key] = [existing, value]
    }
  }
  return result
}

function encodeFormValue(value: JsonValue): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CodecError('form 编码要求值是 JSON 对象')
  }
  const params = new URLSearchParams()
  const append = (key: string, item: JsonValue): void => {
    if (typeof item === 'string') {
      params.append(key, item)
      return
    }
    if (typeof item === 'number' || typeof item === 'boolean') {
      params.append(key, String(item))
      return
    }
    if (item === null) {
      params.append(key, '')
      return
    }
    throw new CodecError(`form 字段 ${key} 的值不是基础类型`)
  }
  for (const [key, item] of Object.entries(value)) {
    if (Array.isArray(item)) {
      for (const element of item) append(key, element)
    } else {
      append(key, item)
    }
  }
  return params.toString()
}

function requireString(value: JsonValue, codec: Codec): string {
  if (typeof value !== 'string') {
    throw new CodecError(`${codec} 编码要求字符串值`)
  }
  return value
}

/** 按解码顺序应用一层编码。 */
export function decodeOne(input: string, codec: Codec): JsonValue {
  if (codec === 'url') return decodeUrlText(input)
  if (codec === 'base64') return decodeBase64Text(input, false)
  if (codec === 'base64url') return decodeBase64Text(input, true)
  if (codec === 'hex') return decodeHexText(input)
  if (codec === 'json') {
    try {
      return JSON.parse(input) as JsonValue
    } catch (error) {
      throw new CodecError('不是合法的 JSON', error)
    }
  }
  return decodeFormText(input)
}

/** 按编码顺序应用一层编码（decodeChain 的逆操作）。 */
export function encodeOne(value: JsonValue, codec: Codec): string {
  if (codec === 'url') return encodeURIComponent(requireString(value, codec))
  if (codec === 'base64') return encodeBase64Text(requireString(value, codec), false)
  if (codec === 'base64url') return encodeBase64Text(requireString(value, codec), true)
  if (codec === 'hex') return encodeHexText(requireString(value, codec))
  if (codec === 'json') {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) throw new CodecError('json 编码失败')
    return encoded
  }
  return encodeFormValue(value)
}

/**
 * 按解码顺序（外层在前）解开整条链，得到人类可读的值。
 * 例如 ["url","base64","json"]：先 URL 解码，再 Base64 解码，最后 JSON 解析。
 */
export function decodeChain(raw: string, codecs: readonly Codec[]): DecodedValue {
  let current: JsonValue = raw
  for (const codec of codecs) {
    if (typeof current !== 'string') {
      throw new CodecError(`编码链在 ${codec} 之前已经得到非字符串值`)
    }
    current = decodeOne(current, codec)
  }
  const last = codecs[codecs.length - 1]
  return {
    value: current,
    kind: last === 'json' ? 'json' : last === 'form' ? 'form' : 'text',
  }
}

/** 把可读值按编码链反向包装成最终字符串。 */
export function encodeChain(value: JsonValue, codecs: readonly Codec[]): string {
  let current: JsonValue = value
  for (let index = codecs.length - 1; index >= 0; index -= 1) {
    const codec = codecs[index]
    if (codec === undefined) continue
    current = encodeOne(current, codec)
  }
  if (typeof current !== 'string') {
    throw new CodecError('编码链没有产出字符串，检查是否缺少 json/form 层')
  }
  return current
}

/** 传输层使用：没有编码配方时允许把基础类型直接字符串化。 */
export function encodeTransportValue(value: JsonValue, codecs: readonly Codec[]): string {
  if (codecs.length === 0) {
    if (typeof value === 'string') return value
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
    if (value === null) return ''
    throw new CodecError('对象或数组需要至少一层编码配方（如 json）')
  }
  return encodeChain(value, codecs)
}

function isLikelyText(text: string): boolean {
  if (text.length === 0) return false
  const chars = Array.from(text)
  let printable = 0
  for (const char of chars) {
    const code = char.codePointAt(0) ?? 0
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) {
      printable += 1
    }
  }
  return printable / chars.length >= 0.9
}

interface LayerCandidate {
  readonly codec: Codec
  readonly value: JsonValue
}

function tryDecodeLayer(input: string): LayerCandidate | null {
  const trimmed = input.trim()

  // JSON 和 form 放在最前面，避免被 URL/Base64 规则先拆错层
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as JsonValue
      if (parsed !== null && typeof parsed === 'object') {
        return { codec: 'json', value: parsed }
      }
    } catch {
      // 不是 JSON
    }
  }

  if (/^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)+$/.test(input)) {
    try {
      return { codec: 'form', value: decodeFormText(input) }
    } catch {
      // 不是 form
    }
  }

  if (/%[0-9A-Fa-f]{2}/.test(input)) {
    try {
      const decoded = decodeUrlText(input)
      if (decoded !== input && isLikelyText(decoded)) {
        return { codec: 'url', value: decoded }
      }
    } catch {
      // 不是 URL 编码，继续尝试其他层
    }
  }

  if (input.length >= 8 && BASE64_RE.test(input)) {
    try {
      const decoded = decodeBase64Text(input, false)
      if (decoded !== input && isLikelyText(decoded)) {
        return { codec: 'base64', value: decoded }
      }
    } catch {
      // 不是 Base64
    }
  }

  if (input.length >= 8 && BASE64URL_RE.test(input) && /[-_]/.test(input)) {
    try {
      const decoded = decodeBase64Text(input, true)
      if (decoded !== input && isLikelyText(decoded)) {
        return { codec: 'base64url', value: decoded }
      }
    } catch {
      // 不是 Base64URL
    }
  }

  if (input.length >= 8 && input.length % 2 === 0 && HEX_RE.test(input)) {
    try {
      const decoded = decodeHexText(input)
      if (decoded !== input && isLikelyText(decoded)) {
        return { codec: 'hex', value: decoded }
      }
    } catch {
      // 不是十六进制
    }
  }

  return null
}

/**
 * 保守地自动识别编码层。只接受能稳定反解、且结果可读的层，
 * 用户仍可以在编辑器里手动增删配方。
 */
export function detectCodecs(raw: string): { codecs: Codec[]; value: JsonValue; kind: DecodedValue['kind'] } {
  const codecs: Codec[] = []
  let current: JsonValue = raw
  for (let depth = 0; depth < 6; depth += 1) {
    if (typeof current !== 'string') break
    const layer = tryDecodeLayer(current)
    if (layer === null) break
    codecs.push(layer.codec)
    current = layer.value
    if (layer.codec === 'json' || layer.codec === 'form') {
      return { codecs, value: current, kind: layer.codec }
    }
  }
  return { codecs, value: current, kind: 'text' }
}

/** 判断一个 JSON 值是否是编码包装。 */
export function isEncodedValue(value: JsonValue): value is EncodedValue {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    Object.hasOwn(value, ENCODED_KEY)
  )
}

export function readEncodedValue(
  value: JsonValue,
): { codecs: Codec[]; value: JsonValue } | null {
  if (!isEncodedValue(value)) return null
  const inner = value[ENCODED_KEY]
  if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) return null
  if (!Array.isArray(inner.codecs) || !inner.codecs.every(isCodec)) return null
  return { codecs: [...inner.codecs], value: inner.value ?? null }
}

export function makeEncodedValue(codecs: readonly Codec[], value: JsonValue): EncodedValue {
  return { [ENCODED_KEY]: { codecs: [...codecs], value } }
}
