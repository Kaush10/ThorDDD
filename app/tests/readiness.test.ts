import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  checkReadiness,
  createDefaultSettings,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  ThorEngine,
  type ThorSettings,
} from '../src/core';
import { Companion } from '../src/renderer/Companion';
import { Preferences } from '../src/renderer/Preferences';
import { companionBoard, fixture, type UI } from '../src/renderer/model';
import { Diagnostics } from '../src/renderer/Screens';

const THOR = 'THOR-1 device model:Ayn_Thor';

/** A real engine over a fake PC. Tests change what adb, the bin folder and Windows report. */
function setup() {
  const pc = {
    fs: new InMemoryFileSystem(),
    adb: { devices: '', exitCode: 0 },
    monitors: new FakeDisplayProvider().getMonitors(),
  };
  pc.fs.seedValidToolBinDir('bin');
  const runner = new FakeCommandRunner();
  runner.onExec(
    (c) => c.args[0] === 'devices',
    () => ({
      exitCode: pc.adb.exitCode,
      stdout: `List of devices attached\n${pc.adb.devices}\n`,
    }),
  );
  runner.onExec(
    (c) => c.args.includes('THOR-1') && !pc.adb.devices.includes('THOR-1 device'),
    () => ({ exitCode: 1, stderr: "error: device 'THOR-1' not found" }),
  );
  const launch = () =>
    new ThorEngine({
      dataDir: 'data',
      fs: pc.fs,
      runner,
      clock: new FakeClock(),
      displayProvider: { getMonitors: () => pc.monitors },
      toolResolveOptions: { binDirOverride: 'bin' },
      autoStartPolling: false,
    });
  let engine = launch();
  const checks = () =>
    checkReadiness({
      snapshot: engine.getSnapshot(),
      settings: engine.getSettings(),
      monitors: pc.monitors,
    });
  return {
    pc,
    get engine() {
      return engine;
    },
    relaunch: async () => {
      engine = launch();
      await engine.start();
    },
    checks,
    check: (label: string) => checks().find((c) => c.label === label)!,
    device: async (devices: string) => {
      pc.adb.devices = devices;
      await engine.pollDevicesOnce();
      return checks().find((c) => c.label === 'Ayn Thor')!;
    },
    ui: (overrides: Partial<UI> = {}): UI => ({
      ...fixture('waiting', 'light', createDefaultSettings()),
      isDemoMode: false,
      board: companionBoard(engine.getSnapshot()),
      snapshot: engine.getSnapshot(),
      settings: engine.getSettings(),
      monitors: pc.monitors,
      go: vi.fn(),
      update: vi.fn(),
      preset: vi.fn(),
      profile: { save: vi.fn(), duplicate: vi.fn(), rename: vi.fn(), remove: vi.fn() },
      device: vi.fn(),
      ...overrides,
    }),
  };
}

describe('readiness of the bundled tools', () => {
  it('claims nothing before the first check', () => {
    const { checks } = setup();
    expect(
      checks()
        .filter((c) => c.label !== 'Monitor layout')
        .map((c) => c.level),
    ).toEqual(['unknown', 'unknown', 'unknown', 'unknown']);
  });

  it('names each broken file under the tool that needs it, until a new check passes', async () => {
    const { pc, engine, check } = setup();
    const broken = new InMemoryFileSystem();
    broken.seedValidToolBinDir('bin', {
      omit: ['AdbWinApi.dll', 'VirtualDesktop11-24H2.exe'],
      zeroByte: ['SDL3.dll'],
    });
    const stat = vi.spyOn(pc.fs, 'stat').mockImplementation((path) => broken.stat(path));
    await engine.start();

    expect(check('ADB')).toMatchObject({ level: 'blocked', status: 'Files missing' });
    expect(check('ADB').detail).toContain('AdbWinApi.dll');
    expect(check('ADB').detail).not.toContain('SDL3.dll');
    expect(check('scrcpy')).toMatchObject({ level: 'blocked', status: 'Files damaged' });
    expect(check('scrcpy').detail).toContain('SDL3.dll');
    expect(check('Virtual desktop helper').level).toBe('note');
    expect(check('Ayn Thor').level).toBe('unknown');

    stat.mockRestore();
    await engine.recheckTools();
    for (const label of ['ADB', 'scrcpy', 'Virtual desktop helper']) {
      expect(check(label)).toMatchObject({ level: 'ready', status: 'Ready' });
    }
  });

  it('blames ADB, not its files or the handheld, when the ADB server fails', async () => {
    const { pc, engine, check, device } = setup();
    await engine.start();
    expect((await device(THOR)).level).toBe('ready');
    pc.adb.exitCode = 1;
    await engine.pollDevicesOnce();
    expect(check('ADB')).toMatchObject({ level: 'blocked', status: 'Not responding' });
    expect(check('scrcpy').level).toBe('ready');
    expect(check('Ayn Thor').level).toBe('unknown');

    pc.adb.exitCode = 0;
    await engine.recheckTools();
    expect(check('ADB').level).toBe('ready');
  });
});

