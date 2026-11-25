import assert from 'node:assert/strict'
import test from 'node:test'
import {
  InputValidationError,
  SpecValidationError,
  parseToolSpec,
  toMcpInputSchema,
  validateInputs,
  type ToolSpec,
} from '../src/index.js'

function validSpec(): ToolSpec {
  return {
    version: 1,
    environmentId: 'env_1',
    timeoutMs: 120_000,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: '订单状态' },
      },
      required: ['status'],
      additionalProperties: false,
    },
    steps: [
      {
        kind: 'http',
        id: 'list',
        request: {
          method: 'GET',
          url: 'https://example.com/api/orders?status={{ inputs.status }}',
          headers: [['Authorization', 'Bearer {{ env.TOKEN }}']],
          body: null,
        },
        extract: { ids: { from: 'body', jsonPath: '$.data[*].id', multiple: true } },
      },
      {
        kind: 'http',
        id: 'status',
        request: {
          method: 'GET',
          url: 'https://example.com/api/tasks/{{ steps.list.status }}',
          headers: [],
          body: null,
        },
        extract: {},
      },
      {
        kind: 'poll',
        id: 'wait',
        sourceStepId: 'status',
        until: { path: '$.done', equals: true },
        intervalMs: 1000,
        timeoutMs: 60_000,
      },
    ],
    output: { kind: 'json', fromStep: 'status', jsonPath: '$.result', maxBytes: 100_000 },
  }
}

test('合法定义通过解析', () => {
  const spec = parseToolSpec(validSpec())
  assert.equal(spec.steps.length, 3)
})

test('引用未声明的参数会被拒绝', () => {
  const spec = validSpec()
  const bad = {
    ...spec,
    inputSchema: { ...spec.inputSchema, properties: {}, required: [] },
  }
  assert.throws(
    () => parseToolSpec(bad),
    (error: unknown) =>
      error instanceof SpecValidationError &&
      error.issues.some((issue) => issue.includes('inputs.status')),
  )
})

test('不能引用尚未执行的步骤', () => {
  const spec = validSpec()
  const steps = spec.steps.map((step) => {
    if (step.kind === 'http' && step.id === 'list') {
      return {
        ...step,
        request: { ...step.request, url: 'https://example.com/api/{{ steps.wait.output }}' },
      }
    }
    return step
  })
  assert.throws(
    () => parseToolSpec({ ...spec, steps }),
    (error: unknown) =>
      error instanceof SpecValidationError &&
      error.issues.some((issue) => issue.includes('尚未执行')),
  )
})

test('轮询不能指向 POST 步骤', () => {
  const spec = validSpec()
  const steps = spec.steps.map((step) =>
    step.kind === 'http' && step.id === 'status'
      ? { ...step, request: { ...step.request, method: 'POST' } }
      : step,
  )
  assert.throws(
    () => parseToolSpec({ ...spec, steps }),
    (error: unknown) =>
      error instanceof SpecValidationError &&
      error.issues.some((issue) => issue.includes('只能轮询 GET/HEAD')),
  )
})

test('参数校验覆盖必填、类型和多余字段', () => {
  const schema = validSpec().inputSchema
  assert.deepEqual(validateInputs(schema, { status: 'paid' }), { status: 'paid' })
  assert.throws(() => validateInputs(schema, {}), InputValidationError)
  assert.throws(() => validateInputs(schema, { status: 1 }), InputValidationError)
  assert.throws(
    () => validateInputs(schema, { status: 'paid', extra: true }),
    InputValidationError,
  )
})

test('转成 MCP inputSchema', () => {
  const schema = toMcpInputSchema(validSpec().inputSchema)
  assert.deepEqual(schema.required, ['status'])
  assert.equal(schema.additionalProperties, false)
  assert.equal(schema.properties.status?.type, 'string')
})
