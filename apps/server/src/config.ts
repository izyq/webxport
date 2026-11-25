import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface ServerConfig {
  readonly host: string
  readonly port: number
  readonly dataDir: string
  readonly publicUrl: string
  readonly masterKey: Buffer
  readonly adminEmail: string | null
  readonly adminPassword: string | null
  readonly recordingRetentionDays: number
  readonly runRetentionDays: number
  readonly webDistDir: string | null
}

export interface ConfigInput {
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 8787
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`WEBXPORT_PORT 不是合法端口：${raw}`)
  }
  return port
}

function parseDays(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const days = Number(raw)
  if (!Number.isInteger(days) || days <= 0) {
    throw new Error(`保留天数必须是正整数：${raw}`)
  }
  return days
}

function loadMasterKey(dataDir: string, env: NodeJS.ProcessEnv): Buffer {
  const fromEnv = env.WEBXPORT_MASTER_KEY
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    const key = Buffer.from(fromEnv, 'base64')
    if (key.length !== 32) {
      throw new Error('WEBXPORT_MASTER_KEY 必须是 32 字节的 base64 字符串')
    }
    return key
  }
  const keyPath = path.join(dataDir, 'master.key')
  if (existsSync(keyPath)) {
    const key = Buffer.from(readFileSync(keyPath, 'utf8').trim(), 'base64')
    if (key.length !== 32) {
      throw new Error(`主密钥文件不合法：${keyPath}`)
    }
    return key
  }
  const key = randomBytes(32)
  writeFileSync(keyPath, key.toString('base64'), { mode: 0o600 })
  return key
}

/** 从环境变量读取服务配置；首次启动会自动生成主密钥。 */
export function loadConfig(input: ConfigInput): ServerConfig {
  const { env, cwd } = input
  const dataDir = path.resolve(cwd, env.WEBXPORT_DATA_DIR ?? 'data')
  mkdirSync(dataDir, { recursive: true })
  const host = env.WEBXPORT_HOST ?? '127.0.0.1'
  const port = parsePort(env.WEBXPORT_PORT)
  const publicUrl = (env.WEBXPORT_PUBLIC_URL ?? `http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`).replace(/\/+$/, '')

  const adminEmail = env.WEBXPORT_ADMIN_EMAIL?.trim() || null
  const adminPassword = env.WEBXPORT_ADMIN_PASSWORD || null
  if ((adminEmail === null) !== (adminPassword === null)) {
    throw new Error('WEBXPORT_ADMIN_EMAIL 和 WEBXPORT_ADMIN_PASSWORD 必须同时设置')
  }

  const webDistDir =
    env.WEBXPORT_WEB_DIST === undefined
      ? path.resolve(fileURLToPath(new URL('../../../apps/web/dist', import.meta.url)))
      : path.resolve(cwd, env.WEBXPORT_WEB_DIST)

  return {
    host,
    port,
    dataDir,
    publicUrl,
    masterKey: loadMasterKey(dataDir, env),
    adminEmail,
    adminPassword,
    recordingRetentionDays: parseDays(env.WEBXPORT_RECORDING_RETENTION_DAYS, 30),
    runRetentionDays: parseDays(env.WEBXPORT_RUN_RETENTION_DAYS, 90),
    webDistDir: existsSync(path.join(webDistDir, 'index.html')) ? webDistDir : null,
  }
}
