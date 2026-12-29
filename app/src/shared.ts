import type {
  AppBootstrapPayload,
  DeepPartial,
  DevicePreference,
  EngineSnapshot,
  LogEntry,
  PresetId,
  ProfileId,
  SessionRecord,
  ThorSettings,
  WindowsMonitorInfo,
} from './core/types';
export const states = [
  'onboarding-1',
  'onboarding-2',
  'onboarding-3',
  'waiting',
  'unauthorized',
  'ready',
  'multi-device',
  'active',
  'error',
  'settings',
  'settings-video',
  'settings-profiles',
  'settings-devices',
  'settings-general',
  'diagnostics',
  'tray-active',
  'tray-ready',
] as const;
export type Board = (typeof states)[number];
export function parseBoard(value: string | null): Board {
  const board = states.find((s) => s === value);
  if (!board) throw Error('Unknown demo state');
  return board;
}
export type Patch = DeepPartial<Pick<ThorSettings, 'general' | 'display' | 'stream'>>;
/** What a chosen backup would change. The summary is empty when it matches the current settings. */
export type BackupPreview = { file: string; summary: string };
export type Commands = {
  getInitialState: () => Promise<AppBootstrapPayload>;
  startDock: (serial: string) => Promise<void>;
  stopSession: () => Promise<void>;
  retryCleanup: () => Promise<void>;
  /** Resolves to whether an Ayn Thor took its display defaults back. */
  emergencyRestore: (target: string) => Promise<boolean>;
  recheckTools: () => Promise<void>;
  pollDevicesOnce: () => Promise<void>;
  dismissError: () => Promise<void>;
  selectDevice: (serial: string) => Promise<void>;
  updateSettings: (patch: Patch) => Promise<ThorSettings>;
  applyPreset: (preset: PresetId) => Promise<ThorSettings>;
  /** Saves the current quality and arrangement. An existing profile with this name is replaced. */
  saveProfile: (name: string) => Promise<ThorSettings>;
  /** Adds a profile with this preset's values. The setup in use stays as it is. */
  duplicatePreset: (preset: PresetId) => Promise<ThorSettings>;
  renameProfile: (id: ProfileId, name: string) => Promise<ThorSettings>;
  deleteProfile: (id: ProfileId) => Promise<ThorSettings>;
  /** Null clears a choice. A field left out keeps what is saved. */
  updateDevice: (serial: string, patch: Partial<DevicePreference>) => Promise<ThorSettings>;
  completeOnboarding: () => Promise<void>;
  reopenOnboarding: () => Promise<void>;
  copyDiagnostics: () => Promise<string>;
  /** Resolves to the saved file's name, or null when the user cancels. */
  exportDiagnostics: () => Promise<string | null>;
  /** The saved file's name, a size error, or null when the user cancels. */
  exportSettings: () => Promise<string | { error: string } | null>;
  /** Asks for a backup and checks it. Nothing changes until `restoreSettings`. */
  importSettings: () => Promise<BackupPreview | { error: string } | null>;
  /** Applies the backup from the last `importSettings`, once. */
  restoreSettings: () => Promise<ThorSettings>;
  resetSettings: () => Promise<ThorSettings>;
  /** Forgets the finished sessions. One still running is kept. */
  clearSessionHistory: () => Promise<void>;
  openExternalHelp: (topic: 'usb-debugging') => Promise<void>;
};
export interface Events {
  onStateChange: EngineSnapshot;
  onLogsAppend: LogEntry[];
  onSessionsChange: SessionRecord[];
  onDisplaysChanged: WindowsMonitorInfo[];
  onSettingsChange: ThorSettings;
  onThemeChange: 'dark' | 'light';
  /** The tray asks the window to show Preferences. */
  onOpenPreferences: null;
}
export type Bridge = Commands & {
  [K in keyof Events]: (listener: (data: Events[K]) => void) => () => void;
};
declare global {
  interface Window {
    thorddd: Bridge;
  }
}
export function elapsed(start: number, now = Date.now()) {
  const delta = now - start;
  if (!Number.isFinite(start) || !Number.isFinite(now) || !Number.isFinite(delta)) {
    return '00:00:00';
  }
  const seconds = Math.max(0, Math.floor(delta / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}
