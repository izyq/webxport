import {
  applyBindingSuggestion,
  parseUrlToSpec,
  setAtPath,
  setDecodedAtPath,
  type BindingSuggestion,
  type Codec,
  type Extractor,
  type FormFieldSpec,
  type JsonValue,
  type ScriptPhase,
  type StructuredUrlSpec,
  type ToolSpec,
} from '@webxport/core/browser'
import { shortPath } from '../../api'

export type MutableQueryParam = {
  name: string
  value: JsonValue
  codecs: Codec[]
}

export type MutableUrl =
  | string
  | {
      kind: 'structured'
      base: string
      query: MutableQueryParam[]
      hash?: string
    }

export type MutableFormField = {
  name: string
  value: JsonValue
  codecs: Codec[]
}

export type MutableBody =
  | { kind: 'json'; value: JsonValue }
  | { kind: 'form'; fields: MutableFormField[] }
  | { kind: 'raw'; contentType: string; base64: string }
  | {
      kind: 'encoded'
      contentType: string
      codecs: Codec[]
      payloadKind: 'json' | 'form' | 'text'
      value: JsonValue
    }

export interface MutableHttpStep {
  kind: 'http'
  id: string
  sourceExchangeId?: string
  request: {
    method: string
    url: MutableUrl
    headers: [string, string][]
    body: MutableBody | null
  }
  extract: Record<string, Extractor>
  acceptStatus?: number[]
  scripts?: Partial<Record<ScriptPhase, { code: string }>>
}

export interface MutablePollStep {
  kind: 'poll'
  id: string
  sourceStepId: string
  until: { path: string; equals: JsonValue }
  failIf?: { path: string; equals: JsonValue }
  intervalMs: number
  timeoutMs: number
}

export type MutableStep = MutableHttpStep | MutablePollStep

export interface MutableInputProperty {
  type: 'string' | 'number' | 'boolean'
  description: string
  enum?: string[]
}

export interface MutableSpec {
  version: ToolSpec['version']
  environmentId: string
  timeoutMs: number
  inputSchema: {
    type: 'object'
    properties: Record<string, MutableInputProperty>
    required: string[]
    additionalProperties: false
  }
  steps: MutableStep[]
  output:
    | { kind: 'json'; fromStep: string; jsonPath: string; maxBytes: number }
    | { kind: 'artifact'; fromStep: string; filename?: string }
}

export function shouldAutoEncode(codecs: readonly Codec[]): boolean {
  return codecs.some((codec) => codec !== 'json' && codec !== 'form')
}

/** Tool Spec 是 JSON 结构，编辑时用可变副本，提交前再转回只读类型。 */
export function cloneSpec(spec: ToolSpec): MutableSpec {
  return JSON.parse(JSON.stringify(spec)) as MutableSpec
}

export function commitSpec(draft: MutableSpec): ToolSpec {
  return draft as unknown as ToolSpec
}

export function isStructuredUrl(url: MutableUrl): url is Extract<MutableUrl, { kind: 'structured' }> {
  return typeof url !== 'string' && url.kind === 'structured'
}

function toMutableStructured(url: StructuredUrlSpec): Extract<MutableUrl, { kind: 'structured' }> {
  return {
    kind: 'structured',
    base: url.base,
    query: url.query.map((param) => ({
      name: param.name,
      value: param.value,
      codecs: [...param.codecs],
    })),
    ...(url.hash === undefined ? {} : { hash: url.hash }),
  }
}

/** 迁移旧 URL 和表单结构，保留脚本工具的版本。 */
export function normalizeSpecForEditor(spec: ToolSpec): ToolSpec {
  const draft = cloneSpec(spec)
  if (draft.version === 1) draft.version = 2
  for (const step of draft.steps) {
    if (step.kind !== 'http') continue
    if (typeof step.request.url === 'string') {
      step.request.url = toMutableStructured(
        parseUrlToSpec(step.request.url, shouldAutoEncode),
      )
    }
    if (step.request.body?.kind === 'form') {
      const fields = step.request.body.fields as unknown as
        | [string, string][]
        | FormFieldSpec[]
      const first = fields[0]
      if (first !== undefined && Array.isArray(first)) {
        step.request.body.fields = (fields as [string, string][]).map(([name, value]) => ({
          name,
          value,
          codecs: [],
        }))
      } else {
        step.request.body.fields = (fields as FormFieldSpec[]).map((field) => ({
          name: field.name,
          value: field.value,
          codecs: [...field.codecs],
        }))
      }
    }
  }
  return commitSpec(draft)
}

