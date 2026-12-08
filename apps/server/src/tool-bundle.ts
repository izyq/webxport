import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  collectTemplateRefs,
  parseToolSpec,
  SpecValidationError,
  type HttpStepSpec,
  type JsonValue,
  type ToolSpec,
  type UrlSpec,
} from '@webxport/core'
import { ApiError, conflict, notFound } from './api-errors.js'
import {
  apiSegmentSchema,
  deriveEnvironmentSegment,
  toolApiPath,
  uniqueEnvironmentSegment,
} from './api-path.js'
import { decryptString } from './crypto.js'
import {
  isUniqueConstraintError,
  many,
  one,
  run,
  type Db,
  type EnvironmentRow,
  type EnvVarRow,
  type ToolRow,
  type ToolVersionRow,
} from './db.js'
import { upsertEnvVars } from './env-vars.js'
import type { RouteDeps } from './route-deps.js'
import { analyzeScriptRequestDomains } from './tool-bundle-script-domains.js'
import { toolSlugSchema } from './tool-slug.js'

export const BUNDLE_FORMAT = 'webxport-capability-bundle'
export const BUNDLE_FORMAT_VERSION = 1
export const MAX_BUNDLE_BYTES = 10 * 1024 * 1024
export const IMPORT_BODY_LIMIT = MAX_BUNDLE_BYTES + 1024 * 1024
export const MAX_BUNDLE_VARIABLES = 200
export const MAX_BUNDLE_TOOLS = 200

const MAX_TOOL_SLUG_LENGTH = 128
const MAX_TOOL_SEGMENT_LENGTH = 128
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const ENVIRONMENT_SEGMENT_PATTERN = /^[a-z][a-z0-9]*$/
const PREVIEW_ENVIRONMENT_ID = 'webxport-bundle-preview'

export type ToolBundleStatus = 'draft' | 'enabled' | 'disabled'
export type VariableAction = 'create' | 'keep' | 'override' | 'skip'
export type ToolImportAction = 'create' | 'copy' | 'skip'

export interface ToolBundleEnvironment {
  readonly name: string
  readonly startUrl: string
  readonly apiSegment: string
}

export interface ToolBundleVariable {
  readonly name: string
  readonly value: string
}

export interface ToolBundleTool {
  readonly name: string
  readonly description: string
  readonly slug: string
  readonly apiSegment: string
  readonly status: ToolBundleStatus
  /** 已移除 environmentId 和 HTTP 步骤 sourceExchangeId 的发布定义。 */
  readonly publishedSpec: ToolSpec | null
  /** 已移除 environmentId 和 HTTP 步骤 sourceExchangeId 的草稿定义。 */
  readonly draftSpec: ToolSpec | null
}

export interface ParsedToolBundle {
  readonly environment: ToolBundleEnvironment
  readonly variables: readonly ToolBundleVariable[]
  readonly tools: readonly ToolBundleTool[]
}

export interface CapabilityToolBundle {
  readonly format: typeof BUNDLE_FORMAT
  readonly formatVersion: typeof BUNDLE_FORMAT_VERSION
  readonly exportedAt: string
  readonly environment: ToolBundleEnvironment
  readonly variables: readonly ToolBundleVariable[]
  readonly tools: readonly {
    readonly name: string
    readonly description: string
    readonly slug: string
    readonly apiSegment: string
    readonly sourceStatus: ToolBundleStatus
    readonly publishedSpec: Record<string, unknown> | null
    readonly draftSpec: Record<string, unknown> | null
  }[]
}

export type ImportTarget =
  | { readonly mode: 'existing'; readonly environmentId: string }
  | { readonly mode: 'new'; readonly name: string }

export interface VariableChoice {
  readonly name: string
  readonly action: VariableAction
}

export interface ToolChoice {
  readonly slug: string
  readonly action: ToolImportAction
}

export interface ImportChoices {
  readonly variables: readonly VariableChoice[]
  readonly tools: readonly ToolChoice[]
}

export interface ImportTargetPreview {
  readonly mode: 'existing' | 'new'
  readonly environmentId: string | null
  readonly name: string
  readonly startUrl: string
  readonly apiSegment: string
  readonly apiSegmentSource: 'target' | 'bundle' | 'generated'
  readonly environmentExists: boolean
  readonly nameConflict: boolean
}

export interface ImportVariablePreview {
  readonly name: string
  readonly action: VariableAction
  readonly existsInTarget: boolean
  readonly affectsOtherTools: boolean
}

export interface ImportScriptDomainPreview {
  readonly host: string
  readonly toolName: string
  readonly version: 'published' | 'draft'
  readonly stepId: string
  readonly phase: 'pre' | 'post'
}

export interface ImportToolPreview {
  readonly index: number
  readonly sourceSlug: string
  readonly name: string
  readonly status: ToolBundleStatus
  readonly action: ToolImportAction
  readonly finalSlug: string | null
  readonly finalApiSegment: string | null
  readonly apiPath: string | null
  readonly enabled: boolean
  readonly hasPublishedSpec: boolean
  readonly hasDraftSpec: boolean
  readonly conflicts: {
    readonly slug: boolean
    readonly apiSegment: boolean
  }
}

export interface ImportPreview {
  readonly previewToken: string
  readonly target: ImportTargetPreview
  readonly domains: readonly string[]
  readonly scriptDomains: readonly ImportScriptDomainPreview[]
  readonly variables: readonly ImportVariablePreview[]
  readonly tools: readonly ImportToolPreview[]
  readonly warnings: readonly string[]
}

export interface ImportResultTool {
  readonly sourceSlug: string
  readonly name: string
  readonly status: ToolBundleStatus | 'skipped'
  readonly id: string | null
  readonly mcpSlug: string | null
  readonly apiSegment: string | null
  readonly apiPath: string | null
  readonly apiUrl: string | null
  readonly enabled: boolean
  readonly hasPublishedSpec: boolean
  readonly hasDraftSpec: boolean
}

