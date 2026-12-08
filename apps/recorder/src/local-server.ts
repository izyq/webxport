import { spawn, type ChildProcess } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

export interface BundledServerPaths {
  readonly serverDir: string
  readonly nodeExecutable: string
  readonly entryScript: string
  readonly webDistDir: string
}

export interface InitialCredentials {
  readonly email: string
  readonly password: string
}

export interface EnsureServerResult {
  readonly serverUrl: string
  readonly managed: boolean
}

const DEFAULT_PORT = 8787
const HEALTH_TIMEOUT_MS = 800
const STARTUP_TIMEOUT_MS = 15_000
const STARTUP_POLL_MS = 150
const STOP_TIMEOUT_MS = 3_000
const MAX_LOG_BYTES = 5 * 1024 * 1024

export function isLoopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

function portOfUrl(raw: string): number {
  const parsed = new URL(raw)
  if (parsed.port !== '') return Number(parsed.port)
  return parsed.protocol === 'https:' ? 443 : 80
}

export function findBundledServer(): BundledServerPaths | null {
  const execDir = path.dirname(process.execPath)
  const candidates: string[] = []
  const override = process.env.WEBXPORT_BUNDLED_SERVER_DIR?.trim()
  if (override) candidates.push(path.resolve(override))
  // Windows 免安装版把 WebXport.exe 放在根目录；Linux 离线包把二进制放在 desktop/ 子目录。
  candidates.push(path.join(execDir, 'server'), path.resolve(execDir, '..', 'server'))

  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node'
  for (const serverDir of candidates) {
    const nodeExecutable = path.join(serverDir, nodeName)
    const entryScript = path.join(serverDir, 'src', 'index.js')
    const webDistDir = path.join(serverDir, 'web')
    if (existsSync(nodeExecutable) && existsSync(entryScript)) {
      return { serverDir, nodeExecutable, entryScript, webDistDir }
    }
  }
  return null
}

export function defaultServerDataDir(): string {
  const override = process.env.WEBXPORT_DATA_DIR?.trim()
  if (override) return path.resolve(override)
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    return path.join(base, 'WebXport', 'Server')
  }
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
  return path.join(base, 'webxport', 'server')
}

export async function isWebxportHealthy(serverUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${serverUrl}/api/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    })
    if (!response.ok) return false
    const body = (await response.json()) as { ok?: unknown; version?: unknown }
    return body.ok === true && typeof body.version === 'string'
  } catch {
    return false
  }
}

function isTcpPortFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => {
      resolve(false)
    })
    server.once('listening', () => {
      server.close(() => {
        resolve(true)
      })
    })
    server.listen(port, host)
  })
}

function findFreePort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.once('listening', () => {
      const address = server.address()
      server.close(() => {
        if (address === null || typeof address === 'string') {
          reject(new Error('无法分配本地空闲端口'))
          return
        }
        resolve(address.port)
      })
    })
    server.listen(0, host)
  })
}

function openServerLog(dataDir: string): ReturnType<typeof createWriteStream> {
  mkdirSync(dataDir, { recursive: true })
  const logFile = path.join(dataDir, 'server.log')
  try {
    if (existsSync(logFile) && statSync(logFile).size > MAX_LOG_BYTES) {
      renameSync(logFile, `${logFile}.1`)
    }
  } catch {
    // 忽略日志轮转异常，继续写入当前日志文件
  }
  return createWriteStream(logFile, { flags: 'a' })
}

