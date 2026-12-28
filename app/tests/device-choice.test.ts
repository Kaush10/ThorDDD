import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  applyPresetToSettings,
  createDefaultSettings,
  duplicatePreset,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  ThorEngine,
  type EngineSnapshot,
  type ThorSettings,
} from '../src/core';
import { Companion } from '../src/renderer/Companion';
import { companionBoard, editableDevices, fixture } from '../src/renderer/model';

const A = 'THOR-A';
const B = 'THOR-B';

async function launch(...attached: string[]) {
  const fs = new InMemoryFileSystem();
  fs.seedValidToolBinDir('bin');
  const usb = { attached, status: new Map<string, string>() };
  const runner = new FakeCommandRunner().onExec(
    (c) => c.args[0] === 'devices',
    () => ({
      stdout:
        'List of devices attached\n' +
        usb.attached.map((s) => `${s} ${usb.status.get(s) ?? 'device'} model:Ayn_Thor\n`).join(''),
    }),
  );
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
  const target = () => {
    const s = engine.getSnapshot();
    if (s.state === 'ActiveSession') return s.session.device.serial;
    return s.state === 'Connecting' ? s.device.serial : s.state;
  };
  return { engine, usb, target, runner };
}

function companion(
  snapshot: EngineSnapshot,
  settings = createDefaultSettings(),
  monitors = fixture('ready', 'light', settings).monitors,
) {
  const ui = {
    ...fixture('ready', 'light', settings),
    settings,
    monitors,
    snapshot,
    isDemoMode: false,
    board: companionBoard(snapshot),
    go: vi.fn(),
    update: vi.fn(),
    preset: vi.fn(),
    profile: { save: vi.fn(), duplicate: vi.fn(), rename: vi.fn(), remove: vi.fn() },
    device: vi.fn(),
  };
  return renderToStaticMarkup(createElement(Companion, { ui }));
}

describe('the preset summary', () => {
  it('keeps a duplicated profile’s name and stream when starting a demo session', () => {
    const { settings } = fixture('ready', 'dark', createDefaultSettings());
    const copy = duplicatePreset(settings, 'profile:night-racing', 'profile:copy');
    const selected = applyPresetToSettings(copy, 'profile:copy');
    const { snapshot } = fixture('active', 'dark', selected);
    const markup = companion(snapshot, selected);
    expect(markup).toContain('Night racing copy');
    expect(markup).toContain('120 Hz · 80 Mbps · H.265');
  });

  it('reads the same with one device, with several, and during the session', () => {
    const summary = (board: 'ready' | 'multi-device' | 'active') => {
      const { snapshot, settings } = fixture(board, 'light', createDefaultSettings());
      const markup = companion(snapshot, applyPresetToSettings(settings, 'profile:night-racing'));
      expect(markup).toContain('Opus audio');
      expect(markup).toContain('Night racing');
      return /<div class="targets">.*?<div class="column actions">/.exec(markup)?.[0].replace(/<[^>]*>/g, '|');
    };
    const ready = summary('ready');
    expect(ready).toContain('120 Hz · 80 Mbps · H.265');
    expect(ready).toContain('120 Hz · 24 Mbps · H.265');
    expect(summary('multi-device')).toBe(ready);
    expect(summary('active')).toBe(ready);
  });
});

