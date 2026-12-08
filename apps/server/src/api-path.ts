import { pinyin } from 'pinyin-pro'
import { z } from 'zod'
import { conflict } from './api-errors.js'
import { many, one, run, type Db, type EnvironmentRow, type ToolRow } from './db.js'
import { deriveSlug } from './tool-slug.js'

/** 与现有静态 API 首段冲突的环境段；正式 API 是 /api/{环境段}/{工具段}。 */
const RESERVED_ENVIRONMENT_SEGMENTS = new Set([
  'api',
  'analysis',
  'artifacts',
  'auth',
  'desktop',
  'environments',
  'exchanges',
  'health',
  'keys',
  'mcp',
  'recordings',
  'runs',
  'settings',
  'tool-bundles',
  'tools',
])

const MAX_ENVIRONMENT_SEGMENT_LENGTH = 48
const MAX_TOOL_SEGMENT_LENGTH = 128
const SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

/** 环境段固定由环境名生成，只允许小写字母和数字。 */
const ENVIRONMENT_SEGMENT_PATTERN = /^[a-z][a-z0-9]*$/

export const apiSegmentSchema = z
  .string()
  .min(1, '工具段不能为空')
  .max(MAX_TOOL_SEGMENT_LENGTH, `工具段最多 ${MAX_TOOL_SEGMENT_LENGTH} 个字符`)
  .regex(
    SEGMENT_PATTERN,
    '工具段只能包含英文字母、数字、下划线（_）、连字符（-）和点号（.），且必须以字母或数字开头',
  )

/** 中文转无声调连写拼音，例如「测试 ERP」→ ceshierp。 */
export function deriveEnvironmentSegment(name: string): string {
  const ascii = pinyin(name, { toneType: 'none' })
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, MAX_ENVIRONMENT_SEGMENT_LENGTH)
  if (ascii === '') return 'env'
  return ENVIRONMENT_SEGMENT_PATTERN.test(ascii) ? ascii : `env${ascii}`
}

function segmentTakenByEnvironment(db: Db, userId: string, segment: string): boolean {
  return (
    one<{ id: string }>(
      db,
      'SELECT id FROM environments WHERE user_id = @userId AND api_segment = @segment',
      { userId, segment },
    ) !== undefined
  )
}

/** 环境段按用户唯一；重名或命中保留段时追加数字。 */
export function uniqueEnvironmentSegment(db: Db, userId: string, desired: string): string {
  let candidate = desired
  let index = 2
  while (
    RESERVED_ENVIRONMENT_SEGMENTS.has(candidate) ||
    segmentTakenByEnvironment(db, userId, candidate)
  ) {
    const suffix = String(index)
    candidate = `${desired.slice(0, MAX_ENVIRONMENT_SEGMENT_LENGTH - suffix.length)}${suffix}`
    index += 1
  }
  return candidate
}

export function createEnvironmentSegment(db: Db, userId: string, name: string): string {
  return uniqueEnvironmentSegment(db, userId, deriveEnvironmentSegment(name))
}

/** 工具段默认沿用工具标识；标识不适合做路径时退回按名称生成。 */
export function deriveToolSegment(slug: string, name: string): string {
  const candidate = slug.trim()
  if (candidate !== '' && SEGMENT_PATTERN.test(candidate)) return candidate
  return deriveSlug(name)
}

function toolWithSegment(
  db: Db,
  environmentId: string,
  segment: string,
  excludeToolId: string | null,
): ToolRow | undefined {
  return one<ToolRow>(
    db,
    `SELECT * FROM tools
     WHERE environment_id = @environmentId AND api_segment = @segment
       AND (@excludeToolId IS NULL OR id != @excludeToolId)
     LIMIT 1`,
    { environmentId, segment, excludeToolId },
  )
}

/** 自动生成工具段时在同一环境内去重。 */
export function uniqueToolSegment(
  db: Db,
  environmentId: string,
  desired: string,
  excludeToolId: string | null,
): string {
  let candidate = desired
  let index = 2
  while (toolWithSegment(db, environmentId, candidate, excludeToolId) !== undefined) {
    const suffix = `_${index}`
    candidate = `${desired.slice(0, MAX_TOOL_SEGMENT_LENGTH - suffix.length)}${suffix}`
    index += 1
  }
  return candidate
}

/** 用户手动指定工具段时，冲突要给出具体路径和占用工具。 */
export function assertToolSegmentAvailable(
  db: Db,
  environment: EnvironmentRow,
  segment: string,
  excludeToolId: string | null,
): void {
  const taken = toolWithSegment(db, environment.id, segment, excludeToolId)
  if (taken === undefined) return
  const environmentSegment = environment.api_segment ?? ''
  throw conflict(
    `工具段「${segment}」与同环境中的工具「${taken.name}」冲突，正式 API 路径 /api/${environmentSegment}/${segment} 已被占用`,
  )
}

/** 为历史环境、历史工具补齐路径段；已发布工具的端点据此固定。 */
export function ensureApiSegments(db: Db): void {
  const environments = many<EnvironmentRow>(
    db,
    "SELECT * FROM environments WHERE api_segment IS NULL OR api_segment = ''",
    {},
  )
  for (const environment of environments) {
    const segment = createEnvironmentSegment(db, environment.user_id, environment.name)
    run(db, 'UPDATE environments SET api_segment = @segment WHERE id = @id', {
      id: environment.id,
      segment,
    })
  }

  const tools = many<ToolRow>(
    db,
    "SELECT * FROM tools WHERE api_segment IS NULL OR api_segment = ''",
    {},
  )
  for (const tool of tools) {
    const environment = one<EnvironmentRow>(
      db,
      'SELECT * FROM environments WHERE id = @id',
      { id: tool.environment_id },
    )
    if (environment === undefined) continue
    const desired = deriveToolSegment(tool.slug, tool.name)
    const segment = uniqueToolSegment(db, environment.id, desired, tool.id)
    run(db, 'UPDATE tools SET api_segment = @segment WHERE id = @id', {
      id: tool.id,
      segment,
    })
  }
}

export function toolApiPath(environmentSegment: string, toolSegment: string): string {
  return `/api/${environmentSegment}/${toolSegment}`
}
