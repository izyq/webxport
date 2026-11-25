import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { badRequest, notFound } from '../api-errors.js'
import { requireDevice, requireSession, requireSessionOrDevice } from '../auth.js'
import {
  many,
  one,
  run,
  type EnvironmentRow,
  type ExchangeRow,
  type RecordingRow,
} from '../db.js'
import type { RouteDeps } from '../route-deps.js'
import { parseBody, parseQuery } from '../validate.js'

const MAX_BODY_BYTES = 10 * 1024 * 1024

const createRecordingSchema = z
  .object({
    environmentId: z.string().min(1),
    name: z.string().min(1).max(200),
  })
  .strict()

const exchangeSchema = z
  .object({
    seq: z.number().int().min(0),
    type: z.string().min(1).max(40),
    method: z.string().min(1).max(20),
    url: z.string().min(1).max(8192),
    requestHeaders: z.array(z.tuple([z.string(), z.string()])).max(200),
    requestBodyBase64: z.string().nullable(),
    requestContentType: z.string().nullable(),
    status: z.number().int().min(0).max(999).nullable(),
    responseHeaders: z.array(z.tuple([z.string(), z.string()])).max(200),
    responseBodyBase64: z.string().nullable(),
    responseContentType: z.string().nullable(),
    startedAt: z.number().int(),
    durationMs: z.number().int().nullable(),
    requestBodyTruncated: z.boolean(),
    responseBodyTruncated: z.boolean(),
  })
  .strict()

const uploadSchema = z
  .object({
    exchanges: z.array(exchangeSchema).min(1).max(50),
  })
  .strict()

const listQuerySchema = z
  .object({
    environmentId: z.string().optional(),
  })
  .strict()

type UploadExchange = z.infer<typeof exchangeSchema>

interface RecordingListRow extends RecordingRow {
  environment_name: string
  environment_start_url: string
  exchange_count: number
}

function parseStringArray(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new Error(`数据损坏：${raw}`)
  }
  return parsed as string[]
}

function parsePairs(raw: string): [string, string][] {
  const parsed: unknown = JSON.parse(raw)
  if (
    !Array.isArray(parsed) ||
    parsed.some(
      (item) =>
        !Array.isArray(item) ||
        item.length !== 2 ||
        typeof item[0] !== 'string' ||
        typeof item[1] !== 'string',
    )
  ) {
    throw new Error(`请求头数据损坏：${raw}`)
  }
  return parsed as [string, string][]
}

function getRecording(db: RouteDeps['db'], id: string, userId: string): RecordingRow {
  const row = one<RecordingRow>(
    db,
    'SELECT * FROM recordings WHERE id = @id AND user_id = @userId',
    { id, userId },
  )
  if (row === undefined) throw notFound('录制不存在')
  return row
}

function publicRecording(row: RecordingListRow): {
  id: string
  name: string
  environmentId: string
  environmentName: string
  environmentStartUrl: string
  status: string
  observedOrigins: string[]
  exchangeCount: number
  createdAt: number
  stoppedAt: number | null
} {
  return {
    id: row.id,
    name: row.name,
    environmentId: row.environment_id,
    environmentName: row.environment_name,
    environmentStartUrl: row.environment_start_url,
    status: row.status,
    observedOrigins: parseStringArray(row.observed_origins),
    exchangeCount: row.exchange_count,
    createdAt: row.created_at,
    stoppedAt: row.stopped_at,
  }
}

function looksLikeText(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 2048)
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0) return false
  }
  return true
}

function bodyView(
  blobs: RouteDeps['blobs'],
  ref: string | null,
  contentType: string | null,
  size: number,
  truncated: boolean,
): {
  kind: 'none' | 'text' | 'base64'
  contentType: string | null
  size: number
  truncated: boolean
  text?: string
  base64?: string
} {
  if (ref === null) {
    return { kind: 'none', contentType, size, truncated }
  }
  const buffer = blobs.get(ref)
  const textLike =
    contentType === null ||
    /json|text|xml|x-www-form-urlencoded|javascript/i.test(contentType)
  if (textLike && looksLikeText(buffer)) {
    return {
      kind: 'text',
      contentType,
      size,
      truncated,
      text: buffer.toString('utf8'),
    }
  }
  return {
    kind: 'base64',
    contentType,
    size,
    truncated,
    base64: buffer.toString('base64'),
  }
}

function decodeBody(base64: string | null): Buffer | null {
  if (base64 === null) return null
  const buffer = Buffer.from(base64, 'base64')
  if (buffer.length > MAX_BODY_BYTES) {
    throw badRequest(`单个请求体超过上限 ${MAX_BODY_BYTES} 字节`)
  }
  return buffer
}

