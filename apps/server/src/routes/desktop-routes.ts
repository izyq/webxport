import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { badRequest, notFound } from '../api-errors.js'
import { requireDevice, requireSession } from '../auth.js'
import { generateToken, hashToken } from '../crypto.js'
import { many, one, run, type DeviceRow, type EnvironmentRow, type PairingTokenRow } from '../db.js'
import type { RouteDeps } from '../route-deps.js'
import { parseBody } from '../validate.js'
import { createEnvironmentRow } from './environment-routes.js'

const PAIRING_TTL_MS = 10 * 60 * 1000

const pairSchema = z
  .object({
    token: z.string().min(1),
    deviceName: z.string().min(1).max(100),
  })
  .strict()

const createEnvironmentSchema = z
  .object({
    name: z.string().min(1).max(100),
    startUrl: z.string().min(1),
    allowedOrigins: z.array(z.string().min(1)).min(1).max(100),
  })
  .strict()

export function registerDesktopRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.post('/api/desktop/pairing-tokens', async (request) => {
    const { user } = requireSession(request.auth)
    const token = generateToken('wxp')
    const expiresAt = Date.now() + PAIRING_TTL_MS
    run(
      deps.db,
      `INSERT INTO pairing_tokens (id, user_id, token_hash, expires_at, created_at)
       VALUES (@id, @userId, @tokenHash, @expiresAt, @createdAt)`,
      {
        id: randomUUID(),
        userId: user.id,
        tokenHash: hashToken(token),
        expiresAt,
        createdAt: Date.now(),
      },
    )
    return { token, expiresAt }
  })

  app.post('/api/desktop/pair', async (request) => {
    const body = parseBody(pairSchema, request.body)
    const pairing = one<PairingTokenRow>(
      deps.db,
      'SELECT * FROM pairing_tokens WHERE token_hash = @hash',
      { hash: hashToken(body.token) },
    )
    if (pairing === undefined || pairing.used_at !== null) {
      throw badRequest('配对令牌无效或已使用')
    }
    if (pairing.expires_at < Date.now()) {
      throw badRequest('配对令牌已过期，请在 Web 控制台重新生成')
    }
    run(deps.db, 'UPDATE pairing_tokens SET used_at = @now WHERE id = @id', {
      now: Date.now(),
      id: pairing.id,
    })
    const deviceToken = generateToken('wxd')
    const deviceId = randomUUID()
    run(
      deps.db,
      `INSERT INTO desktop_devices (id, user_id, name, token_hash, created_at, last_seen_at)
       VALUES (@id, @userId, @name, @tokenHash, @createdAt, @lastSeenAt)`,
      {
        id: deviceId,
        userId: pairing.user_id,
        name: body.deviceName,
        tokenHash: hashToken(deviceToken),
        createdAt: Date.now(),
        lastSeenAt: Date.now(),
      },
    )
    return { deviceToken, deviceId, deviceName: body.deviceName }
  })

  app.get('/api/desktop/devices', async (request) => {
    const { user } = requireSession(request.auth)
    const rows = many<DeviceRow>(
      deps.db,
      'SELECT * FROM desktop_devices WHERE user_id = @userId ORDER BY created_at DESC',
      { userId: user.id },
    )
    return {
      devices: rows.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
      })),
    }
  })

  app.get('/api/desktop/environments', async (request) => {
    const device = requireDevice(request.auth)
    const rows = many<EnvironmentRow>(
      deps.db,
      'SELECT * FROM environments WHERE user_id = @userId ORDER BY name',
      { userId: device.user_id },
    )
    return {
      environments: rows.map((row) => ({
        id: row.id,
        name: row.name,
        startUrl: row.start_url,
      })),
    }
  })

  app.post('/api/desktop/environments', async (request) => {
    const device = requireDevice(request.auth)
    const body = parseBody(createEnvironmentSchema, request.body)
    const row = createEnvironmentRow(deps.db, device.user_id, {
      name: body.name,
      startUrl: body.startUrl,
      allowedOrigins: body.allowedOrigins,
      allowPrivateNetwork: false,
    })
    return {
      environment: { id: row.id, name: row.name, startUrl: row.start_url },
    }
  })

  app.get('/api/desktop/me', async (request) => {
    if (request.auth?.kind !== 'device') {
      throw badRequest('需要设备令牌')
    }
    return {
      device: {
        id: request.auth.device.id,
        name: request.auth.device.name,
      },
      user: { id: request.auth.user.id, email: request.auth.user.email },
    }
  })

  app.delete('/api/desktop/devices/:id', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const device = one<DeviceRow>(
      deps.db,
      'SELECT * FROM desktop_devices WHERE id = @id AND user_id = @userId',
      { id: params.id, userId: user.id },
    )
    if (device === undefined) throw notFound('设备不存在')
    run(deps.db, 'DELETE FROM desktop_devices WHERE id = @id', { id: device.id })
    return { ok: true }
  })
}
