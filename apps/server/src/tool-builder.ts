import {
  createEmptyInputSchema,
  detectCodecs,
  isEncodedValue,
  isSensitiveHeader,
  makeEncodedValue,
  parseUrlToSpec,
  type BindingSuggestion,
  type Codec,
  type FormFieldSpec,
  type HttpStepSpec,
  type JsonValue,
  type RequestBodySpec,
  type StructuredUrlSpec,
  type ToolSpec,
} from '@webxport/core'

export type { BindingSuggestion } from '@webxport/core'

import type { BlobStore } from './blob-store.js'
import type { ExchangeRow } from './db.js'

const HOP_BY_HOP_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'accept-encoding',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
])

const MAX_RESPONSE_JSON_BYTES = 5 * 1024 * 1024
const MAX_LEAVES = 500
const MAX_SUGGESTIONS = 8

export interface ExchangeInput {
  readonly id: string
  readonly seq: number
  readonly method: string
  readonly url: string
  readonly requestHeaders: readonly (readonly [string, string])[]
  readonly requestContentType: string | null
  readonly requestBody: Buffer | null
  readonly responseHeaders: readonly (readonly [string, string])[]
  readonly responseContentType: string | null
  readonly responseBody: Buffer | null
}

function parseStoredHeaders(raw: string): [string, string][] {
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed)) return []
  return parsed.filter(
    (item): item is [string, string] =>
      Array.isArray(item) &&
      item.length === 2 &&
      typeof item[0] === 'string' &&
      typeof item[1] === 'string',
  )
}

/** 把数据库里的 exchange 行转换成工具生成器需要的输入。 */
export function exchangeRowToInput(blobs: BlobStore, row: ExchangeRow): ExchangeInput {
  return {
    id: row.id,
    seq: row.seq,
    method: row.method,
    url: row.url,
    requestHeaders: parseStoredHeaders(row.request_headers),
    requestContentType: row.request_content_type,
    requestBody: row.request_body_blob === null ? null : blobs.get(row.request_body_blob),
    responseHeaders: parseStoredHeaders(row.response_headers),
    responseContentType: row.response_content_type,
    responseBody: row.response_body_blob === null ? null : blobs.get(row.response_body_blob),
  }
}

export interface AutoEnvVar {
  readonly name: string
  readonly value: string
}

export interface BuiltToolSpec {
  readonly spec: ToolSpec
  readonly warnings: readonly string[]
  readonly envVars: readonly AutoEnvVar[]
  readonly envByHeader: ReadonlyMap<string, string>
  readonly suggestions: readonly BindingSuggestion[]
}

interface LeafValue {
  readonly text: string
  readonly path: string
  readonly segments: readonly (string | number)[]
  readonly key: string
}

function headerValue(
  headers: readonly (readonly [string, string])[],
  name: string,
): string | null {
  const lower = name.toLowerCase()
  const found = headers.find(([headerName]) => headerName.toLowerCase() === lower)
  return found?.[1] ?? null
}

function isJsonContentType(contentType: string | null): boolean {
  return contentType !== null && contentType.toLowerCase().includes('json')
}

function parseJsonBuffer(buffer: Buffer | null, contentType: string | null): JsonValue | null {
  if (buffer === null || buffer.length === 0 || !isJsonContentType(contentType)) return null
  if (buffer.length > MAX_RESPONSE_JSON_BYTES) return null
  try {
    return JSON.parse(buffer.toString('utf8')) as JsonValue
  } catch {
    return null
  }
}

function shouldAutoEncode(codecs: readonly Codec[]): boolean {
  // 只有 json/form 时不算真正的编码，保留原字符串避免改变格式
  return codecs.some((codec) => codec !== 'json' && codec !== 'form')
}

function wrapEncodedLeaves(value: JsonValue, depth: number): JsonValue {
  if (depth > 12) return value
  if (typeof value === 'string') {
    const detected = detectCodecs(value)
    if (!shouldAutoEncode(detected.codecs)) return value
    return makeEncodedValue(detected.codecs, wrapEncodedLeaves(detected.value, depth + 1))
  }
  if (Array.isArray(value)) {
    return value.map((item) => wrapEncodedLeaves(item, depth + 1))
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, JsonValue> = {}
    for (const [key, child] of Object.entries(value)) {
      result[key] = wrapEncodedLeaves(child, depth + 1)
    }
    return result
  }
  return value
}

