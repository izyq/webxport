import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { app, safeStorage } from 'electron'

export interface AppConfig {
  readonly serverUrl: string | null
  readonly deviceToken: string | null
  readonly deviceName: string | null
}

function configPath(): string {
  return path.join(app.getPath('userData'), 'config.json')
}

function decryptToken(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(value, 'base64'))
    }
    return value
  } catch {
    return null
  }
}

export function readConfig(): AppConfig {
  const file = configPath()
  if (!existsSync(file)) {
    return { serverUrl: null, deviceToken: null, deviceName: null }
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    return {
      serverUrl: typeof raw.serverUrl === 'string' ? raw.serverUrl : null,
      deviceToken: decryptToken(raw.deviceToken),
      deviceName: typeof raw.deviceName === 'string' ? raw.deviceName : null,
    }
  } catch {
    return { serverUrl: null, deviceToken: null, deviceName: null }
  }
}

export function writeConfig(config: AppConfig): void {
  const file = configPath()
  mkdirSync(path.dirname(file), { recursive: true })
  const token =
    config.deviceToken === null
      ? null
      : safeStorage.isEncryptionAvailable()
        ? safeStorage.encryptString(config.deviceToken).toString('base64')
        : config.deviceToken
  writeFileSync(
    file,
    JSON.stringify(
      { serverUrl: config.serverUrl, deviceToken: token, deviceName: config.deviceName },
      null,
      2,
    ),
    { mode: 0o600 },
  )
  chmodSync(file, 0o600)
}

/** 只接受 http/https，并统一成 origin，避免用户带多余路径。 */
export function normalizeServerUrl(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new Error('服务器地址不是合法 URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('服务器地址只支持 http/https')
  }
  return parsed.origin
}
