import { quote } from 'shell-quote'
import type { InputPropertySpec, InputSchemaSpec, JsonValue } from './spec.js'

export interface CurlCommandOptions {
  readonly url: string
  readonly apiKey: string
  readonly body: Record<string, JsonValue>
}

function sampleValue(property: InputPropertySpec): JsonValue {
  if (property.type === 'string') return property.enum?.[0] ?? 'string'
  if (property.type === 'number') return 0
  return false
}

/** 为 inputSchema 的每个字段生成确定性的示例值，包括非必填字段。 */
export function sampleInputBody(schema: InputSchemaSpec): Record<string, JsonValue> {
  const body: Record<string, JsonValue> = {}
  for (const [name, property] of Object.entries(schema.properties)) {
    body[name] = sampleValue(property)
  }
  return body
}

/** 生成可通过 POSIX shell 执行的 curl 命令，所有参数由 shell-quote 统一转义。 */
export function buildCurlCommand(options: CurlCommandOptions): string {
  return quote([
    'curl',
    '--request',
    'POST',
    options.url,
    '--header',
    `Authorization: Bearer ${options.apiKey}`,
    '--header',
    'Content-Type: application/json',
    '--data-raw',
    JSON.stringify(options.body),
  ])
}
