import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { hashPassword } from './crypto.js'
import type { ServerConfig } from './config.js'

export type Db = Database.Database

export interface UserRow {
  id: string
  email: string
  password_hash: string
  created_at: number
}

export interface SessionRow {
  id: string
  user_id: string
  token_hash: string
  expires_at: number
  created_at: number
}

export interface ApiKeyRow {
  id: string
  user_id: string
  name: string
  key_hash: string
  prefix: string
  scopes: string
  last_used_at: number | null
  created_at: number
  revoked_at: number | null
}

export interface DeviceRow {
  id: string
  user_id: string
  name: string
  token_hash: string
  created_at: number
  last_seen_at: number | null
}

export interface PairingTokenRow {
  id: string
  user_id: string
  token_hash: string
  expires_at: number
  used_at: number | null
  created_at: number
}

export interface EnvironmentRow {
  id: string
  user_id: string
  name: string
  start_url: string
  api_segment: string | null
  created_at: number
  updated_at: number
}

export interface EnvVarRow {
  id: string
  environment_id: string
  name: string
  value_ciphertext: string
  hint: string
  updated_at: number
}

export interface RecordingRow {
  id: string
  environment_id: string
  user_id: string
  name: string
  status: string
  observed_origins: string
  created_at: number
  stopped_at: number | null
}

export interface ExchangeRow {
  id: string
  recording_id: string
  seq: number
  type: string
  method: string
  url: string
  request_headers: string
  request_body_blob: string | null
  request_body_size: number
  request_body_truncated: number
  request_content_type: string | null
  status: number | null
  response_headers: string
  response_body_blob: string | null
  response_body_size: number
  response_body_truncated: number
  response_content_type: string | null
  started_at: number
  duration_ms: number | null
}

export interface ToolRow {
  id: string
  user_id: string
  environment_id: string
  slug: string
  api_segment: string | null
  name: string
  description: string
  status: string
  draft_spec: string | null
  current_version_id: string | null
  created_at: number
  updated_at: number
}

export interface ToolVersionRow {
  id: string
  tool_id: string
  version: number
  spec: string
  created_at: number
}

export interface RunRow {
  id: string
  tool_id: string
  tool_version_id: string | null
  user_id: string
  trigger: string
  api_key_id: string | null
  inputs: string
  status: string
  output_kind: string | null
  output_json: string | null
  artifact_id: string | null
  error_code: string | null
  error_message: string | null
  started_at: number
  finished_at: number | null
}

export interface RunStepRow {
  id: string
  run_id: string
  seq: number
  step_id: string
  kind: string
  method: string | null
  url: string | null
  status: number | null
  duration_ms: number | null
  response_bytes: number | null
  extracted: string | null
  error: string | null
}

export interface AiSettingsRow {
  id: string
  provider: string
  base_url: string
  model: string
  api_key_ciphertext: string
  updated_at: number
}

export interface AnalysisSessionRow {
  id: string
  user_id: string
  recording_id: string
  environment_id: string
  status: string
  provider: string
  model: string
  digest: string
  plan: string | null
  questions: string
  answers: string
  spec: string | null
  warnings: string
  tool_id: string | null
  error: string | null
  created_at: number
  updated_at: number
}

export interface ArtifactRow {
  id: string
  sha256: string
  size: number
  content_type: string
  filename: string
  created_at: number
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  scopes TEXT NOT NULL,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS desktop_devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER
);

CREATE TABLE IF NOT EXISTS pairing_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS environments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  start_url TEXT NOT NULL,
  api_segment TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS env_vars (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  value_ciphertext TEXT NOT NULL,
  hint TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  UNIQUE(environment_id, name)
);

CREATE TABLE IF NOT EXISTS recordings (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  observed_origins TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  stopped_at INTEGER
);

CREATE TABLE IF NOT EXISTS exchanges (
  id TEXT PRIMARY KEY,
  recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  method TEXT NOT NULL,
  url TEXT NOT NULL,
  request_headers TEXT NOT NULL,
  request_body_blob TEXT,
  request_body_size INTEGER NOT NULL DEFAULT 0,
  request_body_truncated INTEGER NOT NULL DEFAULT 0,
  request_content_type TEXT,
  status INTEGER,
  response_headers TEXT NOT NULL DEFAULT '[]',
  response_body_blob TEXT,
  response_body_size INTEGER NOT NULL DEFAULT 0,
  response_body_truncated INTEGER NOT NULL DEFAULT 0,
  response_content_type TEXT,
  started_at INTEGER NOT NULL,
  duration_ms INTEGER,
  UNIQUE(recording_id, seq)
);

