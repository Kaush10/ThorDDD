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
delete env.NODE_OPTIONS;
const args = mode === '--smoke' ? [outfile, '--mute-audio'] : ['.', mode, '--mute-audio'];
// On Windows Start-Process -Wait waits for the whole job, even when a helper's parent
// has already exited. A snapshot by parent PID after all five runs misses those helpers.
const launcher = [
  '-NoProfile', '-NonInteractive', '-Command',
  `$ErrorActionPreference = 'Stop'
   $app = Start-Process -FilePath $env:THOR_ELECTRON -ArgumentList '${args.join(' ')}' -NoNewWindow -PassThru -Wait
   exit $app.ExitCode`,
];
const run = (stderr) =>
  spawnSync('powershell.exe', launcher, {
    stdio: ['ignore', mode === '--self-test' ? 'pipe' : 'inherit', stderr],
    encoding: 'utf8',
    env: { ...env, THOR_ELECTRON: electron },
    timeout: 120000,
    windowsHide: true,
  });

if (mode === '--self-test') {
  // Teardown races show up only on some runs, as a late warning after every check has passed.
  const runs = Array.from({ length: 5 }, () => run('pipe'));
  for (const { status, stdout, stderr } of runs) {
    if (stdout) process.stdout.write(stdout);
    if (stderr) console.error(stderr);
    let parsedOk = false;
    try {
      const line = (stdout || '').trim().split('\n').pop() || '';
      parsedOk = JSON.parse(line).ok === true;
    } catch {
      parsedOk = false;
    }
    if (status !== 0 || stderr || !parsedOk) process.exitCode = 1;
  }
  console.log(
    process.exitCode ? 'Self-test failed.' : `${runs.length} clean self-tests, no leftovers.`,
  );
} else {
  const result = run('inherit');
  process.exitCode = result.status ?? 1;
}
