import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { CaptureSession } from '../src/capture.js'
import type { ExchangePayload } from '../src/uploader.js'

export async function assertCaptureExtraInfo(): Promise<void> {
  const debuggerEvents = new EventEmitter()
  const exchanges: ExchangePayload[] = []
  const capture = new CaptureSession({
    debugger: Object.assign(debuggerEvents, {
      attach() {},
      detach() {},
      isAttached: () => true,
      sendCommand: async () => ({ body: 'response body', base64Encoded: false }),
    }),
  } as unknown as WebContents, {
    start() {},
    push: (exchange) => exchanges.push(exchange),
    close: async () => undefined,
  }, () => undefined)

  const emit = (method: string, requestId: string, data: object = {}, sessionId?: string): void => {
    debuggerEvents.emit('message', {}, `Network.${method}`, { requestId, ...data }, sessionId)
  }
  const request = (id: string, path: string, previousHasExtra?: boolean, sessionId?: string): void => {
    emit('requestWillBeSent', id, {
      type: 'XHR',
      request: { method: 'POST', url: `https://capture.test/${path}`, headers: { Accept: '*/*' } },
      ...(previousHasExtra === undefined ? {} : {
        redirectHasExtraInfo: previousHasExtra,
        redirectResponse: { status: 302, headers: {} },
      }),
    }, sessionId)
  }
  const requestExtra = (id: string, cookie: string, sessionId?: string): void => {
    emit('requestWillBeSentExtraInfo', id, { headers: { Cookie: cookie, Host: 'capture.test' } }, sessionId)
  }
  const responseExtra = (id: string, hop: string, statusCode = 200, sessionId?: string): void => {
    emit('responseReceivedExtraInfo', id, { headers: { 'X-Hop': hop }, statusCode }, sessionId)
  }
  const response = (id: string, hasExtraInfo: boolean, sessionId?: string): void => {
    emit('responseReceived', id, { hasExtraInfo, response: { status: 200, headers: {} } }, sessionId)
  }
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

  await capture.start()

  // 补充头早于普通事件，且主会话和子会话使用了相同的 requestId。
  requestExtra('shared', 'session=root')
  responseExtra('shared', 'root')
  requestExtra('shared', 'session=child', 'child')
  request('shared', 'root')
  request('shared', 'child', undefined, 'child')
  response('shared', true)
  response('shared', true, 'child')
  emit('loadingFinished', 'shared')
  emit('loadingFinished', 'shared', {}, 'child')
  await settle()
  assert.equal(exchanges.length, 1, '结束后仍等待子会话的补充头')
  responseExtra('shared', 'child', 200, 'child')

  // 下一跳补充头早到，而上一跳没有补充头。首跳不能获得下一跳的 Cookie。
  request('skipped', 'no-extra')
  requestExtra('skipped', 'hop=destination')
  responseExtra('skipped', 'destination', 201)
  request('skipped', 'destination', false)
  response('skipped', true)
  emit('loadingFinished', 'skipped')

  // 两次跳转之间跳过没有 ExtraInfo 的一跳，两类补充头可以交错到达。
  request('multi', 'first')
  request('multi', 'middle', true)
  request('multi', 'last', false)
  responseExtra('multi', 'first', 302)
  response('multi', true)
  emit('loadingFinished', 'multi')
  await settle()
  assert.equal(exchanges.length, 3)
  requestExtra('multi', 'hop=first')
  requestExtra('multi', 'hop=last')
  responseExtra('multi', 'last', 202)

  // 在停止录制时继续为已经结束的请求接收迟到的补充头。
  request('stop', 'late')
  response('stop', true)
  emit('loadingFinished', 'stop')
  request('pending', 'unfinished')
  const stopped = capture.stop()
  assert.equal(capture.stop(), stopped)
  await settle()
  requestExtra('stop', 'arrived=after-stop')
  responseExtra('stop', 'late')
  emit('loadingFinished', 'pending')
  await stopped

  assert.deepEqual(exchanges.map((exchange) => ({
    path: new URL(exchange.url).pathname,
    cookie: new Map(exchange.requestHeaders).get('cookie'),
    hop: new Map(exchange.responseHeaders).get('x-hop'),
    status: exchange.status,
    body: Buffer.from(exchange.responseBodyBase64 ?? '', 'base64').toString(),
  })), [
    { path: '/root', cookie: 'session=root', hop: 'root', status: 200, body: 'response body' },
    { path: '/child', cookie: 'session=child', hop: 'child', status: 200, body: 'response body' },
    { path: '/no-extra', cookie: undefined, hop: 'destination', status: 201, body: 'response body' },
    { path: '/first', cookie: 'hop=first', hop: 'last', status: 202, body: 'response body' },
    { path: '/late', cookie: 'arrived=after-stop', hop: 'late', status: 200, body: 'response body' },
  ])

  await capture.start()
  request('no-response', 'late-extra-without-response')
  emit('loadingFinished', 'no-response')
  await settle()
  assert.equal(exchanges.length, 5)
  requestExtra('no-response', 'late=1')
  responseExtra('no-response', 'late', 203)
  assert.equal(new Map(exchanges[5]?.requestHeaders).get('cookie'), 'late=1')
  assert.equal(exchanges[5]?.status, 203)

  request('cache', 'cache')
  response('cache', false)
  emit('loadingFinished', 'cache')
  await settle()
  assert.equal(exchanges.length, 7, '明确没有补充事件的请求可以立即保存')

  request('missing', 'missing-extra')
  response('missing', true)
  emit('loadingFinished', 'missing')
  await capture.stop()
  assert.equal(exchanges.length, 8, '缺少补充事件时，停止录制仍应保存已收到的数据')
  assert.equal(new Map(exchanges[7]?.requestHeaders).get('cookie'), undefined)
}
