import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  createDefaultSettings,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  SESSION_HISTORY_FILENAME,
  ThorEngine,
} from '../src/core';
import { fixture, type UI } from '../src/renderer/model';
import { Diagnostics } from '../src/renderer/Screens';

const SERIAL = 'THOR-HISTORY-1';
const HISTORY = `data/${SESSION_HISTORY_FILENAME}`;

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

  it('docks and restores when the history file cannot be written', async () => {
    const fs = new InMemoryFileSystem();
    const write = fs.writeFileAtomic.bind(fs);
    fs.writeFileAtomic = async (file, content) => {
      if (file.includes(SESSION_HISTORY_FILENAME)) throw Error('EPERM');
      return write(file, content);
    };
    const { engine, outcomes } = await launch(fs);
    expect((await engine.startDock()).state).toBe('ActiveSession');
    expect((await engine.stopSession()).state).toBe('Connecting');
    expect(outcomes()).toEqual(['Clean exit']);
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
    expect(engine.getLastRecoveryNotice()?.kind).toBe('emergency-restored');
  });

  it('lists each run in Diagnostics, and says so when there are none', () => {
    const ui: UI = {
      ...fixture('diagnostics', 'light', createDefaultSettings()),
      board: 'diagnostics',
      go: vi.fn(),
      update: vi.fn(),
      preset: vi.fn(),
      profile: { save: vi.fn(), rename: vi.fn(), remove: vi.fn() },
    };
    const markup = renderToStaticMarkup(createElement(Diagnostics, { ui }));
    expect(markup).toMatch(/09:14.*?00:14:27.*?Maximum 99M.*?Clean exit/);
    // ThorDDD was not there to see an interrupted session end.
    expect(markup).toMatch(/—<\/td><td[^>]*>Balanced<\/td><td[^>]*>Recovered/);
    expect(
      renderToStaticMarkup(createElement(Diagnostics, { ui: { ...ui, recentSessions: [] } })),
    ).toContain('No sessions yet.');
  });
});
