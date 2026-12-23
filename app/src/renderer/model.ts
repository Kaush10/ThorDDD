import type {
  AppBootstrapPayload,
  Arrangement,
  AudioCodec,
  EngineSnapshot,
  ThorSettings,
  LogEntry,
  PresetId,
  PresetStream,
  ProfileId,
  SessionJournal,
  ThemePreference,
  WindowsMonitorInfo,
  ToolHealthReport,
  DeviceInfo,
  UserProfile,
} from '../core/types';
import { resolveMonitorLayout } from '../core/monitor-layout';
import { arrangementOf, presetChoices, QUALITY_PRESETS } from '../core/presets';
import type { Board, Bridge, Patch } from '../shared';

export const audio = { raw: 'Raw PCM', opus: 'Opus', aac: 'AAC', flac: 'FLAC', none: 'Off' };
export const presets = QUALITY_PRESETS.map((p) => p.label);
export const presetId = (name: string, profiles: readonly UserProfile[] = []): PresetId =>
  presetChoices(profiles).find((p) => p.label === name)?.id ?? 'balanced';
export { resolvePresetLabel } from '../core/presets';

export const codecLabel = ({ videoCodec }: Pick<PresetStream, 'videoCodec'>) =>
  videoCodec === 'h264' ? 'H.264' : 'H.265';

export function describeStream(stream: PresetStream): string {
  const { topBitrateMbps, bottomBitrateMbps, operatingRateFps } = stream;
  return `Top ${topBitrateMbps} Mbps, bottom ${bottomBitrateMbps} Mbps, ${codecLabel(stream)} at ${operatingRateFps} Hz`;
}

export function describeArrangement(
  arrangement: Arrangement,
  monitors: readonly WindowsMonitorInfo[],
): string {
  if (arrangement.useManualCoordinates) return 'Fixed window position';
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
  fallbackIndex: number,
): number {
  const idx = monitors.findIndex((item) => item.id === monitor.id);
  return idx >= 0 ? idx + 1 : fallbackIndex + 1;
}

export function isScrcpyBrokenFile(filename: string): boolean {
  return !/^adb/i.test(filename) && !/virtualdesktop/i.test(filename);
}

export function formatLogTimestamp(timestamp: string, isDemoMode: boolean): string {
  if (isDemoMode) return timestamp;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? new Date(parsed).toTimeString().slice(0, 8) : timestamp;
}

export function recoveryBannerKey(
  recovery: SessionJournal | null | undefined,
  demo: boolean,
): string | null {
  if (demo) return 'demo';
  if (!recovery?.pendingAndroidRestore) return null;
  return `${recovery.sessionId}:${recovery.deviceSerial}`;
}

export function safeCall(fn: () => unknown): void {
  try {
    void Promise.resolve(fn()).catch(() => {});
  } catch {
    // Ignore synchronous bridge invocation failures in renderer event handlers.
  }
}

export function mergeLogEntries(
  base: readonly LogEntry[],
  incoming: readonly LogEntry[],
  limit = 1000,
): LogEntry[] {
  if (incoming.length === 0) return base.slice(-limit);
  const seen = new Set(base.map((entry) => entry.id));
  const merged = base.slice();
  for (const entry of incoming) {
    if (!seen.has(entry.id)) {
      seen.add(entry.id);
      merged.push(entry);
    }
  }
  return merged.slice(-limit);
}

