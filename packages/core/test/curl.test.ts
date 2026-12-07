import assert from 'node:assert/strict'
import test from 'node:test'
import { parse } from 'shell-quote'
import { buildCurlCommand, sampleInputBody } from '../src/curl.js'
import type { InputSchemaSpec, JsonValue } from '../src/spec.js'

const SCHEMA: InputSchemaSpec = {
  type: 'object',
  properties: {
    status: { type: 'string', description: '订单状态', enum: ['paid', 'pending'] },
    limit: { type: 'number', description: '返回条数' },
    verbose: { type: 'boolean', description: '是否返回详情' },
    note: { type: 'string', description: '备注' },
  },
  required: ['status'],
  additionalProperties: false,
}

/** 用 shell-quote 把命令重新拆成参数，验证生成结果能被 shell 还原。 */
function commandArgs(command: string): string[] {
  return parse(command).map((entry) => {
    if (typeof entry === 'string') return entry
    if ('pattern' in entry) return entry.pattern
    throw new Error('curl 命令包含非参数片段')
  })
}

test('sampleInputBody 为全部字段生成类型示例，enum 取第一项', () => {
  assert.deepEqual(sampleInputBody(SCHEMA), {
    status: 'paid',
    limit: 0,
    verbose: false,
    note: 'string',
  })
})

test('空 inputSchema 生成空 JSON 请求体', () => {
  const empty: InputSchemaSpec = {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  }
  assert.deepEqual(sampleInputBody(empty), {})
  const command = buildCurlCommand({
    url: 'https://api.example.test/api/demo/tool',
    apiKey: '<API_KEY>',
    body: sampleInputBody(empty),
  })
  assert.equal(commandArgs(command).at(-1), '{}')
})

test('默认占位 Key 生成包含 Bearer 头的 Curl 命令', () => {
  const command = buildCurlCommand({
    url: 'https://api.example.test/api/demo/tool',
    apiKey: '<API_KEY>',
    body: { status: 'paid' },
  })
  assert.deepEqual(commandArgs(command), [
    'curl',
    '--request',
    'POST',
    'https://api.example.test/api/demo/tool',
    '--header',
    'Authorization: Bearer <API_KEY>',
    '--header',
    'Content-Type: application/json',
    '--data-raw',
    '{"status":"paid"}',
  ])
})

test('粘贴真实 Key 时替换为可执行 Authorization 头', () => {
  const command = buildCurlCommand({
    url: 'https://api.example.test/api/demo/tool',
    apiKey: 'wx_live_abc123',
    body: { status: 'paid' },
  })
  assert.equal(commandArgs(command)[5], 'Authorization: Bearer wx_live_abc123')
})

test('JSON 特殊字符和单引号经过 Shell 转义后可完整还原', () => {
  const body: Record<string, JsonValue> = {
    text: `O'Reilly & "quoted" <tag> $HOME ; | > output`,
    nested: { values: [1, true, null] },
  }
  const command = buildCurlCommand({
    url: 'https://api.example.test/api/demo/tool?x=1&y=2',
    apiKey: 'wx_live_abc123',
    body,
  })
  assert.equal(commandArgs(command).at(-1), JSON.stringify(body))
  assert.equal(commandArgs(command)[3], 'https://api.example.test/api/demo/tool?x=1&y=2')
})
