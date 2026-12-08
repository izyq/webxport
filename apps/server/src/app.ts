import path from 'node:path'
import cookie from '@fastify/cookie'
import fastifyStatic from '@fastify/static'
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import { WebxportError } from '@webxport/core'
import { ApiError } from './api-errors.js'
import { ensureApiSegments } from './api-path.js'
import { bearerToken, resolveAuth } from './auth.js'
import { BlobStore } from './blob-store.js'
import type { ServerConfig } from './config.js'
import { ensureAdmin, many, openDatabase, run, type Db } from './db.js'
import { registerMcpRoute } from './mcp.js'
import type { RouteDeps } from './route-deps.js'
import { registerAuthRoutes } from './routes/auth-routes.js'
import { registerDesktopRoutes } from './routes/desktop-routes.js'
import { registerEnvironmentRoutes } from './routes/environment-routes.js'
import { registerKeyRoutes } from './routes/key-routes.js'
import { registerRecordingRoutes } from './routes/recording-routes.js'
import { registerRunRoutes } from './routes/run-routes.js'
import { registerAiRoutes } from './routes/ai-routes.js'
import { registerAnalysisRoutes } from './routes/analysis-routes.js'
import { registerBusinessApiRoutes } from './routes/business-api-routes.js'
import { registerToolBundleRoutes } from './routes/tool-bundle-routes.js'
import { registerToolRoutes } from './routes/tool-routes.js'

export interface AppHandle {
  readonly app: FastifyInstance
  readonly db: Db
  readonly blobs: BlobStore
  readonly config: ServerConfig
  readonly close: () => Promise<void>
}

const REDACTED_QUERY_VALUE = 'REDACTED'

/** 请求日志脱敏：只替换 query 中的 key 参数，避免 Swagger API Key 进入日志。 */
export function redactLogUrl(rawUrl: string): string {
  const queryStart = rawUrl.indexOf('?')
  if (queryStart < 0) return rawUrl
  const params = new URLSearchParams(rawUrl.slice(queryStart + 1))
  if (!params.has('key')) return rawUrl
  params.set('key', REDACTED_QUERY_VALUE)
  return `${rawUrl.slice(0, queryStart)}?${params.toString()}`
}

/** 保持 Fastify 默认 req 日志字段，仅对 URL 做 key 参数脱敏。 */
function requestLogValue(request: FastifyRequest): {
  method: string
  url: string
  version: string | undefined
  host: string
  remoteAddress: string
  remotePort: number | undefined
} {
  const acceptVersion = request.headers['accept-version']
  return {
    method: request.method,
    url: redactLogUrl(request.url),
    version: typeof acceptVersion === 'string' ? acceptVersion : undefined,
    host: request.host,
    remoteAddress: request.ip,
    remotePort: request.raw.socket?.remotePort,
  }
}

function cleanupOldData(db: Db, config: ServerConfig, blobs: BlobStore): void {
  const now = Date.now()
  const recordingCutoff = now - config.recordingRetentionDays * 24 * 60 * 60 * 1000
  const runCutoff = now - config.runRetentionDays * 24 * 60 * 60 * 1000
  run(db, 'DELETE FROM recordings WHERE created_at < @cutoff', { cutoff: recordingCutoff })
  run(db, 'DELETE FROM runs WHERE started_at < @cutoff', { cutoff: runCutoff })
  run(db, 'DELETE FROM pairing_tokens WHERE created_at < @cutoff', {
    cutoff: now - 24 * 60 * 60 * 1000,
  })
  run(db, 'DELETE FROM sessions WHERE expires_at < @now', { now })
  run(db, 'DELETE FROM import_records WHERE created_at < @cutoff', {
    cutoff: now - 30 * 24 * 60 * 60 * 1000,
  })

  // 删除没有任何数据库引用指向的 blob，避免清理后磁盘继续增长
  const referenced = new Set<string>()
  const exchangeRefs = many<{ ref: string | null }>(
    db,
    `SELECT request_body_blob AS ref FROM exchanges WHERE request_body_blob IS NOT NULL
     UNION SELECT response_body_blob AS ref FROM exchanges WHERE response_body_blob IS NOT NULL`,
    {},
  )
  for (const row of exchangeRefs) {
    if (row.ref !== null) referenced.add(row.ref)
  }
  for (const row of many<{ sha256: string }>(db, 'SELECT sha256 FROM artifacts', {})) {
    referenced.add(row.sha256)
  }
  for (const ref of blobs.listRefs()) {
    if (!referenced.has(ref)) blobs.delete(ref)
  }
}

