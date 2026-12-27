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
const args = mode === '--smoke' ? [outfile, '--mute-audio'] : ['.', mode, '--mute-audio'];
const run = (stderr) =>
  spawnSync(electron, args, {
    stdio: ['ignore', mode === '--self-test' ? 'pipe' : 'inherit', stderr],
    encoding: 'utf8',
    env,
    timeout: 120000,
    windowsHide: true,
  });

function checkLeftoverElectrons(pids) {
  const valid = pids.filter(Boolean);
  if (valid.length === 0) return '';
  const parents = valid.map((pid) => `ParentProcessId=${pid}`).join(' OR ');
  return execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter "Name='electron.exe' AND (${parents})").ProcessId`,
    ],
    { encoding: 'utf8', windowsHide: true },
  ).trim();
}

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
  const orphans = checkLeftoverElectrons(runs.map(({ pid }) => pid));
  if (orphans) {
    console.error('Electron processes outlived their self-test:', orphans);
    process.exitCode = 1;
  }
  console.log(
    process.exitCode ? 'Self-test failed.' : `${runs.length} clean self-tests, no leftovers.`,
  );
} else {
  const result = run('inherit');
  const orphans = checkLeftoverElectrons([result.pid]);
  if (orphans) {
    console.error('Electron processes outlived verification:', orphans);
    process.exitCode = 1;
  } else {
    process.exitCode = result.status ?? 1;
  }
}
