export type EngineStateName =
  | 'Idle'
  | 'CheckingTools'
  | 'WaitingForDevice'
  | 'Unauthorized'
  | 'Connecting'
  | 'Docking'
  | 'ActiveSession'
  | 'CleaningUp'
  | 'Error';

export type AdbDeviceStatus =
  | 'device'
  | 'unauthorized'
  | 'offline'
  | 'authorizing'
  | 'recovery'
  | 'unknown';

export interface DeviceInfo {
  serial: string;
  status: AdbDeviceStatus;
  product?: string;
  model?: string;
  device?: string;
  transportId?: string;
  isLikelyThor: boolean;
}

export interface AndroidDisplayInfo {
  id: number;
  name: string;
  type: 'INTERNAL' | 'EXTERNAL' | 'VIRTUAL' | 'UNKNOWN';
  width: number;
  height: number;
  densityDpi?: number;
  isDefault: boolean;
  source: 'dumpsys' | 'scrcpy-list' | 'override' | 'fallback';
}

export interface RectBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowsMonitorInfo {
  id: string;
  label: string;
  isPrimary: boolean;
  scaleFactor: number;
  dipBounds: RectBounds;
  physicalBounds: RectBounds;
}

export type ScreenRole = 'top' | 'bottom';

export interface MonitorAssignment {
  mode: 'dual-auto' | 'dual-manual' | 'single-windowed' | 'single-fullscreen';
  topMonitor: WindowsMonitorInfo;
  bottomMonitor: WindowsMonitorInfo;
  topWindowOrigin: { x: number; y: number };
  bottomWindowOrigin: { x: number; y: number };
  fullscreen: boolean;
  warning?: string;
}

export type QualityPresetId = 'balanced' | 'competitive-120' | 'maximum-99m' | 'custom';
export type VideoCodec = 'h264' | 'h265';
export const AUDIO_CODECS = ['raw', 'opus', 'aac', 'flac', 'none'] as const;
export type AudioCodec = (typeof AUDIO_CODECS)[number];
/** Auto fills each monitor when the screens have one each, and opens windows when they share one. */
export const WINDOW_MODES = ['auto', 'fullscreen', 'windowed'] as const;
export type WindowMode = (typeof WINDOW_MODES)[number];
export type ThemePreference = 'system' | 'light' | 'dark';

export interface ThorSettings {
  schemaVersion: 1;
  onboardingCompleted: boolean;
  preset: PresetId;
  profiles: UserProfile[];
  /** Keyed by ADB serial. */
  devices: Record<string, DevicePreference>;
  display: {
    mappingMode: 'auto' | 'manual';
    topMonitorId: string | null;
    bottomMonitorId: string | null;
    manualBottomWindowY: number;
    useManualCoordinates: boolean;
    windowMode: WindowMode;
    /** Applies only while the streams open in windows. */
    alwaysOnTop: boolean;
    bottomDisplayIdMode: 'auto' | 'manual';
    bottomDisplayIdOverride: number;
    bottomWidth: number;
    bottomHeight: number;
    bottomDensity: number;
  };
  stream: {
    topBitrateMbps: number;
    bottomBitrateMbps: number;
    videoCodec: VideoCodec;
    operatingRateFps: 60 | 120;
    audioCodec: AudioCodec;
    gamepadUhid: boolean;
    /** Turns the handheld's own panels off while both screens stream. */
    turnScreenOff: boolean;
    useVirtualDesktop: boolean;
  };
  general: {
    autoDockOnConnect: boolean;
    minimizeToTrayOnClose: boolean;
    launchAtLogin: boolean;
    /** Opens in the tray, once setup is complete. */
    startMinimized: boolean;
    theme: ThemePreference;
    globalStopShortcut: string;
  };
  migration: {
    legacyConfigImported: boolean;
    legacyConfigImportedAt?: string;
  };
}

/** The stream values a preset sets. The virtual desktop choice is separate from quality. */
export type PresetStream = Omit<ThorSettings['stream'], 'useVirtualDesktop'>;

/** Which Windows monitor each Thor screen opens on, and how it sits there. */
export type Arrangement = Pick<
  ThorSettings['display'],
  | 'mappingMode'
  | 'topMonitorId'
  | 'bottomMonitorId'
  | 'useManualCoordinates'
  | 'manualBottomWindowY'
  | 'windowMode'
  | 'alwaysOnTop'
>;

export type ProfileId = `profile:${string}`;
export type PresetId = QualityPresetId | ProfileId;

export interface UserProfile {
  id: ProfileId;
  name: string;
  stream: PresetStream;
  arrangement: Arrangement;
}

/** What the user chose for one handheld. Null means they have not chosen. */
export interface DevicePreference {
  nickname: string | null;
  /** Selected when the device becomes ready. A deleted profile stands for the default preset. */
  preset: PresetId | null;
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends Record<string, unknown> ? DeepPartial<T[K]> : T[K];
};

export interface SessionJournal {
  schemaVersion: 1;
  sessionId: string;
  dirty: boolean;
  pendingAndroidRestore: boolean;
  pendingDesktopCleanup: boolean;
  deviceSerial: string;
  bottomDisplayId: number;
  originalStayOnValue: number;
  appliedOverrides: {
    width: number;
    height: number;
    density: number;
  };
  scrcpyPids: {
    top?: number;
    bottom?: number;
  };
  virtualDesktop: {
    enabled: boolean;
    createdName?: string;
    originalIndex?: number;
  };
  createdAt: string;
  updatedAt: string;
}

export type ErrorCode =
  | 'STORAGE_FAILED'
  | 'TOOLS_MISSING'
  | 'TOOLS_CORRUPT'
  | 'ADB_SERVER_FAILED'
  | 'DEVICE_DISCONNECTED'
  | 'DISPLAY_OVERRIDE_FAILED'
  | 'SCRCPY_LAUNCH_FAILED'
  | 'SCRCPY_CRASHED'
  | 'INVALID_TRANSITION';

