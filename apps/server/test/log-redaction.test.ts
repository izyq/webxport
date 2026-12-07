import assert from 'node:assert/strict'
import test from 'node:test'
import { redactLogUrl } from '../src/app.js'

test('请求日志脱敏 Swagger 文档的 key 查询参数', () => {
  assert.equal(
    redactLogUrl('/api/ceshihuanjingerp/swagger.json?key=wx_secret'),
    '/api/ceshihuanjingerp/swagger.json?key=REDACTED',
  )
  assert.equal(
    redactLogUrl('/api/ceshihuanjingerp/swagger.json?key=wx_secret&x=1'),
    '/api/ceshihuanjingerp/swagger.json?key=REDACTED&x=1',
  )
})

test('没有 key 查询参数的请求日志保持原样', () => {
  assert.equal(redactLogUrl('/api/tools?status=enabled'), '/api/tools?status=enabled')
  assert.equal(redactLogUrl('/api/health'), '/api/health')
})