describe('the mode line', () => {
  const line = (markup: string) => /<p>([^<]*)<\/p><\/div><div class="column actions">/.exec(markup)?.[1];

  it.each<[Partial<ThorSettings['display']>, boolean, number, string | undefined]>([
    [{}, false, 2, undefined],
    [{}, false, 1, undefined],
    [{}, true, 2, 'OLED off'],
    [{ windowMode: 'fullscreen' }, false, 2, 'Fullscreen'],
    [{ windowMode: 'windowed' }, false, 2, 'Windowed'],
    [{ windowMode: 'windowed', alwaysOnTop: true }, true, 2, 'OLED off · Windowed · Always on top'],
    // Kept on top has an effect only in a window, which on Auto takes a single monitor.
    [{ alwaysOnTop: true }, false, 1, 'Windowed · Always on top'],
    [{ alwaysOnTop: true }, false, 2, undefined],
    [{ windowMode: 'fullscreen', alwaysOnTop: true }, false, 2, 'Fullscreen'],
  ])('with %o, screens off %s and %i monitors reads %s', (display, turnScreenOff, count, expected) => {
    const defaults = createDefaultSettings();
    const settings = {
      ...defaults,
      display: { ...defaults.display, ...display },
      stream: { ...defaults.stream, turnScreenOff },
    };
    for (const board of ['ready', 'multi-device'] as const) {
      const { snapshot, monitors } = fixture(board, 'light', settings);
      expect(line(companion(snapshot, settings, monitors.slice(0, count)))).toBe(expected);
    }
  });

  it('keeps the launch modes from docking until cleanup ends, whatever is saved meanwhile', async () => {
    const { engine } = await launch(A);
    const seen: Record<string, string | undefined> = {};
    const look = () => line(companion(engine.getSnapshot(), engine.getSettings()));
    await engine.updateSettings({
      display: { windowMode: 'windowed', alwaysOnTop: true },
      stream: { turnScreenOff: true },
    });
    engine.onStateChange(({ state }) => (seen[state] = look()));
    const docking = engine.startDock();
    await engine.updateSettings({
      display: { windowMode: 'auto', alwaysOnTop: false },
      stream: { turnScreenOff: false },
    });
    await docking;
    await engine.stopSession();
    const launched = 'OLED off · Windowed · Always on top';
    expect(seen).toEqual({
      Docking: launched,
      ActiveSession: launched,
      CleaningUp: launched,
      Connecting: undefined,
    });
  });
});

