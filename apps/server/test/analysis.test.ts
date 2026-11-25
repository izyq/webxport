import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { buildApp, type AppHandle } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'

process.env.WEBXPORT_LOG_LEVEL = 'silent'

const AUTH = 'Bearer secret-token-123'

const PLAN = {
  tool: {
    name: '订单导出',
    description: '按订单状态查询订单并导出 CSV，返回下载链接。',
  },
  steps: [
    {
      index: 0,
      purpose: '查询订单',
      candidateParams: [
        {
          location: 'query',
          path: 'status',
          name: 'status',
          type: 'string',
          description: '订单状态，例如 paid / shipped',
          value: 'paid',
          confidence: 0.95,
        },
      ],
      extracts: [],
    },
    { index: 1, purpose: '创建导出任务', candidateParams: [], extracts: [] },
    { index: 2, purpose: '下载导出文件', candidateParams: [], extracts: [] },
  ],
  envBindings: [
    { header: 'authorization', suggestedEnvName: 'ERP_TOKEN', prefix: 'Bearer ' },
  ],
  output: { kind: 'artifact', stepIndex: 2, filename: 'orders.csv' },
}

async function getFreePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as AddressInfo
  server.close()
  await once(server, 'close')
  return address.port
}

async function startErpFixture(): Promise<{
  server: ReturnType<typeof createServer>
  base: string
}> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://fixture.local')
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      if (request.headers.authorization !== AUTH) {
        response.writeHead(401, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: 'bad token' }))
        return
      }
      if (url.pathname === '/api/orders') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ data: [{ id: 'o1' }, { id: 'o2' }] }))
        return
      }
      if (url.pathname === '/api/exports' && request.method === 'POST') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ task_id: 't1' }))
        return
      }
      if (url.pathname === '/files/t1.csv') {
        response.writeHead(200, {
          'Content-Type': 'text/csv',
          'Content-Disposition': 'attachment; filename="orders.csv"',
        })
        response.end('id,total\no1,10\no2,20\n')
        return
      }
      response.writeHead(404, { 'Content-Type': 'application/json' })
      response.end('{}')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as AddressInfo
  return { server, base: `http://127.0.0.1:${address.port}` }
}

interface ApiResponse {
  readonly status: number
  readonly body: unknown
}

async function jsonCall(
  base: string,
  cookie: string,
  pathname: string,
  method: string,
  body: unknown,
): Promise<{ response: ApiResponse; cookie: string }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (cookie !== '') headers.Cookie = cookie
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const setCookie = response.headers.get('set-cookie')
  const text = await response.text()
  return {
    response: { status: response.status, body: text === '' ? null : JSON.parse(text) },
    cookie: setCookie === null ? cookie : (setCookie.split(';')[0] ?? cookie),
  }
}

function exchangePayload(
  seq: number,
  method: string,
  url: string,
  requestHeaders: [string, string][],
  requestBody: string | null,
  status: number,
  responseHeaders: [string, string][],
  responseBody: string | null,
): Record<string, unknown> {
  const requestContentType =
    requestHeaders.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? null
  const responseContentType =
    responseHeaders.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? null
  return {
    seq,
    type: 'XHR',
    method,
    url,
    requestHeaders,
    requestBodyBase64: requestBody === null ? null : Buffer.from(requestBody).toString('base64'),
    requestContentType,
    status,
    responseHeaders,
    responseBodyBase64:
      responseBody === null ? null : Buffer.from(responseBody).toString('base64'),
    responseContentType,
    startedAt: Date.now(),
    durationMs: 10,
    requestBodyTruncated: false,
    responseBodyTruncated: false,
  }
}

