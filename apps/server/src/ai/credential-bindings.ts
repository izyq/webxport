import { decryptString } from '../crypto.js'
import { many, type EnvVarRow } from '../db.js'
import type { RouteDeps } from '../route-deps.js'
import {
  envNameForHeader,
  isValidEnvName,
  splitCredentialValue,
  type AutoEnvVar,
  type BuiltToolSpec,
} from '../tool-builder.js'

export function loadEnvValues(deps: RouteDeps, environmentId: string): Map<string, string> {
  const rows = many<Pick<EnvVarRow, 'name' | 'value_ciphertext'>>(
    deps.db,
    'SELECT name, value_ciphertext FROM env_vars WHERE environment_id = @id ORDER BY name',
    { id: environmentId },
  )
  return new Map(rows.map((row) => [
    row.name, decryptString(row.value_ciphertext, deps.config.masterKey),
  ]))
}

export function credentialTemplate(
  header: string,
  prefix: string,
  name: string,
  value?: string,
): string {
  const storedPrefix = value === undefined ? '' : splitCredentialValue(header, value).prefix
  return `${storedPrefix === '' ? prefix : ''}{{ env.${name} }}`
}

function matchesAuthAlias(header: string, name: string): boolean {
  if (header === 'cookie') return /(?:^|_)COOKIE$/i.test(name)
  if (!/^(authorization|(?:x-)?(?:auth-|access-)?token)$/.test(header)) return false
  return /(?:^|_)TOKEN$/i.test(name) && !/(?:^|_)(?:REFRESH|CSRF|XSRF|ID|RESET)_TOKEN$/i.test(name)
}

/** 草稿和确认卡片共用录制凭证的环境变量绑定。 */
export function reuseRecordedEnvVars(
  built: BuiltToolSpec,
  existing: ReadonlyMap<string, string>,
): BuiltToolSpec {
  const captured = new Map(built.envVars.map(({ name, value }) => [name, value]))
  const available = [...existing].filter(([name]) => name !== 'skip' && isValidEnvName(name))
  const canonicalNames = new Set([...built.envByHeader.values()].map((name) => name.toUpperCase()))
  const assigned = new Set<string>()
  const bindings = new Map<string, string>()
  const newVars: AutoEnvVar[] = []

  for (const [header, recordedName] of built.envByHeader) {
    const value = captured.get(recordedName) ?? ''
    const canonical = envNameForHeader(header)
    const candidates = available.filter(([name]) => {
      const upper = name.toUpperCase()
      return !assigned.has(name) && (!canonicalNames.has(upper) || upper === recordedName)
    })
    const direct = candidates.find(([name]) => name === recordedName) ??
      candidates.find(([name]) => name.toUpperCase() === recordedName)
    const matchingValues = candidates.filter(([, stored]) =>
      splitCredentialValue(header, stored).value === value,
    )
    const aliases = candidates.filter(([name]) => matchesAuthAlias(header, name))
    const reused = matchingValues.length === 1
      ? matchingValues[0]
      : direct ?? (aliases.length === 1 ? aliases[0] : undefined)
    let name = reused?.[0] ?? recordedName
    if (reused === undefined) {
      let suffix = 2
      while (existing.has(name) || assigned.has(name) || (name !== recordedName && canonicalNames.has(name))) {
        name = `${canonical}_${suffix}`
        suffix += 1
      }
      newVars.push({ name, value })
    }
    assigned.add(name)
    bindings.set(header, name)
  }

  return {
    ...built,
    envByHeader: bindings,
    envVars: newVars,
    spec: {
      ...built.spec,
      steps: built.spec.steps.map((step) => {
        if (step.kind !== 'http') return step
        return {
          ...step,
          request: {
            ...step.request,
            headers: step.request.headers.map(([header, template]) => {
              const key = header.toLowerCase()
              const name = bindings.get(key)
              const original = built.envByHeader.get(key)
              if (name === undefined || original === undefined) return [header, template]
              const ref = `{{ env.${original} }}`
              if (!template.endsWith(ref)) return [header, template]
              const prefix = template.slice(0, -ref.length)
              return [header, credentialTemplate(key, prefix, name, existing.get(name))]
            }),
          },
        }
      }),
    },
  }
}
