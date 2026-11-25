import { TemplateError } from './errors.js'
import type { JsonValue } from './spec.js'

/** 步骤执行后可供后续步骤引用的值：status + 显式抽取结果。 */
export interface StepTemplateValues {
  readonly status: number
  readonly [name: string]: JsonValue
}

export interface TemplateContext {
  readonly inputs: Readonly<Record<string, JsonValue>>
  readonly env: Readonly<Record<string, string>>
  readonly steps: Readonly<Record<string, StepTemplateValues>>
}

export type TemplateRef =
  | { readonly scope: 'inputs'; readonly name: string; readonly raw: string }
  | { readonly scope: 'env'; readonly name: string; readonly raw: string }
  | { readonly scope: 'steps'; readonly stepId: string; readonly name: string; readonly raw: string }

const REF_EXPRESSION = /^([A-Za-z][A-Za-z0-9_]*)((?:\.[A-Za-z0-9_-]+)+)$/
const WHOLE_REF = /^\{\{\s*([^{}]+?)\s*\}\}$/
const INLINE_REF = /\{\{\s*([^{}]+?)\s*\}\}/g
const SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const INPUT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/

/** 解析 `{{ scope.name }}` 形式的引用表达式，非法语法直接抛错。 */
export function parseTemplateRef(expression: string): TemplateRef {
  const raw = `{{ ${expression.trim()} }}`
  const match = REF_EXPRESSION.exec(expression.trim())
  if (match === null) {
    throw new TemplateError(`无法解析模板引用 {{ ${expression} }}，格式应为 {{ inputs.x }} / {{ env.X }} / {{ steps.id.name }}`)
  }
  const scope = match[1]
  const path = (match[2] ?? '').slice(1).split('.')
  if (scope !== 'inputs' && scope !== 'env' && scope !== 'steps') {
    throw new TemplateError(`未知的引用作用域 ${scope}，只支持 inputs / env / steps`)
  }
  if (path.length === 0 || path.some((segment) => !SEGMENT_PATTERN.test(segment))) {
    throw new TemplateError(`引用 ${raw} 的路径不合法`)
  }
  if (scope === 'env') {
    if (path.length !== 1 || !ENV_NAME_PATTERN.test(path[0] ?? '')) {
      throw new TemplateError(`环境变量引用 ${raw} 不合法，格式应为 {{ env.NAME }}`)
    }
    return { scope: 'env', name: path[0] ?? '', raw }
  }
  if (scope === 'inputs') {
    if (path.length !== 1 || !INPUT_NAME_PATTERN.test(path[0] ?? '')) {
      throw new TemplateError(`参数引用 ${raw} 不合法，格式应为 {{ inputs.name }}`)
    }
    return { scope: 'inputs', name: path[0] ?? '', raw }
  }
  if (path.length !== 2) {
    throw new TemplateError(`步骤引用 ${raw} 不合法，格式应为 {{ steps.stepId.outputName }}`)
  }
  return { scope: 'steps', stepId: path[0] ?? '', name: path[1] ?? '', raw }
}

function describeAvailable(keys: readonly string[]): string {
  if (keys.length === 0) return '当前没有任何可用值'
  const sorted = [...keys].sort()
  const shown = sorted.slice(0, 20).join(', ')
  return sorted.length > 20 ? `可用值包括 ${shown} 等` : `可用值包括 ${shown}`
}

function resolveRef(ref: TemplateRef, context: TemplateContext): JsonValue {
  if (ref.scope === 'env') {
    if (!Object.hasOwn(context.env, ref.name)) {
      throw new TemplateError(`环境变量 ${ref.name} 未定义，${describeAvailable(Object.keys(context.env))}`)
    }
    return context.env[ref.name] ?? ''
  }
  if (ref.scope === 'inputs') {
    if (!Object.hasOwn(context.inputs, ref.name)) {
      throw new TemplateError(`参数 ${ref.name} 没有传值，${describeAvailable(Object.keys(context.inputs))}`)
    }
    return context.inputs[ref.name] ?? null
  }
  const step = context.steps[ref.stepId]
  if (step === undefined) {
    throw new TemplateError(
      `步骤 ${ref.stepId} 尚未执行或不存在，${describeAvailable(Object.keys(context.steps))}`,
    )
  }
  if (!Object.hasOwn(step, ref.name)) {
    throw new TemplateError(
      `步骤 ${ref.stepId} 没有输出 ${ref.name}，${describeAvailable(Object.keys(step))}`,
    )
  }
  return step[ref.name] ?? null
}

function stringifyScalar(value: JsonValue, ref: TemplateRef): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  throw new TemplateError(
    `引用 ${ref.raw} 的值是 ${value === null ? 'null' : Array.isArray(value) ? '数组' : '对象'}，不能插入到字符串中；请把整个字段直接设成该引用`,
  )
}

/**
 * 解析 JSON 值里的模板。作为 JSON 叶子时，整个字符串是一个引用就保留原类型；
 * 引用嵌在字符串里则做字符串拼接。用于 body 这类需要保留数字/数组类型的场景。
 */
export function resolveTemplateValue(value: JsonValue, context: TemplateContext): JsonValue {
  if (typeof value === 'string') {
    if (!value.includes('{{')) return value
    const whole = WHOLE_REF.exec(value)
    if (whole !== null) {
      return resolveRef(parseTemplateRef(whole[1] ?? ''), context)
    }
    return resolveTemplateString(value, context)
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveTemplateValue(item, context))
  }
  if (value !== null && typeof value === 'object') {
    const resolved: Record<string, JsonValue> = {}
    for (const [key, item] of Object.entries(value)) {
      resolved[key] = resolveTemplateValue(item, context)
    }
    return resolved
  }
  return value
}

/** 解析字符串模板，所有引用都会转成字符串。 */
export function resolveTemplateString(text: string, context: TemplateContext): string {
  if (!text.includes('{{')) {
    return text
  }
  const whole = WHOLE_REF.exec(text)
  if (whole !== null) {
    const ref = parseTemplateRef(whole[1] ?? '')
    return stringifyScalar(resolveRef(ref, context), ref)
  }
  const leftovers = text.replace(INLINE_REF, '')
  if (leftovers.includes('{{') || leftovers.includes('}}')) {
    throw new TemplateError(`模板 ${text} 中存在不完整的 {{ }} 引用`)
  }
  return text.replace(INLINE_REF, (_match, expression: string) => {
    const ref = parseTemplateRef(expression)
    return stringifyScalar(resolveRef(ref, context), ref)
  })
}

/**
 * 收集一个 JSON 值里出现的所有模板引用，用于发布前校验。
 * 语法错误会直接抛出，避免坏模板被静默保存。
 */
export function collectTemplateRefs(value: JsonValue): TemplateRef[] {
  const refs: TemplateRef[] = []
  collectInto(value, refs)
  return refs
}

function collectInto(value: JsonValue, refs: TemplateRef[]): void {
  if (typeof value === 'string') {
    if (!value.includes('{{')) return
    const whole = WHOLE_REF.exec(value)
    if (whole !== null) {
      refs.push(parseTemplateRef(whole[1] ?? ''))
      return
    }
    const leftovers = value.replace(INLINE_REF, '')
    if (leftovers.includes('{{') || leftovers.includes('}}')) {
      throw new TemplateError(`模板 ${value} 中存在不完整的 {{ }} 引用`)
    }
    for (const match of value.matchAll(INLINE_REF)) {
      refs.push(parseTemplateRef(match[1] ?? ''))
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectInto(item, refs)
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) collectInto(item, refs)
  }
}
