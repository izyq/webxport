import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { decryptBuffer, encryptBuffer } from './crypto.js'

const REF_PATTERN = /^[a-f0-9]{64}$/

/**
 * 加密的对象存储。所有录制 body、artifact 都以明文 sha256 为引用，
 * 落盘内容是 AES-256-GCM 密文。
 */
export class BlobStore {
  private readonly dir: string
  private readonly key: Buffer

  constructor(dir: string, key: Buffer) {
    this.dir = dir
    this.key = key
    mkdirSync(dir, { recursive: true })
  }

  /** 写入内容并返回引用；相同内容自动复用同一份密文文件。 */
  put(data: Buffer): string {
    const ref = createHash('sha256').update(data).digest('hex')
    const file = this.pathFor(ref)
    if (!existsSync(file)) {
      mkdirSync(path.dirname(file), { recursive: true })
      try {
        writeFileSync(file, encryptBuffer(data, this.key), { flag: 'wx' })
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
          throw error
        }
      }
    }
    return ref
  }

  get(ref: string): Buffer {
    if (!REF_PATTERN.test(ref)) {
      throw new Error(`非法的 blob 引用：${ref}`)
    }
    return decryptBuffer(readFileSync(this.pathFor(ref)), this.key)
  }

  has(ref: string): boolean {
    return REF_PATTERN.test(ref) && existsSync(this.pathFor(ref))
  }

  /** 列出所有已落盘的引用，供清理任务使用。 */
  listRefs(): string[] {
    const refs: string[] = []
    for (const shard of readdirSync(this.dir)) {
      const shardPath = path.join(this.dir, shard)
      let stat
      try {
        stat = statSync(shardPath)
      } catch {
        continue
      }
      if (!stat.isDirectory()) continue
      for (const file of readdirSync(shardPath)) {
        if (REF_PATTERN.test(file)) refs.push(file)
      }
    }
    return refs
  }

  delete(ref: string): void {
    if (!REF_PATTERN.test(ref)) return
    rmSync(this.pathFor(ref), { force: true })
  }

  private pathFor(ref: string): string {
    return path.join(this.dir, ref.slice(0, 2), ref)
  }
}
