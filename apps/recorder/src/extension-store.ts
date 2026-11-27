import { createHash, randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import type { Extension, Session } from 'electron'

export interface BrowserExtension {
  id: string
  name: string
  version: string
  url: string | null
  error: string | null
}

interface Manifest {
  name?: string
  version?: string
  key?: string
  action?: { default_popup?: string }
  browser_action?: { default_popup?: string }
  page_action?: { default_popup?: string }
  options_ui?: { page?: string }
  options_page?: string
}

function extensionPage(extension: Extension): string | null {
  const manifest: Manifest = extension.manifest
  for (const page of [
    manifest.action?.default_popup,
    manifest.browser_action?.default_popup,
    manifest.page_action?.default_popup,
    manifest.options_ui?.page,
    manifest.options_page,
  ]) {
    if (typeof page !== 'string' || page.trim() === '') continue
    const url = URL.parse(page, extension.url)
    if (url?.protocol === 'chrome-extension:' && url.host === extension.id) return url.href
  }
  return null
}

async function readManifest(directory: string): Promise<Manifest> {
  const file = path.join(directory, 'manifest.json')
  if (!(await lstat(file).catch(() => null))?.isFile()) {
    throw new Error('请选择直接包含 manifest.json 的解压插件目录')
  }
  const manifest: unknown = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('manifest.json 格式不正确')
  }
  return manifest
}

function contains(directory: string, child: string): boolean {
  const relative = path.relative(directory, child)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function cleanup(directory: string): Promise<void> {
  return rm(directory, { recursive: true, force: true }).catch((error) => {
    console.error('[webxport] 清理插件文件失败', error)
  })
}

export class ExtensionStore {
  readonly ready: Promise<void>
  private readonly entries = new Map<string, { info: BrowserExtension; extensionId?: string }>()
  private changing = false
  error: string | null = null

  constructor(readonly directory: string, private readonly session: Session) {
    this.ready = this.restore().catch((error: Error) => {
      this.error = `无法读取用户插件目录：${error.message}`
    })
  }

  list(): BrowserExtension[] {
    return [...this.entries.values()].map(({ info }) => info)
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  }

  get(id: string): BrowserExtension | undefined {
    return this.entries.get(id)?.info
  }

  async ensureDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true })
  }

  async install(source: string): Promise<void> {
    await this.change(async () => {
      await this.ensureDirectory()
      const selected = await realpath(source)
      const root = await realpath(this.directory)
      if (contains(selected, root) || contains(root, selected)) {
        throw new Error('请选择用户插件目录之外的解压插件目录')
      }
      const manifest = await readManifest(selected)
      // Chromium 按插件目录为没有 key 的插件生成 ID，所以安装路径需要保持稳定。
      const identity = typeof manifest.key === 'string' && manifest.key.trim() !== ''
        ? `key:${Buffer.from(manifest.key, 'base64').toString('base64')}`
        : `path:${selected}`
      const id = createHash('sha256').update(identity).digest('hex')
      if (this.entries.has(id)) throw new Error('该插件已安装')
      const directory = path.join(this.directory, id)
      const staging = await mkdtemp(path.join(this.directory, '.install-'))
      try {
        await cp(selected, staging, {
          recursive: true,
          filter: async (file) => {
            if ((await lstat(file)).isSymbolicLink()) throw new Error('插件目录不能包含符号链接')
            return true
          },
        })
        await rename(staging, directory)
        try {
          await this.load(id, directory)
        } catch (error) {
          await cleanup(directory)
          throw error
        }
        this.error = null
      } finally {
        await cleanup(staging)
      }
    })
  }

  async remove(id: string): Promise<string | undefined> {
    return this.change(async () => {
      const entry = this.entries.get(id)
      if (entry === undefined) throw new Error('该插件已移除')
      const directory = path.join(this.directory, id)
      const trash = path.join(this.directory, `.removed-${randomUUID()}`)
      const moved = await rename(directory, trash).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false
        throw error
      })
      try {
        if (entry.extensionId !== undefined) this.session.extensions.removeExtension(entry.extensionId)
      } catch (error) {
        if (moved) await rename(trash, directory)
        throw error
      }
      this.entries.delete(id)
      if (moved) await cleanup(trash)
      return entry.extensionId
    })
  }

  private async change<T>(operation: () => Promise<T>): Promise<T> {
    await this.ready
    if (this.changing) throw new Error('正在处理另一个插件操作，请稍候')
    this.changing = true
    try {
      return await operation()
    } finally {
      this.changing = false
    }
  }

  private async load(id: string, directory: string): Promise<void> {
    const extension = await this.session.extensions.loadExtension(directory)
    this.entries.set(id, {
      extensionId: extension.id,
      info: {
        id,
        name: extension.name,
        version: extension.version,
        url: extensionPage(extension),
        error: null,
      },
    })
  }

  private async restore(): Promise<void> {
    await this.ensureDirectory()
    for (const entry of await readdir(this.directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue
      const directory = path.join(this.directory, entry.name)
      try {
        await this.load(entry.name, directory)
      } catch (error) {
        const manifest = await readManifest(directory).catch(() => ({} as Manifest))
        this.entries.set(entry.name, {
          info: {
            id: entry.name,
            name: typeof manifest.name === 'string' ? manifest.name : entry.name,
            version: typeof manifest.version === 'string' ? manifest.version : '',
            url: null,
            error: error instanceof Error ? error.message : String(error),
          },
        })
      }
    }
  }
}
