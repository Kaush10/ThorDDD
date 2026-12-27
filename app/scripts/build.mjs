import { build } from 'esbuild';
await build({
  entryPoints: ['src/main/index.ts', 'src/preload/index.ts'],
  bundle: true,
  minify: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  external: ['electron'],
  outdir: 'dist-electron',
  outExtension: { '.js': '.cjs' },
});
