import type { BindingSuggestion, JsonValue, StepTrace, ToolSpec } from '@webxport/core/browser'

export interface User {
  id: string
  email: string
  createdAt: number
}

export interface Environment {
  id: string
  name: string
  startUrl: string
  apiSegment: string
  varCount: number
  toolCount: number
  createdAt: number
  updatedAt: number
}

export interface EnvVar {
  name: string
  value: string
  updatedAt: number
}

export interface Recording {
  id: string
  name: string
  environmentId: string
  environmentName: string
  environmentStartUrl: string
  status: 'active' | 'stopped'
  observedOrigins: string[]
  exchangeCount: number
  createdAt: number
  stoppedAt: number | null
}

export interface ExchangeSummary {
  id: string
  seq: number
  type: string
  method: string
  url: string
  status: number | null
  requestContentType: string | null
  responseContentType: string | null
  requestBodySize: number
  responseBodySize: number
  requestBodyTruncated: boolean
  responseBodyTruncated: boolean
  durationMs: number | null
  startedAt: number
}

export interface BodyView {
  kind: 'none' | 'text' | 'base64'
  contentType: string | null
  size: number
  truncated: boolean
  text?: string
  base64?: string
}

export interface ExchangeDetail {
  id: string
  recordingId: string
  seq: number
  type: string
  method: string
  url: string
  status: number | null
  startedAt: number
  durationMs: number | null
  requestHeaders: [string, string][]
  responseHeaders: [string, string][]
  requestBody: BodyView
  responseBody: BodyView
}

export interface ToolSummary {
  id: string
  name: string
  slug: string
  apiSegment: string
  apiPath: string
  description: string
  status: 'draft' | 'enabled' | 'disabled'
  environmentId: string
  environmentName: string
  currentVersionId: string | null
  createdAt: number
  updatedAt: number
}

export interface ToolEditorData {
  tool: ToolSummary
  draftSpec: ToolSpec | null
  publishedSpec: ToolSpec | null
  apiUrl: string
  envVarNames: string[]
  environment: {
    id: string
    name: string
    startUrl: string
    apiSegment: string
  }
  currentVersion: { id: string; version: number; createdAt: number } | null
}

export type ToolBundleStatus = 'draft' | 'enabled' | 'disabled'
export type BundleVariableAction = 'create' | 'keep' | 'override' | 'skip'
export type BundleToolAction = 'create' | 'copy' | 'skip'

export type ToolBundleTarget =
  | { mode: 'existing'; environmentId: string }
  | { mode: 'new'; name: string }

export interface ToolBundleChoices {
  variables: { name: string; action: BundleVariableAction }[]
  tools: { slug: string; action: BundleToolAction }[]
}

export interface ToolBundleTargetPreview {
  mode: 'existing' | 'new'
  environmentId: string | null
  name: string
  startUrl: string
  apiSegment: string
  apiSegmentSource: 'target' | 'bundle' | 'generated'
  environmentExists: boolean
  nameConflict: boolean
}

export interface ToolBundleVariablePreview {
  name: string
  action: BundleVariableAction
  existsInTarget: boolean
  affectsOtherTools: boolean
}

export interface ToolBundleToolPreview {
  index: number
  sourceSlug: string
  name: string
  status: ToolBundleStatus
  action: BundleToolAction
  finalSlug: string | null
  finalApiSegment: string | null
  apiPath: string | null
  enabled: boolean
  hasPublishedSpec: boolean
  hasDraftSpec: boolean
  conflicts: { slug: boolean; apiSegment: boolean }
}

export interface ToolBundleScriptDomainPreview {
  host: string
  toolName: string
  version: 'published' | 'draft'
  stepId: string
  phase: 'pre' | 'post'
}

export interface ToolBundlePreview {
  previewToken: string
  target: ToolBundleTargetPreview
  domains: string[]
  scriptDomains: ToolBundleScriptDomainPreview[]
  variables: ToolBundleVariablePreview[]
  tools: ToolBundleToolPreview[]
  warnings: string[]
}

export interface ToolBundleResultTool {
  sourceSlug: string
  name: string
  status: ToolBundleStatus | 'skipped'
  id: string | null
  mcpSlug: string | null
  apiSegment: string | null
  apiPath: string | null
  apiUrl: string | null
  enabled: boolean
  hasPublishedSpec: boolean
  hasDraftSpec: boolean
}

