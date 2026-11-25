import { checkScriptSyntax, isTextHttpBody, redactHeaders, type HttpStepSpec, type ScriptPhase } from '@webxport/core'
import { z } from 'zod'
import { ApiError } from '../api-errors.js'
import type { ExchangeInput } from '../tool-builder.js'
import { aiChat, parseAiJson, type AiCredentials } from './client.js'

const SYSTEM_PROMPT = `你为 Webxport 的单个 HTTP 步骤生成脚本。只返回 JSON 对象 {"code":"脚本文本","explanation":"中文说明"}。
code 是 async 函数体，可直接使用 await 和 return，无需包装为函数。环境只有 ctx、console.log 和标准 JavaScript 全局，不可使用 Node API 或 import。
可用 API：
- ctx.request 有 method、url、headers（[name,value][]，也可赋值为对象）、body（文本或 null），可在 pre 修改。ctx.setHeader(name,value)、ctx.getHeader(name)、ctx.deleteHeader(name) 忽略头名大小写，ctx.setQueryParam(name,value) 设置 URL 查询参数。
- ctx.response 在 pre 是 null，post 中是只读的 {status,headers,body,data,json(),text()}。body/text() 是文本，data 是解析后的 JSON 或 null，json() 解析文本。二进制的 body/data、json()/text() 为 null。post 可检查错误状态的响应。
- ctx.inputs、ctx.steps 是只读的工具输入与已完成步骤数据。
- ctx.env.NAME 可读取环境变量，无需声明。ctx.env.set(name,value) 新建或更新变量，值转字符串，当前脚本可立即读到；脚本成功后加密保存，后续步骤和下次调用可读。当前请求模板在 pre 前已解析，如需使用新值，请调用 ctx.setHeader 等直接修改 ctx.request。
- await ctx.fetch(url,{method,headers,body}) 是唯一网络出口。method 默认 GET，headers 是对象或键值对数组，body 是字符串。返回 {status,ok,headers,body,text(),json()}。HTTP 4xx/5xx 正常返回，网络或白名单错误抛异常，可 try/catch。请求须通过环境的 origin 白名单、私网、重定向及响应大小策略。
- ctx.crypto 提供 md5(data)、sha1(data)、sha256(data)、hmacSha256(key,data,encoding='hex')、base64Encode(data)、base64Decode(data)、urlEncode(data)、urlDecode(data)、randomHex(bytes)。
- ctx.now() 返回毫秒时间戳。ctx.log(...)、console.log(...) 可记录调试信息。ctx.assert(condition,message) 断言失败时抛错。
- return 的 JSON 对象直接成为步骤输出，覆盖同名 extract；无需声明 outputs 或 env。后续步骤可引用 {{ steps.stepId.键名 }}。可以省略 return。
- pre 在每次实际请求（含重试和轮询）前从原始解析后的请求开始；post 用于读取响应，轮询只在最终满足条件的响应上运行。
生成脚本应遵循用户要求。比如刷新令牌时，pre 可 await ctx.fetch 取得 token，调用 ctx.env.set 保存，再用 ctx.setHeader('Authorization', 'Bearer ' + token) 修改当前请求。不要硬编码令牌或打印凭证。`

const generatedScriptSchema = z.object({
  code: z.string().refine((value) => value.trim() !== ''),
  explanation: z.string(),
})

function textSample(body: Buffer | null, contentType: string | null): string | null {
  if (body === null || !isTextHttpBody(body, contentType ?? '')) return null
  return body.subarray(0, 4000).toString('utf8') + (body.length > 4000 ? '…' : '')
}

export async function generateHttpScript(
  credentials: AiCredentials,
  input: {
    step: HttpStepSpec
    phase: ScriptPhase
    requirement: string
    envVarNames: readonly string[]
    exchange?: ExchangeInput
  },
): Promise<z.infer<typeof generatedScriptSchema>> {
  const { step, exchange } = input
  const raw = await aiChat(credentials, [
    { role: 'system', content: SYSTEM_PROMPT },
    {
      role: 'user',
      content: JSON.stringify({
        requirement: input.requirement,
        phase: input.phase,
        step: {
          id: step.id,
          request: {
            ...step.request,
            headers: redactHeaders(step.request.headers, []),
            body: JSON.stringify(step.request.body).slice(0, 4000),
          },
          extract: step.extract,
          acceptStatus: step.acceptStatus,
        },
        envVarNames: input.envVarNames,
        recordedSample: exchange === undefined ? undefined : {
          method: exchange.method,
          url: exchange.url,
          requestHeaders: redactHeaders(exchange.requestHeaders, []),
          requestBody: textSample(exchange.requestBody, exchange.requestContentType),
          responseHeaders: redactHeaders(exchange.responseHeaders, []),
          responseBody: textSample(exchange.responseBody, exchange.responseContentType),
        },
      }),
    },
  ], 180_000)
  const parsed = generatedScriptSchema.safeParse(parseAiJson(raw))
  if (!parsed.success) {
    throw new ApiError(502, 'AI_BAD_SCRIPT', 'AI 返回的脚本需要包含非空 code 和 explanation 字符串')
  }
  try {
    checkScriptSyntax(parsed.data.code)
  } catch (error) {
    const message = error instanceof SyntaxError ? `脚本语法错误：${error.message}` : String(error instanceof Error ? error.message : error)
    throw new ApiError(502, 'AI_BAD_SCRIPT', message)
  }
  return parsed.data
}