function isDetectableTextBody(contentType: string, buffer: Buffer): boolean {
  const lower = contentType.toLowerCase()
  if (
    lower.includes('html') ||
    lower.includes('xml') ||
    lower.includes('javascript') ||
    lower.includes('css') ||
    lower.includes('multipart/')
  ) {
    return false
  }
  return !buffer.subarray(0, 2048).includes(0)
}

export function parseFormFields(text: string): FormFieldSpec[] {
  const fields: FormFieldSpec[] = []
  for (const [name, rawValue] of new URLSearchParams(text)) {
    const detected = detectCodecs(rawValue)
    // 外层表单已解码，字段里的 JSON 仍需单独序列化，才能按内层路径编辑。
    fields.push(detected.kind === 'json' || shouldAutoEncode(detected.codecs)
      ? { name, value: detected.value, codecs: detected.codecs }
      : { name, value: rawValue, codecs: [] })
  }
  return fields
}

function parseRequestBody(exchange: ExchangeInput): RequestBodySpec | null {
  if (exchange.requestBody === null || exchange.requestBody.length === 0) return null
  const contentType = exchange.requestContentType ?? ''
  const lower = contentType.toLowerCase()
  const text = exchange.requestBody.toString('utf8')
  if (isJsonContentType(contentType)) {
    try {
      const parsed = JSON.parse(text) as JsonValue
      return { kind: 'json', value: wrapEncodedLeaves(parsed, 0) }
    } catch {
      return {
        kind: 'raw',
        contentType: contentType || 'application/octet-stream',
        base64: exchange.requestBody.toString('base64'),
      }
    }
  }
  if (lower.includes('application/x-www-form-urlencoded')) {
    return { kind: 'form', fields: parseFormFields(text) }
  }
  if (isDetectableTextBody(contentType, exchange.requestBody)) {
    const detected = detectCodecs(text)
    if (shouldAutoEncode(detected.codecs)) {
      return {
        kind: 'encoded',
        contentType: contentType || 'text/plain',
        codecs: detected.codecs,
        payloadKind: detected.kind,
        value: detected.value,
      }
    }
  }
  return {
    kind: 'raw',
    contentType: contentType || 'application/octet-stream',
    base64: exchange.requestBody.toString('base64'),
  }
}

function buildUrlSpec(raw: string): StructuredUrlSpec {
  return parseUrlToSpec(raw, shouldAutoEncode)
}

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

export function isValidEnvName(name: string): boolean {
  return ENV_NAME_PATTERN.test(name)
}

/** 请求头名转成合法的环境变量名，例如 authorization -> AUTHORIZATION。 */
export function envNameForHeader(header: string): string {
  const cleaned = header
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  const named = cleaned === '' ? 'CREDENTIAL' : cleaned
  return /^[A-Z_]/.test(named) ? named : `H_${named}`
}

/** 拆分凭证头的前缀和值；`Bearer abc` -> prefix `Bearer `，value `abc`。 */
export function splitCredentialValue(
  header: string,
  rawValue: string,
): { readonly prefix: string; readonly value: string } {
  const trimmed = rawValue.trim()
  if (header.toLowerCase() === 'authorization') {
    const match = /^([A-Za-z][A-Za-z0-9._~+/-]*)\s+(.+)$/.exec(trimmed)
    const scheme = match?.[1]
    const credential = match?.[2]?.trim() ?? ''
    if (scheme !== undefined && credential !== '') {
      return { prefix: `${scheme} `, value: credential }
    }
  }
  return { prefix: '', value: trimmed }
}

function toJsonPath(segments: readonly (string | number)[]): string {
  let path = '$'
  for (const segment of segments) {
    if (typeof segment === 'number') {
      path += `[${segment}]`
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(segment)) {
      path += `.${segment}`
      continue
    }
    path += `['${segment.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']`
  }
  return path
}

function collectLeaves(
  value: JsonValue,
  segments: (string | number)[],
  key: string,
  output: LeafValue[],
  depth: number,
): void {
  if (output.length >= MAX_LEAVES || depth > 10) return
  if (typeof value === 'string') {
    const text = value.trim()
    if (text.length >= 2 && text.length <= 200 && !/\s/.test(text)) {
      output.push({ text, path: toJsonPath(segments), segments: [...segments], key })
    }
    return
  }
  if (typeof value === 'number') {
    const text = String(value)
    if (text.length >= 4) {
      output.push({ text, path: toJsonPath(segments), segments: [...segments], key })
    }
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      collectLeaves(item, [...segments, index], key, output, depth + 1)
    })
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value)) {
      if (childValue === undefined) continue
      collectLeaves(childValue, [...segments, childKey], childKey, output, depth + 1)
    }
  }
}

