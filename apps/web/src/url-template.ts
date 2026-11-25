export interface QueryParam {
  key: string
  value: string
}

export interface UrlParts {
  base: string
  hash: string
  params: QueryParam[]
}

/** 手动拆解 URL，避免 URL API 把模板里的 {{ }} 编码掉。 */
export function splitUrl(raw: string): UrlParts {
  const hashIndex = raw.indexOf('#')
  const hash = hashIndex >= 0 ? raw.slice(hashIndex) : ''
  const withoutHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw
  const queryIndex = withoutHash.indexOf('?')
  const base = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash
  const query = queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : ''
  const params =
    query === ''
      ? []
      : query.split('&').filter(Boolean).map((part) => {
          const equals = part.indexOf('=')
          if (equals < 0) return { key: part, value: '' }
          return { key: part.slice(0, equals), value: part.slice(equals + 1) }
        })
  return { base, hash, params }
}

export function joinUrl(parts: UrlParts): string {
  const query = parts.params
    .filter((param) => param.key !== '')
    .map((param) => (param.value === '' ? param.key : `${param.key}=${param.value}`))
    .join('&')
  return `${parts.base}${query === '' ? '' : `?${query}`}${parts.hash}`
}

export function setQueryParam(parts: UrlParts, index: number, next: QueryParam): UrlParts {
  return {
    ...parts,
    params: parts.params.map((param, position) => (position === index ? next : param)),
  }
}

export function removeQueryParam(parts: UrlParts, index: number): UrlParts {
  return { ...parts, params: parts.params.filter((_param, position) => position !== index) }
}

export function addQueryParam(parts: UrlParts): UrlParts {
  return { ...parts, params: [...parts.params, { key: 'key', value: '' }] }
}