export interface ImportResult {
  readonly environment: {
    readonly id: string
    readonly name: string
    readonly startUrl: string
    readonly apiSegment: string
    readonly created: boolean
  }
  readonly variables: readonly { readonly name: string; readonly action: VariableAction }[]
  readonly tools: readonly ImportResultTool[]
  readonly warnings: readonly string[]
}

interface ResolvedTarget {
  readonly environment: EnvironmentRow | null
  readonly name: string
  readonly startUrl: string
  readonly apiSegment: string
  readonly apiSegmentSource: 'target' | 'bundle' | 'generated'
  readonly nameConflict: boolean
}

interface AllocatedTool {
  readonly tool: ToolBundleTool
  readonly action: ToolImportAction
  readonly finalSlug: string | null
  readonly finalApiSegment: string | null
  readonly conflicts: { readonly slug: boolean; readonly apiSegment: boolean }
}

interface ResolvedPlan {
  readonly preview: ImportPreview
  readonly target: ResolvedTarget
  readonly variables: readonly {
    readonly name: string
    readonly value: string
    readonly action: VariableAction
  }[]
  readonly tools: readonly AllocatedTool[]
}

interface ImportRecordRow {
  id: string
  user_id: string
  idempotency_key: string
  request_fingerprint: string
  result_json: string
  created_at: number
}

const bundleToolSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    description: z.string().max(2000).optional(),
    slug: toolSlugSchema,
    apiSegment: apiSegmentSchema,
    sourceStatus: z.enum(['draft', 'enabled', 'disabled']),
    publishedSpec: z.unknown(),
    draftSpec: z.unknown(),
  })
  .strict()
  .superRefine((tool, context) => {
    if (tool.publishedSpec === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['publishedSpec'],
        message: '必须提供 publishedSpec（可为 null）',
      })
    }
    if (tool.draftSpec === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['draftSpec'],
        message: '必须提供 draftSpec（可为 null）',
      })
    }
  })

const bundleSchema = z
  .object({
    format: z.literal(BUNDLE_FORMAT),
    formatVersion: z.literal(BUNDLE_FORMAT_VERSION),
    exportedAt: z.string().optional(),
    environment: z
      .object({
        name: z.string().trim().min(1).max(100),
        startUrl: z.string().min(1),
        apiSegment: z.string().min(1).max(48),
      })
      .strict(),
    variables: z
      .array(
        z
          .object({
            name: z.string().min(1).max(100),
            value: z.string(),
          })
          .strict(),
      )
      .max(MAX_BUNDLE_VARIABLES, `工具包最多包含 ${MAX_BUNDLE_VARIABLES} 个环境变量`),
    tools: z
      .array(bundleToolSchema)
      .min(1, '工具包至少需要包含 1 个工具')
      .max(MAX_BUNDLE_TOOLS, `工具包最多包含 ${MAX_BUNDLE_TOOLS} 个工具`),
  })
  .strict()

/** 把 zod 的数组路径格式化成 tools[0].slug 形式，便于定位包内重复和非法字段。 */
function formatIssuePath(path: readonly (string | number)[]): string {
  let formatted = ''
  for (const part of path) {
    if (typeof part === 'number') formatted += `[${part}]`
    else formatted += formatted === '' ? part : `.${part}`
  }
  return formatted === '' ? '(bundle)' : formatted
}

function bundleInvalid(message: string): ApiError {
  return new ApiError(400, 'BUNDLE_INVALID', message)
}

function bundleTooLarge(actualBytes: number): ApiError {
  return new ApiError(
    413,
    'BUNDLE_TOO_LARGE',
    `工具包大小超过 10 MiB 上限（实际 ${actualBytes} 字节）`,
  )
}

export function bundleByteLength(value: unknown): number {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) throw bundleInvalid('工具包不是合法的 JSON 值')
  return Buffer.byteLength(serialized, 'utf8')
}

function assertBundleSize(value: unknown): void {
  const bytes = bundleByteLength(value)
  if (bytes > MAX_BUNDLE_BYTES) throw bundleTooLarge(bytes)
}

function assertHttpUrl(raw: string, path: string): void {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw bundleInvalid(`${path}: 不是合法 URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw bundleInvalid(`${path}: 只支持 http/https 地址`)
  }
}

/** 去掉不属于工具包的顶层环境和录制来源引用，保留其余规格字段。 */
function stripSpecFields(raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  const { environmentId: _environmentId, ...rest } = raw as Record<string, unknown>
  const steps = rest.steps
  if (Array.isArray(steps)) {
    rest.steps = steps.map((step) => {
      if (step === null || typeof step !== 'object' || Array.isArray(step)) return step
      const record = step as Record<string, unknown>
      if (record.kind !== 'http') return record
      const { sourceExchangeId: _sourceExchangeId, ...cleanStep } = record
      return cleanStep
    })
  }
  return rest
}

function parsePortableSpec(raw: unknown, path: string): ToolSpec | null {
  if (raw === null) return null
  const portable = stripSpecFields(raw)
  try {
    return parseToolSpec({ ...portable, environmentId: PREVIEW_ENVIRONMENT_ID })
  } catch (error) {
    if (error instanceof SpecValidationError) {
      throw bundleInvalid(`${path}: ${error.issues.join('；')}`)
    }
    throw error
  }
}

function parseBundleShape(input: unknown): {
  readonly environment: ToolBundleEnvironment
  readonly variables: readonly ToolBundleVariable[]
  readonly tools: readonly {
    readonly name: string
    readonly description: string
    readonly slug: string
    readonly apiSegment: string
    readonly sourceStatus: ToolBundleStatus
    readonly publishedSpec: unknown
    readonly draftSpec: unknown
  }[]
} {
  const parsed = bundleSchema.safeParse(input)
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`)
      .join('；')
    throw bundleInvalid(message)
  }
  return {
    environment: parsed.data.environment,
    variables: parsed.data.variables,
    tools: parsed.data.tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      slug: tool.slug,
      apiSegment: tool.apiSegment,
      sourceStatus: tool.sourceStatus,
      publishedSpec: tool.publishedSpec,
      draftSpec: tool.draftSpec,
    })),
  }
}