export interface ToolBundleResult {
  environment: {
    id: string
    name: string
    startUrl: string
    apiSegment: string
    created: boolean
  }
  variables: { name: string; action: BundleVariableAction }[]
  tools: ToolBundleResultTool[]
  warnings: string[]
}

export interface ToolBundleConfirmResponse {
  result: ToolBundleResult
  replayed: boolean
}

export type { BindingSuggestion }

export interface CreateFromRecordingResponse {
  tool: ToolEditorData
  warnings: string[]
  envVars: string[]
  suggestions: BindingSuggestion[]
}

export interface ArtifactLink {
  id: string
  url: string
  filename: string
  contentType: string
  size: number
}

export interface RunnerResult {
  runId: string
  ok: boolean
  errorCode: string | null
  errorMessage: string | null
  output: JsonValue | null
  artifact: ArtifactLink | null
  steps: readonly StepTrace[]
  durationMs: number
}

export interface GeneratedScript {
  code: string
  explanation: string
}

export interface RunSummary {
  id: string
  toolId: string
  toolName: string
  toolSlug: string
  trigger: 'mcp' | 'api' | 'test'
  status: 'running' | 'succeeded' | 'failed'
  outputKind: string | null
  errorCode: string | null
  errorMessage: string | null
  startedAt: number
  finishedAt: number | null
}

export interface RunStepView {
  stepId: string
  kind: string
  method: string | null
  url: string | null
  status: number | null
  durationMs: number | null
  responseBytes: number | null
  extracted: JsonValue | null
  error: string | null
}

export interface RunDetailResponse {
  run: RunSummary & { inputs: JsonValue; outputJson: JsonValue | null }
  steps: RunStepView[]
  artifact: ArtifactLink | null
}

export interface ApiKeySummary {
  id: string
  name: string
  prefix: string
  scopes: string[]
  createdAt: number
  lastUsedAt: number | null
}

export interface DesktopDevice {
  id: string
  name: string
  createdAt: number
  lastSeenAt: number | null
}

export interface DesktopStatus {
  connected: boolean
  serverUrl: string | null
  deviceName: string | null
}

export interface CaptureEvent {
  type: 'exchange' | 'status'
  recordingId: string
  count: number
  message?: string
}

export interface AiSettings {
  provider: 'deepseek' | 'openai' | 'local'
  baseUrl: string
  model: string
  hasKey: boolean
  updatedAt: number | null
}

export interface AiPreset {
  id: 'deepseek' | 'openai' | 'local'
  label: string
  baseUrl: string
  model: string
  requiresKey: boolean
}

export interface AnalysisQuestionOption {
  id: string
  label: string
  detail?: string
}

export type AnalysisQuestion =
  | {
      id: string
      kind: 'multi_select'
      title: string
      description?: string
      options: AnalysisQuestionOption[]
      default?: string[]
    }
  | {
      id: string
      kind: 'single_select'
      title: string
      description?: string
      options: AnalysisQuestionOption[]
      default?: string
    }
  | {
      id: string
      kind: 'text'
      title: string
      description?: string
      placeholder?: string
      default?: string
    }
  | {
      id: string
      kind: 'confirm'
      title: string
      description?: string
      default?: boolean
    }

export interface AnalysisCandidateParam {
  stepIndex: number
  location: 'query' | 'body' | 'header' | 'path'
  path: string
  name: string
  type: 'string' | 'number' | 'boolean'
  description: string
  value?: string
  confidence?: number
}

export interface AnalysisPlan {
  tool: { name: string; description: string }
  steps: {
    index: number
    purpose: string
    candidateParams: AnalysisCandidateParam[]
    extracts: { stepIndex?: number; name: string; jsonPath: string; multiple?: boolean }[]
  }[]
  envBindings: { header: string; suggestedEnvName: string; prefix?: string }[]
  output: { kind: 'json' | 'artifact'; stepIndex: number; jsonPath?: string; filename?: string }
}

export interface AnalysisSession {
  id: string
  recordingId: string
  environmentId: string
  status: 'analyzing' | 'ready' | 'applied' | 'failed'
  provider: string
  model: string
  plan: AnalysisPlan | null
  questions: AnalysisQuestion[]
  answers: Record<string, JsonValue>
  spec: ToolSpec | null
  warnings: string[]
  toolId: string | null
  api: {
    environmentSegment: string
    toolSegment: string
    path: string
    locked: boolean
  }
  error: string | null
  createdAt: number
  updatedAt: number
}