test('AI 分析 → 卡片答案 → 自动绑定 → 发布 → MCP 调用', { timeout: 120_000 }, async () => {
  const erp = await startErpFixture()
  let failAi = false
  const aiServer = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      if (request.url !== '/chat/completions') {
        response.writeHead(404)
        response.end()
        return
      }
      const content = failAi ? '这不是 JSON' : JSON.stringify(PLAN)
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          choices: [{ message: { content } }],
        }),
      )
    })
  })
  aiServer.listen(0, '127.0.0.1')
  await once(aiServer, 'listening')
  const aiPort = (aiServer.address() as AddressInfo).port

  const port = await getFreePort()
  const dataDir = mkdtempSync(path.join(tmpdir(), 'webxport-analysis-'))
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
  let client: Client | null = null
  try {
    handle = await buildApp(config)
    await handle.app.listen({ host: config.host, port: config.port })
    const base = `http://127.0.0.1:${port}`
    let cookie = ''

    const login = await jsonCall(base, cookie, '/api/auth/login', 'POST', {
      email: config.adminEmail,
      password: config.adminPassword,
    })
    assert.equal(login.response.status, 200)
    cookie = login.cookie

    const envResponse = await jsonCall(base, cookie, '/api/environments', 'POST', {
      name: 'AI 测试 ERP',
      startUrl: erp.base,
      allowPrivateNetwork: true,
    })
    const environmentId = (envResponse.response.body as { environment: { id: string } })
      .environment.id

    const settings = await jsonCall(base, cookie, '/api/settings/ai', 'PUT', {
      provider: 'local',
      baseUrl: `http://127.0.0.1:${aiPort}`,
      model: 'stub-model',
    })
    assert.equal(settings.response.status, 200)

    const pairing = await jsonCall(base, cookie, '/api/desktop/pairing-tokens', 'POST', {})
    const pairingToken = (pairing.response.body as { token: string }).token
    const paired = await jsonCall(base, '', '/api/desktop/pair', 'POST', {
      token: pairingToken,
      deviceName: 'analysis-test',
    })
    const deviceToken = (paired.response.body as { deviceToken: string }).deviceToken

    const recordingResponse = await jsonCall(base, cookie, '/api/recordings', 'POST', {
      environmentId,
      name: '订单导出录制',
    })
    const recordingId = (recordingResponse.response.body as { recording: { id: string } })
      .recording.id
    const exchanges = [
      {
        ...exchangePayload(
          0,
          'GET',
          `${erp.base}/app`,
          [],
          null,
          200,
          [['Content-Type', 'text/html; charset=utf-8']],
          '<html><body>app</body></html>',
        ),
        type: 'Document',
      },
      exchangePayload(
        1,
        'GET',
        `${erp.base}/api/orders?status=paid`,
        [['Authorization', AUTH], ['Accept', 'application/json']],
        null,
        200,
        [['Content-Type', 'application/json']],
        JSON.stringify({ data: [{ id: 'o1' }, { id: 'o2' }] }),
      ),
      exchangePayload(
        2,
        'POST',
        `${erp.base}/api/exports`,
        [['Authorization', AUTH], ['Content-Type', 'application/json']],
        JSON.stringify({ orderIds: ['o1', 'o2'] }),
        200,
        [['Content-Type', 'application/json']],
        JSON.stringify({ task_id: 't1' }),
      ),
      exchangePayload(
        3,
        'GET',
        `${erp.base}/files/t1.csv`,
        [['Authorization', AUTH]],
        null,
        200,
        [
          ['Content-Type', 'text/csv'],
          ['Content-Disposition', 'attachment; filename="orders.csv"'],
        ],
        'id,total\no1,10\no2,20\n',
      ),
    ]
    const upload = await fetch(`${base}/api/recordings/${recordingId}/exchanges`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ exchanges }),
    })
    assert.equal(upload.status, 200)

    const exchangeList = await jsonCall(
      base,
      cookie,
      `/api/recordings/${recordingId}/exchanges`,
      'GET',
      undefined,
    )
    const exchangeRows = (
      exchangeList.response.body as { exchanges: { id: string; type: string }[] }
    ).exchanges
    const analysisExchangeIds = exchangeRows
      .filter((item) => item.type !== 'Document')
      .map((item) => item.id)
    assert.equal(analysisExchangeIds.length, 3)

    const analysis = await jsonCall(
      base,
      cookie,
      `/api/recordings/${recordingId}/analyze`,
      'POST',
      { exchangeIds: analysisExchangeIds },
    )
    assert.equal(analysis.response.status, 200)
    const session = (
      analysis.response.body as {
        session: {
          id: string
          status: string
          plan: unknown
          questions: {
            id: string
            kind: string
            options?: { id: string }[]
            default?: unknown
          }[]
          warnings: string[]
          spec: {
            steps: {
              request: { url: unknown; headers: [string, string][] }
              extract: Record<string, unknown>
            }[]
          }
        }
      }
    ).session
    assert.equal(session.status, 'ready')
    assert.ok(session.plan !== null)
    assert.deepEqual(
      session.questions.map((question) => question.id),
      ['params', 'env:authorization', 'output'],
    )
    const envQuestion = session.questions.find(
      (question) => question.id === 'env:authorization',
    )
    assert.equal(envQuestion?.default, 'ERP_TOKEN')
    assert.ok(session.warnings.some((warning) => warning.includes('自动绑定')))
    assert.deepEqual(
      (session.spec.steps[0]?.request.url as { query: { name: string; value: unknown }[] }).query[0],
      { name: 'status', value: 'paid', codecs: [] },
    )

    const paramsQuestion = session.questions.find((question) => question.id === 'params')
    const answer = {
      answers: {
        params: paramsQuestion?.options?.map((option) => option.id) ?? [],
        'env:authorization': 'ERP_TOKEN',
        output: 'artifact',
      },
    }
    const answered = await jsonCall(
      base,
      cookie,
      `/api/analysis/${session.id}/answers`,
      'POST',
      answer,
    )
    assert.equal(answered.response.status, 200)
    const varsAfterAnswers = await jsonCall(
      base,
      cookie,
      `/api/environments/${environmentId}/vars`,
      'GET',
      undefined,
    )
    assert.ok(
      (varsAfterAnswers.response.body as { vars: { name: string }[] }).vars.some(
        (item) => item.name === 'ERP_TOKEN',
      ),
      '应用答案时应根据录制自动创建环境变量',
    )
    const updated = (
      answered.response.body as {
        session: {
          spec: {
            inputSchema: { properties: Record<string, unknown>; required: string[] }
            steps: {
              id: string
              request: { url: unknown; headers: [string, string][]; body: unknown }
              extract: Record<string, unknown>
            }[]
            output: { kind: string; fromStep: string }
          }
          warnings: string[]
        }
      }
    ).session
    assert.equal(updated.spec.inputSchema.required.includes('status'), true)
    assert.deepEqual(updated.spec.steps[0]?.extract.orderIds, {
      from: 'body',
      jsonPath: '$.data[*].id',
      multiple: true,
    })
    assert.deepEqual(
      (updated.spec.steps[1]?.request.body as { value: { orderIds: string } }).value.orderIds,
      '{{ steps.step1.orderIds }}',
    )
    assert.match(
      (updated.spec.steps[2]?.request.url as { base: string }).base,
      /\{\{ steps\.step2\.task_id \}\}/,
    )
    assert.deepEqual(
      updated.spec.steps[2]?.request.headers.find(
        ([name]) => name.toLowerCase() === 'authorization',
      ),
      ['Authorization', 'Bearer {{ env.ERP_TOKEN }}'],
    )
    assert.equal(updated.spec.output.kind, 'artifact')
    assert.equal(updated.spec.output.fromStep, 'step3')

    const applied = await jsonCall(
      base,
      cookie,
      `/api/analysis/${session.id}/apply`,
      'POST',
      { publish: true },
    )
    assert.equal(applied.response.status, 200, JSON.stringify(applied.response.body))
    const tool = applied.response.body as { toolId: string; slug: string; published: boolean }
    assert.equal(tool.published, true)

    const keyResponse = await jsonCall(base, cookie, '/api/keys', 'POST', {
      name: 'analysis-mcp',
      scopes: ['mcp', 'env:write'],
    })
    const apiKey = (keyResponse.response.body as { key: { token: string } }).key.token
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
    })
    client = new Client({ name: 'analysis-client', version: '1.0.0' }, { capabilities: {} })
    await client.connect(transport)
    const listed = await client.listTools()
    assert.ok(listed.tools.some((item) => item.name === tool.slug))
    const call = await client.callTool({ name: tool.slug, arguments: { status: 'paid' } })
    assert.notEqual(call.isError, true, JSON.stringify(call.content))
    const structured = call.structuredContent as
      | { artifact?: { url: string; filename: string } }
      | undefined
    assert.ok(structured?.artifact !== undefined)
    assert.equal(structured.artifact.filename, 'orders.csv')
    const download = await fetch(structured.artifact.url)
    assert.match(await download.text(), /o1,10/)

    failAi = true
    const failedAnalysis = await jsonCall(
      base,
      cookie,
      `/api/recordings/${recordingId}/analyze`,
      'POST',
      {},
    )
    const failedSession = (
      failedAnalysis.response.body as { session: { status: string; error: string | null } }
    ).session
    assert.equal(failedSession.status, 'failed')
    assert.match(failedSession.error ?? '', /JSON|解析|返回/)
  } finally {
    if (client !== null) await client.close().catch(() => undefined)
    if (handle !== null) await handle.close()
    erp.server.closeAllConnections()
    erp.server.close()
    await once(erp.server, 'close')
    aiServer.closeAllConnections()
    aiServer.close()
    await once(aiServer, 'close')
    rmSync(dataDir, { recursive: true, force: true })
  }
})
