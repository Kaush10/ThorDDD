import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it.runIf(process.platform === 'win32')('waits for detached Electron grandchildren between self-tests', async () => {
  const work = mkdtempSync(join(tmpdir(), 'ThorDDD-verify-'));
  try {
    copyFileSync(process.execPath, join(work, 'electron.exe'));
    writeFileSync(join(work, 'index.js'), `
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
        console.log(JSON.stringify({ ok: true, checks: { tools: { fileCount: 15 } } }));
      }
    `);
    const result = spawnSync(process.execPath, [resolve('scripts/verify.mjs'), '--self-test'], {
      cwd: work,
      env: { ...process.env, ELECTRON_OVERRIDE_DIST_PATH: work },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(existsSync(join(work, 'finished'))).toBe(true);
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 10 });
  }
}, 20000);