function assertBundleUniqueness(shape: ReturnType<typeof parseBundleShape>): void {
  const issues: string[] = []
  const variableIndexes = new Map<string, number>()
  shape.variables.forEach((variable, index) => {
    if (!ENV_NAME_PATTERN.test(variable.name)) {
      issues.push(
        `variables[${index}].name: ${variable.name} 不合法，只允许字母、数字和下划线且以字母或下划线开头`,
      )
    }
    const existing = variableIndexes.get(variable.name)
    if (existing !== undefined) {
      issues.push(`variables[${index}].name: 与 variables[${existing}].name 重复（${variable.name}）`)
    } else {
      variableIndexes.set(variable.name, index)
    }
  })

  const slugIndexes = new Map<string, number>()
  const segmentIndexes = new Map<string, number>()
  shape.tools.forEach((tool, index) => {
    const slugIndex = slugIndexes.get(tool.slug)
    if (slugIndex !== undefined) {
      issues.push(`tools[${index}].slug: 与 tools[${slugIndex}].slug 重复（${tool.slug}）`)
    } else {
      slugIndexes.set(tool.slug, index)
    }
    const segmentIndex = segmentIndexes.get(tool.apiSegment)
    if (segmentIndex !== undefined) {
      issues.push(
        `tools[${index}].apiSegment: 与 tools[${segmentIndex}].apiSegment 重复（${tool.apiSegment}）`,
      )
    } else {
      segmentIndexes.set(tool.apiSegment, index)
    }
  })
  if (issues.length > 0) throw bundleInvalid(issues.join('；'))
}

function assertBundleSemantics(
  shape: ReturnType<typeof parseBundleShape>,
): ParsedToolBundle {
  assertHttpUrl(shape.environment.startUrl, 'environment.startUrl')
  if (!ENVIRONMENT_SEGMENT_PATTERN.test(shape.environment.apiSegment)) {
    throw bundleInvalid('environment.apiSegment: 环境路径段格式不合法')
  }

  const tools: ToolBundleTool[] = shape.tools.map((tool, index) => {
    if (tool.sourceStatus === 'enabled' && tool.publishedSpec === null) {
      throw bundleInvalid(`tools[${index}].sourceStatus: 已启用工具必须包含 publishedSpec`)
    }
    if (tool.sourceStatus === 'draft' && tool.publishedSpec !== null) {
      throw bundleInvalid(`tools[${index}].publishedSpec: 草稿工具不能包含已发布版本`)
    }
    return {
      name: tool.name,
      description: tool.description,
      slug: tool.slug,
      apiSegment: tool.apiSegment,
      status: tool.sourceStatus,
      publishedSpec: parsePortableSpec(tool.publishedSpec, `tools[${index}].publishedSpec`),
      draftSpec: parsePortableSpec(tool.draftSpec, `tools[${index}].draftSpec`),
    }
  })

  return { environment: shape.environment, variables: shape.variables, tools }
}

/** 结构、大小、重复项、状态组合和工具定义都在这里统一校验。 */
export function parseToolBundle(input: unknown): ParsedToolBundle {
  assertBundleSize(input)
  const shape = parseBundleShape(input)
  assertBundleUniqueness(shape)
  return assertBundleSemantics(shape)
}

/** 导出时把存储的 ToolSpec 转成不含环境和录制引用的可携带对象。 */
export function portableSpec(spec: ToolSpec): Record<string, unknown> {
  const { environmentId: _environmentId, ...rest } = spec
  return {
    ...rest,
    steps: spec.steps.map((step) => {
      if (step.kind !== 'http') return step
      const { sourceExchangeId: _sourceExchangeId, ...cleanStep } = step
      return cleanStep
    }),
  }
}

function parseStoredSpec(raw: string | null, label: string): ToolSpec | null {
  if (raw === null) return null
  try {
    return parseToolSpec(JSON.parse(raw) as unknown)
  } catch (error) {
    if (error instanceof SpecValidationError) {
      throw bundleInvalid(`${label}: ${error.issues.join('；')}`)
    }
    throw error
  }
}

export interface BuildToolBundleInput {
  readonly environment: EnvironmentRow
  readonly tools: readonly ToolRow[]
  readonly variables: readonly EnvVarRow[]
  readonly versions: ReadonlyMap<string, ToolVersionRow>
  readonly masterKey: Buffer
}

/** 组装导出包；调用方应放在数据库事务中执行以获得一致读取。 */
export function buildToolBundle(input: BuildToolBundleInput): CapabilityToolBundle {
  if (input.tools.length > MAX_BUNDLE_TOOLS) {
    throw bundleInvalid(`工具包最多包含 ${MAX_BUNDLE_TOOLS} 个工具`)
  }
  if (input.variables.length > MAX_BUNDLE_VARIABLES) {
    throw bundleInvalid(`工具包最多包含 ${MAX_BUNDLE_VARIABLES} 个环境变量`)
  }
  const variables: ToolBundleVariable[] = input.variables.map((variable) => ({
    name: variable.name,
    value: decryptString(variable.value_ciphertext, input.masterKey),
  }))
  const tools = input.tools.map((tool) => {
    const version =
      tool.current_version_id === null ? undefined : input.versions.get(tool.current_version_id)
    const publishedSpec =
      version === undefined ? null : parseStoredSpec(version.spec, `工具「${tool.name}」的发布定义`)
    const draftSpec = parseStoredSpec(tool.draft_spec, `工具「${tool.name}」的草稿定义`)
    return {
      name: tool.name,
      description: tool.description,
      slug: tool.slug,
      apiSegment: tool.api_segment ?? '',
      sourceStatus: tool.status as ToolBundleStatus,
      publishedSpec: publishedSpec === null ? null : portableSpec(publishedSpec),
      draftSpec: draftSpec === null ? null : portableSpec(draftSpec),
    }
  })
  return {
    format: BUNDLE_FORMAT,
    formatVersion: BUNDLE_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    environment: {
      name: input.environment.name,
      startUrl: input.environment.start_url,
      apiSegment: input.environment.api_segment ?? deriveEnvironmentSegment(input.environment.name),
    },
    variables,
    tools,
  }
}

