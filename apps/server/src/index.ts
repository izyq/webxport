import { buildApp } from './app.js'
import { loadConfig } from './config.js'

const config = loadConfig({ env: process.env, cwd: process.cwd() })
const handle = await buildApp(config)

let shuttingDown = false
const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return
  shuttingDown = true
  handle.app.log.info({ signal }, '正在关闭服务')
  await handle.close()
  process.exit(0)
}

process.on('SIGINT', () => {
  void shutdown('SIGINT')
})
process.on('SIGTERM', () => {
  void shutdown('SIGTERM')
})
if (process.env.WEBXPORT_EXIT_ON_STDIN_EOF === '1') {
  process.stdin.resume()
  process.stdin.on('end', () => {
    void shutdown('STDIN_EOF')
  })
}

await handle.app.listen({ host: config.host, port: config.port })
handle.app.log.info(
  { host: config.host, port: config.port, publicUrl: config.publicUrl },
  'webxport 已启动',
)
