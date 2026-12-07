import { randomUUID } from 'node:crypto'
import { forbidden, unauthorized } from './api-errors.js'
import { generateToken, hashToken } from './crypto.js'
import {
  one,
  run,
  type ApiKeyRow,
  type Db,
  type DeviceRow,
  type SessionRow,
  type UserRow,
} from './db.js'

export type ApiKeyAuth = {
  readonly kind: 'api_key'
  readonly user: UserRow
  readonly apiKey: ApiKeyRow
}

export type AuthContext =
  | { readonly kind: 'session'; readonly user: UserRow; readonly sessionId: string }
  | ApiKeyAuth
  | { readonly kind: 'device'; readonly user: UserRow; readonly device: DeviceRow }

interface SessionJoinRow extends SessionRow {
  user_email: string
  user_password_hash: string
  user_created_at: number
}

function parseScopes(scopes: string): string[] {
  const parsed: unknown = JSON.parse(scopes)
  if (!Array.isArray(parsed) || parsed.some((scope) => typeof scope !== 'string')) {
    throw new Error(`API Key 权限数据损坏：${scopes}`)
  }
  return parsed as string[]
}

export function apiKeyScopes(row: ApiKeyRow): string[] {
  return parseScopes(row.scopes)
}

/** 从 Authorization 头解析 Bearer 令牌。 */
export function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match?.[1]
}

/** 只解析 API Key，不受登录会话影响，供必须使用 API Key 的端点复用。 */
export function resolveApiKeyAuth(db: Db, token: string): ApiKeyAuth | null {
  if (!token.startsWith('wx_')) return null
  const now = Date.now()
  const apiKey = one<ApiKeyRow>(
    db,
    'SELECT * FROM api_keys WHERE key_hash = @hash AND revoked_at IS NULL',
    { hash: hashToken(token) },
  )
  if (apiKey === undefined) return null
  const user = one<UserRow>(db, 'SELECT * FROM users WHERE id = @id', { id: apiKey.user_id })
  if (user === undefined) return null
  if (apiKey.last_used_at === null || now - apiKey.last_used_at > 60_000) {
    run(db, 'UPDATE api_keys SET last_used_at = @now WHERE id = @id', { now, id: apiKey.id })
  }
  return { kind: 'api_key', user, apiKey }
}

/** 根据会话 Cookie 或 Bearer 令牌解析调用者身份。 */
export function resolveAuth(
  db: Db,
  sessionToken: string | undefined,
  bearerTokenValue: string | undefined,
): AuthContext | null {
  const now = Date.now()
  if (sessionToken !== undefined && sessionToken !== '') {
    const session = one<SessionJoinRow>(
      db,
      `SELECT s.*, u.email AS user_email, u.password_hash AS user_password_hash, u.created_at AS user_created_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = @hash AND s.expires_at > @now`,
      { hash: hashToken(sessionToken), now },
    )
    if (session !== undefined) {
      return {
        kind: 'session',
        sessionId: session.id,
        user: {
          id: session.user_id,
          email: session.user_email,
          password_hash: session.user_password_hash,
          created_at: session.user_created_at,
        },
      }
    }
  }

  if (bearerTokenValue === undefined) return null

  const apiKeyAuth = resolveApiKeyAuth(db, bearerTokenValue)
  if (apiKeyAuth !== null) return apiKeyAuth

  if (bearerTokenValue.startsWith('wxd_')) {
    const device = one<DeviceRow>(
      db,
      'SELECT * FROM desktop_devices WHERE token_hash = @hash',
      { hash: hashToken(bearerTokenValue) },
    )
    if (device === undefined) return null
    const user = one<UserRow>(db, 'SELECT * FROM users WHERE id = @id', { id: device.user_id })
    if (user === undefined) return null
    if (device.last_seen_at === null || now - device.last_seen_at > 60_000) {
      run(db, 'UPDATE desktop_devices SET last_seen_at = @now WHERE id = @id', {
        now,
        id: device.id,
      })
    }
    return { kind: 'device', user, device }
  }

  return null
}

export interface CreatedSession {
  readonly token: string
  readonly expiresAt: number
}

export function createSession(db: Db, userId: string): CreatedSession {
  const token = generateToken('wxs')
  const now = Date.now()
  const expiresAt = now + 30 * 24 * 60 * 60 * 1000
  run(
    db,
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
     VALUES (@id, @userId, @tokenHash, @expiresAt, @createdAt)`,
    {
      id: randomUUID(),
      userId,
      tokenHash: hashToken(token),
      expiresAt,
      createdAt: now,
    },
  )
  return { token, expiresAt }
}

export function deleteSession(db: Db, sessionId: string): void {
  run(db, 'DELETE FROM sessions WHERE id = @id', { id: sessionId })
}

export function requireAuth(auth: AuthContext | null): AuthContext {
  if (auth === null) throw unauthorized('请先登录')
  return auth
}

export function requireUser(auth: AuthContext | null): UserRow {
  return requireAuth(auth).user
}

export function requireSession(auth: AuthContext | null): {
  readonly user: UserRow
  readonly sessionId: string
} {
  const current = requireAuth(auth)
  if (current.kind !== 'session') {
    throw forbidden('该操作需要在 Web 控制台登录后执行')
  }
  return { user: current.user, sessionId: current.sessionId }
}

export function requireScope(auth: AuthContext | null, scope: string): AuthContext {
  const current = requireAuth(auth)
  if (current.kind === 'session') return current
  if (current.kind !== 'api_key') {
    throw forbidden('设备令牌不能执行该操作')
  }
  if (!apiKeyScopes(current.apiKey).includes(scope)) {
    throw forbidden(`API Key 缺少 ${scope} 权限`)
  }
  return current
}

/** 浏览器录制保存允许会话或设备令牌，API Key 只能用于环境变量和 MCP。 */
export function requireSessionOrDevice(auth: AuthContext | null): AuthContext {
  const current = requireAuth(auth)
  if (current.kind === 'session' || current.kind === 'device') return current
  throw forbidden('该操作需要登录会话或桌面设备令牌')
}

export function requireDevice(auth: AuthContext | null): DeviceRow {
  const current = requireAuth(auth)
  if (current.kind !== 'device') {
    throw forbidden('该操作需要桌面录制器设备令牌')
  }
  return current.device
}
