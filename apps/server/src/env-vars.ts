import { randomUUID } from 'node:crypto'
import { encryptString, maskHint } from './crypto.js'
import type { Db } from './db.js'

export interface EnvVarValue {
  readonly name: string
  readonly value: string
}

/** 按名称批量 upsert 环境变量；值加密保存，返回写入的名称。 */
export function upsertEnvVars(
  db: Db,
  masterKey: Buffer,
  environmentId: string,
  vars: readonly EnvVarValue[],
): string[] {
  if (vars.length === 0) return []
  const now = Date.now()
  const upsert = db.prepare(
    `INSERT INTO env_vars (id, environment_id, name, value_ciphertext, hint, updated_at)
     VALUES (@id, @environmentId, @name, @ciphertext, @hint, @updatedAt)
     ON CONFLICT(environment_id, name) DO UPDATE SET
       value_ciphertext = excluded.value_ciphertext,
       hint = excluded.hint,
       updated_at = excluded.updated_at`,
  )
  const applyAll = db.transaction(() => {
    for (const item of vars) {
      upsert.run({
        id: randomUUID(),
        environmentId,
        name: item.name,
        ciphertext: encryptString(item.value, masterKey),
        hint: maskHint(item.value),
        updatedAt: now,
      })
    }
  })
  applyAll()
  return [...new Set(vars.map((item) => item.name))]
}
