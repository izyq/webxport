import type { ScriptPhase, ToolSpec } from '@webxport/core'

export interface ScriptDomainHit {
  readonly host: string
  readonly stepId: string
  readonly phase: ScriptPhase
}

export interface ScriptDynamicHit {
  readonly stepId: string
  readonly phase: ScriptPhase
}

export interface ScriptDomainAnalysis {
  readonly domains: readonly ScriptDomainHit[]
  readonly dynamic: readonly ScriptDynamicHit[]
}

interface StringLiteral {
  readonly value: string
}

/** 跳过空白和开括号，让 `ctx.fetch(('https://…'))` 也能按字面量识别。 */
function skipTrivia(code: string, start: number): number {
  let index = start
  while (index < code.length) {
    const char = code[index]
    if (char === ' ' || char === '\t' || char === '\r' || char === '\n') {
      index += 1
      continue
    }
    if (char === '(') {
      index += 1
      continue
    }
    break
  }
  return index
}

/**
 * 读取起点处的字符串字面量；模板字符串含插值或表达式时返回 null。
 * 只做静态扫描，不会求值或执行脚本。
 */
function readStringLiteral(code: string, start: number): StringLiteral | null {
  const index = skipTrivia(code, start)
  const quote = code[index]
  if (quote !== '"' && quote !== "'" && quote !== '`') return null

  let cursor = index + 1
  let value = ''
  while (cursor < code.length) {
    const char = code[cursor]
    if (char === '\\') {
      const next = code[cursor + 1]
      if (next === undefined || next === 'u' || next === 'x') return null
      if (next === 'n' || next === 'r' || next === 't') return null
      value += next
      cursor += 2
      continue
    }
    if (char === quote) return { value }
    if (quote === '`' && char === '$' && code[cursor + 1] === '{') return null
    if (char === '\n' || char === '\r') return null
    value += char
    cursor += 1
  }
  return null
}

/** 从字面量地址中只提取 host，不保留路径、查询参数或片段。 */
function hostOf(raw: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.host === '') {
    return null
  }
  return parsed.host
}

interface ScriptScan {
  readonly hosts: readonly string[]
  readonly dynamic: boolean
}

/** 提取 ctx.fetch 和直接赋值 ctx.request.url 中静态可识别的 host。 */
function scanScript(code: string): ScriptScan {
  const hosts = new Set<string>()
  let dynamic = false

  const consume = (start: number): void => {
    const literal = readStringLiteral(code, start)
    if (literal === null) {
      dynamic = true
      return
    }
    const host = hostOf(literal.value)
    if (host === null) {
      dynamic = true
      return
    }
    hosts.add(host)
  }

  const fetchPattern = /\bctx\s*\.\s*fetch\s*\(/g
  for (const match of code.matchAll(fetchPattern)) {
    consume((match.index ?? 0) + match[0].length)
  }

  const urlAssignPattern = /\bctx\s*\.\s*request\s*\.\s*url\s*(\+?=)/g
  for (const match of code.matchAll(urlAssignPattern)) {
    if (match[1] !== '=') {
      dynamic = true
      continue
    }
    consume((match.index ?? 0) + match[0].length)
  }

  return { hosts: [...hosts], dynamic }
}

/** 按工具规格逐步骤、逐脚本阶段静态提取显式请求域名。 */
export function analyzeScriptRequestDomains(spec: ToolSpec): ScriptDomainAnalysis {
  const domains: ScriptDomainHit[] = []
  const dynamic: ScriptDynamicHit[] = []
  for (const step of spec.steps) {
    if (step.kind !== 'http' || step.scripts === undefined) continue
    for (const phase of ['pre', 'post'] as const) {
      const script = step.scripts[phase]
      if (script === undefined) continue
      const scan = scanScript(script.code)
      for (const host of scan.hosts) domains.push({ host, stepId: step.id, phase })
      if (scan.dynamic) dynamic.push({ stepId: step.id, phase })
    }
  }
  return { domains, dynamic }
}
