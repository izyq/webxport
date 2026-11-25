import { ENCODED_KEY, isEncodedValue, readEncodedValue } from './codec.js'
import type { JsonValue } from './spec.js'

export type JsonPathSegment = string | number

/** 递归去掉 readonly，便于在服务端克隆后修改 Tool Spec。 */
export type DeepMutable<T> = T extends readonly [infer A, infer B]
  ? [DeepMutable<A>, DeepMutable<B>]
  : T extends readonly (infer U)[]
    ? DeepMutable<U>[]
    : T extends object
      ? { -readonly [K in keyof T]: DeepMutable<T[K]> }
      : T

export function isPlainObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 直接按路径读取，不穿透编码包装。 */
export function getAtPath(root: JsonValue, path: readonly JsonPathSegment[]): JsonValue | undefined {
  let current: JsonValue | undefined = root
  for (const segment of path) {
    if (current === undefined) return undefined
    if (Array.isArray(current)) {
      const index = typeof segment === 'number' ? segment : Number(segment)
      if (!Number.isInteger(index)) return undefined
      current = current[index]
      continue
    }
    if (current !== null && typeof current === 'object') {
      current = current[String(segment)]
      continue
    }
    return undefined
  }
  return current
}

/** 直接按路径写入，返回新树；不穿透编码包装。 */
export function setAtPath(
  root: JsonValue,
  path: readonly JsonPathSegment[],
  next: JsonValue,
): JsonValue {
  if (path.length === 0) return next
  const [head, ...rest] = path
  if (head === undefined) return next
  if (Array.isArray(root)) {
    const index = typeof head === 'number' ? head : Number(head)
    if (!Number.isInteger(index) || index < 0 || index >= root.length) {
      throw new Error(`路径 ${pathToText(path)} 不存在`)
    }
    const copy = [...root]
    copy[index] = setAtPath(root[index] ?? null, rest, next)
    return copy
  }
  if (root !== null && typeof root === 'object') {
    const key = String(head)
    if (!Object.hasOwn(root, key)) {
      throw new Error(`路径 ${pathToText(path)} 不存在`)
    }
    const copy: Record<string, JsonValue> = { ...root }
    copy[key] = setAtPath(root[key] ?? null, rest, next)
    return copy
  }
  throw new Error(`路径 ${pathToText(path)} 无法继续下探`)
}

/** 读取人类可读值：编码包装被视为它的内层 value。 */
export function getDecodedAtPath(
  root: JsonValue,
  path: readonly JsonPathSegment[],
): JsonValue | undefined {
  if (isEncodedValue(root)) {
    const inner = readEncodedValue(root)
    return inner === null ? undefined : getDecodedAtPath(inner.value, path)
  }
  if (path.length === 0) return root
  const [head, ...rest] = path
  if (head === undefined) return root
  if (Array.isArray(root)) {
    const index = typeof head === 'number' ? head : Number(head)
    if (!Number.isInteger(index)) return undefined
    const child = root[index]
    return child === undefined ? undefined : getDecodedAtPath(child, rest)
  }
  if (root !== null && typeof root === 'object') {
    const child = root[String(head)]
    return child === undefined ? undefined : getDecodedAtPath(child, rest)
  }
  return undefined
}

/**
 * 在人类可读值上写回：遇到编码包装时自动进入 value，
 * 保持 codecs 不变，返回新的包装树。
 */
export function setDecodedAtPath(
  root: JsonValue,
  path: readonly JsonPathSegment[],
  next: JsonValue,
): JsonValue {
  if (isEncodedValue(root)) {
    const inner = readEncodedValue(root)
    if (inner === null) throw new Error('编码包装结构不合法')
    return {
      [ENCODED_KEY]: {
        codecs: inner.codecs,
        value: setDecodedAtPath(inner.value, path, next),
      },
    }
  }
  if (path.length === 0) return next
  const [head, ...rest] = path
  if (head === undefined) return next
  if (Array.isArray(root)) {
    const index = typeof head === 'number' ? head : Number(head)
    if (!Number.isInteger(index) || index < 0 || index >= root.length) {
      throw new Error(`路径 ${pathToText(path)} 不存在`)
    }
    const copy = [...root]
    copy[index] = setDecodedAtPath(root[index] ?? null, rest, next)
    return copy
  }
  if (root !== null && typeof root === 'object') {
    const key = String(head)
    if (!Object.hasOwn(root, key)) {
      throw new Error(`路径 ${pathToText(path)} 不存在`)
    }
    const copy: Record<string, JsonValue> = { ...root }
    copy[key] = setDecodedAtPath(root[key] ?? null, rest, next)
    return copy
  }
  throw new Error(`路径 ${pathToText(path)} 无法继续下探`)
}

/** 取路径上的编码包装信息，供编辑器打开编码抽屉。 */
export function getEncodedAtPath(
  root: JsonValue,
  path: readonly JsonPathSegment[],
): { codecs: import('./codec.js').Codec[]; value: JsonValue } | null {
  const node = getAtPath(root, path)
  if (node === undefined || !isEncodedValue(node)) return null
  return readEncodedValue(node)
}

export function pathToText(path: readonly JsonPathSegment[]): string {
  if (path.length === 0) return '$'
  let text = ''
  for (const segment of path) {
    if (typeof segment === 'number') {
      text += `[${segment}]`
      continue
    }
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(segment)) {
      text += text === '' ? segment : `.${segment}`
      continue
    }
    text += `['${segment.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']`
  }
  return text
}

/** 解析 AI/用户提供的路径文本，支持 a.b[0] 和 ['a.b']。 */
export function parsePathText(text: string): JsonPathSegment[] {
  let input = text.trim()
  if (input.startsWith('$')) input = input.slice(1)
  const segments: JsonPathSegment[] = []
  let index = 0
  while (index < input.length) {
    const char = input[index]
    if (char === '.') {
      index += 1
      continue
    }
    if (char === '[') {
      const end = input.indexOf(']', index)
      if (end < 0) throw new Error(`路径 ${text} 的方括号不完整`)
      const raw = input.slice(index + 1, end).trim()
      if ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"'))) {
        try {
          segments.push(JSON.parse(raw.startsWith("'") ? `"${raw.slice(1, -1)}"` : raw) as string)
        } catch {
          segments.push(raw.slice(1, -1))
        }
      } else {
        const numeric = Number(raw)
        if (!Number.isInteger(numeric) || numeric < 0) {
          throw new Error(`路径 ${text} 的索引 ${raw} 不合法`)
        }
        segments.push(numeric)
      }
      index = end + 1
      continue
    }
    let end = index
    while (end < input.length && input[end] !== '.' && input[end] !== '[') end += 1
    const key = input.slice(index, end)
    if (key === '') throw new Error(`路径 ${text} 中有空的字段名`)
    segments.push(key)
    index = end
  }
  return segments
}
