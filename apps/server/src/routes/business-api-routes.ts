import type { FastifyInstance } from 'fastify'
import { parseToolSpec, type JsonValue, type ToolSpec } from '@webxport/core'
import { ApiError, notFound, unauthorized } from '../api-errors.js'
import { toolApiPath } from '../api-path.js'
import {
  apiKeyScopes,
  bearerToken,
  resolveApiKeyAuth,
  type ApiKeyAuth,
  type AuthContext,
} from '../auth.js'
import {
  many,
  one,
  type ArtifactRow,
  type EnvironmentRow,
  type ToolRow,
  type ToolVersionRow,
} from '../db.js'
import { buildOpenApiDocument, type SwaggerTool } from '../openapi.js'
import type { RouteDeps } from '../route-deps.js'
import { runTool, type RunnerResult } from '../runner.js'

interface ToolWithVersionSpecRow extends ToolRow {
  version_spec: string
}

/** 正式 API 与 OpenAPI 文档都只接受带 mcp 权限的 API Key，不接受登录会话。 */
function requireMcpApiKey(auth: AuthContext | null): ApiKeyAuth {
  if (auth === null || auth.kind !== 'api_key' || !apiKeyScopes(auth.apiKey).includes('mcp')) {
    throw unauthorized('正式 API 需要带 mcp 权限的 API Key')
  }
  return auth
}

/**
 * Swagger 文档优先读取 ?key=，其次兼容 Authorization: Bearer。
 * 这里直接解析 API Key，完全不使用会话 Cookie，避免 Cookie 覆盖 URL key。
 */
function resolveSwaggerAuth(
  deps: RouteDeps,
  query: unknown,
  authorization: string | undefined,
): ApiKeyAuth {
  const params =
    query !== null && typeof query === 'object' ? (query as Record<string, unknown>) : {}
  const queryKey = params.key
  if (queryKey !== undefined && (typeof queryKey !== 'string' || queryKey === '')) {
    throw unauthorized('Swagger 文档的 key 查询参数必须是有效的 API Key')
  }
  const token = queryKey === undefined ? bearerToken(authorization) : queryKey
  if (token === undefined) {
    throw unauthorized('Swagger 文档需要带 mcp 权限的 API Key')
  }
  const auth = resolveApiKeyAuth(deps.db, token)
  if (auth === null) throw unauthorized('API Key 无效或已撤销')
  if (!apiKeyScopes(auth.apiKey).includes('mcp')) {
    throw unauthorized('API Key 缺少 mcp 权限')
  }
  return auth
}

