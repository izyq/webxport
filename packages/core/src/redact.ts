import type { JsonValue } from './spec.js'

const SENSITIVE_HEADER_PATTERN = /(authorization|cookie|token|secret|session|api[-_]?key|signature)/i
const MIN_SECRET_LENGTH = 8

/** 判断请求头是否可能携带凭证，日志里整值打码。 */
export function isSensitiveHeader(name: string): boolean {
  return SENSITIVE_HEADER_PATTERN.test(name)
}

function usableSecrets(secrets: readonly string[]): string[] {
  return [...new Set(secrets)]
    .filter((secret) => secret.length >= MIN_SECRET_LENGTH)
    .sort((left, right) => right.length - left.length)
}

/** 把文本中出现的环境变量值替换成 ***，避免写入运行日志和错误信息。 */
export function redactText(text: string, secrets: readonly string[]): string {
  let result = text
  for (const secret of usableSecrets(secrets)) {
    result = result.split(secret).join('***')
  }
  return result
}

/** 脱敏请求头：凭证类头整值打码，其余头替换掉环境变量值。 */
export function redactHeaders(
  headers: readonly (readonly [string, string])[],
  secrets: readonly string[],
): [string, string][] {
  return headers.map(([name, value]) => {
    if (isSensitiveHeader(name)) {
      return [name, '***']
    }
    return [name, redactText(value, secrets)]
  })
}

/** 对任意 JSON 值做字符串级脱敏，用于运行轨迹和抽取结果。 */
export function redactJsonValue(value: JsonValue, secrets: readonly string[]): JsonValue {
  if (typeof value === 'string') return redactText(value, secrets)
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, secrets))
  if (value !== null && typeof value === 'object') {
    const result: Record<string, JsonValue> = {}
    for (const [key, item] of Object.entries(value)) {
      result[key] = redactJsonValue(item, secrets)
    }
    return result
  }
  return value
}

/** 从环境变量中收集需要脱敏的值。 */
export function secretsFromEnv(env: Readonly<Record<string, string>>): string[] {
  return usableSecrets(Object.values(env))
}
