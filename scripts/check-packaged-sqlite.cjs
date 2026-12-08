// Run with the Linux package's Node and pass the extracted package directory.
// server/node --expose-gc --stress-compaction check-packaged-sqlite.cjs <package-dir>
const assert = require('node:assert/strict')
const path = require('node:path')
const vm = require('node:vm')

const packageDir = process.argv[2]
assert.ok(packageDir, '请指定解压后的 WebXport 目录')
assert.equal(typeof global.gc, 'function', '请用包内 Node 并传入 --expose-gc')
const Database = require(path.resolve(packageDir, 'server/node_modules/better-sqlite3'))
const db = new Database(':memory:')

let rounds = 0
function exerciseStatementCleanup() {
  for (let i = 0; i < 500; i += 1) {
    db.prepare('SELECT 1').get()
  }

  // Trigger GC with statements pending and a V8 context that has no Node Environment.
  vm.runInNewContext(`
    for (let i = 0; i < 500; i += 1) {
      Array.from({ length: 1000 }, (_, value) => ({ value }))
    }
    gc()
  `)

  rounds += 1
  if (rounds < 20) {
    setImmediate(exerciseStatementCleanup)
    return
  }

  assert.equal(db.prepare('SELECT 1 AS value').get().value, 1)
  db.close()
  console.log('SQLite 语句回收验证通过')
}

setImmediate(exerciseStatementCleanup)