/** RFC 5987 ext-value 的 attr-char 不包含单引号、星号和括号，encodeURIComponent 需补齐。 */
function encodeDispositionFilename(filename: string): string {
  return encodeURIComponent(filename).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

/** 把 Runner 的业务错误码映射成对调用方有意义的 HTTP 状态，消息沿用 Runner 的脱敏结果。 */
function runnerFailure(result: RunnerResult): ApiError {
  const message = result.errorMessage ?? '工具执行失败'
  const code = result.errorCode ?? 'TOOL_RUN_FAILED'
  if (code === 'INPUT_INVALID') return new ApiError(400, code, message)
  if (code === 'RUN_TIMEOUT') return new ApiError(504, code, message)
  if (code === 'UPSTREAM_HTTP_ERROR' || code === 'RESPONSE_TOO_LARGE') {
    return new ApiError(502, code, message)
  }
  return new ApiError(500, code, message)
}

/**
 * 已发布工具的正式业务 API：POST /api/{环境段}/{工具段}。
 * 只接受带 mcp 权限的 API Key，复用发布版本和 Runner，与 MCP 共享运行记录。
 */
export function registerBusinessApiRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get('/api/:environmentSegment/swagger.json', async (request, reply) => {
    const auth = resolveSwaggerAuth(deps, request.query, request.headers.authorization)
    const params = request.params as { environmentSegment: string }
    const environment = one<EnvironmentRow>(
      deps.db,
      'SELECT * FROM environments WHERE user_id = @userId AND api_segment = @segment',
      { userId: auth.user.id, segment: params.environmentSegment },
    )
    if (environment === undefined) {
      throw notFound(`环境 ${params.environmentSegment} 不存在或无权访问`)
    }

    const rows = many<ToolWithVersionSpecRow>(
      deps.db,
      `SELECT t.*, v.spec AS version_spec
       FROM tools t
       JOIN tool_versions v ON v.id = t.current_version_id AND v.tool_id = t.id
       WHERE t.user_id = @userId AND t.environment_id = @environmentId
         AND t.status = 'enabled' AND t.current_version_id IS NOT NULL
         AND t.api_segment IS NOT NULL AND t.api_segment != ''
       ORDER BY t.api_segment`,
      { userId: auth.user.id, environmentId: environment.id },
    )

    const tools: SwaggerTool[] = []
    for (const row of rows) {
      if (row.api_segment === null) continue
      let spec: ToolSpec
      try {
        spec = parseToolSpec(JSON.parse(row.version_spec) as unknown)
      } catch (error) {
        request.log.warn(
          { toolId: row.id, error },
          '已发布工具定义无法读取，已从 OpenAPI 文档中排除',
        )
        continue
      }
      tools.push({
        name: row.name,
        description: row.description,
        slug: row.slug,
        apiSegment: row.api_segment,
        spec,
      })
    }

    reply.header('Cache-Control', 'no-store')
    return buildOpenApiDocument({
      environmentName: environment.name,
      environmentSegment: params.environmentSegment,
      publicUrl: deps.config.publicUrl,
      tools,
    })
  })

  app.post('/api/:environmentSegment/:toolSegment', async (request, reply) => {
    const auth = requireMcpApiKey(request.auth)

    const params = request.params as {
      environmentSegment: string
      toolSegment: string
    }
    const tool = one<ToolRow>(
      deps.db,
      `SELECT t.* FROM tools t JOIN environments e ON e.id = t.environment_id
       WHERE t.user_id = @userId AND e.user_id = @userId
         AND e.api_segment = @environmentSegment AND t.api_segment = @toolSegment
         AND t.status = 'enabled' AND t.current_version_id IS NOT NULL`,
      {
        userId: auth.user.id,
        environmentSegment: params.environmentSegment,
        toolSegment: params.toolSegment,
      },
    )
    const path = toolApiPath(params.environmentSegment, params.toolSegment)
    if (tool === undefined) {
      throw notFound(`正式 API 端点 ${path} 不存在、未启用或尚未发布`)
    }

    const version = one<ToolVersionRow>(
      deps.db,
      'SELECT * FROM tool_versions WHERE id = @id',
      { id: tool.current_version_id ?? '' },
    )
    if (version === undefined) {
      throw new ApiError(409, 'TOOL_VERSION_MISSING', `工具 ${tool.name} 没有已发布的版本`)
    }
    let spec
    try {
      spec = parseToolSpec(JSON.parse(version.spec) as unknown)
    } catch (error) {
      throw new ApiError(
        500,
        'TOOL_SPEC_INVALID',
        error instanceof Error ? error.message : '工具定义损坏',
      )
    }

    const result = await runTool(deps, {
      tool,
      spec,
      toolVersionId: version.id,
      inputs: (request.body === undefined ? {} : request.body) as JsonValue,
      trigger: 'api',
      apiKeyId: auth.apiKey.id,
    })
    reply.header('X-Webxport-Run-Id', result.runId)
    reply.header('Cache-Control', 'no-store')
    if (!result.ok) throw runnerFailure(result)

    if (result.artifact !== null) {
      const artifact = one<ArtifactRow>(
        deps.db,
        'SELECT * FROM artifacts WHERE id = @id',
        { id: result.artifact.id },
      )
      if (artifact === undefined) {
        throw new ApiError(500, 'ARTIFACT_MISSING', '工具输出文件记录不存在')
      }
      const body = deps.blobs.get(artifact.sha256)
      reply.header('Content-Type', artifact.content_type)
      reply.header('Content-Length', String(body.length))
      reply.header(
        'Content-Disposition',
        `attachment; filename*=UTF-8''${encodeDispositionFilename(artifact.filename)}`,
      )
      return reply.send(body)
    }

    reply.header('Content-Type', 'application/json; charset=utf-8')
    return reply.send(JSON.stringify(result.output))
  })
}
