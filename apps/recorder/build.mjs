import { copyFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const dir = path.dirname(fileURLToPath(import.meta.url))
const outdir = path.resolve(dir, process.argv[2] ?? 'dist')

await build({
  entryPoints: [
    path.join(dir, 'src/main.ts'),
    path.join(dir, 'src/preload.ts'),
    path.join(dir, 'src/browser-preload.ts'),
    path.join(dir, 'src/setup-preload.ts'),
  ],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  outdir,
  outExtension: { '.js': '.cjs' },
  sourcemap: true,
  logLevel: 'info',
})

for (const file of ['browser.html', 'browser.js', 'setup.html', 'setup.js']) {
  copyFileSync(path.join(dir, 'src', file), path.join(outdir, file))
}
