import type {
  AppBootstrapPayload,
  Arrangement,
  AudioCodec,
  DeviceInfo,
  DevicePreference,
  EngineSnapshot,
  EngineStateName,
  LogEntry,
  PresetId,
  ProfileId,
  SessionJournal,
  SessionRecord,
  ThemePreference,
  ThorSettings,
  ToolHealthReport,
  UserProfile,
  WindowsMonitorInfo,
} from '../core/types';
import { modelName } from '../core/devices';
import { currentAssignment, resolveMonitorLayout } from '../core/monitor-layout';
import {
  applyPresetToSettings,
  arrangementOf,
  currentPreset,
  presetChoices,
  QUALITY_PRESETS,
  resolvePresetLabel,
} from '../core/presets';
import { locksSettings } from '../core/state-machine';
import { elapsed, type Board, type Bridge, type Patch } from '../shared';

export const audio = { raw: 'Raw PCM', opus: 'Opus', aac: 'AAC', flac: 'FLAC', none: 'Off' };
export const presets = QUALITY_PRESETS.map((p) => p.label);
export const presetId = (name: string, profiles: readonly UserProfile[] = []): PresetId =>
  presetChoices(profiles).find((p) => p.label === name)?.id ?? 'balanced';
export { resolvePresetLabel };

/** When an edit on this Preferences pane takes effect. */
export function settingsTiming(pane: Board, state: EngineStateName): string {
  if (pane === 'settings-general') return 'Changes apply right away.';
  if (locksSettings(state)) return 'Locked until the session ends.';
  return pane === 'settings-devices'
    ? 'Changes apply right away.'
    : 'Changes apply the next time you dock.';
}

export function describeArrangement(
  arrangement: Arrangement,
  monitors: readonly WindowsMonitorInfo[],
): string {
  if (arrangement.useManualCoordinates && arrangement.windowMode !== 'windowed') return 'Fixed window position';
  if (arrangement.mappingMode === 'auto') return 'Auto-detect';
  const position = (id: string | null) => monitors.findIndex((m) => m.id === id) + 1;
  const top = position(arrangement.topMonitorId);
  const bottom = position(arrangement.bottomMonitorId);
  return top && bottom ? `Top ${top} · Bottom ${bottom}` : 'Monitors not connected';
}

export function resolveAudioLabel(codec: AudioCodec | string | undefined): string {
  if (typeof codec === 'string' && Object.hasOwn(audio, codec)) {
    return audio[codec as AudioCodec];
  }
  return audio.raw;
}

export function resolveAudioCodec(name: string): AudioCodec | undefined {
  return (Object.keys(audio) as (keyof typeof audio)[]).find((key) => audio[key] === name);
}

export function resolveThemeLabel(
  theme: ThemePreference | string | undefined,
): 'System' | 'Light' | 'Dark' {
  if (theme === 'light') return 'Light';
  if (theme === 'dark') return 'Dark';
  return 'System';
}

export function resolveMonitorNumber(
  monitors: readonly WindowsMonitorInfo[],
  monitor: WindowsMonitorInfo,
  top: WindowsMonitorInfo = monitor,
): number {
  const idx = monitors.findIndex((item) => item.id === monitor.id);
  if (idx >= 0) return idx + 1;
  // A running session can still hold one or both unplugged displays.
  const topMissing = top.id !== monitor.id && !monitors.some((item) => item.id === top.id);
  return monitors.length + (topMissing ? 2 : 1);
}

const timestampCache = new Map<string, string>();

export function formatLogTimestamp(timestamp: string, isDemoMode: boolean): string {
  if (isDemoMode) return timestamp;
  const cached = timestampCache.get(timestamp);
  if (cached !== undefined) return cached;
  const parsed = Date.parse(timestamp);
  const formatted = Number.isFinite(parsed) ? new Date(parsed).toTimeString().slice(0, 8) : timestamp;
  if (timestampCache.size >= 2048) timestampCache.clear();
  timestampCache.set(timestamp, formatted);
  return formatted;
}

const sessionStart = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

