import type { JsonValue } from '@webxport/core/browser'

/** 不可变地设置 JSON 中某个路径的值，用于把叶子替换成模板引用。 */
export function setJsonAtPath(
  root: JsonValue,
  segments: readonly (string | number)[],
  next: JsonValue,
): JsonValue {
  if (segments.length === 0) return next
  const [head, ...rest] = segments
  if (head === undefined) return next
  if (Array.isArray(root)) {
    const index = typeof head === 'number' ? head : Number(head)
    if (!Number.isInteger(index) || index < 0 || index >= root.length) {
      throw new Error(`JSON 路径 ${segments.join('.')} 不存在`)
    }
    const copy = [...root]
    copy[index] = setJsonAtPath(root[index] ?? null, rest, next)
    return copy
  }
  if (root !== null && typeof root === 'object') {
    const key = String(head)
    if (!Object.hasOwn(root, key)) {
      throw new Error(`JSON 路径 ${segments.join('.')} 不存在`)
    }
    const copy: Record<string, JsonValue> = { ...root }
    copy[key] = setJsonAtPath(root[key] ?? null, rest, next)
    return copy
  }
  throw new Error(`JSON 路径 ${segments.join('.')} 无法继续下探`)
}

export function parseJsonText(text: string): JsonValue {
  return JSON.parse(text) as JsonValue
}

/** 把 JSONPath 结果整理成可读文本，供输出预览使用。 */
export function previewValue(value: unknown): string {
  return JSON.stringify(value, null, 2)
}
