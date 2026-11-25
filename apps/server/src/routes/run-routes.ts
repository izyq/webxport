import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { notFound } from '../api-errors.js'
import { requireSession } from '../auth.js'
import { verifyArtifactSignature } from '../crypto.js'
import {
  many,
  one,
  type ArtifactRow,
  type RunRow,
} from '../db.js'
import type { RouteDeps } from '../route-deps.js'
import { getRunDetail } from '../runner.js'
import { parseQuery } from '../validate.js'

const listQuerySchema = z
  .object({
    toolId: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict()

const artifactQuerySchema = z
  .object({
    expires: z.coerce.number().int(),
    sig: z.string().min(1),
  })
  .strict()

interface RunListRow extends RunRow {
  tool_name: string
  tool_slug: string
}

export function registerRunRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get('/api/runs', async (request) => {
    const { user } = requireSession(request.auth)
    const query = parseQuery(listQuerySchema, request.query)
    const limit = query.limit ?? 50
    const rows =
      query.toolId === undefined
        ? many<RunListRow>(
            deps.db,
            `SELECT r.*, t.name AS tool_name, t.slug AS tool_slug
             FROM runs r JOIN tools t ON t.id = r.tool_id
             WHERE r.user_id = @userId ORDER BY r.started_at DESC LIMIT @limit`,
            { userId: user.id, limit },
          )
        : many<RunListRow>(
            deps.db,
            `SELECT r.*, t.name AS tool_name, t.slug AS tool_slug
             FROM runs r JOIN tools t ON t.id = r.tool_id
             WHERE r.user_id = @userId AND r.tool_id = @toolId
             ORDER BY r.started_at DESC LIMIT @limit`,
            { userId: user.id, toolId: query.toolId, limit },
          )
    return {
      runs: rows.map((row) => ({
        id: row.id,
        toolId: row.tool_id,
        toolName: row.tool_name,
        toolSlug: row.tool_slug,
        trigger: row.trigger,
        status: row.status,
        outputKind: row.output_kind,
        errorCode: row.error_code,
        errorMessage: row.error_message,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
      })),
    }
  })

  app.get('/api/runs/:id', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const detail = getRunDetail(deps, params.id, user.id)
    if (detail === null) throw notFound('运行记录不存在')
    const tool = one<{ name: string; slug: string }>(
      deps.db,
      'SELECT name, slug FROM tools WHERE id = @id',
      { id: detail.run.tool_id },
    )
    return {
      run: {
        id: detail.run.id,
        toolId: detail.run.tool_id,
        toolName: tool?.name ?? '',
        toolSlug: tool?.slug ?? '',
        trigger: detail.run.trigger,
        status: detail.run.status,
        inputs: JSON.parse(detail.run.inputs),
        outputKind: detail.run.output_kind,
        outputJson:
          detail.run.output_json === null ? null : (JSON.parse(detail.run.output_json) as unknown),
        errorCode: detail.run.error_code,
        errorMessage: detail.run.error_message,
        startedAt: detail.run.started_at,
        finishedAt: detail.run.finished_at,
      },
      steps: detail.steps,
      artifact: detail.artifact,
    }
  })

  app.get('/api/artifacts/:id/:filename', async (request, reply) => {
    const params = request.params as { id: string; filename: string }
    const query = parseQuery(artifactQuerySchema, request.query)
    if (query.expires < Date.now()) {
      return reply.status(410).send({ error: { code: 'ARTIFACT_EXPIRED', message: '下载链接已过期' } })
    }
    if (!verifyArtifactSignature(params.id, query.expires, query.sig, deps.config.masterKey)) {
      return reply.status(403).send({ error: { code: 'BAD_SIGNATURE', message: '下载链接签名无效' } })
    }
    const artifact = one<ArtifactRow>(deps.db, 'SELECT * FROM artifacts WHERE id = @id', {
      id: params.id,
    })
    if (artifact === undefined) throw notFound('文件不存在')
    const body = deps.blobs.get(artifact.sha256)
    reply.header('Content-Type', artifact.content_type)
    reply.header('Content-Length', String(body.length))
    reply.header(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(artifact.filename)}`,
    )
    reply.header('Cache-Control', 'private, max-age=300')
    return reply.send(body)
  })
}
