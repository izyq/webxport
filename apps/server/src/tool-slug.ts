import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { one, type Db } from './db.js'

const MAX_TOOL_SLUG_LENGTH = 128

export const toolSlugSchema = z
  .string()
  .min(1, '工具标识不能为空')
  .max(MAX_TOOL_SLUG_LENGTH, `工具标识最多 ${MAX_TOOL_SLUG_LENGTH} 个字符`)
  .regex(
    /^[A-Za-z0-9_.-]*$/,
    '工具标识只能包含英文字母、数字、下划线（_）、连字符（-）和点号（.）',
  )

export function deriveSlug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (base.length === 0) {
    return `tool_${randomUUID().replace(/-/g, '').slice(0, 8)}`
  }
  const slug = /^[a-z]/.test(base) ? base : `tool_${base}`
  return slug.slice(0, 50)
}

export function uniqueSlug(db: Db, desired: string): string {
  let candidate = desired
  let index = 2
  while (
    one<{ id: string }>(db, 'SELECT id FROM tools WHERE slug = @slug', { slug: candidate }) !==
    undefined
  ) {
    const suffix = `_${index}`
    candidate = `${desired.slice(0, MAX_TOOL_SLUG_LENGTH - suffix.length)}${suffix}`
    index += 1
  }
  return candidate
}