function sanitizeName(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+/, '')
  const named = cleaned.length > 0 ? cleaned : 'value'
  return /^[A-Za-z]/.test(named) ? named : `v_${named}`
}

function uniqueExtractName(
  sourceStepId: string,
  key: string,
  used: Map<string, Set<string>>,
): string {
  let names = used.get(sourceStepId)
  if (names === undefined) {
    names = new Set()
    used.set(sourceStepId, names)
  }
  const base = sanitizeName(key) === 'status' ? 'status_value' : sanitizeName(key)
  let candidate = base
  let index = 2
  while (names.has(candidate)) {
    candidate = `${base}${index}`
    index += 1
  }
  names.add(candidate)
  return candidate
}

function filenameFromDisposition(header: string | null): string | null {
  if (header === null) return null
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (utf8?.[1] !== undefined) {
    try {
      return decodeURIComponent(utf8[1])
    } catch {
      return utf8[1]
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header)
  return plain?.[1] ?? null
}

/**
 * 把一批录制请求转换成可执行的多步 Tool Spec。
 * 凭证头会自动抽取成环境变量并写入 {{ env.NAME }}，保证生成后可以直接试跑。
 */
export function buildToolSpec(environmentId: string, exchanges: readonly ExchangeInput[]): BuiltToolSpec {
  if (exchanges.length === 0) {
    throw new Error('至少需要选择一个请求')
  }
  const ordered = [...exchanges].sort((left, right) => left.seq - right.seq)
  const responseJson: (JsonValue | null)[] = ordered.map((exchange) =>
    parseJsonBuffer(exchange.responseBody, exchange.responseContentType),
  )

  const envByHeader = new Map<string, string>()
  const envValues = new Map<string, string>()
  const usedEnvNames = new Set<string>()
  const conflictHeaders = new Set<string>()

  const bindHeader = (name: string, value: string): [string, string] => {
    const lower = name.toLowerCase()
    let envName = envByHeader.get(lower)
    if (envName === undefined) {
      const base = envNameForHeader(name)
      let candidate = base
      let suffix = 2
      while (usedEnvNames.has(candidate)) {
        candidate = `${base}_${suffix}`
        suffix += 1
      }
      envName = candidate
      usedEnvNames.add(envName)
      envByHeader.set(lower, envName)
    }
    const credential = splitCredentialValue(name, value)
    const previous = envValues.get(envName)
    if (previous !== undefined && previous !== credential.value) {
      conflictHeaders.add(name)
    }
    envValues.set(envName, credential.value)
    return [name, `${credential.prefix}{{ env.${envName} }}`]
  }

  const steps: HttpStepSpec[] = ordered.map((exchange, index) => {
    const headers: [string, string][] = []
    for (const [name, value] of exchange.requestHeaders) {
      if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue
      if (!isSensitiveHeader(name) || value.trim() === '') {
        headers.push([name, value])
        continue
      }
      headers.push(bindHeader(name, value))
    }
    return {
      kind: 'http',
      id: `step${index + 1}`,
      sourceExchangeId: exchange.id,
      request: {
        method: exchange.method.toUpperCase(),
        url: buildUrlSpec(exchange.url),
        headers,
        body: parseRequestBody(exchange),
      },
      extract: {},
    }
  })

  const warnings: string[] = []
  for (const header of conflictHeaders) {
    warnings.push(`凭证头 ${header} 在不同请求里的值不同，已统一使用录制中最后一次的值。`)
  }

  const suggestions = buildSuggestions(steps, responseJson)
  const lastExchange = ordered[ordered.length - 1]
  const lastStepId = steps[steps.length - 1]?.id ?? 'step1'
  const lastContentType = lastExchange?.responseContentType ?? ''
  const looksLikeFile =
    !isJsonContentType(lastContentType) &&
    (lastContentType.includes('csv') ||
      lastContentType.includes('octet-stream') ||
      lastContentType.includes('pdf') ||
      lastContentType.includes('zip') ||
      lastContentType.startsWith('text/') ||
      headerValue(lastExchange?.responseHeaders ?? [], 'content-disposition') !== null)
  const dispositionName = filenameFromDisposition(
    headerValue(lastExchange?.responseHeaders ?? [], 'content-disposition'),
  )

  const spec: ToolSpec = {
    version: 2,
    environmentId,
    timeoutMs: 120_000,
    inputSchema: createEmptyInputSchema(),
    steps,
    output: looksLikeFile
      ? {
          kind: 'artifact',
          fromStep: lastStepId,
          ...(dispositionName === null ? {} : { filename: dispositionName }),
        }
      : { kind: 'json', fromStep: lastStepId, jsonPath: '$', maxBytes: 100_000 },
  }

  return {
    spec,
    warnings,
    envVars: [...envValues.entries()].map(([name, value]) => ({ name, value })),
    envByHeader,
    suggestions,
  }
}

interface TargetArray {
  readonly segments: (string | number)[]
  readonly key: string
  readonly values: string[]
}

interface ArrayProjection {
  readonly sourceStepId: string
  readonly path: string
  readonly key: string
  readonly values: string[]
}

function jsonPathChild(key: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return `.${key}`
  return `['${key.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']`
}

function scalarText(value: JsonValue): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return null
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function collectTargetArrays(
  value: JsonValue,
  segments: (string | number)[],
  key: string,
  output: TargetArray[],
  depth: number,
): void {
  if (output.length >= MAX_LEAVES || depth > 10) return
  if (isEncodedValue(value)) {
    collectTargetArrays(value.__webxport_encoded__.value, segments, key, output, depth + 1)
    return
  }
  if (Array.isArray(value)) {
    if (value.length >= 2) {
      const texts = value.map(scalarText)
      if (texts.every((text) => text !== null)) {
        output.push({ segments: [...segments], key, values: texts as string[] })
      }
    }
    value.forEach((item, index) => collectTargetArrays(item, [...segments, index], key, output, depth + 1))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value)) {
      if (child === undefined) continue
      collectTargetArrays(child, [...segments, childKey], childKey, output, depth + 1)
    }
  }
}

