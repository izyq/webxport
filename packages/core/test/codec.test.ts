import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CodecError,
  decodeChain,
  decodeOne,
  detectCodecs,
  encodeChain,
  encodeOne,
  getDecodedAtPath,
  makeEncodedValue,
  parsePathText,
  pathToText,
  setDecodedAtPath,
  type JsonValue,
} from '../src/index.js'

const ORDER_JSON = '{"orderId":"ORD-8801"}'
const ORDER_B64 = 'eyJvcmRlcklkIjoiT1JELTg4MDEifQ=='
const ORDER_B64_URLENCODED = 'eyJvcmRlcklkIjoiT1JELTg4MDEifQ%3D%3D'

test('自动识别 URL + Base64 + JSON 三层编码', () => {
  const detected = detectCodecs(ORDER_B64_URLENCODED)
  assert.deepEqual(detected.codecs, ['url', 'base64', 'json'])
  assert.deepEqual(detected.value, { orderId: 'ORD-8801' })
  assert.equal(detected.kind, 'json')
  assert.equal(encodeChain(detected.value, detected.codecs), ORDER_B64_URLENCODED)
})

test('Base64URL 与 JSON', () => {
  const raw = 'eyJ4Ijoifn5-fn4ifQ'
  const detected = detectCodecs(raw)
  assert.deepEqual(detected.codecs, ['base64url', 'json'])
  assert.deepEqual(detected.value, { x: '~~~~~' })
  assert.equal(encodeChain(detected.value, detected.codecs), raw)
})

test('十六进制与 form', () => {
  const hex = '48656c6c6f20e4b896e7958c'
  const detected = detectCodecs(hex)
  assert.deepEqual(detected.codecs, ['hex'])
  assert.equal(detected.value, 'Hello 世界')
  assert.equal(encodeChain(detected.value, detected.codecs), hex)

  const form = 'a=1&b=hello%20world&c=x&c=y'
  const parsed = detectCodecs(form)
  assert.deepEqual(parsed.codecs, ['form'])
  assert.deepEqual(parsed.value, { a: '1', b: 'hello world', c: ['x', 'y'] })
  assert.equal(decodeOne(form, 'form').constructor, Object)
  assert.equal(encodeOne(parsed.value, 'form'), 'a=1&b=hello+world&c=x&c=y')
})

test('普通值不会被误判为编码', () => {
  for (const value of ['paid', '2026-10-20', 'hello world', 'password123', 'ORD-8801']) {
    const detected = detectCodecs(value)
    assert.deepEqual(detected.codecs, [], `不应识别 ${value}`)
    assert.equal(detected.value, value)
  }
})

test('非法编码链给出明确错误', () => {
  assert.throws(() => decodeChain('abc', ['json']), CodecError)
  assert.throws(() => encodeChain({ a: 1 }, ['base64']), CodecError)
  assert.throws(() => encodeChain({ a: 1 }, []), CodecError)
  assert.equal(encodeChain('abc', []), 'abc')
})

test('编码包装在路径读写时被视为透明', () => {
  const body: JsonValue = {
    payload: makeEncodedValue(['base64', 'json'], { orderId: 'ORD-8801', extra: 1 }),
  }
  assert.equal(getDecodedAtPath(body, ['payload', 'orderId']), 'ORD-8801')
  const updated = setDecodedAtPath(body, ['payload', 'orderId'], '{{ inputs.id }}')
  assert.equal(getDecodedAtPath(updated, ['payload', 'orderId']), '{{ inputs.id }}')
  const wrapper = updated as { payload: { __webxport_encoded__: { codecs: string[] } } }
  assert.deepEqual(wrapper.payload.__webxport_encoded__.codecs, ['base64', 'json'])
})

test('路径文本解析', () => {
  assert.deepEqual(parsePathText('data[0].id'), ['data', 0, 'id'])
  assert.deepEqual(parsePathText("$.a['b.c'][2]"), ['a', 'b.c', 2])
  assert.equal(pathToText(['a', 'b.c', 2]), "a['b.c'][2]")
})

test('decodeChain 保留原始 JSON 字符串语义', () => {
  const raw = Buffer.from(JSON.stringify(ORDER_JSON)).toString('base64')
  const decoded = decodeChain(raw, ['base64', 'json'])
  assert.equal(decoded.value, ORDER_JSON)
  assert.equal(decoded.kind, 'json')
})
