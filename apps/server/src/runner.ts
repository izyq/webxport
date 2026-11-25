import { randomUUID } from 'node:crypto'
import {
  createSystemDeps,
  executeTool,
  redactJsonValue,
  redactText,
  secretsFromEnv,
  type JsonValue,
  type StepTrace,
  type ToolSpec,
} from '@webxport/core'
import type { BlobStore } from './blob-store.js'
import type { ServerConfig } from './config.js'
import { decryptString, signArtifact } from './crypto.js'
import {
  many,
  one,
  run,
  type Db,
  type EnvironmentRow,
  type EnvVarRow,
  type RunRow,
  type ToolRow,
} from './db.js'
import { upsertEnvVars } from './env-vars.js'

const ARTIFACT_URL_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_JSON_RESPONSE_BYTES = 20 * 1024 * 1024
const MAX_ARTIFACT_RESPONSE_BYTES = 100 * 1024 * 1024

export interface RunnerDeps {
  readonly db: Db
  readonly config: ServerConfig
  readonly blobs: BlobStore
}

export interface RunToolRequest {
  readonly tool: ToolRow
  readonly spec: ToolSpec
  readonly toolVersionId: string | null
  readonly inputs: JsonValue
  readonly trigger: 'mcp' | 'test'
  readonly apiKeyId: string | null
}

export interface ArtifactLink {
  readonly id: string
  readonly url: string
  readonly filename: string
  readonly contentType: string
  readonly size: number
}

export interface RunnerResult {
  readonly runId: string
  readonly ok: boolean
  readonly errorCode: string | null
  readonly errorMessage: string | null
  readonly output: JsonValue | null
  readonly artifact: ArtifactLink | null
  readonly steps: readonly StepTrace[]
  readonly durationMs: number
}

function parseOrigins(environment: EnvironmentRow): string[] {
  const parsed: unknown = JSON.parse(environment.allowed_origins)
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new Error(`环境 ${environment.id} 的 allowed_origins 数据损坏`)
  }
  return parsed as string[]
}

function loadEnv(
  deps: RunnerDeps,
  environmentId: string,
): Record<string, string> {
  const rows = many<EnvVarRow>(
    deps.db,
    'SELECT * FROM env_vars WHERE environment_id = @environmentId',
    { environmentId },
  )
  const env: Record<string, string> = Object.create(null) as Record<string, string>
  for (const row of rows) {
    env[row.name] = decryptString(row.value_ciphertext, deps.config.masterKey)
  }
  return env
}

function artifactUrl(config: ServerConfig, artifactId: string, filename: string): string {
  const expiresAt = Date.now() + ARTIFACT_URL_TTL_MS
  const signature = signArtifact(artifactId, expiresAt, config.masterKey)
  return `${config.publicUrl}/api/artifacts/${artifactId}/${encodeURIComponent(filename)}?expires=${expiresAt}&sig=${signature}`
}

function insertRunStep(
  db: Db,
  runId: string,
  index: number,
  step: StepTrace,
): void {
  run(
    db,
    `INSERT INTO run_steps (id, run_id, seq, step_id, kind, method, url, status, duration_ms, response_bytes, extracted, error)
     VALUES (@id, @runId, @seq, @stepId, @kind, @method, @url, @status, @durationMs, @responseBytes, @extracted, @error)`,
    {
      id: randomUUID(),
      runId,
      seq: index,
      stepId: step.stepId,
      kind: step.kind,
      method: step.method,
      url: step.url,
      status: step.status,
      durationMs: step.durationMs,
      responseBytes: step.responseBytes,
      extracted: JSON.stringify(step.extracted),
      error: step.error,
    },
  )
}