export function createStarterSpec(environmentId: string, startUrl: string): ToolSpec {
  return normalizeSpecForEditor({
    version: 2,
    environmentId,
    timeoutMs: 120_000,
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    steps: [
      {
        kind: 'http',
        id: 'step1',
        request: { method: 'GET', url: startUrl, headers: [], body: null },
        extract: {},
      },
    ],
    output: { kind: 'json', fromStep: 'step1', jsonPath: '$', maxBytes: 100_000 },
  })
}

export function findHttpStep(spec: MutableSpec, stepId: string): MutableHttpStep | undefined {
  const step = spec.steps.find((item) => item.id === stepId)
  return step !== undefined && step.kind === 'http' ? step : undefined
}

export function editStepScript(spec: MutableSpec, stepId: string, phase: ScriptPhase, code: string): void {
  const step = findHttpStep(spec, stepId)
  if (step === undefined) return
  if (code === '') {
    if (step.scripts === undefined) return
    delete step.scripts[phase]
    if (Object.keys(step.scripts).length === 0) delete step.scripts
    return
  }
  step.scripts = { ...step.scripts, [phase]: { code } }
  spec.version = 3
}

export function firstHttpStepId(spec: MutableSpec): string {
  return spec.steps.find((step) => step.kind === 'http')?.id ?? ''
}

export function uniqueStepId(spec: MutableSpec): string {
  const used = new Set(spec.steps.map((step) => step.id))
  let index = 1
  while (used.has(`step${index}`)) index += 1
  return `step${index}`
}

export function uniqueInputName(spec: MutableSpec, base: string): string {
  const cleaned = base.replace(/[^A-Za-z0-9_]/g, '_').replace(/^[^A-Za-z]+/, '')
  const name = cleaned === '' ? 'param' : cleaned
  let candidate = name
  let index = 2
  while (Object.hasOwn(spec.inputSchema.properties, candidate)) {
    candidate = `${name}${index}`
    index += 1
  }
  return candidate
}

export function addInputProperty(
  spec: MutableSpec,
  name: string,
  type: MutableInputProperty['type'],
  description: string,
): void {
  spec.inputSchema.properties[name] = { type, description }
  if (!spec.inputSchema.required.includes(name)) {
    spec.inputSchema.required.push(name)
  }
}

export function inputTemplate(name: string): string {
  return `{{ inputs.${name} }}`
}

export function envTemplate(name: string): string {
  return `{{ env.${name} }}`
}

export function countInputRefs(spec: MutableSpec, name: string): number {
  return JSON.stringify(spec).split(`inputs.${name}`).length - 1
}

export function defaultInputValues(spec: MutableSpec): Record<string, string> {
  const values: Record<string, string> = {}
  for (const name of Object.keys(spec.inputSchema.properties)) {
    values[name] = ''
  }
  return values
}

export function stepUrlText(
  url:
    | string
    | { kind: 'structured'; base: string; query: readonly { name: string }[]; hash?: string },
): string {
  if (typeof url === 'string') return shortPath(url)
  const names = url.query.map((param) => param.name).join('&')
  return `${shortPath(url.base)}${names === '' ? '' : `?${names}`}`
}

export function structuredQuery(
  step: MutableHttpStep,
  mutate: (url: Extract<MutableUrl, { kind: 'structured' }>) => void,
): void {
  const url =
    typeof step.request.url === 'string'
      ? toMutableStructured(parseUrlToSpec(step.request.url, shouldAutoEncode))
      : step.request.url
  mutate(url)
  step.request.url = url
}

/** 应用一条自动绑定建议（核心逻辑在 @webxport/core）。 */
export function applySuggestion(current: ToolSpec, suggestion: BindingSuggestion): ToolSpec {
  return applyBindingSuggestion(current, suggestion)
}

/** 直接替换 JSON 树里的某个节点（不穿透编码包装）。 */
export function replaceNode(
  value: JsonValue,
  path: readonly (string | number)[],
  next: JsonValue,
): JsonValue {
  return setAtPath(value, path, next)
}

export function removeStep(spec: MutableSpec, stepId: string): void {
  const removed = spec.steps.find((step) => step.id === stepId)
  const pollIds = new Set<string>()
  if (removed !== undefined && removed.kind === 'http') {
    for (const step of spec.steps) {
      if (step.kind === 'poll' && step.sourceStepId === stepId) pollIds.add(step.id)
    }
  }
  spec.steps = spec.steps.filter((step) => step.id !== stepId && !pollIds.has(step.id))
  if (spec.output.fromStep === stepId) {
    spec.output.fromStep = firstHttpStepId(spec)
  }
}