function mergeOrigins(existing: string, urls: readonly string[]): string {
  const set = new Set(parseStringArray(existing))
  for (const raw of urls) {
    try {
      set.add(new URL(raw).origin)
    } catch {
      // 无法解析的 URL 不参与 origin 汇总
    }
  }
  return JSON.stringify([...set])
}

function insertExchange(
  deps: RouteDeps,
  recordingId: string,
  exchange: UploadExchange,
): void {
  const exists = one<{ count: number }>(
    deps.db,
    'SELECT COUNT(*) AS count FROM exchanges WHERE recording_id = @recordingId AND seq = @seq',
    { recordingId, seq: exchange.seq },
  )
  if ((exists?.count ?? 0) > 0) return

  const requestBody = decodeBody(exchange.requestBodyBase64)
  const responseBody = decodeBody(exchange.responseBodyBase64)
  const requestRef = requestBody === null ? null : deps.blobs.put(requestBody)
  const responseRef = responseBody === null ? null : deps.blobs.put(responseBody)

  run(
    deps.db,
    `INSERT INTO exchanges (
      id, recording_id, seq, type, method, url, request_headers,
      request_body_blob, request_body_size, request_body_truncated, request_content_type,
      status, response_headers, response_body_blob, response_body_size,
      response_body_truncated, response_content_type, started_at, duration_ms
    ) VALUES (
      @id, @recordingId, @seq, @type, @method, @url, @requestHeaders,
      @requestBodyRef, @requestBodySize, @requestBodyTruncated, @requestContentType,
      @status, @responseHeaders, @responseBodyRef, @responseBodySize,
      @responseBodyTruncated, @responseContentType, @startedAt, @durationMs
    )`,
    {
      id: randomUUID(),
      recordingId,
      seq: exchange.seq,
      type: exchange.type,
      method: exchange.method.toUpperCase(),
      url: exchange.url,
      requestHeaders: JSON.stringify(exchange.requestHeaders),
      requestBodyRef: requestRef,
      requestBodySize: requestBody?.length ?? 0,
      requestBodyTruncated: exchange.requestBodyTruncated ? 1 : 0,
      requestContentType: exchange.requestContentType,
      status: exchange.status,
      responseHeaders: JSON.stringify(exchange.responseHeaders),
      responseBodyRef: responseRef,
      responseBodySize: responseBody?.length ?? 0,
      responseBodyTruncated: exchange.responseBodyTruncated ? 1 : 0,
      responseContentType: exchange.responseContentType,
      startedAt: exchange.startedAt,
      durationMs: exchange.durationMs,
    },
  )
}