/** 执行一次工具调用，写入 run/run_steps，并把产物持久化。 */
export async function runTool(deps: RunnerDeps, request: RunToolRequest): Promise<RunnerResult> {
  const { db, config, blobs } = deps
  const runId = randomUUID()
  const startedAt = Date.now()
  run(
    db,
    `INSERT INTO runs (id, tool_id, tool_version_id, user_id, trigger, api_key_id, inputs, status, started_at)
     VALUES (@id, @toolId, @toolVersionId, @userId, @trigger, @apiKeyId, @inputs, 'running', @startedAt)`,
    {
      id: runId,
      toolId: request.tool.id,
      toolVersionId: request.toolVersionId,
      userId: request.tool.user_id,
      trigger: request.trigger,
      apiKeyId: request.apiKeyId,
      inputs: JSON.stringify(request.inputs),
      startedAt,
    },
  )

  const environment = one<EnvironmentRow>(
    db,
    'SELECT * FROM environments WHERE id = @id AND user_id = @userId',
    { id: request.tool.environment_id, userId: request.tool.user_id },
  )

  let secrets: string[] = []
  let result
  try {
    if (environment === undefined) {
      throw new Error(`工具 ${request.tool.id} 绑定的环境不存在`)
    }
    const env = loadEnv(deps, environment.id)
    secrets = secretsFromEnv(env)
    result = await executeTool({
      spec: request.spec,
      inputs: request.inputs,
      env,
      policy: {
        allowedOrigins: parseOrigins(environment),
        allowPrivateNetwork: environment.allow_private_network === 1,
        maxRedirects: 5,
        maxResponseBytes:
          request.spec.output.kind === 'artifact'
            ? MAX_ARTIFACT_RESPONSE_BYTES
            : MAX_JSON_RESPONSE_BYTES,
      },
      deps: createSystemDeps(),
      onEnvWrites(writes) {
        for (const { value } of writes) secrets.push(value)
        upsertEnvVars(db, config.masterKey, environment.id, writes)
      },
    })
  } catch (error) {
    const message = redactText(
      error instanceof Error ? error.message : String(error),
      secrets,
    )
    run(
      db,
      `UPDATE runs SET status = 'failed', error_code = 'RUNNER_ERROR', error_message = @message, finished_at = @finishedAt WHERE id = @id`,
      { id: runId, message, finishedAt: Date.now() },
    )
    return {
      runId,
      ok: false,
      errorCode: 'RUNNER_ERROR',
      errorMessage: message,
      output: null,
      artifact: null,
      steps: [],
      durationMs: Date.now() - startedAt,
    }
  }

  const redactedSteps = result.steps.map((step) => {
    const scriptLogs = step.scriptLogs?.map((line) => redactText(line, secrets))
    return {
      ...step,
      url: step.url === null ? null : redactText(step.url, secrets),
      extracted: redactJsonValue(step.extracted, secrets) as Readonly<Record<string, JsonValue>>,
      error: step.error === null ? null : withScriptLogTail(redactText(step.error, secrets), scriptLogs ?? []),
      ...(scriptLogs === undefined ? {} : { scriptLogs }),
    }
  })
  redactedSteps.forEach((step, index) => insertRunStep(db, runId, index, step))

  if (!result.ok) {
    const message = withScriptLogTail(
      redactText(result.error.message, secrets),
      redactedSteps.flatMap((step) => step.scriptLogs ?? []),
    )
    run(
      db,
      `UPDATE runs SET status = 'failed', error_code = @code, error_message = @message, finished_at = @finishedAt WHERE id = @id`,
      { id: runId, code: result.error.code, message, finishedAt: Date.now() },
    )
    return {
      runId,
      ok: false,
      errorCode: result.error.code,
      errorMessage: message,
      output: null,
      artifact: null,
      steps: redactedSteps,
      durationMs: result.durationMs,
    }
  }

  if (result.output.kind === 'json') {
    const redactedOutput = redactJsonValue(result.output.value, secrets)
    run(
      db,
      `UPDATE runs SET status = 'succeeded', output_kind = 'json', output_json = @output, finished_at = @finishedAt WHERE id = @id`,
      {
        id: runId,
        output: JSON.stringify(redactedOutput),
        finishedAt: Date.now(),
      },
    )
    return {
      runId,
      ok: true,
      errorCode: null,
      errorMessage: null,
      output: redactedOutput,
      artifact: null,
      steps: redactedSteps,
      durationMs: result.durationMs,
    }
  }

  const ref = blobs.put(result.output.body)
  const artifactId = randomUUID()
  run(
    db,
    `INSERT INTO artifacts (id, sha256, size, content_type, filename, created_at)
     VALUES (@id, @sha256, @size, @contentType, @filename, @createdAt)`,
    {
      id: artifactId,
      sha256: ref,
      size: result.output.body.length,
      contentType: result.output.contentType,
      filename: result.output.filename,
      createdAt: Date.now(),
    },
  )
  const url = artifactUrl(config, artifactId, result.output.filename)
  run(
    db,
    `UPDATE runs SET status = 'succeeded', output_kind = 'artifact', artifact_id = @artifactId, finished_at = @finishedAt WHERE id = @id`,
    { id: runId, artifactId, finishedAt: Date.now() },
  )
  return {
    runId,
    ok: true,
    errorCode: null,
    errorMessage: null,
    output: null,
    artifact: {
      id: artifactId,
      url,
      filename: result.output.filename,
      contentType: result.output.contentType,
      size: result.output.body.length,
    },
    steps: redactedSteps,
    durationMs: result.durationMs,
  }
}

