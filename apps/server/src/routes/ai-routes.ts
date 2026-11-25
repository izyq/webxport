import type { FastifyInstance } from 'fastify'
import { badRequest } from '../api-errors.js'
import { requireSession } from '../auth.js'
import type { RouteDeps } from '../route-deps.js'
import { parseBody } from '../validate.js'
import { aiTest } from '../ai/client.js'
import {
  aiSettingsInputSchema,
  readAiSettings,
  saveAiSettings,
} from '../ai/settings.js'

const AI_PRESETS = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    requiresKey: true,
  },
  {
    id: 'openai',
    label: 'OpenAI 兼容',
    baseUrl: '',
    model: '',
    requiresKey: false,
  },
  {
    id: 'local',
    label: '本地模型',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: '',
    requiresKey: false,
  },
]

export function registerAiRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get('/api/settings/ai', async (request) => {
    requireSession(request.auth)
    const settings = readAiSettings(deps.db, deps.config)
    return { settings: settings.publicSettings, presets: AI_PRESETS }
  })

  app.put('/api/settings/ai', async (request) => {
    requireSession(request.auth)
    const body = parseBody(aiSettingsInputSchema, request.body)
    const settings = saveAiSettings(deps.db, deps.config, body)
    return { settings }
  })

  app.post('/api/settings/ai/test', async (request) => {
    requireSession(request.auth)
    const settings = readAiSettings(deps.db, deps.config)
    if (
      settings.publicSettings.provider !== 'local' &&
      (settings.credentials.apiKey === null || settings.credentials.apiKey === '')
    ) {
      throw badRequest('请先保存 API Key 再测试连接')
    }
    const reply = await aiTest(settings.credentials)
    return { ok: true, message: reply.trim().slice(0, 200) }
  })
}
