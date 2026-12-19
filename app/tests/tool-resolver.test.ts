import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AdbClient,
  buildDualScrcpyArgs,
  classifyToolHealthError,
  createDefaultSettings,
  FakeClock,
  FakeCommandRunner,
  InMemoryFileSystem,
  NodeFileSystemPort,
  ScrcpySupervisor,
  TOOL_MANIFEST,
  ToolResolver,
} from '../src/core';

describe('Bundled ToolResolver & Path-With-Spaces Isolation', () => {
  // Chaos Matrix #6
  it('resolves packaged resources/bin/ with spaces and verifies all 15 manifest files', async () => {
    const fs = new InMemoryFileSystem();
    const resourcesPath = 'C:\\Program Files\\ThorDDD App\\resources';
    const expectedBinDir = path.join(resourcesPath, 'bin');
    fs.seedValidToolBinDir(expectedBinDir);

    const resolver = new ToolResolver(fs);
    const report = await resolver.verify({
      isPackaged: true,
      resourcesPath,
    });

    expect(report.ok).toBe(true);
    expect(report.paths.binDir).toBe(expectedBinDir);
    expect(report.paths.adbPath).toBe(path.join(expectedBinDir, 'adb.exe'));
    expect(report.paths.scrcpyPath).toBe(path.join(expectedBinDir, 'scrcpy.exe'));
    expect(report.paths.scrcpyServerPath).toBe(path.join(expectedBinDir, 'scrcpy-server'));
    expect(report.paths.virtualDesktopPath).toBe(
      path.join(expectedBinDir, 'VirtualDesktop11-24H2.exe'),
    );
    expect(report.virtualDesktopAvailable).toBe(true);
    expect(report.missingRequired).toEqual([]);
    expect(report.corruptFiles).toEqual([]);
    expect(report.files).toHaveLength(TOOL_MANIFEST.length);
    expect(report.files.every((f) => f.exists)).toBe(true);
  });

  // Chaos Matrix #7 (also verifies real repo bin/ statically with read-only SHA-256 check, zero execution)
  it('resolves dev repo bin/ and verifies all 15 baseline SHA-256 hashes statically', async () => {
    const appRoot = path.resolve(import.meta.dirname, '..');
    const resolver = new ToolResolver(new NodeFileSystemPort());
    const report = await resolver.verify({
      isPackaged: false,
      appRoot,
      verifySha256: true,
      strictSha256: true,
      requireLicense: true,
    });

    expect(report.ok).toBe(true);
    expect(report.virtualDesktopAvailable).toBe(true);
    expect(report.missingRequired).toEqual([]);
    expect(report.corruptFiles).toEqual([]);
    expect(report.files).toHaveLength(15);
    expect(report.files.every((f) => f.exists && f.sha256Match === true)).toBe(true);
  });

  // Chaos Matrix #8
  it('detects missing required DLL (SDL3.dll) and classifies as TOOLS_MISSING', async () => {
    const fs = new InMemoryFileSystem();
    const binDir = 'C:\\ThorDDD\\bin';
    fs.seedValidToolBinDir(binDir, { omit: ['SDL3.dll'] });

    const resolver = new ToolResolver(fs);
    const report = await resolver.verify({ binDirOverride: binDir });

    expect(report.ok).toBe(false);
    expect(report.missingRequired).toContain('SDL3.dll');
    const err = classifyToolHealthError(report);
    expect(err?.code).toBe('TOOLS_MISSING');
    expect(err?.details).toContain('SDL3.dll');
  });

  // Chaos Matrix #9
  it('detects zero-byte corrupt binary (scrcpy.exe) and classifies as TOOLS_CORRUPT', async () => {
    const fs = new InMemoryFileSystem();
    const binDir = 'C:\\ThorDDD\\bin';
    fs.seedValidToolBinDir(binDir, { zeroByte: ['scrcpy.exe'] });

    const resolver = new ToolResolver(fs);
    const report = await resolver.verify({ binDirOverride: binDir });

    expect(report.ok).toBe(false);
    expect(report.missingRequired).toEqual([]);
    expect(report.corruptFiles).toContain('scrcpy.exe');
    const err = classifyToolHealthError(report);
    expect(err?.code).toBe('TOOLS_CORRUPT');
    expect(err?.details).toContain('scrcpy.exe');
  });

  it('flags SHA-256 mismatch as corrupt in strict mode and warning in non-strict mode', async () => {
    const fs = new InMemoryFileSystem();
    const binDir = 'C:\\ThorDDD\\bin';
    fs.seedValidToolBinDir(binDir);

    const resolver = new ToolResolver(fs);

    const warnReport = await resolver.verify({
      binDirOverride: binDir,
      verifySha256: true,
      strictSha256: false,
    });
    expect(warnReport.ok).toBe(true);
    expect(warnReport.warnings.length).toBeGreaterThan(0);

    const strictReport = await resolver.verify({
      binDirOverride: binDir,
      verifySha256: true,
      strictSha256: true,
    });
    expect(strictReport.ok).toBe(false);
    expect(strictReport.corruptFiles).toContain('adb.exe');
    expect(classifyToolHealthError(strictReport)?.code).toBe('TOOLS_CORRUPT');
  });

  // Chaos Matrix #10
  it('degrades gracefully when VirtualDesktop11-24H2.exe is missing', async () => {
    const fs = new InMemoryFileSystem();
    const binDir = 'C:\\ThorDDD\\bin';
    fs.seedValidToolBinDir(binDir, { omit: ['VirtualDesktop11-24H2.exe'] });

    const resolver = new ToolResolver(fs);
    const report = await resolver.verify({ binDirOverride: binDir });

    expect(report.ok).toBe(true);
    expect(report.virtualDesktopAvailable).toBe(false);
    expect(report.missingRequired).toEqual([]);
    expect(report.warnings.some((w) => w.includes('VirtualDesktop11-24H2.exe'))).toBe(true);
  });

  // Chaos Matrix #11 (+ spaces, &, and parentheses safety)
  it('preserves raw unquoted paths, argv, and env isolation with spaces, &, and parentheses', async () => {
    const fs = new InMemoryFileSystem();
    const trickyBinDir = 'C:\\Temp\\ThorDDD & Clean Test (v1.0)\\resources\\bin';
    fs.seedValidToolBinDir(trickyBinDir);

    const resolver = new ToolResolver(fs);
    const report = await resolver.verify({
      env: { THORDDD_BIN_DIR: trickyBinDir },
    });
    expect(report.ok).toBe(true);
    expect(report.paths.binDir).toBe(trickyBinDir);

    const clock = new FakeClock();
    const runner = new FakeCommandRunner({ clock });
    const adb = new AdbClient({ runner, tools: report.paths, clock });
    const supervisor = new ScrcpySupervisor({ runner, tools: report.paths, clock });

    await adb.listDevices();
    const { topArgs } = buildDualScrcpyArgs({
      serial: 'THOR2026A01',
      bottomDisplayId: 4,
      topWindowOrigin: { x: 64, y: 64 },
      bottomWindowOrigin: { x: 64, y: 1504 },
      fullscreen: true,
      settings: createDefaultSettings(),
    });
    const proc = supervisor.spawnScreen('top', topArgs);
    proc.disposeListeners();

    const adbCall = runner.calls.find((c) => c.kind === 'exec');
    const scrcpyCall = runner.calls.find((c) => c.kind === 'spawn');

    expect(adbCall?.file).toBe(path.join(trickyBinDir, 'adb.exe'));
    expect(adbCall?.cwd).toBe(trickyBinDir);
    expect(adbCall?.env?.ADB).toBe(path.join(trickyBinDir, 'adb.exe'));
    expect(adbCall?.env?.SCRCPY_SERVER_PATH).toBe(path.join(trickyBinDir, 'scrcpy-server'));

    expect(scrcpyCall?.file).toBe(path.join(trickyBinDir, 'scrcpy.exe'));
    expect(scrcpyCall?.file.startsWith('"')).toBe(false);
    expect(scrcpyCall?.cwd).toBe(trickyBinDir);
    expect(scrcpyCall?.env?.ADB).toBe(path.join(trickyBinDir, 'adb.exe'));
    expect(scrcpyCall?.env?.SCRCPY_SERVER_PATH).toBe(path.join(trickyBinDir, 'scrcpy-server'));
    expect(scrcpyCall?.args).toContain('--window-title=Thor Top Screen');
    expect(scrcpyCall?.args.some((arg) => arg.includes('"'))).toBe(false);
  });

  it('handles TOCTOU ENOENT and EBUSY/EACCES during SHA-256 verification without rejecting', async () => {
    const binDir = 'C:\\ThorDDD\\bin';

    const makeToctouFs = (failByName: Record<string, NodeJS.ErrnoException>) => {
      const mem = new InMemoryFileSystem();
      mem.seedValidToolBinDir(binDir);
      return {
        exists: (p: string) => mem.exists(p),
        stat: (p: string) => mem.stat(p),
        readFile: (p: string) => mem.readFile(p),
        writeFileAtomic: (p: string, c: string) => mem.writeFileAtomic(p, c),
        mkdir: (p: string) => mem.mkdir(p),
        rename: (a: string, b: string) => mem.rename(a, b),
        unlink: (p: string) => mem.unlink(p),
        computeSha256: async (filePath: string) => {
          const base = path.basename(filePath);
          const err = failByName[base];
          if (err) {
            throw err;
          }
          return mem.computeSha256(filePath);
        },
      };
    };

    const enoentErr = Object.assign(new Error('vanished'), { code: 'ENOENT' });
    const ebusyErr = Object.assign(new Error('av lock'), { code: 'EBUSY' });
    const eaccesErr = Object.assign(new Error('permission denied'), { code: 'EACCES' });

    // Required DLL vanishes between stat and computeSha256 -> TOOLS_MISSING
    const enoentReport = await new ToolResolver(makeToctouFs({ 'SDL3.dll': enoentErr })).verify({
      binDirOverride: binDir,
      verifySha256: true,
    });
    expect(enoentReport.ok).toBe(false);
    expect(enoentReport.missingRequired).toContain('SDL3.dll');
    expect(enoentReport.files.find((f) => f.filename === 'SDL3.dll')?.exists).toBe(false);
    expect(classifyToolHealthError(enoentReport)?.code).toBe('TOOLS_MISSING');

    // Required executable locked by antivirus -> TOOLS_CORRUPT
    const ebusyReport = await new ToolResolver(makeToctouFs({ 'scrcpy.exe': ebusyErr })).verify({
      binDirOverride: binDir,
      verifySha256: true,
      strictSha256: false,
    });
    expect(ebusyReport.ok).toBe(false);
    expect(ebusyReport.corruptFiles).toContain('scrcpy.exe');
    expect(ebusyReport.warnings.some((w) => w.includes('scrcpy.exe') && w.includes('EBUSY'))).toBe(
      true,
    );
    expect(classifyToolHealthError(ebusyReport)?.code).toBe('TOOLS_CORRUPT');

    // Optional VirtualDesktop11-24H2.exe vanishes or is locked -> graceful degradation
    const vdLockedReport = await new ToolResolver(
      makeToctouFs({ 'VirtualDesktop11-24H2.exe': eaccesErr }),
    ).verify({
      binDirOverride: binDir,
      verifySha256: true,
    });
    expect(vdLockedReport.ok).toBe(true);
    expect(vdLockedReport.virtualDesktopAvailable).toBe(false);
    expect(
      vdLockedReport.warnings.some(
        (w) => w.includes('VirtualDesktop11-24H2.exe') && w.includes('EACCES'),
      ),
    ).toBe(true);

    const vdVanishedReport = await new ToolResolver(
      makeToctouFs({ 'VirtualDesktop11-24H2.exe': enoentErr }),
    ).verify({
      binDirOverride: binDir,
      verifySha256: true,
    });
    expect(vdVanishedReport.ok).toBe(true);
    expect(vdVanishedReport.virtualDesktopAvailable).toBe(false);

    // License file respects requireLicense flag on EACCES
    const optionalLicenseReport = await new ToolResolver(
      makeToctouFs({ 'LICENSE.txt': eaccesErr }),
    ).verify({
      binDirOverride: binDir,
      verifySha256: true,
      requireLicense: false,
    });
    expect(optionalLicenseReport.ok).toBe(true);
    expect(optionalLicenseReport.corruptFiles).toEqual([]);

    const requiredLicenseReport = await new ToolResolver(
      makeToctouFs({ 'LICENSE.txt': eaccesErr }),
    ).verify({
      binDirOverride: binDir,
      verifySha256: true,
      requireLicense: true,
    });
    expect(requiredLicenseReport.ok).toBe(false);
    expect(requiredLicenseReport.corruptFiles).toContain('LICENSE.txt');
  });
});