export function registerRecordingRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.post('/api/recordings', async (request) => {
    const auth = requireSessionOrDevice(request.auth)
    const user = auth.user
    const body = parseBody(createRecordingSchema, request.body)
    const environment = one<EnvironmentRow>(
      deps.db,
      'SELECT * FROM environments WHERE id = @id AND user_id = @userId',
      { id: body.environmentId, userId: user.id },
    )
    if (environment === undefined) throw notFound('环境不存在')
    const id = randomUUID()
    run(
      deps.db,
      `INSERT INTO recordings (id, environment_id, user_id, name, status, observed_origins, created_at)
       VALUES (@id, @environmentId, @userId, @name, 'active', '[]', @createdAt)`,
      { id, environmentId: environment.id, userId: user.id, name: body.name, createdAt: Date.now() },
    )
    const row = one<RecordingListRow>(
      deps.db,
      `SELECT r.*, e.name AS environment_name, e.start_url AS environment_start_url, 0 AS exchange_count
       FROM recordings r JOIN environments e ON e.id = r.environment_id WHERE r.id = @id`,
      { id },
    )
    if (row === undefined) throw new Error('录制创建后读取失败')
    return { recording: publicRecording(row) }
  })

  app.get('/api/recordings', async (request) => {
    const { user } = requireSession(request.auth)
    const query = parseQuery(listQuerySchema, request.query)
    const rows =
      query.environmentId === undefined
        ? many<RecordingListRow>(
            deps.db,
            `SELECT r.*, e.name AS environment_name, e.start_url AS environment_start_url,
              (SELECT COUNT(*) FROM exchanges x WHERE x.recording_id = r.id) AS exchange_count
             FROM recordings r JOIN environments e ON e.id = r.environment_id
             WHERE r.user_id = @userId ORDER BY r.created_at DESC`,
            { userId: user.id },
          )
        : many<RecordingListRow>(
            deps.db,
            `SELECT r.*, e.name AS environment_name, e.start_url AS environment_start_url,
              (SELECT COUNT(*) FROM exchanges x WHERE x.recording_id = r.id) AS exchange_count
             FROM recordings r JOIN environments e ON e.id = r.environment_id
             WHERE r.user_id = @userId AND r.environment_id = @environmentId
             ORDER BY r.created_at DESC`,
            { userId: user.id, environmentId: query.environmentId },
          )
    return { recordings: rows.map(publicRecording) }
  })

  app.get('/api/recordings/:id', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const row = one<RecordingListRow>(
      deps.db,
      `SELECT r.*, e.name AS environment_name, e.start_url AS environment_start_url,
        (SELECT COUNT(*) FROM exchanges x WHERE x.recording_id = r.id) AS exchange_count
       FROM recordings r JOIN environments e ON e.id = r.environment_id
       WHERE r.id = @id AND r.user_id = @userId`,
      { id: params.id, userId: user.id },
    )
    if (row === undefined) throw notFound('录制不存在')
    return { recording: publicRecording(row) }
  })

  app.post(
    '/api/recordings/:id/exchanges',
    { bodyLimit: 64 * 1024 * 1024 },
    async (request) => {
      const device = requireDevice(request.auth)
      const params = request.params as { id: string }
      const body = parseBody(uploadSchema, request.body)
      const recording = getRecording(deps.db, params.id, device.user_id)
      for (const exchange of body.exchanges) {
        insertExchange(deps, recording.id, exchange)
      }
      const origins = mergeOrigins(
        recording.observed_origins,
        body.exchanges.map((exchange) => exchange.url),
      )
      run(deps.db, 'UPDATE recordings SET observed_origins = @origins WHERE id = @id', {
        origins,
        id: recording.id,
      })
      return { accepted: body.exchanges.length }
    },
  )

  app.get('/api/recordings/:id/exchanges', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const recording = getRecording(deps.db, params.id, user.id)
    const rows = many<ExchangeRow>(
      deps.db,
      'SELECT * FROM exchanges WHERE recording_id = @id ORDER BY seq',
      { id: recording.id },
    )
    return {
      exchanges: rows.map((row) => ({
        id: row.id,
        seq: row.seq,
        type: row.type,
        method: row.method,
        url: row.url,
        status: row.status,
        requestContentType: row.request_content_type,
        responseContentType: row.response_content_type,
        requestBodySize: row.request_body_size,
        responseBodySize: row.response_body_size,
        requestBodyTruncated: row.request_body_truncated === 1,
        responseBodyTruncated: row.response_body_truncated === 1,
        durationMs: row.duration_ms,
        startedAt: row.started_at,
      })),
    }
  })

  app.get('/api/exchanges/:id', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const row = one<ExchangeRow>(
      deps.db,
      `SELECT e.* FROM exchanges e JOIN recordings r ON r.id = e.recording_id
       WHERE e.id = @id AND r.user_id = @userId`,
      { id: params.id, userId: user.id },
    )
    if (row === undefined) throw notFound('请求不存在')
    return {
      exchange: {
        id: row.id,
        recordingId: row.recording_id,
        seq: row.seq,
        type: row.type,
        method: row.method,
        url: row.url,
        status: row.status,
        startedAt: row.started_at,
        durationMs: row.duration_ms,
        requestHeaders: parsePairs(row.request_headers),
        responseHeaders: parsePairs(row.response_headers),
        requestBody: bodyView(
          deps.blobs,
          row.request_body_blob,
          row.request_content_type,
          row.request_body_size,
          row.request_body_truncated === 1,
        ),
        responseBody: bodyView(
          deps.blobs,
          row.response_body_blob,
          row.response_content_type,
          row.response_body_size,
          row.response_body_truncated === 1,
        ),
      },
    }
  })

  app.post('/api/recordings/:id/stop', async (request) => {
    const auth = requireSessionOrDevice(request.auth)
    const params = request.params as { id: string }
    const recording = getRecording(deps.db, params.id, auth.user.id)
    run(
      deps.db,
      "UPDATE recordings SET status = 'stopped', stopped_at = @stoppedAt WHERE id = @id",
      { stoppedAt: Date.now(), id: recording.id },
    )
    return { ok: true }
  })

  app.delete('/api/recordings/:id', async (request) => {
    const { user } = requireSession(request.auth)
    const params = request.params as { id: string }
    const recording = getRecording(deps.db, params.id, user.id)
    run(deps.db, 'DELETE FROM recordings WHERE id = @id', { id: recording.id })
    return { ok: true }
  })
}
