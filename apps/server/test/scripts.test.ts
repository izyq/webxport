import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createEmptyInputSchema, type StepTrace, type ToolSpec } from '@webxport/core'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import { decryptString } from '../src/crypto.js'
import { one, type EnvVarRow } from '../src/db.js'

process.env.WEBXPORT_LOG_LEVEL = 'silent'

const CLIENT = 'test-client-private-value'
const TOKEN = 'new-upstream-token'
const TOKEN_SCRIPT = `
  ctx.assert(ctx.env.OTHER === 'secondary-secret')
  if (!ctx.env.ERP_TOKEN) {
    const response = await ctx.fetch(ctx.request.url.replace('/primary', '/token'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client: ctx.env.ERP_CLIENT })
    })
    ctx.assert(response.ok)
    const token = response.json().token
    ctx.env.set('ERP_TOKEN', token)
    ctx.env.set('CREATED_NUMBER', 42)
  }
  ctx.setHeader('Authorization', 'Bearer ' + ctx.env.ERP_TOKEN)
  console.log('令牌', ctx.env.ERP_TOKEN)
  return { '登录状态': 'ready' }
`

interface Payload {
  result: {
    ok: boolean
    runId: string
    steps: StepTrace[]
    output: unknown
    errorCode: string | null
    errorMessage: string | null
  }
}

