import type { z } from 'zod'
import { badRequest } from './api-errors.js'

/** 用 zod 校验请求体，失败时返回可直接展示的字段级错误。 */
export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body)
  if (!result.success) {
    const message = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(body)'}: ${issue.message}`)
      .join('；')
    throw badRequest(message)
  }
  return result.data
}

export function parseQuery<T>(schema: z.ZodType<T>, query: unknown): T {
  const result = schema.safeParse(query)
  if (!result.success) {
    const message = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(query)'}: ${issue.message}`)
      .join('；')
    throw badRequest(message)
  }
  return result.data
}
