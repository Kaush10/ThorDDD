import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
import { fixture } from '../src/renderer/model';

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
  globalShortcut: { register: vi.fn(() => true), unregister: vi.fn() },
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
    onSettingsChange: () => () => {},
    onStateChange: (cb: () => void) => {
      refresh = cb;
      return () => {};
    },
    stopSession,
  };
  const dispose = companion(engine as unknown as ThorEngine, 'assets', vi.fn(), vi.fn());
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
    onSettingsChange: () => () => {},
    onStateChange: () => () => {},
    stopSession: vi.fn(),
  };

  const dispose = companion(engine as unknown as ThorEngine, 'assets', vi.fn(), vi.fn());
  try {
    const initialIconCalls = vi.mocked(nativeImage.createFromPath).mock.calls.length;
    const initialSetImageCalls = traySpies.setImage.mock.calls.length;
    const initialMenuCalls = vi.mocked(Menu.buildFromTemplate).mock.calls.length;
    const initialSetContextMenuCalls = traySpies.setContextMenu.mock.calls.length;
    const initialTooltipCalls = traySpies.setToolTip.mock.calls.length;

    vi.advanceTimersByTime(5_000);

    // Tooltip advances every second, while icon and menu remain untouched
    expect(traySpies.setToolTip.mock.calls.length).toBe(initialTooltipCalls + 5);
    expect(traySpies.setToolTip).toHaveBeenLastCalledWith('ThorDDD · Dual-Screen Active  00:00:05');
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

it('tracks shortcutRegistered before unregistering and escapes ampersands in Win32 menu labels', () => {
  vi.mocked(globalShortcut.register).mockReturnValue(false);
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

  const errorSnap = fixture('error', 'light', createDefaultSettings()).snapshot;
  if (errorSnap.state !== 'Error') throw Error('Invalid fixture');
  const errorWithAmpersand = {
    ...errorSnap,
    error: { ...errorSnap.error, title: 'ADB & USB Error' },
  };
  let snapshot: typeof errorWithAmpersand | ReturnType<typeof fixture>['snapshot'] =
    errorWithAmpersand;
  let refresh = () => {};

  const engine = {
    getSnapshot: () => snapshot,
    getSettings: createDefaultSettings,
    onSettingsChange: () => () => {},
    onStateChange: (cb: () => void) => {
      refresh = cb;
      return () => {};
    },
    stopSession: vi.fn(),
  };

  const dispose = companion(engine as unknown as ThorEngine, 'assets', vi.fn(), vi.fn());
  try {
    const firstTemplate = vi.mocked(Menu.buildFromTemplate).mock.calls[0]?.[0] as Array<{
      label?: string;
    }>;
    expect(firstTemplate[0]?.label).toBe('Ayn Thor · ADB && USB Error');

    // Enter ActiveSession when shortcut registration fails -> must never call unregister
    snapshot = fixture('active', 'dark', createDefaultSettings()).snapshot;
    refresh();
    expect(globalShortcut.register).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalled();

    snapshot = errorWithAmpersand;
    refresh();
    expect(globalShortcut.unregister).not.toHaveBeenCalled();
  } finally {
    dispose();
    warnSpy.mockRestore();
  }
  expect(globalShortcut.unregister).not.toHaveBeenCalled();
});

interface MenuItem {
  label?: string;
  enabled?: boolean;
  type?: string;
  checked?: boolean;
  click?: () => void;
  submenu?: MenuItem[];
}

async function trayOnReadyEngine() {
  const fs = new InMemoryFileSystem();
  fs.seedValidToolBinDir('bin');
  const runner = new FakeCommandRunner();
  runner.onExec(
    (c) => c.args[0] === 'devices',
    () => ({ stdout: 'List of devices attached\nTHOR-TEST-1 device model:Ayn_Thor\n' }),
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
  const dispose = companion(engine, 'assets', vi.fn(), vi.fn());
  const presetMenu = () => {
    const template = vi.mocked(Menu.buildFromTemplate).mock.lastCall![0] as MenuItem[];
    return template.find((item) => item.label?.startsWith('Preset'))!;
  };
  const checked = () => presetMenu().submenu!.map((i) => `${i.checked ? '●' : '○'} ${i.label}`);
  const pick = (label: string) => presetMenu().submenu!.find((i) => i.label === label)!.click!();
  return { engine, fs, dispose, presetMenu, checked, pick };
}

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