function collectArrayProjections(
  value: JsonValue,
  segments: (string | number)[],
  key: string,
  sourceStepId: string,
  output: ArrayProjection[],
  seenPaths: Set<string>,
  depth: number,
): void {
  if (output.length >= MAX_LEAVES || depth > 10) return
  if (Array.isArray(value)) {
    if (value.length >= 2) {
      const direct = value.map(scalarText)
      if (direct.every((text) => text !== null)) {
        const path = toJsonPath(segments)
        if (!seenPaths.has(path)) {
          seenPaths.add(path)
          output.push({ sourceStepId, path, key, values: direct as string[] })
        }
      } else if (
        value.every(
          (item) => item !== null && typeof item === 'object' && !Array.isArray(item),
        )
      ) {
        const first = value[0]
        if (first !== null && typeof first === 'object' && !Array.isArray(first)) {
          const basePath = toJsonPath(segments)
          for (const childKey of Object.keys(first)) {
            const projected = value.map((item) => {
              if (item === null || typeof item !== 'object' || Array.isArray(item)) return null
              const child = item[childKey]
              return child === undefined ? null : scalarText(child)
            })
            if (!projected.every((text): text is string => text !== null)) continue
            const path = `${basePath}[*]${jsonPathChild(childKey)}`
            if (seenPaths.has(path)) continue
            seenPaths.add(path)
            output.push({ sourceStepId, path, key: childKey, values: projected })
          }
        }
      }
    }
    value.forEach((item, index) =>
      collectArrayProjections(item, [...segments, index], key, sourceStepId, output, seenPaths, depth + 1),
    )
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value)) {
      if (child === undefined) continue
      collectArrayProjections(
        child,
        [...segments, childKey],
        childKey,
        sourceStepId,
        output,
        seenPaths,
        depth + 1,
      )
    }
  }
}

function isUnderPrefix(
  segments: readonly (string | number)[],
  prefixes: readonly (readonly (string | number)[])[],
): boolean {
  return prefixes.some(
    (prefix) =>
      prefix.length <= segments.length &&
      prefix.every((segment, index) => String(segments[index]) === String(segment)),
  )
}

