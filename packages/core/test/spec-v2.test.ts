import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SpecValidationError,
  makeEncodedValue,
  parseToolSpec,
  type ToolSpec,
} from '../src/index.js'

function baseSpec(): ToolSpec {
  return {
    version: 2,
    environmentId: 'env_1',
    timeoutMs: 30_000,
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
          method: 'POST',
          url: {
            kind: 'structured',
            base: 'https://example.com/api/orders',
            query: [
              { name: 'page', value: 1, codecs: [] },
              {
                name: 'payload',
                value: { filter: { status: '{{ inputs.status }}' } },
                codecs: ['base64', 'json'],
              },
            ],
          },
          headers: [['Content-Type', 'application/json']],
          body: {
            kind: 'json',
            value: {
              filter: { status: '{{ inputs.status }}' },
              nested: makeEncodedValue(['base64', 'json'], { status: '{{ inputs.status }}' }),
            },
          },
        },
        extract: { result: { from: 'body', jsonPath: '$.result' } },
      },
    ],
    output: { kind: 'json', fromStep: 'step1', jsonPath: '$.result', maxBytes: 100_000 },
  }
}

function expectIssues(spec: unknown, fragment: string): void {
  assert.throws(
    () => parseToolSpec(spec),
    (error: unknown) =>
      error instanceof SpecValidationError &&
      error.issues.some((issue) => issue.includes(fragment)),
  )
}

test('v2 结构化 URL、编码 query 与编码 body 叶子通过校验', () => {
  const spec = parseToolSpec(baseSpec())
  assert.equal(spec.version, 2)
})

test('v1 不允许结构化 URL 和编码包装', () => {
  const structured = { ...baseSpec(), version: 1 }
  expectIssues(structured, '需要升级到 spec v2')

  const spec = baseSpec()
  const step = spec.steps[0]
  if (step?.kind !== 'http') return
  const withWrapper: ToolSpec = {
    ...spec,
    version: 1,
    steps: [
      {
        ...step,
        request: {
          ...step.request,
          url: 'https://example.com/api/orders',
          body: {
            kind: 'json',
            value: { payload: makeEncodedValue(['base64', 'json'], { a: 1 }) },
          },
        },
      },
    ],
  }
  expectIssues(withWrapper, '编码包装')
})

test('重复 query 参数名是合法的', () => {
  const spec = baseSpec()
  const step = spec.steps[0]
  if (step?.kind !== 'http') return
  const withDuplicates: ToolSpec = {
    ...spec,
    steps: [
      {
        ...step,
        request: {
          ...step.request,
          url: {
            kind: 'structured',
            base: 'https://example.com/api',
            query: [
              { name: 'ie', value: 'utf-8', codecs: [] },
              { name: 'ie', value: 'gbk', codecs: [] },
            ],
          },
        },
      },
    ],
  }
  const parsed = parseToolSpec(withDuplicates)
  assert.equal(parsed.steps.length, 1)
})

test('query 值不是字符串时必须给出编码配方', () => {
  const spec = baseSpec()
  const step = spec.steps[0]
  if (step?.kind !== 'http') return
  const bad: ToolSpec = {
    ...spec,
    steps: [
      {
        ...step,
        request: {
          ...step.request,
          url: {
            kind: 'structured',
            base: 'https://example.com/api',
            query: [{ name: 'q', value: { a: 1 }, codecs: [] }],
          },
        },
      },
    ],
  }
  expectIssues(bad, '编码配方')
})

test('非法编码配方会被拒绝', () => {
  const spec = baseSpec()
  const step = spec.steps[0]
  if (step?.kind !== 'http') return
  const bad = {
    ...spec,
    steps: [
      {
        ...step,
        request: {
          ...step.request,
          body: {
            kind: 'encoded',
            contentType: 'text/plain',
            codecs: ['base64'],
            payloadKind: 'json',
            value: { a: 1 },
          },
        },
      },
    ],
  }
  expectIssues(bad, '编码配方无法应用')
})

test('encoded body 的 text 声明必须匹配字符串值', () => {
  const spec = baseSpec()
  const step = spec.steps[0]
  if (step?.kind !== 'http') return
  const bad = {
    ...spec,
    steps: [
      {
        ...step,
        request: {
          ...step.request,
          body: {
            kind: 'encoded',
            contentType: 'text/plain',
            codecs: ['json'],
            payloadKind: 'text',
            value: { a: 1 },
          },
        },
      },
    ],
  }
  expectIssues(bad, '声明为 text')
})

test('form 字段可以带自己的编码配方', () => {
  const spec = baseSpec()
  const step = spec.steps[0]
  if (step?.kind !== 'http') return
  const withForm: ToolSpec = {
    ...spec,
    steps: [
      {
        ...step,
        request: {
          ...step.request,
          body: {
            kind: 'form',
            fields: [
              { name: 'plain', value: 'a', codecs: [] },
              { name: 'payload', value: { a: '{{ inputs.status }}' }, codecs: ['base64', 'json'] },
            ],
          },
        },
      },
    ],
  }
  const parsed = parseToolSpec(withForm)
  assert.equal(parsed.steps.length, 1)
})