CREATE TABLE IF NOT EXISTS tools (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  slug TEXT NOT NULL UNIQUE,
  api_segment TEXT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  draft_spec TEXT,
  current_version_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_versions (
  id TEXT PRIMARY KEY,
  tool_id TEXT NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  spec TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(tool_id, version)
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  tool_id TEXT NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  tool_version_id TEXT,
  user_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  api_key_id TEXT,
  inputs TEXT NOT NULL,
  status TEXT NOT NULL,
  output_kind TEXT,
  output_json TEXT,
  artifact_id TEXT,
  error_code TEXT,
  error_message TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);

CREATE TABLE IF NOT EXISTS run_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  step_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  method TEXT,
  url TEXT,
  status INTEGER,
  duration_ms INTEGER,
  response_bytes INTEGER,
  extracted TEXT,
  error TEXT
);

CREATE TABLE IF NOT EXISTS ai_settings (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  base_url TEXT NOT NULL,
  model TEXT NOT NULL,
  api_key_ciphertext TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS analysis_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
  environment_id TEXT NOT NULL,
  status TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  digest TEXT NOT NULL,
  plan TEXT,
  questions TEXT NOT NULL DEFAULT '[]',
  answers TEXT NOT NULL DEFAULT '{}',
  spec TEXT,
  warnings TEXT NOT NULL DEFAULT '[]',
  tool_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  filename TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS import_records (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_sessions_hash ON sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
CREATE INDEX IF NOT EXISTS idx_devices_hash ON desktop_devices(token_hash);
CREATE INDEX IF NOT EXISTS idx_env_vars_env ON env_vars(environment_id);
CREATE INDEX IF NOT EXISTS idx_recordings_env ON recordings(environment_id);
CREATE INDEX IF NOT EXISTS idx_exchanges_recording ON exchanges(recording_id, seq);
CREATE INDEX IF NOT EXISTS idx_tools_user ON tools(user_id);
CREATE INDEX IF NOT EXISTS idx_tool_versions_tool ON tool_versions(tool_id);
CREATE INDEX IF NOT EXISTS idx_runs_tool ON runs(tool_id, started_at);
CREATE INDEX IF NOT EXISTS idx_runs_user ON runs(user_id, started_at);
CREATE INDEX IF NOT EXISTS idx_run_steps_run ON run_steps(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_analysis_recording ON analysis_sessions(recording_id, created_at);
CREATE INDEX IF NOT EXISTS idx_analysis_user ON analysis_sessions(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_import_records_user ON import_records(user_id, created_at);

PRAGMA user_version = 4;
`

/** 判断 SQLite 唯一约束错误是否命中指定字段，用于把并发冲突转成可读的 409。 */
export function isUniqueConstraintError(
  error: unknown,
  table: string,
  columns: readonly string[],
): boolean {
  if (!(error instanceof Error)) return false
  const fields = columns.map((column) => `${table}.${column}`).join(', ')
  return error.message.includes(`UNIQUE constraint failed: ${fields}`)
}

/** 迁移旧数据时修复重复路径段，保证可以建立唯一索引；每组保留最早的记录。 */
function repairDuplicateApiSegments(db: Db): void {
  const environmentDuplicates = db
    .prepare(
      `SELECT user_id, api_segment FROM environments
       WHERE api_segment IS NOT NULL AND api_segment != ''
       GROUP BY user_id, api_segment HAVING COUNT(*) > 1`,
    )
    .all() as { user_id: string; api_segment: string }[]
  for (const duplicate of environmentDuplicates) {
    const rows = db
      .prepare(
        `SELECT id FROM environments
         WHERE user_id = @userId AND api_segment = @segment
         ORDER BY created_at, id`,
      )
      .all({ userId: duplicate.user_id, segment: duplicate.api_segment }) as { id: string }[]
    for (const row of rows.slice(1)) {
      let index = 2
      let candidate = ''
      while (candidate === '') {
        const suffix = String(index)
        const next = `${duplicate.api_segment.slice(0, 48 - suffix.length)}${suffix}`
        const taken = db
          .prepare(
            'SELECT id FROM environments WHERE user_id = @userId AND api_segment = @segment',
          )
          .get({ userId: duplicate.user_id, segment: next })
        if (taken === undefined) candidate = next
        else index += 1
      }
      db.prepare('UPDATE environments SET api_segment = @segment WHERE id = @id').run({
        id: row.id,
        segment: candidate,
      })
    }
  }

  const toolDuplicates = db
    .prepare(
      `SELECT environment_id, api_segment FROM tools
       WHERE api_segment IS NOT NULL AND api_segment != ''
       GROUP BY environment_id, api_segment HAVING COUNT(*) > 1`,
    )
    .all() as { environment_id: string; api_segment: string }[]
  for (const duplicate of toolDuplicates) {
    const rows = db
      .prepare(
        `SELECT id FROM tools
         WHERE environment_id = @environmentId AND api_segment = @segment
         ORDER BY created_at, id`,
      )
      .all({
        environmentId: duplicate.environment_id,
        segment: duplicate.api_segment,
      }) as { id: string }[]
    for (const row of rows.slice(1)) {
      let index = 2
      let candidate = ''
      while (candidate === '') {
        const suffix = `_${index}`
        const next = `${duplicate.api_segment.slice(0, 128 - suffix.length)}${suffix}`
        const taken = db
          .prepare(
            'SELECT id FROM tools WHERE environment_id = @environmentId AND api_segment = @segment',
          )
          .get({ environmentId: duplicate.environment_id, segment: next })
        if (taken === undefined) candidate = next
        else index += 1
      }
      db.prepare('UPDATE tools SET api_segment = @segment WHERE id = @id').run({
        id: row.id,
        segment: candidate,
      })
    }
  }
}

/** 旧库补列并建立唯一索引：正式 API 路径段不能重复映射到多个环境或工具。 */
function ensureApiSegmentColumns(db: Db): void {
  const environments = db.prepare('PRAGMA table_info(environments)').all() as { name: string }[]
  if (!environments.some((column) => column.name === 'api_segment')) {
    db.exec('ALTER TABLE environments ADD COLUMN api_segment TEXT')
  }
  const tools = db.prepare('PRAGMA table_info(tools)').all() as { name: string }[]
  if (!tools.some((column) => column.name === 'api_segment')) {
    db.exec('ALTER TABLE tools ADD COLUMN api_segment TEXT')
  }
  repairDuplicateApiSegments(db)
  db.exec(`
    DROP INDEX IF EXISTS idx_environments_user_api;
    DROP INDEX IF EXISTS idx_tools_env_api;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_environments_user_api ON environments(user_id, api_segment);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_tools_env_api ON tools(environment_id, api_segment);
  `)
}

/** 旧版本环境表存有出口白名单和私网开关，取消限制后移除这两列。 */
function dropLegacyEnvironmentColumns(db: Db): void {
  const columns = db.prepare('PRAGMA table_info(environments)').all() as { name: string }[]
  for (const name of ['allowed_origins', 'allow_private_network']) {
    if (columns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE environments DROP COLUMN ${name}`)
    }
  }
}

