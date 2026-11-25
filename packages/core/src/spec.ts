import { JSONPath } from 'jsonpath-plus'
import { z } from 'zod'
import {
  CODECS,
  ENCODED_KEY,
  isCodec,
  encodeChain,
  encodeTransportValue,
  isEncodedValue,
  readEncodedValue,
  type Codec,
} from './codec.js'
import { InputValidationError, SpecValidationError } from './errors.js'
import { isPlainObject } from './json-value.js'
import { collectTemplateRefs } from './template.js'
import type { StructuredUrlSpec } from './url.js'

/** 工具定义里允许出现的 JSON 值，禁止 undefined、函数和任意对象。 */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue }

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(jsonValueSchema),
    z.record(jsonValueSchema),
  ]),
)

export type InputValueType = 'string' | 'number' | 'boolean'

export interface InputPropertySpec {
  readonly type: InputValueType
  readonly description: string
  readonly enum?: readonly string[]
}

export interface InputSchemaSpec {
  readonly type: 'object'
  readonly properties: Readonly<Record<string, InputPropertySpec>>
  readonly required: readonly string[]
  readonly additionalProperties: false
}

export interface FormFieldSpec {
  readonly name: string
  readonly value: JsonValue
  readonly codecs: readonly Codec[]
}

export type RequestBodySpec =
  | { readonly kind: 'json'; readonly value: JsonValue }
  | {
      readonly kind: 'form'
      readonly fields: readonly (readonly [string, string])[] | readonly FormFieldSpec[]
    }
  | { readonly kind: 'raw'; readonly contentType: string; readonly base64: string }
  | {
      readonly kind: 'encoded'
      readonly contentType: string
      readonly codecs: readonly Codec[]
      readonly payloadKind: 'json' | 'form' | 'text'
      readonly value: JsonValue
    }

export type UrlSpec = string | StructuredUrlSpec

export interface HttpRequestSpec {
  readonly method: string
  readonly url: UrlSpec
  readonly headers: readonly (readonly [string, string])[]
  readonly body: RequestBodySpec | null
}

export type Extractor =
  | { readonly from: 'body'; readonly jsonPath: string; readonly multiple?: boolean }
  | { readonly from: 'header'; readonly name: string }
  | { readonly from: 'status' }

export type ScriptPhase = 'pre' | 'post'
export type HttpStepScripts = Readonly<Partial<Record<ScriptPhase, { readonly code: string }>>>
export const MAX_SCRIPT_CODE_BYTES = 64 * 1024

export interface HttpStepSpec {
  readonly kind: 'http'
  readonly id: string
  /** 录制来源，仅用于编辑器预览，不参与执行。 */
  readonly sourceExchangeId?: string
  readonly request: HttpRequestSpec
  readonly extract: Readonly<Record<string, Extractor>>
  readonly acceptStatus?: readonly number[]
  readonly scripts?: HttpStepScripts
}

export interface PollStepSpec {
  readonly kind: 'poll'
  readonly id: string
  /** 被轮询的 http 步骤，必须是前面的 GET/HEAD 步骤。 */
  readonly sourceStepId: string
  readonly until: { readonly path: string; readonly equals: JsonValue }
  readonly failIf?: { readonly path: string; readonly equals: JsonValue }
  readonly intervalMs: number
  readonly timeoutMs: number
}

export type ToolStepSpec = HttpStepSpec | PollStepSpec

export type ToolOutputSpec =
  | {
      readonly kind: 'json'
      readonly fromStep: string
      readonly jsonPath: string
      readonly maxBytes: number
    }
  | { readonly kind: 'artifact'; readonly fromStep: string; readonly filename?: string }

export interface ToolSpec {
  /** v2 增加结构化 URL 和编码链，v3 增加 HTTP 步骤脚本。 */
  readonly version: 1 | 2 | 3
  readonly environmentId: string
  readonly timeoutMs: number
  readonly inputSchema: InputSchemaSpec
  readonly steps: readonly ToolStepSpec[]
  readonly output: ToolOutputSpec
}

