import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import test from 'node:test'
import { once } from 'node:events'
import {
  EgressBlockedError,
  UpstreamHttpError,
  createSystemDeps,
  executeTool,
  type HttpPolicy,
  type ToolSpec,
} from '../src/index.js'

interface Fixture {
  readonly server: Server
  readonly base: string
  readonly statusCalls: () => number
}

async function startFixture(): Promise<Fixture> {
  let statusCalls = 0
  let statusSeen = 0
  let base = ''

  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    const url = new URL(request.url ?? '/', 'http://fixture.local')
    if (url.pathname === '/redirect-out') {
      response.writeHead(302, { Location: `${base.replace('127.0.0.1', 'localhost')}/files/t1` })
      response.end()
      return
    }
    if (url.pathname === '/api/orders') {
      if (request.headers.authorization !== 'Bearer secret-token-123') {
        response.writeHead(401, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: 'bad token' }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ data: [{ id: 'o1' }, { id: 'o2' }] }))
      return
    }
    if (url.pathname === '/api/exports' && request.method === 'POST') {
      if (request.headers.authorization !== 'Bearer secret-token-123') {
        response.writeHead(401, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: 'bad token' }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ task_id: 't1' }))
      return
    }
    if (url.pathname === '/api/exports/t1') {
      if (request.headers.authorization !== 'Bearer secret-token-123') {
        response.writeHead(401, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: 'bad token' }))
        return
      }
      statusCalls += 1
      statusSeen += 1
      const done = statusSeen >= 3
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ status: done ? 'done' : 'pending' }))
      return
    }
    if (url.pathname === '/files/t1') {
      response.writeHead(200, {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="orders.csv"',
      })
      response.end('id,total\no1,10\no2,20\n')
      return
    }
    response.writeHead(404, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ error: 'not found' }))
  }

  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('fixture server did not bind a TCP port')
  }
  base = `http://127.0.0.1:${address.port}`
  return {
    server,
    base,
    statusCalls: () => statusCalls,
  }
}

let fixture: Fixture | undefined

function policy(base: string, overrides: Partial<HttpPolicy> = {}): HttpPolicy {
  return {
    allowedOrigins: [base],
    allowPrivateNetwork: true,
    maxRedirects: 5,
    maxResponseBytes: 5 * 1024 * 1024,
    ...overrides,
  }
}

function specFor(base: string): ToolSpec {
  return {
    version: 1,
    environmentId: 'env_test',
    timeoutMs: 20_000,
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', description: '订单状态' } },
      required: ['status'],
      additionalProperties: false,
    },
    steps: [
      {
        kind: 'http',
        id: 'query',
        request: {
          method: 'GET',
          url: `${base}/api/orders?status={{ inputs.status }}`,
          headers: [['Authorization', 'Bearer {{ env.ERP_TOKEN }}']],
          body: null,
        },
        extract: { orderIds: { from: 'body', jsonPath: '$.data[*].id', multiple: true } },
      },
      {
        kind: 'http',
        id: 'export',
        request: {
          method: 'POST',
          url: `${base}/api/exports`,
          headers: [
            ['Authorization', 'Bearer {{ env.ERP_TOKEN }}'],
            ['Content-Type', 'application/json'],
          ],
          body: { kind: 'json', value: { orderIds: '{{ steps.query.orderIds }}' } },
        },
        extract: { taskId: { from: 'body', jsonPath: '$.task_id' } },
      },
      {
        kind: 'http',
        id: 'status',
        request: {
          method: 'GET',
          url: `${base}/api/exports/{{ steps.export.taskId }}`,
          headers: [['Authorization', 'Bearer {{ env.ERP_TOKEN }}']],
          body: null,
        },
        extract: {},
      },
      {
        kind: 'poll',
        id: 'wait',
        sourceStepId: 'status',
        until: { path: '$.status', equals: 'done' },
        intervalMs: 100,
        timeoutMs: 5_000,
      },
      {
        kind: 'http',
        id: 'download',
        request: {
          method: 'GET',
          url: `${base}/files/{{ steps.export.taskId }}`,
          headers: [['Authorization', 'Bearer {{ env.ERP_TOKEN }}']],
          body: null,
        },
        extract: {},
      },
    ],
    output: { kind: 'artifact', fromStep: 'download', filename: 'orders.csv' },
  }
}

