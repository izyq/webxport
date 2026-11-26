import {
  decodeChain,
  isSensitiveHeader,
  parseTemplateRef,
  readEncodedValue,
  splitRawUrl,
  type Codec,
  type InputPropertySpec,
  type JsonValue,
  type QueryParamSpec,
  type ToolSpec,
} from '@webxport/core'
import { one, type ExchangeRow } from './db.js'
import type { RouteDeps } from './route-deps.js'

type InputValue = string | number | boolean

function asInputValue(value: JsonValue, property: InputPropertySpec): InputValue | undefined {
  if (value === null || typeof value === 'object') return undefined
  const text = String(value)
  if (property.enum !== undefined && !property.enum.includes(text)) return undefined
  if (property.type === 'string') return text
  if (property.type === 'boolean') {
    if (text === 'true') return true
    if (text === 'false') return false
    return undefined
  }
  const number = Number(text)
  return text.trim() !== '' && Number.isFinite(number) ? number : undefined
}

function decoded(raw: string, codecs: readonly Codec[]): JsonValue | undefined {
  try {
    return decodeChain(raw, codecs).value
  } catch {
    return undefined
  }
}

function recordedJson(raw: string): JsonValue | undefined {
  try {
    return JSON.parse(raw) as JsonValue
  } catch {
    return undefined
  }
}

export function findRecordedInputs(
  deps: RouteDeps,
  userId: string,
  spec: ToolSpec,
): Record<string, InputValue> {
  const properties = spec.inputSchema.properties
  if (Object.keys(properties).length === 0) return {}
  const values = new Map<string, InputValue | null>()

  const remember = (expression: string, recorded: JsonValue): void => {
    const ref = parseTemplateRef(expression)
    if (ref.scope !== 'inputs' || !Object.hasOwn(properties, ref.name)) return
    const property = properties[ref.name]
    if (property === undefined) return
    const value = asInputValue(recorded, property)
    if (value === undefined) return
    const previous = values.get(ref.name)
    values.set(ref.name, previous === undefined || previous === value ? value : null)
  }

  const collect = (template: JsonValue, recorded: JsonValue | undefined): void => {
    if (recorded === undefined) return
    if (typeof template === 'string' && template.includes('{{')) {
      const parts = template.split(/\{\{\s*([^{}]+?)\s*\}\}/g)
      const [prefix = '', first] = parts
      const suffix = parts.at(-1) ?? ''
      if (first === undefined) return
      if (parts.length === 3 && prefix === '' && suffix === '') {
        remember(first, recorded)
        return
      }
      if (typeof recorded !== 'string' || recorded.length < prefix.length + suffix.length ||
        !recorded.startsWith(prefix) || !recorded.endsWith(suffix)) return
      const inner = recorded.slice(prefix.length, recorded.length - suffix.length)
      const matches: [string, string][] = []
      let start = 0
      for (let index = 1; index < parts.length; index += 2) {
        const expression = parts[index]
        const separator = parts[index + 1] ?? ''
        const last = index + 2 === parts.length
        const end = last ? inner.length : inner.indexOf(separator, start)
        if (expression === undefined || end < start || (!last && separator === '')) return
        matches.push([expression, inner.slice(start, end)])
        start = end + separator.length
      }
      for (const [expression, value] of matches) remember(expression, value)
      return
    }
    if (template === null || typeof template !== 'object') return
    const wrapper = readEncodedValue(template)
    if (wrapper !== null) {
      if (typeof recorded === 'string') collect(wrapper.value, decoded(recorded, wrapper.codecs))
      return
    }
    if (recorded === null || typeof recorded !== 'object' || Array.isArray(recorded) !== Array.isArray(template)) return
    for (const [key, child] of Object.entries(template)) {
      if (Object.hasOwn(recorded, key)) collect(child, (recorded as Record<string, JsonValue>)[key])
    }
  }

  const collectFields = (
    fields: readonly QueryParamSpec[],
    recorded: Iterable<readonly [string, string]>,
  ): void => {
    const byName = new Map<string, string[]>()
    for (const [name, value] of recorded) {
      const matches = byName.get(name)
      if (matches === undefined) byName.set(name, [value])
      else matches.push(value)
    }
    for (const field of fields) {
      const raw = byName.get(field.name)?.shift()
      if (raw !== undefined) collect(field.value, decoded(raw, field.codecs))
    }
  }

  for (const step of spec.steps) {
    if (step.kind !== 'http' || step.sourceExchangeId === undefined) continue
    const source = one<Pick<ExchangeRow, 'url' | 'request_headers' | 'request_body_blob' | 'request_body_truncated'>>(
      deps.db,
      `SELECT e.url, e.request_headers, e.request_body_blob, e.request_body_truncated
       FROM exchanges e JOIN recordings r ON r.id = e.recording_id
       WHERE e.id = @id AND r.user_id = @userId AND r.environment_id = @environmentId`,
      { id: step.sourceExchangeId, userId, environmentId: spec.environmentId },
    )
    if (source === undefined) continue

    const url = step.request.url
    const recordedUrl = splitRawUrl(source.url)
    const rawUrl = typeof url === 'string' ? splitRawUrl(url) : url
    collect(rawUrl.base, recordedUrl.base)
    collect((rawUrl.hash ?? '').replace(/^#/, ''), recordedUrl.hash.slice(1))
    const query = 'query' in rawUrl ? rawUrl.query : rawUrl.params.map((field) => ({ ...field, codecs: [] }))
    collectFields(query, recordedUrl.params.map(({ name, value }) => [name, value]))

    const headers = JSON.parse(source.request_headers) as [string, string][]
    collectFields(
      step.request.headers.flatMap(([name, value]) => isSensitiveHeader(name)
        ? []
        : [{ name: name.toLowerCase(), value, codecs: [] }]),
      headers.map(([name, value]) => [name.toLowerCase(), value]),
    )

    const body = step.request.body
    const blob = source.request_body_blob
    if (body === null || body.kind === 'raw' || blob === null || source.request_body_truncated || !deps.blobs.has(blob)) continue
    const raw = deps.blobs.get(blob).toString('utf8')
    if (body.kind === 'form') {
      collectFields(body.fields.map((field) => 'name' in field
        ? field
        : { name: field[0], value: field[1], codecs: [] }), new URLSearchParams(raw))
    } else {
      collect(body.value, body.kind === 'json' ? recordedJson(raw) : decoded(raw, body.codecs))
    }
  }

  return Object.fromEntries([...values].filter((entry): entry is [string, InputValue] => entry[1] !== null))
}