function resolveTarget(
  deps: RouteDeps,
  userId: string,
  target: ImportTarget,
  bundle: ParsedToolBundle,
): ResolvedTarget {
  if (target.mode === 'existing') {
    const environment = one<EnvironmentRow>(
      deps.db,
      'SELECT * FROM environments WHERE id = @id AND user_id = @userId',
      { id: target.environmentId, userId },
    )
    if (environment === undefined) throw notFound('目标环境不存在')
    return {
      environment,
      name: environment.name,
      startUrl: environment.start_url,
      apiSegment: environment.api_segment ?? '',
      apiSegmentSource: 'target',
      nameConflict: false,
    }
  }

  const name = target.name.trim()
  if (name === '') throw new ApiError(400, 'BAD_REQUEST', '新环境名称不能为空')
  if (name.length > 100) throw new ApiError(400, 'BAD_REQUEST', '新环境名称最多 100 个字符')
  assertHttpUrl(bundle.environment.startUrl, 'environment.startUrl')
  const desired = bundle.environment.apiSegment
  const apiSegment = uniqueEnvironmentSegment(deps.db, userId, desired)
  const nameConflict =
    one<{ id: string }>(
      deps.db,
      'SELECT id FROM environments WHERE user_id = @userId AND name = @name LIMIT 1',
      { userId, name },
    ) !== undefined
  return {
    environment: null,
    name,
    startUrl: bundle.environment.startUrl,
    apiSegment,
    apiSegmentSource: apiSegment === desired ? 'bundle' : 'generated',
    nameConflict,
  }
}

function loadExistingSlugs(db: Db): Set<string> {
  return new Set(
    many<{ slug: string }>(db, 'SELECT slug FROM tools', {}).map((row) => row.slug),
  )
}

function loadTargetSegments(db: Db, environmentId: string | null): Set<string> {
  if (environmentId === null) return new Set()
  return new Set(
    many<{ api_segment: string }>(
      db,
      "SELECT api_segment FROM tools WHERE environment_id = @environmentId AND api_segment IS NOT NULL AND api_segment != ''",
      { environmentId },
    ).map((row) => row.api_segment),
  )
}

function uniqueAvailableName(
  desired: string,
  reserved: ReadonlySet<string>,
  avoid: ReadonlySet<string>,
  maxLength: number,
): string {
  let candidate = desired
  let index = 2
  while (reserved.has(candidate) || (candidate !== desired && avoid.has(candidate))) {
    const suffix = `_${index}`
    candidate = `${desired.slice(0, maxLength - suffix.length)}${suffix}`
    index += 1
  }
  return candidate
}

function resolveChoices(
  bundle: ParsedToolBundle,
  target: ResolvedTarget,
  existingVariableNames: ReadonlySet<string>,
  slugConflicts: readonly boolean[],
  segmentConflicts: readonly boolean[],
  provided: ImportChoices | null,
): {
  readonly variableActions: ReadonlyMap<string, VariableAction>
  readonly toolActions: ReadonlyMap<string, ToolImportAction>
} {
  const variableActions = new Map<string, VariableAction>()
  const toolActions = new Map<string, ToolImportAction>()

  if (provided === null) {
    for (const variable of bundle.variables) {
      const exists = target.environment !== null && existingVariableNames.has(variable.name)
      variableActions.set(variable.name, exists ? 'keep' : 'create')
    }
    bundle.tools.forEach((tool, index) => {
      toolActions.set(tool.slug, slugConflicts[index] === true || segmentConflicts[index] === true ? 'copy' : 'create')
    })
    return { variableActions, toolActions }
  }

  const providedVariables = new Map<string, VariableAction>()
  provided.variables.forEach((choice, index) => {
    if (providedVariables.has(choice.name)) {
      throw new ApiError(
        400,
        'BAD_REQUEST',
        `choices.variables[${index}].name: 变量 ${choice.name} 的选择重复`,
      )
    }
    if (!bundle.variables.some((variable) => variable.name === choice.name)) {
      throw new ApiError(
        400,
        'BAD_REQUEST',
        `choices.variables[${index}].name: 工具包中没有变量 ${choice.name}`,
      )
    }
    providedVariables.set(choice.name, choice.action)
  })
  for (const variable of bundle.variables) {
    const action = providedVariables.get(variable.name)
    if (action === undefined) {
      throw new ApiError(400, 'BAD_REQUEST', `choices.variables: 缺少变量 ${variable.name} 的选择`)
    }
    const exists = target.environment !== null && existingVariableNames.has(variable.name)
    if (target.environment === null && action !== 'create') {
      throw new ApiError(
        400,
        'BAD_REQUEST',
        `变量 ${variable.name}: 创建新环境时只能选择新增`,
      )
    }
    if (action === 'keep' || action === 'override') {
      if (!exists) {
        throw new ApiError(400, 'BAD_REQUEST', `变量 ${variable.name}: 目标环境不存在同名变量，不能选择沿用或覆盖`)
      }
    } else if (action === 'create') {
      if (exists) {
        throw new ApiError(400, 'BAD_REQUEST', `变量 ${variable.name}: 目标环境已有同名变量，请选择沿用或覆盖`)
      }
    } else if (action === 'skip') {
      if (exists) {
        throw new ApiError(400, 'BAD_REQUEST', `变量 ${variable.name}: 已有同名变量不能跳过，请选择沿用或覆盖`)
      }
    }
    variableActions.set(variable.name, action)
  }

  const providedTools = new Map<string, ToolImportAction>()
  provided.tools.forEach((choice, index) => {
    if (providedTools.has(choice.slug)) {
      throw new ApiError(
        400,
        'BAD_REQUEST',
        `choices.tools[${index}].slug: 工具 ${choice.slug} 的选择重复`,
      )
    }
    if (!bundle.tools.some((tool) => tool.slug === choice.slug)) {
      throw new ApiError(
        400,
        'BAD_REQUEST',
        `choices.tools[${index}].slug: 工具包中没有工具 ${choice.slug}`,
      )
    }
    providedTools.set(choice.slug, choice.action)
  })
  bundle.tools.forEach((tool, index) => {
    const action = providedTools.get(tool.slug)
    if (action === undefined) {
      throw new ApiError(400, 'BAD_REQUEST', `choices.tools: 缺少工具 ${tool.slug} 的选择`)
    }
    const hasConflict = slugConflicts[index] === true || segmentConflicts[index] === true
    if (action === 'create' && hasConflict) {
      throw new ApiError(
        400,
        'BAD_REQUEST',
        `工具 ${tool.slug}: 存在名称冲突，请选择副本或跳过`,
      )
    }
    toolActions.set(tool.slug, action === 'copy' && !hasConflict ? 'create' : action)
  })

  return { variableActions, toolActions }
}

