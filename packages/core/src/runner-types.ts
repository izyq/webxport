import type { JsonValue } from './spec.js'

/** 一次工具执行里单个步骤的轨迹，浏览器端只读取、不执行。 */
export interface StepTrace {
  readonly stepId: string
  readonly kind: 'http' | 'poll'
  readonly method: string | null
  readonly url: string | null
  readonly status: number | null
  readonly durationMs: number
  readonly responseBytes: number
  readonly extracted: Readonly<Record<string, JsonValue>>
  readonly pollAttempts: number | null
  readonly error: string | null
  readonly scriptLogs?: readonly string[]
}