/** 从录制生成工具时，后端给出的“这个值可能来自上一步响应”的绑定建议。 */
export interface BindingSuggestion {
  readonly stepId: string
  readonly target: 'url' | 'query' | 'body'
  readonly value: string
  readonly sourceStepId: string
  readonly sourceJsonPath: string
  readonly pathSegments: readonly (string | number)[]
  readonly suggestedName: string
  readonly extractName: string
  /** target=query 时，被替换的 query 参数名。 */
  readonly paramName?: string
  /** 目标是一个数组时，抽取器需要启用 multiple。 */
  readonly multiple?: boolean
}

export interface McpInputSchema {
  readonly type: 'object'
  readonly properties: Record<
    string,
    { readonly type: InputValueType; readonly description: string; readonly enum?: readonly string[] }
  >
  readonly required: string[]
  readonly additionalProperties: false
}

const INPUT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const STEP_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const EXTRACT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/

export function isSupportedHttpMethod(method: string): boolean {
  return /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method)
}

const inputPropertySchema = z
  .object({
    type: z.enum(['string', 'number', 'boolean']),
    description: z.string().min(1),
    enum: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict()

const inputSchemaSpecSchema = z
  .object({
    type: z.literal('object'),
    properties: z.record(inputPropertySchema),
    required: z.array(z.string()),
    additionalProperties: z.literal(false),
  })
  .strict()

const headerPairSchema = z.tuple([z.string().min(1), z.string()])
const codecSchema = z.enum(CODECS)

const structuredUrlSchema = z
  .object({
    kind: z.literal('structured'),
    base: z.string().min(1),
    query: z.array(
      z
        .object({
          name: z.string().min(1),
          value: jsonValueSchema,
          codecs: z.array(codecSchema),
        })
        .strict(),
    ),
    hash: z.string().optional(),
  })
  .strict()

const urlSchema = z.union([z.string().min(1), structuredUrlSchema])

const formFieldSchema = z
  .object({
    name: z.string().min(1),
    value: jsonValueSchema,
    codecs: z.array(codecSchema),
  })
  .strict()

const requestBodySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('json'), value: jsonValueSchema }).strict(),
  z
    .object({
      kind: z.literal('form'),
      fields: z.union([z.array(headerPairSchema), z.array(formFieldSchema)]),
    })
    .strict(),
  z
    .object({
      kind: z.literal('raw'),
      contentType: z.string().min(1),
      base64: z.string(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('encoded'),
      contentType: z.string().min(1),
      codecs: z.array(codecSchema).min(1),
      payloadKind: z.enum(['json', 'form', 'text']),
      value: jsonValueSchema,
    })
    .strict(),
])

const httpRequestSchema = z
  .object({
    method: z.string().min(1),
    url: urlSchema,
    headers: z.array(headerPairSchema),
    body: requestBodySchema.nullable(),
  })
  .strict()

const extractorSchema = z.discriminatedUnion('from', [
  z
    .object({
      from: z.literal('body'),
      jsonPath: z.string().min(1),
      multiple: z.boolean().optional(),
    })
    .strict(),
  z.object({ from: z.literal('header'), name: z.string().min(1) }).strict(),
  z.object({ from: z.literal('status') }).strict(),
])

const scriptSchema = z.object({
  code: z.string().refine(
    (code) => new TextEncoder().encode(code).length <= MAX_SCRIPT_CODE_BYTES,
    '脚本代码超过 64 KB',
  ),
}).strict()

const httpStepSchema = z
  .object({
    kind: z.literal('http'),
    id: z.string().min(1),
    sourceExchangeId: z.string().min(1).optional(),
    request: httpRequestSchema,
    extract: z.record(extractorSchema),
    acceptStatus: z.array(z.number().int().min(100).max(599)).min(1).optional(),
    scripts: z.object({ pre: scriptSchema.optional(), post: scriptSchema.optional() }).strict().optional(),
  })
  .strict()

const pollStepSchema = z
  .object({
    kind: z.literal('poll'),
    id: z.string().min(1),
    sourceStepId: z.string().min(1),
    until: z.object({ path: z.string().min(1), equals: jsonValueSchema }).strict(),
    failIf: z.object({ path: z.string().min(1), equals: jsonValueSchema }).strict().optional(),
    intervalMs: z.number().int().min(100).max(60000),
    timeoutMs: z.number().int().min(1000).max(300000),
  })
  .strict()

const stepSchema = z.discriminatedUnion('kind', [httpStepSchema, pollStepSchema])

const outputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('json'),
      fromStep: z.string().min(1),
      jsonPath: z.string().min(1),
      maxBytes: z.number().int().min(1024).max(10 * 1024 * 1024),
    })
    .strict(),
  z
    .object({
      kind: z.literal('artifact'),
      fromStep: z.string().min(1),
      filename: z.string().min(1).max(128).optional(),
    })
    .strict(),
])

const toolSpecSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    environmentId: z.string().min(1),
    timeoutMs: z.number().int().min(1000).max(300000),
    inputSchema: inputSchemaSpecSchema,
    steps: z.array(stepSchema).min(1).max(50),
    output: outputSchema,
  })
  .strict()

/** 构造一个没有参数的空 inputSchema。 */
export function createEmptyInputSchema(): InputSchemaSpec {
  return {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  }
}

/** 把内部 inputSchema 转成 MCP 客户端可用的标准 JSON Schema。 */
export function toMcpInputSchema(schema: InputSchemaSpec): McpInputSchema {
  const properties: McpInputSchema['properties'] = {}
  for (const [name, property] of Object.entries(schema.properties)) {
    properties[name] = {
      type: property.type,
      description: property.description,
      ...(property.enum === undefined ? {} : { enum: property.enum }),
    }
  }
  return {
    type: 'object',
    properties,
    required: [...schema.required],
    additionalProperties: false,
  }
}

function isJsonPathValid(path: string): boolean {
  try {
    JSONPath({ path, json: {}, wrap: true })
    return true
  } catch {
    return false
  }
}

function validateHeaders(headers: readonly (readonly [string, string])[], stepId: string, issues: string[]): void {
  for (const [name, value] of headers) {
    if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) {
      issues.push(`步骤 ${stepId} 的请求头 ${name} 含有换行符`)
    }
  }
}

function containsEncodedWrapper(value: JsonValue): boolean {
  if (Array.isArray(value)) return value.some(containsEncodedWrapper)
  if (isPlainObject(value)) {
    if (Object.hasOwn(value, ENCODED_KEY)) return true
    return Object.values(value).some(containsEncodedWrapper)
  }
  return false
}

