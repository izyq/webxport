import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { LocalServerManager, isLoopbackUrl } from '../src/local-server.js'

async function getFreePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('无法分配端口')
  const { port } = address
  server.close()
  await once(server, 'close')
  return port
}

test('isLoopbackUrl 识别本机回环地址与远端地址', () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:8787'), true)
  assert.equal(isLoopbackUrl('http://localhost:8787'), true)
  assert.equal(isLoopbackUrl('http://192.168.1.10:8787'), false)
  assert.equal(isLoopbackUrl('https://webxport.example.com'), false)
})

test('LocalServerManager 自动启动内置服务、捕获初始密码并在停止时优雅退出', async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'webxport-local-server-test-'))
  const serverDir = path.join(tempRoot, 'server')
  const srcDir = path.join(serverDir, 'src')
  const dataDir = path.join(tempRoot, 'data')
  const markerFile = path.join(tempRoot, 'clean-exit.txt')
  mkdirSync(srcDir, { recursive: true })
  mkdirSync(path.join(serverDir, 'web'), { recursive: true })

  const nodeBin = path.join(serverDir, process.platform === 'win32' ? 'node.exe' : 'node')
  symlinkSync(process.execPath, nodeBin)
  if (process.platform !== 'win32') chmodSync(nodeBin, 0o755)

  writeFileSync(
    path.join(srcDir, 'index.js'),
    `
const http = require('node:http');
const fs = require('node:fs');
const port = Number(process.env.WEBXPORT_PORT);
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: '0.1.0' }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ level: 40, email: 'admin@webxport.local', generatedPassword: 'wx_test_password', msg: '首次启动已创建管理员账号' }));
});
const shutdown = () => {
  fs.writeFileSync(${JSON.stringify(markerFile)}, 'closed');
  server.close(() => process.exit(0));
};
if (process.env.WEBXPORT_EXIT_ON_STDIN_EOF === '1') {
  process.stdin.resume();
  process.stdin.on('end', shutdown);
}
process.on('SIGTERM', shutdown);
`,
  )

  const prevBundled = process.env.WEBXPORT_BUNDLED_SERVER_DIR
  const prevData = process.env.WEBXPORT_DATA_DIR
  process.env.WEBXPORT_BUNDLED_SERVER_DIR = serverDir
  process.env.WEBXPORT_DATA_DIR = dataDir

  const occupier = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('not-webxport')
  })
  const occupiedPort = await getFreePort()
  occupier.listen(occupiedPort, '127.0.0.1')
  await once(occupier, 'listening')

  const manager = new LocalServerManager()
  try {
    assert.equal(manager.hasBundledServer(), true)

    // 目标端口被非 WebXport 程序占用且允许回退端口时，自动选择空闲端口启动
    const started = await manager.ensureRunning(`http://127.0.0.1:${occupiedPort}`, {
      allowFallbackPort: true,
    })
    assert.ok(started !== null)
    assert.equal(started.managed, true)
    assert.notEqual(started.serverUrl, `http://127.0.0.1:${occupiedPort}`)
    assert.equal(manager.hasManagedChild(), true)

    assert.deepEqual(manager.getInitialCredentials(), {
      email: 'admin@webxport.local',
      password: 'wx_test_password',
    })
    manager.clearInitialCredentials()
    assert.equal(manager.getInitialCredentials(), null)

    // 已经运行的 WebXport 服务可直接复用，不再重复启动
    const external = await manager.ensureRunning(started.serverUrl, { allowFallbackPort: false })
    assert.ok(external !== null)
    assert.equal(external.serverUrl, started.serverUrl)

    await manager.stop()
    assert.equal(manager.hasManagedChild(), false)
    assert.equal(readFileSync(markerFile, 'utf8'), 'closed')
    assert.ok(readFileSync(path.join(dataDir, 'server.log'), 'utf8').includes('wx_test_password'))
  } finally {
    await manager.stop()
    occupier.closeAllConnections()
    occupier.close()
    await once(occupier, 'close')
    if (prevBundled === undefined) delete process.env.WEBXPORT_BUNDLED_SERVER_DIR
    else process.env.WEBXPORT_BUNDLED_SERVER_DIR = prevBundled
    if (prevData === undefined) delete process.env.WEBXPORT_DATA_DIR
    else process.env.WEBXPORT_DATA_DIR = prevData
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
