import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { badRequest, unauthorized } from '../api-errors.js'
import {
  createSession,
  deleteSession,
  requireSession,
  requireUser,
} from '../auth.js'
import { hashPassword, verifyPassword } from '../crypto.js'
import { one, run, type UserRow } from '../db.js'
import type { RouteDeps } from '../route-deps.js'
import { parseBody } from '../validate.js'

const loginSchema = z
  .object({
    email: z.string().min(1),
    password: z.string().min(1),
  })
  .strict()

const SESSION_COOKIE = 'wx_session'
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60

export function registerAuthRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.post('/api/auth/login', async (request, reply) => {
    const body = parseBody(loginSchema, request.body)
    const user = one<UserRow>(deps.db, 'SELECT * FROM users WHERE email = @email', {
      email: body.email.trim(),
    })
    if (user === undefined || !verifyPassword(body.password, user.password_hash)) {
      throw unauthorized('邮箱或密码错误')
    }
    const session = createSession(deps.db, user.id)
    reply.setCookie(SESSION_COOKIE, session.token, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: deps.config.publicUrl.startsWith('https://'),
      maxAge: SESSION_MAX_AGE_SECONDS,
    })
    return { user: publicUser(user) }
  })

  app.post('/api/auth/logout', async (request, reply) => {
    if (request.auth?.kind === 'session') {
      deleteSession(deps.db, request.auth.sessionId)
    }
    reply.clearCookie(SESSION_COOKIE, { path: '/' })
    return { ok: true }
  })

  app.get('/api/auth/me', async (request) => {
    const user = requireUser(request.auth)
    return { user: publicUser(user), authKind: request.auth?.kind ?? null }
  })

  app.post('/api/auth/password', async (request) => {
    const { user, sessionId } = requireSession(request.auth)
    const body = parseBody(
      z
        .object({
          currentPassword: z.string().min(1, '请输入当前密码'),
          newPassword: z.string().min(8, '新密码至少需要 8 位'),
        })
        .strict(),
      request.body,
    )
    if (!verifyPassword(body.currentPassword, user.password_hash)) {
      throw badRequest('当前密码不正确')
    }
    run(deps.db, 'UPDATE users SET password_hash = @hash WHERE id = @id', {
      hash: hashPassword(body.newPassword),
      id: user.id,
    })
    run(deps.db, 'DELETE FROM sessions WHERE user_id = @userId AND id != @sessionId', {
      userId: user.id,
      sessionId,
    })
    return { ok: true }
  })
}

export function publicUser(user: UserRow): { id: string; email: string; createdAt: number } {
  return { id: user.id, email: user.email, createdAt: user.created_at }
}
