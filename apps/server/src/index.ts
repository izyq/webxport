import { buildApp } from './app.js'
import { loadConfig } from './config.js'

const config = loadConfig({ env: process.env, cwd: process.cwd() })
const handle = await buildApp(config)

const shutdown = async (signal: string): Promise<void> => {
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

await handle.app.listen({ host: config.host, port: config.port })
handle.app.log.info(
  { host: config.host, port: config.port, publicUrl: config.publicUrl },
  'webxport 已启动',
)
