'use strict'

const { createHash, createHmac, randomBytes } = require('node:crypto')
const { Script, createContext, compileFunction } = require('node:vm')
const { parentPort, workerData } = require('node:worker_threads')

// 此函数在 vm 内编译。桥只接收和返回字符串，宿主对象不进入脚本上下文。
function install(bridge, seed) {
  'use strict'

  const parse = JSON.parse
  const stringify = JSON.stringify
  const { request: initialRequest, response, env: values, inputs, steps } = parse(seed)
  const call = (op, args) => {
    const result = parse(bridge(op, stringify(args)))
    if (!result.ok) throw new Error(result.error)
    return result.value
  }
  const readonly = (value) => {
    if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) readonly(child)
      Object.freeze(value)
    }
    return value
  }
  const asResponse = (value) => value === null ? null : readonly({
    ...value,
    text: () => value.body,
    json: () => value.body === null ? null : parse(value.body),
  })

  let body = initialRequest.body
  let bodyChanged = false
  const request = {
    method: initialRequest.method,
    url: initialRequest.url,
    headers: initialRequest.headers,
    get body() { return body },
    set body(value) {
      body = value
      bodyChanged = true
    },
  }
  const headerPairs = (headers) => Array.isArray(headers) ? headers : Object.entries(headers)
  const env = Object.assign(Object.create(null), values)
  let setValue = values.set
  const setEnv = (name, value) => {
    if (typeof name !== 'string') throw new Error('环境变量名必须是字符串')
    const text = String(value)
    call('envWrite', [name, text])
    if (name === 'set') {
      setValue = text
    } else {
      Object.defineProperty(env, name, { value: text, enumerable: true, configurable: true })
    }
  }
  Object.defineProperty(setEnv, 'value', { get: () => setValue })
  Object.defineProperty(env, 'set', {
    value: setEnv,
    writable: false,
    enumerable: false,
    configurable: false,
  })
  for (const key of Object.keys(env)) {
    Object.defineProperty(env, key, { writable: false })
  }

  let nextFetchId = 0
  const fetches = new Map()
  const log = (...args) => call('log', args.map((arg) => {
    if (typeof arg === 'string') return arg
    try {
      return stringify(arg) ?? String(arg)
    } catch {
      return String(arg)
    }
  }).join(' '))

  const ctx = Object.freeze({
    request,
    response: asResponse(response),
    env,
    inputs: readonly(inputs),
    steps: readonly(steps),
    setHeader(name, value) {
      const lower = String(name).toLowerCase()
      request.headers = headerPairs(request.headers).filter(([key]) => key.toLowerCase() !== lower)
      request.headers.push([String(name), String(value)])
    },
    getHeader(name) {
      const lower = String(name).toLowerCase()
      return headerPairs(request.headers).find(([key]) => key.toLowerCase() === lower)?.[1]
    },
    deleteHeader(name) {
      const lower = String(name).toLowerCase()
      request.headers = headerPairs(request.headers).filter(([key]) => key.toLowerCase() !== lower)
    },
    setQueryParam(name, value) {
      request.url = call('query', [request.url, String(name), String(value)])
    },
    async fetch(url, options = {}) {
      const id = ++nextFetchId
      return asResponse(await new Promise((resolve, reject) => {
        call('fetch', [id, url, {
          method: options.method,
          headers: options.headers,
          body: options.body,
        }])
        fetches.set(id, { resolve, reject })
      }))
    },
    crypto: Object.freeze({
      md5: (data) => call('hash', ['md5', String(data)]),
      sha1: (data) => call('hash', ['sha1', String(data)]),
      sha256: (data) => call('hash', ['sha256', String(data)]),
      hmacSha256: (key, data, encoding = 'hex') => call('hmac', [String(key), String(data), String(encoding)]),
      base64Encode: (data) => call('base64Encode', String(data)),
      base64Decode: (data) => call('base64Decode', String(data)),
      urlEncode: (data) => encodeURIComponent(String(data)),
      urlDecode: (data) => decodeURIComponent(String(data)),
      randomHex: (bytes) => call('randomHex', bytes),
    }),
    now: () => call('now', null),
    log,
    assert(condition, message = '断言失败') {
      if (!condition) throw new Error(String(message))
    },
  })
  Object.defineProperties(globalThis, {
    ctx: { value: ctx },
    console: { value: Object.freeze({ log }) },
  })
  Object.defineProperty(Error, 'prepareStackTrace', { value: undefined })
  return {
    denyImport() {
      throw new Error('脚本不允许使用 import')
    },
    async run(entry, phase) {
      try {
        if (typeof entry !== 'function') throw new Error('脚本必须是异步函数体')
        const output = await entry()
        if (output !== undefined && (output === null || typeof output !== 'object' || Array.isArray(output))) {
          throw new Error('脚本须返回 JSON 对象，或省略 return')
        }
        call('finish', {
          output: stringify(output ?? {}),
          request: phase === 'pre' ? {
            method: request.method, url: request.url, headers: request.headers, body: request.body, bodyChanged,
          } : null,
        })
      } catch (error) {
        call('fail', String(error?.message ?? error).slice(0, 4096))
      }
    },
    receive(message) {
      const { id, value, error } = parse(message)
      const pending = fetches.get(id)
      if (pending === undefined) return
      fetches.delete(id)
      if (error === undefined) pending.resolve(value)
      else pending.reject(new Error(error))
    },
  }
}

