import { ApiError } from '../api-errors.js'

export interface AiCredentials {
  readonly provider: string
  readonly baseUrl: string
  readonly model: string
  readonly apiKey: string | null
}

export interface AiMessage {
  readonly role: 'system' | 'user' | 'assistant'
  readonly content: string
}

interface ChatResponse {
  choices?: { message?: { content?: unknown } }[]
  error?: { message?: unknown }
}

function completionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (trimmed === '') throw new ApiError(400, 'AI_CONFIG_INVALID', 'AI 服务地址不能为空')
  if (trimmed.endsWith('/chat/completions')) return trimmed
  return `${trimmed}/chat/completions`
}

async function postChat(
  credentials: AiCredentials,
  messages: readonly AiMessage[],
  useJsonFormat: boolean,
  timeoutMs: number,
): Promise<string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (credentials.apiKey !== null && credentials.apiKey !== '') {
    headers.Authorization = `Bearer ${credentials.apiKey}`
  }
  const payload = {
    model: credentials.model,
    messages,
    temperature: 0.2,
    ...(useJsonFormat ? { response_format: { type: 'json_object' } } : {}),
  }
  let response: Response
  try {
    response = await fetch(completionsUrl(credentials.baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new ApiError(
      502,
      'AI_NETWORK_ERROR',
      `无法连接 AI 服务 ${credentials.baseUrl}：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const text = await response.text()
  if (!response.ok) {
    const code =
      useJsonFormat && (response.status === 400 || response.status === 422)
        ? 'AI_FORMAT_UNSUPPORTED'
        : 'AI_REQUEST_FAILED'
    throw new ApiError(
      502,
      code,
      `AI 服务返回 HTTP ${response.status}：${text.slice(0, 600)}`,
    )
  }
  let parsed: ChatResponse
  try {
    parsed = JSON.parse(text) as ChatResponse
  } catch {
    throw new ApiError(502, 'AI_BAD_RESPONSE', `AI 服务返回的不是 JSON：${text.slice(0, 400)}`)
  }
  const rawContent = parsed.choices?.[0]?.message?.content
  const content = Array.isArray(rawContent)
    ? rawContent
        .filter(
          (part): part is { type: string; text: string } =>
            part !== null &&
            typeof part === 'object' &&
            (part as { type?: unknown }).type === 'text' &&
            typeof (part as { text?: unknown }).text === 'string',
        )
        .map((part) => part.text)
        .join('')
    : typeof rawContent === 'string'
      ? rawContent
      : ''
  if (content.trim() === '') {
    const detail =
      typeof parsed.error?.message === 'string' ? parsed.error.message : text.slice(0, 400)
    throw new ApiError(502, 'AI_EMPTY_RESPONSE', `AI 没有返回内容：${detail}`)
  }
  return content
}

/** 调用 OpenAI 兼容的 /chat/completions，失败时抛出带服务端响应的 ApiError。 */
export async function aiChat(
  credentials: AiCredentials,
  messages: readonly AiMessage[],
  timeoutMs: number,
): Promise<string> {
  try {
    return await postChat(credentials, messages, true, timeoutMs)
  } catch (error) {
    if (error instanceof ApiError && error.code === 'AI_FORMAT_UNSUPPORTED') {
      // 一些本地模型不支持 response_format，去掉后重试一次
      return await postChat(credentials, messages, false, timeoutMs)
    }
    throw error
  }
}

export async function aiTest(credentials: AiCredentials): Promise<string> {
  return await postChat(
    credentials,
    [
      {
        role: 'user',
        content: '只回复两个字：正常',
      },
    ],
    false,
    60_000,
  )
}

/** 从模型输出中提取 JSON 对象，容忍 markdown 代码块和前后说明文字。 */
export function parseAiJson(text: string): unknown {
  const trimmed = text.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced?.[1]?.trim() ?? trimmed
  try {
    return JSON.parse(candidate) as unknown
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start >= 0 && end > start) {
      const slice = candidate.slice(start, end + 1)
      try {
        return JSON.parse(slice) as unknown
      } catch {
        // 继续抛出更清晰的错误
      }
    }
    throw new ApiError(
      502,
      'AI_BAD_JSON',
      `AI 返回的内容不是合法 JSON：${candidate.slice(0, 500)}`,
    )
  }
}
