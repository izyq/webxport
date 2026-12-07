import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { ToolSpec } from '@webxport/core'
import { buildApp, type AppHandle } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'

process.env.WEBXPORT_LOG_LEVEL = 'silent'

const AUTH = 'Bearer secret-token-123'

interface Fixture {
  readonly server: ReturnType<typeof createServer>
  readonly base: string
  readonly statusCalls: () => number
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
  let statusCalls = 0
  let statusSeen = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://fixture.local')
    if (url.pathname === '/api/orders') {
      if (request.headers.authorization !== AUTH) {
        response.writeHead(401, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: 'bad token' }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ data: [{ id: 'o1' }, { id: 'o2' }] }))
      return
    }
    if (url.pathname === '/api/exports' && request.method === 'POST') {
      if (request.headers.authorization !== AUTH) {
        response.writeHead(401, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: 'bad token' }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ task_id: 't1' }))
      return
    }
    if (url.pathname === '/api/exports/t1') {
      if (request.headers.authorization !== AUTH) {
        response.writeHead(401, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: 'bad token' }))
        return
      }
      statusCalls += 1
      statusSeen += 1
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ status: statusSeen >= 3 ? 'done' : 'pending' }))
      return
    }
    if (url.pathname === '/files/t1') {
      if (request.headers.authorization !== AUTH) {
        response.writeHead(401, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: 'bad token' }))
        return
      }
      response.writeHead(200, {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="orders.csv"',
      })
      response.end('id,total\no1,10\no2,20\n')
      return
    }
    response.writeHead(404, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ error: 'not found' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fixture 未绑定端口')
  return {
    server,
    base: `http://127.0.0.1:${address.port}`,
    statusCalls: () => statusCalls,
  }
}

interface ApiResponse {
  readonly status: number
  readonly body: unknown
}

function firstText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const first = content[0]
  if (first === null || typeof first !== 'object') return ''
  const text = (first as { text?: unknown }).text
  return typeof text === 'string' ? text : ''
}

async function jsonCall(
  base: string,
  cookie: string,
  pathname: string,
  method: string,
  body: unknown,
): Promise<{ response: ApiResponse; cookie: string }> {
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
    response: { status: response.status, body: text === '' ? null : JSON.parse(text) },
    cookie: setCookie === null ? cookie : (setCookie.split(';')[0] ?? cookie),
  }
}

function exchangePayload(  seq: number,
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
    durationMs: 12,
    requestBodyTruncated: false,
    responseBodyTruncated: false,
  }
}