/** 组装数据库、路由、MCP 与静态资源；不负责监听端口。 */
export async function buildApp(config: ServerConfig): Promise<AppHandle> {
  const db = openDatabase(path.join(config.dataDir, 'webxport.db'))
  ensureApiSegments(db)
  const blobs = new BlobStore(path.join(config.dataDir, 'blobs'), config.masterKey)
  const bootstrap = ensureAdmin(db, config)

  const app = Fastify({
    logger: {
      level: process.env.WEBXPORT_LOG_LEVEL ?? 'info',
      serializers: { req: requestLogValue },
    },
    bodyLimit: 5 * 1024 * 1024,
    // 正式 API 的工具段允许 128 个字符，默认 100 会在进入路由前返回 414。
    routerOptions: { maxParamLength: 128 },
  })

  if (bootstrap !== null) {
    app.log.warn(
      { email: bootstrap.email, generatedPassword: bootstrap.generatedPassword },
      '首次启动已创建管理员账号，请立即记录并修改密码',
    )
  }

  await app.register(cookie)
  app.decorateRequest('auth', null)
  app.addHook('onRequest', async (request) => {
    request.auth = resolveAuth(
      db,
      request.cookies.wx_session,
      bearerToken(request.headers.authorization),
    )
  })

  const deps: RouteDeps = { db, config, blobs }

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      return reply.status(error.statusCode).send({
        error: { code: error.code, message: error.message },
      })
    }
    if (error instanceof WebxportError) {
      return reply.status(400).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error instanceof Error && 'issues' in error
            ? { issues: (error as { readonly issues?: unknown }).issues }
            : {}),
        },
      })
    }
    const statusCode = (error as { statusCode?: number }).statusCode
    if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
      return reply.status(statusCode).send({
        error: {
          code: 'REQUEST_ERROR',
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
    request.log.error({ error }, '未处理的服务器错误')
    return reply.status(500).send({
      error: { code: 'INTERNAL', message: '服务器内部错误，请查看服务端日志' },
    })
  })


  app.get('/api/health', async () => ({ ok: true, version: '0.1.0' }))
  registerAuthRoutes(app, deps)
  registerKeyRoutes(app, deps)
  registerEnvironmentRoutes(app, deps)
  registerRecordingRoutes(app, deps)
  registerToolRoutes(app, deps)
  registerToolBundleRoutes(app, deps)
  registerBusinessApiRoutes(app, deps)
  registerRunRoutes(app, deps)
  registerDesktopRoutes(app, deps)
  registerAiRoutes(app, deps)
  registerAnalysisRoutes(app, deps)
  registerMcpRoute(app, deps)

  if (config.webDistDir !== null) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: '/',
      index: ['index.html'],
    })
  }

  app.setNotFoundHandler(async (request, reply) => {
    const url = request.raw.url ?? ''
    if (request.raw.method === 'GET' && !url.startsWith('/api/') && !url.startsWith('/mcp')) {
      if (config.webDistDir !== null) {
        return reply.sendFile('index.html')
      }
    }
    return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '接口不存在' } })
  })

  cleanupOldData(db, config, blobs)
  const cleanupTimer = setInterval(() => cleanupOldData(db, config, blobs), 24 * 60 * 60 * 1000)
  cleanupTimer.unref()

  return {
    app,
    db,
    blobs,
    config,
    close: async () => {
      clearInterval(cleanupTimer)
      await app.close()
      db.close()
    },
  }
}