export function describeSession({ startedAt, durationMs }: SessionRecord) {
  return {
    started: sessionStart.format(new Date(startedAt)),
    length: durationMs === null ? '—' : elapsed(0, durationMs),
  };
}

export function recoveryBannerKey(
  recovery: SessionJournal | null | undefined,
  demo: boolean,
): string | null {
  if (demo) return 'demo';
  if (!recovery?.pendingAndroidRestore) return null;
  return `${recovery.sessionId}:${recovery.deviceSerial}`;
}

export async function safeCall(fn: () => unknown): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch {
    return false;
  }
}

function sameLine(a: LogEntry, b: LogEntry): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.timestamp === b.timestamp &&
      a.level === b.level &&
      a.scope === b.scope &&
      a.message === b.message)
  );
}

export function mergeLogEntries(
  base: LogEntry[],
  incoming: readonly LogEntry[],
  limit = 1000,
): LogEntry[] {
  // A live LogBuffer starts at one. A replay of the first batch has the same first line.
  const first = incoming[0];
  if (first?.id === 1 && base.length && !sameLine(first, base[0]!)) return incoming.slice(-limit);
  const last = base.at(-1);
  if (last && first && first.id <= last.id) {
    incoming = incoming.filter((entry) => entry.id > last.id);
  }
  if (!incoming.length) return base.length <= limit ? base : base.slice(-limit);
  if (incoming.length >= limit) return incoming.slice(-limit);
  return base.slice(incoming.length - limit).concat(incoming);
}

export interface LogStore {
  /** The entries logged since the last `clear`. */
  get: () => LogEntry[];
  /** Hides everything logged so far. The engine keeps it for the diagnostics report. */
  clear: () => void;
  isCleared: () => boolean;
  subscribe: (listener: () => void) => () => void;
  update: (updater: (prev: LogEntry[]) => LogEntry[]) => void;
}

export function createLogStore(initial: LogEntry[]): LogStore {
  let entries = initial;
  let shown = initial;
  let clearedThrough: LogEntry | undefined;
  const listeners = new Set<() => void>();
  const show = (next: LogEntry[]) => {
    shown = next;
    for (const listener of listeners) listener();
  };
  return {
    get: () => shown,
    clear: () => {
      if (!shown.length) return;
      clearedThrough = shown.at(-1);
      show([]);
    },
    isCleared: () => clearedThrough !== undefined,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    update: (updater) => {
      const next = updater(entries);
      if (next === entries) return;
      if (next.length === entries.length && next.every((e, i) => sameLine(e, entries[i]!))) return;

      // Eviction retires the mark. A replacement snapshot can reuse its id.
      const mark = clearedThrough;
      const index = mark ? next.findIndex((entry) => sameLine(entry, mark)) : -1;
      if (index < 0 || next.at(-1)!.id < entries.at(-1)!.id) clearedThrough = undefined;
      entries = next;
      show(clearedThrough ? next.slice(index + 1) : next);
    },
  };
}

export const LOG_FILTERS = { All: null, Warnings: 'warn', Errors: 'error' } as const;
export type LogFilter = keyof typeof LOG_FILTERS;
/** What the session log is narrowed to. It outlives a visit to Diagnostics. */
export type LogView = { filter: LogFilter; query: string };
export const ALL_LOGS: LogView = { filter: 'All', query: '' };

/** Each entry occupies one fixed-height row, even for multiline tool output. */
export function logMessage(entry: LogEntry): string {
  return entry.message.replace(/[\r\n]+/g, ' ');
}

/** The entries at this severity whose message contains the query, in any letter case. */
export function filterLogs(entries: LogEntry[], filter: LogFilter, query: string): LogEntry[] {
  const level = LOG_FILTERS[filter];
  const text = query.trim().toLowerCase();
  if (!level && !text) return entries;
  return entries.filter(
    (e) => (!level || e.level === level) && (!text || logMessage(e).toLowerCase().includes(text)),
  );
}