function allocateTools(
  bundle: ParsedToolBundle,
  target: ResolvedTarget,
  existingSlugs: ReadonlySet<string>,
  targetSegments: ReadonlySet<string>,
  toolActions: ReadonlyMap<string, ToolImportAction>,
): {
  readonly allocated: readonly AllocatedTool[]
  readonly slugConflicts: readonly boolean[]
  readonly segmentConflicts: readonly boolean[]
} {
  const slugConflicts = bundle.tools.map((tool) => existingSlugs.has(tool.slug))
  const segmentConflicts = bundle.tools.map(
    (tool) => target.environment !== null && targetSegments.has(tool.apiSegment),
  )
  const desiredSlugs = new Set(bundle.tools.map((tool) => tool.slug))
  const desiredSegments = new Set(bundle.tools.map((tool) => tool.apiSegment))
  const reservedSlugs = new Set(existingSlugs)
  const reservedSegments = new Set(targetSegments)

  const allocated = bundle.tools.map((tool, index): AllocatedTool => {
    const action = toolActions.get(tool.slug) ?? 'create'
    const slugConflict = slugConflicts[index] === true
    const segmentConflict = segmentConflicts[index] === true
    if (action === 'skip') {
      return {
        tool,
        action,
        finalSlug: null,
        finalApiSegment: null,
        conflicts: { slug: slugConflict, apiSegment: segmentConflict },
      }
    }
    const finalSlug =
      action === 'copy' && slugConflict
        ? uniqueAvailableName(tool.slug, reservedSlugs, desiredSlugs, MAX_TOOL_SLUG_LENGTH)
        : tool.slug
    const finalApiSegment =
      action === 'copy' && segmentConflict
        ? uniqueAvailableName(
            tool.apiSegment,
            reservedSegments,
            desiredSegments,
            MAX_TOOL_SEGMENT_LENGTH,
          )
        : tool.apiSegment
    reservedSlugs.add(finalSlug)
    reservedSegments.add(finalApiSegment)
    return {
      tool,
      action,
      finalSlug,
      finalApiSegment,
      conflicts: { slug: slugConflict, apiSegment: segmentConflict },
    }
  })

  return { allocated, slugConflicts, segmentConflicts }
}

function collectRequestRefs(step: HttpStepSpec): { variable: string; stepId: string }[] {
  const values: JsonValue[] = []
  const url: UrlSpec = step.request.url
  if (typeof url === 'string') {
    values.push(url)
  } else {
    values.push(url.base)
    for (const param of url.query) values.push(param.value)
    if (url.hash !== undefined) values.push(url.hash)
  }
  for (const [, value] of step.request.headers) values.push(value)
  const body = step.request.body
  if (body !== null) {
    if (body.kind === 'json' || body.kind === 'encoded') values.push(body.value)
    if (body.kind === 'form') {
      for (const field of body.fields) {
        if (Array.isArray(field)) values.push(field[1])
        else values.push((field as { readonly value: JsonValue }).value)
      }
    }
  }
  const refs = values.flatMap((value) => collectTemplateRefs(value))
  return refs
    .filter((ref) => ref.scope === 'env')
    .map((ref) => ({ variable: ref.name, stepId: step.id }))
}

function requestDomains(spec: ToolSpec): string[] {
  const domains = new Set<string>()
  for (const step of spec.steps) {
    if (step.kind !== 'http') continue
    const url = step.request.url
    const raw = typeof url === 'string' ? url : url.base
    try {
      const parsed = new URL(raw)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        domains.add(parsed.host)
      }
    } catch {
      // 地址里可能含模板变量，无法静态识别域名；预览不因此失败。
    }
  }
  return [...domains]
}

interface CollectedSpec {
  readonly version: 'published' | 'draft'
  readonly label: string
  readonly spec: ToolSpec
}

function collectSpecs(tool: ToolBundleTool): CollectedSpec[] {
  const specs: CollectedSpec[] = []
  if (tool.publishedSpec !== null) {
    specs.push({ version: 'published', label: '发布版', spec: tool.publishedSpec })
  }
  if (tool.draftSpec !== null) {
    specs.push({ version: 'draft', label: '草稿', spec: tool.draftSpec })
  }
  return specs
}

function phaseLabel(phase: 'pre' | 'post'): string {
  return phase === 'pre' ? '请求前' : '响应后'
}

interface DomainAnalysis {
  readonly domains: readonly string[]
  readonly scriptDomains: readonly ImportScriptDomainPreview[]
  readonly warnings: readonly string[]
}

