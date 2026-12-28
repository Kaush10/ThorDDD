import { pathToFileURL } from 'node:url';
import type { BrowserWindow } from 'electron';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  createDefaultSettings,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  LogBuffer,
  SESSION_HISTORY_FILENAME,
  SessionHistoryStore,
  ThorEngine,
} from '../src/core';
import { commands } from '../src/main/commands';
import { registerIPC } from '../src/main/ipc';
import { fixture, type UI } from '../src/renderer/model';
import { Diagnostics } from '../src/renderer/Screens';

const ipc = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>());
vi.mock('electron', () => ({
  ipcMain: { handle: ipc.set.bind(ipc), removeHandler: ipc.delete.bind(ipc) },
}));

const SERIAL = 'THOR-HISTORY-1';
const HISTORY = `data/${SESSION_HISTORY_FILENAME}`;
const run = {
  sessionId: 'one',
  startedAt: '2026-12-19T09:14:07.000Z',
  durationMs: null,
  preset: 'balanced',
  presetLabel: 'Balanced',
  outcome: 'Error',
} as const;

function historyStore(fs: InMemoryFileSystem, onChange = vi.fn()) {
  return new SessionHistoryStore({ fs, dataDir: 'data', logger: new LogBuffer(), onChange });
}

/** Holds the next write until `land` is called. */
function holdWrite(fs: InMemoryFileSystem) {
  const write = fs.writeFileAtomic.bind(fs);
  let land = () => {};
  const held = new Promise<void>((resolve) => (land = resolve));
  const save = vi.spyOn(fs, 'writeFileAtomic').mockImplementationOnce(async (file, content) => {
    await held;
    return write(file, content);
  });
  return { save, land };
}

async function launch(fs = new InMemoryFileSystem()) {
  fs.seedValidToolBinDir('bin');
  const usb = { attached: true };
  const runner = new FakeCommandRunner()
    .onExec(
      (c) => c.args[0] === 'devices',
      () => ({
        stdout: `List of devices attached\n${usb.attached ? `${SERIAL} device model:Ayn_Thor\n` : ''}`,
      }),
    )
    .onExec(
      (c) => c.basename === 'adb.exe' && !usb.attached,
      () => ({ exitCode: 1, stderr: 'error: no devices/emulators found' }),
    );
  const clock = new FakeClock();
  const engine = new ThorEngine({
    dataDir: 'data',
    fs,
    runner,
    clock,
    displayProvider: new FakeDisplayProvider(),
    toolResolveOptions: { binDirOverride: 'bin' },
    autoStartPolling: false,
  });
  await engine.start();
  await engine.pollDevicesOnce();
  const outcomes = () => engine.getRecentSessions().map((s) => s.outcome);
  return { engine, runner, clock, usb, fs, outcomes };
}