/** Ctrl+F anywhere, or a slash that is not being typed into a field. */
export function opensLogSearch(
  { key, ctrlKey, altKey, metaKey, shiftKey }: Pick<
    KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey'
  >,
  typing: boolean,
): boolean {
  if (altKey || metaKey || shiftKey) return false;
  return ctrlKey ? key.toLowerCase() === 'f' : key === '/' && !typing;
}

/** Alt+Left, which steps back through setup. Holding it goes back once. */
export function goesBack({
  key,
  repeat,
  ctrlKey,
  altKey,
  metaKey,
  shiftKey,
}: Pick<
  KeyboardEvent, 'key' | 'repeat' | 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey'
>): boolean {
  return key === 'ArrowLeft' && altKey && !repeat && !ctrlKey && !metaKey && !shiftKey;
}

export type Section = 'Companion' | 'Preferences' | 'Diagnostics';

/** Windows virtual-key codes for 1, 2, comma and 3. AZERTY needs Shift to type a digit, but not here. */
const SECTION_KEYS = new Map<number, Section>([
  [49, 'Companion'],
  [50, 'Preferences'],
  [188, 'Preferences'],
  [51, 'Diagnostics'],
]);

/** The section that Ctrl+1, Ctrl+2, Ctrl+comma or Ctrl+3 opens. */
export function sectionForKey({
  keyCode,
  repeat,
  ctrlKey,
  altKey,
  metaKey,
  shiftKey,
}: Pick<
  KeyboardEvent, 'keyCode' | 'repeat' | 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey'
>): Section | undefined {
  // Keys still held after recording a stop shortcut keep repeating.
  if (repeat || !ctrlKey || altKey || metaKey || shiftKey) return undefined;
  return SECTION_KEYS.get(keyCode);
}

/** Where Open Preferences… leads. Unfinished setup stays in front, and an open pane stays open. */
export const preferencesFrom = (current: Board, lastPane: Board): Board =>
  current.startsWith('onboarding') || current.startsWith('settings') ? current : lastPane;

/** Whether the focus is in a control that uses ordinary keys itself. */
export const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.matches('input:not([type=radio]), textarea, select'));

// An inline confirmation can replace its trigger under the pointer. Mouse-down moves
// focus before click runs, so blocking just the click leaves Enter armed.
export const confirmationClicks = {
  onMouseDownCapture(e: React.MouseEvent) {
    if (e.detail > 1 && e.target instanceof Element && e.target.closest('button')) e.preventDefault();
  },
  onClickCapture(e: React.MouseEvent) {
    if (e.detail > 1) e.stopPropagation();
  },
};

/** False for a key that something else has handled, or that belongs to an IME or an open overlay. */
export function canHandleKey(e: KeyboardEvent): boolean {
  return (
    !e.defaultPrevented &&
    !e.isComposing &&
    e.keyCode !== 229 &&
    !document.querySelector('dialog[open], :popover-open, [aria-modal="true"]:not([hidden])') &&
    !(e.target instanceof Element && e.target.closest('[role="dialog"], [role="alertdialog"]'))
  );
}

