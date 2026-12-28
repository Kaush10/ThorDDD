import { EventEmitter, getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { IpcRenderer } from 'electron';
import {
  createDefaultSettings,
  DEFAULT_STOP_SHORTCUT,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  ThorEngine,
} from '../src/core';
import { commands, validatePatch } from '../src/main/commands';
import { createBridge } from '../src/preload/bridge';
import { elapsed, parseBoard, states, type Board } from '../src/shared';
import { fixture, companionBoard, type UI } from '../src/renderer/model';
import { Companion } from '../src/renderer/Companion';
import { Preferences } from '../src/renderer/Preferences';
import { Setup, Diagnostics, TrayPreview } from '../src/renderer/Screens';
import { Theme } from '../src/renderer/kit';

describe('IPC', () => {
  it('rejects private keys, malformed values and out-of-range device flags', () => {
    for (const patch of [
      null,
      [],
      { migration: {} },
      { general: { globalStopShortcut: 'A' } },
      { display: { bottomDensity: 1 } },
      { stream: { operatingRateFps: 90 } },
      { general: { theme: 'other' } },
      JSON.parse('{"stream":{"__proto__":{}}}'),
    ]) {
      expect(() => validatePatch(patch)).toThrow();
    }
    expect(validatePatch({ stream: { audioCodec: 'opus' } })).toEqual({
      stream: { audioCodec: 'opus' },
    });
  });
  it('exposes named methods, strips privileged events and unsubscribes only the caller', async () => {
    const ipc = Object.assign(new EventEmitter(), { invoke: vi.fn() });
    const api = createBridge(ipc as unknown as IpcRenderer);
    expect(api).not.toHaveProperty('invoke');
    const cb = vi.fn(),
      second = vi.fn();
    const off = api.onThemeChange(cb);
    api.onThemeChange(second);
    ipc.emit('thor:onThemeChange', { sender: {} }, 'dark');
    expect(cb).toHaveBeenCalledWith('dark');
    off();
    ipc.emit('thor:onThemeChange', {}, 'light');
    expect(cb).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
    await api.stopSession();
    expect(ipc.invoke).toHaveBeenCalledWith('thor:stopSession');
  });
  it('serializes setting changes and rejects unlisted presets and devices', async () => {
    const engine = new ThorEngine({
      dataDir: 'data',
      runner: new FakeCommandRunner(),
      displayProvider: new FakeDisplayProvider(),
      fs: new InMemoryFileSystem(),
      autoStartPolling: false,
    });
    const api = commands(engine, {
      version: 'test',
      theme: () => 'dark',
      machine: () => ({
        platform: 'win32',
        release: '10.0.26100',
        arch: 'x64',
        hostname: 'TEST-PC',
        usernames: ['tester'],
      }),
      copy: vi.fn(),
      saveReport: vi.fn(),
      saveBackup: vi.fn(),
      chooseBackup: vi.fn(),
      help: vi.fn(),
    });
    await Promise.all([
      api.updateSettings({ general: { theme: 'light' } }),
      api.applyPreset('balanced'),
    ]);
    expect(engine.getSettings()).toMatchObject({
      general: { theme: 'light' },
      stream: { topBitrateMbps: 48 },
    });
    expect(() => api.applyPreset('unlisted' as never)).toThrow();
    await expect(api.selectDevice('unlisted')).rejects.toThrow();
    await expect(api.openExternalHelp('other' as never)).rejects.toThrow();
  });
});

describe('renderer', () => {
  it('rejects unknown demo names, formats elapsed time without day rollover', () => {
    expect(() => parseBoard('other')).toThrow();
    expect(elapsed(0, 872000)).toBe('00:14:32');
    expect(elapsed(0, 90000000)).toBe('25:00:00');
  });
  it.each(states)('renders %s in both themes without hardware', (board) => {
    for (const theme of ['light', 'dark'] as const) {
      const ui = {
        ...fixture(board, theme, createDefaultSettings()),
        board,
        go: vi.fn(),
        update: vi.fn(),
        preset: vi.fn(),
        profile: { save: vi.fn(), duplicate: vi.fn(), rename: vi.fn(), remove: vi.fn() },
        device: vi.fn(),
      };
      const screen = board.startsWith('tray')
        ? createElement(TrayPreview, { ui })
        : createElement(
            board.startsWith('settings')
              ? Preferences
              : board.startsWith('onboarding')
                ? Setup
                : board === 'diagnostics'
                  ? Diagnostics
                  : Companion,
            { ui },
          );
      const markup = renderToStaticMarkup(createElement(Theme.Provider, { value: theme }, screen));
      expect(markup).not.toMatch(/undefined|NaN|[A-Z]:\\/);
      expect(markup.length).toBeGreaterThan(500);
      if (screen.type === Companion)
        expect(companionBoard(ui.snapshot)).toBe(board === 'multi-device' ? 'ready' : board);
      if (board === 'active') {
        expect(markup).toContain('00:14:32');
        expect(markup).toContain('End Session');
      }
      if (board.startsWith('tray')) {
        expect(markup).toContain('<strong>Living Room Thor</strong>');
        expect(markup.includes('Device · ')).toBe(board === 'tray-ready');
      }
      if (board === 'diagnostics') expect(markup.match(/<div class="warn"/g)).toHaveLength(1);
    }
  });
});

describe('stop shortcut', () => {
  const render = (board: Board, saved: string, unavailable = false) => {
    const defaults = createDefaultSettings();
    defaults.general.globalStopShortcut = saved;
    const data = fixture(board, 'light', defaults);
    if (data.snapshot.state === 'ActiveSession')
      data.snapshot.session.stopShortcutUnavailable = unavailable;
    return (page: ComponentType<{ ui: UI }>, shown = board) =>
      renderToStaticMarkup(createElement(page, { ui: { ...data, board: shown } as UI }));
  };
  const caps = (markup: string) => [...markup.matchAll(/>([^<>]+)<\/span><\/div>/g)].map((m) => m[1]);

  it('shows the saved keys in Preferences, the Companion and the tray preview', () => {
    const active = render('active', 'CommandOrControl+Alt+F9');
    expect(caps(active(Companion))).toEqual(expect.arrayContaining(['Ctrl', 'Alt', 'F9']));
    expect(active(TrayPreview)).toContain('<span>Ctrl+Alt+F9</span>');
    const general = render('settings-general', 'CommandOrControl+Alt+F9')(Preferences);
    expect(caps(general)).toEqual(expect.arrayContaining(['Ctrl', 'Alt', 'F9']));
    expect(general).toContain('Reset emergency stop shortcut');
    expect(render('settings-general', DEFAULT_STOP_SHORTCUT)(Preferences)).not.toContain(
      'Reset emergency stop shortcut',
    );
  });

  it('locks during a session and says when another app holds the shortcut', () => {
    const locked = render('active', 'Alt+7')(Preferences, 'settings-general');
    expect(locked).toContain('Locked until the session ends');
    expect(locked).toMatch(/aria-label="Change emergency stop shortcut"[^>]* disabled=""/);
    expect(locked).toMatch(/aria-label="Reset emergency stop shortcut"[^>]* disabled=""/);

    const refused = render('active', 'Alt+7', true);
    const taken = 'Alt+7 unavailable';
    expect(refused(Preferences, 'settings-general')).toContain(
      'This shortcut is unavailable',
    );
    expect(refused(Companion)).toContain(taken);
    expect(refused(Companion)).not.toContain('Stop with');
    expect(refused(TrayPreview)).toContain(taken);
    expect(refused(TrayPreview)).not.toContain('<span>Alt+7</span>');
  });
});

describe('main lifecycle & command-runner resource hygiene', () => {
  it('guards nativeTheme post-destroy updates, catches displays errors, detaches listeners on before-quit, and tolerates Mica errors', async () => {
    vi.resetModules();

    const appEmitter = new EventEmitter();
    const nativeThemeEmitter = Object.assign(new EventEmitter(), {
      shouldUseDarkColors: false,
      shouldUseDarkColorsForSystemIntegratedUI: false,
      themeSource: 'system',
    });
    const screenEmitter = Object.assign(new EventEmitter(), {
      getAllDisplays: vi.fn(() => []),
      getPrimaryDisplay: vi.fn(() => ({ id: 1 })),
      dipToScreenRect: vi.fn((_w: unknown, b: unknown) => b),
    });

    let destroyed = false;
    const setBackgroundColor = vi.fn(() => {
      if (destroyed) throw new Error('Object has been destroyed');
    });
    const setTitleBarOverlay = vi.fn(() => {
      if (destroyed) throw new Error('Object has been destroyed');
    });
    const setBackgroundMaterial = vi.fn(() => {
      throw new Error('Mica unsupported on host');
    });
    const webContentsSend = vi.fn();
    const loadFile = vi.fn(async () => {});
    const destroyWindow = vi.fn();

    class MockBrowserWindow extends EventEmitter {
      webContents = {
        setWindowOpenHandler: vi.fn(),
        on: vi.fn(),
        send: webContentsSend,
        session: { setPermissionRequestHandler: vi.fn() },
      };
      removeMenu = vi.fn();
      setBackgroundMaterial = setBackgroundMaterial;
      setBackgroundColor = setBackgroundColor;
      setTitleBarOverlay = setTitleBarOverlay;
      isDestroyed = () => destroyed;
      isMinimized = () => false;
      restore = vi.fn();
      show = vi.fn();
      focus = vi.fn();
      hide = vi.fn();
      loadFile = loadFile;
      destroy = destroyWindow;
    }

    const appMock = Object.assign(appEmitter, {
      getAppPath: () => 'C:\\mock\\app',
      getPath: () => 'C:\\mock\\userData',
      getVersion: () => '1.0.0',
      isPackaged: false,
      commandLine: {
        appendSwitch: vi.fn(),
        hasSwitch: vi.fn(() => false),
        getSwitchValue: vi.fn(() => ''),
      },
      disableHardwareAcceleration: vi.fn(),
      requestSingleInstanceLock: vi.fn(() => true),
      setLoginItemSettings: vi.fn(),
      whenReady: () => Promise.resolve(),
      quit: vi.fn(),
      exit: vi.fn(),
    });

    const getMonitors = vi.fn(async () => {
      throw new Error('display provider crashed');
    });
    const shutdown = vi.fn(async () => {});
    const disposeTray = vi.fn();

    vi.doMock('electron', () => ({
      app: appMock,
      BrowserWindow: MockBrowserWindow,
      clipboard: { writeText: vi.fn() },
      nativeTheme: nativeThemeEmitter,
      screen: screenEmitter,
      shell: { openExternal: vi.fn() },
    }));
    vi.doMock('node:os', () => ({
      release: () => '10.0.22631',
    }));
    vi.doMock('../src/main/ipc', () => ({
      registerIPC: vi.fn(),
      forwardEngineEvents: vi.fn(() => () => {}),
    }));
    vi.doMock('../src/main/tray', () => ({
      companion: vi.fn(() => disposeTray),
    }));
    vi.doMock('../src/core', async () => {
      const actual = await vi.importActual<typeof import('../src/core')>('../src/core');
      return {
        ...actual,
        ThorEngine: class {
          async start() {
            return { state: 'WaitingForDevice' };
          }
          getSettings() {
            return createDefaultSettings();
          }
          getMonitors = getMonitors;
          onStateChange = vi.fn(() => () => {});
          onLogsAppend = vi.fn(() => () => {});
          onSettingsChange = vi.fn(() => () => {});
          shutdown = shutdown;
        },
      };
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await import('../src/main/index');
      await vi.waitFor(() => {
        expect(loadFile).toHaveBeenCalledTimes(1);
      });

      // Mica failure on Win11 >= 22621 must have been caught without aborting startup
      if (process.platform === 'win32') {
        expect(setBackgroundMaterial).toHaveBeenCalledWith('mica');
      }

      // Displays listener rejection must be caught with zero unhandledRejection
      screenEmitter.emit('display-added');
      await new Promise((r) => setTimeout(r, 15));
      expect(getMonitors).toHaveBeenCalledTimes(1);
      expect(unhandled).toHaveLength(0);

      // Post-destroy nativeTheme update must be a safe no-op (no throw)
      destroyed = true;
      expect(() => nativeThemeEmitter.emit('updated')).not.toThrow();
      expect(setBackgroundColor).not.toHaveBeenCalled();
      expect(setTitleBarOverlay).not.toHaveBeenCalled();

      // before-quit detaches nativeTheme & screen listeners
      expect(nativeThemeEmitter.listenerCount('updated')).toBeGreaterThan(0);
      expect(screenEmitter.listenerCount('display-added')).toBeGreaterThan(0);
      expect(screenEmitter.listenerCount('display-removed')).toBeGreaterThan(0);
      expect(screenEmitter.listenerCount('display-metrics-changed')).toBeGreaterThan(0);

      appEmitter.emit('before-quit', { preventDefault: vi.fn() });
      await vi.waitFor(() => {
        expect(shutdown).toHaveBeenCalledTimes(1);
      });

      // The window goes at once instead of sitting frozen while the Thor is restored.
      expect(destroyWindow).toHaveBeenCalledTimes(1);
      expect(destroyWindow.mock.invocationCallOrder[0]).toBeLessThan(
        shutdown.mock.invocationCallOrder[0]!,
      );
      expect(disposeTray).toHaveBeenCalledTimes(1);
      expect(nativeThemeEmitter.listenerCount('updated')).toBe(0);
      expect(screenEmitter.listenerCount('display-added')).toBe(0);
      expect(screenEmitter.listenerCount('display-removed')).toBe(0);
      expect(screenEmitter.listenerCount('display-metrics-changed')).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.doUnmock('electron');
      vi.doUnmock('node:os');
      vi.doUnmock('../src/main/ipc');
      vi.doUnmock('../src/main/tray');
      vi.doUnmock('../src/core');
      vi.resetModules();
    }
  });

  it('never launches cancelled commands or mistakes a timeout for a desktop index', async () => {
    vi.resetModules();
    const execFile = vi.fn((_file, _args, _options, done) =>
      done({ killed: true, code: 1, message: 'timeout' }, '', ''),
    );
    const spawn = vi.fn();
    vi.doMock('node:child_process', () => ({ execFile, spawn }));
    try {
      const { NodeCommandRunner } = await import('../src/core/command-runner');
      const runner = new NodeCommandRunner();
      const signal = AbortSignal.abort();
      expect(() => runner.spawn('helper', [], { signal })).toThrow();
      expect(await runner.exec('helper', [], { signal })).toMatchObject({
        exitCode: null, timedOut: false,
      });
      expect(spawn).not.toHaveBeenCalled();
      expect(execFile).not.toHaveBeenCalled();
      expect(await runner.exec('helper', [], { timeoutMs: 20 })).toMatchObject({
        exitCode: null, timedOut: true,
      });
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it('removes AbortSignal abort listener inside settle() when NodeCommandRunner.spawn() exits normally', async () => {
    vi.resetModules();

    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 4321,
      stdout: Object.assign(new EventEmitter(), { setEncoding: vi.fn() }),
      stderr: Object.assign(new EventEmitter(), { setEncoding: vi.fn() }),
      kill: vi.fn(() => true),
    });

    vi.doMock('node:child_process', () => ({
      execFile: vi.fn(),
      spawn: vi.fn(() => fakeChild),
    }));

    try {
      const { NodeCommandRunner } = await import('../src/core/command-runner');
      const runner = new NodeCommandRunner();
      const controller = new AbortController();
      const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

      const proc = runner.spawn('mock-tool.exe', ['--version'], { signal: controller.signal });
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);

      fakeChild.emit('error', Error('kill failed'));
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
      fakeChild.emit('close', 0, null);
      const outcome = await proc.exited;
      expect(outcome).toEqual({ exitCode: 0, signal: null });
      expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });
});
