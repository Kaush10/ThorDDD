import type {
  AppBootstrapPayload,
  EngineSnapshot,
  ThorSettings,
  LogEntry,
  WindowsMonitorInfo,
  ToolHealthReport,
  DeviceInfo,
} from '../core/types';
import { resolveMonitorLayout } from '../core/monitor-layout';
import { QUALITY_PRESETS } from '../core/presets';
import type { Board, Patch } from '../shared';

export const audio = { raw: 'Raw PCM', opus: 'Opus', aac: 'AAC', flac: 'FLAC', none: 'Off' };
export const presets = QUALITY_PRESETS.map((p) => p.label);
export const presetId = (name: string) => QUALITY_PRESETS.find((p) => p.label === name)!.id;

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
export type UI = AppBootstrapPayload & {
  board: Board;
  go: (board: Board) => void;
  update: (patch: Patch) => void;
  preset: (name: string) => void;
};
export function targets({ monitors, settings }: UI) {
  const { topMonitor, bottomMonitor } = resolveMonitorLayout(monitors, settings);
  return [topMonitor, bottomMonitor] as const;
}
export function resolution({ physicalBounds: b }: WindowsMonitorInfo) {
  return b.width + ' × ' + b.height;
}

export function fixture(
  demoState: Board,
  resolvedTheme: 'light' | 'dark',
  defaults: ThorSettings,
): AppBootstrapPayload {
  const settings = {
    ...defaults,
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
    '09:14:06 Display 4 set to 720×1920 @ 200dpi',
    '09:14:07 Top and bottom streams active',
    '09:21:40 Bottom stream dropped 3 frames',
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
        effectiveBitrates: { topMbps: 99, bottomMbps: 48 },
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
