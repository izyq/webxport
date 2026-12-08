import { z } from 'zod'
import { toolSlugSchema } from '../tool-slug.js'
import type { AnalysisDigest } from './digest.js'

export const CANDIDATE_LOCATIONS = ['query', 'body', 'header', 'path'] as const
export type CandidateLocation = (typeof CANDIDATE_LOCATIONS)[number]

export interface CandidateParam {
  readonly stepIndex: number
  readonly location: CandidateLocation
  readonly path: string
  readonly name: string
  readonly type: 'string' | 'number' | 'boolean'
  readonly description: string
  readonly value?: string
  readonly confidence?: number
}

export interface ExtractCandidate {
  readonly stepIndex: number
  readonly name: string
  readonly jsonPath: string
  readonly multiple?: boolean
}

export interface EnvBinding {
  readonly header: string
  readonly suggestedEnvName: string
  readonly prefix?: string
}

export interface PlanOutput {
  readonly kind: 'json' | 'artifact'
  readonly stepIndex: number
  readonly jsonPath?: string
  readonly filename?: string
}

export interface PlanStep {
  readonly index: number
  readonly purpose: string
  readonly candidateParams: readonly CandidateParam[]
  readonly extracts: readonly ExtractCandidate[]
}

export interface AnalysisPlan {
  readonly tool: { readonly name: string; readonly description: string; readonly slug?: string }
  readonly steps: readonly PlanStep[]
  readonly envBindings: readonly EnvBinding[]
  readonly output: PlanOutput
}

const candidateParamSchema = z
  .object({
    location: z.enum(CANDIDATE_LOCATIONS),
    path: z.string().min(1).max(500),
    name: z.string().min(1).max(100),
    type: z.enum(['string', 'number', 'boolean']).default('string'),
    description: z.string().max(500).optional(),
    value: z.union([z.string(), z.number(), z.boolean()]).optional(),
    confidence: z.number().min(0).max(1).optional(),
  })
  .transform((value) => ({
    ...value,
    value: value.value === undefined ? undefined : String(value.value),
  }))

const extractSchema = z.object({
  name: z.string().min(1).max(100),
  jsonPath: z.string().min(1).max(500),
  multiple: z.boolean().optional(),
})

const stepSchema = z.object({
  index: z.number().int().min(0),
  purpose: z.string().max(500).default(''),
  candidateParams: z.array(candidateParamSchema).default([]),
  extracts: z.array(extractSchema).default([]),
})

const envBindingSchema = z.object({
  header: z.string().min(1).max(200),
  suggestedEnvName: z.string().min(1).max(100),
  prefix: z.string().max(100).optional(),
})

const outputSchema = z.object({
  kind: z.enum(['json', 'artifact']).default('json'),
  stepIndex: z.number().int().min(0).default(0),
  jsonPath: z.string().max(500).optional(),
  filename: z.string().max(128).optional(),
})

export const analysisToolSlugSchema = toolSlugSchema.regex(
  /^[a-z]+(?:_[a-z]+)+$/,
  '工具标识须使用小写英文单词和下划线，体现业务动作和对象',
)

const planSchema = z.object({
  tool: z.object({
    name: z.string().min(1).max(100),
    description: z.string().max(2000).default(''),
    slug: analysisToolSlugSchema,
  }),
  steps: z.array(stepSchema).min(1),
  envBindings: z.array(envBindingSchema).default([]),
  output: outputSchema,
})

