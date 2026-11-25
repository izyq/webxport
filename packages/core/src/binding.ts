import { setDecodedAtPath, type DeepMutable } from './json-value.js'
import { parseUrlToSpec } from './url.js'
import type { BindingSuggestion, JsonValue, ToolSpec } from './spec.js'

type MutableSpec = DeepMutable<ToolSpec>

function findHttpStep(
  spec: MutableSpec,
  id: string,
): DeepMutable<Extract<ToolSpec['steps'][number], { kind: 'http' }>> | undefined {
  const step = spec.steps.find((item) => item.id === id)
  return step !== undefined && step.kind === 'http' ? step : undefined
}

/**
 * 应用一条“这个值来自上一步响应”的绑定建议：
 * 给源步骤补抽取器，并把目标位置替换成 `{{ steps.<id>.<name> }}`。
 */
export function applyBindingSuggestion(
  spec: ToolSpec,
  suggestion: BindingSuggestion,
): ToolSpec {
  const draft = JSON.parse(JSON.stringify(spec)) as MutableSpec
  const source = findHttpStep(draft, suggestion.sourceStepId)
  if (source === undefined) {
    throw new Error(`源步骤 ${suggestion.sourceStepId} 不存在`)
  }
  const target = findHttpStep(draft, suggestion.stepId)
  if (target === undefined) {
    throw new Error(`目标步骤 ${suggestion.stepId} 不存在`)
  }

  let extractName = suggestion.extractName
  let suffix = 2
  while (Object.hasOwn(source.extract, extractName)) {
    extractName = `${suggestion.extractName}${suffix}`
    suffix += 1
  }
  source.extract[extractName] = {
    from: 'body',
    jsonPath: suggestion.sourceJsonPath,
    ...(suggestion.multiple === true ? { multiple: true } : {}),
  }
  const reference = `{{ steps.${source.id}.${extractName} }}`

  if (suggestion.target === 'url') {
    if (typeof target.request.url === 'string') {
      if (!target.request.url.includes(suggestion.value)) {
        throw new Error(`步骤 ${target.id} 的 URL 中找不到 ${suggestion.value}`)
      }
      target.request.url = target.request.url
        .split(suggestion.value)
        .join(reference)
      return draft as unknown as ToolSpec
    }
    if (!target.request.url.base.includes(suggestion.value)) {
      throw new Error(`步骤 ${target.id} 的 URL base 中找不到 ${suggestion.value}`)
    }
    target.request.url.base = target.request.url.base
      .split(suggestion.value)
      .join(reference)
    return draft as unknown as ToolSpec
  }

  if (suggestion.target === 'query') {
    const paramName = suggestion.paramName
    if (paramName === undefined) {
      throw new Error('query 绑定建议缺少 paramName')
    }
    const currentUrl = target.request.url
    const structured =
      typeof currentUrl === 'string'
        ? (() => {
            const parsed = parseUrlToSpec(currentUrl, () => false)
            const mutable = {
              kind: 'structured' as const,
              base: parsed.base,
              query: parsed.query.map((item) => ({
                name: item.name,
                value: JSON.parse(JSON.stringify(item.value)) as JsonValue,
                codecs: [...item.codecs],
              })),
              ...(parsed.hash === undefined ? {} : { hash: parsed.hash }),
            }
            return mutable
          })()
        : currentUrl
    target.request.url = structured
    const matches = structured.query.filter((item) => item.name === paramName)
    if (matches.length === 0) {
      throw new Error(`步骤 ${target.id} 没有 query 参数 ${paramName}`)
    }
    const param =
      matches.find(
        (item) => typeof item.value === 'string' && item.value === suggestion.value,
      ) ?? matches[0]
    if (param === undefined) {
      throw new Error(`步骤 ${target.id} 没有 query 参数 ${paramName}`)
    }
    param.value = reference
    param.codecs = []
    return draft as unknown as ToolSpec
  }

  if (target.request.body?.kind !== 'json') {
    throw new Error(`步骤 ${target.id} 没有 JSON body，无法应用绑定建议`)
  }
  target.request.body.value = setDecodedAtPath(
    target.request.body.value,
    suggestion.pathSegments,
    reference,
  )
  return draft as unknown as ToolSpec
}
