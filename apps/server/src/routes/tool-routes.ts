import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parseToolSpec, type JsonValue, type ToolSpec } from '@webxport/core'
import { badRequest, conflict, notFound } from '../api-errors.js'
import {
  apiSegmentSchema,
  assertToolSegmentAvailable,
  deriveToolSegment,
  toolApiPath,
  uniqueToolSegment,
} from '../api-path.js'
import { generateHttpScript } from '../ai/script-generation.js'
import { requireAiCredentials } from '../ai/settings.js'
import { requireSession } from '../auth.js'
import {
  isUniqueConstraintError,
  many,
  one,
  run,
  type EnvironmentRow,
  type EnvVarRow,
  type ExchangeRow,
  type RecordingRow,
  type ToolRow,
  type ToolVersionRow,
} from '../db.js'
import type { RouteDeps } from '../route-deps.js'
import { findRecordedInputs } from '../recorded-inputs.js'
import { upsertEnvVars } from '../env-vars.js'
import { runTool } from '../runner.js'
import {
  buildToolSpec,
  type BindingSuggestion,
  type ExchangeInput,
} from '../tool-builder.js'
import { deriveSlug, toolSlugSchema, uniqueSlug } from '../tool-slug.js'
import { parseBody } from '../validate.js'

const createToolSchema = z
  .object({
    environmentId: z.string().min(1),
    name: z.string().min(1).max(100),
    description: z.string().max(2000).optional(),
    slug: toolSlugSchema.optional(),
    apiSegment: apiSegmentSchema.optional(),
  })
  .strict()

const fromRecordingSchema = z
  .object({
    environmentId: z.string().min(1),
    name: z.string().min(1).max(100),
    description: z.string().max(2000).optional(),
    slug: toolSlugSchema.optional(),
    apiSegment: apiSegmentSchema.optional(),
    exchangeIds: z.array(z.string().min(1)).min(1).max(50),
  })
  .strict()

const updateToolSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    description: z.string().max(2000).optional(),
    slug: toolSlugSchema.optional(),
    apiSegment: apiSegmentSchema.optional(),
    draftSpec: z.unknown().optional(),
  })
  .strict()

const testSchema = z
  .object({
    inputs: z.record(z.unknown()).optional(),
    spec: z.unknown().optional(),
  })
  .strict()

const generateScriptSchema = z.object({
  stepId: z.string().min(1),
  phase: z.enum(['pre', 'post']),
  requirement: z.string().trim().min(1),
  spec: z.unknown(),
}).strict()

interface ToolListRow extends ToolRow {
  environment_name: string
  environment_api_segment: string | null
}

/** 用户显式指定工具段时校验同环境冲突，自动生成时则追加后缀去重。 */
function resolveToolSegment(
  deps: RouteDeps,
  environment: EnvironmentRow,
  requested: string | undefined,
  desired: string,
  excludeToolId: string | null,
): string {
  if (requested === undefined) {
    return uniqueToolSegment(deps.db, environment.id, desired, excludeToolId)
  }
  assertToolSegmentAvailable(deps.db, environment, requested, excludeToolId)
  return requested
}

function getTool(db: RouteDeps['db'], id: string, userId: string): ToolRow {
  const row = one<ToolRow>(db, 'SELECT * FROM tools WHERE id = @id AND user_id = @userId', {
    id,
    userId,
  })
  if (row === undefined) throw notFound('工具不存在')
  return row
}

function getEnvironment(db: RouteDeps['db'], id: string, userId: string): EnvironmentRow {
  const row = one<EnvironmentRow>(
    db,
    'SELECT * FROM environments WHERE id = @id AND user_id = @userId',
    { id, userId },
  )
  if (row === undefined) throw notFound('环境不存在')
  return row
}

function parseHeaders(raw: string): [string, string][] {
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed)) throw new Error('请求头数据损坏')
  return parsed as [string, string][]
}

function parseDraft(row: ToolRow): ToolSpec | null {
  if (row.draft_spec === null) return null
  return parseToolSpec(JSON.parse(row.draft_spec) as unknown)
}