/** The tab a key moves to in a vertical tab list, wrapping at both ends, or null for other keys. */
export function tabAfterKey(
  { key, ctrlKey, altKey, metaKey, shiftKey }: Pick<
    KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey'
  >,
  index: number,
  count: number,
): number | null {
  if (ctrlKey || altKey || metaKey || shiftKey) return null;
  switch (key) {
    case 'ArrowUp':
      return (index + count - 1) % count;
    case 'ArrowDown':
      return (index + 1) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

export function subscribeToBridge(
  api: Bridge | undefined,
  set: (updater: (prev: AppBootstrapPayload) => AppBootstrapPayload) => void,
  onLogs?: (updater: (prev: LogEntry[]) => LogEntry[]) => void,
): () => void {
  if (!api) return () => {};
  let cancelled = false;
  let reconciling = true;
  const liveFields = new Set<
    'snapshot' | 'settings' | 'resolvedTheme' | 'monitors' | 'recentSessions'
  >();
  const bufferedLogs: LogEntry[] = [];
  const off = [
    api.onStateChange((snapshot) => {
      if (cancelled) return;
      liveFields.add('snapshot');
      set((d) => ({ ...d, snapshot }));
    }),
    api.onSettingsChange((settings) => {
      if (cancelled) return;
      liveFields.add('settings');
      set((d) => ({ ...d, settings }));
    }),
    api.onThemeChange((resolvedTheme) => {
      if (cancelled) return;
      liveFields.add('resolvedTheme');
      set((d) => ({ ...d, resolvedTheme }));
    }),
    api.onDisplaysChanged((monitors) => {
      if (cancelled) return;
      liveFields.add('monitors');
      set((d) => ({ ...d, monitors }));
    }),
    api.onSessionsChange((recentSessions) => {
      if (cancelled) return;
      liveFields.add('recentSessions');
      set((d) => ({ ...d, recentSessions }));
    }),
    api.onLogsAppend((logs) => {
      if (cancelled || logs.length === 0) return;
      if (reconciling) bufferedLogs.push(...logs);
      if (onLogs) onLogs((prev) => mergeLogEntries(prev, logs));
      else set((d) => ({ ...d, recentLogs: mergeLogEntries(d.recentLogs, logs) }));
    }),
  ];
  // Reconcile any events between bootstrap and subscription without clobbering newer live IPC events.
  void Promise.resolve()
    .then(() => api.getInitialState())
    .then((reconciled) => {
      reconciling = false;
      if (cancelled) return;
      // The snapshot supersedes even buffered events it has already evicted.
      const through = reconciled.recentLogs.at(-1)?.id ?? 0;
      const pendingLogs = bufferedLogs.splice(0).filter((e) => e.id > through);
      const mergedLogs = mergeLogEntries(reconciled.recentLogs, pendingLogs);
      if (onLogs) onLogs(() => mergedLogs);
      set((current) => ({
        ...reconciled,
        snapshot: liveFields.has('snapshot') ? current.snapshot : reconciled.snapshot,
        settings: liveFields.has('settings') ? current.settings : reconciled.settings,
        resolvedTheme: liveFields.has('resolvedTheme')
          ? current.resolvedTheme
          : reconciled.resolvedTheme,
        monitors: liveFields.has('monitors') ? current.monitors : reconciled.monitors,
        recentSessions: liveFields.has('recentSessions')
          ? current.recentSessions
          : reconciled.recentSessions,
        recentLogs: onLogs ? current.recentLogs : mergedLogs,
      }));
    })
    .catch(() => {
      reconciling = false;
      bufferedLogs.length = 0;
    });
  return () => {
    cancelled = true;
    reconciling = false;
    bufferedLogs.length = 0;
    off.forEach((unsubscribe) => unsubscribe());
  };
}

export async function runCompanionRetry(
  snapshot: EngineSnapshot,
  api: Pick<Bridge, 'recheckTools' | 'dismissError' | 'startDock'> | undefined,
  inFlight: { current: boolean },
): Promise<void> {
  if (inFlight.current || !api || snapshot.state !== 'Error') return;
  inFlight.current = true;
  try {
    const { error, device } = snapshot;
    if (!snapshot.toolHealth?.ok || error.code === 'ADB_SERVER_FAILED') {
      await api.recheckTools();
      return;
    }
    await api.dismissError();
    if (device && (error.code === 'SCRCPY_CRASHED' || error.code === 'SCRCPY_LAUNCH_FAILED')) {
      await api.startDock(device.serial);
    }
  } catch {
    // Engine publishes an Error snapshot when retry commands fail.
  } finally {
    inFlight.current = false;
  }
}

export function companionBoard(snapshot: EngineSnapshot): Board {
  switch (snapshot.state) {
    case 'ActiveSession':
      return 'active';
    case 'Error':
      return 'error';
    case 'Unauthorized':
      return 'unauthorized';
    case 'Connecting':
    case 'Docking':
      return 'ready';
    default:
      return 'waiting';
  }
}

/** Every device Preferences can edit: the authorized ones connected now, then the other saved ones. */
export function editableDevices(snapshot: EngineSnapshot, saved: ThorSettings['devices']) {
  const connected =
    'devices' in snapshot
      ? snapshot.devices
      : snapshot.state === 'ActiveSession'
        ? [snapshot.session.device]
        : [];
  const rows = connected
    .filter((d) => d.status === 'device')
    .map((d) => ({ serial: d.serial, model: modelName(d), connected: true }));
  const others = Object.keys(saved)
    .filter((serial) => !rows.some((row) => row.serial === serial))
    .map((serial) => ({ serial, model: 'Saved device', connected: false }));
  return [...rows, ...others];
}

export type UI = AppBootstrapPayload & {
  board: Board;
  /** A `logFilter` opens the session log on just those lines. Without one it stays as it was left. */
  go: (board: Board, logFilter?: LogFilter) => void;
  update: (patch: Patch) => Promise<boolean>;
  preset: (name: string) => void;
  profile: {
    save: (name: string) => Promise<boolean>;
    duplicate: (id: PresetId) => void;
    rename: (id: ProfileId, name: string) => Promise<boolean>;
    remove: (id: ProfileId) => void;
  };
  device: (serial: string, patch: Partial<DevicePreference>) => Promise<boolean>;
};
export function targets(ui: UI) {
  const { monitors } = ui;
  const { topMonitor, bottomMonitor } = currentAssignment(ui);
  return [
    { monitor: topMonitor, number: resolveMonitorNumber(monitors, topMonitor), label: 'Top screen' },
    {
      monitor: bottomMonitor,
      number: resolveMonitorNumber(monitors, bottomMonitor, topMonitor),
      label: 'Bottom screen',
    },
  ] as const;
}
export function resolution({ physicalBounds: b }: WindowsMonitorInfo) {
  return b.width + ' × ' + b.height;
}

export function fixture(
  demoState: Board,
  resolvedTheme: 'light' | 'dark',
  defaults: ThorSettings,
): AppBootstrapPayload {
  const base: ThorSettings = {
    ...defaults,
    profiles: defaults.profiles.length ? defaults.profiles : [
      {
        id: 'profile:night-racing',
        name: 'Night racing',
        stream: {
          topBitrateMbps: 80,
          bottomBitrateMbps: 24,
          videoCodec: 'h265',
          operatingRateFps: 120,
          audioCodec: 'opus',
          gamepadUhid: true,
          turnScreenOff: false,
        },
        arrangement: {
          ...arrangementOf(defaults.display),
          mappingMode: 'manual',
          topMonitorId: '1',
          bottomMonitorId: '2',
        },
      },
      {
        id: 'profile:couch-rpg',
        name: 'Couch RPG',
        stream: {
          topBitrateMbps: 48,
          bottomBitrateMbps: 32,
          videoCodec: 'h264',
          operatingRateFps: 60,
          audioCodec: 'flac',
          gamepadUhid: true,
          turnScreenOff: false,
        },
        arrangement: arrangementOf(defaults.display),
      },
    ],
    devices: {
      'THOR-01A9F2': { nickname: 'Living Room Thor', preset: 'maximum-99m' },
      'THOR-02B7C4': { nickname: 'Backup Handheld', preset: 'balanced' },
    },
    onboardingCompleted: !demoState.startsWith('onboarding'),
    general: { ...defaults.general, autoDockOnConnect: true },
  };
  const active = demoState === 'active' || demoState === 'tray-active';
  const settings =
    active && !defaults.profiles.length
      ? applyPresetToSettings(base, 'profile:night-racing')
      : base;
  const monitors = [
    { x: 0, y: 0, width: 2560, height: 1440 },
    { x: 0, y: 1440, width: 1920, height: 1080 },
  ].map((bounds, i) => ({
    id: String(i + 1),
    label: 'Display ' + (i + 1),
    scaleFactor: 1,
    isPrimary: i === 0,
    dipBounds: bounds,
    physicalBounds: bounds,
  }));
  const recentLogs: LogEntry[] = [
    '09:14:02 Bundled tools verified (15 files)',
    '09:14:04 Ayn Thor connected (THOR-01A9F2)',
    '09:14:05 Secondary display ID 4 found',
    `09:14:06 Display 4 override at ${settings.display.bottomDensity} dpi`,
    '09:14:07 Top and bottom streams active',
    '09:28:31 Top screen: WARN: Device disconnected',
    '09:28:34 Session ended · Display 4 restored',
  ].map((line, id) => ({
    id,
    scope: 'engine',
    level: id === 5 ? 'warn' : 'info',
    timestamp: line.slice(0, 8),
    message: line.slice(9),
  }));
  // Without a time zone these are local times, so a capture reads the same on every PC.
  const recentSessions: SessionRecord[] = (
    [
      ['2026-12-19T09:14:07', 867_000, 'maximum-99m', 'Maximum 99M', 'Clean exit'],
      ['2026-12-18T21:40:12', 5_412_000, 'profile:night-racing', 'Night racing', 'Clean exit'],
      ['2026-12-18T20:05:51', 1_268_000, 'competitive-120', 'Competitive 120Hz', 'Recovered'],
      ['2026-12-17T19:22:30', 9_000, 'maximum-99m', 'Maximum 99M', 'Error'],
      ['2026-12-16T18:02:44', null, 'balanced', 'Balanced', 'Recovered'],
      ['2026-12-15T22:31:08', 3_725_000, 'balanced', 'Balanced', 'Clean exit'],
    ] as const
  ).map(([startedAt, durationMs, preset, presetLabel, outcome]) => ({
    sessionId: startedAt,
    startedAt,
    durationMs,
    preset,
    presetLabel,
    outcome,
  }));
  const toolHealth: ToolHealthReport = {
    ok: true,
    files: [],
    missingRequired: [],
    corruptFiles: [],
    warnings: [],
    virtualDesktopAvailable: true,
    paths: {
      adbPath: '',
      scrcpyPath: '',
      scrcpyServerPath: '',
      virtualDesktopPath: '',
      binDir: '',
    },
  };
  const device: DeviceInfo = { serial: 'THOR-01A9F2', status: 'device', isLikelyThor: true };
  const devices = [device];
  if (demoState === 'multi-device' || demoState === 'settings-devices' || demoState === 'tray-ready')
    devices.push({ ...device, serial: 'THOR-02B7C4' });
  let snapshot: EngineSnapshot = { state: 'Connecting', device, devices, toolHealth };
  if (demoState === 'waiting' || demoState === 'onboarding-2' || demoState === 'onboarding-1')
    snapshot = { state: 'WaitingForDevice', devices: [], toolHealth };
  if (demoState === 'unauthorized' || demoState === 'onboarding-3') {
    device.status = 'unauthorized';
    snapshot = { state: 'Unauthorized', device, devices: [device], toolHealth };
  }
  if (active)
    snapshot = {
      state: 'ActiveSession',
      toolHealth,
      session: {
        device,
        sessionId: 'demo',
        bottomDisplayId: 4,
        startedAtMs: 0,
        topPid: 1,
        bottomPid: 2,
        topAlive: true,
        bottomAlive: true,
        virtualDesktopActive: true,
        ...currentPreset(settings),
        monitorAssignment: resolveMonitorLayout(monitors, settings),
        health: {
          top: { warnings: 0, errors: 0 },
          bottom: { warnings: 0, errors: 0 },
          reconnects: 0,
        },
      },
    };
  if (demoState === 'error')
    snapshot = {
      state: 'Error',
      device,
      previousState: 'ActiveSession',
      toolHealth,
      error: {
        code: 'SCRCPY_CRASHED',
        recoverable: true,
        title: 'A display stream stopped unexpectedly',
        message:
          'ThorDDD closed both screens and restored your Ayn Thor’s display settings, so nothing was left out of place.',
        hint: 'Try a direct USB 3 port, or switch to the Balanced preset for a lighter stream.',
      },
    };
  return {
    isDemoMode: true,
    demoState,
    resolvedTheme,
    settings,
    snapshot,
    monitors,
    recentLogs,
    recentSessions,
    appVersion: '1.0.0',
  };
}
