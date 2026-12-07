import type { FastifyInstance } from 'fastify'
import { parseToolSpec, type JsonValue } from '@webxport/core'
import { ApiError, notFound, unauthorized } from '../api-errors.js'
import { toolApiPath } from '../api-path.js'
import { apiKeyScopes } from '../auth.js'
import {
  one,
  type ArtifactRow,
  type ToolRow,
  type ToolVersionRow,
} from '../db.js'
import type { RouteDeps } from '../route-deps.js'
import { runTool, type RunnerResult } from '../runner.js'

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
  app.post('/api/:environmentSegment/:toolSegment', async (request, reply) => {
    const auth = request.auth
    if (
      auth === null ||
      auth.kind !== 'api_key' ||
      !apiKeyScopes(auth.apiKey).includes('mcp')
    ) {
      throw unauthorized('正式 API 需要带 mcp 权限的 API Key')
    }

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