describe('recent sessions', () => {
  it('keeps the newest valid row per run in a BOM-prefixed file', async () => {
    const fs = new InMemoryFileSystem();
    const row = { ...run, durationMs: 1000, outcome: 'Clean exit' };
    const invalid = [-1, 1.5, 1e20].map((durationMs) => ({
      ...row,
      sessionId: String(durationMs),
      durationMs,
    }));
    fs.seedFile(
      HISTORY,
      '\uFEFF' +
        JSON.stringify([
          ...invalid,
          { ...row, deviceSerial: SERIAL },
          { ...row, outcome: 'Error' },
          { ...row, sessionId: 'two', startedAt: 'invalid' },
        ]),
    );
    expect((await launch(fs)).engine.getRecentSessions()).toEqual([row]);
  });

  it('persists recovery after a slow start write and a failed finish write', async () => {
    const fs = new InMemoryFileSystem();
    const history = historyStore(fs);
    const { save, land } = holdWrite(fs);
    save.mockRejectedValueOnce(Error('EPERM'));
    const started = history.begin(run);
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    const ended = [
      history.finish({ ...run, durationMs: 1000 }),
      history.markRecovered(run.sessionId),
    ];
    setImmediate(land);
    await Promise.all([started, ...ended]);
    expect(JSON.parse(await fs.readFile(HISTORY))).toEqual([
      { ...run, durationMs: 1000, outcome: 'Recovered' },
    ]);
  });

  it('preserves an interrupted start when an older run is recovered', async () => {
    const fs = new InMemoryFileSystem();
    const history = historyStore(fs);
    await history.finish({ ...run, durationMs: 1000 });
    const next = { ...run, sessionId: 'two' };
    await Promise.all([history.begin(next), history.markRecovered(run.sessionId)]);
    expect(history.sessions).toHaveLength(1);
    expect((await launch(fs)).engine.getRecentSessions()).toEqual([
      next,
      { ...run, durationMs: 1000, outcome: 'Recovered' },
    ]);
  });

  it('records zero elapsed time when the clock moves back before stop', async () => {
    const { engine, clock, fs } = await launch();
    await engine.startDock();
    vi.spyOn(clock, 'now').mockReturnValue(clock.now() - 10_000);
    await engine.stopSession();
    expect(JSON.parse(await fs.readFile(HISTORY))[0].durationMs).toBe(0);
  });

  it('keeps an unsaved failure through a recheck and persists it with the next run', async () => {
    const { engine, runner, fs, outcomes } = await launch();
    await engine.startDock();
    const write = fs.writeFileAtomic.bind(fs);
    fs.writeFileAtomic = async (file, content) => {
      if (file.endsWith(SESSION_HISTORY_FILENAME)) throw Error('EPERM');
      return write(file, content);
    };
    runner.spawned[0]!.crash(1);
    await vi.waitFor(() => expect(engine.getSnapshot().state).toBe('Error'));
    fs.writeFileAtomic = write;
    await engine.recheckTools();
    await engine.pollDevicesOnce();
    await engine.startDock();
    await engine.stopSession();
    expect(outcomes()).toEqual(['Clean exit', 'Error']);
    expect((await launch(fs)).outcomes()).toEqual(outcomes());
  });

  it('records when a session started, how long it ran and its preset, without naming the device', async () => {
    const { engine, clock, fs } = await launch();
    await engine.applyPreset('balanced');
    const active = await engine.startDock();
    if (active.state !== 'ActiveSession') throw Error(active.state);
    // The run is not listed while it is still going.
    expect(engine.getRecentSessions()).toEqual([]);
    clock.advanceBy(872_000);
    await engine.stopSession();

    expect(engine.getRecentSessions()).toEqual([
      {
        sessionId: active.session.sessionId,
        startedAt: new Date(active.session.startedAtMs).toISOString(),
        durationMs: 872_000,
        preset: 'balanced',
        presetLabel: 'Balanced',
        outcome: 'Clean exit',
      },
    ]);
    expect(await fs.readFile(HISTORY)).not.toContain(SERIAL);
    expect((await launch(fs)).engine.getRecentSessions()).toEqual(engine.getRecentSessions());
  });

  it('tells a crash, a failed start and a cable pull apart from a clean exit', async () => {
    const { engine, runner, usb, outcomes } = await launch();
    await engine.startDock();
    runner.spawned.at(-1)!.crash(1);
    await vi.waitFor(() => expect(outcomes()).toEqual(['Error']));
    await vi.waitFor(() => expect(engine.getSnapshot().state).toBe('Error'));
    await engine.dismissError();

    runner.onExecOnce(
      (c) => c.args.includes('dumpsys'),
      () => {
        throw Error('adb went away');
      },
    );
    await engine.startDock();
    expect(outcomes()).toEqual(['Error', 'Error']);
    await engine.dismissError();

    // The Thor keeps its overrides until it is back, and only then has the session been recovered.
    await engine.startDock();
    usb.attached = false;
    await engine.pollDevicesOnce();
    expect(outcomes()).toEqual(['Error', 'Error', 'Error']);
    usb.attached = true;
    await engine.pollDevicesOnce();
    expect(outcomes()).toEqual(['Recovered', 'Error', 'Error']);

    await engine.startDock();
    await engine.emergencyRestore();
    expect(outcomes()[0]).toBe('Recovered');
    await engine.startDock();
    await engine.stopSession();
    expect(outcomes()[0]).toBe('Clean exit');
  });

  it('keeps the ten newest', async () => {
    const { engine, fs } = await launch();
    const started: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      await engine.startDock();
      await engine.stopSession();
      started.unshift(engine.getRecentSessions()[0]!.sessionId);
    }
    expect(engine.getRecentSessions().map((s) => s.sessionId)).toEqual(started.slice(0, 10));
    expect(JSON.parse(await fs.readFile(HISTORY))).toHaveLength(10);
  });

  it.each(['{"not":"a list"}', '[{"outcome":"Exploded"}, null]', '[{"sessionId":'])(
    'docks normally over a damaged history file: %s',
    async (content) => {
      const fs = new InMemoryFileSystem();
      fs.seedFile(HISTORY, content);
      const { engine, outcomes } = await launch(fs);
      expect(outcomes()).toEqual([]);
      expect((await engine.startDock()).state).toBe('ActiveSession');
      expect((await engine.stopSession()).state).toBe('Connecting');
      expect(outcomes()).toEqual(['Clean exit']);
    },
  );

  it('docks and restores without leaking the path when history cannot be written', async () => {
    const fs = new InMemoryFileSystem();
    const write = fs.writeFileAtomic.bind(fs);
    fs.writeFileAtomic = async (file, content) => {
      if (file.includes(SESSION_HISTORY_FILENAME)) throw Error("EPERM: open 'D:/Private Folder/history.json'");
      return write(file, content);
    };
    const { engine, outcomes } = await launch(fs);
    expect((await engine.startDock()).state).toBe('ActiveSession');
    expect((await engine.stopSession()).state).toBe('Connecting');
    expect(outcomes()).toEqual(['Clean exit']);
    expect(JSON.stringify(engine.getLogs())).not.toContain('Private Folder');
  });

  it('still honors an emergency restore requested while the outcome is being saved', async () => {
    const fs = new InMemoryFileSystem();
    const { engine, runner } = await launch(fs);
    await engine.startDock();
    const write = fs.writeFileAtomic.bind(fs);
    let emergency: Promise<unknown> | undefined;
    fs.writeFileAtomic = async (file, content) => {
      if (file.includes(SESSION_HISTORY_FILENAME)) emergency ??= engine.emergencyRestore();
      return write(file, content);
    };
    const mark = runner.calls.length;
    await engine.stopSession();
    await emergency;
    const resets = runner.calls.slice(mark).filter((c) => c.args.includes('size'));
    expect(resets).toHaveLength(2);
    expect(engine.getRecentSessions().map((s) => s.outcome)).toEqual(['Recovered']);
    expect(engine.getLastRecoveryNotice()?.kind).toBe('emergency-restored');
  });

  it('does not put a cleared run back when a late emergency restore finishes', async () => {
    const { engine, runner, fs } = await launch();
    await engine.startDock();
    engine.onSessionsChange((rows) => {
      if (rows[0]?.outcome !== 'Clean exit') return;
      void engine.emergencyRestore();
      runner.onExecOnce(
        (c) => c.args.includes('size'),
        async () => {
          await engine.clearSessionHistory();
          return { exitCode: 0 };
        },
      );
    });
    await engine.stopSession();
    expect(engine.getLastRecoveryNotice()?.kind).toBe('emergency-restored');
    expect(engine.getRecentSessions()).toEqual([]);
    expect(JSON.parse(await fs.readFile(HISTORY))).toEqual([]);
  });

  it('clears the finished runs and still saves the one in progress', async () => {
    const { engine, fs } = await launch();
    await engine.startDock();
    await engine.stopSession();
    const active = await engine.startDock();
    if (active.state !== 'ActiveSession') throw Error(active.state);
    const { sessionId } = active.session;

    await engine.clearSessionHistory();
    expect(engine.getRecentSessions()).toEqual([]);
    expect(JSON.parse(await fs.readFile(HISTORY))).toMatchObject([{ sessionId, durationMs: null }]);

    await engine.stopSession();
    expect(engine.getRecentSessions()).toMatchObject([{ sessionId, outcome: 'Clean exit' }]);
    expect(JSON.parse(await fs.readFile(HISTORY))).toEqual(engine.getRecentSessions());
  });

  it('finishes a pending clear before quitting even without a live session', async () => {
    const fs = new InMemoryFileSystem();
    fs.seedFile(HISTORY, JSON.stringify([run]));
    const { engine } = await launch(fs);
    const { land } = holdWrite(fs);
    const cleared = engine.clearSessionHistory();
    setImmediate(land);
    await engine.shutdown();
    expect(JSON.parse(await fs.readFile(HISTORY))).toEqual([]);
    await cleared;
  });

  it('clears a run whose own save is still waiting', async () => {
    const fs = new InMemoryFileSystem();
    const history = historyStore(fs);
    const { land } = holdWrite(fs);
    const saved = history.finish({ ...run, durationMs: 1000 });
    const cleared = history.clear();
    setImmediate(land);
    await Promise.all([saved, cleared]);
    expect(history.sessions).toEqual([]);
    expect(JSON.parse(await fs.readFile(HISTORY))).toEqual([]);
  });

  it('keeps a run that finishes while the clear is being saved', async () => {
    const fs = new InMemoryFileSystem();
    const history = historyStore(fs);
    await history.finish({ ...run, durationMs: 1000 });
    const next = { ...run, sessionId: 'two' };
    await history.begin(next);

    const { save, land } = holdWrite(fs);
    const cleared = history.clear();
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    const recovered = history.markRecovered(run.sessionId);
    const finished = history.finish({ ...next, durationMs: 2000 });
    land();
    await Promise.all([cleared, recovered, finished]);

    expect(history.sessions).toEqual([{ ...next, durationMs: 2000 }]);
    expect(JSON.parse(await fs.readFile(HISTORY))).toEqual(history.sessions);
  });

  it('keeps the runs when a clear cannot be saved, and clears them on the next try', async () => {
    const fs = new InMemoryFileSystem();
    const onChange = vi.fn();
    const history = historyStore(fs, onChange);
    await history.finish({ ...run, durationMs: 1000 });
    const before = history.sessions;
    onChange.mockClear();

    vi.spyOn(fs, 'writeFileAtomic').mockRejectedValueOnce(Error('EPERM'));
    await expect(history.clear()).rejects.toThrow('EPERM');
    expect(history.sessions).toBe(before);
    expect(onChange).not.toHaveBeenCalled();

    await history.clear();
    expect(onChange.mock.calls).toEqual([[[]]]);
    expect(history.sessions).toEqual([]);
    expect(JSON.parse(await fs.readFile(HISTORY))).toEqual([]);
  });

  it('clears only for the app’s own page, even mid-session, and never shows it a file path', async () => {
    const { engine, fs, outcomes } = await launch();
    await engine.startDock();
    await engine.stopSession();
    await engine.startDock();
    const mainFrame = { url: pathToFileURL('index.html').href };
    const page = { mainFrame, isDestroyed: () => false, once: vi.fn() };
    registerIPC(
      { webContents: page, isDestroyed: () => false } as unknown as BrowserWindow,
      'index.html',
      commands(engine, {} as Parameters<typeof commands>[1]),
    );
    const call = ipc.get('thor:clearSessionHistory')!;
    const own = { sender: page, senderFrame: mainFrame };
    expect(() => call({ ...own, sender: {} })).toThrow('Invalid request');
    expect(() => call({ ...own, senderFrame: { ...mainFrame } })).toThrow('Invalid request');
    expect(() => call(own, 'C:/evil.json')).toThrow('Invalid request');

    const denied = Object.assign(Error("EACCES: open 'D:/Private Folder/history.json'"), {
      code: 'EACCES',
    });
    vi.spyOn(fs, 'writeFileAtomic').mockRejectedValueOnce(denied);
    await expect(call(own)).rejects.toThrow(/^STORAGE_FAILED$/);
    expect(JSON.stringify(engine.getLogs())).not.toContain('Private Folder');
    expect(outcomes()).toEqual(['Clean exit']);

    await call(own);
    expect(outcomes()).toEqual([]);
  });

  it('lists each run in Diagnostics, and says so when there are none', () => {
    const ui: UI = {
      ...fixture('diagnostics', 'light', createDefaultSettings()),
      board: 'diagnostics',
      go: vi.fn(),
      update: vi.fn(),
      preset: vi.fn(),
      profile: { save: vi.fn(), duplicate: vi.fn(), rename: vi.fn(), remove: vi.fn() },
      device: vi.fn(),
    };
    const markup = renderToStaticMarkup(createElement(Diagnostics, { ui }));
    expect(markup).toMatch(/09:14.*?00:14:27.*?Maximum 99M.*?Clean exit/);
    // ThorDDD was not there to see an interrupted session end.
    expect(markup).toMatch(/—<\/td><td[^>]*>Balanced<\/td><td[^>]*>Recovered/);
    // One quiet button that has not taken the focus, and nothing at all for an empty list.
    expect(markup).toMatch(/<button aria-label="Clear recent sessions" style/);
    expect(markup).not.toContain('Clear History');
    const empty = renderToStaticMarkup(createElement(Diagnostics, { ui: { ...ui, recentSessions: [] } }));
    expect(empty).toContain('No sessions yet.');
    expect(empty).not.toContain('Clear recent sessions');
  });
});
