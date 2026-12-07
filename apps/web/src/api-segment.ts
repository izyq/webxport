const TOOL_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/

/** 与服务端工具段规则一致，用于发布前的即时提示。 */
export function isValidToolSegment(value: string): boolean {
  return TOOL_SEGMENT_PATTERN.test(value)
}
