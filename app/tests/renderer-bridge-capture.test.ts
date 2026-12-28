import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, IpcRenderer } from 'electron';
import { createDefaultSettings, dockChoice, LogBuffer } from '../src/core';
import type {
  AppBootstrapPayload,
  DeviceInfo,
  EngineSnapshot,
  LogEntry,
  SessionJournal,
  ThorSettings,
  WindowsMonitorInfo,
} from '../src/core/types';
import { capture } from '../src/main/capture';
import { createBridge } from '../src/preload/bridge';
import { Companion } from '../src/renderer/Companion';
import { Preferences } from '../src/renderer/Preferences';
import { Diagnostics } from '../src/renderer/Screens';
import { Theme } from '../src/renderer/kit';
import {
  createLogStore,
  fixture,
  formatLogTimestamp,
  presetId,
  recoveryBannerKey,
  resolveAudioCodec,
  resolveMonitorNumber,
  resolvePresetLabel,
  resolveThemeLabel,
  runCompanionRetry,
  safeCall,
  subscribeToBridge,
  type UI,
} from '../src/renderer/model';
import { elapsed, type Bridge } from '../src/shared';

function makeUi(board: UI['board'], overrides: Partial<UI> = {}): UI {
  return {
    ...fixture(board, 'light', createDefaultSettings()),
    board,
    go: vi.fn(),
    update: vi.fn(),
    preset: vi.fn(),
    profile: { save: vi.fn(), duplicate: vi.fn(), rename: vi.fn(), remove: vi.fn() },
    device: vi.fn(),
    ...overrides,
  };
}

function makeFakeBridge(getInitialState: () => Promise<AppBootstrapPayload>) {
  const emitter = new EventEmitter();
  const ipc = {
    invoke: vi.fn((channel: string) => {
      if (channel === 'thor:getInitialState') return getInitialState();
      return Promise.resolve();
    }),
    on: (channel: string, listener: (...args: unknown[]) => void) => emitter.on(channel, listener),
    removeListener: (channel: string, listener: (...args: unknown[]) => void) =>
      emitter.removeListener(channel, listener),
  };
  const bridge = createBridge(ipc as unknown as IpcRenderer);
  return { bridge, emitter };
}

describe('shared elapsed()', () => {
  it('returns 00:00:00 for NaN or non-finite timestamps instead of NaN:NaN:NaN', () => {
    expect(elapsed(Number.NaN, 1000)).toBe('00:00:00');
    expect(elapsed(0, Number.NaN)).toBe('00:00:00');
    expect(elapsed(Number.POSITIVE_INFINITY, 1000)).toBe('00:00:00');
    expect(elapsed(0, Number.POSITIVE_INFINITY)).toBe('00:00:00');
    expect(elapsed(Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY)).toBe('00:00:00');
  });
});

