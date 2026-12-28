import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  createDefaultSettings,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  ThorEngine,
  type EngineSnapshot,
} from '../src/core';
import { Companion } from '../src/renderer/Companion';
import { Preferences } from '../src/renderer/Preferences';
import { fixture, type UI } from '../src/renderer/model';

const SERIAL = 'THOR-TEST-1';

async function readyEngine() {
  const fs = new InMemoryFileSystem();
  fs.seedValidToolBinDir('bin');
  const runner = new FakeCommandRunner();
  const usb = { attached: true };
  runner.onExec(
    (c) => c.args[0] === 'devices',
    () => ({
      stdout: `List of devices attached\n${usb.attached ? `${SERIAL} device model:Ayn_Thor device:thor\n` : ''}`,
    }),
  );
  runner.onExec(
    (c) => c.args.includes('dumpsys'),
    () => ({
      stdout: 'DisplayInfo{"Lower", displayId 4, real 720 x 1920, density 200, type INTERNAL}\n',
    }),
  );
  const unplug = () => {
    usb.attached = false;
    runner.onExecOnce(
      (c) => c.args.includes('wm') || c.args.includes('put'),
      () => ({ exitCode: 1, stderr: 'error: no devices/emulators found' }),
    );
  };
  const engine = new ThorEngine({
    dataDir: 'data',
    fs,
    runner,
    clock: new FakeClock(),
    displayProvider: new FakeDisplayProvider(),
    toolResolveOptions: { binDirOverride: 'bin' },
    autoStartPolling: false,
  });
  await engine.start();
  await engine.pollDevicesOnce();
  return { engine, runner, usb, unplug };
}

function sessionUi(board: 'active' | 'settings-video'): UI {
  return {
    ...fixture(board, 'light', createDefaultSettings()),
    board,
    go: vi.fn(),
    update: vi.fn(),
    preset: vi.fn(),
    profile: { save: vi.fn(), duplicate: vi.fn(), rename: vi.fn(), remove: vi.fn() },
    device: vi.fn(),
  };
}

function sessionOf(snapshot: EngineSnapshot) {
  if (snapshot.state !== 'ActiveSession') throw Error(`Expected a session, got ${snapshot.state}`);
  return snapshot.session;
}

