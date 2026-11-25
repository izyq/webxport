import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import {
  createEmptyInputSchema,
  createSystemDeps,
  executeTool,
  parseToolSpec,
  ScriptError,
  SpecValidationError,
  UpstreamHttpError,
  type HttpStepSpec,
  type RunToolOptions,
  type ToolSpec,
} from '../src/index.js'

const requests: { url: URL; method: string | undefined; body: Buffer }[] = []
let base = ''
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', base)
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  const body = Buffer.concat(chunks)
  requests.push({ url, method: request.method, body })
  const seen = requests.filter((item) => item.url.pathname === url.pathname).length
  response.setHeader('Content-Type', 'application/json')
  if (url.pathname === '/redirect') {
    response.writeHead(302, { Location: base.replace('127.0.0.1', 'localhost') + '/never' })
    response.end()
  } else if (url.pathname === '/binary') {
    response.setHeader('Content-Type', 'application/octet-stream')
    response.end(Buffer.from([0, 255]))
  } else if (url.pathname === '/large') {
    response.end(JSON.stringify('x'.repeat(2000)))
  } else if (url.pathname === '/error') {
    response.statusCode = 409
    response.end(JSON.stringify({ reason: 'conflict' }))
  } else if (url.pathname === '/bad-json') {
    response.statusCode = 502
    response.end('unstructured error')
  } else if (url.pathname === '/poll' && seen < 4) {
    response.statusCode = seen === 2 ? 500 : 200
    response.end(JSON.stringify({ state: 'pending' }))
  } else if (url.pathname === '/poll' || url.pathname === '/already-done') {
    response.end(JSON.stringify({ state: 'done', finalValue: seen }))
  } else {
    response.end(JSON.stringify({
      method: request.method, url: url.pathname + url.search, authorization: request.headers.authorization,
      removed: request.headers['x-remove'] ?? null, body: body.toString('utf8'),
    }))
  }
})