function withScriptLogTail(message: string, logs: readonly string[]): string {
  if (logs.length === 0) return message
  return `${message}\n最近脚本日志：\n${logs.slice(-3).map((line) => line.slice(0, 500)).join('\n')}`
}

export interface RunDetail {
  readonly run: RunRow
  readonly steps: readonly RunStepRowView[]
  readonly artifact: ArtifactLink | null
}

export interface RunStepRowView {
  readonly stepId: string
  readonly kind: string
  readonly method: string | null
  readonly url: string | null
  readonly status: number | null
  readonly durationMs: number | null
  readonly responseBytes: number | null
  readonly extracted: JsonValue | null
  readonly error: string | null
}

/** 读取一次运行的详情，artifact 链接按需重新签名。 */
export function getRunDetail(deps: RunnerDeps, runId: string, userId: string): RunDetail | null {
  const row = one<RunRow>(
    deps.db,
    'SELECT * FROM runs WHERE id = @id AND user_id = @userId',
    { id: runId, userId },
  )
  if (row === undefined) return null
  const stepRows = many<{
    step_id: string
    kind: string
    method: string | null
    url: string | null
    status: number | null
    duration_ms: number | null
    response_bytes: number | null
    extracted: string | null
    error: string | null
  }>(deps.db, 'SELECT * FROM run_steps WHERE run_id = @runId ORDER BY seq', { runId })
  const steps: RunStepRowView[] = stepRows.map((step) => ({
    stepId: step.step_id,
    kind: step.kind,
    method: step.method,
    url: step.url,
    status: step.status,
    durationMs: step.duration_ms,
    responseBytes: step.response_bytes,
    extracted: step.extracted === null ? null : (JSON.parse(step.extracted) as JsonValue),
    error: step.error,
  }))
  let artifact: ArtifactLink | null = null
  if (row.artifact_id !== null) {
    const artifactRow = one<{
      id: string
      size: number
      content_type: string
      filename: string
    }>(deps.db, 'SELECT * FROM artifacts WHERE id = @id', { id: row.artifact_id })
    if (artifactRow !== undefined) {
      artifact = {
        id: artifactRow.id,
        url: artifactUrl(deps.config, artifactRow.id, artifactRow.filename),
        filename: artifactRow.filename,
        contentType: artifactRow.content_type,
        size: artifactRow.size,
      }
    }
  }
  return { run: row, steps, artifact }
}
