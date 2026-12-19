import { spawnSync } from 'node:child_process';
import electron from 'electron';
import { build } from 'esbuild';
const mode = process.argv[2];
if (!['--capture-demo', '--self-test', '--smoke'].includes(mode))
  throw Error('Expected a hardware-free verification mode');
const outfile = 'out/desktop-smoke.cjs';
if (mode === '--smoke')
  await build({
    entryPoints: ['tests/desktop-smoke.ts'],
    bundle: true,
    external: ['electron'],
    platform: 'node',
    outfile,
  });
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawnSync(electron, mode === '--smoke' ? [outfile] : ['.', mode], {
  stdio: 'inherit',
  env,
  timeout: 120000,
});
process.exitCode = child.status ?? 1;