export function openDatabase(file: string): Db {
  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  db.exec(SCHEMA)
  dropLegacyEnvironmentColumns(db)
  ensureApiSegmentColumns(db)
  return db
}

export function one<Row>(
  db: Db,
  sql: string,
  params: Record<string, unknown>,
): Row | undefined {
  return db.prepare<Record<string, unknown>, Row>(sql).get(params) as Row | undefined
}

export function many<Row>(
  db: Db,
  sql: string,
  params: Record<string, unknown>,
): Row[] {
  return db.prepare<Record<string, unknown>, Row>(sql).all(params) as Row[]
}

export function run(db: Db, sql: string, params: Record<string, unknown>): Database.RunResult {
  return db.prepare<Record<string, unknown>>(sql).run(params)
}

export interface BootstrapResult {
  readonly email: string
  readonly generatedPassword: string | null
}

/**
 * 首次启动创建管理员。未提供初始密码时生成一个并返回，由启动日志打印一次。
 * 已有用户时不做任何事。
 */
export function ensureAdmin(db: Db, config: ServerConfig): BootstrapResult | null {
  const count = one<{ count: number }>(db, 'SELECT COUNT(*) AS count FROM users', {})
  if ((count?.count ?? 0) > 0) return null

  const email = config.adminEmail ?? 'admin@webxport.local'
  const generatedPassword =
    config.adminPassword ?? `wx_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const now = Date.now()
  run(
    db,
    'INSERT INTO users (id, email, password_hash, created_at) VALUES (@id, @email, @passwordHash, @createdAt)',
    {
      id: randomUUID(),
      email,
      passwordHash: hashPassword(generatedPassword),
      createdAt: now,
    },
  )
  return {
    email,
    generatedPassword: config.adminPassword === null ? generatedPassword : null,
  }
}
