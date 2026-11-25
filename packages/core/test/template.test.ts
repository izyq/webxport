import assert from 'node:assert/strict'
import test from 'node:test'
import {
  TemplateError,
  collectTemplateRefs,
  resolveTemplateString,
  resolveTemplateValue,
  type TemplateContext,
} from '../src/index.js'

function context(): TemplateContext {
  return {
    inputs: { status: 'paid', page: 2, ids: ['a', 'b'] },
    env: { ERP_TOKEN: 'secret-token-value' },
    steps: {
      query: { status: 200, orderIds: ['o1', 'o2'], total: 2 },
    },
  }
}

test('整个字符串是一个引用时保留原类型', () => {
  const resolved = resolveTemplateValue('{{ steps.query.orderIds }}', context())
  assert.deepEqual(resolved, ['o1', 'o2'])
  assert.equal(resolveTemplateValue('{{ inputs.page }}', context()), 2)
})

test('嵌入字符串时按字符串拼接', () => {
  assert.equal(
    resolveTemplateString('status={{ inputs.status }}&page={{ inputs.page }}', context()),
    'status=paid&page=2',
  )
})

test('对象和数组可以被递归解析', () => {
  const resolved = resolveTemplateValue(
    { ids: '{{ steps.query.orderIds }}', label: 'x-{{ inputs.status }}', page: '{{ inputs.page }}' },
    context(),
  )
  assert.deepEqual(resolved, { ids: ['o1', 'o2'], label: 'x-paid', page: 2 })
})

test('未定义引用报错并提示可用值', () => {
  assert.throws(
    () => resolveTemplateString('{{ inputs.missing }}', context()),
    (error: unknown) =>
      error instanceof TemplateError && error.message.includes('missing') && error.message.includes('status'),
  )
})

test('不允许把数组插入字符串', () => {
  assert.throws(
    () => resolveTemplateString('ids={{ steps.query.orderIds }}', context()),
    TemplateError,
  )
})

test('不完整的模板直接报错', () => {
  assert.throws(() => resolveTemplateString('{{ inputs.status', context()), TemplateError)
})

test('收集引用', () => {
  const refs = collectTemplateRefs({
    a: '{{ inputs.status }}',
    b: 'x={{ inputs.status }}',
    c: ['{{ steps.query.orderIds }}'],
  })
  assert.deepEqual(
    refs.map((ref) => ref.raw),
    ['{{ inputs.status }}', '{{ inputs.status }}', '{{ steps.query.orderIds }}'],
  )
})

test('环境变量只支持单层名称', () => {
  assert.throws(() => collectTemplateRefs('{{ env.A.B }}'), TemplateError)
})
