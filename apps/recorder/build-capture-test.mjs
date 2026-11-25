import { build } from 'esbuild'

await build({
  entryPoints: ['test/capture-smoke.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  outfile: 'dist-test/capture-smoke.cjs',
  sourcemap: true,
  logLevel: 'info',
})