/** 只为未跳过的工具收集直接请求域名和脚本中静态可识别的请求域名。 */
function analyzeToolDomains(allocated: readonly AllocatedTool[]): DomainAnalysis {
  const domains = new Set<string>()
  const scriptDomains: ImportScriptDomainPreview[] = []
  const scriptKeys = new Set<string>()
  const warnings: string[] = []

  for (const item of allocated) {
    if (item.action === 'skip') continue
    for (const { version, label, spec } of collectSpecs(item.tool)) {
      for (const domain of requestDomains(spec)) domains.add(domain)
      const analysis = analyzeScriptRequestDomains(spec)
      for (const hit of analysis.domains) {
        domains.add(hit.host)
        const key = [item.tool.slug, version, hit.stepId, hit.phase, hit.host].join('\u0000')
        if (scriptKeys.has(key)) continue
        scriptKeys.add(key)
        scriptDomains.push({
          host: hit.host,
          toolName: item.tool.name,
          version,
          stepId: hit.stepId,
          phase: hit.phase,
        })
      }
      for (const hit of analysis.dynamic) {
        warnings.push(
          `工具「${item.tool.name}」的${label}步骤「${hit.stepId}」的${phaseLabel(hit.phase)}脚本动态设置请求地址，无法静态确定域名，请导入后自行确认。`,
        )
      }
    }
  }

  return {
    domains: [...domains].sort(),
    scriptDomains,
    warnings: [...new Set(warnings)],
  }
}

function buildWarnings(
  bundle: ParsedToolBundle,
  variableActions: ReadonlyMap<string, VariableAction>,
  allocated: readonly AllocatedTool[],
): string[] {
  const warnings: string[] = []
  const overridden = bundle.variables.filter(
    (variable) => variableActions.get(variable.name) === 'override',
  )
  for (const variable of overridden) {
    warnings.push(`变量「${variable.name}」将覆盖目标环境的现有值，引用该变量的其他工具也会受影响。`)
  }

  const skipped = new Set(
    bundle.variables
      .filter((variable) => variableActions.get(variable.name) === 'skip')
      .map((variable) => variable.name),
  )
  for (const item of allocated) {
    if (item.action === 'skip') continue
    for (const { label, spec } of collectSpecs(item.tool)) {
      for (const step of spec.steps) {
        if (step.kind !== 'http') continue
        for (const ref of collectRequestRefs(step)) {
          if (!skipped.has(ref.variable)) continue
          warnings.push(
            `变量「${ref.variable}」已被跳过，但工具「${item.tool.name}」的${label}步骤「${ref.stepId}」直接引用 env.${ref.variable}，导入后调用该工具可能失败。`,
          )
        }
      }
    }
  }
  return [...new Set(warnings)]
}

interface ResolvedState {
  readonly target: ResolvedTarget
  readonly existingVariableNames: ReadonlySet<string>
  readonly existingSlugs: ReadonlySet<string>
  readonly targetSegments: ReadonlySet<string>
  readonly slugConflicts: readonly boolean[]
  readonly segmentConflicts: readonly boolean[]
}

function resolveState(
  deps: RouteDeps,
  userId: string,
  bundle: ParsedToolBundle,
  target: ImportTarget,
): ResolvedState {
  const resolvedTarget = resolveTarget(deps, userId, target, bundle)
  const existingVariableNames =
    resolvedTarget.environment === null
      ? new Set<string>()
      : new Set(
          many<{ name: string }>(
            deps.db,
            'SELECT name FROM env_vars WHERE environment_id = @id',
            { id: resolvedTarget.environment.id },
          ).map((row) => row.name),
        )
  const existingSlugs = loadExistingSlugs(deps.db)
  const targetSegments = loadTargetSegments(deps.db, resolvedTarget.environment?.id ?? null)
  return {
    target: resolvedTarget,
    existingVariableNames,
    existingSlugs,
    targetSegments,
    slugConflicts: bundle.tools.map((tool) => existingSlugs.has(tool.slug)),
    segmentConflicts: bundle.tools.map(
      (tool) => resolvedTarget.environment !== null && targetSegments.has(tool.apiSegment),
    ),
  }
}

/**
 * 令牌只覆盖会影响本次输出的状态事实：目标信息、变量在目标中的存在性、
 * 工具冲突与按冲突复制的最终路径分配。无关变量或无关工具不会改变令牌，
 * 用户选择变化也不改变令牌，确认时会按本次选择重新校验。
 */
function buildPreviewToken(
  userId: string,
  bundle: ParsedToolBundle,
  target: ImportTarget,
  state: ResolvedState,
): string {
  const canonicalActions = new Map<string, ToolImportAction>()
  bundle.tools.forEach((tool, index) => {
    const conflict =
      state.slugConflicts[index] === true || state.segmentConflicts[index] === true
    canonicalActions.set(tool.slug, conflict ? 'copy' : 'create')
  })
  const { allocated } = allocateTools(
    bundle,
    state.target,
    state.existingSlugs,
    state.targetSegments,
    canonicalActions,
  )
  const payload = {
    userId,
    bundle,
    target,
    resolved: {
      environmentId: state.target.environment?.id ?? null,
      environmentExists: state.target.environment !== null,
      name: state.target.name,
      startUrl: state.target.startUrl,
      apiSegment: state.target.apiSegment,
      apiSegmentSource: state.target.apiSegmentSource,
      nameConflict: state.target.nameConflict,
    },
    variables: bundle.variables.map((variable) => ({
      name: variable.name,
      existsInTarget:
        state.target.environment !== null && state.existingVariableNames.has(variable.name),
    })),
    tools: allocated.map((item) => ({
      sourceSlug: item.tool.slug,
      finalSlug: item.finalSlug,
      finalApiSegment: item.finalApiSegment,
      conflicts: item.conflicts,
    })),
  }
  return createHash('sha256').update(canonicalJson(payload)).digest('hex')
}