describe('preload createBridge()', () => {
  it('ignores non-function listeners and makes unsubscribe idempotent', () => {
    const emitter = new EventEmitter();
    const on = vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      emitter.on(channel, listener);
      return emitter;
    });
    const removeListener = vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      emitter.removeListener(channel, listener);
      return emitter;
    });
    const invoke = vi.fn();
    const api = createBridge({
      invoke,
      on,
      removeListener,
    } as unknown as IpcRenderer);

    const noopDispose = api.onThemeChange(null as unknown as (theme: 'dark' | 'light') => void);
    expect(on).not.toHaveBeenCalled();
    expect(() => noopDispose()).not.toThrow();

    const listener = vi.fn();
    const dispose = api.onThemeChange(listener);
    expect(on).toHaveBeenCalledTimes(1);
    dispose();
    dispose();
    expect(removeListener).toHaveBeenCalledTimes(1);
    // EventEmitter snapshots its listeners before dispatch.
    on.mock.calls[0]![1]({}, 'light');
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('main capture()', () => {
  it('guards truncated PNG buffers before reading IHDR dimensions and skips destroy if already destroyed', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'thorddd-capture-test-'));
    const destroy = vi.fn();
    const bitmap = Buffer.alloc(64 * 16);
    for (let i = 0; i < 64; i++) {
      bitmap.writeUInt32LE(0xff000000 + i + 1, i * 16);
    }
    const mockWin = {
      isDestroyed: vi.fn(() => true),
      destroy,
      loadFile: vi.fn(async () => {}),
      webContents: {
        on: vi.fn(),
        executeJavaScript: vi.fn(async () => [100, 100]),
        capturePage: vi.fn(async () => ({
          toBitmap: () => bitmap,
          toPNG: () => Buffer.alloc(8),
        })),
      },
    } as unknown as BrowserWindow;

    try {
      let caught: unknown;
      try {
        await capture(() => mockWin, 'index.html', outDir);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(RangeError);
      expect((caught as Error).message).toContain('Invalid PNG buffer');
      expect(destroy).not.toHaveBeenCalled();
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('destroys non-destroyed windows in finally on dimension mismatch', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'thorddd-capture-test-'));
    const destroy = vi.fn();
    const bitmap = Buffer.alloc(64 * 16);
    for (let i = 0; i < 64; i++) {
      bitmap.writeUInt32LE(0xff000000 + i + 1, i * 16);
    }
    const wrongSizePng = Buffer.alloc(24);
    wrongSizePng.writeUInt32BE(10, 16);
    wrongSizePng.writeUInt32BE(10, 20);

    const mockWin = {
      isDestroyed: vi.fn(() => false),
      destroy,
      loadFile: vi.fn(async () => {}),
      webContents: {
        on: vi.fn(),
        executeJavaScript: vi.fn(async () => [100, 100]),
        capturePage: vi.fn(async () => ({
          toBitmap: () => bitmap,
          toPNG: () => wrongSizePng,
        })),
      },
    } as unknown as BrowserWindow;

    try {
      await expect(capture(() => mockWin, 'index.html', outDir)).rejects.toThrow(
        /Unexpected size/,
      );
      expect(destroy).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

describe('screen pairing', () => {
  it('keeps monitors in physical order when the streams are swapped', () => {
    const ui = makeUi('settings');
    const [first, second] = ui.monitors;
    Object.assign(ui.settings.display, {
      mappingMode: 'manual',
      topMonitorId: second!.id,
      bottomMonitorId: first!.id,
    });
    const layout = () => renderToStaticMarkup(createElement(Preferences, { ui }));
    const offset = (edge: 'left' | 'top') =>
      ['peaks', 'valley'].map((scene) =>
        Number(new RegExp(`monitor ${scene}[^>]*[";]${edge}:([\\d.]+)px`).exec(layout())?.[1]),
      );
    const [topScreen, bottomScreen] = offset('top');
    expect(topScreen).toBeGreaterThan(bottomScreen!);
    expect(layout()).toContain('2 · Top screen');
    expect(layout()).toContain('1 · Bottom screen');
    second!.physicalBounds = { x: 2560, y: 0, width: 1920, height: 1080 };
    const [rightScreen, leftScreen] = offset('left');
    expect(rightScreen).toBeGreaterThan(leftScreen!);
    ui.board = 'ready';
    expect(renderToStaticMarkup(createElement(Companion, { ui }))).toMatch(
      /Monitor 2.*Top screen.*1920 × 1080.*Monitor 1.*Bottom screen.*2560 × 1440/,
    );
  });

  it('shows both streams on the same monitor when only one is available', () => {
    const ui = makeUi('settings');
    ui.monitors = ui.monitors.slice(0, 1);
    const layout = renderToStaticMarkup(createElement(Preferences, { ui }));
    expect(layout).toContain('1 · Top screen');
    expect(layout).toContain('1 · Bottom screen');
    expect(renderToStaticMarkup(createElement(Companion, { ui }))).not.toContain('Monitor 2');
  });

  it('uses the active session assignment even when the next layout would differ', () => {
    const ui = makeUi('active');
    ui.settings.display.mappingMode = 'manual';
    ui.settings.display.topMonitorId = ui.monitors[1]!.id;
    ui.settings.display.bottomMonitorId = ui.monitors[0]!.id;
    expect(renderToStaticMarkup(createElement(Companion, { ui }))).toMatch(
      /Monitor 1.*Top screen.*Monitor 2.*Bottom screen/,
    );
  });
});

describe('dock choice', () => {
  const ready = fixture('ready', 'light', createDefaultSettings()).snapshot as Extract<
    EngineSnapshot,
    { state: 'Connecting' }
  >;
  const thorA: DeviceInfo = {
    serial: 'THOR-A',
    status: 'device',
    model: 'Ayn_Thor',
    isLikelyThor: true,
  };
  const thorB: DeviceInfo = { serial: 'THOR-B', status: 'device', isLikelyThor: true };
  const phone: DeviceInfo = { serial: 'PHONE-1', status: 'device', isLikelyThor: false };
  const connected = (...devices: DeviceInfo[]): EngineSnapshot => ({
    ...ready,
    device: thorA,
    devices,
  });

  it('is offered only for two or more authorized devices', () => {
    expect(dockChoice(connected(thorA, thorB, phone), null, {})).toEqual({
      options: [
        { serial: 'THOR-A', name: 'Ayn Thor' },
        { serial: 'THOR-B', name: 'Ayn Thor' },
        { serial: 'PHONE-1', name: 'Android device' },
      ],
      selected: 'THOR-A',
      locked: false,
    });
    expect(dockChoice(connected(thorA, { ...thorB, status: 'unauthorized' }), null, {})).toBeNull();
  });

  it('shows a pending pick only while that device is still connected', () => {
    expect(dockChoice(connected(thorA, thorB, phone), 'THOR-B', {})?.selected).toBe('THOR-B');
    expect(dockChoice(connected(thorA, phone), 'THOR-B', {})?.selected).toBe('THOR-A');
  });
});

describe('renderer model & component crash-safety', () => {
  it('presetId() and resolvePresetLabel() fall back safely on unrecognized or prototype keys', () => {
    expect(presetId('Balanced')).toBe('balanced');
    expect(() => presetId('Unknown Legacy Preset')).not.toThrow();
    expect(presetId('Unknown Legacy Preset')).toBe('balanced');
    expect(resolvePresetLabel('maximum-99m')).toBe('Maximum 99M');
    expect(resolvePresetLabel('unknown-id')).toBe('Balanced');
    expect(resolvePresetLabel('toString')).toBe('Balanced');
    expect(resolvePresetLabel(undefined)).toBe('Balanced');
  });

  it('Companion renders safely when persisted preset ID is unrecognized', () => {
    const ui = makeUi('ready');
    ui.settings = {
      ...ui.settings,
      preset: 'legacy-unknown-preset' as UI['settings']['preset'],
    };
    const markup = renderToStaticMarkup(
      createElement(Theme.Provider, { value: 'light' }, createElement(Companion, { ui })),
    );
    expect(markup).not.toContain('undefined');
    expect(markup).toContain('Balanced');
  });

  it('Preferences matches monitor number by ID even for cloned/synthetic monitors and guards corrupt preset, audio, & theme', () => {
    const baseUi = makeUi('settings');
    const clonedMonitors: WindowsMonitorInfo[] = baseUi.monitors.map((m) => ({
      ...m,
      dipBounds: { ...m.dipBounds },
      physicalBounds: { ...m.physicalBounds },
    }));
    expect(resolveMonitorNumber(baseUi.monitors, clonedMonitors[1]!, 0)).toBe(2);
    expect(resolveAudioCodec('Opus')).toBe('opus');
    expect(resolveAudioCodec('Nonexistent Audio')).toBeUndefined();
    expect(resolveThemeLabel('dark')).toBe('Dark');
    expect(resolveThemeLabel('')).toBe('System');
    expect(resolveThemeLabel(undefined)).toBe('System');

    const settingsUi = makeUi('settings', {
      monitors: [],
    });
    const emptyMarkup = renderToStaticMarkup(
      createElement(Theme.Provider, { value: 'light' }, createElement(Preferences, { ui: settingsUi })),
    );
    expect(emptyMarkup).not.toContain('<b>0 ·');
    expect(emptyMarkup).toContain('<b>1 · Top screen</b>');

    const videoUi = makeUi('settings-video', { monitors: clonedMonitors });
    videoUi.settings = {
      ...videoUi.settings,
      preset: 'corrupt-preset' as UI['settings']['preset'],
    };
    const videoMarkup = renderToStaticMarkup(
      createElement(Theme.Provider, { value: 'light' }, createElement(Preferences, { ui: videoUi })),
    );
    expect(videoMarkup).toContain('Balanced');

    const generalUi = makeUi('settings-general');
    generalUi.settings = {
      ...generalUi.settings,
      general: {
        ...generalUi.settings.general,
        theme: '' as UI['settings']['general']['theme'],
      },
    };
    const generalMarkup = renderToStaticMarkup(
      createElement(Theme.Provider, { value: 'light' }, createElement(Preferences, { ui: generalUi })),
    );
    expect(generalMarkup).toContain('System');
  });

  it('Diagnostics does not mark scrcpy Unavailable when only VirtualDesktop helper is corrupt and formats invalid timestamps safely', () => {
    expect(formatLogTimestamp('not-a-timestamp', false)).toBe('not-a-timestamp');
    expect(formatLogTimestamp('09:14:02', true)).toBe('09:14:02');

    const ui = makeUi('diagnostics', { isDemoMode: false });
    ui.snapshot = {
      ...ui.snapshot,
      toolHealth: {
        ...('toolHealth' in ui.snapshot && ui.snapshot.toolHealth
          ? ui.snapshot.toolHealth
          : {
              ok: false,
              files: [],
              missingRequired: [],
              corruptFiles: [],
              warnings: [],
              virtualDesktopAvailable: false,
              paths: {
                adbPath: '',
                scrcpyPath: '',
                scrcpyServerPath: '',
                virtualDesktopPath: '',
                binDir: '',
              },
            }),
        ok: true,
        missingRequired: [],
        corruptFiles: ['VirtualDesktop11-24H2.exe'],
        virtualDesktopAvailable: false,
      },
    } as UI['snapshot'];
    ui.recentLogs = [
      {
        id: 1,
        scope: 'engine',
        level: 'info',
        timestamp: 'not-a-timestamp',
        message: 'Malformed timestamp entry',
      },
    ];

    const markup = renderToStaticMarkup(
      createElement(Theme.Provider, { value: 'light' }, createElement(Diagnostics, { ui })),
    );
    const scrcpyIdx = markup.indexOf('scrcpy');
    const vdIdx = markup.indexOf('Virtual desktop helper');
    expect(scrcpyIdx).toBeGreaterThan(-1);
    expect(vdIdx).toBeGreaterThan(scrcpyIdx);
    expect(markup.slice(scrcpyIdx, vdIdx)).toContain('Ready');
    expect(markup.slice(scrcpyIdx, vdIdx)).not.toContain('Unavailable');
    expect(markup).not.toContain('Invalid ');
    expect(markup).toContain('not-a-timestamp');
  });

  it('recoveryBannerKey() changes across different recovery sessions or devices', () => {
    const baseRecovery: SessionJournal = {
      schemaVersion: 1,
      sessionId: 'sess-1',
      dirty: true,
      pendingAndroidRestore: true,
      pendingDesktopCleanup: false,
      deviceSerial: 'THOR-1',
      bottomDisplayId: 4,
      originalStayOnValue: 0,
      appliedOverrides: { width: 720, height: 1920, density: 200 },
      scrcpyPids: {},
      virtualDesktop: { enabled: true },
      createdAt: '2026-12-19T00:00:00Z',
      updatedAt: '2026-12-19T00:00:00Z',
    };
    const key1 = recoveryBannerKey(baseRecovery, false);
    const key2 = recoveryBannerKey({ ...baseRecovery, sessionId: 'sess-2' }, false);
    const key3 = recoveryBannerKey({ ...baseRecovery, deviceSerial: 'THOR-2' }, false);
    const keyNone = recoveryBannerKey({ ...baseRecovery, pendingAndroidRestore: false }, false);

    expect(key1).toBeTruthy();
    expect(key2).not.toBe(key1);
    expect(key3).not.toBe(key1);
    expect(keyNone).toBeNull();
  });
});

describe('renderer IPC reconciliation, re-entrancy, and rejection handling', () => {
  it('subscribeToBridge() preserves live IPC events that arrive before getInitialState() resolves and merges logs without loss', async () => {
    const initial = fixture('waiting', 'light', createDefaultSettings());
    const staleReconcile = fixture('ready', 'light', createDefaultSettings());
    const liveActive = fixture('active', 'dark', createDefaultSettings());

    const reconcileLogs: LogEntry[] = [
      { id: 10, scope: 'engine', level: 'info', timestamp: '2026-12-19T00:00:01Z', message: 'boot' },
      { id: 11, scope: 'engine', level: 'info', timestamp: '2026-12-19T00:00:02Z', message: 'reconciled' },
    ];
    const liveLog: LogEntry = {
      id: 12,
      scope: 'engine',
      level: 'info',
      timestamp: '2026-12-19T00:00:03Z',
      message: 'live-event',
    };
    staleReconcile.recentLogs = reconcileLogs;
    const reconciledSettings: ThorSettings = {
      ...staleReconcile.settings,
      general: { ...staleReconcile.settings.general, launchAtLogin: true },
    };
    staleReconcile.settings = reconciledSettings;

    let resolveInitial!: (payload: AppBootstrapPayload) => void;
    const initialPromise = new Promise<AppBootstrapPayload>((resolve) => {
      resolveInitial = resolve;
    });

    const { bridge, emitter } = makeFakeBridge(() => initialPromise);
    let state: AppBootstrapPayload = initial;
    const dispose = subscribeToBridge(bridge, (updater) => {
      state = updater(state);
    });

    // Live events arrive while getInitialState() is still in flight
    emitter.emit('thor:onStateChange', {}, liveActive.snapshot);
    emitter.emit('thor:onThemeChange', {}, 'dark');
    emitter.emit('thor:onLogsAppend', {}, [liveLog]);
    emitter.emit('thor:onSessionsChange', {}, []);

    // Stale getInitialState() resolves afterward
    resolveInitial(staleReconcile);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(state.snapshot.state).toBe('ActiveSession');
    expect(state.resolvedTheme).toBe('dark');
    expect(state.recentSessions).toEqual([]);
    emitter.emit('thor:onSessionsChange', {}, liveActive.recentSessions);
    expect(state.recentSessions).toEqual(liveActive.recentSessions);
    // Un-superseded field from reconciled payload is still applied
    expect(state.settings.general.launchAtLogin).toBe(true);
    // Both reconciled logs and live log are present without duplicates
    expect(state.recentLogs.map((l) => l.id)).toEqual([10, 11, 12]);

    dispose();
  });

  it('distinguishes evicted bootstrap events from a live restart at id one', async () => {
    const buffer = new LogBuffer();
    const first = buffer.info('engine', 'boot');
    for (let i = 2; i <= 1001; i++) buffer.info('engine', String(i));
    const state = fixture('waiting', 'light', createDefaultSettings());
    state.recentLogs = buffer.getEntries();
    const { bridge, emitter } = makeFakeBridge(async () => state);
    const store = createLogStore([]);
    const reconciled = new Promise<void>((resolve) => {
      subscribeToBridge(bridge, () => resolve(), store.update);
    });
    emitter.emit('thor:onLogsAppend', {}, [first]);
    await reconciled;
    expect(store.get()).toEqual(buffer.getEntries());
    store.clear();
    const restarted = new LogBuffer().info('engine', 'restart');
    emitter.emit('thor:onLogsAppend', {}, [restarted]);
    expect(store.get()).toEqual([restarted]);
  });

  it('subscribeToBridge() ignores stale getInitialState() after unmount and swallows rejections without unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let resolveInitial!: (payload: AppBootstrapPayload) => void;
      const pending = new Promise<AppBootstrapPayload>((resolve) => {
        resolveInitial = resolve;
      });
      const { bridge: bridge1 } = makeFakeBridge(() => pending);
      const setSpy = vi.fn();
      const dispose1 = subscribeToBridge(bridge1, setSpy);
      dispose1();
      resolveInitial(fixture('active', 'dark', createDefaultSettings()));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(setSpy).not.toHaveBeenCalled();

      const { bridge: bridge2 } = makeFakeBridge(() =>
        Promise.reject(new Error('IPC getInitialState failed')),
      );
      const dispose2 = subscribeToBridge(bridge2, vi.fn());
      await new Promise((resolve) => setTimeout(resolve, 15));
      dispose2();

      safeCall(() => Promise.reject(new Error('fire-and-forget rejection')));
      safeCall(() => {
        throw new Error('sync bridge throw');
      });
      await new Promise((resolve) => setTimeout(resolve, 15));

      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('runCompanionRetry() guards against double-click re-entrancy and catches rejections cleanly', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const errorSnapshot = fixture('error', 'light', createDefaultSettings()).snapshot as Extract<
        EngineSnapshot,
        { state: 'Error' }
      >;

      let finishDismiss!: () => void;
      const dismissError = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishDismiss = resolve;
          }),
      );
      const startDock = vi.fn<() => Promise<void>>(() =>
        Promise.reject(new Error('dock failed')),
      );
      const recheckTools = vi.fn(async () => {});
      const api: Pick<Bridge, 'recheckTools' | 'dismissError' | 'startDock'> = {
        recheckTools,
        dismissError,
        startDock,
      };
      const inFlight = { current: false };

      const p1 = runCompanionRetry(errorSnapshot, api, inFlight);
      const p2 = runCompanionRetry(errorSnapshot, api, inFlight);
      expect(inFlight.current).toBe(true);
      expect(dismissError).toHaveBeenCalledTimes(1);

      finishDismiss();
      await Promise.all([p1, p2]);

      expect(inFlight.current).toBe(false);
      expect(dismissError).toHaveBeenCalledTimes(1);
      expect(startDock).toHaveBeenCalledTimes(1);
      expect(unhandled).toHaveLength(0);

      // Subsequent retry after completion is allowed again
      dismissError.mockImplementationOnce(async () => {});
      startDock.mockImplementationOnce(async () => {});
      await runCompanionRetry(errorSnapshot, api, inFlight);
      expect(dismissError).toHaveBeenCalledTimes(2);
      expect(startDock).toHaveBeenCalledTimes(2);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
