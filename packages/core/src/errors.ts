/** 所有业务错误的基类，携带稳定的错误码，便于接口和日志区分失败原因。 */
export class WebxportError extends Error {
  readonly code: string

  constructor(code: string, message: string, cause: unknown) {
    super(message, { cause })
    this.name = new.target.name
    this.code = code
  }
}

/** Tool Spec 结构或语义不合法。 */
export class SpecValidationError extends WebxportError {
  readonly issues: readonly string[]

  constructor(issues: readonly string[]) {
    super('SPEC_INVALID', `工具定义不合法：${issues.join('；')}`, undefined)
    this.issues = issues
  }
}

/** 模板引用的语法或取值错误。 */
export class TemplateError extends WebxportError {
  constructor(message: string, cause?: unknown) {
    super('TEMPLATE_ERROR', message, cause)
  }
}

/** 编码链的语法或取值错误。 */
export class CodecError extends WebxportError {
  constructor(message: string, cause?: unknown) {
    super('CODEC_ERROR', message, cause)
  }
}

/** 响应抽取失败。 */
export class ExtractError extends WebxportError {
  constructor(message: string, cause?: unknown) {
    super('EXTRACT_ERROR', message, cause)
  }
}

/** HTTP 步骤脚本执行、校验或写回失败。 */
export class ScriptError extends WebxportError {
  constructor(
    readonly stepId: string,
    readonly phase: 'pre' | 'post',
    message: string,
    cause?: unknown,
  ) {
    super('SCRIPT_ERROR', `步骤 ${stepId} 的${phase === 'pre' ? '预请求' : '请求后'}脚本失败：${message}`, cause)
  }
}

/** 调用方传入的参数不满足 inputSchema。 */
export class InputValidationError extends WebxportError {
  constructor(message: string) {
    super('INPUT_INVALID', message, undefined)
  }
}

/** 请求地址不是可重放的 http/https 地址。 */
export class UnsupportedUrlError extends WebxportError {
  readonly url: string

  constructor(url: string, message: string) {
    super('UNSUPPORTED_URL', `${message}（${url}）`, undefined)
    this.url = url
  }
}

/** 上游返回了不被接受的状态码。 */
export class UpstreamHttpError extends WebxportError {
  readonly stepId: string
  readonly status: number
  readonly excerpt: string

  constructor(stepId: string, status: number, excerpt: string) {
    super(
      'UPSTREAM_HTTP_ERROR',
      `步骤 ${stepId} 返回 HTTP ${status}：${excerpt}`,
      undefined,
    )
    this.stepId = stepId
    this.status = status
    this.excerpt = excerpt
  }
}

/** 响应体超过允许大小。 */
export class ResponseTooLargeError extends WebxportError {
  readonly limitBytes: number

  constructor(url: string, limitBytes: number) {
    super(
      'RESPONSE_TOO_LARGE',
      `响应体超过限制 ${limitBytes} 字节（${url}），请改用文件输出或收窄查询条件`,
      undefined,
    )
    this.limitBytes = limitBytes
  }
}

/** 工具整体或轮询步骤超时。 */
export class RunTimeoutError extends WebxportError {
  readonly stepId: string | null

  constructor(stepId: string | null, message: string) {
    super('RUN_TIMEOUT', message, undefined)
    this.stepId = stepId
  }
}

/** 工具执行过程中的其他失败，保留 stepId 便于定位。 */
export class ToolRunError extends WebxportError {
  readonly stepId: string | null

  constructor(stepId: string | null, message: string, cause: unknown) {
    super('TOOL_RUN_FAILED', message, cause)
    this.stepId = stepId
  }
}
