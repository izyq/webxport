import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { badRequest, conflict, notFound } from '../api-errors.js'
import { createEnvironmentSegment } from '../api-path.js'
import { requireScope, requireSession } from '../auth.js'
import { decryptString } from '../crypto.js'
import { upsertEnvVars } from '../env-vars.js'
import {
  isUniqueConstraintError,
  many,
  one,
  run,
  type EnvironmentRow,
  type EnvVarRow,
} from '../db.js'
import type { RouteDeps } from '../route-deps.js'
import { parseBody } from '../validate.js'

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

const createSchema = z
  .object({
    name: z.string().min(1).max(100),
    startUrl: z.string().min(1),
  })
  .strict()

const patchSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    startUrl: z.string().min(1).optional(),
  })
  .strict()

const varsSchema = z
  .object({
    vars: z
      .array(
        z
          .object({
            name: z.string().min(1).max(100),
            value: z.string().min(1).max(100_000),
          })
          .strict(),
      )
      .min(1)
      .max(200),
  })
  .strict()

function normalizeOrigin(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw badRequest(`不是合法 URL：${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw badRequest(`只支持 http/https origin：${raw}`)
  }
  return url.origin
}

export interface CreateEnvironmentInput {
  readonly name: string
  readonly startUrl: string
}

/** 创建环境，供控制台和桌面端共用。 */
export function createEnvironmentRow(
  db: RouteDeps['db'],
  userId: string,
  input: CreateEnvironmentInput,
): EnvironmentRow {
  normalizeOrigin(input.startUrl)
  const now = Date.now()
  const id = randomUUID()
  try {
    run(
      db,
      `INSERT INTO environments (id, user_id, name, start_url, api_segment, created_at, updated_at)
       VALUES (@id, @userId, @name, @startUrl, @apiSegment, @createdAt, @updatedAt)`,
      {
        id,
        userId,
        name: input.name,
        startUrl: input.startUrl,
        apiSegment: createEnvironmentSegment(db, userId, input.name),
        createdAt: now,
        updatedAt: now,
      },
    )
  } catch (error) {
    if (isUniqueConstraintError(error, 'environments', ['user_id', 'api_segment'])) {
      throw conflict('环境正式 API 路径段生成冲突，请重试')
    }
    throw error
  }
  return getEnvironment(db, id, userId)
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

function publicEnvironment(
  row: EnvironmentRow,
  varCount: number,
  toolCount: number,
): {
  id: string
  name: string
  startUrl: string
  apiSegment: string
  varCount: number
  toolCount: number
  createdAt: number
  updatedAt: number
} {
  return {
    id: row.id,
    name: row.name,
    startUrl: row.start_url,
    apiSegment: row.api_segment ?? '',
    varCount,
    toolCount,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function listVars(deps: RouteDeps, environmentId: string, includeValue: boolean) {
  const rows = many<EnvVarRow>(
    deps.db,
    'SELECT * FROM env_vars WHERE environment_id = @id ORDER BY name',
    { id: environmentId },
  )
  return {
    vars: rows.map((row) => ({
      name: row.name,
      updatedAt: row.updated_at,
      ...(includeValue
        ? { value: decryptString(row.value_ciphertext, deps.config.masterKey) }
        : { masked: `${'•'.repeat(8)}${row.hint}` }),
    })),
  }
}

function environmentCounts(
  db: RouteDeps['db'],
  environmentId: string,
): { varCount: number; toolCount: number } {
  const varCount =
    one<{ count: number }>(
      db,
      'SELECT COUNT(*) AS count FROM env_vars WHERE environment_id = @id',
      { id: environmentId },
    )?.count ?? 0
  const toolCount =
    one<{ count: number }>(
      db,
      'SELECT COUNT(*) AS count FROM tools WHERE environment_id = @id',
      { id: environmentId },
    )?.count ?? 0
  return { varCount, toolCount }
}

export function registerEnvironmentRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get('/api/environments', async (request) => {
    const { user } = requireSession(request.auth)
    const rows = many<EnvironmentRow & { var_count: number; tool_count: number }>(
      deps.db,
      `SELECT e.*,
        (SELECT COUNT(*) FROM env_vars v WHERE v.environment_id = e.id) AS var_count,
        (SELECT COUNT(*) FROM tools t WHERE t.environment_id = e.id) AS tool_count
       FROM environments e WHERE e.user_id = @userId ORDER BY e.created_at DESC`,
      { userId: user.id },
    )
    return {
      environments: rows.map((row) => publicEnvironment(row, row.var_count, row.tool_count)),
    }
  })

  app.post('/api/environments', async (request) => {
    const { user } = requireSession(request.auth)
    const body = parseBody(createSchema, request.body)
    const row = createEnvironmentRow(deps.db, user.id, {
      name: body.name,
      startUrl: body.startUrl,
    })
    return { environment: publicEnvironment(row, 0, 0) }
  })

  app.get('/api/environments/:id', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const row = getEnvironment(deps.db, params.id, user.id)
    const counts = environmentCounts(deps.db, row.id)
    return {
      environment: publicEnvironment(row, counts.varCount, counts.toolCount),
    }
  })

  app.patch('/api/environments/:id', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const body = parseBody(patchSchema, request.body)
    const current = getEnvironment(deps.db, params.id, user.id)
    if (current.start_url !== (body.startUrl ?? current.start_url)) {
      normalizeOrigin(body.startUrl ?? current.start_url)
    }
    run(
      deps.db,
      `UPDATE environments SET name = @name, start_url = @startUrl, updated_at = @updatedAt
       WHERE id = @id AND user_id = @userId`,
      {
        id: current.id,
        userId: user.id,
        name: body.name ?? current.name,
        startUrl: body.startUrl ?? current.start_url,
        updatedAt: Date.now(),
      },
    )
    const updated = getEnvironment(deps.db, current.id, user.id)
    const counts = environmentCounts(deps.db, updated.id)
    return {
      environment: publicEnvironment(updated, counts.varCount, counts.toolCount),
    }
  })

  app.delete('/api/environments/:id', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const row = getEnvironment(deps.db, params.id, user.id)
    run(deps.db, 'DELETE FROM environments WHERE id = @id', { id: row.id })
    return { ok: true }
  })

  app.get('/api/environments/:id/vars', async (request, reply) => {
    const auth = requireScope(request.auth, 'env:write')
    const params = request.params as { id: string }
    const environment = getEnvironment(deps.db, params.id, auth.user.id)
    reply.header('Cache-Control', 'no-store')
    return listVars(deps, environment.id, auth.kind === 'session')
  })

  app.put('/api/environments/:id/vars', async (request, reply) => {
    const auth = requireScope(request.auth, 'env:write')
    const params = request.params as { id: string }
    const body = parseBody(varsSchema, request.body)
    const environment = getEnvironment(deps.db, params.id, auth.user.id)
    for (const item of body.vars) {
      if (!ENV_NAME_PATTERN.test(item.name)) {
        throw badRequest(`环境变量名 ${item.name} 不合法，只允许字母、数字和下划线且以字母或下划线开头`)
      }
    }
    upsertEnvVars(
      deps.db,
      deps.config.masterKey,
      environment.id,
      body.vars.map((item) => ({ name: item.name, value: item.value })),
    )

    reply.header('Cache-Control', 'no-store')
    return listVars(deps, environment.id, auth.kind === 'session')
  })

  app.delete('/api/environments/:id/vars/:name', async (request) => {
    const auth = requireScope(request.auth, 'env:write')
    const params = request.params as { id: string; name: string }
    const environment = getEnvironment(deps.db, params.id, auth.user.id)
    run(
      deps.db,
      'DELETE FROM env_vars WHERE environment_id = @environmentId AND name = @name',
      { environmentId: environment.id, name: params.name },
    )
    return { ok: true }
  })
}
