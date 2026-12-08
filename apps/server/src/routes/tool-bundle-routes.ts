import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { notFound } from '../api-errors.js'
import { requireSession } from '../auth.js'
import {
  many,
  one,
  type EnvironmentRow,
  type EnvVarRow,
  type ToolRow,
  type ToolVersionRow,
} from '../db.js'
import type { RouteDeps } from '../route-deps.js'
import {
  buildToolBundle,
  bundleByteLength,
  confirmToolBundleImport,
  IMPORT_BODY_LIMIT,
  MAX_BUNDLE_BYTES,
  previewToolBundle,
  type ImportChoices,
  type ImportTarget,
} from '../tool-bundle.js'
import { parseBody } from '../validate.js'

const exportSchema = z
  .object({
    environmentId: z.string().min(1),
    toolIds: z.array(z.string().min(1)).min(1),
  })
  .strict()

const targetSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('existing'),
      environmentId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      mode: z.literal('new'),
      name: z.string().trim().min(1).max(100),
    })
    .strict(),
])

const variableChoiceSchema = z
  .object({
    name: z.string().min(1).max(100),
    action: z.enum(['create', 'keep', 'override', 'skip']),
  })
  .strict()

const toolChoiceSchema = z
  .object({
    slug: z.string().min(1).max(128),
    action: z.enum(['create', 'copy', 'skip']),
  })
  .strict()

const choicesSchema = z
  .object({
    variables: z.array(variableChoiceSchema),
    tools: z.array(toolChoiceSchema),
  })
  .strict()

const previewSchema = z
  .object({
    bundle: z.unknown(),
    target: targetSchema,
    choices: choicesSchema.optional(),
  })
  .strict()

const confirmSchema = z
  .object({
    bundle: z.unknown(),
    target: targetSchema,
    choices: choicesSchema,
    previewToken: z.string().min(1).max(128),
    idempotencyKey: z.string().min(1).max(200),
  })
  .strict()

/** 文件名只使用系统生成的路径段和时间戳，避免用户输入进入响应头。 */
function exportFilename(apiSegment: string): string {
  const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')
  return `webxport-${apiSegment}-${timestamp}.webxport.json`
}

export function registerToolBundleRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.post('/api/tool-bundles/export', async (request, reply) => {
    const { user } = requireSession(request.auth)
    const body = parseBody(exportSchema, request.body)

    const result = deps.db.transaction(() => {
      const environment = one<EnvironmentRow>(
        deps.db,
        'SELECT * FROM environments WHERE id = @id AND user_id = @userId',
        { id: body.environmentId, userId: user.id },
      )
      if (environment === undefined) throw notFound('环境不存在')

      const environmentTools = many<ToolRow>(
        deps.db,
        'SELECT * FROM tools WHERE environment_id = @environmentId AND user_id = @userId',
        { environmentId: environment.id, userId: user.id },
      )
      const toolById = new Map(environmentTools.map((tool) => [tool.id, tool]))
      const requestedIds = [...new Set(body.toolIds)]
      const tools = requestedIds.map((id) => {
        const tool = toolById.get(id)
        if (tool === undefined) throw notFound(`工具 ${id} 不存在或不属于该环境`)
        return tool
      })

      const versions = new Map<string, ToolVersionRow>()
      for (const tool of tools) {
        if (tool.current_version_id === null) continue
        const version = one<ToolVersionRow>(
          deps.db,
          'SELECT * FROM tool_versions WHERE id = @id AND tool_id = @toolId',
          { id: tool.current_version_id, toolId: tool.id },
        )
        if (version !== undefined) versions.set(version.id, version)
      }
      const variables = many<EnvVarRow>(
        deps.db,
        'SELECT * FROM env_vars WHERE environment_id = @environmentId ORDER BY name',
        { environmentId: environment.id },
      )
      return buildToolBundle({
        environment,
        tools,
        variables,
        versions,
        masterKey: deps.config.masterKey,
      })
    })()

    const bytes = bundleByteLength(result)
    if (bytes > MAX_BUNDLE_BYTES) {
      return reply.status(413).send({
        error: {
          code: 'BUNDLE_TOO_LARGE',
          message: `工具包大小超过 10 MiB 上限（实际 ${bytes} 字节）`,
        },
      })
    }

    reply.header('Content-Type', 'application/json; charset=utf-8')
    reply.header(
      'Content-Disposition',
      `attachment; filename="${exportFilename(result.environment.apiSegment)}"`,
    )
    reply.header('Cache-Control', 'no-store')
    return reply.send(JSON.stringify(result))
  })

  app.post(
    '/api/tool-bundles/import/preview',
    { bodyLimit: IMPORT_BODY_LIMIT },
    async (request) => {
      const { user } = requireSession(request.auth)
      const body = parseBody(previewSchema, request.body)
      return {
        preview: previewToolBundle(
          deps,
          user.id,
          body.bundle,
          body.target satisfies ImportTarget,
          body.choices === undefined ? null : (body.choices satisfies ImportChoices),
        ),
      }
    },
  )

  app.post(
    '/api/tool-bundles/import/confirm',
    { bodyLimit: IMPORT_BODY_LIMIT },
    async (request) => {
      const { user } = requireSession(request.auth)
      const body = parseBody(confirmSchema, request.body)
      return confirmToolBundleImport(deps, user.id, {
        bundle: body.bundle,
        target: body.target,
        choices: body.choices satisfies ImportChoices,
        previewToken: body.previewToken,
        idempotencyKey: body.idempotencyKey,
      })
    },
  )
}
