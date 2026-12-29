import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Menu, Tray, globalShortcut, nativeImage, nativeTheme } from 'electron';
import { companion } from '../src/main/tray';
import {
  createDefaultSettings,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  ThorEngine,
} from '../src/core';
import { fixture, type UI } from '../src/renderer/model';
import { TrayPreview } from '../src/renderer/Screens';

const traySpies = {
  setImage: vi.fn(),
  setToolTip: vi.fn(),
  setContextMenu: vi.fn(),
  destroy: vi.fn(),
};

vi.mock('electron', () => ({
  Menu: { buildFromTemplate: vi.fn((template) => ({ template })) },
  Tray: class {
    on() {}
    setImage(...args: unknown[]) {
      traySpies.setImage(...args);
    }
    setToolTip(...args: unknown[]) {
      traySpies.setToolTip(...args);
    }
    setContextMenu(...args: unknown[]) {
      traySpies.setContextMenu(...args);
    }
    destroy() {
      traySpies.destroy();
    }
  },
  nativeTheme: {
    shouldUseDarkColorsForSystemIntegratedUI: false,
    on: vi.fn(),
    off: vi.fn(),
  },
  nativeImage: { createFromPath: vi.fn((p: string) => ({ path: p })) },
  globalShortcut: { register: vi.fn(() => true), unregister: vi.fn(), unregisterAll: vi.fn() },
}));

beforeEach(() => {
  vi.clearAllMocks();
  (nativeTheme as { shouldUseDarkColorsForSystemIntegratedUI: boolean }).shouldUseDarkColorsForSystemIntegratedUI = false;
  vi.mocked(globalShortcut.register).mockReturnValue(true);
});

afterEach(() => {
  vi.useRealTimers();
});

it('owns Ctrl+Shift+Q only between ActiveSession and cleanup', () => {
  let snapshot = fixture('ready', 'light', createDefaultSettings()).snapshot;
  let refresh = () => {};
  const stopSession = vi.fn();
  const engine = {
    getSnapshot: () => snapshot,
    getSettings: createDefaultSettings,
    reportStopShortcut: vi.fn(),
    onSettingsChange: () => () => {},
    onStateChange: (cb: () => void) => {
      refresh = cb;
      return () => {};
    },
    stopSession,
  };
  const dispose = companion(engine as unknown as ThorEngine, 'assets', vi.fn(), vi.fn(), vi.fn());
  try {
    expect(globalShortcut.register).not.toHaveBeenCalled();
    snapshot = fixture('active', 'dark', createDefaultSettings()).snapshot;
    refresh();
    refresh();
    expect(globalShortcut.register).toHaveBeenCalledTimes(1);
    const [key, stop] = vi.mocked(globalShortcut.register).mock.calls[0]!;
    expect(key).toBe('Ctrl+Shift+Q');
    stop();
    expect(stopSession).toHaveBeenCalledWith('hotkey-stop');
    if (snapshot.state !== 'ActiveSession') throw Error('Invalid fixture');
    snapshot = {
      state: 'CleaningUp',
      toolHealth: snapshot.toolHealth,
      step: 'restore',
      reason: 'hotkey-stop',
      devices: [],
    };
    refresh();
    expect(globalShortcut.unregister).toHaveBeenCalledWith(key);
  } finally {
    dispose();
  }
  expect(globalShortcut.unregister).toHaveBeenCalledTimes(1);
});