function publicTool(row: ToolListRow): {
  id: string
  name: string
  slug: string
  apiSegment: string
  apiPath: string
  description: string
  status: string
  environmentId: string
  environmentName: string
  currentVersionId: string | null
  createdAt: number
  updatedAt: number
} {
  const apiSegment = row.api_segment ?? ''
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    apiSegment,
    apiPath: toolApiPath(row.environment_api_segment ?? '', apiSegment),
    description: row.description,
    status: row.status,
    environmentId: row.environment_id,
    environmentName: row.environment_name,
    currentVersionId: row.current_version_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function loadExchangeInputs(
  deps: RouteDeps,
  userId: string,
  environmentId: string,
  ids: readonly string[],
  options?: { readonly ignoreMissing: boolean },
): ExchangeInput[] {
  const inputs: ExchangeInput[] = []
  for (const id of ids) {
    const row = one<ExchangeRow & { recording_environment_id: string; recording_user_id: string }>(
      deps.db,
      `SELECT e.*, r.environment_id AS recording_environment_id, r.user_id AS recording_user_id
       FROM exchanges e JOIN recordings r ON r.id = e.recording_id
       WHERE e.id = @id`,
      { id },
    )
    if (row === undefined) {
      if (options?.ignoreMissing) continue
      throw notFound(`请求 ${id} 不存在`)
    }
    if (row.recording_user_id !== userId || row.recording_environment_id !== environmentId) {
      throw badRequest(`请求 ${id} 不属于当前环境`)
    }
    inputs.push({
      id: row.id,
      seq: row.seq,
      method: row.method,
      url: row.url,
      requestHeaders: parseHeaders(row.request_headers),
      requestContentType: row.request_content_type,
      requestBody: row.request_body_blob === null ? null : deps.blobs.get(row.request_body_blob),
      responseHeaders: parseHeaders(row.response_headers),
      responseContentType: row.response_content_type,
      responseBody:
        row.response_body_blob === null ? null : deps.blobs.get(row.response_body_blob),
    })
  }
  return inputs.sort((left, right) => left.seq - right.seq)
}

function ensureEnvVarsExist(deps: RouteDeps, environmentId: string, spec: ToolSpec): void {
  const existing = new Set(
    many<EnvVarRow>(deps.db, 'SELECT * FROM env_vars WHERE environment_id = @id', {
      id: environmentId,
    }).map((row) => row.name),
  )
  const pollSources = new Set(spec.steps.flatMap((step) => step.kind === 'poll' ? [step.sourceStepId] : []))
  const deferredPosts = new Set<string>()
  const missing = new Set<string>()
  for (const step of spec.steps) {
    if (step.kind === 'poll') {
      if (deferredPosts.has(step.sourceStepId)) break
      continue
    }
    for (const match of JSON.stringify(step.request).matchAll(/\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) {
      const name = match[1]
      if (name !== undefined && !existing.has(name)) missing.add(name)
    }
    // 当前请求在 pre 前解析；可由前序脚本创建的变量到运行时再检查。
    if (step.scripts?.pre !== undefined) break
    if (step.scripts?.post !== undefined) {
      if (!pollSources.has(step.id)) break
      deferredPosts.add(step.id)
    }
  }
  if (missing.size > 0) {
    throw badRequest(`以下环境变量尚未在环境中定义：${[...missing].join('、')}`)
  }
}

function insertTool(
  deps: RouteDeps,
  input: {
    userId: string
    environmentId: string
    name: string
    description: string
    slug: string
    apiSegment: string
    draftSpec: ToolSpec | null
  },
): ToolRow {
  const now = Date.now()
  const id = randomUUID()
  try {
    run(
      deps.db,
      `INSERT INTO tools (id, user_id, environment_id, slug, api_segment, name, description, status, draft_spec, current_version_id, created_at, updated_at)
       VALUES (@id, @userId, @environmentId, @slug, @apiSegment, @name, @description, 'draft', @draftSpec, NULL, @createdAt, @updatedAt)`,
      {
        id,
        userId: input.userId,
        environmentId: input.environmentId,
        slug: input.slug,
        apiSegment: input.apiSegment,
        name: input.name,
        description: input.description,
        draftSpec: input.draftSpec === null ? null : JSON.stringify(input.draftSpec),
        createdAt: now,
        updatedAt: now,
      },
    )
  } catch (error) {
    if (isUniqueConstraintError(error, 'tools', ['environment_id', 'api_segment'])) {
      throw conflict(`工具段「${input.apiSegment}」已被其他请求占用，请重试`)
    }
    if (isUniqueConstraintError(error, 'tools', ['slug'])) {
      throw conflict('工具标识已被占用，请重试')
    }
    throw error
  }
  return getTool(deps.db, id, input.userId)
}

function toolDetail(deps: RouteDeps, tool: ToolRow): {
  tool: ReturnType<typeof publicTool>
  draftSpec: ToolSpec | null
  publishedSpec: ToolSpec | null
  apiUrl: string
  currentVersion: { id: string; version: number; createdAt: number } | null
  envVarNames: string[]
  environment: { id: string; name: string; startUrl: string; apiSegment: string }
} {
  const environment = getEnvironment(deps.db, tool.environment_id, tool.user_id)
  const envVars = many<EnvVarRow>(
    deps.db,
    'SELECT * FROM env_vars WHERE environment_id = @id ORDER BY name',
    { id: environment.id },
  )
  const currentVersion =
    tool.current_version_id === null
      ? null
      : one<ToolVersionRow>(
          deps.db,
          'SELECT * FROM tool_versions WHERE id = @id',
          { id: tool.current_version_id },
        ) ?? null
  const publishedSpec =
    currentVersion === null
      ? null
      : parseToolSpec(JSON.parse(currentVersion.spec) as unknown)
  const publicToolRow = publicTool({
    ...tool,
    environment_name: environment.name,
    environment_api_segment: environment.api_segment,
  })
  return {
    tool: publicToolRow,
    draftSpec: parseDraft(tool),
    publishedSpec,
    apiUrl: `${deps.config.publicUrl}${publicToolRow.apiPath}`,
    currentVersion:
      currentVersion === null
        ? null
        : { id: currentVersion.id, version: currentVersion.version, createdAt: currentVersion.created_at },
    envVarNames: envVars.map((row) => row.name),
    environment: {
      id: environment.id,
      name: environment.name,
      startUrl: environment.start_url,
      apiSegment: environment.api_segment ?? '',
    },
  }
}

export function registerToolRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get('/api/tools', async (request) => {
    const { user } = requireSession(request.auth)
    const rows = many<ToolListRow>(
      deps.db,
      `SELECT t.*, e.name AS environment_name, e.api_segment AS environment_api_segment
       FROM tools t
       JOIN environments e ON e.id = t.environment_id
       WHERE t.user_id = @userId ORDER BY t.updated_at DESC`,
      { userId: user.id },
    )
    return { tools: rows.map(publicTool) }
  })

  app.post('/api/tools', async (request) => {
    const { user } = requireSession(request.auth)
    const body = parseBody(createToolSchema, request.body)
    const environment = getEnvironment(deps.db, body.environmentId, user.id)
    const slug = uniqueSlug(deps.db, body.slug ?? deriveSlug(body.name))
    const apiSegment = resolveToolSegment(
      deps,
      environment,
      body.apiSegment,
      deriveToolSegment(slug, body.name),
      null,
    )
    const tool = insertTool(deps, {
      userId: user.id,
      environmentId: environment.id,
      name: body.name,
      description: body.description ?? '',
      slug,
      apiSegment,
      draftSpec: null,
    })
    return { tool: toolDetail(deps, tool) }
  })

  app.post('/api/tools/from-recording', async (request) => {
    const { user } = requireSession(request.auth)
    const body = parseBody(fromRecordingSchema, request.body)
    const environment = getEnvironment(deps.db, body.environmentId, user.id)
    const exchanges = loadExchangeInputs(deps, user.id, environment.id, body.exchangeIds)
    const built = buildToolSpec(environment.id, exchanges)
    const slug = uniqueSlug(deps.db, body.slug ?? deriveSlug(body.name))
    const apiSegment = resolveToolSegment(
      deps,
      environment,
      body.apiSegment,
      deriveToolSegment(slug, body.name),
      null,
    )
    // 工具段冲突必须先于环境变量写入暴露；事务保证后续插入失败时变量一起回滚。
    const created = deps.db.transaction(() => {
      const envVars = upsertEnvVars(
        deps.db,
        deps.config.masterKey,
        environment.id,
        built.envVars,
      )
      const tool = insertTool(deps, {
        userId: user.id,
        environmentId: environment.id,
        name: body.name,
        description: body.description ?? '',
        slug,
        apiSegment,
        draftSpec: built.spec,
      })
      return { envVars, tool }
    })()
    const warnings = [...built.warnings]
    if (created.envVars.length > 0) {
      warnings.push(`已根据录制自动创建/更新环境变量：${created.envVars.join('、')}`)
    }
    return {
      tool: toolDetail(deps, created.tool),
      warnings,
      envVars: created.envVars,
      suggestions: built.suggestions satisfies readonly BindingSuggestion[],
    }
  })

  app.get('/api/tools/:id', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const tool = getTool(deps.db, params.id, user.id)
    return toolDetail(deps, tool)
  })

  app.put('/api/tools/:id', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const body = parseBody(updateToolSchema, request.body)
    const tool = getTool(deps.db, params.id, user.id)

    let draftSpec = tool.draft_spec
    if (body.draftSpec !== undefined) {
      const parsed = parseToolSpec(body.draftSpec)
      if (parsed.environmentId !== tool.environment_id) {
        throw badRequest('工具定义里的 environmentId 与环境不一致')
      }
      draftSpec = JSON.stringify(parsed)
    }

    let slug = tool.slug
    if (body.slug !== undefined && body.slug !== tool.slug) {
      const taken = one<{ id: string }>(deps.db, 'SELECT id FROM tools WHERE slug = @slug', {
        slug: body.slug,
      })
      if (taken !== undefined && taken.id !== tool.id) throw conflict('工具标识已被占用')
      slug = body.slug
    }

    const environment = getEnvironment(deps.db, tool.environment_id, user.id)
    const published = tool.current_version_id !== null
    const name = body.name ?? tool.name
    let apiSegment = tool.api_segment ?? ''
    if (body.apiSegment !== undefined) {
      if (body.apiSegment !== apiSegment) {
        if (published) {
          throw conflict('正式 API 端点已在首次发布时固定，不能再修改工具段')
        }
        assertToolSegmentAvailable(deps.db, environment, body.apiSegment, tool.id)
        apiSegment = body.apiSegment
      }
    } else if (apiSegment === '') {
      apiSegment = uniqueToolSegment(
        deps.db,
        environment.id,
        deriveToolSegment(slug, name),
        tool.id,
      )
    } else if (!published && slug !== tool.slug && apiSegment === tool.slug) {
      // 工具段还没被手动改过时，跟随工具标识变化。
      apiSegment = uniqueToolSegment(
        deps.db,
        environment.id,
        deriveToolSegment(slug, name),
        tool.id,
      )
    }

    try {
      run(
        deps.db,
        `UPDATE tools SET name = @name, description = @description, slug = @slug,
         api_segment = @apiSegment, draft_spec = @draftSpec, updated_at = @updatedAt
         WHERE id = @id AND user_id = @userId`,
        {
          id: tool.id,
          userId: user.id,
          name,
          description: body.description ?? tool.description,
          slug,
          apiSegment,
          draftSpec,
          updatedAt: Date.now(),
        },
      )
    } catch (error) {
      if (isUniqueConstraintError(error, 'tools', ['environment_id', 'api_segment'])) {
        throw conflict(`工具段「${apiSegment}」已被其他请求占用，请重试`)
      }
      if (isUniqueConstraintError(error, 'tools', ['slug'])) {
        throw conflict('工具标识已被占用，请重试')
      }
      throw error
    }
    return toolDetail(deps, getTool(deps.db, tool.id, user.id))
  })

  app.post('/api/tools/:id/test', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const body = parseBody(testSchema, request.body)
    const tool = getTool(deps.db, params.id, user.id)
    const rawSpec = body.spec ?? (tool.draft_spec === null ? null : JSON.parse(tool.draft_spec))
    if (rawSpec === null) throw badRequest('工具还没有定义，无法测试')
    const spec = parseToolSpec(rawSpec)
    if (spec.environmentId !== tool.environment_id) {
      throw badRequest('工具定义里的 environmentId 与环境不一致')
    }
    const result = await runTool(deps, {
      tool,
      spec,
      toolVersionId: null,
      inputs: (body.inputs ?? {}) as JsonValue,
      trigger: 'test',
      apiKeyId: null,
    })
    return { result }
  })

  app.post('/api/tools/:id/test/defaults', async (request) => {
    const { user } = requireSession(request.auth)
    const { id } = request.params as { id: string }
    const tool = getTool(deps.db, id, user.id)
    const body = parseBody(testSchema.pick({ spec: true }), request.body)
    const spec = body.spec === undefined ? parseDraft(tool) : parseToolSpec(body.spec)
    if (spec === null) throw badRequest('工具还没有定义，无法读取录制值')
    if (spec.environmentId !== tool.environment_id) {
      throw badRequest('工具定义里的 environmentId 与环境不一致')
    }
    return { defaults: findRecordedInputs(deps, user.id, spec) }
  })

  app.post('/api/tools/:id/scripts/generate', async (request) => {
    const { user } = requireSession(request.auth)
    const { id } = request.params as { id: string }
    const tool = getTool(deps.db, id, user.id)
    const environment = getEnvironment(deps.db, tool.environment_id, user.id)
    const body = parseBody(generateScriptSchema, request.body)
    const spec = parseToolSpec(body.spec)
    if (spec.environmentId !== environment.id) {
      throw badRequest('工具定义里的 environmentId 与环境不一致')
    }
    const step = spec.steps.find((item) => item.id === body.stepId)
    if (step?.kind !== 'http') throw badRequest('请选择工具定义中的 HTTP 步骤')
    const credentials = requireAiCredentials(deps.db, deps.config)
    const envVarNames = many<{ name: string }>(
      deps.db, 'SELECT name FROM env_vars WHERE environment_id = @id ORDER BY name', { id: environment.id },
    ).map(({ name }) => name)
    const exchange = step.sourceExchangeId === undefined
      ? undefined
      : loadExchangeInputs(deps, user.id, environment.id, [step.sourceExchangeId], { ignoreMissing: true })[0]
    return generateHttpScript(credentials, { step, phase: body.phase, requirement: body.requirement, envVarNames, exchange })
  })

  app.post('/api/tools/:id/publish', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const tool = getTool(deps.db, params.id, user.id)
    if (tool.draft_spec === null) throw badRequest('工具还没有定义，无法发布')
    const spec = parseToolSpec(JSON.parse(tool.draft_spec) as unknown)
    if (spec.environmentId !== tool.environment_id) {
      throw badRequest('工具定义里的 environmentId 与环境不一致')
    }
    ensureEnvVarsExist(deps, tool.environment_id, spec)

    const environment = getEnvironment(deps.db, tool.environment_id, user.id)
    let published: { versionId: string; version: number; apiSegment: string }
    try {
      published = deps.db.transaction(() => {
        let apiSegment = tool.api_segment ?? ''
        if (apiSegment === '') {
          apiSegment = uniqueToolSegment(
            deps.db,
            environment.id,
            deriveToolSegment(tool.slug, tool.name),
            tool.id,
          )
          run(deps.db, 'UPDATE tools SET api_segment = @apiSegment WHERE id = @id', {
            id: tool.id,
            apiSegment,
          })
        }

        const latest =
          one<{ version: number }>(
            deps.db,
            'SELECT MAX(version) AS version FROM tool_versions WHERE tool_id = @toolId',
            { toolId: tool.id },
          )?.version ?? 0
        const version = latest + 1
        const versionId = randomUUID()
        run(
          deps.db,
          `INSERT INTO tool_versions (id, tool_id, version, spec, created_at)
           VALUES (@id, @toolId, @version, @spec, @createdAt)`,
          {
            id: versionId,
            toolId: tool.id,
            version,
            spec: JSON.stringify(spec),
            createdAt: Date.now(),
          },
        )
        run(
          deps.db,
          "UPDATE tools SET status = 'enabled', current_version_id = @versionId, updated_at = @updatedAt WHERE id = @id",
          { versionId, updatedAt: Date.now(), id: tool.id },
        )
        return { versionId, version, apiSegment }
      })()
    } catch (error) {
      if (isUniqueConstraintError(error, 'tools', ['environment_id', 'api_segment'])) {
        throw conflict('工具段生成冲突，请重试发布')
      }
      if (isUniqueConstraintError(error, 'tool_versions', ['tool_id', 'version'])) {
        throw conflict('工具版本生成冲突，请重试发布')
      }
      throw error
    }
    return {
      versionId: published.versionId,
      version: published.version,
      apiPath: toolApiPath(environment.api_segment ?? '', published.apiSegment),
    }
  })

  app.post('/api/tools/:id/disable', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const tool = getTool(deps.db, params.id, user.id)
    run(
      deps.db,
      "UPDATE tools SET status = 'disabled', updated_at = @updatedAt WHERE id = @id",
      { updatedAt: Date.now(), id: tool.id },
    )
    return { ok: true }
  })

  app.delete('/api/tools/:id', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const tool = getTool(deps.db, params.id, user.id)
    // 工具删除后运行记录会级联删除，这里同时清掉它们产生的文件记录，blob 由定期清理回收
    run(
      deps.db,
      `DELETE FROM artifacts WHERE id IN (
        SELECT artifact_id FROM runs WHERE tool_id = @id AND artifact_id IS NOT NULL
      )`,
      { id: tool.id },
    )
    run(deps.db, 'DELETE FROM tools WHERE id = @id', { id: tool.id })
    return { ok: true }
  })

  app.get('/api/tools/:id/versions', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const tool = getTool(deps.db, params.id, user.id)
    const versions = many<ToolVersionRow>(
      deps.db,
      'SELECT * FROM tool_versions WHERE tool_id = @toolId ORDER BY version DESC',
      { toolId: tool.id },
    )
    return {
      versions: versions.map((row) => ({
        id: row.id,
        version: row.version,
        createdAt: row.created_at,
        current: row.id === tool.current_version_id,
      })),
    }
  })
}
