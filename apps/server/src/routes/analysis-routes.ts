import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { notFound } from '../api-errors.js'
import { apiSegmentSchema } from '../api-path.js'
import { requireSession } from '../auth.js'
import type { JsonValue } from '@webxport/core'
import type { RouteDeps } from '../route-deps.js'
import { parseBody } from '../validate.js'
import {
  analyzeRecording,
  applyAnalysisAnswers,
  createToolFromSession,
  getSession,
  latestSession,
  publicSession,
} from '../ai/analysis.js'

const answersSchema = z
  .object({
    answers: z.record(z.unknown()),
  })
  .strict()

const analyzeSchema = z
  .object({
    exchangeIds: z.array(z.string().min(1)).min(1).max(200).optional(),
  })
  .strict()

const applySchema = z
  .object({
    publish: z.boolean().optional(),
    toolSegment: apiSegmentSchema.optional(),
  })
  .strict()

export function registerAnalysisRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get('/api/recordings/:id/analysis', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const session = latestSession(deps.db, params.id, user.id)
    return { session }
  })

  app.post('/api/recordings/:id/analyze', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const body = parseBody(analyzeSchema, request.body)
    const session = await analyzeRecording(
      deps,
      user.id,
      params.id,
      body.exchangeIds ?? null,
    )
    return { session }
  })

  app.get('/api/analysis/:id', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const session = getSession(deps.db, params.id, user.id)
    return { session: publicSession(deps.db, session) }
  })

  app.post('/api/analysis/:id/answers', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const body = parseBody(answersSchema, request.body)
    const session = getSession(deps.db, params.id, user.id)
    const updated = applyAnalysisAnswers(
      deps,
      session,
      body.answers as JsonValue,
    )
    return { session: updated }
  })

  app.post('/api/analysis/:id/apply', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const body = parseBody(applySchema, request.body)
    const session = getSession(deps.db, params.id, user.id)
    if (session.status === 'analyzing') {
      throw notFound('分析还没有完成')
    }
    const result = createToolFromSession(
      deps,
      session,
      body.publish === true,
      body.toolSegment ?? null,
    )
    return result
  })
}