describe('live session health', () => {
  it('counts whole WARN, ERROR and CRITICAL lines from scrcpy and its server, per screen', async () => {
    const { engine, runner } = await readyEngine();
    await engine.startDock();
    const [top, bottom] = runner.spawned;
    expect(sessionOf(engine.getSnapshot()).health).toEqual({
      top: { warnings: 0, errors: 0 },
      bottom: { warnings: 0, errors: 0 },
      reconnects: 0,
    });

    top!.emitStderr('WARN: Device disc');
    await engine.pollDevicesOnce();
    expect(sessionOf(engine.getSnapshot()).health.top.warnings).toBe(0);
    top!.emitStderr('onnected\r\n[server] WARN: Retry\nINFO: 60 fps\nadb: WARN: not scrcpy\n');
    bottom!.emitStderr('[server] ERROR: Encoder failed\n\tat a.b.C(D.java:1)\nCRITICAL: Out of memory\n');
    await engine.pollDevicesOnce();

    expect(sessionOf(engine.getSnapshot()).health).toEqual({
      top: { warnings: 2, errors: 0 },
      bottom: { warnings: 0, errors: 2 },
      reconnects: 0,
    });
    // The session log carries the text behind the count.
    const logged = engine.getLogs().map((e) => [e.level, e.message, e.meta]);
    expect(logged.slice(-2)).toEqual([
      ['warn', 'Top screen: [server] WARN: Retry', { newWarnings: 2 }],
      ['error', 'Bottom screen: CRITICAL: Out of memory', { newErrors: 2 }],
    ]);
  });

  it('publishes a burst once per USB poll and stays quiet when nothing changed', async () => {
    const { engine, runner } = await readyEngine();
    await engine.startDock();
    const seen = vi.fn();
    engine.onStateChange(seen);
    for (let i = 0; i < 500; i++) runner.spawned[0]!.emitStderr('WARN: noisy\n');
    expect(seen).not.toHaveBeenCalled();
    await engine.pollDevicesOnce();
    await engine.pollDevicesOnce();
    expect(seen).toHaveBeenCalledTimes(1);
    expect(sessionOf(engine.getSnapshot()).health.top.warnings).toBe(500);
  });

  it('includes warnings printed while the streams were starting', async () => {
    const { engine, runner } = await readyEngine();
    runner.onSpawn(
      (c) => c.args.includes('--display-id=0'),
      (_call, proc) => queueMicrotask(() => proc.emitStderr('WARN: slow start\n')),
    );
    await engine.startDock();
    expect(sessionOf(engine.getSnapshot()).health.top.warnings).toBe(1);
    expect(engine.getLogs('warn').at(-1)?.message).toBe('Top screen: WARN: slow start');
  });

  it('counts recovered cable pulls and stream crashes until the user ends a session', async () => {
    const { engine, runner, usb, unplug } = await readyEngine();
    await engine.startDock();

    unplug();
    await engine.pollDevicesOnce();
    expect(engine.getSnapshot().state).toBe('WaitingForDevice');
    usb.attached = true;
    await engine.pollDevicesOnce();
    await engine.pollDevicesOnce();
    await engine.startDock();
    expect(sessionOf(engine.getSnapshot()).health.reconnects).toBe(1);

    runner.spawned.at(-1)!.crash(1, 'ERROR: lost\n');
    await vi.waitFor(() => expect(engine.getSnapshot().state).toBe('Error'));
    await engine.dismissError();
    await engine.startDock();
    expect(sessionOf(engine.getSnapshot()).health).toEqual({
      top: { warnings: 0, errors: 0 },
      bottom: { warnings: 0, errors: 0 },
      reconnects: 2,
    });

    await engine.stopSession();
    await engine.startDock();
    expect(sessionOf(engine.getSnapshot()).health.reconnects).toBe(0);
  });

  it('reports what the streams launched with, even when settings change during and after docking', async () => {
    const { engine, runner } = await readyEngine();
    await engine.applyPreset('balanced');
    await engine.saveProfile('Couch RPG');
    let changed: Promise<unknown> | undefined;
    const locked = new Map<string, EngineSnapshot>();
    engine.onStateChange((s) => {
      if (s.state === 'Docking' && !changed) changed = engine.applyPreset('maximum-99m');
      if (s.state === 'Docking' || s.state === 'ActiveSession' || s.state === 'CleaningUp')
        locked.set(s.state, s);
    });
    await engine.startDock();
    await changed;
    expect(engine.getSettings().preset).toBe('maximum-99m');

    const session = sessionOf(engine.getSnapshot());
    expect(session.presetLabel).toBe('Couch RPG');
    const report = await engine.formatDiagnostics({
      appVersion: '1',
      platform: 'win32',
      release: '10',
      arch: 'x64',
      hostname: '',
      usernames: [],
    });
    expect(JSON.parse(report).preset).toMatch(/^Saved profile: Top 48 Mbps/);
    expect(report).not.toContain('Couch RPG');
    expect(session.stream).toMatchObject({ topBitrateMbps: 48, operatingRateFps: 60 });
    const args = runner.calls.filter((c) => c.kind === 'spawn').map((c) => c.args);
    expect(args[0]).toContain('--video-bit-rate=48M');
    expect(args[1]).toContain('--video-bit-rate=24M');
    await engine.stopSession();
    for (const snapshot of locked.values()) {
      const ui = { ...sessionUi('settings-video'), settings: engine.getSettings(), snapshot };
      const pane = renderToStaticMarkup(createElement(Preferences, { ui }));
      expect(pane).toContain('Locked until the session ends.');
      expect(pane).toContain('Profile “Couch RPG”. Top 48 Mbps');
    }
  });
});

describe('Companion during a session', () => {
  it('shows the session record and real counts, not the settings for the next session', () => {
    const ui = sessionUi('active');
    const session = sessionOf(ui.snapshot);
    session.presetLabel = 'Night racing';
    session.stream = { ...session.stream, topBitrateMbps: 80, bottomBitrateMbps: 24, videoCodec: 'h265' };
    const cell = (name: string) =>
      new RegExp(`<dt>${name}</dt><dd[^>]*>(.*?)</dd>`)
        .exec(renderToStaticMarkup(createElement(Companion, { ui })))?.[1]
        ?.replace(/<[^>]*>/g, '');
    const opensLog = () =>
      [...renderToStaticMarkup(createElement(Companion, { ui })).matchAll(/<dd[^>]*><button[^>]*>(\d+)/g)].map(
        ([, count]) => count,
      );

    const quiet = renderToStaticMarkup(createElement(Companion, { ui }));
    expect(quiet).toContain('120 Hz · 80 Mbps · H.265');
    expect(quiet).toContain('120 Hz · 24 Mbps · H.265');
    expect(quiet).not.toMatch(/fps|dropped|99 Mbps/i);
    expect(['Preset', 'Streams', 'Reconnects', 'Warnings', 'Errors'].map(cell)).toEqual([
      'Night racing',
      '2 of 2',
      '0',
      '0',
      '0',
    ]);
    expect(opensLog()).toEqual([]);

    session.health = {
      top: { warnings: 2, errors: 0 },
      bottom: { warnings: 1, errors: 1 },
      reconnects: 4,
    };
    expect(['Reconnects', 'Warnings', 'Errors'].map(cell)).toEqual(['4', '3', '1']);
    expect(opensLog()).toEqual(['3', '1']);
    session.health.bottom = { warnings: 1, errors: 0 };
    expect(opensLog()).toEqual(['3']);
  });
});