export function subscribeToBridge(
  api: Bridge | undefined,
  set: (updater: (prev: AppBootstrapPayload) => AppBootstrapPayload) => void,
): () => void {
  if (!api) return () => {};
  let cancelled = false;
  let reconciling = true;
  const liveFields = new Set<'snapshot' | 'settings' | 'resolvedTheme' | 'monitors'>();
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
    api.onLogsAppend((logs) => {
      if (cancelled) return;
      if (reconciling) bufferedLogs.push(...logs);
      set((d) => ({ ...d, recentLogs: mergeLogEntries(d.recentLogs, logs) }));
    }),
  ];
  // Reconcile any events between bootstrap and subscription without clobbering newer live IPC events.
  void Promise.resolve()
    .then(() => api.getInitialState())
    .then((reconciled) => {
      reconciling = false;
      if (cancelled) return;
      const pendingLogs = bufferedLogs.splice(0);
      set((current) => ({
        ...reconciled,
        snapshot: liveFields.has('snapshot') ? current.snapshot : reconciled.snapshot,
        settings: liveFields.has('settings') ? current.settings : reconciled.settings,
        resolvedTheme: liveFields.has('resolvedTheme')
          ? current.resolvedTheme
          : reconciled.resolvedTheme,
        monitors: liveFields.has('monitors') ? current.monitors : reconciled.monitors,
        recentLogs: mergeLogEntries(reconciled.recentLogs, pendingLogs),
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
  if (inFlight.current || !api) return;
  inFlight.current = true;
  try {
    const error = snapshot.state === 'Error' ? snapshot.error : null;
    if (
      snapshot.state === 'Error' &&
      (!snapshot.toolHealth?.ok || error?.code === 'ADB_SERVER_FAILED')
    ) {
      await api.recheckTools();
      return;
    }
    await api.dismissError();
    if (error?.code === 'SCRCPY_CRASHED' || error?.code === 'SCRCPY_LAUNCH_FAILED') {
      await api.startDock();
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
/**
 * The ready board's dock choice, present only when Start could dock one of several authorized
 * devices. `switchingTo` is a pick the engine has not confirmed yet. It is shown only while
 * that device is still connected.
 */
export function dockChoice(
  snapshot: EngineSnapshot,
  autoDock: boolean,
  switchingTo: string | null,
): { options: { serial: string; name: string }[]; selected: string } | null {
  if (snapshot.state !== 'Connecting' || autoDock) return null;
  const options = snapshot.devices
    .filter((d) => d.status === 'device')
    .map(({ serial, model, isLikelyThor }) => ({
      serial,
      name: model?.replaceAll('_', ' ') ?? (isLikelyThor ? 'Ayn Thor' : 'Android device'),
    }));
  if (options.length < 2) return null;
  const picked = options.find((o) => o.serial === switchingTo);
  return { options, selected: picked?.serial ?? snapshot.device.serial };
}
export type UI = AppBootstrapPayload & {
  board: Board;
  go: (board: Board) => void;
  update: (patch: Patch) => void;
  preset: (name: string) => void;
  profile: {
    save: (name: string) => void;
    rename: (id: ProfileId, name: string) => void;
    remove: (id: ProfileId) => void;
  };
};
export function targets({ monitors, settings, snapshot }: UI) {
  const { topMonitor, bottomMonitor } =
    snapshot.state === 'ActiveSession'
      ? snapshot.session.monitorAssignment
      : resolveMonitorLayout(monitors, settings);
  const shared = topMonitor.id === bottomMonitor.id;
  return [
    { monitor: topMonitor, number: resolveMonitorNumber(monitors, topMonitor, 0), label: 'Top screen' },
    {
      monitor: bottomMonitor,
      number: resolveMonitorNumber(monitors, bottomMonitor, shared ? 0 : 1),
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
  const settings: ThorSettings = {
    ...defaults,
    profiles: [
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
        },
        arrangement: arrangementOf(defaults.display),
      },
    ],
    onboardingCompleted: !demoState.startsWith('onboarding'),
    general: { ...defaults.general, autoDockOnConnect: true },
  };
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
  const toolHealth: ToolHealthReport = {
    ok: true,
    files: [],
    missingRequired: [],
    corruptFiles: [],
    warnings: [],
    virtualDesktopAvailable: true,
    paths: { adbPath: '', scrcpyPath: '', scrcpyServerPath: '', virtualDesktopPath: '', binDir: '' },
  };
  const device: DeviceInfo = { serial: 'THOR-01A9F2', status: 'device', isLikelyThor: true };
  let snapshot: EngineSnapshot = { state: 'Connecting', device, devices: [device], toolHealth };
  if (demoState === 'waiting' || demoState === 'onboarding-2' || demoState === 'onboarding-1')
    snapshot = { state: 'WaitingForDevice', devices: [], toolHealth };
  if (demoState === 'unauthorized' || demoState === 'onboarding-3') {
    device.status = 'unauthorized';
    snapshot = { state: 'Unauthorized', device, devices: [device], toolHealth };
  }
  if (demoState === 'active' || demoState === 'tray-active')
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
        monitorAssignment: resolveMonitorLayout(monitors, settings),
        presetLabel: 'Maximum 99M',
        stream: settings.stream,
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
    appVersion: '1.0.0',
  };
}
