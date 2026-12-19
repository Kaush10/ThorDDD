import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Menu, Tray, globalShortcut, nativeImage, nativeTheme } from 'electron';
import { companion } from '../src/main/tray';
import { createDefaultSettings, type ThorEngine } from '../src/core';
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