test.before(async () => {
  const started = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await started
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

test.after(async () => {
  const closed = once(server, 'close')
  server.close()
  server.closeAllConnections()
  await closed
})

function step(id: string, pathname: string, scripts?: HttpStepSpec['scripts']): HttpStepSpec {
  return {
    id, kind: 'http', request: { url: base + pathname, method: 'GET', headers: [], body: null }, extract: {},
    ...(scripts === undefined ? {} : { scripts }),
  }
}

function spec(steps: ToolSpec['steps'], fromStep = 's1'): ToolSpec {
  return {
    version: 3, environmentId: 'env', timeoutMs: 5000, inputSchema: createEmptyInputSchema(),
    steps, output: { kind: 'json', fromStep, jsonPath: '$', maxBytes: 10_000 },
  }
}

function poll(): ToolSpec['steps'][number] {
  return {
    kind: 'poll', id: 'wait', sourceStepId: 's1', until: { path: '$.state', equals: 'done' },
    intervalMs: 100, timeoutMs: 2000,
  }
}

function run(definition: ToolSpec, overrides: Partial<RunToolOptions> = {}) {
  return executeTool({
    spec: definition, inputs: {}, env: {}, deps: createSystemDeps(),
    policy: { allowedOrigins: [base], allowPrivateNetwork: true, maxRedirects: 5, maxResponseBytes: 1000 },
    ...overrides,
  })
}

test('v3 允许 HTTP 脚本和动态输出引用，v1/v2 和 poll 拒绝 scripts', () => {
  const scripted = step('s1', '/', { post: { code: 'return { "任意键.来源": "值" }' } })
  const definition = spec([scripted, step('s2', '/{{ steps.s1.任意键.来源 }}')])
  assert.deepEqual(parseToolSpec(definition), definition)
  for (const version of [1, 2]) {
    assert.throws(() => parseToolSpec({ ...definition, version }), /scripts 需要 spec v3/)
    assert.equal(parseToolSpec({ ...spec([step('s1', '/')]), version }).version, version)
  }
  assert.throws(() => parseToolSpec(spec([scripted, { ...poll(), scripts: scripted.scripts }] as ToolSpec['steps'])), SpecValidationError)
  const oversized = step('s1', '/', { pre: { code: '// ' + '签'.repeat(22_000) } })
  assert.throws(() => parseToolSpec(spec([oversized])), /64 KB/)
})

test('pre 修改请求，post 读取响应并覆盖 extract，后续模板可读任意键', async () => {
  const first = {
    ...step('s1', '/unused', {
      pre: { code: `
        ctx.assert(ctx.response === null)
        ctx.request.method = 'post'
        ctx.request.url = ctx.request.url.replace('/unused', '/modified')
        ctx.setQueryParam('search', 'a b')
        ctx.setHeader('authorization', 'Bearer ' + ctx.env.API_TOKEN)
        ctx.assert(ctx.getHeader('Authorization').startsWith('Bearer'))
        ctx.deleteHeader('X-REMOVE')
        ctx.request.body = 'payload'
        return { pre: true, method: 'pre' }
      ` },
      post: { code: `
        ctx.assert(ctx.response.status === 200 && ctx.response.data.body === 'payload')
        ctx.assert(ctx.response.json().method === 'POST' && ctx.response.text() === ctx.response.body)
        ctx.assert(ctx.request.method === 'POST')
        return { method: 'post', '任意键.来源': 'dynamic' }
      ` },
    }),
    request: { ...step('s1', '/unused').request, headers: [['X-Remove', 'yes']] as const },
    extract: { method: { from: 'body', jsonPath: '$.missing' } as const },
  }
  const definition = parseToolSpec(spec([first, step('s2', '/use/{{ steps.s1.任意键.来源 }}')], 's2'))
  const result = await run(definition, { env: { API_TOKEN: 'token-test' } })
  assert.ok(result.ok, !result.ok && result.error.message)
  assert.deepEqual(result.steps[0]?.extracted, { pre: true, method: 'post', '任意键.来源': 'dynamic' })
  assert.equal(result.steps[0]?.url, base + '/modified?search=a+b')
  assert.equal(result.steps[0]?.method, 'POST')
  assert.equal(requests.find((item) => item.url.pathname === '/modified')?.body.toString(), 'payload')
  assert.equal(result.steps[1]?.url, base + '/use/dynamic')
})

test('post 可读取 4xx 和最终 5xx，抛错优先于状态判定', async () => {
  const first = step('s1', '/error', {
    post: { code: 'ctx.log(ctx.response.status, ctx.response.json().reason); throw new Error("后置断言");' },
  })
  const result = await run(spec([first]))
  assert.ok(!result.ok && result.error instanceof ScriptError)
  assert.equal(result.error.phase, 'post')
  assert.equal(result.steps[0]?.status, 409)
  assert.deepEqual(result.steps[0]?.scriptLogs, ['409 conflict'])
  assert.equal(requests.filter((item) => item.url.pathname === '/error').length, 1)

  const final = await run(spec([step('s1', '/bad-json', { post: { code: 'ctx.log(ctx.response.status, ctx.response.body);' } })]))
  assert.ok(!final.ok && final.error instanceof UpstreamHttpError)
  assert.deepEqual(final.steps[0]?.scriptLogs, ['502 unstructured error'])
  assert.equal(requests.filter((item) => item.url.pathname === '/bad-json').length, 3)
})

test('重试和轮询从原请求运行 pre，只在最终响应执行 post 和 extract', async () => {
  const first = {
    ...step('s1', '/poll?fixed=1', {
      pre: { code: `
        const attempt = Number(ctx.env.ATTEMPT ?? 0) + 1
        ctx.env.set('ATTEMPT', attempt)
        ctx.request.url += '&nonce=' + attempt
        console.log('pre', attempt)
        return { attempt }
      ` },
      post: { code: `
        ctx.assert(ctx.response.data.state === 'done')
        ctx.log('post', ctx.response.data.finalValue)
        return { success: true }
      ` },
    }),
    extract: { finalValue: { from: 'body', jsonPath: '$.finalValue' } as const },
  }
  const writes: string[] = []
  const result = await run(spec([first, poll()]), {
    onEnvWrites: (values) => { writes.push(...values.map(({ value }) => value)) },
  })
  assert.ok(result.ok && result.output.kind === 'json', !result.ok && result.error.message)
  assert.deepEqual(result.output.value, { state: 'done', finalValue: 4 })
  assert.deepEqual(result.steps[0]?.extracted, {})
  assert.deepEqual(result.steps[1]?.extracted, { finalValue: 4, attempt: 4, success: true })
  assert.deepEqual(result.steps[0]?.scriptLogs, ['pre 1'])
  assert.deepEqual(result.steps[1]?.scriptLogs, ['pre 2', 'pre 3', 'pre 4', 'post 4'])
  assert.deepEqual(writes, ['1', '2', '3', '4'])
  assert.deepEqual(
    requests.filter((item) => item.url.pathname === '/poll').map(({ url }) => url.search),
    ['?fixed=1&nonce=1', '?fixed=1&nonce=2', '?fixed=1&nonce=3', '?fixed=1&nonce=4'],
  )
  assert.equal(result.steps[1]?.url, base + '/poll?fixed=1&nonce=4')
})

test('轮询源首个响应已满足条件时直接执行一次 post', async () => {
  const result = await run(spec([step('s1', '/already-done', { post: { code: 'return { value: ctx.response.data.finalValue }' } }), poll()]))
  assert.ok(result.ok)
  assert.equal(result.steps[1]?.pollAttempts, 0)
  assert.deepEqual(result.steps[1]?.extracted, { value: 1 })
})

test('ctx.fetch 支持错误响应，并执行白名单、重定向、响应大小和私网规则', async () => {
  const first = step('s1', '/fetch-result', { pre: { code: `
    const origin = ${JSON.stringify(base)}
    const rejected = async (url, pattern) => {
      try { await ctx.fetch(url) } catch (error) { return pattern.test(error.message) }
      return false
    }
    const result = await ctx.fetch(origin + '/bad-json')
    ctx.assert(result.status === 502 && !result.ok && result.text() === 'unstructured error')
    ctx.assert(await rejected(origin.replace('127.0.0.1', 'localhost'), /白名单/))
    ctx.assert(await rejected(origin + '/redirect', /白名单/))
    ctx.assert(await rejected(origin + '/large', /超过限制/))
    const binary = await ctx.fetch(origin + '/binary')
    ctx.assert(binary.body === null && binary.json() === null)
  ` } })
  const result = await run(spec([first]))
  assert.ok(result.ok, !result.ok && result.error.message)
  const denied = await run(spec([step('s1', '/private', { pre: { code: 'await ctx.fetch(ctx.request.url)' } })]), {
    policy: { allowedOrigins: [base], allowPrivateNetwork: false, maxRedirects: 5, maxResponseBytes: 1000 },
  })
  assert.ok(!denied.ok && denied.error instanceof ScriptError)
  assert.match(denied.error.message, /内网地址/)
  assert.ok(requests.every(({ url }) => url.pathname !== '/never' && url.pathname !== '/private'))
})

test('二进制请求和响应在脚本里显示为 null，原二进制请求照常发送', async () => {
  const first: HttpStepSpec = {
    ...step('s1', '/binary', {
      pre: { code: 'ctx.assert(ctx.request.body === null)' },
      post: { code: 'ctx.assert(ctx.response.body === null && ctx.response.data === null && ctx.response.json() === null)' },
    }),
    request: {
      method: 'POST', url: base + '/binary', headers: [],
      body: { kind: 'raw', contentType: 'application/octet-stream', base64: 'AP8=' },
    },
  }
  const result = await run({ ...spec([first]), output: { kind: 'artifact', fromStep: 's1' } })
  assert.ok(result.ok && result.output.kind === 'artifact', !result.ok && result.error.message)
  assert.deepEqual(requests.filter(({ method }) => method === 'POST').find(({ url }) => url.pathname === '/binary')?.body, Buffer.from([0, 255]))
  assert.deepEqual(result.output.body, Buffer.from([0, 255]))
})

test('脚本使用注入时钟、crypto、只读输入与响应，宿主 Node API 不可用', async () => {
  const first = step('s1', '/sandbox', { post: { code: `
    ctx.assert(typeof process === 'undefined' && typeof require === 'undefined' && typeof fetch === 'undefined')
    ctx.assert(ctx.now() === 123456789)
    ctx.assert(ctx.crypto.md5('abc') === '900150983cd24fb0d6963f7d28e17f72')
    ctx.assert(ctx.crypto.sha1('abc') === 'a9993e364706816aba3e25717850c26c9cd0d89d')
    ctx.assert(ctx.crypto.sha256('abc').length === 64 && ctx.crypto.hmacSha256('key', 'data', 'base64').length === 44)
    ctx.assert(ctx.crypto.base64Decode(ctx.crypto.base64Encode('值')) === '值')
    ctx.assert(ctx.crypto.urlDecode(ctx.crypto.urlEncode('a b')) === 'a b')
    ctx.assert(/^[0-9a-f]{16}$/.test(ctx.crypto.randomHex(8)))
    ctx.assert(Object.isFrozen(ctx.inputs) && Object.isFrozen(ctx.steps) && Object.isFrozen(ctx.response.data))
    let denied = false
    try { await import('node:fs') } catch (error) { denied = error instanceof Error && /不允许/.test(error.message) }
    ctx.assert(denied)
  ` } })
  const result = await run(spec([first]), { deps: { ...createSystemDeps(), now: () => 123456789 } })
  assert.ok(result.ok, !result.ok && result.error.message)
})

test('语法错误、抛错、请求校验失败和脚本限额均不重试', async () => {
  let sleepCalls = 0
  let writes = 0
  const cases = [
    ['const =', /语法错误/],
    ['ctx.env.set("TEMP", "temporary-secret"); ctx.log(ctx.env.TEMP); throw Error("bad")', /bad/],
    ['ctx.request.method = "TRACE"', /method/],
    ['ctx.request.url = "ftp://localhost/file"', /http\(s\)/],
    [`ctx.request.url += '\\n'`, /换行/],
    [`ctx.request.headers.push(['X-Bad', 'a\\nb'])`, /header/],
    ['ctx.env.set("bad-name", 1)', /环境变量名/],
    ['return { large: "a".repeat(1024 * 1024) }', /输出超过 1 MB/],
    ['for (let i = 0; i < 201; i++) ctx.log(i)', /日志超过 200 行/],
  ] as const
  for (const [code, message] of cases) {
    const result = await run(spec([step('s1', '/must-not-send', { pre: { code } })]), {
      deps: { ...createSystemDeps(), sleep: async () => { sleepCalls += 1 } },
      onEnvWrites: () => { writes += 1 },
    })
    assert.ok(!result.ok && result.error instanceof ScriptError)
    assert.equal(result.error.stepId, 's1')
    assert.equal(result.error.phase, 'pre')
    assert.match(result.error.message, message)
    if (message.source === 'bad') assert.deepEqual(result.steps[0]?.scriptLogs, ['***'])
  }
  assert.equal(requests.filter(({ url }) => url.pathname === '/must-not-send').length, 0)
  assert.equal(sleepCalls, 0)
  assert.equal(writes, 0)
})

test('工具 deadline 终止 await 后的 CPU 死循环并保留脚本日志', { timeout: 5000 }, async () => {
  const first = step('s1', '/timeout', { pre: { code: 'ctx.log("开始"); await Promise.resolve(); while (true) {}' } })
  const result = await run({ ...spec([first]), timeoutMs: 1000 })
  assert.ok(!result.ok && result.error instanceof ScriptError)
  assert.match(result.error.message, /脚本超时/)
  assert.deepEqual(result.steps[0]?.scriptLogs, ['开始'])
  assert.ok(requests.every(({ url }) => url.pathname !== '/timeout'))
})
