import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildApp, type AppHandle } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'

process.env.WEBXPORT_LOG_LEVEL = 'silent'

async function getFreePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('无法分配端口')
  const { port } = address
  server.close()
  await once(server, 'close')
  return port
}

async function callJson(
  base: string,
  cookie: string,
  pathname: string,
  method: string,
  body: unknown,
): Promise<{ status: number; body: unknown; cookie: string }> {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      ...(cookie === '' ? {} : { Cookie: cookie }),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const rawCookie = response.headers.get('set-cookie')
  const nextCookie = rawCookie === null ? cookie : (rawCookie.split(';')[0] ?? cookie)
  return { status: response.status, body: (await response.json()) as unknown, cookie: nextCookie }
}

test('管理员修改密码：校验旧密码、撤销其他会话并用新密码重新登录', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'webxport-auth-test-'))
  let handle: AppHandle | null = null
  try {
    const port = await getFreePort()
    const base = `http://127.0.0.1:${port}`
    const config: ServerConfig = {
      host: '127.0.0.1',
      port,
      dataDir,
      publicUrl: base,
      masterKey: randomBytes(32),
      adminEmail: 'admin@test.local',
      adminPassword: 'initial-password-123',
      recordingRetentionDays: 30,
      runRetentionDays: 90,
      webDistDir: null,
    }
    handle = await buildApp(config)
    await handle.app.listen({ host: config.host, port: config.port })

    const sessionA = await callJson(base, '', '/api/auth/login', 'POST', {
      email: config.adminEmail,
      password: config.adminPassword,
    })
    assert.equal(sessionA.status, 200)

    const sessionB = await callJson(base, '', '/api/auth/login', 'POST', {
      email: config.adminEmail,
      password: config.adminPassword,
    })
    assert.equal(sessionB.status, 200)

    const wrongCurrent = await callJson(base, sessionA.cookie, '/api/auth/password', 'POST', {
      currentPassword: 'wrong-password',
      newPassword: 'new-password-456',
    })
    assert.equal(wrongCurrent.status, 400)

    const tooShort = await callJson(base, sessionA.cookie, '/api/auth/password', 'POST', {
      currentPassword: config.adminPassword,
      newPassword: 'short',
    })
    assert.equal(tooShort.status, 400)

    const changed = await callJson(base, sessionA.cookie, '/api/auth/password', 'POST', {
      currentPassword: config.adminPassword,
      newPassword: 'new-password-456',
    })
    assert.equal(changed.status, 200)

    const meA = await callJson(base, sessionA.cookie, '/api/auth/me', 'GET', undefined)
    assert.equal(meA.status, 200)

    const meB = await callJson(base, sessionB.cookie, '/api/auth/me', 'GET', undefined)
    assert.equal(meB.status, 401)

    const oldLogin = await callJson(base, '', '/api/auth/login', 'POST', {
      email: config.adminEmail,
      password: config.adminPassword,
    })
    assert.equal(oldLogin.status, 401)

    const newLogin = await callJson(base, '', '/api/auth/login', 'POST', {
      email: config.adminEmail,
      password: 'new-password-456',
    })
    assert.equal(newLogin.status, 200)
  } finally {
    if (handle !== null) await handle.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
