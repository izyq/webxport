import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import test from 'node:test'
import Database from 'better-sqlite3'
import type { ToolSpec } from '@webxport/core'
import { ensureApiSegments } from '../src/api-path.js'
import { buildApp, type AppHandle } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import { hashToken } from '../src/crypto.js'
import { openDatabase } from '../src/db.js'

process.env.WEBXPORT_LOG_LEVEL = 'silent'

const AUTH = 'Bearer fixture-token'

interface Fixture {
  readonly server: ReturnType<typeof createServer>
  readonly base: string
}

async function getFreePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('无法分配端口')
  const port = address.port
  server.close()
  await once(server, 'close')
  return port
}

async function startFixture(): Promise<Fixture> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.headers.authorization !== AUTH) {
      response.writeHead(401, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: 'bad token' }))
      return
    }
    const url = new URL(request.url ?? '/', 'http://fixture.local')
    if (url.pathname === '/items') {
      if (url.searchParams.get('status') === 'fail') {
        response.writeHead(500, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: 'upstream failed' }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ status: url.searchParams.get('status'), items: [{ id: 'o1' }] }))
      return
    }
    if (url.pathname === '/export') {
      response.writeHead(200, {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="report.csv"',
      })
      response.end('id,total\no1,10\n')
      return
    }
    response.writeHead(404, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ error: 'not found' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fixture 未绑定端口')
  return { server, base: `http://127.0.0.1:${address.port}` }
}

async function jsonCall(
  base: string,
  cookie: string,
  pathname: string,
  method: string,
  body: unknown,
): Promise<{ status: number; body: unknown; cookie: string }> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (cookie !== '') headers.Cookie = cookie
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const setCookie = response.headers.get('set-cookie')
  const text = await response.text()
  return {
    status: response.status,
    body: text === '' ? null : (JSON.parse(text) as unknown),
    cookie: setCookie === null ? cookie : (setCookie.split(';')[0] ?? cookie),
  }
}

function jsonSpec(environmentId: string, target: string): ToolSpec {
  return {
    version: 1,
    environmentId,
    timeoutMs: 10_000,
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', description: '订单状态' } },
      required: ['status'],
      additionalProperties: false,
    },
    steps: [
      {
        kind: 'http',
        id: 'step1',
        request: {
          method: 'GET',
          url: `${target}/items?status={{ inputs.status }}`,
          headers: [['Authorization', 'Bearer {{ env.API_TOKEN }}']],
          body: null,
        },
        extract: {},
      },
    ],
    output: { kind: 'json', fromStep: 'step1', jsonPath: '$', maxBytes: 100_000 },
  }
}

function jsonSpecWithNote(environmentId: string, target: string): ToolSpec {
  const spec = jsonSpec(environmentId, target)
  return {
    ...spec,
    inputSchema: {
      ...spec.inputSchema,
      properties: {
        ...spec.inputSchema.properties,
        note: { type: 'string', description: '备注' },
      },
    },
  }
}

interface SwaggerDocument {
  openapi: string
  info: { title: string; version: string }
  servers: { url: string }[]
  components: {
    securitySchemes: { bearerAuth: { type: string; scheme: string } }
    schemas: Record<string, unknown>
  }
  paths: Record<
    string,
    {
      post: {
        operationId: string
        summary: string
        description: string
        security: { bearerAuth: unknown[] }[]
        requestBody: { content: { 'application/json': { schema: unknown } } }
        responses: Record<string, unknown>
      }
    }
  >
}

async function fetchSwaggerWithKey(
  base: string,
  segment: string,
  headers: Record<string, string>,
  key: string | null,
): Promise<{
  status: number
  document: SwaggerDocument | null
}> {
  const query = key === null ? '' : `?key=${encodeURIComponent(key)}`
  const response = await fetch(`${base}/api/${segment}/swagger.json${query}`, { headers })
  const text = await response.text()
  return {
    status: response.status,
    document: response.ok ? (JSON.parse(text) as SwaggerDocument) : null,
  }
}

async function fetchSwagger(
  base: string,
  segment: string,
  headers: Record<string, string>,
): Promise<{
  status: number
  document: SwaggerDocument | null
}> {
  return fetchSwaggerWithKey(base, segment, headers, null)
}