describe('choosing between connected devices', () => {
  it('does not claim a stream crash was fully restored while a reset is pending', async () => {
    const { engine, runner } = await launch(A);
    await engine.startDock();
    runner.onExecOnce((c) => c.args.includes('density'), () => ({ exitCode: 1 }));
    runner.spawned[0]!.crash(1);
    await vi.waitFor(() => expect(engine.getSnapshot().state).toBe('Error'));
    const board = companion(engine.getSnapshot());
    expect(board).not.toContain('restored your Ayn Thor');
    expect(board).toContain('Cleanup is still pending');
  });

  it('offers an authorized fallback without auto-starting it or forgetting the pick', async () => {
    const { engine, usb, target } = await launch(A, B);
    await engine.selectDevice(B);
    await engine.updateSettings({ general: { autoDockOnConnect: true } });
    for (const status of ['unauthorized', 'offline']) {
      usb.status.set(B, status);
      expect((await engine.pollDevicesOnce()).state).toBe('Connecting');
      await engine.selectDevice(B);
      expect(target()).toBe(A);
    }
    usb.status.delete(B);
    expect((await engine.pollDevicesOnce()).state).toBe('Connecting');
    expect(target()).toBe(B);
  });

  it('releases a stop hold on unplug during cleanup even when another device stays', async () => {
    const { engine, usb, target } = await launch(A, B);
    await engine.startDock();
    usb.attached = [B];
    await engine.stopSession();
    expect(target()).toBe(B);
    usb.attached = [A];
    await engine.updateSettings({ general: { autoDockOnConnect: true } });
    expect((await engine.pollDevicesOnce()).state).toBe('ActiveSession');
    expect(target()).toBe(A);
  });

  it('keeps the unplugged target separate from the two devices still connected', async () => {
    const { engine, usb, runner } = await launch(A, B, 'THOR-C');
    await engine.updateDevice(A, { nickname: 'Living Room Thor' });
    await engine.startDock();
    usb.attached = [B, 'THOR-C'];
    runner.onExecOnce(
      (c) => c.args.includes('size'),
      () => ({ exitCode: 1, stderr: 'device offline' }),
    );
    let report!: Promise<string>;
    let unplugged = engine.getSnapshot();
    const off = engine.onStateChange((s) => {
      if (s.state !== 'CleaningUp') return;
      off();
      unplugged = s;
      report = engine.formatDiagnostics({
        appVersion: 'test',
        platform: 'win32',
        release: '10',
        arch: 'x64',
        hostname: '',
        usernames: [],
      });
    });
    await engine.pollDevicesOnce();
    expect(editableDevices(unplugged, engine.getSettings().devices)).toMatchObject([
      { serial: B, connected: true },
      { serial: 'THOR-C', connected: true },
      { serial: A, connected: false },
    ]);
    expect(companion(unplugged, engine.getSettings())).toContain('Living Room Thor disconnected');
    const text = await report;
    expect(JSON.parse(text).devices).toHaveLength(2);
    expect(text).not.toContain(A);

    const cleanup = engine.emergencyRestore();
    const locked = engine.getSnapshot();
    expect(locked).toMatchObject({ state: 'CleaningUp', deviceSerial: A });
    expect(companion(locked)).not.toContain('radiogroup');
    await cleanup;
  });

  it('remembers the pick through polls and sessions, and falls back once it is unplugged', async () => {
    const { engine, usb, target } = await launch(A, B);
    expect(target()).toBe(A);
    await engine.selectDevice(B);
    await engine.pollDevicesOnce();
    await engine.startDock();
    await engine.stopSession();
    await engine.pollDevicesOnce();
    expect(target()).toBe(B);
    usb.attached = [A];
    await engine.pollDevicesOnce();
    expect(target()).toBe(A);
  });

  it('lets the user switch while auto-dock is on, and waits for Start', async () => {
    const { engine, usb, target } = await launch();
    await engine.updateSettings({ general: { autoDockOnConnect: true } });
    usb.attached = [A, B];
    expect((await engine.pollDevicesOnce()).state).toBe('ActiveSession');
    expect(target()).toBe(A);
    await engine.stopSession();
    await engine.selectDevice(B);
    expect((await engine.pollDevicesOnce()).state).toBe('Connecting');
    expect(target()).toBe(B);
    // Losing the picked device falls back to the one the user stopped, which still waits.
    usb.attached = [A];
    expect((await engine.pollDevicesOnce()).state).toBe('Connecting');
    expect(target()).toBe(A);
  });

  it('holds the choice in place, locked, until the docked device is put back', async () => {
    const { engine, target } = await launch(A, B);
    await engine.selectDevice(B);
    const seen = new Map<string, EngineSnapshot>();
    const attempts: Promise<unknown>[] = [];
    engine.onStateChange((s) => {
      seen.set(s.state, s);
      if (s.state !== 'Connecting') attempts.push(engine.selectDevice(A));
    });
    const docking = engine.startDock();
    await engine.stopSession();
    await docking;
    await Promise.all(attempts);
    expect(engine.getRecentSessions().map((s) => s.outcome)).toEqual(['Clean exit']);
    expect([...seen.keys()]).toEqual(['Docking', 'CleaningUp', 'Connecting']);
    for (const state of ['Docking', 'CleaningUp']) {
      const markup = companion(seen.get(state)!);
      expect(markup.match(/<input type="radio"[^>]*disabled=""/g)).toHaveLength(2);
      expect(markup).toMatch(/title="THOR-B"><input[^>]*checked=""/);
      expect(markup).toContain('Keep your Ayn Thor connected.');
    }
    await engine.selectDevice(B);
    await engine.startDock();
    await engine.selectDevice(A);
    expect(target()).toBe(B);
  });

  it('leaves the single-device screens as they were', async () => {
    const { engine } = await launch(A);
    const seen = new Map<string, EngineSnapshot>([['Connecting', engine.getSnapshot()]]);
    engine.onStateChange((s) => seen.set(s.state, s));
    const docking = engine.startDock();
    await engine.stopSession();
    await docking;
    for (const snapshot of seen.values()) expect(companion(snapshot)).not.toContain('radiogroup');
    expect(companion(seen.get('Docking')!)).toContain('<p>Keep your Ayn Thor connected.</p>');
  });
});