test('录制 → 生成工具 → 发布 → MCP 调用 → 文件下载', { timeout: 60_000 }, async () => {
  const fixture = await startFixture()
  const port = await getFreePort()
  const dataDir = mkdtempSync(path.join(tmpdir(), 'webxport-smoke-'))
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
    assert.notEqual(cookie, '')

    const envResponse = await jsonCall(base, cookie, '/api/environments', 'POST', {
      name: '测试 ERP',
      startUrl: fixture.base,
    })
    assert.equal(envResponse.response.status, 200)
    const environmentId = (envResponse.response.body as { environment: { id: string } })
      .environment.id
    const environmentSegment = (
      envResponse.response.body as { environment: { apiSegment: string } }
    ).environment.apiSegment
    const varsPath = `/api/environments/${environmentId}/vars`

    const createTool = async (slug?: string): Promise<string> => {
      const { response } = await jsonCall(base, cookie, '/api/tools', 'POST', {
        environmentId,
        name: '测试工具标识',
        slug,
      })
      assert.equal(response.status, 200, JSON.stringify(response.body))
      return (response.body as { tool: { tool: { slug: string } } }).tool.tool.slug
    }
    assert.match(await createTool(), /^tool_[a-f0-9]{8}$/)
    assert.equal(await createTool('A'), 'A')
    assert.equal(await createTool('a'), 'a')
    const maxLengthSlug = 'x'.repeat(128)
    assert.equal(await createTool(maxLengthSlug), maxLengthSlug)
    assert.equal(await createTool(maxLengthSlug), `${'x'.repeat(126)}_2`)
    assert.equal(await createTool(maxLengthSlug), `${'x'.repeat(126)}_3`)

    const varsResponse = await jsonCall(
      base,
      cookie,
      varsPath,
      'PUT',
      { vars: [{ name: 'ERP_TOKEN', value: 'secret-token-123' }] },
    )
    assert.equal(varsResponse.response.status, 200)
    const { vars: [savedVar] } = varsResponse.response.body as { vars: { value: string }[] }
    assert.equal(savedVar?.value, 'secret-token-123')
    const varsList = await fetch(`${base}${varsPath}`, { headers: { Cookie: cookie } })
    assert.equal(varsList.status, 200)
    assert.equal(varsList.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await varsList.json(), varsResponse.response.body)

    const pairing = await jsonCall(base, cookie, '/api/desktop/pairing-tokens', 'POST', {})
    assert.equal(pairing.response.status, 200)
    const pairingToken = (pairing.response.body as { token: string }).token
    const paired = await jsonCall(base, '', '/api/desktop/pair', 'POST', {
      token: pairingToken,
      deviceName: 'smoke-test',
    })
    assert.equal(paired.response.status, 200)
    const deviceToken = (paired.response.body as { deviceToken: string }).deviceToken

    const deviceEnvResponse = await fetch(`${base}/api/desktop/environments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: '桌面端环境',
        startUrl: fixture.base,
      }),
    })
    assert.equal(deviceEnvResponse.status, 200)
    const deviceEnv = (await deviceEnvResponse.json()) as {
      environment: { id: string; name: string; startUrl: string }
    }
    assert.equal(deviceEnv.environment.startUrl, fixture.base)
    assert.equal(deviceEnv.environment.name, '桌面端环境')
    const desktopEnvList = await fetch(`${base}/api/desktop/environments`, {
      headers: { Authorization: `Bearer ${deviceToken}` },
    })
    assert.equal(desktopEnvList.status, 200)
    const desktopEnvs = (await desktopEnvList.json()) as {
      environments: { id: string; name: string }[]
    }
    assert.ok(desktopEnvs.environments.some((item) => item.id === deviceEnv.environment.id))

    const recordingResponse = await jsonCall(base, cookie, '/api/recordings', 'POST', {
      environmentId,
      name: '订单导出流程',
    })
    assert.equal(recordingResponse.response.status, 200)
    const recordingId = (recordingResponse.response.body as { recording: { id: string } })
      .recording.id

    const exchanges = [
      exchangePayload(
        1,
        'GET',
        `${fixture.base}/api/orders?status=paid`,
        [
          ['Authorization', AUTH],
          ['Accept', 'application/json'],
        ],
        null,
        200,
        [['Content-Type', 'application/json']],
        JSON.stringify({ data: [{ id: 'o1' }, { id: 'o2' }] }),
      ),
      exchangePayload(
        2,
        'POST',
        `${fixture.base}/api/exports`,
        [
          ['Authorization', AUTH],
          ['Content-Type', 'application/json'],
        ],
        JSON.stringify({ orderIds: ['o1', 'o2'] }),
        200,
        [['Content-Type', 'application/json']],
        JSON.stringify({ task_id: 't1' }),
      ),
      exchangePayload(
        3,
        'GET',
        `${fixture.base}/api/exports/t1`,
        [['Authorization', AUTH]],
        null,
        200,
        [['Content-Type', 'application/json']],
        JSON.stringify({ status: 'pending' }),
      ),
      exchangePayload(
        4,
        'GET',
        `${fixture.base}/files/t1`,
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
    const listed = (exchangeList.response.body as { exchanges: { id: string }[] }).exchanges
    assert.equal(listed.length, 4)

    const created = await jsonCall(base, cookie, '/api/tools/from-recording', 'POST', {
      environmentId,
      name: '订单导出',
      slug: 'Orders-export.draft',
      exchangeIds: listed.map((item) => item.id),
    })
    assert.equal(created.response.status, 200)
    const createdBody = created.response.body as {
      tool: { tool: { id: string; slug: string; apiSegment: string }; draftSpec: ToolSpec }
      warnings: string[]
      envVars: string[]
      suggestions: {
        stepId: string
        target: string
        value: string
        sourceStepId: string
        sourceJsonPath: string
        extractName: string
      }[]
    }
    const toolId = createdBody.tool.tool.id
    assert.equal(createdBody.tool.tool.slug, 'Orders-export.draft')
    assert.ok(createdBody.envVars.includes('AUTHORIZATION'))
    assert.ok(createdBody.warnings.some((warning) => warning.includes('AUTHORIZATION')))
    assert.ok(
      createdBody.suggestions.some(
        (suggestion) =>
          suggestion.target === 'url' &&
          suggestion.value === 't1' &&
          suggestion.sourceJsonPath === '$.task_id',
      ),
      '应当识别出 task_id 被后续请求引用',
    )
    const preserved = await jsonCall(base, cookie, varsPath, 'PUT', {
      vars: [{ name: 'AUTHORIZATION', value: 'preserved-token' }],
    })
    assert.equal(preserved.response.status, 200)
    const toolsBeforeConflict = await jsonCall(base, cookie, '/api/tools', 'GET', undefined)
    const toolIdsBeforeConflict = (
      toolsBeforeConflict.response.body as { tools: { id: string }[] }
    ).tools.map((item) => item.id)
    const conflict = await jsonCall(base, cookie, '/api/tools/from-recording', 'POST', {
      environmentId,
      name: '订单导出重复',
      slug: 'Orders-export-conflict',
      apiSegment: createdBody.tool.tool.apiSegment,
      exchangeIds: listed.map((item) => item.id),
    })
    assert.equal(conflict.response.status, 409)
    assert.match(
      JSON.stringify(conflict.response.body),
      new RegExp(`/api/${environmentSegment}/${createdBody.tool.tool.apiSegment}`),
    )
    const varsAfterConflict = await jsonCall(base, cookie, varsPath, 'GET', undefined)
    assert.equal(
      (
        varsAfterConflict.response.body as { vars: { name: string; value: string }[] }
      ).vars.find((item) => item.name === 'AUTHORIZATION')?.value,
      'preserved-token',
    )
    const toolsAfterConflict = await jsonCall(base, cookie, '/api/tools', 'GET', undefined)
    assert.deepEqual(
      (toolsAfterConflict.response.body as { tools: { id: string }[] }).tools.map(
        (item) => item.id,
      ),
      toolIdsBeforeConflict,
    )

    const draft = createdBody.tool.draftSpec
    assert.equal(draft.steps.length, 4)
    const authHeader: [string, string] = ['Authorization', 'Bearer {{ env.ERP_TOKEN }}']
    const spec: ToolSpec = {
      version: 1,
      environmentId,
      timeoutMs: 120_000,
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
            url: `${fixture.base}/api/orders?status={{ inputs.status }}`,
            headers: [authHeader, ['Accept', 'application/json']],
            body: null,
          },
          extract: { orderIds: { from: 'body', jsonPath: '$.data[*].id', multiple: true } },
        },
        {
          kind: 'http',
          id: 'step2',
          request: {
            method: 'POST',
            url: `${fixture.base}/api/exports`,
            headers: [authHeader, ['Content-Type', 'application/json']],
            body: {
              kind: 'json',
              value: { orderIds: '{{ steps.step1.orderIds }}' },
            },
          },
          extract: { taskId: { from: 'body', jsonPath: '$.task_id' } },
        },
        {
          kind: 'http',
          id: 'step3',
          request: {
            method: 'GET',
            url: `${fixture.base}/api/exports/{{ steps.step2.taskId }}`,
            headers: [authHeader],
            body: null,
          },
          extract: {},
        },
        {
          kind: 'poll',
          id: 'wait',
          sourceStepId: 'step3',
          until: { path: '$.status', equals: 'done' },
          intervalMs: 100,
          timeoutMs: 10_000,
        },
        {
          kind: 'http',
          id: 'step4',
          request: {
            method: 'GET',
            url: `${fixture.base}/files/{{ steps.step2.taskId }}`,
            headers: [authHeader],
            body: null,
          },
          extract: {},
        },
      ],
      output: { kind: 'artifact', fromStep: 'step4', filename: 'orders.csv' },
    }

    for (const [invalidSlug, message] of [
      ['', /不能为空/],
      [`${maxLengthSlug}x`, /128/],
      ['中文', /只能包含/],
      ['with space', /只能包含/],
      ['line\n', /只能包含/],
    ] as const) {
      const invalid = await jsonCall(base, cookie, `/api/tools/${toolId}`, 'PUT', {
        slug: invalidSlug,
      })
      assert.equal(invalid.response.status, 400)
      assert.match(JSON.stringify(invalid.response.body), message)
    }

    const slug = '1.Orders-export_v2'
    const saved = await jsonCall(base, cookie, `/api/tools/${toolId}`, 'PUT', {
      name: '订单导出',
      slug,
      description: '按状态查询订单并导出 CSV',
      draftSpec: spec,
    })
    assert.equal(saved.response.status, 200)

    const published = await jsonCall(base, cookie, `/api/tools/${toolId}/publish`, 'POST', {})
    assert.equal(published.response.status, 200)
    assert.equal((published.response.body as { version: number }).version, 1)

    const keyResponse = await jsonCall(base, cookie, '/api/keys', 'POST', {
      name: 'smoke-mcp',
      scopes: ['mcp', 'env:write'],
    })
    assert.equal(keyResponse.response.status, 200)
    const apiKey = (keyResponse.response.body as { key: { token: string } }).key.token

    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
    })
    client = new Client({ name: 'smoke-client', version: '1.0.0' }, { capabilities: {} })
    await client.connect(transport)

    const toolList = await client.listTools()
    const listedTool = toolList.tools.find((tool) => tool.name === slug)
    assert.ok(listedTool !== undefined, 'MCP 工具列表中应包含刚发布的工具')
    assert.equal(listedTool.inputSchema.required?.[0], 'status')

    const wrongCase = await client.callTool({
      name: slug.toLowerCase(),
      arguments: { status: 'paid' },
    })
    assert.equal(wrongCase.isError, true)
    assert.match(JSON.stringify(wrongCase.structuredContent), /TOOL_NOT_FOUND/)

    const callResult = await client.callTool({ name: slug, arguments: { status: 'paid' } })
    assert.notEqual(callResult.isError, true, JSON.stringify(callResult.content))
    const structured = callResult.structuredContent as
      | { artifact?: { url: string; filename: string; size: number } }
      | undefined
    assert.ok(structured?.artifact !== undefined)
    assert.equal(structured.artifact.filename, 'orders.csv')
    assert.ok(structured.artifact.size > 0)
    assert.equal(fixture.statusCalls(), 3)

    const download = await fetch(structured.artifact.url)
    assert.equal(download.status, 200)
    assert.match(await download.text(), /o1,10/)

    const missingInput = await client.callTool({ name: slug, arguments: {} })
    assert.equal(missingInput.isError, true)
    assert.match(firstText(missingInput.content), /缺少必填参数 status/)

    const keyHeaders = { Authorization: `Bearer ${apiKey}` }
    const badVar = await fetch(`${base}${varsPath}`, {
      method: 'PUT',
      headers: { ...keyHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ vars: [{ name: 'ERP_TOKEN', value: 'wrong-token-123' }] }),
    })
    assert.equal(badVar.status, 200)
    const maskedVars = (await badVar.json()) as { vars: { masked: string; value?: string }[] }
    const maskedToken = maskedVars.vars.find((variable) => variable.masked === '••••••••-123')
    assert.ok(maskedToken)
    assert.ok(maskedVars.vars.every((variable) => !Object.hasOwn(variable, 'value')))
    const keyVarsList = await fetch(`${base}${varsPath}`, { headers: keyHeaders })
    assert.equal(keyVarsList.status, 200)
    assert.deepEqual(await keyVarsList.json(), maskedVars)
    const authFailure = await client.callTool({ name: slug, arguments: { status: 'paid' } })
    assert.equal(authFailure.isError, true)
    assert.match(firstText(authFailure.content), /401/)

    const restore = await jsonCall(
      base,
      cookie,
      varsPath,
      'PUT',
      { vars: [{ name: 'ERP_TOKEN', value: 'secret-token-123' }] },
    )
    assert.equal(restore.response.status, 200)

    const brokenSpec: ToolSpec = {
      ...spec,
      steps: spec.steps.map((step) =>
        step.kind === 'http' && step.id === 'step1'
          ? {
              ...step,
              request: {
                ...step.request,
                headers: [...step.request.headers, ['X-Extra', '{{ env.NOT_DEFINED }}']],
              },
            }
          : step,
      ),
    }
    const saveBroken = await jsonCall(base, cookie, `/api/tools/${toolId}`, 'PUT', {
      draftSpec: brokenSpec,
    })
    assert.equal(saveBroken.response.status, 200)
    const publishBroken = await jsonCall(base, cookie, `/api/tools/${toolId}/publish`, 'POST', {})
    assert.equal(publishBroken.response.status, 400)
    assert.match(
      JSON.stringify(publishBroken.response.body),
      /NOT_DEFINED/,
    )
    const versionsAfterBroken = await jsonCall(
      base,
      cookie,
      `/api/tools/${toolId}/versions`,
      'GET',
      undefined,
    )
    assert.deepEqual(
      (versionsAfterBroken.response.body as { versions: { version: number }[] }).versions.map(
        (item) => item.version,
      ),
      [1],
    )
    const toolAfterBroken = await jsonCall(base, cookie, `/api/tools/${toolId}`, 'GET', undefined)
    assert.equal(
      (toolAfterBroken.response.body as { currentVersion: { version: number } | null })
        .currentVersion?.version,
      1,
    )

    const invalidSpec: ToolSpec = {
      ...spec,
      steps: spec.steps.map((step) =>
        step.kind === 'http' && step.id === 'step1'
          ? {
              ...step,
              request: {
                ...step.request,
                url: `${fixture.base}/api/orders?status={{ inputs.not_declared }}`,
              },
            }
          : step,
      ),
    }
    const saveInvalid = await jsonCall(base, cookie, `/api/tools/${toolId}`, 'PUT', {
      draftSpec: invalidSpec,
    })
    assert.equal(saveInvalid.response.status, 400)
    const invalidBody = saveInvalid.response.body as {
      error: { code: string; issues?: string[] }
    }
    assert.equal(invalidBody.error.code, 'SPEC_INVALID')
    assert.ok(
      invalidBody.error.issues?.some((issue) => issue.includes('not_declared')),
      JSON.stringify(invalidBody),
    )

    const restoreSpec = await jsonCall(base, cookie, `/api/tools/${toolId}`, 'PUT', {
      draftSpec: spec,
    })
    assert.equal(restoreSpec.response.status, 200)
    const publishAgain = await jsonCall(base, cookie, `/api/tools/${toolId}/publish`, 'POST', {})
    assert.equal(publishAgain.response.status, 200)
    assert.equal((publishAgain.response.body as { version: number }).version, 2)
    assert.equal(fixture.statusCalls(), 3)

    const deleteTool = await jsonCall(base, cookie, `/api/tools/${toolId}`, 'DELETE', undefined)
    assert.equal(deleteTool.response.status, 200)
    const toolsAfterDelete = await jsonCall(base, cookie, '/api/tools', 'GET', undefined)
    assert.ok(
      !(toolsAfterDelete.response.body as { tools: { id: string }[] }).tools.some(
        (item) => item.id === toolId,
      ),
    )

    const deleteRecording = await jsonCall(
      base,
      cookie,
      `/api/recordings/${recordingId}`,
      'DELETE',
      undefined,
    )
    assert.equal(deleteRecording.response.status, 200)
  } finally {
    if (client !== null) {
      await client.close().catch(() => undefined)
    }
    if (handle !== null) {
      await handle.close()
    }
    fixture.server.closeAllConnections()
    fixture.server.close()
    await once(fixture.server, 'close')
    rmSync(dataDir, { recursive: true, force: true })
  }
})
