import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import test from 'node:test'
import {
  createSystemDeps,
  executeTool,
  makeEncodedValue,
  type HttpPolicy,
  type ToolSpec,
} from '../src/index.js'

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://fixture.local')
  const chunks: Buffer[] = []
  request.on('data', (chunk: Buffer) => chunks.push(chunk))
  request.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8')
    response.setHeader('Content-Type', 'application/json')
    if (url.pathname === '/echo') {
      const payload = JSON.parse(
        Buffer.from(url.searchParams.get('payload') ?? '', 'base64').toString('utf8'),
      ) as unknown
      const body =
        text === '' ? ({} as { plain?: unknown; nested?: string }) : (JSON.parse(text) as { plain?: unknown; nested?: string })
      const nested =
        body.nested === undefined
          ? null
          : (JSON.parse(Buffer.from(body.nested, 'base64').toString('utf8')) as unknown)
      response.end(
        JSON.stringify({
          query: payload,
          page: url.searchParams.get('page'),
          nested,
          plain: body.plain,
        }),
      )
      return
    }
    if (url.pathname === '/encoded-body') {
      const decoded = JSON.parse(Buffer.from(text, 'base64').toString('utf8')) as unknown
      response.end(JSON.stringify({ decoded }))
      return
    }
    if (url.pathname === '/form') {
      const params = new URLSearchParams(text)
      const payload = JSON.parse(
        Buffer.from(params.get('payload') ?? '', 'base64').toString('utf8'),
      ) as unknown
      response.end(JSON.stringify({ note: params.get('note'), payload }))
      return
    }
    response.statusCode = 404
    response.end('{}')
  })
})

let base = ''

test.before(async () => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as AddressInfo
  base = `http://127.0.0.1:${address.port}`
})

test.after(async () => {
  server.closeAllConnections()
  server.close()
  await once(server, 'close')
})

function policy(): HttpPolicy {
  return {
    allowedOrigins: [base],
    allowPrivateNetwork: true,
    maxRedirects: 5,
    maxResponseBytes: 1024 * 1024,
  }
}

function specWith(steps: ToolSpec['steps'], outputPath: string): ToolSpec {
  return {
    version: 2,
    environmentId: 'env_v2',
    timeoutMs: 10_000,
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', description: '订单状态' } },
      required: ['status'],
      additionalProperties: false,
    },
    steps,
    output: { kind: 'json', fromStep: 's1', jsonPath: outputPath, maxBytes: 100_000 },
  }
}

async function run(spec: ToolSpec): Promise<unknown> {
  const result = await executeTool({
    spec,
    inputs: { status: 'paid' },
    env: {},
    policy: policy(),
    deps: createSystemDeps(),
  })
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  if (!result.ok) return null
  return result.output.kind === 'json' ? result.output.value : null
}

test('结构化 URL 编码 query + JSON body 编码叶子', async () => {
  const spec = specWith(
    [
      {
        kind: 'http',
        id: 's1',
        request: {
          method: 'POST',
          url: {
            kind: 'structured',
            base: `${base}/echo`,
            query: [
              { name: 'page', value: 2, codecs: [] },
              {
                name: 'payload',
                value: { filter: { status: '{{ inputs.status }}' } },
                codecs: ['base64', 'json'],
              },
            ],
          },
          headers: [],
          body: {
            kind: 'json',
            value: {
              plain: 'x',
              nested: makeEncodedValue(['base64', 'json'], {
                status: '{{ inputs.status }}',
              }),
            },
          },
        },
        extract: {},
      },
    ],
    '$.query.filter.status',
  )
  const output = await run(spec)
  assert.equal(output, 'paid')
})

test('整段 encoded body', async () => {
  const spec = specWith(
    [
      {
        kind: 'http',
        id: 's1',
        request: {
          method: 'POST',
          url: `${base}/encoded-body`,
          headers: [['Content-Type', 'text/plain']],
          body: {
            kind: 'encoded',
            contentType: 'text/plain',
            codecs: ['base64', 'json'],
            payloadKind: 'json',
            value: { status: '{{ inputs.status }}' },
          },
        },
        extract: {},
      },
    ],
    '$.decoded.status',
  )
  const output = await run(spec)
  assert.equal(output, 'paid')
})

test('form 字段级编码', async () => {
  const spec = specWith(
    [
      {
        kind: 'http',
        id: 's1',
        request: {
          method: 'POST',
          url: `${base}/form`,
          headers: [],
          body: {
            kind: 'form',
            fields: [
              { name: 'note', value: 'hello', codecs: [] },
              {
                name: 'payload',
                value: { status: '{{ inputs.status }}' },
                codecs: ['base64', 'json'],
              },
            ],
          },
        },
        extract: {},
      },
    ],
    '$.payload.status',
  )
  const output = await run(spec)
  assert.equal(output, 'paid')
})

test('v1 字符串 URL 仍然可以执行', async () => {
  const spec: ToolSpec = {
    ...specWith(
      [
        {
          kind: 'http',
          id: 's1',
          request: {
            method: 'GET',
            url: `${base}/echo?page=1&payload=eyJmaWx0ZXIiOnsic3RhdHVzIjoicGFpZCJ9fQ==`,
            headers: [],
            body: null,
          },
          extract: {},
        },
      ],
      '$.query.filter.status',
    ),
    version: 1,
  }
  const output = await run(spec)
  assert.equal(output, 'paid')
})