it('updates tooltip at 1 Hz during ActiveSession without reloading tray icons or rebuilding context menu', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-19T12:00:00.000Z'));

  const activeSnap = fixture('active', 'dark', createDefaultSettings()).snapshot;
  if (activeSnap.state !== 'ActiveSession') throw Error('Invalid fixture');
  activeSnap.session.startedAtMs = Date.now();

  let snapshot = activeSnap;
  let themeUpdated = () => {};
  vi.mocked(nativeTheme.on).mockImplementation(((event: string, cb: () => void) => {
    if (event === 'updated') themeUpdated = cb;
    return nativeTheme;
  }) as unknown as typeof nativeTheme.on);

  const engine = {
    getSnapshot: () => snapshot,
    getSettings: createDefaultSettings,
    reportStopShortcut: vi.fn(),
    onSettingsChange: () => () => {},
    onStateChange: () => () => {},
    stopSession: vi.fn(),
  };

  const dispose = companion(engine as unknown as ThorEngine, 'assets', vi.fn(), vi.fn(), vi.fn());
  try {
    const initialIconCalls = vi.mocked(nativeImage.createFromPath).mock.calls.length;
    const initialSetImageCalls = traySpies.setImage.mock.calls.length;
    const initialMenuCalls = vi.mocked(Menu.buildFromTemplate).mock.calls.length;
    const initialSetContextMenuCalls = traySpies.setContextMenu.mock.calls.length;
    const initialTooltipCalls = traySpies.setToolTip.mock.calls.length;

    vi.advanceTimersByTime(5_000);

    // Tooltip advances every second, while icon and menu remain untouched
    expect(traySpies.setToolTip.mock.calls.length).toBe(initialTooltipCalls + 5);
    expect(traySpies.setToolTip).toHaveBeenLastCalledWith('ThorDDD · Ayn Thor · Dual-Screen Active  00:00:05');
    expect(vi.mocked(nativeImage.createFromPath).mock.calls.length).toBe(initialIconCalls);
    expect(traySpies.setImage.mock.calls.length).toBe(initialSetImageCalls);
    expect(vi.mocked(Menu.buildFromTemplate).mock.calls.length).toBe(initialMenuCalls);
    expect(traySpies.setContextMenu.mock.calls.length).toBe(initialSetContextMenuCalls);

    // Changing system theme reloads icon once without rebuilding context menu
    (nativeTheme as { shouldUseDarkColorsForSystemIntegratedUI: boolean }).shouldUseDarkColorsForSystemIntegratedUI = true;
    themeUpdated();
    expect(traySpies.setImage.mock.calls.length).toBe(initialSetImageCalls + 1);
    expect(traySpies.setContextMenu.mock.calls.length).toBe(initialSetContextMenuCalls);
  } finally {
    dispose();
  }
  expect(Tray).toBeDefined();
});

it('escapes ampersands in Win32 menu labels', () => {
  const errorSnap = fixture('error', 'light', createDefaultSettings()).snapshot;
  if (errorSnap.state !== 'Error') throw Error('Invalid fixture');
  const errorWithAmpersand = {
    ...errorSnap,
    error: { ...errorSnap.error, title: 'ADB & USB Error' },
  };
  const engine = {
    getSnapshot: () => errorWithAmpersand,
    getSettings: createDefaultSettings,
    onSettingsChange: () => () => {},
    onStateChange: () => () => {},
  };

  const dispose = companion(engine as unknown as ThorEngine, 'assets', vi.fn(), vi.fn(), vi.fn());
  try {
    const firstTemplate = vi.mocked(Menu.buildFromTemplate).mock.calls[0]?.[0] as Array<{
      label?: string;
    }>;
    expect(firstTemplate[0]?.label).toBe('Ayn Thor · ADB && USB Error');
  } finally {
    dispose();
  }
});

interface MenuItem {
  label?: string;
  enabled?: boolean;
  type?: string;
  accelerator?: string;
  checked?: boolean;
  click?: () => void;
  submenu?: MenuItem[];
}

