import { copyFileSync } from 'node:fs'
import { build } from 'esbuild'

await build({
  entryPoints: {
    'capture-smoke': 'test/capture-smoke.ts',
    'browser-preload': 'src/browser-preload.ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  outdir: 'dist-test',
  outExtension: { '.js': '.cjs' },
  sourcemap: true,
  logLevel: 'info',
})

for (const file of ['browser.html', 'browser.js']) {
  copyFileSync(`src/${file}`, `dist-test/${file}`)
}
