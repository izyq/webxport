import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { notFound } from '../api-errors.js'
import { apiKeyScopes, requireSession } from '../auth.js'
import { generateToken, hashToken } from '../crypto.js'
import { many, one, run, type ApiKeyRow } from '../db.js'
import type { RouteDeps } from '../route-deps.js'
import { parseBody } from '../validate.js'

const createKeySchema = z
  .object({
    name: z.string().min(1).max(100),
    scopes: z.array(z.enum(['env:write', 'mcp'])).min(1),
  })
  .strict()

function publicKey(row: ApiKeyRow): {
  id: string
  name: string
  prefix: string
  scopes: string[]
  createdAt: number
  lastUsedAt: number | null
} {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: apiKeyScopes(row),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }
}

export function registerKeyRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get('/api/keys', async (request) => {
    const { user } = requireSession(request.auth)
    const rows = many<ApiKeyRow>(
      deps.db,
      'SELECT * FROM api_keys WHERE user_id = @userId AND revoked_at IS NULL ORDER BY created_at DESC',
      { userId: user.id },
    )
    return { keys: rows.map(publicKey) }
  })

  app.post('/api/keys', async (request) => {
    const { user } = requireSession(request.auth)
    const body = parseBody(createKeySchema, request.body)
    const token = generateToken('wx')
    const id = randomUUID()
    run(
      deps.db,
      `INSERT INTO api_keys (id, user_id, name, key_hash, prefix, scopes, created_at)
       VALUES (@id, @userId, @name, @keyHash, @prefix, @scopes, @createdAt)`,
      {
        id,
        userId: user.id,
        name: body.name,
        keyHash: hashToken(token),
        prefix: token.slice(0, 12),
        scopes: JSON.stringify(body.scopes),
        createdAt: Date.now(),
      },
    )
    return { key: { id, name: body.name, scopes: body.scopes, token } }
  })

  app.delete('/api/keys/:id', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const row = one<ApiKeyRow>(
      deps.db,
      'SELECT * FROM api_keys WHERE id = @id AND user_id = @userId AND revoked_at IS NULL',
      { id: params.id, userId: user.id },
    )
    if (row === undefined) throw notFound('API Key 不存在')
    run(deps.db, 'UPDATE api_keys SET revoked_at = @now WHERE id = @id', {
      now: Date.now(),
      id: row.id,
    })
    return { ok: true }
  })
}