function artifactSpec(environmentId: string, target: string): ToolSpec {
  return {
    version: 1,
    environmentId,
    timeoutMs: 10_000,
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    steps: [
      {
        kind: 'http',
        id: 'download',
        request: {
          method: 'GET',
          url: `${target}/export`,
          headers: [['Authorization', 'Bearer {{ env.API_TOKEN }}']],
          body: null,
        },
        extract: {},
      },
    ],
    output: { kind: 'artifact', fromStep: 'download', filename: "报表'(1)*.csv" },
  }
}

test('正式业务 API：路径生成、发布固定、鉴权与文件输出', { timeout: 60_000 }, async () => {
  const fixture = await startFixture()
  const port = await getFreePort()
  const dataDir = mkdtempSync(path.join(tmpdir(), 'webxport-api-'))
  const config: ServerConfig = {
    host: '127.0.0.1',
    port,
    dataDir,
    publicUrl: `http://127.0.0.1:${port}`,
    masterKey: randomBytes(32),
    adminEmail: 'admin@test.local',
    adminPassword: 'test-password-123',
    recordingRetentionDays: 30,
    runRetentionDays: 90,
    webDistDir: null,
  }
  let handle: AppHandle | null = null
  try {
    const app = await buildApp(config)
    handle = app
    await app.app.listen({ host: config.host, port: config.port })
    const base = `http://127.0.0.1:${port}`
    const login = await jsonCall(base, '', '/api/auth/login', 'POST', {
      email: config.adminEmail,
      password: config.adminPassword,
    })
    assert.equal(login.status, 200)
    const cookie = login.cookie

    const environment = await jsonCall(base, cookie, '/api/environments', 'POST', {
      name: '测试环境 ERP',
      startUrl: fixture.base,
    })
    assert.equal(environment.status, 200)
    const environmentBody = environment.body as {
      environment: { id: string; apiSegment: string }
    }
    assert.equal(environmentBody.environment.apiSegment, 'ceshihuanjingerp')
    const environmentId = environmentBody.environment.id

    const reserved = await jsonCall(base, cookie, '/api/environments', 'POST', {
      name: 'tools',
      startUrl: fixture.base,
    })
    assert.equal((reserved.body as { environment: { apiSegment: string } }).environment.apiSegment, 'tools2')

    const vars = await jsonCall(base, cookie, `/api/environments/${environmentId}/vars`, 'PUT', {
      vars: [{ name: 'API_TOKEN', value: 'fixture-token' }],
    })
    assert.equal(vars.status, 200)

    const created = await jsonCall(base, cookie, '/api/tools', 'POST', {
      environmentId,
      name: '查询订单',
      slug: 'orders_query',
    })
    assert.equal(created.status, 200)
    const createdTool = (created.body as {
      tool: { tool: { id: string; apiSegment: string; apiPath: string } }
    }).tool.tool
    assert.equal(createdTool.apiSegment, 'orders_query')
    assert.equal(createdTool.apiPath, '/api/ceshihuanjingerp/orders_query')
    const toolId = createdTool.id

    const saved = await jsonCall(base, cookie, `/api/tools/${toolId}`, 'PUT', {
      draftSpec: jsonSpec(environmentId, fixture.base),
    })
    assert.equal(saved.status, 200)
    const published = await jsonCall(base, cookie, `/api/tools/${toolId}/publish`, 'POST', {})
    assert.equal(published.status, 200)
    assert.equal(
      (published.body as { apiPath: string }).apiPath,
      '/api/ceshihuanjingerp/orders_query',
    )

    const mcpKey = await jsonCall(base, cookie, '/api/keys', 'POST', {
      name: 'business-api',
      scopes: ['mcp'],
    })
    const apiKey = (mcpKey.body as { key: { token: string } }).key.token
    const envOnlyKey = await jsonCall(base, cookie, '/api/keys', 'POST', {
      name: 'env-only',
      scopes: ['env:write'],
    })
    const envKey = (envOnlyKey.body as { key: { token: string } }).key.token
    const revokedKey = await jsonCall(base, cookie, '/api/keys', 'POST', {
      name: 'revoked-key',
      scopes: ['mcp'],
    })
    const revokedKeyBody = (
      revokedKey.body as { key: { id: string; token: string } }
    ).key
    const otherToken = 'wx_other_user_token'
    app.db.prepare(
      'INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)',
    ).run('other-user', 'other@test.local', 'unused', Date.now())
    app.db.prepare(
      `INSERT INTO api_keys (id, user_id, name, key_hash, prefix, scopes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'other-key',
      'other-user',
      'other',
      hashToken(otherToken),
      otherToken.slice(0, 12),
      JSON.stringify(['mcp']),
      Date.now(),
    )

    // 环境段只在用户内唯一：另一个用户可以使用相同段，OpenAPI 必须按 Key 所属用户隔离。
    const otherSpec = jsonSpec('other-env', fixture.base)
    const otherNow = Date.now()
    app.db.prepare(
      `INSERT INTO environments (id, user_id, name, start_url, api_segment, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('other-env', 'other-user', '其他用户环境', fixture.base, 'ceshihuanjingerp', otherNow, otherNow)
    app.db.prepare(
      `INSERT INTO environments (id, user_id, name, start_url, api_segment, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('other-only-env', 'other-user', '仅其他用户环境', fixture.base, 'other_only', otherNow, otherNow)
    app.db.prepare(
      `INSERT INTO tools (id, user_id, environment_id, slug, api_segment, name, description,
         status, draft_spec, current_version_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'other-tool',
      'other-user',
      'other-env',
      'other_orders',
      'other_orders',
      '其他用户工具',
      '不应出现在当前用户的文档里',
      'enabled',
      JSON.stringify(otherSpec),
      'other-version',
      otherNow,
      otherNow,
    )
    app.db.prepare(
      `INSERT INTO tool_versions (id, tool_id, version, spec, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('other-version', 'other-tool', 1, JSON.stringify(otherSpec), otherNow)

    const noKeySwagger = await fetchSwagger(base, 'ceshihuanjingerp', {})
    assert.equal(noKeySwagger.status, 401)
    const emptyKeySwagger = await fetchSwaggerWithKey(base, 'ceshihuanjingerp', {}, '')
    assert.equal(emptyKeySwagger.status, 401)
    const sessionSwagger = await fetchSwagger(base, 'ceshihuanjingerp', { Cookie: cookie })
    assert.equal(sessionSwagger.status, 401)
    const invalidKeySwagger = await fetchSwaggerWithKey(
      base,
      'ceshihuanjingerp',
      {},
      'wx_invalid_key',
    )
    assert.equal(invalidKeySwagger.status, 401)
    const wrongScopeSwagger = await fetchSwaggerWithKey(
      base,
      'ceshihuanjingerp',
      {},
      envKey,
    )
    assert.equal(wrongScopeSwagger.status, 401)
    const queryKeyWithSession = await fetchSwaggerWithKey(
      base,
      'ceshihuanjingerp',
      { Cookie: cookie },
      apiKey,
    )
    assert.equal(queryKeyWithSession.status, 200)
    const otherUserSwagger = await fetchSwaggerWithKey(
      base,
      'ceshihuanjingerp',
      {},
      otherToken,
    )
    assert.equal(otherUserSwagger.status, 200)
    assert.deepEqual(Object.keys(otherUserSwagger.document?.paths ?? {}), [
      '/api/ceshihuanjingerp/other_orders',
    ])
    const missingEnvironmentSwagger = await fetchSwaggerWithKey(base, 'not_here', {}, apiKey)
    assert.equal(missingEnvironmentSwagger.status, 404)
    const unownedEnvironmentSwagger = await fetchSwaggerWithKey(base, 'other_only', {}, apiKey)
    assert.equal(unownedEnvironmentSwagger.status, 404)

    // 兼容入口：Authorization: Bearer 仍可获取文档，且不会被有效会话 Cookie 覆盖。
    const bearerCompatibleSwagger = await fetchSwagger(base, 'ceshihuanjingerp', {
      Authorization: `Bearer ${apiKey}`,
    })
    assert.equal(bearerCompatibleSwagger.status, 200)
    const bearerWithSessionSwagger = await fetchSwagger(base, 'ceshihuanjingerp', {
      Authorization: `Bearer ${apiKey}`,
      Cookie: cookie,
    })
    assert.equal(bearerWithSessionSwagger.status, 200)

    const swagger = await fetchSwaggerWithKey(base, 'ceshihuanjingerp', {}, apiKey)
    assert.equal(swagger.status, 200)
    const document = swagger.document
    assert.ok(document !== null)
    assert.equal(document.openapi, '3.0.3')
    assert.deepEqual(document.servers, [{ url: config.publicUrl }])
    assert.deepEqual(document.components.securitySchemes.bearerAuth, {
      type: 'http',
      scheme: 'bearer',
      description: '带 mcp 权限的 API Key，格式为 Bearer wx_...',
    })
    assert.deepEqual(Object.keys(document.paths), ['/api/ceshihuanjingerp/orders_query'])
    const operation = document.paths['/api/ceshihuanjingerp/orders_query']?.post
    assert.ok(operation !== undefined)
    assert.equal(operation.operationId, 'orders_query')
    assert.equal(operation.summary, '查询订单')
    assert.deepEqual(operation.security, [{ bearerAuth: [] }])
    assert.deepEqual(operation.requestBody.content['application/json'].schema, {
      type: 'object',
      properties: { status: { type: 'string', description: '订单状态' } },
      required: ['status'],
      additionalProperties: false,
    })
    for (const status of ['200', '400', '401', '404', '500', '502', '504']) {
      assert.ok(operation.responses[status] !== undefined, `缺少 ${status} 响应定义`)
    }
    const documentText = JSON.stringify(document)
    assert.equal(documentText.includes('fixture-token'), false)
    assert.equal(documentText.includes('API_TOKEN'), false)
    assert.equal(documentText.includes('steps'), false)
    assert.equal(documentText.includes('items?status'), false)
    assert.equal(documentText.includes(apiKey), false)

    const emptySwagger = await fetchSwaggerWithKey(base, 'tools2', {}, apiKey)
    assert.equal(emptySwagger.status, 200)
    assert.deepEqual(emptySwagger.document?.paths, {})
    assert.equal(emptySwagger.document?.openapi, '3.0.3')

    const modifiedDraft = jsonSpecWithNote(environmentId, fixture.base)
    const draftUpdate = await jsonCall(base, cookie, `/api/tools/${toolId}`, 'PUT', {
      draftSpec: modifiedDraft,
    })
    assert.equal(draftUpdate.status, 200)
    const draftUpdateBody = draftUpdate.body as { publishedSpec: ToolSpec; apiUrl: string }
    assert.equal('note' in draftUpdateBody.publishedSpec.inputSchema.properties, false)
    assert.equal(draftUpdateBody.apiUrl, `${config.publicUrl}/api/ceshihuanjingerp/orders_query`)
    const detailAfterDraft = await jsonCall(base, cookie, `/api/tools/${toolId}`, 'GET', undefined)
    assert.equal(detailAfterDraft.status, 200)
    const detailBody = detailAfterDraft.body as {
      draftSpec: ToolSpec
      publishedSpec: ToolSpec
      apiUrl: string
    }
    assert.equal('note' in detailBody.draftSpec.inputSchema.properties, true)
    assert.equal('note' in detailBody.publishedSpec.inputSchema.properties, false)
    assert.equal(
      detailBody.apiUrl,
      `${config.publicUrl}/api/ceshihuanjingerp/orders_query`,
    )
    const swaggerBeforePublish = await fetchSwaggerWithKey(
      base,
      'ceshihuanjingerp',
      {},
      apiKey,
    )
    const schemaBeforePublish = swaggerBeforePublish.document?.paths[
      '/api/ceshihuanjingerp/orders_query'
    ]?.post.requestBody.content['application/json'].schema as
      | { properties: Record<string, unknown> }
      | undefined
    assert.ok(schemaBeforePublish !== undefined)
    assert.equal('note' in schemaBeforePublish.properties, false)

    const endpoint = `${base}/api/ceshihuanjingerp/orders_query`
    const ok = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paid' }),
    })
    assert.equal(ok.status, 200)
    assert.match(ok.headers.get('content-type') ?? '', /^application\/json/)
    assert.notEqual(ok.headers.get('x-webxport-run-id'), null)
    assert.deepEqual(await ok.json(), { status: 'paid', items: [{ id: 'o1' }] })

    const runId = ok.headers.get('x-webxport-run-id') ?? ''
    const runDetail = await jsonCall(base, cookie, `/api/runs/${runId}`, 'GET', undefined)
    assert.equal(runDetail.status, 200)
    assert.equal(
      (runDetail.body as { run: { trigger: string } }).run.trigger,
      'api',
    )

    const revokedBefore = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${revokedKeyBody.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'paid' }),
    })
    assert.equal(revokedBefore.status, 200)
    const revoke = await jsonCall(
      base,
      cookie,
      `/api/keys/${revokedKeyBody.id}`,
      'DELETE',
      undefined,
    )
    assert.equal(revoke.status, 200)
    const revokedAfter = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${revokedKeyBody.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'paid' }),
    })
    assert.equal(revokedAfter.status, 401)

    const otherUserCall = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${otherToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'paid' }),
    })
    assert.equal(otherUserCall.status, 404)

    const noAuth = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paid' }),
    })
    assert.equal(noAuth.status, 401)

    const sessionCall = await fetch(endpoint, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paid' }),
    })
    assert.equal(sessionCall.status, 401)

    const wrongScope = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${envKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paid' }),
    })
    assert.equal(wrongScope.status, 401)

    const missing = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(missing.status, 400)
    assert.match(JSON.stringify(await missing.json()), /INPUT_INVALID/)
    assert.match(JSON.stringify(await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paid', extra: true }),
    }).then((response) => response.json())), /INPUT_INVALID/)

    const nullBody = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: 'null',
    })
    assert.equal(nullBody.status, 400)
    assert.match(JSON.stringify(await nullBody.json()), /INPUT_INVALID/)

    const upstreamFailure = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'fail' }),
    })
    assert.equal(upstreamFailure.status, 502)
    const upstreamError = (await upstreamFailure.json()) as {
      error: { code: string; message: string }
    }
    assert.equal(upstreamError.error.code, 'UPSTREAM_HTTP_ERROR')
    assert.match(upstreamError.error.message, /500/)

    const lockedEdit = await jsonCall(base, cookie, `/api/tools/${toolId}`, 'PUT', {
      apiSegment: 'orders_changed',
    })
    assert.equal(lockedEdit.status, 409)
    assert.match(JSON.stringify(lockedEdit.body), /首次发布时固定/)

    const renamed = await jsonCall(base, cookie, `/api/tools/${toolId}`, 'PUT', {
      name: '查询订单新版',
      slug: 'orders_query_v2',
    })
    assert.equal(renamed.status, 200)
    const renamedTool = (renamed.body as { tool: { apiPath: string } }).tool
    assert.equal(renamedTool.apiPath, '/api/ceshihuanjingerp/orders_query')
    const publishV2 = await jsonCall(base, cookie, `/api/tools/${toolId}/publish`, 'POST', {})
    assert.equal((publishV2.body as { version: number }).version, 2)
    const envRenamed = await jsonCall(base, cookie, `/api/environments/${environmentId}`, 'PATCH', {
      name: '改名后的环境',
    })
    assert.equal(
      (envRenamed.body as { environment: { apiSegment: string } }).environment.apiSegment,
      'ceshihuanjingerp',
    )

    const second = await jsonCall(base, cookie, '/api/tools', 'POST', {
      environmentId,
      name: '导出报表',
      slug: 'export_orders',
      apiSegment: 'report_export',
    })
    assert.equal(second.status, 200)
    const secondId = (second.body as { tool: { tool: { id: string } } }).tool.tool.id
    const unfinished = await fetch(`${base}/api/ceshihuanjingerp/report_export`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(unfinished.status, 404)
    const afterUnpublishedTool = await fetchSwaggerWithKey(
      base,
      'ceshihuanjingerp',
      {},
      apiKey,
    )
    assert.deepEqual(Object.keys(afterUnpublishedTool.document?.paths ?? {}), [
      '/api/ceshihuanjingerp/orders_query',
    ])

    const conflictTool = await jsonCall(base, cookie, '/api/tools', 'POST', {
      environmentId,
      name: '冲突工具',
      slug: 'conflict_tool',
    })
    const conflictToolId = (conflictTool.body as { tool: { tool: { id: string } } }).tool.tool.id
    const conflict = await jsonCall(base, cookie, `/api/tools/${conflictToolId}`, 'PUT', {
      apiSegment: 'report_export',
    })
    assert.equal(conflict.status, 409)
    assert.match(JSON.stringify(conflict.body), /\/api\/ceshihuanjingerp\/report_export/)
    const free = await jsonCall(base, cookie, `/api/tools/${conflictToolId}`, 'PUT', {
      apiSegment: 'conflict_tool_v2',
    })
    assert.equal(free.status, 200)

    const longSegment = 'l'.repeat(128)
    const longTool = await jsonCall(base, cookie, '/api/tools', 'POST', {
      environmentId,
      name: '长路径工具',
      slug: 'long_path_tool',
      apiSegment: longSegment,
    })
    assert.equal(longTool.status, 200)
    const longToolId = (
      longTool.body as { tool: { tool: { id: string; apiSegment: string } } }
    ).tool.tool.id
    assert.equal(
      (longTool.body as { tool: { tool: { apiSegment: string } } }).tool.tool.apiSegment.length,
      128,
    )
    await jsonCall(base, cookie, `/api/tools/${longToolId}`, 'PUT', {
      draftSpec: jsonSpec(environmentId, fixture.base),
    })
    await jsonCall(base, cookie, `/api/tools/${longToolId}/publish`, 'POST', {})
    const longPath = await fetch(`${base}/api/ceshihuanjingerp/${longSegment}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paid' }),
    })
    assert.equal(longPath.status, 200, await longPath.text())
    const tooLong = await jsonCall(base, cookie, '/api/tools', 'POST', {
      environmentId,
      name: '超长路径工具',
      slug: 'too_long_path_tool',
      apiSegment: 'l'.repeat(129),
    })
    assert.equal(tooLong.status, 400)

    const artifactTool = await jsonCall(base, cookie, '/api/tools', 'POST', {
      environmentId,
      name: '导出文件',
      slug: 'export_file',
    })
    const artifactToolId = (artifactTool.body as { tool: { tool: { id: string } } }).tool.tool.id
    await jsonCall(base, cookie, `/api/tools/${artifactToolId}`, 'PUT', {
      draftSpec: artifactSpec(environmentId, fixture.base),
    })
    await jsonCall(base, cookie, `/api/tools/${artifactToolId}/publish`, 'POST', {})
    const file = await fetch(`${base}/api/ceshihuanjingerp/export_file`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(file.status, 200)
    assert.equal(file.headers.get('content-type'), 'text/csv')
    assert.equal(file.headers.get('content-length'), '15')
    assert.equal(
      file.headers.get('content-disposition'),
      "attachment; filename*=UTF-8''%E6%8A%A5%E8%A1%A8%27%281%29%2A.csv",
    )
    assert.equal(await file.text(), 'id,total\no1,10\n')

    await jsonCall(base, cookie, `/api/tools/${toolId}/disable`, 'POST', {})
    const disabled = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paid' }),
    })
    assert.equal(disabled.status, 404)
    const disabledSwagger = await fetchSwaggerWithKey(base, 'ceshihuanjingerp', {}, apiKey)
    assert.equal(
      Object.hasOwn(disabledSwagger.document?.paths ?? {}, '/api/ceshihuanjingerp/orders_query'),
      false,
    )
    assert.equal(
      Object.hasOwn(disabledSwagger.document?.paths ?? {}, '/api/ceshihuanjingerp/export_file'),
      true,
    )
    await jsonCall(base, cookie, `/api/tools/${toolId}/publish`, 'POST', {})
    const enabledAgain = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paid' }),
    })
    assert.equal(enabledAgain.status, 200)
    const enabledSwagger = await fetchSwaggerWithKey(base, 'ceshihuanjingerp', {}, apiKey)
    assert.equal(
      Object.hasOwn(enabledSwagger.document?.paths ?? {}, '/api/ceshihuanjingerp/orders_query'),
      true,
    )

    assert.equal(secondId === '', false)
  } finally {
    if (handle !== null) await handle.close()
    fixture.server.closeAllConnections()
    fixture.server.close()
    await once(fixture.server, 'close')
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('旧库迁移：修复重复路径段后建立唯一索引', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'webxport-legacy-duplicate-'))
  const file = path.join(dataDir, 'webxport.db')
  const legacy = new Database(file)
  try {
    legacy.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE environments (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        start_url TEXT NOT NULL,
        api_segment TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE tools (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        api_segment TEXT,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'draft',
        draft_spec TEXT,
        current_version_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO users VALUES ('u1', 'duplicate@test.local', 'hash', 1);
      INSERT INTO environments VALUES ('e1', 'u1', '测试', 'http://example.test', 'ceshi', 1, 1);
      INSERT INTO environments VALUES ('e2', 'u1', '测试二', 'http://example.test', 'ceshi', 2, 2);
      INSERT INTO tools VALUES ('t1', 'u1', 'e1', 'first_tool', 'same_segment', '一', '', 'draft', NULL, NULL, 1, 1);
      INSERT INTO tools VALUES ('t2', 'u1', 'e1', 'second_tool', 'same_segment', '二', '', 'draft', NULL, NULL, 2, 2);
    `)
  } finally {
    legacy.close()
  }
  const db = openDatabase(file)
  try {
    const environments = db
      .prepare('SELECT id, api_segment FROM environments ORDER BY id')
      .all() as { id: string; api_segment: string }[]
    assert.deepEqual(environments, [
      { id: 'e1', api_segment: 'ceshi' },
      { id: 'e2', api_segment: 'ceshi2' },
    ])
    const tools = db
      .prepare('SELECT id, api_segment FROM tools ORDER BY id')
      .all() as { id: string; api_segment: string }[]
    assert.deepEqual(tools, [
      { id: 't1', api_segment: 'same_segment' },
      { id: 't2', api_segment: 'same_segment_2' },
    ])
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO environments (id, user_id, name, start_url, api_segment, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run('e3', 'u1', '再重复', 'http://example.test', 'ceshi2', 3, 3),
      /UNIQUE constraint failed/,
    )
  } finally {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('旧库迁移：补齐历史环境与已发布工具的路径段', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'webxport-legacy-'))
  const file = path.join(dataDir, 'webxport.db')
  const legacy = new Database(file)
  try {
    legacy.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE environments (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        start_url TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE tools (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'draft',
        draft_spec TEXT,
        current_version_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO users VALUES ('u1', 'legacy@test.local', 'hash', 1);
      INSERT INTO environments VALUES ('e1', 'u1', '测试环境', 'http://example.test', 1, 1);
      INSERT INTO environments VALUES ('e2', 'u1', '测试环境', 'http://example.test', 1, 1);
      INSERT INTO tools VALUES ('t1', 'u1', 'e1', 'legacy_tool', '历史工具', '', 'enabled', NULL, 'v1', 1, 1);
      INSERT INTO tools VALUES ('t2', 'u1', 'e1', 'legacy_draft', '历史草稿', '', 'draft', NULL, NULL, 1, 1);
    `)
  } finally {
    legacy.close()
  }
  const db = openDatabase(file)
  try {
    ensureApiSegments(db)
    const environments = db
      .prepare('SELECT id, api_segment FROM environments ORDER BY id')
      .all() as { id: string; api_segment: string }[]
    assert.deepEqual(environments, [
      { id: 'e1', api_segment: 'ceshihuanjing' },
      { id: 'e2', api_segment: 'ceshihuanjing2' },
    ])
    const tools = db
      .prepare('SELECT id, api_segment, current_version_id FROM tools ORDER BY id')
      .all() as { id: string; api_segment: string; current_version_id: string | null }[]
    assert.deepEqual(tools, [
      { id: 't1', api_segment: 'legacy_tool', current_version_id: 'v1' },
      { id: 't2', api_segment: 'legacy_draft', current_version_id: null },
    ])
    const environmentIndexes = db
      .prepare("PRAGMA index_list('environments')")
      .all() as { name: string; unique: number }[]
    assert.ok(
      environmentIndexes.some(
        (index) => index.name === 'uq_environments_user_api' && index.unique === 1,
      ),
    )
    const toolIndexes = db
      .prepare("PRAGMA index_list('tools')")
      .all() as { name: string; unique: number }[]
    assert.ok(
      toolIndexes.some((index) => index.name === 'uq_tools_env_api' && index.unique === 1),
    )
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO environments (id, user_id, name, start_url, api_segment, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run('e3', 'u1', '重复环境', 'http://example.test', 'ceshihuanjing', 2, 2),
      /UNIQUE constraint failed: environments\.user_id, environments\.api_segment/,
    )
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO tools (id, user_id, environment_id, slug, api_segment, name, description, status, draft_spec, current_version_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run('t3', 'u1', 'e1', 'legacy_duplicate', 'legacy_tool', '重复工具', '', 'draft', null, null, 2, 2),
      /UNIQUE constraint failed: tools\.environment_id, tools\.api_segment/,
    )
  } finally {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