export interface CoreError {
  code: ErrorCode;
  title: string;
  message: string;
  hint: string;
  recoverable: boolean;
  details?: string;
}

/** Problems one scrcpy process has reported on stderr since it launched. */
export interface StreamIssues {
  warnings: number;
  errors: number;
}

export interface SessionHealth {
  top: StreamIssues;
  bottom: StreamIssues;
  /** Unplanned drops this device came back from since the last deliberate stop. */
  reconnects: number;
}

/** Captured before docking so a pending settings write cannot relabel the session. */
export interface SessionPreset {
  preset: PresetId;
  presetLabel: string;
  stream: ThorSettings['stream'];
  display: ThorSettings['display'];
  monitorAssignment?: MonitorAssignment;
}

export const SESSION_OUTCOMES = ['Clean exit', 'Recovered', 'Error'] as const;
export type SessionOutcome = (typeof SESSION_OUTCOMES)[number];

/** One dock run, kept after it ends. It never names the device. */
export interface SessionRecord extends Pick<SessionPreset, 'preset' | 'presetLabel'> {
  sessionId: string;
  startedAt: string;
  /** Null when ThorDDD stopped before the session did. */
  durationMs: number | null;
  outcome: SessionOutcome;
}

export interface ActiveSessionContext extends SessionPreset {
  sessionId: string;
  device: DeviceInfo;
  bottomDisplayId: number;
  startedAtMs: number;
  topPid: number;
  bottomPid: number;
  topAlive: boolean;
  bottomAlive: boolean;
  virtualDesktopActive: boolean;
  monitorAssignment: MonitorAssignment;
  health: SessionHealth;
  /** Windows refused the global stop shortcut, usually because another app holds it. */
  stopShortcutUnavailable?: boolean;
}

export interface ToolFileCheck {
  filename: string;
  path: string;
  category: 'executable' | 'dll' | 'asset' | 'license';
  required: boolean;
  exists: boolean;
  sizeBytes: number;
  readError?: string;
  sha256Match?: boolean;
}

export interface BundledToolPaths {
  binDir: string;
  adbPath: string;
  scrcpyPath: string;
  scrcpyServerPath: string;
  virtualDesktopPath: string;
}

export interface ToolHealthReport {
  ok: boolean;
  paths: BundledToolPaths;
  virtualDesktopAvailable: boolean;
  missingRequired: string[];
  corruptFiles: string[];
  warnings: string[];
  files: ToolFileCheck[];
}

export type LogLevel = 'info' | 'warn' | 'error';

export type LogScope =
  | 'engine'
  | 'adb'
  | 'scrcpy'
  | 'vd'
  | 'monitor'
  | 'journal'
  | 'settings';

export interface LogEntry {
  id: number;
  timestamp: string;
  level: LogLevel;
  scope: LogScope;
  message: string;
  meta?: Record<string, string | number | boolean>;
}

export interface AppBootstrapPayload {
  appVersion: string;
  isDemoMode: boolean;
  demoState?: string;
  resolvedTheme: 'light' | 'dark';
  snapshot: EngineSnapshot;
  settings: ThorSettings;
  monitors: WindowsMonitorInfo[];
  recentLogs: LogEntry[];
  /** Newest first. */
  recentSessions: SessionRecord[];
}

export type DockingStep =
  | 'writing-journal'
  | 'resetting-preflight'
  | 'waking-device'
  | 'discovering-display'
  | 'applying-display-overrides'
  | 'creating-virtual-desktop'
  | 'launching-top-screen'
  | 'launching-bottom-screen'
  | 'refreshing-input';

export type CleanupReason =
  | 'user-stop'
  | 'hotkey-stop'
  | 'usb-disconnected'
  | 'stream-exited'
  | 'dock-rollback'
  | 'crash-recovery'
  | 'emergency-restore'
  | 'app-quit';

export type EngineSnapshot =
  | { state: 'Idle'; toolHealth?: ToolHealthReport; pendingRecovery?: SessionJournal }
  | { state: 'CheckingTools' }
  | {
      state: 'WaitingForDevice';
      toolHealth: ToolHealthReport;
      pendingRecovery?: SessionJournal;
      devices: DeviceInfo[];
    }
  | {
      state: 'Unauthorized';
      toolHealth: ToolHealthReport;
      device: DeviceInfo;
      devices: DeviceInfo[];
    }
  | {
      state: 'Connecting';
      toolHealth: ToolHealthReport;
      device: DeviceInfo;
      devices: DeviceInfo[];
      pendingRecovery?: SessionJournal;
    }
  | {
      state: 'Docking';
      launch: SessionPreset;
      toolHealth: ToolHealthReport;
      device: DeviceInfo;
      devices: DeviceInfo[];
      step: DockingStep;
      progressPct: number;
    }
  | {
      state: 'ActiveSession';
      toolHealth: ToolHealthReport;
      session: ActiveSessionContext;
    }
  | {
      state: 'CleaningUp';
      launch?: SessionPreset;
      toolHealth: ToolHealthReport;
      reason: CleanupReason;
      deviceSerial?: string;
      /** Retain the session name separately when the USB poll loses the device. */
      disconnectedDevice?: DeviceInfo;
      devices: DeviceInfo[];
      step: string;
    }
  | {
      state: 'Error';
      toolHealth?: ToolHealthReport;
      error: CoreError;
      previousState: EngineStateName;
      device?: DeviceInfo;
    };

export interface RecoveryNotice {
  kind: 'restored-after-crash' | 'pending-usb-restore' | 'emergency-restored';
  message: string;
  timestamp: string;
}
