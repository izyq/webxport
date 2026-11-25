import { JSONPath } from 'jsonpath-plus'
import { ExtractError } from './errors.js'
import type { HttpResponseData } from './http.js'
import type { Extractor, JsonValue } from './spec.js'

function extractFromBody(
  extractor: Extract<Extractor, { from: 'body' }>,
  response: HttpResponseData,
  label: string,
): JsonValue {
  if (response.bodyKind !== 'json') {
    throw new ExtractError(
      `${label} 需要 JSON 响应，实际 content-type 是 ${response.headers['content-type'] ?? '(空)'}`,
    )
  }
  let matches: unknown[]
  try {
    matches = JSONPath({ path: extractor.jsonPath, json: response.json ?? null, wrap: true }) as unknown[]
  } catch (error) {
    throw new ExtractError(`${label} 的 JSONPath ${extractor.jsonPath} 执行失败`, error)
  }
  if (extractor.multiple === true) {
    return matches as JsonValue
  }
  if (matches.length === 0) {
    throw new ExtractError(`${label} 的 JSONPath ${extractor.jsonPath} 没有匹配到任何值`)
  }
  if (matches.length > 1) {
    throw new ExtractError(
      `${label} 的 JSONPath ${extractor.jsonPath} 匹配到 ${matches.length} 个值；需要列表时请启用 multiple`,
    )
  }
  return (matches[0] ?? null) as JsonValue
}

/** 按声明从响应中抽取一个值，失败时抛出带步骤和输出名的明确错误。 */
export function extractValue(
  extractor: Extractor,
  response: HttpResponseData,
  stepId: string,
  name: string,
): JsonValue {
  const label = `步骤 ${stepId} 的输出 ${name}`
  if (extractor.from === 'status') {
    return response.status
  }
  if (extractor.from === 'header') {
    const value = response.headers[extractor.name.toLowerCase()]
    if (value === undefined) {
      throw new ExtractError(`${label} 需要的响应头 ${extractor.name} 不存在`)
    }
    return value
  }
  return extractFromBody(extractor, response, label)
}

/** 按 JSONPath 读取响应中的一个值，用于轮询条件和输出预览。 */
export function readJsonPath(json: JsonValue, path: string): JsonValue[] {
  try {
    return JSONPath({ path, json, wrap: true }) as JsonValue[]
  } catch (error) {
    throw new ExtractError(`JSONPath ${path} 执行失败`, error)
  }
}