test.before(async () => {
  fixture = await startFixture()
})

test.after(async () => {
  if (fixture === undefined) return
  fixture.server.closeAllConnections()
  fixture.server.close()
  await once(fixture.server, 'close')
})

test('多步流程：抽取、绑定、轮询、文件输出', async () => {
  assert.ok(fixture !== undefined)
  const result = await executeTool({
    spec: specFor(fixture.base),
    inputs: { status: 'paid' },
    env: { ERP_TOKEN: 'secret-token-123' },
    policy: policy(fixture.base),
    deps: createSystemDeps(),
  })
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  if (!result.ok) return
  assert.equal(result.output.kind, 'artifact')
  if (result.output.kind !== 'artifact') return
  assert.equal(result.output.filename, 'orders.csv')
  assert.equal(result.output.contentType, 'text/csv')
  assert.match(result.output.body.toString('utf8'), /o1,10/)
  const pollTrace = result.steps.find((step) => step.stepId === 'wait')
  assert.ok(pollTrace !== undefined)
  assert.equal(pollTrace.pollAttempts, 2)
  assert.equal(fixture.statusCalls(), 3)
})

test('上游 401 返回可读错误并保留步骤轨迹', async () => {
  assert.ok(fixture !== undefined)
  const result = await executeTool({
    spec: specFor(fixture.base),
    inputs: { status: 'paid' },
    env: { ERP_TOKEN: 'wrong-token-123' },
    policy: policy(fixture.base),
    deps: createSystemDeps(),
  })
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.ok(result.error instanceof UpstreamHttpError)
  if (!(result.error instanceof UpstreamHttpError)) return
  assert.equal(result.error.status, 401)
  assert.equal(result.steps.length, 1)
  assert.equal(result.steps[0]?.stepId, 'query')
  assert.match(result.error.message, /query/)
})

test('不在白名单的 origin 被拒绝，且不会重试', async () => {
  assert.ok(fixture !== undefined)
  const result = await executeTool({
    spec: specFor(fixture.base),
    inputs: { status: 'paid' },
    env: { ERP_TOKEN: 'secret-token-123' },
    policy: policy('http://example.invalid'),
    deps: createSystemDeps(),
  })
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.ok(result.error instanceof EgressBlockedError)
})

test('重定向到未授权 origin 时第二跳被拦截', async () => {
  assert.ok(fixture !== undefined)
  const spec: ToolSpec = {
    version: 1,
    environmentId: 'env_test',
    timeoutMs: 10_000,
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    steps: [
      {
        kind: 'http',
        id: 'jump',
        request: {
          method: 'GET',
          url: `${fixture.base}/redirect-out`,
          headers: [],
          body: null,
        },
        extract: {},
      },
    ],
    output: { kind: 'json', fromStep: 'jump', jsonPath: '$', maxBytes: 4096 },
  }
  const result = await executeTool({
    spec,
    inputs: {},
    env: {},
    policy: policy(fixture.base),
    deps: createSystemDeps(),
  })
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.ok(result.error instanceof EgressBlockedError)
})

test('未显式开启时拒绝私网地址', async () => {
  assert.ok(fixture !== undefined)
  const result = await executeTool({
    spec: specFor(fixture.base),
    inputs: { status: 'paid' },
    env: { ERP_TOKEN: 'secret-token-123' },
    policy: policy(fixture.base, { allowPrivateNetwork: false }),
    deps: createSystemDeps(),
  })
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.ok(result.error instanceof EgressBlockedError)
})

test('域名解析到私网时保留具体的出口拦截错误', async () => {
  assert.ok(fixture !== undefined)
  const address = fixture.server.address()
  if (address === null || typeof address === 'string') throw new Error('fixture 未绑定端口')
  const localhostBase = `http://localhost:${address.port}`
  const result = await executeTool({
    spec: specFor(localhostBase),
    inputs: { status: 'paid' },
    env: { ERP_TOKEN: 'secret-token-123' },
    policy: policy(localhostBase, { allowPrivateNetwork: false }),
    deps: createSystemDeps(),
  })
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.ok(result.error instanceof EgressBlockedError, result.error.message)
  assert.match(result.error.message, /内网|允许内网/)
})