/** 确认幂等键绑定请求内容；变量值参与哈希但不会被持久化为明文。 */
function requestFingerprint(
  parsed: ParsedToolBundle,
  target: ImportTarget,
  choices: ImportChoices,
): string {
  const payload = {
    bundle: parsed,
    target,
    choices: {
      variables: [...choices.variables].sort((left, right) => left.name.localeCompare(right.name)),
      tools: [...choices.tools].sort((left, right) => left.slug.localeCompare(right.slug)),
    },
  }
  return createHash('sha256').update(canonicalJson(payload)).digest('hex')
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
    left.localeCompare(right),
  )
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
}

/** 在已读取的一致状态上校验选择并生成导入计划。 */
function resolvePlanFromState(
  userId: string,
  bundle: ParsedToolBundle,
  target: ImportTarget,
  state: ResolvedState,
  choices: ImportChoices | null,
): ResolvedPlan {
  const { variableActions, toolActions } = resolveChoices(
    bundle,
    state.target,
    state.existingVariableNames,
    state.slugConflicts,
    state.segmentConflicts,
    choices,
  )
  const { allocated } = allocateTools(
    bundle,
    state.target,
    state.existingSlugs,
    state.targetSegments,
    toolActions,
  )

  const variables: ImportVariablePreview[] = bundle.variables.map((variable) => {
    const action = variableActions.get(variable.name) ?? 'create'
    const exists = state.existingVariableNames.has(variable.name)
    return {
      name: variable.name,
      action,
      existsInTarget: exists,
      affectsOtherTools: action === 'override',
    }
  })

  const tools: ImportToolPreview[] = allocated.map((item, index) => {
    const apiPath =
      item.finalApiSegment === null
        ? null
        : toolApiPath(state.target.apiSegment, item.finalApiSegment)
    return {
      index,
      sourceSlug: item.tool.slug,
      name: item.tool.name,
      status: item.tool.status,
      action: item.action,
      finalSlug: item.finalSlug,
      finalApiSegment: item.finalApiSegment,
      apiPath,
      enabled: item.tool.status === 'enabled' && item.tool.publishedSpec !== null,
      hasPublishedSpec: item.tool.publishedSpec !== null,
      hasDraftSpec: item.tool.draftSpec !== null,
      conflicts: item.conflicts,
    }
  })

  const domainAnalysis = analyzeToolDomains(allocated)
  const warnings = [
    ...buildWarnings(bundle, variableActions, allocated),
    ...domainAnalysis.warnings,
  ]
  if (state.target.nameConflict) {
    warnings.push(
      `新环境名称「${state.target.name}」与账号已有环境同名，导入会创建独立环境，不会合并到已有环境。`,
    )
  }
  const preview: ImportPreview = {
    previewToken: buildPreviewToken(userId, bundle, target, state),
    target: {
      mode: target.mode,
      environmentId: state.target.environment?.id ?? null,
      name: state.target.name,
      startUrl: state.target.startUrl,
      apiSegment: state.target.apiSegment,
      apiSegmentSource: state.target.apiSegmentSource,
      environmentExists: state.target.environment !== null,
      nameConflict: state.target.nameConflict,
    },
    domains: domainAnalysis.domains,
    scriptDomains: domainAnalysis.scriptDomains,
    variables,
    tools,
    warnings: [...new Set(warnings)],
  }

  return {
    preview,
    target: state.target,
    variables: bundle.variables.map((variable) => ({
      name: variable.name,
      value: variable.value,
      action: variableActions.get(variable.name) ?? 'create',
    })),
    tools: allocated,
  }
}

function resolvePlan(
  deps: RouteDeps,
  userId: string,
  bundle: ParsedToolBundle,
  target: ImportTarget,
  choices: ImportChoices | null,
): ResolvedPlan {
  const state = resolveState(deps, userId, bundle, target)
  return resolvePlanFromState(userId, bundle, target, state, choices)
}

export function previewToolBundle(
  deps: RouteDeps,
  userId: string,
  input: unknown,
  target: ImportTarget,
  choices: ImportChoices | null,
): ImportPreview {
  const bundle = parseToolBundle(input)
  return resolvePlan(deps, userId, bundle, target, choices).preview
}

function importSpec(
  spec: ToolSpec,
  environmentId: string,
  label: string,
): ToolSpec {
  try {
    return parseToolSpec({ ...spec, environmentId })
  } catch (error) {
    if (error instanceof SpecValidationError) {
      throw bundleInvalid(`${label}: ${error.issues.join('；')}`)
    }
    throw error
  }
}

