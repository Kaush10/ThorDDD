import { ipcMain, nativeTheme, type BrowserWindow } from 'electron';
import { pathToFileURL } from 'node:url';
import type { DeviceInfo, EngineSnapshot, LogEntry, ThorEngine, ThorSettings } from '../core';
import type { Commands } from '../shared';

const LOG_FLUSH_INTERVAL_MS = 16;
const MAX_PENDING_LOGS = 1000;

export function canSendTo(win: BrowserWindow) {
  return !win.isDestroyed() && !win.webContents.isDestroyed();
}

function sameDevice(a: DeviceInfo, b: DeviceInfo): boolean {
  return (
    a.serial === b.serial &&
    a.status === b.status &&
    a.product === b.product &&
    a.model === b.model &&
    a.device === b.device &&
    a.transportId === b.transportId &&
    a.isLikelyThor === b.isLikelyThor
  );
}

function sameDevices(a: readonly DeviceInfo[], b: readonly DeviceInfo[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameDevice(a[i]!, b[i]!)) return false;
  }
  return true;
}

function samePollSnapshot(a: EngineSnapshot | null, b: EngineSnapshot): boolean {
  if (!a || a.state !== b.state) return false;
  if (a === b) return true;
  if (a.state === 'WaitingForDevice' && b.state === 'WaitingForDevice') {
    return (
      a.toolHealth === b.toolHealth &&
      a.pendingRecovery === b.pendingRecovery &&
      sameDevices(a.devices, b.devices)
    );
  }
  if (a.state === 'Connecting' && b.state === 'Connecting') {
    return (
      a.toolHealth === b.toolHealth &&
      a.pendingRecovery === b.pendingRecovery &&
      sameDevice(a.device, b.device) &&
      sameDevices(a.devices, b.devices)
    );
  }
  if (a.state === 'Unauthorized' && b.state === 'Unauthorized') {
    return (
      a.toolHealth === b.toolHealth &&
      sameDevice(a.device, b.device) &&
      sameDevices(a.devices, b.devices)
    );
  }
  return false;
}

/**
 * Handlers live as long as the page. A window reports `closed` before its page is destroyed, and the
 * page can still send requests in between.
 */
export function registerIPC(win: BrowserWindow, renderer: string, handlers: Commands): void {
  // Electron's loadFile keeps the tilde in Windows short paths such as RUNNER~1.
  const url = pathToFileURL(renderer).href.replaceAll('%7E', '~');
  const channels: string[] = [];
  for (const [key, handler] of Object.entries(handlers)) {
    const channel = 'thor:' + key;
    channels.push(channel);
    ipcMain.handle(channel, (event, ...args) => {
      // The page is on its way out and nothing is left to read a reply.
      if (win.isDestroyed()) return;
      const frame = event.senderFrame;
      if (
        event.sender !== win.webContents ||
        win.webContents.isDestroyed() ||
        !frame ||
        frame !== win.webContents.mainFrame ||
        frame.url !== url ||
        args.length !== handler.length
      )
        throw Error('Invalid request');
      return Reflect.apply(handler, undefined, args);
    });
  }
  win.webContents.once('destroyed', () => {
    for (const channel of channels) ipcMain.removeHandler(channel);
  });
}

/**
 * Coalesces high-frequency engine state and log bursts before crossing the IPC boundary.
 * State updates collapse to the latest snapshot per microtask; logs flush immediately on the first
 * burst microtask and then pace sustained floods to one bounded batch per frame (~16 ms).
 */
export function forwardEngineEvents(
  engine: Pick<
    ThorEngine,
    'onStateChange' | 'onLogsAppend' | 'onSettingsChange' | 'onSessionsChange'
  > &
    Partial<Pick<ThorEngine, 'getSnapshot'>>,
  win: BrowserWindow,
  onSettings: (settings: ThorSettings) => void,
): () => void {
  let disposed = false;
  let lastSentSnapshot: EngineSnapshot | null = engine.getSnapshot?.() ?? null;
  let pendingSnapshot: EngineSnapshot | null = null;
  let stateQueued = false;
  let pendingLogs: LogEntry[] = [];
  let logMicrotaskQueued = false;
  let logCooldownTimer: ReturnType<typeof setTimeout> | null = null;

  const canSend = () => !disposed && canSendTo(win);

  const flushState = () => {
    stateQueued = false;
    const next = pendingSnapshot;
    pendingSnapshot = null;
    if (next && canSend() && !samePollSnapshot(lastSentSnapshot, next)) {
      flushLogs();
      lastSentSnapshot = next;
      win.webContents.send('thor:onStateChange', next);
    }
  };

  const flushLogs = () => {
    if (pendingLogs.length === 0) return;
    const batch = pendingLogs;
    pendingLogs = [];
    if (canSend()) {
      win.webContents.send('thor:onLogsAppend', batch);
    }
  };

  const startLogCooldown = () => {
    logCooldownTimer = setTimeout(() => {
      logCooldownTimer = null;
      if (pendingLogs.length > 0 && canSend()) {
        flushLogs();
        startLogCooldown();
      }
    }, LOG_FLUSH_INTERVAL_MS);
    logCooldownTimer.unref?.();
  };

  const offState = engine.onStateChange((snapshot) => {
    if (disposed) return;
    pendingSnapshot = snapshot;
    if (!stateQueued) {
      stateQueued = true;
      queueMicrotask(flushState);
    }
  });

  const offLogs = engine.onLogsAppend((logs) => {
    if (disposed || logs.length === 0) return;
    if (logs.length >= MAX_PENDING_LOGS) {
      pendingLogs = logs.slice(-MAX_PENDING_LOGS);
    } else {
      pendingLogs.push(...logs);
      if (pendingLogs.length > MAX_PENDING_LOGS) {
        pendingLogs = pendingLogs.slice(-MAX_PENDING_LOGS);
      }
    }
    if (!logCooldownTimer && !logMicrotaskQueued) {
      logMicrotaskQueued = true;
      queueMicrotask(() => {
        logMicrotaskQueued = false;
        if (disposed) return;
        flushLogs();
        startLogCooldown();
      });
    }
  });

  const offSettings = engine.onSettingsChange((settings) => {
    if (disposed) return;
    nativeTheme.themeSource = settings.general.theme;
    onSettings(settings);
  });

  const offSessions = engine.onSessionsChange((sessions) => {
    if (canSend()) win.webContents.send('thor:onSessionsChange', sessions);
  });

  return () => {
    if (disposed) return;
    disposed = true;
    pendingSnapshot = null;
    pendingLogs = [];
    if (logCooldownTimer) {
      clearTimeout(logCooldownTimer);
      logCooldownTimer = null;
    }
    offState();
    offLogs();
    offSettings();
    offSessions();
  };
}