let lineCount = 0
let logBytes = 0
let stopped = false
const clockFlag = new Int32Array(workerData.clock, 0, 1)
const clockValue = new Float64Array(workerData.clock, 8, 1)

function dispatch(op, args) {
  if (stopped) throw new Error('脚本已结束')
  switch (op) {
    case 'query': {
      if (/[\r\n]/.test(args[0])) throw new Error('请求 URL 含有换行符')
      const url = new URL(args[0])
      url.searchParams.set(args[1], args[2])
      return url.toString()
    }
    case 'envWrite': {
      const [name, value] = args
      if (name.length > 100 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new Error(`环境变量名 ${name} 不合法`)
      }
      parentPort.postMessage({ type: 'envWrite', name, value })
      return
    }
    case 'fetch': {
      const [id, url, options] = args
      parentPort.postMessage({ type: 'fetch', id, url, options })
      return
    }
    case 'hash':
      return createHash(args[0]).update(args[1]).digest('hex')
    case 'hmac': {
      if (!Buffer.isEncoding(args[2])) throw new Error(`不支持的 HMAC 编码 ${args[2]}`)
      return createHmac('sha256', args[0]).update(args[1]).digest(args[2])
    }
    case 'base64Encode':
      return Buffer.from(args, 'utf8').toString('base64')
    case 'base64Decode':
      return Buffer.from(args, 'base64').toString('utf8')
    case 'randomHex':
      return randomBytes(args).toString('hex')
    case 'now': {
      Atomics.store(clockFlag, 0, 0)
      parentPort.postMessage({ type: 'now' })
      Atomics.wait(clockFlag, 0, 0)
      return clockValue[0]
    }
    case 'log': {
      const bytes = Buffer.byteLength(args, 'utf8')
      if (logBytes + bytes > workerData.maxOutputBytes) {
        fail('脚本日志超过 1 MB')
        return
      }
      const lines = args.split(/\r\n|\r|\n/)
      const remaining = 200 - lineCount
      if (remaining > 0) parentPort.postMessage({ type: 'log', lines: lines.slice(0, remaining) })
      lineCount += lines.length
      logBytes += bytes
      if (lineCount > 200) fail('脚本日志超过 200 行')
      return
    }
    case 'finish': {
      const { output, request } = args
      if (Buffer.byteLength(output, 'utf8') > workerData.maxOutputBytes) {
        fail('脚本输出超过 1 MB')
        return
      }
      const value = JSON.parse(output)
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        fail('脚本须返回 JSON 对象')
        return
      }
      stopped = true
      parentPort.postMessage({ type: 'done', output: value, request })
      return
    }
    case 'fail':
      fail(args)
      return
    default:
      throw new Error('未知的脚本操作')
  }
}

function fail(message) {
  if (stopped) return
  stopped = true
  parentPort.postMessage({ type: 'fail', message })
}

function bridge(op, payload) {
  try {
    return JSON.stringify({ ok: true, value: dispatch(op, JSON.parse(payload)) })
  } catch (error) {
    return JSON.stringify({ ok: false, error: String(error?.message ?? error).slice(0, 4096) })
  }
}

try {
  const context = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })
  const setup = compileFunction('return (' + install.toString() + ')(bridge, seed)', ['bridge', 'seed'], {
    parsingContext: context,
  })
  const api = setup(bridge, JSON.stringify(workerData.seed))
  parentPort.on('message', (message) => api.receive(message))
  const entry = new Script(workerData.source, {
    filename: 'http-step-script.js',
    importModuleDynamically: api.denyImport,
  }).runInContext(context)
  void api.run(entry, workerData.phase)
} catch (error) {
  const message = String(error?.message ?? error).slice(0, 4096)
  fail(error?.name === 'SyntaxError' ? `脚本语法错误：${message}` : message)
}