function writePlan(
  deps: RouteDeps,
  userId: string,
  plan: ResolvedPlan,
): ImportResult {
  const now = Date.now()
  let environmentId: string
  let environmentCreated = false
  if (plan.target.environment === null) {
    environmentId = randomUUID()
    environmentCreated = true
    try {
      run(
        deps.db,
        `INSERT INTO environments (id, user_id, name, start_url, api_segment, created_at, updated_at)
         VALUES (@id, @userId, @name, @startUrl, @apiSegment, @createdAt, @updatedAt)`,
        {
          id: environmentId,
          userId,
          name: plan.target.name,
          startUrl: plan.target.startUrl,
          apiSegment: plan.target.apiSegment,
          createdAt: now,
          updatedAt: now,
        },
      )
    } catch (error) {
      if (isUniqueConstraintError(error, 'environments', ['user_id', 'api_segment'])) {
        throw conflict('目标环境路径段已被占用，请重新预览')
      }
      throw error
    }
  } else {
    environmentId = plan.target.environment.id
  }

  const variableWrites = plan.variables
    .filter((variable) => variable.action === 'create' || variable.action === 'override')
    .map((variable) => ({ name: variable.name, value: variable.value }))
  upsertEnvVars(deps.db, deps.config.masterKey, environmentId, variableWrites)

  const resultTools: ImportResultTool[] = []
  for (const item of plan.tools) {
    if (item.action === 'skip' || item.finalSlug === null || item.finalApiSegment === null) {
      resultTools.push({
        sourceSlug: item.tool.slug,
        name: item.tool.name,
        status: 'skipped',
        id: null,
        mcpSlug: null,
        apiSegment: null,
        apiPath: null,
        apiUrl: null,
        enabled: false,
        hasPublishedSpec: false,
        hasDraftSpec: false,
      })
      continue
    }

    const toolId = randomUUID()
    const versionId = item.tool.publishedSpec === null ? null : randomUUID()
    const draftSpec =
      item.tool.draftSpec === null
        ? null
        : importSpec(item.tool.draftSpec, environmentId, `工具「${item.tool.name}」的草稿定义`)
    const publishedSpec =
      item.tool.publishedSpec === null
        ? null
        : importSpec(item.tool.publishedSpec, environmentId, `工具「${item.tool.name}」的发布定义`)

    try {
      run(
        deps.db,
        `INSERT INTO tools (id, user_id, environment_id, slug, api_segment, name, description,
           status, draft_spec, current_version_id, created_at, updated_at)
         VALUES (@id, @userId, @environmentId, @slug, @apiSegment, @name, @description,
           @status, @draftSpec, @currentVersionId, @createdAt, @updatedAt)`,
        {
          id: toolId,
          userId,
          environmentId,
          slug: item.finalSlug,
          apiSegment: item.finalApiSegment,
          name: item.tool.name,
          description: item.tool.description,
          status: item.tool.status,
          draftSpec: draftSpec === null ? null : JSON.stringify(draftSpec),
          currentVersionId: versionId,
          createdAt: now,
          updatedAt: now,
        },
      )
      if (versionId !== null && publishedSpec !== null) {
        run(
          deps.db,
          `INSERT INTO tool_versions (id, tool_id, version, spec, created_at)
           VALUES (@id, @toolId, @version, @spec, @createdAt)`,
          {
            id: versionId,
            toolId,
            version: 1,
            spec: JSON.stringify(publishedSpec),
            createdAt: now,
          },
        )
      }
    } catch (error) {
      if (isUniqueConstraintError(error, 'tools', ['slug'])) {
        throw conflict(`工具标识「${item.finalSlug}」已被占用，请重新预览`)
      }
      if (isUniqueConstraintError(error, 'tools', ['environment_id', 'api_segment'])) {
        throw conflict(`工具段「${item.finalApiSegment}」已被占用，请重新预览`)
      }
      if (isUniqueConstraintError(error, 'tool_versions', ['tool_id', 'version'])) {
        throw conflict(`工具「${item.tool.name}」的版本写入冲突，请重新预览`)
      }
      throw error
    }

    const apiPath = toolApiPath(plan.target.apiSegment, item.finalApiSegment)
    resultTools.push({
      sourceSlug: item.tool.slug,
      name: item.tool.name,
      status: item.tool.status,
      id: toolId,
      mcpSlug: item.finalSlug,
      apiSegment: item.finalApiSegment,
      apiPath,
      apiUrl: `${deps.config.publicUrl}${apiPath}`,
      enabled: item.tool.status === 'enabled' && publishedSpec !== null,
      hasPublishedSpec: publishedSpec !== null,
      hasDraftSpec: draftSpec !== null,
    })
  }

  return {
    environment: {
      id: environmentId,
      name: plan.target.name,
      startUrl: plan.target.startUrl,
      apiSegment: plan.target.apiSegment,
      created: environmentCreated,
    },
    variables: plan.variables.map((variable) => ({
      name: variable.name,
      action: variable.action,
    })),
    tools: resultTools,
    warnings: plan.preview.warnings,
  }
}

export interface ConfirmImportInput {
  readonly bundle: unknown
  readonly target: ImportTarget
  readonly choices: ImportChoices
  readonly previewToken: string
  readonly idempotencyKey: string
}

export interface ConfirmImportOutput {
  readonly result: ImportResult
  readonly replayed: boolean
}

/** 单个事务内复核目标状态、路径占用并写入环境、变量、工具和发布版本。 */
export function confirmToolBundleImport(
  deps: RouteDeps,
  userId: string,
  input: ConfirmImportInput,
): ConfirmImportOutput {
  const bundle = parseToolBundle(input.bundle)
  const fingerprint = requestFingerprint(bundle, input.target, input.choices)

  return deps.db.transaction((): ConfirmImportOutput => {
    const existing = one<ImportRecordRow>(
      deps.db,
      `SELECT * FROM import_records
       WHERE user_id = @userId AND idempotency_key = @idempotencyKey`,
      { userId, idempotencyKey: input.idempotencyKey },
    )
    if (existing !== undefined) {
      if (existing.request_fingerprint !== fingerprint) {
        throw conflict('该幂等键已用于另一次导入，请重新预览后再确认')
      }
      return { result: JSON.parse(existing.result_json) as ImportResult, replayed: true }
    }

    // 用本次提交的选择复核相关状态；状态变化要优先于选择错误返回，
    // 否则新增的路径占用会被误报成「请选择副本」，无法提示重新预览。
    const state = resolveState(deps, userId, bundle, input.target)
    if (buildPreviewToken(userId, bundle, input.target, state) !== input.previewToken) {
      throw new ApiError(
        409,
        'PREVIEW_STALE',
        '目标环境、变量或路径占用已变化，请重新预览后再确认导入',
      )
    }
    const plan = resolvePlanFromState(userId, bundle, input.target, state, input.choices)
    const result = writePlan(deps, userId, plan)
    run(
      deps.db,
      `INSERT INTO import_records (id, user_id, idempotency_key, request_fingerprint, result_json, created_at)
       VALUES (@id, @userId, @idempotencyKey, @fingerprint, @resultJson, @createdAt)`,
      {
        id: randomUUID(),
        userId,
        idempotencyKey: input.idempotencyKey,
        fingerprint,
        resultJson: JSON.stringify(result),
        createdAt: Date.now(),
      },
    )
    return { result, replayed: false }
  })()
}