async function trayOnReadyEngine(attached = ['THOR-TEST-1'], model = 'Ayn_Thor') {
  const usb = { attached, status: new Map<string, string>() };
  const fs = new InMemoryFileSystem();
  fs.seedValidToolBinDir('bin');
  const runner = new FakeCommandRunner();
  runner.onExec(
    (c) => c.args[0] === 'devices',
    () => ({
      stdout:
        'List of devices attached\n' +
        usb.attached.map((s) => `${s} ${usb.status.get(s) ?? 'device'} model:${model}\n`).join(''),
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
  const openPreferences = vi.fn();
  const dispose = companion(engine, 'assets', vi.fn(), openPreferences, vi.fn());
  const menu = () => vi.mocked(Menu.buildFromTemplate).mock.lastCall![0] as MenuItem[];
  const header = () => menu()[0]!.label;
  const tooltip = () => traySpies.setToolTip.mock.lastCall![0] as string;
  const presetMenu = () => menu().find((item) => item.label?.startsWith('Preset'))!;
  const deviceMenu = () => menu().find((item) => item.label?.startsWith('Device'));
  const radios = (item?: MenuItem) =>
    item?.submenu!.map((i) => `${i.checked ? '●' : '○'} ${i.label}`);
  const checked = () => radios(presetMenu())!;
  const pick = (label: string) => presetMenu().submenu!.find((i) => i.label === label)!.click!();
  const pickDevice = (label: string) =>
    deviceMenu()!.submenu!.find((i) => i.label === label)!.click!();
  return {
    engine,
    menu,
    fs,
    usb,
    runner,
    dispose,
    header,
    tooltip,
    presetMenu,
    deviceMenu,
    radios,
    checked,
    pick,
    pickDevice,
    openPreferences,
  };
}

it('offers Open Preferences… after Open ThorDDD in every state', async () => {
  const { engine, menu, dispose, openPreferences } = await trayOnReadyEngine();
  const item = () => menu()[menu().findIndex((i) => i.label === 'Open ThorDDD') + 1]!;
  const offered: Record<string, boolean> = {};
  engine.onStateChange((s) => {
    offered[s.state] = item().label === 'Open Preferences…' && item().enabled !== false;
  });
  try {
    await engine.startDock();
    await engine.stopSession();
    expect(offered).toEqual({
      Docking: true,
      ActiveSession: true,
      CleaningUp: true,
      Connecting: true,
    });
    item().click!();
    expect(openPreferences).toHaveBeenCalledOnce();
  } finally {
    dispose();
  }
});

it.each([
  ['windowed', { windowMode: 'windowed' }, 'Windowed'],
  ['windowed on top', { windowMode: 'windowed', alwaysOnTop: true }, 'Windowed · Always on top'],
  ['fullscreen', { windowMode: 'fullscreen' }, 'Fullscreen'],
  ['Auto', { windowMode: 'auto' }, null],
] as const)('names the %s window mode the session launched with', async (_name, display, mode) => {
  const { engine, menu, tooltip, dispose } = await trayOnReadyEngine();
  // The item under the header, and the tooltip without the session clock.
  const shown = () => [menu()[1], tooltip().replace(/  [\d:]+/, '')];
  const ready = [{ type: 'separator' }, 'ThorDDD · Ayn Thor · Ready · USB connected'];
  const active = [
    mode ? { label: mode, enabled: false } : { type: 'separator' },
    ['ThorDDD · Ayn Thor · Dual-Screen Active', mode].filter(Boolean).join(' · '),
  ];
  try {
    await engine.updateSettings({ display });
    expect(shown()).toEqual(ready);
    await engine.startDock();
    expect(shown()).toEqual(active);
    // A change saved during the session applies to the next one.
    await engine.updateSettings({
      display: { windowMode: mode === 'Fullscreen' ? 'windowed' : 'fullscreen', alwaysOnTop: false },
    });
    expect(engine.getSettings().display.windowMode).not.toBe(display.windowMode);
    expect(shown()).toEqual(active);
    await engine.stopSession();
    expect(shown()).toEqual(ready);
  } finally {
    dispose();
  }
});

it('ignores Restore from a tray menu opened for a different handheld', async () => {
  const { engine, usb, menu, dispose } = await trayOnReadyEngine([A]);
  try {
    const restore = menu().find((i) => i.label === 'Restore Thor Display Defaults')!;
    usb.attached = [B];
    await engine.pollDevicesOnce();
    restore.click!();
    expect(engine.getSnapshot()).toMatchObject({ state: 'Connecting', device: { serial: B } });
  } finally {
    dispose();
  }
});

it('requires confirmation to restore from the tray during a session', async () => {
  const { engine, menu, dispose } = await trayOnReadyEngine();
  const restore = () => menu().find((i) => i.label === 'Restore Thor Display Defaults')!;
  try {
    const idle = restore();
    await engine.startDock();
    idle.click!();
    expect(engine.getSnapshot().state).toBe('ActiveSession');
    expect(restore().click).toBeUndefined();
    const confirm = () => restore().submenu!.find((i) => i.label === 'End Session and Restore')!;
    const previous = confirm();
    await engine.stopSession();
    await engine.startDock();
    previous.click!();
    expect(engine.getSnapshot().state).toBe('ActiveSession');
    confirm().click!();
    await vi.waitFor(() => expect(engine.getSnapshot().state).toBe('Connecting'));
    expect(engine.getLastRecoveryNotice()?.kind).toBe('emergency-restored');
  } finally {
    dispose();
  }
});

it('ignores queued tray actions after shutdown and releases resources once', async () => {
  const { engine, dispose, pick } = await trayOnReadyEngine();
  const template = vi.mocked(Menu.buildFromTemplate).mock.lastCall![0] as MenuItem[];
  dispose();
  dispose();
  template.find((i) => i.label === 'Start Dual-Screen')!.click!();
  template.find((i) => i.label === 'Restore Thor Display Defaults')!.click!();
  pick('Balanced');
  await engine.updateSettings({});
  expect(engine.getSnapshot().state).toBe('Connecting');
  expect(engine.getSettings().preset).toBe('maximum-99m');
  expect(traySpies.destroy).toHaveBeenCalledOnce();
});

it('lists built-in presets and saved profiles as one radio group and applies a pick', async () => {
  const { engine, dispose, presetMenu, checked, pick } = await trayOnReadyEngine();
  try {
    expect(presetMenu()).toMatchObject({ label: 'Preset · Maximum 99M', enabled: true });
    expect(checked()).toEqual(['○ Balanced', '○ Competitive 120Hz', '● Maximum 99M']);
    expect(presetMenu().submenu!.every((i) => i.type === 'radio')).toBe(true);

    pick('Balanced');
    await vi.waitFor(() => expect(engine.getSettings().stream.topBitrateMbps).toBe(48));
    expect(checked()).toEqual(['● Balanced', '○ Competitive 120Hz', '○ Maximum 99M']);

    // Electron would check Balanced if nothing were checked, so unsaved edits get their own entry.
    await engine.updateSettings({ stream: { topBitrateMbps: 80 } });
    expect(presetMenu().label).toBe('Preset · Custom');
    expect(checked()).toEqual(['○ Balanced', '○ Competitive 120Hz', '○ Maximum 99M', '● Custom']);

    await engine.saveProfile('Beat & Blade');
    await engine.applyPreset('maximum-99m');
    pick('Beat && Blade');
    await vi.waitFor(() => expect(engine.getSettings().stream.topBitrateMbps).toBe(80));
    expect(presetMenu().label).toBe('Preset · Beat && Blade');
    expect(checked().at(-1)).toBe('● Beat && Blade');
  } finally {
    dispose();
  }
});

it('locks the preset menu from docking until cleanup ends and names the running preset', async () => {
  const { engine, dispose, presetMenu, pick } = await trayOnReadyEngine();
  const locked: Record<string, boolean> = {};
  const labels: Record<string, string | undefined> = {};
  engine.onStateChange((s) => {
    locked[s.state] = presetMenu().enabled === false;
    labels[s.state] = presetMenu().label;
  });
  try {
    await engine.startDock();
    expect(presetMenu()).toMatchObject({ label: 'Preset · Maximum 99M', enabled: false });
    // A click from a menu that was already open must not change anything.
    pick('Balanced');
    await engine.updateSettings({});
    expect(engine.getSettings().preset).toBe('maximum-99m');
    // A pending write completes after the session captured its launch settings.
    await engine.applyPreset('balanced');
    await engine.stopSession();
    expect(labels.CleaningUp).toBe('Preset · Maximum 99M');
    expect(labels.Connecting).toBe('Preset · Balanced');
    expect(locked).toEqual({
      Docking: true,
      ActiveSession: true,
      CleaningUp: true,
      Connecting: false,
    });
  } finally {
    dispose();
  }
});

it('puts the check mark back when a tray pick cannot be saved', async () => {
  const { engine, fs, dispose, checked, pick } = await trayOnReadyEngine();
  try {
    const rebuilt = vi.mocked(Menu.buildFromTemplate).mock.calls.length;
    vi.spyOn(fs, 'writeFileAtomic').mockRejectedValueOnce(new Error('disk full'));
    pick('Balanced');
    await vi.waitFor(() =>
      expect(vi.mocked(Menu.buildFromTemplate).mock.calls.length).toBe(rebuilt + 1),
    );
    expect(checked()).toContain('● Maximum 99M');
    expect(engine.getSettings().preset).toBe('maximum-99m');
  } finally {
    dispose();
  }
});

const A = 'THOR-A';
const B = 'THOR-B';

it('names the device in the header and tooltip, and follows a rename at once', async () => {
  const { engine, usb, dispose, header, tooltip } = await trayOnReadyEngine([A], 'AYN_Thor_Max');
  try {
    expect(header()).toBe('AYN Thor Max · Ready · USB connected');
    expect(tooltip()).toBe('ThorDDD · AYN Thor Max · Ready · USB connected');

    // Only menu labels turn & into an underline, so the tooltip keeps the name as typed.
    await engine.updateDevice(A, { nickname: 'Rock & Roll' });
    expect(header()).toBe('Rock && Roll · Ready · USB connected');
    expect(tooltip()).toBe('ThorDDD · Rock & Roll · Ready · USB connected');

    usb.attached = [];
    await engine.pollDevicesOnce();
    expect(header()).toBe('Ayn Thor · Not connected');
    expect(tooltip()).toBe('ThorDDD · Not connected');

    // ADB reports no model before approval, but the saved nickname still identifies the device.
    usb.attached = [A];
    usb.status.set(A, 'unauthorized');
    await engine.pollDevicesOnce();
    expect(header()).toBe('Rock && Roll · Waiting for approval');
    await engine.updateDevice(A, { nickname: null });
    expect(header()).toBe('Ayn Thor · Waiting for approval');
  } finally {
    dispose();
  }
});

it.each([
  [null, 'AYN Thor Max'],
  ['Living Room Thor', 'Living Room Thor'],
])('keeps one name from docking until cleanup ends (nickname: %s)', async (nickname, name) => {
  const { engine, dispose, header, tooltip } = await trayOnReadyEngine([A], 'AYN_Thor_Max');
  await engine.updateDevice(A, { nickname });
  const headers: Record<string, string | undefined> = {};
  engine.onStateChange((s) => {
    headers[s.state] = header();
  });
  try {
    await engine.startDock();
    expect(tooltip()).toContain(`ThorDDD · ${name} · Dual-Screen Active  `);
    await engine.stopSession();
    expect(headers).toEqual({
      Docking: `${name} · Starting…`,
      ActiveSession: `${name} · Dual-Screen Active`,
      CleaningUp: `${name} · Restoring…`,
      Connecting: `${name} · Ready · USB connected`,
    });
  } finally {
    dispose();
  }
});

it('names serials that match built-in object keys like any other', async () => {
  const { engine, dispose, header, deviceMenu, radios, pickDevice } = await trayOnReadyEngine([
    'constructor',
    '__proto__',
  ]);
  try {
    expect(header()).toBe('Ayn Thor · Ready · USB connected');
    await engine.updateDevice('__proto__', { nickname: 'Spare' });
    expect(radios(deviceMenu())).toEqual(['● Ayn Thor (constructor)', '○ Spare (__proto__)']);
    pickDevice('Spare (__proto__)');
    expect(header()).toBe('Spare · Ready · USB connected');
  } finally {
    dispose();
  }
});

it('offers the device choice only while two or more authorized devices are connected', async () => {
  const { engine, usb, dispose, deviceMenu, radios } = await trayOnReadyEngine([A]);
  try {
    expect(deviceMenu()).toBeUndefined();
    usb.attached = [A, B];
    usb.status.set(B, 'unauthorized');
    await engine.pollDevicesOnce();
    expect(deviceMenu()).toBeUndefined();

    usb.status.delete(B);
    await engine.pollDevicesOnce();
    expect(deviceMenu()).toMatchObject({ label: 'Device · Ayn Thor', enabled: true });
    expect(deviceMenu()!.submenu!.every((i) => i.type === 'radio')).toBe(true);
    expect(radios(deviceMenu())).toEqual(['● Ayn Thor (THOR-A)', '○ Ayn Thor (THOR-B)']);
    await engine.updateDevice(B, { nickname: 'Rock & Roll' });
    expect(radios(deviceMenu())).toEqual(['● Ayn Thor (THOR-A)', '○ Rock && Roll (THOR-B)']);

    usb.attached = [B];
    await engine.pollDevicesOnce();
    expect(deviceMenu()).toBeUndefined();
  } finally {
    dispose();
  }
});

it('blocks Start even from a stale tray menu until stream cleanup is confirmed', async () => {
  const { engine, runner, header, menu, dispose } = await trayOnReadyEngine();
  const start = () => menu().find((item) => item.label === 'Start Dual-Screen')!;
  try {
    const stale = start();
    await engine.startDock();
    runner.spawned[0]!.ignoreSigterm = true;
    runner.onExec((c) => c.basename === 'tasklist', () => ({ exitCode: 1 }));
    await engine.emergencyRestore();
    expect(header()).toContain('Cleanup pending');
    expect(start().enabled).toBe(false);
    stale.click!();
    expect(engine.getSnapshot().state).toBe('Connecting');
  } finally {
    dispose();
  }
});

it('ignores Start from a menu opened for another handheld with the same name', async () => {
  const { engine, usb, dispose, menu } = await trayOnReadyEngine([A]);
  const start = () => menu().find((item) => item.label === 'Start Dual-Screen')!;
  try {
    const startA = start();
    usb.attached = [B];
    await engine.pollDevicesOnce();
    startA.click!();
    expect(engine.getSnapshot().state).toBe('Connecting');
    start().click!();
    expect(engine.getSnapshot()).toMatchObject({ state: 'Docking', device: { serial: B } });
    await engine.stopSession();
  } finally {
    dispose();
  }
});

it('switches to the picked device and its preset, then waits for Start', async () => {
  const { engine, dispose, header, presetMenu, deviceMenu, radios, pickDevice } =
    await trayOnReadyEngine([A, B]);
  try {
    await engine.updateDevice(B, { nickname: 'Backup Handheld', preset: 'balanced' });
    pickDevice('Backup Handheld (THOR-B)');
    await vi.waitFor(() => expect(presetMenu().label).toBe('Preset · Balanced'));
    expect(header()).toBe('Backup Handheld · Ready · USB connected');
    expect(deviceMenu()!.label).toBe('Device · Backup Handheld');
    expect(radios(deviceMenu())).toEqual(['○ Ayn Thor (THOR-A)', '● Backup Handheld (THOR-B)']);

    await engine.updateSettings({ general: { autoDockOnConnect: true } });
    expect(await engine.pollDevicesOnce()).toMatchObject({
      state: 'Connecting',
      device: { serial: B },
    });
    expect(await engine.startDock()).toMatchObject({
      session: { device: { serial: B }, preset: 'balanced' },
    });
  } finally {
    dispose();
  }
});

it('locks the device choice while docking and restoring, and ignores a menu left open', async () => {
  const { engine, dispose, deviceMenu, radios } = await trayOnReadyEngine([A, B]);
  const pickB = deviceMenu()!.submenu![1]!.click!;
  const seen: Record<string, unknown> = {};
  engine.onStateChange((s) => {
    seen[s.state] = deviceMenu() && [deviceMenu()!.enabled, ...radios(deviceMenu())!];
    if (s.state !== 'Connecting') pickB();
  });
  const choice = ['● Ayn Thor (THOR-A)', '○ Ayn Thor (THOR-B)'];
  try {
    const docking = engine.startDock();
    await engine.stopSession();
    await docking;
    expect(seen).toEqual({
      Docking: [false, ...choice],
      CleaningUp: [false, ...choice],
      Connecting: [true, ...choice],
    });

    await engine.startDock();
    pickB();
    expect(deviceMenu()).toBeUndefined();
    await engine.stopSession();
    expect(radios(deviceMenu())).toEqual(choice);
  } finally {
    dispose();
  }
});

it('puts the check mark back when a device pick fails, and ignores picks after shutdown', async () => {
  const { engine, dispose, deviceMenu, radios, pickDevice } = await trayOnReadyEngine([A, B]);
  const select = vi.spyOn(engine, 'selectDevice').mockRejectedValueOnce(new Error('Unknown device'));
  const rebuilt = vi.mocked(Menu.buildFromTemplate).mock.calls.length;
  pickDevice('Ayn Thor (THOR-B)');
  await vi.waitFor(() =>
    expect(vi.mocked(Menu.buildFromTemplate).mock.calls.length).toBe(rebuilt + 1),
  );
  expect(radios(deviceMenu())).toEqual(['● Ayn Thor (THOR-A)', '○ Ayn Thor (THOR-B)']);
  dispose();
  pickDevice('Ayn Thor (THOR-B)');
  expect(select).toHaveBeenCalledOnce();
});

it('names the unplugged handheld during cleanup and the connected one while cleanup is pending', async () => {
  const { engine, usb, runner, dispose, header, tooltip } =
    await trayOnReadyEngine([A, B], 'AYN_Thor_Max');
  try {
    await engine.updateDevice(B, { nickname: 'Backup Handheld' });
    await engine.startDock();
    let restoring;
    engine.onStateChange((s) => {
      if (s.state === 'CleaningUp') restoring = [header(), tooltip()];
    });
    usb.attached = [B];
    runner.onExecOnce(
      (c) => c.args.includes('size'),
      () => ({ exitCode: 1, stderr: 'device offline' }),
    );
    await engine.pollDevicesOnce();
    expect(restoring).toEqual(['AYN Thor Max · Restoring…', 'ThorDDD · AYN Thor Max · Restoring…']);
    expect(header()).toBe('Backup Handheld · Cleanup pending');
  } finally {
    dispose();
  }
});

const registered = () => vi.mocked(globalShortcut.register).mock.calls.map(([key]) => key);
const released = () => vi.mocked(globalShortcut.unregister).mock.calls.map(([key]) => key);

it('registers the saved shortcut for the session, shows it, and releases exactly that one', async () => {
  const { engine, dispose, menu } = await trayOnReadyEngine();
  const end = () => menu().find((item) => item.label === 'End Session')!;
  try {
    await engine.updateSettings({ general: { globalStopShortcut: 'Ctrl+Alt+F9' } });
    expect(registered()).toEqual([]);
    await engine.startDock();
    expect(registered()).toEqual(['Ctrl+Alt+F9']);
    expect(end().accelerator).toBe('Ctrl+Alt+F9');

    // A write that was already on its way can land after the session starts.
    await engine.updateSettings({ general: { globalStopShortcut: 'Alt+7' } });
    expect(released()).toEqual(['Ctrl+Alt+F9']);
    expect(registered()).toEqual(['Ctrl+Alt+F9', 'Alt+7']);
    expect(end().accelerator).toBe('Alt+7');

    vi.mocked(globalShortcut.register).mock.calls[0]![1]();
    expect(engine.getSnapshot().state).toBe('ActiveSession');
    vi.mocked(globalShortcut.register).mock.lastCall![1]();
    expect(engine.getSnapshot()).toMatchObject({ state: 'CleaningUp', reason: 'hotkey-stop' });
    expect(released()).toEqual(['Ctrl+Alt+F9', 'Alt+7']);
    await engine.stopSession();
    await engine.startDock();
  } finally {
    dispose();
  }
  // Quitting during a session releases it too.
  expect(released()).toEqual(['Ctrl+Alt+F9', 'Alt+7', 'Alt+7']);
  await engine.stopSession();
});

it('says so everywhere when another app holds the shortcut, and recovers with the next one', async () => {
  vi.mocked(globalShortcut.register).mockReturnValue(false);
  const { engine, dispose, menu, header, tooltip } = await trayOnReadyEngine();
  const labels = () => menu().map((item) => item.label);
  const taken = 'Ctrl+Shift+Q unavailable';
  const later: (boolean | undefined)[] = [];
  engine.onStateChange((s) => {
    if (s.state === 'ActiveSession') later.push(s.session.stopShortcutUnavailable);
  });
  try {
    await engine.startDock();
    expect(engine.getSnapshot()).toMatchObject({ session: { stopShortcutUnavailable: true } });
    // The tray reports from inside a state change. Listeners after it must not end on the old state.
    expect(later.at(-1)).toBe(true);
    expect(header()).toBe('Ayn Thor · Dual-Screen Active');
    expect(tooltip()).toMatch(/Dual-Screen Active {2}[\d:]+ · Ctrl\+Shift\+Q unavailable$/);
    expect(menu().find((item) => item.label === taken)).toMatchObject({ enabled: false });
    expect(menu().find((item) => item.label === 'End Session')!.accelerator).toBeUndefined();
    expect(engine.getLogs('warn').map((l) => l.message)).toContain(`${taken}.`);
    await engine.pollDevicesOnce();
    expect(registered()).toHaveLength(1);

    const diagnostics = () =>
      engine.formatDiagnostics({
        appVersion: 'test',
        platform: 'win32',
        release: '11',
        arch: 'x64',
        hostname: '',
        usernames: [],
      });
    const pending = engine.updateSettings({ general: { globalStopShortcut: 'Ctrl+F8' } });
    const before = diagnostics();
    await pending;
    expect(await before).not.toContain('Ctrl+F8');
    expect(tooltip()).toContain('Ctrl+F8 unavailable');
    expect(labels()).toContain('Ctrl+F8 unavailable');
    const report = JSON.parse(await diagnostics());
    expect(report.settings.general.globalStopShortcut).toBe('CommandOrControl+F8');
    expect(report.logs.filter((line: string) => line.includes('unavailable.'))).toEqual([
      expect.stringContaining(taken),
      expect.stringContaining('Ctrl+F8 unavailable'),
    ]);

    vi.mocked(globalShortcut.register).mockReturnValue(true);
    await engine.updateSettings({ general: { globalStopShortcut: 'Alt+7' } });
    expect(engine.getSnapshot()).toMatchObject({ session: { stopShortcutUnavailable: false } });
    expect(labels().filter((l) => l?.endsWith(' unavailable'))).toEqual([]);
    expect(tooltip()).not.toContain('unavailable');
    await engine.stopSession();
    // The refused one was never held, so it must not be released.
    expect(released()).toEqual(['Alt+7']);
  } finally {
    dispose();
  }
});

it('fits the shortcut warning and window mode in the Windows tooltip with a long nickname', async () => {
  vi.mocked(globalShortcut.register).mockReturnValue(false);
  const { engine, dispose, tooltip } = await trayOnReadyEngine([A]);
  try {
    await engine.updateDevice(A, { nickname: 'Living room handheld for racing' });
    await engine.updateSettings({
      general: { globalStopShortcut: 'Ctrl+Alt+Shift+PageDown' },
      display: { windowMode: 'windowed', alwaysOnTop: true },
    });
    await engine.startDock();
    expect(tooltip()).toContain('Ctrl+Alt+Shift+PageDown unavailable · Windowed · Always on top');
    expect(tooltip().length).toBeLessThanOrEqual(127);
  } finally {
    dispose();
    await engine.stopSession();
  }
});

it('keeps the session running when registration throws and retries on restart', async () => {
  const { engine, dispose, tooltip, menu } = await trayOnReadyEngine();
  vi.mocked(globalShortcut.register).mockImplementationOnce(() => {
    throw Error('native failure');
  });
  try {
    await engine.startDock();
    expect(tooltip()).toContain('Ctrl+Shift+Q unavailable');
    expect(menu().map((item) => item.label)).toContain('Ctrl+Shift+Q unavailable');
    expect(menu().find((i) => i.label === 'End Session')).toMatchObject({ enabled: true });
    await engine.stopSession();
    await engine.startDock();
    expect(menu().find((i) => i.label === 'End Session')?.accelerator).toBe('Ctrl+Shift+Q');
  } finally {
    dispose();
    await engine.stopSession();
  }
});

it('releases the shortcut even if native unregister throws at cleanup or quit', async () => {
  vi.useFakeTimers();
  const { engine, dispose, header } = await trayOnReadyEngine();
  const fail = () => {
    throw Error('native failure');
  };
  try {
    await engine.startDock();
    vi.mocked(globalShortcut.unregister).mockImplementationOnce(fail);
    const stopping = engine.stopSession();
    expect(header()).toContain('Restoring');
    await Promise.all([
      stopping,
      engine.updateSettings({ general: { globalStopShortcut: 'Alt+7' } }),
    ]);
    expect(vi.getTimerCount()).toBe(0);
    await engine.startDock();
    vi.mocked(globalShortcut.unregister).mockImplementationOnce(fail);
    const late = engine.updateSettings({ general: { globalStopShortcut: 'Alt+8' } });
    dispose();
    await late;
    expect(registered()).toEqual(['Ctrl+Shift+Q', 'Alt+7']);
    expect(globalShortcut.unregisterAll).toHaveBeenCalledTimes(2);
    expect(traySpies.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    dispose();
    await engine.stopSession();
  }
});

it('does not restart the tray timer when a refusal listener disposes the tray', async () => {
  vi.useFakeTimers();
  const { engine, dispose } = await trayOnReadyEngine();
  vi.mocked(globalShortcut.register).mockReturnValue(false);
  engine.onLogsAppend(([entry]) => {
    if (entry?.message.includes('Ctrl+Shift+Q')) dispose();
  });
  await engine.startDock();
  expect(traySpies.destroy).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  await engine.stopSession();
});

it('finishes a settings write when cleanup starts during a shortcut warning', async () => {
  const { engine, dispose } = await trayOnReadyEngine();
  try {
    await engine.startDock();
    vi.mocked(globalShortcut.register).mockReturnValue(false);
    engine.onLogsAppend(([entry]) => {
      if (entry?.message.includes('Alt+7')) void engine.stopSession();
    });
    await engine.updateSettings({ general: { globalStopShortcut: 'Alt+7' } });
    await engine.stopSession();
    expect(engine.getSnapshot().state).toBe('Connecting');
  } finally {
    dispose();
  }
});

const onTop = createDefaultSettings();
onTop.display = { ...onTop.display, windowMode: 'windowed', alwaysOnTop: true };

it.each([
  ['tray-ready', '', createDefaultSettings()],
  ['tray-active', '', createDefaultSettings()],
  ['tray-active', ' windowed on top', onTop],
] as const)('draws the native menu rows in the %s%s preview', (board, _name, settings) => {
  const data = fixture(board, 'light', settings);
  const engine = {
    getSnapshot: () => data.snapshot,
    getSettings: () => data.settings,
    reportStopShortcut: vi.fn(),
    onSettingsChange: () => () => {},
    onStateChange: () => () => {},
  };
  companion(engine as unknown as ThorEngine, 'assets', vi.fn(), vi.fn(), vi.fn())();
  const native = (vi.mocked(Menu.buildFromTemplate).mock.lastCall![0] as MenuItem[]).flatMap(
    ({ label, accelerator }) => [label, accelerator].filter(Boolean),
  );
  // The preview splits the header in two lines and adds a sample clock and submenu arrows.
  const [device, status, ...rows] = renderToStaticMarkup(
    createElement(TrayPreview, { ui: data as UI }),
  )
    .split(/<[^>]+>/)
    .filter((text) => text && text !== '›' && text !== '00:14:32');
  expect([`${device} · ${status}`, ...rows]).toEqual(native);
});