function parseBootstrapLine(line: string): InitialCredentials | null {
  if (!line.includes('generatedPassword')) return null
  try {
    const parsed = JSON.parse(line) as { email?: unknown; generatedPassword?: unknown }
    if (typeof parsed.email === 'string' && typeof parsed.generatedPassword === 'string') {
      return { email: parsed.email, password: parsed.generatedPassword }
    }
  } catch {
    // 非 JSON 日志行忽略
  }
  return null
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 管理内置本地服务端进程：按需启动、捕获首次管理员密码、退出时优雅关闭。 */
export class LocalServerManager {
  private child: ChildProcess | null = null
  private childUrl: string | null = null
  private initialCredentials: InitialCredentials | null = null
  private pendingStart: Promise<EnsureServerResult | null> | null = null

  hasBundledServer(): boolean {
    return findBundledServer() !== null
  }

  hasManagedChild(): boolean {
    return this.child !== null && this.child.exitCode === null
  }

  getInitialCredentials(): InitialCredentials | null {
    return this.initialCredentials
  }

  clearInitialCredentials(): void {
    this.initialCredentials = null
  }

  async ensureRunning(
    targetUrl = `http://127.0.0.1:${DEFAULT_PORT}`,
    options: { readonly allowFallbackPort: boolean } = { allowFallbackPort: false },
  ): Promise<EnsureServerResult | null> {
    if (this.pendingStart !== null) {
      return await this.pendingStart
    }
    const task = this.ensureRunningInternal(targetUrl, options)
    this.pendingStart = task
    try {
      return await task
    } finally {
      if (this.pendingStart === task) {
        this.pendingStart = null
      }
    }
  }

  private async ensureRunningInternal(
    targetUrl: string,
    options: { readonly allowFallbackPort: boolean },
  ): Promise<EnsureServerResult | null> {
    if (!isLoopbackUrl(targetUrl)) {
      return { serverUrl: targetUrl, managed: false }
    }
    if (this.hasManagedChild() && this.childUrl !== null) {
      if (this.childUrl === targetUrl || options.allowFallbackPort) {
        if (await isWebxportHealthy(this.childUrl)) {
          return { serverUrl: this.childUrl, managed: true }
        }
      }
    }
    if (await isWebxportHealthy(targetUrl)) {
      return { serverUrl: targetUrl, managed: false }
    }
    const bundled = findBundledServer()
    if (bundled === null) {
      return null
    }

    let port = portOfUrl(targetUrl)
    if (!(await isTcpPortFree('127.0.0.1', port))) {
      if (!options.allowFallbackPort) {
        throw new Error(`本地端口 ${port} 已被其他程序占用，请释放端口或改用其他地址`)
      }
      port = await findFreePort('127.0.0.1')
    }

    await this.stop()
    return await this.spawnAndWait(bundled, port)
  }

  private async spawnAndWait(
    bundled: BundledServerPaths,
    port: number,
  ): Promise<EnsureServerResult> {
    const dataDir = defaultServerDataDir()
    const logStream = openServerLog(dataDir)
    const serverUrl = `http://127.0.0.1:${port}`
    const tailLines: string[] = []
    let stdoutBuffer = ''
    let exitedMessage: string | null = null

    const recordLine = (line: string): void => {
      if (line.trim() === '') return
      tailLines.push(line)
      if (tailLines.length > 20) tailLines.shift()
      const credentials = parseBootstrapLine(line)
      if (credentials !== null) {
        this.initialCredentials = credentials
      }
    }

    const child = spawn(bundled.nodeExecutable, [bundled.entryScript], {
      cwd: bundled.serverDir,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        WEBXPORT_HOST: '127.0.0.1',
        WEBXPORT_PORT: String(port),
        WEBXPORT_DATA_DIR: dataDir,
        WEBXPORT_WEB_DIST: bundled.webDistDir,
        WEBXPORT_EXIT_ON_STDIN_EOF: '1',
      },
    })

    this.child = child
    this.childUrl = serverUrl

    child.stdout?.on('data', (chunk: Buffer) => {
      logStream.write(chunk)
      stdoutBuffer += chunk.toString('utf8')
      let newlineIndex = stdoutBuffer.indexOf('\n')
      while (newlineIndex >= 0) {
        recordLine(stdoutBuffer.slice(0, newlineIndex))
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1)
        newlineIndex = stdoutBuffer.indexOf('\n')
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      logStream.write(chunk)
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        recordLine(line)
      }
    })

    child.once('error', (error) => {
      exitedMessage = error.message
      logStream.end()
    })

    child.once('exit', (code, signal) => {
      if (stdoutBuffer !== '') recordLine(stdoutBuffer)
      if (this.child === child) {
        this.child = null
        this.childUrl = null
      }
      exitedMessage =
        signal !== null ? `本地服务被信号 ${signal} 终止` : `本地服务已退出（退出码 ${code ?? 0}）`
      logStream.end()
    })

    const deadline = Date.now() + STARTUP_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (exitedMessage !== null) {
        const detail = tailLines.slice(-5).join('\n')
        throw new Error(detail === '' ? exitedMessage : `${exitedMessage}\n${detail}`)
      }
      if (await isWebxportHealthy(serverUrl)) {
        return { serverUrl, managed: true }
      }
      await delay(STARTUP_POLL_MS)
    }

    await this.stop()
    throw new Error(`本地服务启动超时（${STARTUP_TIMEOUT_MS / 1000}s），请查看日志：${path.join(dataDir, 'server.log')}`)
  }

  async stop(): Promise<void> {
    const child = this.child
    if (child === null) return
    this.child = null
    this.childUrl = null
    if (child.exitCode !== null) return

    await new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        resolve()
      }
      const timer = setTimeout(() => {
        try {
          child.kill(process.platform === 'win32' ? undefined : 'SIGKILL')
        } catch {
          // 进程可能已退出
        }
        finish()
      }, STOP_TIMEOUT_MS)

      child.once('exit', () => {
        clearTimeout(timer)
        finish()
      })

      try {
        child.stdin?.end()
        if (process.platform !== 'win32') {
          child.kill('SIGTERM')
        }
      } catch {
        clearTimeout(timer)
        finish()
      }
    })
  }
}