describe('readiness of the Ayn Thor', () => {
  it('follows the cable from unplugged to a session and back', async () => {
    const { engine, device, check } = setup();
    await engine.start();
    expect(await device('')).toMatchObject({ level: 'blocked', status: 'Not connected' });
    expect(await device('THOR-1 offline')).toMatchObject({ level: 'blocked', status: 'Offline' });
    expect(await device('THOR-1 recovery')).toMatchObject({
      level: 'blocked',
      status: 'In recovery mode',
    });
    expect(await device('THOR-1 unauthorized')).toMatchObject({
      level: 'blocked',
      status: 'Not authorized',
    });
    expect(await device(THOR)).toEqual({
      label: 'Ayn Thor',
      level: 'ready',
      status: 'Connected',
      detail: 'THOR-1',
    });
    await engine.startDock();
    expect(check('Ayn Thor')).toMatchObject({ level: 'ready', status: 'In use' });
    expect((await device('')).status).toBe('Not connected');
  });

  it('is not sure about a device that does not look like an Ayn Thor', async () => {
    const { engine, device } = setup();
    await engine.start();
    const phone = await device('PHONE-1 device model:Pixel_9');
    expect(phone).toMatchObject({ level: 'note', status: 'Not recognized' });
    expect(phone.detail).toContain('PHONE-1');
    await engine.updateSettings({ general: { autoDockOnConnect: true } });
    expect((await engine.pollDevicesOnce()).state).toBe('Connecting');
  });

  it('asks for the handheld a crash left changed before another one can start', async () => {
    const app = setup();
    await app.engine.start();
    await app.device(THOR);
    await app.engine.startDock();
    await app.relaunch();

    const other = await app.device('THOR-2 device model:Ayn_Thor');
    expect(other).toMatchObject({ level: 'blocked', status: 'Cleanup pending' });
    expect(other.detail).toContain('THOR-1');
    // Start is disabled here, so the board has to say why.
    const board = renderToStaticMarkup(createElement(Companion, { ui: app.ui() }));
    expect(board).toContain(other.detail);
    expect(board).not.toContain('Ayn Thor is ready');

    expect((await app.device(`THOR-2 device model:Ayn_Thor\n${THOR}`)).level).toBe('ready');
  });
});

