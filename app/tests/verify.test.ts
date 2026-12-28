import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';

const args = [resolve('scripts/verify.mjs'), '--self-test'];

function verificationTest(
  name: string,
  script: string,
  run: (work: string) => void | Promise<void>,
) {
  it.runIf(process.platform === 'win32')(
    name,
    async () => {
      const work = mkdtempSync(join(tmpdir(), 'ThorDDD-verify-'));
      let passed = false;
      try {
        copyFileSync(process.execPath, join(work, 'electron.exe'));
        writeFileSync(join(work, 'index.js'), script);
        await run(work);
        passed = true;
      } finally {
        // Windows can hold the directory briefly while the verification job exits.
        try {
          await vi.waitFor(() => rmSync(work, { recursive: true, force: true }), {
            timeout: 10_000,
          });
        } catch (error) {
          if (passed) throw error;
          console.warn('Could not remove verification fixture', error);
        }
      }
    },
    60_000,
  );
}

const options = (work: string) => ({
  cwd: work,
  env: { ...process.env, ELECTRON_OVERRIDE_DIST_PATH: work },
  windowsHide: true,
});

function verify(work: string) {
  const result = spawnSync(process.execPath, args, {
    ...options(work),
    encoding: 'utf8',
    timeout: 45_000,
  });
  if (result.error) throw result.error;
  expect(result.stderr).toBe('');
  return result.status;
}

verificationTest(
  'waits for detached Electron grandchildren between self-tests',
  `
    const fs = require('node:fs');
    const options = { stdio: 'ignore', windowsHide: true };
    if (process.argv[2] === 'helper') {
      require('node:child_process').spawn(process.execPath, ['.', 'worker'], { ...options, detached: true }).unref();
    } else if (process.argv[2] === 'worker') {
      setTimeout(() => fs.renameSync('pending', 'finished'), 1000);
    } else {
      if (fs.existsSync('pending')) console.error('Previous worker still running');
      else if (!fs.existsSync('finished')) {
        fs.writeFileSync('pending', '');
        require('node:child_process').execFileSync(process.execPath, ['.', 'helper'], options);
      }
      console.log();
      console.log(JSON.stringify({ ok: true, checks: { tools: { fileCount: 15 } } }));
    }
  `,
  (work) => {
    expect(verify(work)).toBe(0);
    expect(existsSync(join(work, 'finished'))).toBe(true);
  },
);

verificationTest(
  'rejects a silent run even when another run prints two successful reports',
  `
    const fs = require('node:fs');
    fs.appendFileSync('runs', 'x');
    const run = fs.statSync('runs').size;
    if (run !== 2) console.log('{"ok":true}');
    if (run === 1) console.log('{"ok":true}');
  `,
  (work) => expect(verify(work)).toBe(1),
);

verificationTest(
  'ends a detached worker when the verifier is terminated',
  `
    if (process.argv[2] === 'worker') {
      require('node:fs').writeFileSync('pid', String(process.pid));
      setTimeout(() => {}, 12000);
    } else {
      require('node:child_process').spawn(process.execPath, ['.', 'worker'],
        { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
  `,
  async (work) => {
    const verifier = spawn(process.execPath, args, { ...options(work), stdio: 'ignore' });
    const exited = once(verifier, 'exit');
    let pid: number;
    try {
      pid = await vi.waitFor(
        () => {
          const id = Number(readFileSync(join(work, 'pid'), 'utf8'));
          expect(id).toBeGreaterThan(0);
          process.kill(id, 0);
          return id;
        },
        { timeout: 35_000 },
      );
    } finally {
      verifier.kill();
      await exited;
    }
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/), {
      timeout: 5_000,
    });
  },
);
