/** API 层错误：带 HTTP 状态码，由 Fastify 统一转换成 JSON。 */
export class ApiError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.name = 'ApiError'
    this.statusCode = statusCode
    this.code = code
  }
}

export function badRequest(message: string): ApiError {
  return new ApiError(400, 'BAD_REQUEST', message)
}

export function unauthorized(message: string): ApiError {
  return new ApiError(401, 'UNAUTHORIZED', message)
}

export function forbidden(message: string): ApiError {
  return new ApiError(403, 'FORBIDDEN', message)
}

export function notFound(message: string): ApiError {
  return new ApiError(404, 'NOT_FOUND', message)
}

export function conflict(message: string): ApiError {
  return new ApiError(409, 'CONFLICT', message)
}
