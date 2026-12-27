import { execFileSync, spawnSync } from 'node:child_process';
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
const args = mode === '--smoke' ? [outfile, '--mute-audio'] : ['.', mode];
const run = (stderr) =>
  spawnSync(electron, args, {
    stdio: ['ignore', 'inherit', stderr],
    encoding: 'utf8',
    env,
    timeout: 120000,
    windowsHide: true,
  });

if (mode === '--self-test') {
  // Teardown races show up only on some runs, as a late warning after every check has passed.
  const runs = Array.from({ length: 5 }, () => run('pipe'));
  for (const { status, stderr } of runs) {
    if (stderr) console.error(stderr);
    if (status !== 0 || stderr) process.exitCode = 1;
  }
  const parents = runs.map(({ pid }) => `ParentProcessId=${pid}`).join(' OR ');
  const orphans = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter "Name='electron.exe' AND (${parents})").ProcessId`,
    ],
    { encoding: 'utf8', windowsHide: true },
  ).trim();
  if (orphans) {
    console.error('Electron processes outlived their self-test:', orphans);
    process.exitCode = 1;
  }
  console.log(
    process.exitCode ? 'Self-test failed.' : `${runs.length} clean self-tests, no leftovers.`,
  );
} else process.exitCode = run('inherit').status ?? 1;
