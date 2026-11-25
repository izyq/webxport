import { z } from 'zod'
import { badRequest } from '../api-errors.js'
import type { ServerConfig } from '../config.js'
import { decryptString, encryptString } from '../crypto.js'
import { one, run, type AiSettingsRow, type Db } from '../db.js'
import type { AiCredentials } from './client.js'

export const AI_PROVIDERS = ['deepseek', 'openai', 'local'] as const
export type AiProvider = (typeof AI_PROVIDERS)[number]

export interface PublicAiSettings {
  readonly provider: AiProvider
  readonly baseUrl: string
  readonly model: string
  readonly hasKey: boolean
  readonly updatedAt: number | null
}

export interface AiSettingsInput {
  readonly provider: AiProvider
  readonly baseUrl: string
  readonly model: string
  readonly apiKey?: string
}

const DEFAULTS = {
  provider: 'deepseek' as AiProvider,
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
}

export const aiSettingsInputSchema = z
  .object({
    provider: z.enum(AI_PROVIDERS),
    baseUrl: z.string().min(1).max(500),
    model: z.string().min(1).max(200),
    apiKey: z.string().max(2000).optional(),
  })
  .strict()

function validateBaseUrl(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw badRequest('AI 服务地址不是合法 URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('AI 服务地址只支持 http/https')
  }
  return raw.trim().replace(/\/+$/, '')
}

export function readAiSettings(
  db: Db,
  config: ServerConfig,
): { publicSettings: PublicAiSettings; credentials: AiCredentials; configured: boolean } {
  const row = one<AiSettingsRow>(db, "SELECT * FROM ai_settings WHERE id = 'workspace'", {})
  if (row === undefined) {
    return {
      publicSettings: {
        provider: DEFAULTS.provider,
        baseUrl: DEFAULTS.baseUrl,
        model: DEFAULTS.model,
        hasKey: false,
        updatedAt: null,
      },
      credentials: {
        provider: DEFAULTS.provider,
        baseUrl: DEFAULTS.baseUrl,
        model: DEFAULTS.model,
        apiKey: null,
      },
      configured: false,
    }
  }
  const apiKey =
    row.api_key_ciphertext === ''
      ? null
      : decryptString(row.api_key_ciphertext, config.masterKey)
  const provider = AI_PROVIDERS.includes(row.provider as AiProvider)
    ? (row.provider as AiProvider)
    : 'openai'
  return {
    publicSettings: {
      provider,
      baseUrl: row.base_url,
      model: row.model,
      hasKey: row.api_key_ciphertext !== '',
      updatedAt: row.updated_at,
    },
    credentials: { provider, baseUrl: row.base_url, model: row.model, apiKey },
    configured: true,
  }
}

/** 录制分析与脚本生成使用同一套 AI 配置校验。 */
export function requireAiCredentials(db: Db, config: ServerConfig): AiCredentials {
  const { publicSettings, credentials } = readAiSettings(db, config)
  if (publicSettings.baseUrl.trim() === '' || publicSettings.model.trim() === '') {
    throw badRequest('请先在 AI 设置里填写服务地址和模型')
  }
  if (publicSettings.provider !== 'local' && (credentials.apiKey === null || credentials.apiKey === '')) {
    throw badRequest('请先在 AI 设置里填写 API Key')
  }
  return credentials
}

export function saveAiSettings(
  db: Db,
  config: ServerConfig,
  input: AiSettingsInput,
): PublicAiSettings {
  const existing = one<AiSettingsRow>(
    db,
    "SELECT * FROM ai_settings WHERE id = 'workspace'",
    {},
  )
  const baseUrl = validateBaseUrl(input.baseUrl)
  const ciphertext =
    input.apiKey === undefined
      ? (existing?.api_key_ciphertext ?? '')
      : input.apiKey === ''
        ? ''
        : encryptString(input.apiKey, config.masterKey)
  const now = Date.now()
  run(
    db,
    `INSERT INTO ai_settings (id, provider, base_url, model, api_key_ciphertext, updated_at)
     VALUES ('workspace', @provider, @baseUrl, @model, @apiKey, @now)
     ON CONFLICT(id) DO UPDATE SET
       provider = excluded.provider,
       base_url = excluded.base_url,
       model = excluded.model,
       api_key_ciphertext = excluded.api_key_ciphertext,
       updated_at = excluded.updated_at`,
    {
      provider: input.provider,
      baseUrl,
      model: input.model.trim(),
      apiKey: ciphertext,
      now,
    },
  )
  return {
    provider: input.provider,
    baseUrl,
    model: input.model.trim(),
    hasKey: ciphertext !== '',
    updatedAt: now,
  }
}