describe('readiness of the monitor layout', () => {
  const layout = (monitorCount: number, display: Partial<ThorSettings['display']> = {}) => {
    const { snapshot, settings, monitors } = fixture('ready', 'light', createDefaultSettings());
    return checkReadiness({
      snapshot,
      monitors: monitors.slice(0, monitorCount),
      settings: { ...settings, display: { ...settings.display, ...display } },
    }).at(-1)!;
  };
  const manual = (topMonitorId: string, bottomMonitorId: string) =>
    ({ mappingMode: 'manual', topMonitorId, bottomMonitorId }) as const;

  it.each([
    ['two monitors', layout(2), 'ready', 'Top 1 · Bottom 2'],
    ['a saved swap', layout(2, manual('2', '1')), 'ready', 'Top 2 · Bottom 1'],
    ['a fixed position', layout(2, { useManualCoordinates: true }), 'ready', 'Fixed position'],
    ['both on one', layout(2, manual('2', '2')), 'note', 'Both on monitor 2'],
    ['an unplugged choice', layout(2, manual('2', '9')), 'note', 'Monitor not connected'],
    ['a lone monitor', layout(1, manual('2', '1')), 'note', 'One monitor'],
    ['a disconnected lower monitor', layout(1, { useManualCoordinates: true, manualBottomWindowY: 1440 }), 'note', 'One monitor'],
    ['windows on two monitors', layout(2, { windowMode: 'windowed' }), 'ready', 'Top 1 · Bottom 2'],
    [
      'windows, which ignore a fixed position',
      layout(2, { windowMode: 'windowed', useManualCoordinates: true }),
      'ready',
      'Top 1 · Bottom 2',
    ],
    ['full screen on one', layout(1, { windowMode: 'fullscreen' }), 'note', 'One monitor'],
    [
      'full screen after disconnecting the lower monitor',
      layout(1, { windowMode: 'fullscreen', useManualCoordinates: true, manualBottomWindowY: 1440 }),
      'note',
      'One monitor',
    ],
    ['no monitors', layout(0), 'note', 'No monitors found'],
  ])('reads %s', (_, check, level, status) => {
    expect(check).toMatchObject({ level, status });
  });

  it('says where the screens go when a saved monitor is unplugged', () => {
    expect(layout(2, manual('2', '9')).detail).toContain('Top 2 · Bottom 1');
  });

  it('notices when a running session loses its monitor', () => {
    const { snapshot, settings, monitors } = fixture('active', 'light', createDefaultSettings());
    const during = (connected: typeof monitors) =>
      checkReadiness({ snapshot, settings, monitors: connected }).at(-1)!;
    expect(during(monitors)).toMatchObject({ level: 'ready', status: 'Top 1 · Bottom 2' });
    expect(during([...monitors, { ...monitors[0]!, id: '3' }].slice(1))).toMatchObject({
      level: 'note',
      status: 'Monitor not connected',
    });
  });
});

describe('the checklist on screen', () => {
  it('describes automatic recovery without promising a fixed display ID', () => {
    const { ui } = setup();
    const ready = ui();
    const diagnostics = renderToStaticMarkup(createElement(Diagnostics, { ui: ready }));
    expect(diagnostics).not.toContain('Resets Display 4');
    const active = fixture('active', 'light', createDefaultSettings());
    if (active.snapshot.state !== 'ActiveSession') throw Error('Expected a session');
    active.snapshot.session.bottomDisplayId = 7;
    const displays = ui({ ...active, board: 'settings' });
    const markup = renderToStaticMarkup(createElement(Preferences, { ui: displays }));
    expect(markup).toContain('Auto (7)');
    expect(markup).not.toContain('Auto (4)');
  });

  const render = (board: typeof Companion | typeof Diagnostics, ui: UI) =>
    renderToStaticMarkup(createElement(board, { ui }));

  it('does not promise a dedicated desktop when the helper is unavailable', async () => {
    const { pc, engine, device, ui } = setup();
    pc.fs.seedFile('bin/VirtualDesktop11-24H2.exe', '');
    await engine.start();
    await device(THOR);
    const board = render(Companion, ui());
    expect(board).toContain('Start Dual-Screen');
    expect(board).not.toContain('Dedicated desktop');
  });

  it('puts the next step for the cable in the waiting headline', async () => {
    const { engine, device, ui } = setup();
    await engine.start();
    for (const line of ['', 'THOR-1 offline']) {
      const { status, detail } = await device(line);
      const board = render(Companion, ui());
      expect(board).toContain(status);
      expect(board).toContain(detail);
      expect(board).toContain('Monitor layout');
    }
  });

  it('offers a new check in Diagnostics only when an error stopped the automatic ones', async () => {
    const { pc, engine, check, ui } = setup();
    await engine.start();
    expect(render(Diagnostics, ui())).not.toContain('Check Again');
    pc.adb.exitCode = 1;
    await engine.pollDevicesOnce();
    const diagnostics = render(Diagnostics, ui());
    expect(diagnostics).toContain('Check Again');
    expect(diagnostics).toContain(check('ADB').detail);
  });
});
