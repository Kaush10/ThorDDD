import { EventEmitter } from 'node:events';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import {
  AdbClient,
  buildBundledToolPaths,
  DEFAULT_VIRTUAL_DESKTOP_NAME,
  FakeClock,
  FakeCommandRunner,
  isValidSessionJournal,
  LogBuffer,
  NodeCommandRunner,
  NodeFileSystemPort,
  parseCurrentDesktopResult,
  SleepAbortedError,
  SystemClock,
  VirtualDesktopManager,
  type SessionJournal,
} from '../src/core';
import type { Commands } from '../src/shared';

function makeValidJournal(overrides: Partial<SessionJournal> = {}): SessionJournal {
  return {
    schemaVersion: 1,
    sessionId: 'session-1',
    dirty: true,
    pendingAndroidRestore: true,
    pendingDesktopCleanup: false,
    deviceSerial: 'THOR2026A01',
    bottomDisplayId: 4,
    originalStayOnValue: 0,
    appliedOverrides: { width: 720, height: 1920, density: 200 },
    scrcpyPids: { top: 1001, bottom: 1002 },
    virtualDesktop: { enabled: true, createdName: 'ThorDDD', originalIndex: 0 },
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  };
}

describe('Core I/O, Parsers, Journal, LogBuffer, IPC & Self-Test Hardening', () => {
  it('SystemClock.sleep guards NaN, Infinity, and negative values while honoring AbortSignal', async () => {
    const clock = new SystemClock();
    await expect(clock.sleep(Number.NaN)).resolves.toBeUndefined();
    await expect(clock.sleep(Number.POSITIVE_INFINITY)).resolves.toBeUndefined();
    await expect(clock.sleep(Number.NEGATIVE_INFINITY)).resolves.toBeUndefined();
    await expect(clock.sleep(0)).resolves.toBeUndefined();
    await expect(clock.sleep(-50)).resolves.toBeUndefined();

    const controller = new AbortController();
    controller.abort();
    await expect(clock.sleep(Number.NaN, controller.signal)).rejects.toThrow(SleepAbortedError);
  });

  it('NodeFileSystemPort.writeFileAtomic retries transient Windows rename locks and cleans up temp files on close/rename failure', async () => {
    const tempDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'thorddd-w4-io-'));
    try {
      const targetFile = path.join(tempDir, 'state.json');
      const clock = new FakeClock({ instantSleep: true });
      const nodeFs = new NodeFileSystemPort({
        clock,
        renameMaxAttempts: 4,
        renameBaseDelayMs: 25,
      });

      // 1. Transient EPERM then EBUSY then success
      const realRename = fsPromises.rename.bind(fsPromises);
      let renameCalls = 0;
      const renameSpy = vi.spyOn(fsPromises, 'rename').mockImplementation(async (oldP, newP) => {
        renameCalls += 1;
        if (renameCalls === 1) {
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        }
        if (renameCalls === 2) {
          throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
        }
        return realRename(oldP, newP);
      });

      const startNow = clock.now();
      await nodeFs.writeFileAtomic(targetFile, '{"ok":true}\n');
      expect(renameCalls).toBe(3);
      // 25ms + 50ms exponential backoff
      expect(clock.now() - startNow).toBe(75);
      expect(await fsPromises.readFile(targetFile, 'utf8')).toBe('{"ok":true}\n');
      renameSpy.mockRestore();

      // 2. Exhausted EACCES retries must unlink temp file and rethrow
      const alwaysEacces = vi.spyOn(fsPromises, 'rename').mockImplementation(async () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      });
      await expect(nodeFs.writeFileAtomic(targetFile, '{"fail":1}\n')).rejects.toThrow(
        'permission denied',
      );
      expect(alwaysEacces).toHaveBeenCalledTimes(4);
      alwaysEacces.mockRestore();
      expect(await fsPromises.readFile(targetFile, 'utf8')).toBe('{"ok":true}\n');
      expect((await fsPromises.readdir(tempDir)).filter((f) => f.includes('.tmp.'))).toEqual([]);

      // 3. handle.close() throwing must still unlink temp file
      const realOpen = fsPromises.open.bind(fsPromises);
      const openSpy = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        const origClose = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
          await origClose();
          throw new Error('simulated close failure');
        });
        return handle;
      });
      await expect(nodeFs.writeFileAtomic(targetFile, '{"closeFail":true}\n')).rejects.toThrow(
        'simulated close failure',
      );
      openSpy.mockRestore();
      expect((await fsPromises.readdir(tempDir)).filter((f) => f.includes('.tmp.'))).toEqual([]);
    } finally {
      await fsPromises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('isValidSessionJournal enforces finite safe integer bounds and non-empty serial when dirty', () => {
    expect(isValidSessionJournal(makeValidJournal())).toBe(true);
    expect(isValidSessionJournal(makeValidJournal({ dirty: false, deviceSerial: '' }))).toBe(true);

    const invalidCases: unknown[] = [
      makeValidJournal({ bottomDisplayId: 0 }),
      makeValidJournal({ deviceSerial: '--help' }),
      makeValidJournal({ virtualDesktop: { enabled: true, createdName: 'Work' } }),
      makeValidJournal({ bottomDisplayId: -1 }),
      makeValidJournal({ bottomDisplayId: 1.5 }),
      makeValidJournal({ originalStayOnValue: Number.NaN }),
      makeValidJournal({ originalStayOnValue: Number.POSITIVE_INFINITY }),
      makeValidJournal({ originalStayOnValue: -1 }),
      makeValidJournal({ appliedOverrides: { width: 0, height: 1920, density: 200 } }),
      makeValidJournal({ appliedOverrides: { width: 720, height: -10, density: 200 } }),
      makeValidJournal({ appliedOverrides: { width: 720, height: 1920, density: Number.NaN } }),
      makeValidJournal({ scrcpyPids: { top: 0 } }),
      makeValidJournal({ scrcpyPids: { bottom: -42 } }),
      makeValidJournal({ scrcpyPids: { top: 12.34 } }),
      makeValidJournal({ virtualDesktop: { enabled: true, originalIndex: -1 } }),
      makeValidJournal({ virtualDesktop: { enabled: true, originalIndex: 1.5 } }),
      makeValidJournal({ dirty: true, deviceSerial: '' }),
      makeValidJournal({ dirty: true, deviceSerial: '   ' }),
    ];

    for (const candidate of invalidCases) {
      expect(isValidSessionJournal(candidate)).toBe(false);
    }
  });

  it('preserves a nonzero desktop index returned as the process exit code', async () => {
    const result = await new NodeCommandRunner().exec(process.execPath, [
      '-e',
      'console.log("Current desktop: 1"); process.exitCode = 1',
    ]);
    expect(parseCurrentDesktopResult(result)).toEqual({ ok: true, index: 1 });
  });

  it('recognizes a Windows failure exit even after a current desktop was printed', () => {
    expect(parseCurrentDesktopResult({
      exitCode: 0xffffffff, stdout: 'Current desktop: 2', stderr: '', timedOut: false,
    }).ok).toBe(false);
  });

  it.each(['Switching to virtual desktop number', 'Switching to virtual desktop number 1'])(
    'does not remove the desktop after an unconfirmed switch (%s)', async (stdout) => {
      const runner = new FakeCommandRunner();
      runner.onExec((c) => c.args[0]?.startsWith('/Switch:') ?? false, () => ({ stdout }));
      const vd = new VirtualDesktopManager({ runner, tools: buildBundledToolPaths('bin') });
      expect(await vd.restoreAndRemove({ originalIndex: 2 })).toMatchObject({ switched: false, removed: false });
      expect(runner.calls.some((c) => c.args[0]?.startsWith('/Remove:'))).toBe(false);
    },
  );

  it('keeps cleanup pending on a truncated removal response', async () => {
    const runner = new FakeCommandRunner();
    runner.onExec((c) => c.args[0] === '/Switch:2', () => ({ stdout: 'Switching to virtual desktop number 2' }));
    runner.onExec((c) => c.args[0]?.startsWith('/Remove:') ?? false, () => ({ stdout: 'Removing virtual desktop number' }));
    const vd = new VirtualDesktopManager({ runner, tools: buildBundledToolPaths('bin') });
    expect(await vd.restoreAndRemove({ originalIndex: 2 })).toMatchObject({ switched: true, removed: false });
  });

  it('rejects the same numeric exit when the desktop helper writes an error to stderr', async () => {
    const result = await new NodeCommandRunner().exec(process.execPath, [
      '-e',
      'console.error("Access denied"); process.exitCode = 1',
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.trim()).toBe('Access denied');
    expect(parseCurrentDesktopResult(result)).toEqual({ ok: false, index: 0 });
  });

  it('VirtualDesktopManager allows desktops named Error/Failed, rejects COM errors on cleanup stdout, and sanitizes desktopName', async () => {
    expect(
      parseCurrentDesktopResult({
        exitCode: 0,
        stdout: "Current desktop: 'Sam's Error Triage' (desktop number 2)\n",
        stderr: '',
        timedOut: false,
      }),
    ).toEqual({ ok: true, index: 2 });

    expect(
      parseCurrentDesktopResult({
        exitCode: 0,
        stdout: "Current desktop: 'Build Failed' (desktop number 1)\n",
        stderr: '',
        timedOut: false,
      }),
    ).toEqual({ ok: true, index: 1 });

    expect(
      parseCurrentDesktopResult({
        exitCode: 0,
        stdout: 'System.Runtime.InteropServices.COMException: Access denied\n',
        stderr: '',
        timedOut: false,
      }),
    ).toEqual({ ok: false, index: 0 });

    const tools = buildBundledToolPaths('C:\\ThorDDD\\bin');
    const runner = new FakeCommandRunner();

    runner.onExec(
      (c) => c.args[0] === '/GetCurrentDesktop',
      () => ({ exitCode: 0, stdout: "Current desktop: 'Sam's Error Triage' (desktop number 2)\n" }),
    );
    runner.onExec(
      (c) => c.args[0] === '/New',
      () => ({ exitCode: 0, stdout: "New desktop 'ThorDDD' created (desktop number 3)\n" }),
    );
    runner.onExec(
      (c) => Boolean(c.args[0]?.startsWith('/Switch:')),
      (c) => ({ stdout: c.args[0] === '/Switch:2'
        ? "Switched to desktop 'Sam's Error Triage' (desktop number 2)\n"
        : 'Switching to virtual desktop number 0\n' }),
    );
    runner.onExec(
      (c) => Boolean(c.args[0]?.startsWith('/Remove:')),
      () => ({
        exitCode: 1,
        stdout: 'COMException: Error removing desktop number 3\n',
        stderr: '',
      }),
    );

    const vd = new VirtualDesktopManager({ runner, tools });
    const created = await vd.createAndSwitch({ desktopName: '  \r\n\t  ' });
    expect(created).toMatchObject({
      created: true,
      createdName: DEFAULT_VIRTUAL_DESKTOP_NAME,
      originalIndex: 2,
    });

    const cleanup = await vd.restoreAndRemove({
      originalIndex: 2,
      desktopName: '  \u0000\r\n ',
    });
    expect(cleanup.switched).toBe(true);
    expect(runner.calls.some((c) => c.args[0] === '/Switch:0')).toBe(false);
    expect(cleanup.removed).toBe(false);
    expect(cleanup.warnings).toHaveLength(1);

    const removeCall = runner.calls.find((c) => c.args[0]?.startsWith('/Remove:'));
    expect(removeCall?.args).toEqual([`/Remove:${DEFAULT_VIRTUAL_DESKTOP_NAME}`]);

    await vd.restoreAndRemove({ originalIndex: 0, desktopName: ' My\r\nDock\t ' });
    const sanitizedRemove = runner.calls.filter((c) => c.args[0]?.startsWith('/Remove:'))[1];
    expect(sanitizedRemove?.args).toEqual(['/Remove:MyDock']);
  });

  it('AdbClient.applyDisplayOverrides aborts early on pre-aborted signal and on disconnect during wm density reset', async () => {
    const tools = buildBundledToolPaths('C:\\ThorDDD\\bin');
    const clock = new FakeClock({ instantSleep: true });
    const runner = new FakeCommandRunner();
    const adb = new AdbClient({ runner, tools, clock });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      adb.applyDisplayOverrides(
        'THOR2026A01',
        4,
        { width: 720, height: 1920, density: 200 },
        { signal: preAborted.signal },
      ),
    ).rejects.toThrow(SleepAbortedError);
    expect(runner.calls).toHaveLength(0);

    runner.onExec(
      (c) => c.args.includes('density') && c.args.includes('reset'),
      () => ({ exitCode: 1, stderr: 'error: closed' }),
    );
    const res = await adb.applyDisplayOverrides('THOR2026A01', 4, {
      width: 720,
      height: 1920,
      density: 200,
    });
    expect(res).toMatchObject({ ok: false, attempts: 1, deviceDisconnected: true });
    expect(runner.calls).toHaveLength(2);
  });

  it('LogBuffer guards non-finite capacity, isolates throwing listeners, and redacts all OS/URL user paths', () => {
    const clock = new FakeClock();
    const nanLogs = new LogBuffer({ capacity: Number.NaN, clock });
    const infLogs = new LogBuffer({ capacity: Number.POSITIVE_INFINITY, clock });

    const received: string[] = [];
    nanLogs.onAppend(() => {
      throw new Error('destroyed renderer IPC');
    });
    nanLogs.onAppend((batch) => {
      for (const entry of batch) received.push(entry.message);
    });

    expect(() =>
      nanLogs.warn('adb', 'Failed reading C:/Users/Alice/AppData', {
        path: 'C:\\Users\\Bob\\AppData\\Local',
      }),
    ).not.toThrow();
    expect(received).toEqual(['Failed reading C:/Users/Alice/AppData']);
    expect(nanLogs.getEntries()).toHaveLength(1);

    infLogs.info('engine', 'Loaded /Users/Carol/app and /home/dave/bin');
    expect(infLogs.getEntries()).toHaveLength(1);
  });

  it('registerIPC keeps its handlers until the page is destroyed, not only until the window closes', async () => {
    vi.resetModules();
    const registered = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const handle = vi.fn((channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      if (registered.has(channel)) {
        throw new Error(`Attempted to register a second handler for '${channel}'`);
      }
      registered.set(channel, fn);
    });
    const removeHandler = vi.fn((channel: string) => {
      registered.delete(channel);
    });

    vi.doMock('electron', () => ({
      ipcMain: { handle, removeHandler },
    }));

    try {
      const { registerIPC } = await import('../src/main/ipc');
      const rendererPath = path.join(os.tmpdir(), 'RUNNER~1', 'thor-renderer', 'index.html');
      const rendererUrl = new URL(`file:///${rendererPath.replace(/\\/g, '/').replace(/^\/+/, '')}`).href;

      let winDestroyed = false;
      let wcDestroyed = false;
      const mainFrame = { url: rendererUrl };
      const mainFrameGetter = vi.fn(() => {
        if (winDestroyed || wcDestroyed) {
          throw new Error('Object has been destroyed');
        }
        return mainFrame;
      });

      const page = new EventEmitter();
      const mockWin = Object.assign(new EventEmitter(), {
        isDestroyed: () => winDestroyed,
        webContents: Object.defineProperty(
          Object.assign(page, { isDestroyed: () => wcDestroyed }),
          'mainFrame',
          { get: mainFrameGetter },
        ),
      }) as unknown as BrowserWindow;

      const ping = vi.fn((value: string) => `pong:${value}`);
      const handlers = { ping } as unknown as Commands;

      registerIPC(mockWin, rendererPath, handlers);
      const handler = registered.get('thor:ping');
      expect(handler).toBeDefined();

      // Valid request works
      expect(handler!({ sender: page, senderFrame: mainFrame }, 'ok')).toBe('pong:ok');
      expect(ping).toHaveBeenCalledWith('ok');

      expect(() => handler!({ sender: {}, senderFrame: mainFrame }, 'ok')).toThrow('Invalid request');
      expect(() => handler!({ sender: page, senderFrame: { url: rendererUrl } }, 'ok')).toThrow('Invalid request');
      expect(() => handler!({ sender: page, senderFrame: mainFrame }, 'ok', 1)).toThrow('Invalid request');
      expect(ping).toHaveBeenCalledTimes(1);

      mainFrame.url = rendererUrl + '?demo=ready';
      expect(() => handler!({ sender: page, senderFrame: mainFrame }, 'ok')).toThrow('Invalid request');
      mainFrame.url = rendererUrl;

      // win.destroy() emits 'closed' while the page can still send. That request is dropped quietly:
      // a missing handler or a throw would each print an error in the main process.
      mainFrameGetter.mockClear();
      ping.mockClear();
      winDestroyed = true;
      (mockWin as unknown as EventEmitter).emit('closed');
      expect(registered.has('thor:ping')).toBe(true);
      expect(handler!({ sender: page, senderFrame: mainFrame }, 'ok')).toBeUndefined();
      expect(ping).not.toHaveBeenCalled();
      expect(mainFrameGetter).not.toHaveBeenCalled();

      // Destroyed webContents throws 'Invalid request' without touching mainFrame
      winDestroyed = false;
      wcDestroyed = true;
      expect(() => handler!({ sender: page, senderFrame: mainFrame }, 'ok')).toThrow('Invalid request');
      expect(mainFrameGetter).not.toHaveBeenCalled();

      page.emit('destroyed');
      expect(removeHandler).toHaveBeenCalledTimes(1);
      expect(registered.size).toBe(0);
    } finally {
      vi.doUnmock('electron');
      vi.resetModules();
    }
  });

  it('keeps the previous backup intact if the export runs out of space', async () => {
    const dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'ThorDDD-verify-'));
    const filePath = path.join(dir, 'backup.json');
    await fsPromises.writeFile(filePath, 'previous');
    vi.doMock('electron', () => ({
      app: { getPath: () => dir },
      dialog: { showSaveDialog: async () => ({ canceled: false, filePath }) },
    }));
    const open = fsPromises.open.bind(fsPromises);
    const partial = async (file: Parameters<typeof open>[0]) => {
      await fsPromises.writeFile(file, '{');
      throw Error('disk full');
    };
    vi.doMock('node:fs/promises', () => ({ writeFile: partial, default: fsPromises }));
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, 'writeFile').mockImplementation(async () => {
        await handle.write('{');
        throw Error('disk full');
      });
      return handle;
    });
    try {
      const { fileDialogs } = await import('../src/main/dialogs');
      await expect(fileDialogs({} as BrowserWindow).saveBackup('{}')).rejects.toThrow('disk full');
      expect(await fsPromises.readFile(filePath, 'utf8')).toBe('previous');
    } finally {
      vi.doUnmock('node:fs/promises');
      vi.doUnmock('electron');
      vi.resetModules();
      await fsPromises.rm(dir, { recursive: true, force: true });
    }
  });

  it('selfTest rejects a missing clean journal and removes stray corrupt and temporary files', async () => {
    vi.resetModules();
    let capturedDataDir = '';
    vi.doMock('electron', () => ({
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    }));

    vi.doMock('../src/core', async () => {
      const actual = await vi.importActual<typeof import('../src/core')>('../src/core');
      return {
        ...actual,
        SessionJournalStore: class {
          load = vi.fn().mockResolvedValueOnce({ dirty: true }).mockResolvedValueOnce(null);
        },
        ToolResolver: class {
          async verify() {
            return {
              ok: true,
              virtualDesktopAvailable: true,
              files: [{ sha256Match: true }],
              missingRequired: [],
              corruptFiles: [],
              warnings: [],
              paths: actual.buildBundledToolPaths('C:\\mock\\bin'),
            };
          }
        },
        ThorEngine: class {
          private readonly dir: string;
          constructor(opts: { dataDir: string }) {
            this.dir = opts.dataDir;
            capturedDataDir = opts.dataDir;
          }
          async start() {
            // Simulate stray corrupt & tmp files created during run
            await fsPromises.writeFile(
              path.join(this.dir, 'session-journal.corrupt.2026-12-19.abcd1234.json'),
              '{corrupt',
            );
            await fsPromises.writeFile(path.join(this.dir, 'settings.json.tmp.1234'), '{tmp');
            return { state: 'WaitingForDevice' };
          }
          async pollDevicesOnce() {
            return { state: 'Connecting' };
          }
          async startDock() {
            return { state: 'ActiveSession' };
          }
          async stopSession() {
            return { state: 'Connecting' };
          }
          async shutdown() {}
        },
      };
    });

    try {
      const { selfTest } = await import('../src/main/self-test');
      const result = await selfTest(
        { toolResolveOptions: {}, legacyConfigSearchPaths: [] },
        'C:\\mock',
        'C:\\mock\\assets',
        async () => false,
      );
      expect(result.icons.ok).toBe(false);
      expect(result.resources.ok).toBe(false);
      expect(result.renderer.ok).toBe(false);
      expect(result.journalAndRecovery.ok).toBe(false);
      expect(result.tools.ok).toBe(true);
      expect(result.engineSmoke.ok).toBe(true);
      expect(capturedDataDir.length).toBeGreaterThan(0);
      await expect(fsPromises.stat(capturedDataDir)).rejects.toThrow();
    } finally {
      vi.doUnmock('../src/core');
      vi.doUnmock('electron');
      vi.resetModules();
    }
  });
});
