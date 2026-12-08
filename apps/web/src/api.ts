export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly issues: string[] | null

  constructor(status: number, code: string, message: string, issues: string[] | null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.issues = issues
  }
}

interface ErrorPayload {
  error?: { code?: unknown; message?: unknown; issues?: unknown }
}

function toErrorPayload(value: unknown): ErrorPayload {
  if (value === null || typeof value !== 'object') return {}
  return value as ErrorPayload
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

async function parsePayload(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text === '') return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return { error: { code: 'NON_JSON', message: text.slice(0, 500) } }
  }
}

/** 统一解析错误响应；401 时通知应用回到登录页。 */
function throwResponseError(pathname: string, response: Response, payload: unknown): never {
  const parsed = toErrorPayload(payload).error
  const message =
    typeof parsed?.message === 'string' ? parsed.message : `请求失败（HTTP ${response.status}）`
  const code = typeof parsed?.code === 'string' ? parsed.code : 'REQUEST_FAILED'
  const issues = Array.isArray(parsed?.issues)
    ? parsed.issues.filter((issue): issue is string => typeof issue === 'string')
    : null
  if (response.status === 401 && pathname !== '/api/auth/login') {
    window.dispatchEvent(new Event('webxport:unauthorized'))
  }
  throw new ApiError(response.status, code, message, issues)
}

/** 统一 API 调用；401 时通知应用回到登录页。 */
export async function apiRequest<T>(pathname: string, method: string, body: unknown): Promise<T> {
  const response = await fetch(pathname, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const payload = await parsePayload(response)
  if (!response.ok) throwResponseError(pathname, response, payload)
  return payload as T
}

/** 下载工具包；错误响应仍按 JSON 解析，成功响应按附件保存到本地。 */
export async function downloadToolBundle(
  environmentId: string,
  toolIds: readonly string[],
): Promise<void> {
  const pathname = '/api/tool-bundles/export'
  const response = await fetch(pathname, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ environmentId, toolIds }),
  })
  if (!response.ok) throwResponseError(pathname, response, await parsePayload(response))
  const disposition = response.headers.get('content-disposition') ?? ''
  const match = /filename="([^"]+\.webxport\.json)"$/.exec(disposition)
  if (match === null || match[1] === undefined) {
    throw new ApiError(500, 'EXPORT_FILENAME_MISSING', '导出响应缺少安全的文件名', null)
  }
  const url = URL.createObjectURL(await response.blob())
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = match[1]
    anchor.rel = 'noopener'
    anchor.click()
  } finally {
    URL.revokeObjectURL(url)
  }
}

export function messageOf(error: unknown): string {
  if (error instanceof ApiError && error.issues !== null && error.issues.length > 0) {
    return `${error.message}：${error.issues.join('；')}`
  }
  return errorMessageOf(error)
}

export function formatTime(value: number | null): string {
  if (value === null) return '—'
  return new Date(value).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 去掉协议和 origin，保留路径；不能用 URL API，否则会编码掉模板里的 {{ }}。 */
export function shortPath(url: string): string {
  const stripped = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '')
  return stripped === '' ? '/' : stripped
}