test('AI 脚本生成只检查语法，运行可取令牌、加密写回并在后续步骤和下次调用复用', async (t) => {
  let tokenCalls = 0
  let upstreamCalls = 0
  let aiCalls = 0
  let aiCode = TOKEN_SCRIPT
  let prompt = ''
  const upstream = createServer(async (request, response) => {
    upstreamCalls += 1
    response.setHeader('Content-Type', 'application/json')
    if (request.url === '/token') {
      tokenCalls += 1
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      if (request.method !== 'POST' || JSON.parse(Buffer.concat(chunks).toString()).client !== CLIENT) {
        response.statusCode = 401
        response.end('{}')
        return
      }
      response.end(JSON.stringify({ token: TOKEN }))
      return
    }
    if (request.headers.authorization !== 'Bearer ' + TOKEN) {
      response.statusCode = 401
      response.end('{}')
      return
    }
    if (request.url === '/primary') {
      response.end(JSON.stringify({ ok: true }))
      return
    }
    if (request.url === '/follow/ready' && request.headers['x-created'] === '42') {
      response.end(JSON.stringify({ reused: true }))
      return
    }
    response.statusCode = 404
    response.end('{}')
  })
  const ai = createServer(async (request, response) => {
    aiCalls += 1
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    prompt = Buffer.concat(chunks).toString()
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ code: aiCode, explanation: '获取并缓存令牌' }) } }],
    }))
  })
  for (const server of [upstream, ai]) {
    const listening = once(server, 'listening')
    server.listen(0, '127.0.0.1')
    await listening
    t.after(async () => {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    })
  }
  const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
  const aiOrigin = `http://127.0.0.1:${(ai.address() as AddressInfo).port}`
  const dataDir = mkdtempSync(join(tmpdir(), 'webxport-scripts-'))
  const config: ServerConfig = {
    host: '127.0.0.1', port: 8787, dataDir, publicUrl: 'http://127.0.0.1:8787',
    masterKey: randomBytes(32), adminEmail: 'admin@test.local', adminPassword: 'test-password-123',
    recordingRetentionDays: 30, runRetentionDays: 90, webDistDir: null,
  }
  const handle = await buildApp(config)
  t.after(async () => {
    await handle.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const { app, db } = handle
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: {
    email: config.adminEmail, password: config.adminPassword,
  } })
  assert.equal(login.statusCode, 200, login.body)
  const session = login.cookies.find(({ name }) => name === 'wx_session')
  assert.ok(session)
  const cookies = { wx_session: session.value }

  const env = await app.inject({ method: 'POST', url: '/api/environments', cookies, payload: {
    name: 'ERP', startUrl: origin, allowPrivateNetwork: true,
  } })
  assert.equal(env.statusCode, 200, env.body)
  const environmentId = env.json<{ environment: { id: string } }>().environment.id
  const varsUrl = `/api/environments/${environmentId}/vars`
  const vars = await app.inject({ method: 'PUT', url: varsUrl, cookies, payload: { vars: [
    { name: 'ERP_CLIENT', value: CLIENT },
    { name: 'OTHER', value: 'secondary-secret' },
  ] } })
  assert.equal(vars.statusCode, 200, vars.body)

  const tool = await app.inject({ method: 'POST', url: '/api/tools', cookies, payload: {
    environmentId, name: 'ERP tool',
  } })
  assert.equal(tool.statusCode, 200, tool.body)
  const toolId = tool.json<{ tool: { tool: { id: string } } }>().tool.tool.id
  const toolUrl = `/api/tools/${toolId}`
  const generateUrl = toolUrl + '/scripts/generate'
  const definition: ToolSpec = {
    version: 3, environmentId, timeoutMs: 5000, inputSchema: createEmptyInputSchema(),
    steps: [
      { kind: 'http', id: 'first', request: { url: origin + '/primary', method: 'GET', headers: [], body: null }, extract: {} },
    ],
    output: { kind: 'json', fromStep: 'first', jsonPath: '$', maxBytes: 4096 },
  }
  const generation = { spec: definition, phase: 'pre', stepId: 'first', requirement: '取令牌、缓存并设置认证头' }
  assert.equal((await app.inject({ method: 'POST', url: generateUrl, payload: generation })).statusCode, 401)
  const missingAi = await app.inject({ method: 'POST', url: generateUrl, cookies, payload: generation })
  assert.equal(missingAi.statusCode, 400)
  assert.match(missingAi.body, /请先在 AI 设置里填写 API Key/)

  const settings = await app.inject({ method: 'PUT', url: '/api/settings/ai', cookies, payload: {
    provider: 'local', baseUrl: aiOrigin, model: 'stub',
  } })
  assert.equal(settings.statusCode, 200, settings.body)
  const invalidEnvironment = await app.inject({ method: 'POST', url: generateUrl, cookies, payload: {
    ...generation, spec: { ...definition, environmentId: 'other' },
  } })
  assert.equal(invalidEnvironment.statusCode, 400)
  assert.equal(aiCalls, 0)

  const generated = await app.inject({ method: 'POST', url: generateUrl, cookies, payload: generation })
  assert.equal(generated.statusCode, 200, generated.body)
  const { code, explanation } = generated.json<{ code: string; explanation: string }>()
  assert.equal(code, TOKEN_SCRIPT)
  assert.equal(explanation, '获取并缓存令牌')
  assert.match(prompt, /await ctx\.fetch/)
  assert.match(prompt, /ctx\.env\.set/)
  assert.match(prompt, /hmacSha256/)
  assert.match(prompt, /ERP_CLIENT/)
  assert.ok(!prompt.includes(CLIENT) && !prompt.includes('secondary-secret'))
  const unchanged = await app.inject({ method: 'GET', url: toolUrl, cookies })
  assert.equal(unchanged.json<{ draftSpec: unknown }>().draftSpec, null)

  for (const [invalid, message] of [
    ['await ctx.fetch(', /脚本语法错误/],
    ['// ' + '脚'.repeat(23_000), /脚本代码超过 64 KB/],
  ] as const) {
    aiCode = invalid
    const result = await app.inject({ method: 'POST', url: generateUrl, cookies, payload: generation })
    assert.equal(result.statusCode, 502, result.body)
    assert.match(result.body, message)
  }
  const savedToken = () => one<EnvVarRow>(db, 'SELECT * FROM env_vars WHERE environment_id = @id AND name = @name', {
    id: environmentId, name: 'ERP_TOKEN',
  })
  assert.equal(upstreamCalls, 0)
  assert.equal(savedToken(), undefined)

  const first = definition.steps[0]
  assert.ok(first?.kind === 'http')
  const runnable: ToolSpec = {
    ...definition,
    steps: [
      { ...first, scripts: { pre: { code } } },
      {
        kind: 'http', id: 'follow', extract: {},
        request: {
          method: 'GET', url: origin + '/follow/{{ steps.first.登录状态 }}',
          headers: [['Authorization', 'Bearer {{ env.ERP_TOKEN }}'], ['X-Created', '{{ env.CREATED_NUMBER }}']],
          body: null,
        },
      },
    ],
    output: { ...definition.output, fromStep: 'follow' },
  }
  const draft = await app.inject({ method: 'PUT', url: toolUrl, cookies, payload: { draftSpec: runnable } })
  assert.equal(draft.statusCode, 200, draft.body)
  const publish = await app.inject({ method: 'POST', url: toolUrl + '/publish', cookies })
  assert.equal(publish.statusCode, 200, publish.body)
  for (let i = 0; i < 2; i += 1) {
    const response = await app.inject({ method: 'POST', url: toolUrl + '/test', cookies, payload: {} })
    assert.equal(response.statusCode, 200, response.body)
    const { result } = response.json<Payload>()
    assert.ok(result.ok, result.errorMessage ?? response.body)
    assert.deepEqual(result.output, { reused: true })
    assert.deepEqual(result.steps[0]?.scriptLogs, ['令牌 ***'])
    const run = await app.inject({ method: 'GET', url: `/api/runs/${result.runId}`, cookies })
    assert.equal(run.statusCode, 200, run.body)
    assert.ok(!run.body.includes('scriptLogs') && !run.body.includes(TOKEN))
  }
  assert.equal(tokenCalls, 1)
  const row = savedToken()
  assert.ok(row)
  assert.notEqual(row.value_ciphertext, TOKEN)
  assert.equal(decryptString(row.value_ciphertext, config.masterKey), TOKEN)

  const failing = await app.inject({ method: 'POST', url: toolUrl + '/test', cookies, payload: {
    spec: {
      ...definition,
      steps: [{
        ...first,
        scripts: { pre: { code: 'ctx.env.set("TEMP", "temporary-secret"); ctx.log(ctx.env.TEMP); throw Error("failed")' } },
      }],
    },
  } })
  assert.equal(failing.statusCode, 200, failing.body)
  const { result } = failing.json<Payload>()
  assert.equal(result.errorCode, 'SCRIPT_ERROR')
  assert.match(result.errorMessage ?? '', /最近脚本日志：\n\*\*\*/)
  assert.deepEqual(result.steps[0]?.scriptLogs, ['***'])
  assert.equal(upstreamCalls, 5)
  assert.equal(one(db, 'SELECT name FROM env_vars WHERE environment_id = @id AND name = @name', {
    id: environmentId, name: 'TEMP',
  }), undefined)
})