function validateEncodedValues(value: JsonValue, path: string, issues: string[]): void {
  if (isPlainObject(value) && Object.hasOwn(value, ENCODED_KEY)) {
    if (!isEncodedValue(value)) {
      issues.push(`${path} 的编码包装只能包含 ${ENCODED_KEY}`)
      return
    }
    const inner = readEncodedValue(value)
    if (inner === null || inner.codecs.length === 0) {
      issues.push(`${path} 的编码配方不合法`)
      return
    }
    try {
      encodeChain(inner.value, inner.codecs)
    } catch (error) {
      issues.push(
        `${path} 的编码配方无法应用：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    validateEncodedValues(inner.value, `${path}.${ENCODED_KEY}.value`, issues)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => validateEncodedValues(item, `${path}[${index}]`, issues))
    return
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      validateEncodedValues(child, `${path}.${key}`, issues)
    }
  }
}

function validateCodecValue(
  value: JsonValue,
  codecs: readonly Codec[],
  path: string,
  issues: string[],
): void {
  for (const codec of codecs) {
    if (!isCodec(codec)) {
      issues.push(`${path} 含有不支持的编码 ${String(codec)}`)
      return
    }
  }
  try {
    encodeTransportValue(value, codecs)
  } catch (error) {
    issues.push(
      `${path} 的编码配方无法应用：${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function validateUrl(
  url: UrlSpec,
  stepId: string,
  version: ToolSpec['version'],
  issues: string[],
): void {
  if (typeof url === 'string') {
    if (!/^https?:\/\//i.test(url)) {
      issues.push(`步骤 ${stepId} 的 URL 必须以 http:// 或 https:// 开头`)
    }
    return
  }
  if (version === 1) {
    issues.push(`步骤 ${stepId} 使用了结构化 URL，需要升级到 spec v2`)
  }
  if (!/^https?:\/\//i.test(url.base)) {
    issues.push(`步骤 ${stepId} 的 URL base 必须以 http:// 或 https:// 开头`)
  }
  if (url.base.includes('?') || url.base.includes('#')) {
    issues.push(`步骤 ${stepId} 的结构化 URL base 不能包含 ? 或 #`)
  }
  for (const [index, param] of url.query.entries()) {
    if (param.name.trim() === '' || /[&=]/.test(param.name)) {
      issues.push(`步骤 ${stepId} 的第 ${index + 1} 个 query 参数名不合法`)
    }
    validateCodecValue(param.value, param.codecs, `步骤 ${stepId} 的 query.${param.name}`, issues)
  }
  if (url.hash !== undefined && url.hash.includes('#')) {
    issues.push(`步骤 ${stepId} 的 hash 字段不需要带 #`)
  }
}

function validateBody(
  body: RequestBodySpec,
  stepId: string,
  version: ToolSpec['version'],
  issues: string[],
): void {
  if (body.kind === 'json') {
    if (isEncodedValue(body.value)) {
      issues.push(`步骤 ${stepId} 的整个 JSON body 被编码，请使用 kind=encoded`)
    }
    if (version === 1 && containsEncodedWrapper(body.value)) {
      issues.push(`步骤 ${stepId} 的 JSON body 使用了编码包装，需要升级到 spec v2`)
    }
    validateEncodedValues(body.value, `步骤 ${stepId} 的 body`, issues)
    return
  }
  if (body.kind === 'raw') {
    if (body.contentType.trim().length === 0) {
      issues.push(`步骤 ${stepId} 的 raw body 缺少 contentType`)
    }
    return
  }
  if (body.kind === 'encoded') {
    if (version === 1) {
      issues.push(`步骤 ${stepId} 使用了 encoded body，需要升级到 spec v2`)
    }
    if (body.codecs.length === 0) {
      issues.push(`步骤 ${stepId} 的 encoded body 缺少编码配方`)
    }
    if (body.payloadKind === 'text' && typeof body.value !== 'string') {
      issues.push(`步骤 ${stepId} 的 encoded body 声明为 text，但 value 不是字符串`)
    }
    if (
      body.payloadKind === 'form' &&
      (body.value === null || typeof body.value !== 'object' || Array.isArray(body.value))
    ) {
      issues.push(`步骤 ${stepId} 的 encoded body 声明为 form，但 value 不是对象`)
    }
    validateCodecValue(body.value, body.codecs, `步骤 ${stepId} 的 encoded body`, issues)
    return
  }
  const fields = body.fields
  if (fields.length === 0) return
  const first = fields[0]
  if (first === undefined) return
  if (Array.isArray(first)) {
    for (const [name, value] of fields as readonly (readonly [string, string])[]) {
      if (name.trim() === '') issues.push(`步骤 ${stepId} 的 form 字段名不能为空`)
      if (/[\r\n]/.test(value)) issues.push(`步骤 ${stepId} 的 form 字段 ${name} 含有换行符`)
    }
    return
  }
  if (version === 1) {
    issues.push(`步骤 ${stepId} 使用了带编码的 form 字段，需要升级到 spec v2`)
  }
  for (const field of fields as readonly FormFieldSpec[]) {
    if (field.name.trim() === '') {
      issues.push(`步骤 ${stepId} 的 form 字段名不能为空`)
    }
    validateCodecValue(field.value, field.codecs, `步骤 ${stepId} 的 form.${field.name}`, issues)
  }
}

function collectUrlRefs(url: UrlSpec): ReturnType<typeof collectTemplateRefs> {
  if (typeof url === 'string') return collectTemplateRefs(url)
  const refs = [...collectTemplateRefs(url.base)]
  for (const param of url.query) {
    refs.push(...collectTemplateRefs(param.value))
  }
  if (url.hash !== undefined) refs.push(...collectTemplateRefs(url.hash))
  return refs
}

function collectBodyRefs(body: RequestBodySpec): ReturnType<typeof collectTemplateRefs> {
  if (body.kind === 'json') return collectTemplateRefs(body.value)
  if (body.kind === 'raw') return []
  if (body.kind === 'encoded') return collectTemplateRefs(body.value)
  const fields = body.fields
  const first = fields[0]
  if (first === undefined) return []
  if (Array.isArray(first)) {
    return (fields as readonly (readonly [string, string])[]).flatMap(([, value]) =>
      collectTemplateRefs(value),
    )
  }
  return (fields as readonly FormFieldSpec[]).flatMap((field) => collectTemplateRefs(field.value))
}

function collectStepTemplateRefs(step: HttpStepSpec): ReturnType<typeof collectTemplateRefs> {
  const refs = [...collectUrlRefs(step.request.url)]
  for (const [, value] of step.request.headers) {
    refs.push(...collectTemplateRefs(value))
  }
  if (step.request.body !== null) {
    refs.push(...collectBodyRefs(step.request.body))
  }
  const seen = new Set<string>()
  return refs.filter((ref) => {
    if (seen.has(ref.raw)) return false
    seen.add(ref.raw)
    return true
  })
}

/**
 * 语义校验：zod 只保证结构，这里检查引用关系、步骤顺序、编码链和版本约束。
 * 返回所有问题，便于编辑器一次性展示。
 */
export function validateToolSpec(spec: ToolSpec): string[] {
  const issues: string[] = []
  const properties = spec.inputSchema.properties
  const required = new Set(spec.inputSchema.required)

  for (const [name, property] of Object.entries(properties)) {
    if (!INPUT_NAME_PATTERN.test(name)) {
      issues.push(`参数名 ${name} 不合法，只允许字母、数字和下划线且以字母开头`)
    }
    if (property.description.trim().length === 0) {
      issues.push(`参数 ${name} 缺少描述`)
    }
    if (property.enum !== undefined && property.type !== 'string') {
      issues.push(`参数 ${name} 的 enum 只支持字符串类型`)
    }
  }
  for (const name of required) {
    if (!(name in properties)) {
      issues.push(`required 中的 ${name} 不在 properties 里`)
    }
  }
  if (new Set(spec.inputSchema.required).size !== spec.inputSchema.required.length) {
    issues.push('required 中存在重复项')
  }

  const stepIds = new Set<string>()
  const extractsByStep = new Map<string, Set<string>>()
  const httpSteps = new Map<string, HttpStepSpec>()

  for (const step of spec.steps) {
    if (!STEP_ID_PATTERN.test(step.id)) {
      issues.push(`步骤 id ${step.id} 不合法`)
    }
    if (stepIds.has(step.id)) {
      issues.push(`步骤 id ${step.id} 重复`)
    }

    if (step.kind === 'http') {
      validateHeaders(step.request.headers, step.id, issues)
      const method = step.request.method.toUpperCase()
      if (!isSupportedHttpMethod(method)) {
        issues.push(`步骤 ${step.id} 的 method ${step.request.method} 不受支持`)
      }
      if (step.scripts !== undefined && spec.version !== 3) {
        issues.push(`步骤 ${step.id} 的 scripts 需要 spec v3`)
      }
      validateUrl(step.request.url, step.id, spec.version, issues)
      if (step.request.body !== null) {
        validateBody(step.request.body, step.id, spec.version, issues)
      }

      let refs: ReturnType<typeof collectTemplateRefs>
      try {
        refs = collectStepTemplateRefs(step)
      } catch (error) {
        issues.push(error instanceof Error ? error.message : `步骤 ${step.id} 的模板不合法`)
        refs = []
      }
      for (const ref of refs) {
        if (ref.scope === 'inputs') {
          if (!(ref.name in properties)) {
            issues.push(`步骤 ${step.id} 引用了未声明的参数 inputs.${ref.name}`)
          }
        } else if (ref.scope === 'env') {
          if (!ENV_NAME_PATTERN.test(ref.name)) {
            issues.push(`步骤 ${step.id} 引用了不合法的环境变量名 env.${ref.name}`)
          }
        } else {
          const stepExtracts = extractsByStep.get(ref.stepId)
          if (stepExtracts === undefined) {
            issues.push(`步骤 ${step.id} 引用了不存在或尚未执行的步骤 ${ref.stepId}`)
          } else if (
            httpSteps.get(ref.stepId)?.scripts === undefined &&
            ref.name !== 'status' &&
            !stepExtracts.has(ref.name)
          ) {
            issues.push(`步骤 ${step.id} 引用了步骤 ${ref.stepId} 未声明的输出 ${ref.name}`)
          }
        }
      }

      const extractNames = new Set<string>()
      for (const [name, extractor] of Object.entries(step.extract)) {
        if (!EXTRACT_NAME_PATTERN.test(name)) {
          issues.push(`步骤 ${step.id} 的输出名 ${name} 不合法`)
        }
        if (name === 'status') {
          issues.push(`步骤 ${step.id} 的输出名不能是保留字 status`)
        }
        if (extractNames.has(name)) {
          issues.push(`步骤 ${step.id} 的输出名 ${name} 重复`)
        }
        extractNames.add(name)
        if (extractor.from === 'body' && !isJsonPathValid(extractor.jsonPath)) {
          issues.push(`步骤 ${step.id} 的 JSONPath ${extractor.jsonPath} 无法解析`)
        }
      }
      extractsByStep.set(step.id, extractNames)
      httpSteps.set(step.id, step)
    } else {
      const source = httpSteps.get(step.sourceStepId)
      if (source === undefined) {
        issues.push(`轮询步骤 ${step.id} 引用的步骤 ${step.sourceStepId} 不存在或不在它之前`)
      } else if (!/^(GET|HEAD)$/.test(source.request.method.toUpperCase())) {
        issues.push(`轮询步骤 ${step.id} 只能轮询 GET/HEAD 步骤，避免重复产生副作用`)
      }
      if (!isJsonPathValid(step.until.path)) {
        issues.push(`轮询步骤 ${step.id} 的 until.path 无法解析`)
      }
      if (step.failIf !== undefined && !isJsonPathValid(step.failIf.path)) {
        issues.push(`轮询步骤 ${step.id} 的 failIf.path 无法解析`)
      }
      extractsByStep.set(step.id, new Set())
    }
    stepIds.add(step.id)
  }

  const outputStep = httpSteps.get(spec.output.fromStep)
  if (outputStep === undefined) {
    issues.push(`输出引用的步骤 ${spec.output.fromStep} 不存在或不是 http 步骤`)
  }
  if (spec.output.kind === 'json' && !isJsonPathValid(spec.output.jsonPath)) {
    issues.push(`输出的 JSONPath ${spec.output.jsonPath} 无法解析`)
  }
  if (
    spec.output.kind === 'artifact' &&
    spec.output.filename !== undefined &&
    !/^[^/\\\u0000]{1,128}$/.test(spec.output.filename)
  ) {
    issues.push('artifact 文件名不能包含路径分隔符')
  }

  return issues
}

/** 解析并校验外部传入的 Tool Spec，任何不合法都会抛出带完整问题列表的错误。 */
export function parseToolSpec(input: unknown): ToolSpec {
  const result = toolSpecSchema.safeParse(input)
  if (!result.success) {
    const issues = result.error.issues.map(
      (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
    )
    throw new SpecValidationError(issues)
  }
  const spec: ToolSpec = result.data
  const issues = validateToolSpec(spec)
  if (issues.length > 0) {
    throw new SpecValidationError(issues)
  }
  return spec
}

function assertInputType(name: string, property: InputPropertySpec, value: JsonValue): void {
  if (property.type === 'string') {
    if (typeof value !== 'string') {
      throw new InputValidationError(`参数 ${name} 必须是字符串`)
    }
    return
  }
  if (property.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new InputValidationError(`参数 ${name} 必须是有限数字`)
    }
    return
  }
  if (typeof value !== 'boolean') {
    throw new InputValidationError(`参数 ${name} 必须是布尔值`)
  }
}

/** 按 inputSchema 校验调用参数，返回只包含已声明字段的新对象。 */
export function validateInputs(
  schema: InputSchemaSpec,
  inputs: JsonValue,
): Record<string, JsonValue> {
  if (inputs === null || typeof inputs !== 'object' || Array.isArray(inputs)) {
    throw new InputValidationError('调用参数必须是 JSON 对象')
  }
  for (const key of Object.keys(inputs)) {
    if (!(key in schema.properties)) {
      throw new InputValidationError(`未声明的参数 ${key}`)
    }
  }
  const normalized: Record<string, JsonValue> = {}
  for (const [name, property] of Object.entries(schema.properties)) {
    const value = inputs[name]
    if (value === undefined) {
      if (schema.required.includes(name)) {
        throw new InputValidationError(`缺少必填参数 ${name}`)
      }
      continue
    }
    assertInputType(name, property, value)
    if (property.enum !== undefined) {
      if (typeof value !== 'string' || !property.enum.includes(value)) {
        throw new InputValidationError(
          `参数 ${name} 只能取 ${property.enum.join(' / ')}，收到 ${JSON.stringify(value)}`,
        )
      }
    }
    normalized[name] = value
  }
  return normalized
}