function buildSuggestions(
  steps: readonly HttpStepSpec[],
  responseJson: readonly (JsonValue | null)[],
): BindingSuggestion[] {
  const suggestions: BindingSuggestion[] = []
  const seen = new Set<string>()
  const usedNames = new Map<string, Set<string>>()

  for (let index = 1; index < steps.length; index += 1) {
    const step = steps[index]
    if (step === undefined) continue

    const previousLeaves: {
      sourceStepId: string
      leaf: LeafValue
    }[] = []
    const projections: ArrayProjection[] = []
    const seenProjectionPaths = new Set<string>()
    for (let sourceIndex = 0; sourceIndex < index; sourceIndex += 1) {
      const json = responseJson[sourceIndex]
      const sourceStepId = steps[sourceIndex]?.id
      if (json === null || json === undefined || sourceStepId === undefined) continue
      const leaves: LeafValue[] = []
      collectLeaves(json, [], '', leaves, 0)
      for (const leaf of leaves) {
        previousLeaves.push({ sourceStepId, leaf })
      }
      collectArrayProjections(json, [], '', sourceStepId, projections, seenProjectionPaths, 0)
    }

    const pushSuggestion = (
      target: 'url' | 'query' | 'body',
      value: string,
      pathSegments: readonly (string | number)[],
      sourceStepId: string,
      sourceJsonPath: string,
      nameSource: string,
      multiple: boolean,
      paramName?: string,
    ): void => {
      if (suggestions.length >= MAX_SUGGESTIONS) return
      const key = `${step.id}:${target}:${value}`
      if (seen.has(key)) return
      if (suggestions.some((item) => item.stepId === step.id && item.value === value)) return
      seen.add(key)
      suggestions.push({
        stepId: step.id,
        target,
        value,
        sourceStepId,
        sourceJsonPath,
        pathSegments,
        suggestedName: nameSource.length > 0 ? nameSource : 'value',
        extractName: uniqueExtractName(sourceStepId, nameSource, usedNames),
        ...(multiple ? { multiple: true } : {}),
        ...(paramName === undefined ? {} : { paramName }),
      })
    }

    const urlSpec = step.request.url
    if (typeof urlSpec === 'string') {
      for (const { sourceStepId, leaf } of previousLeaves) {
        if (urlSpec.includes(leaf.text)) {
          pushSuggestion('url', leaf.text, [], sourceStepId, leaf.path, leaf.key, false)
        }
      }
    } else {
      for (const { sourceStepId, leaf } of previousLeaves) {
        if (urlSpec.base.includes(leaf.text)) {
          pushSuggestion('url', leaf.text, [], sourceStepId, leaf.path, leaf.key, false)
        }
      }
      for (const param of urlSpec.query) {
        if (param.codecs.length > 0 || typeof param.value !== 'string') continue
        const match = previousLeaves.find((item) => item.leaf.text === param.value)
        if (match !== undefined) {
          pushSuggestion(
            'query',
            param.value,
            [],
            match.sourceStepId,
            match.leaf.path,
            param.name,
            false,
            param.name,
          )
        }
      }
    }

    if (step.request.body?.kind === 'json') {
      const boundArrays: (string | number)[][] = []
      const targetArrays: TargetArray[] = []
      collectTargetArrays(step.request.body.value, [], '', targetArrays, 0)
      for (const targetArray of targetArrays) {
        const match = projections.find((projection) =>
          sameValues(projection.values, targetArray.values),
        )
        if (match === undefined) continue
        boundArrays.push(targetArray.segments)
        pushSuggestion(
          'body',
          targetArray.values.join(','),
          targetArray.segments,
          match.sourceStepId,
          match.path,
          targetArray.key,
          true,
        )
      }

      const bodyLeaves: { segments: (string | number)[]; value: string }[] = []
      collectBodyLeaves(step.request.body.value, [], bodyLeaves, 0)
      for (const bodyLeaf of bodyLeaves) {
        if (isUnderPrefix(bodyLeaf.segments, boundArrays)) continue
        const match = previousLeaves.find((item) => item.leaf.text === bodyLeaf.value)
        if (match !== undefined) {
          pushSuggestion(
            'body',
            bodyLeaf.value,
            bodyLeaf.segments,
            match.sourceStepId,
            match.leaf.path,
            match.leaf.key,
            false,
          )
        }
      }
    }
  }

  return suggestions
}

function collectBodyLeaves(
  value: JsonValue,
  segments: (string | number)[],
  output: { segments: (string | number)[]; value: string }[],
  depth: number,
): void {
  if (output.length >= MAX_LEAVES || depth > 10) return
  if (isEncodedValue(value)) {
    collectBodyLeaves(value.__webxport_encoded__.value, segments, output, depth + 1)
    return
  }
  if (typeof value === 'string') {
    if (value.length >= 2 && value.length <= 200 && !value.includes('{{')) {
      output.push({ segments: [...segments], value })
    }
    return
  }
  if (typeof value === 'number') {
    output.push({ segments: [...segments], value: String(value) })
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectBodyLeaves(item, [...segments, index], output, depth + 1))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (child === undefined) continue
      collectBodyLeaves(child, [...segments, key], output, depth + 1)
    }
  }
}