export function parsePlan(raw: unknown, exchangeCount: number): AnalysisPlan {
  const parsed = planSchema.parse(raw)
  const steps: PlanStep[] = parsed.steps.map((step) => ({
    index: Math.min(Math.max(step.index, 0), Math.max(exchangeCount - 1, 0)),
    purpose: step.purpose,
    candidateParams: step.candidateParams.map((candidate) => ({
      stepIndex: Math.min(Math.max(step.index, 0), Math.max(exchangeCount - 1, 0)),
      location: candidate.location,
      path: candidate.path,
      name: candidate.name,
      type: candidate.type,
      description: candidate.description ?? `参数 ${candidate.name}`,
      ...(candidate.value === undefined ? {} : { value: candidate.value }),
      ...(candidate.confidence === undefined ? {} : { confidence: candidate.confidence }),
    })),
    extracts: step.extracts.map((extract) => ({
      stepIndex: Math.min(Math.max(step.index, 0), Math.max(exchangeCount - 1, 0)),
      name: extract.name,
      jsonPath: extract.jsonPath,
      ...(extract.multiple === undefined ? {} : { multiple: extract.multiple }),
    })),
  }))
  const lastIndex = Math.max(exchangeCount - 1, 0)
  return {
    tool: {
      name: parsed.tool.name.trim(),
      description: parsed.tool.description.trim(),
      slug: parsed.tool.slug,
    },
    steps,
    envBindings: parsed.envBindings,
    output: {
      kind: parsed.output.kind,
      stepIndex: Math.min(Math.max(parsed.output.stepIndex, 0), lastIndex),
      ...(parsed.output.jsonPath === undefined ? {} : { jsonPath: parsed.output.jsonPath }),
      ...(parsed.output.filename === undefined ? {} : { filename: parsed.output.filename }),
    },
  }
}

const SYSTEM_PROMPT = `你是一个 API 工作流分析器。用户会给你一次浏览器录制的请求摘要，你要设计一个可以被 AI 调用的 MCP 工具。

只返回一个 JSON 对象，不要输出 markdown 或解释。JSON 结构必须是：
{
  "tool": {
    "name": "简短中文工具名",
    "description": "给 AI 看的工具说明，写清楚做什么、返回什么",
    "slug": "export_sales_orders"
  },
  "steps": [
    {
      "index": 摘要里的步骤下标，从 0 开始,
      "purpose": "这一步做什么",
      "candidateParams": [
        {
          "location": "query | body | header | path",
          "path": "参数路径",
          "name": "英文参数名，字母开头，只含字母数字下划线",
          "type": "string | number | boolean",
          "description": "中文参数说明",
          "value": "摘要中出现的原值（可选）",
          "confidence": 0.0 到 1.0
        }
      ],
      "extracts": [
        { "name": "英文输出名", "jsonPath": "响应 JSONPath", "multiple": true }
      ]
    }
  ],
  "envBindings": [
    { "header": "authorization", "suggestedEnvName": "ERP_TOKEN", "prefix": "Bearer " }
  ],
  "output": {
    "kind": "json | artifact",
    "stepIndex": 输出步骤下标,
    "jsonPath": "JSON 输出的 JSONPath（kind=json 时）",
    "filename": "文件输出的建议文件名（可选）"
  }
}

规则：
- 只分析摘要中真实存在的步骤，不要编造。
- tool.slug 是工具标识，必填。根据录制体现的业务动作和对象命名，用下划线连接小写英文单词，最多 128 个字符。例如「导出销售订单」用 export_sales_orders。
- 参数是用户在不同调用中会变化的值：查询条件、日期、分页、业务 ID 等。固定的枚举和系统常量不要做成参数。
- 后续步骤使用的响应字段要写进 extract；JSONPath 使用 jsonpath-plus 语法。
- Authorization、Cookie 等凭证头放进 envBindings。suggestedEnvName 优先引用摘要里已有的对应环境变量名。系统会复用已有变量，并为缺少绑定的凭证头创建变量。请勿将凭证头作为参数或输出凭证值。
- path 约定：query 用参数名，必要时用“参数名.子路径”；body 用 a.b[0].c 形式；header 用请求头名称；path 用 URL 里需要替换的字面量。
- 输出优先裁剪成 AI 可读的 JSON；导出文件用 artifact。
- 工具描述用中文，参数名用英文。`

export function buildPlanMessages(
  digest: AnalysisDigest,
): { role: 'system' | 'user'; content: string }[] {
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    {
      role: 'user',
      content: `录制摘要如下，请输出 JSON：\n${JSON.stringify(digest)}`,
    },
  ]
}
