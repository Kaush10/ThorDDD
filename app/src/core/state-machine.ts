import type {
  ActiveSessionContext,
  CleanupReason,
  CoreError,
  DeviceInfo,
  DockingStep,
  EngineSnapshot,
  EngineStateName,
  ErrorCode,
  MonitorAssignment,
  SessionHealth,
  SessionJournal,
  SessionPreset,
  ToolHealthReport,
} from './types';

const ALLOWED_TRANSITIONS: Readonly<Record<EngineStateName, readonly EngineStateName[]>> = {
  Idle: ['CheckingTools'],
  CheckingTools: ['WaitingForDevice', 'Error'],
  WaitingForDevice: ['Unauthorized', 'Connecting', 'CleaningUp', 'Error'],
  Unauthorized: ['Connecting', 'WaitingForDevice', 'CleaningUp', 'Error'],
  Connecting: ['Docking', 'WaitingForDevice', 'Unauthorized', 'CleaningUp', 'Error'],
  Docking: ['ActiveSession', 'CleaningUp'],
  ActiveSession: ['CleaningUp'],
  CleaningUp: ['Connecting', 'WaitingForDevice', 'Unauthorized', 'Error'],
  Error: ['CheckingTools', 'WaitingForDevice', 'Connecting', 'CleaningUp'],
};

/** While true, the device, quality and arrangement hold still under the live streams. */
export function locksSettings(state: EngineStateName): boolean {
  return state === 'Docking' || state === 'ActiveSession' || state === 'CleaningUp';
}

export function hasPendingStreams(journal?: SessionJournal | null): boolean {
  return !!(journal?.scrcpyPids.top || journal?.scrcpyPids.bottom);
}

/** A deferred desktop can be carried forward, a live stream or Android reset cannot. */
export function blocksDocking(journal?: SessionJournal | null): boolean {
  return !!journal?.pendingAndroidRestore || hasPendingStreams(journal);
}

export function sessionPreset(snapshot: EngineSnapshot): SessionPreset | undefined {
  if (snapshot.state === 'ActiveSession') {
    const { preset, presetLabel, stream, display, monitorAssignment } = snapshot.session;
    return { preset, presetLabel, stream, display, monitorAssignment };
  }
  if (snapshot.state === 'Docking' || snapshot.state === 'CleaningUp') return snapshot.launch;
}

export class InvalidTransitionError extends Error {
  readonly code: ErrorCode = 'INVALID_TRANSITION';
  readonly from: EngineStateName;
  readonly to: EngineStateName;
  readonly eventType?: string;

  constructor(from: EngineStateName, to: EngineStateName, eventType?: string) {
    const suffix = eventType ? ` via ${eventType}` : '';
    super(`Illegal state transition: ${from} -> ${to}${suffix}`);
    this.name = 'InvalidTransitionError';
    this.from = from;
    this.to = to;
    this.eventType = eventType;
  }
}

export class InvalidStateInvariantError extends Error {
  readonly code: ErrorCode = 'INVALID_TRANSITION';
  readonly invariant: string;

  constructor(invariant: string, message: string) {
    super(`State invariant violated (${invariant}): ${message}`);
    this.name = 'InvalidStateInvariantError';
    this.invariant = invariant;
  }
}

export function isTransitionAllowed(from: EngineStateName, to: EngineStateName): boolean {
  return Object.hasOwn(ALLOWED_TRANSITIONS, from) && ALLOWED_TRANSITIONS[from].includes(to);
}

function assertValidTransition(
  from: EngineStateName,
  to: EngineStateName,
  eventType?: string,
): void {
  if (!isTransitionAllowed(from, to)) {
    throw new InvalidTransitionError(from, to, eventType);
  }
}

function assertActiveSessionInvariants(
  session: ActiveSessionContext,
  journalDirty: boolean,
): void {
  if (!Number.isInteger(session.topPid) || session.topPid <= 0) {
    throw new InvalidStateInvariantError(
      'ACTIVE_SESSION_PIDS',
      `Invalid topPid: ${session.topPid}`,
    );
  }
  if (!Number.isInteger(session.bottomPid) || session.bottomPid <= 0) {
    throw new InvalidStateInvariantError(
      'ACTIVE_SESSION_PIDS',
      `Invalid bottomPid: ${session.bottomPid}`,
    );
  }
  if (!Number.isInteger(session.bottomDisplayId) || session.bottomDisplayId < 0) {
    throw new InvalidStateInvariantError(
      'ACTIVE_SESSION_DISPLAY_ID',
      `Invalid bottomDisplayId: ${session.bottomDisplayId}`,
    );
  }
  if (session.device.status !== 'device') {
    throw new InvalidStateInvariantError(
      'ACTIVE_SESSION_DEVICE',
      `Device ${session.device.serial} status must be 'device', received '${session.device.status}'`,
    );
  }
  if (!journalDirty) {
    throw new InvalidStateInvariantError(
      'JOURNAL_BEFORE_ACTIVE',
      'Session journal must be flushed with dirty=true before entering ActiveSession',
    );
  }
}

const cleanupSteps: Record<CleanupReason, string> = {
  'hotkey-stop': 'Stopping active dual-screen session…',
  'stream-exited': 'Closing remaining screen and restoring defaults…',
  'usb-disconnected': 'USB disconnected; cleaning up local session…',
  'app-quit': 'Cleaning up before exit…',
  'dock-rollback': 'Rolling back partial dock session…',
  'crash-recovery': 'Restoring Ayn Thor display defaults from interrupted session…',
  'emergency-restore': 'Restoring Ayn Thor display defaults…',
  'user-stop': 'Ending dual-screen session…',
};

type ReadyTarget =
  | { state: 'Connecting'; device: DeviceInfo; devices: DeviceInfo[]; pendingRecovery?: SessionJournal }
  | { state: 'WaitingForDevice'; devices: DeviceInfo[]; pendingRecovery?: SessionJournal };

export type StateMachineEvent =
  | { type: 'APP_START' }
  | { type: 'RECHECK_TOOLS' }
  | { type: 'TOOLS_OK'; toolHealth: ToolHealthReport; pendingRecovery?: SessionJournal }
  | { type: 'TOOLS_FAILED'; error: CoreError; toolHealth?: ToolHealthReport }
  | { type: 'DEVICE_UNAUTHORIZED'; device: DeviceInfo; devices: DeviceInfo[] }
  | {
      type: 'DEVICE_AUTHORIZED';
      device: DeviceInfo;
      devices: DeviceInfo[];
      pendingRecovery?: SessionJournal;
    }
  | { type: 'DEVICE_LOST'; devices: DeviceInfo[]; pendingRecovery?: SessionJournal }
  | {
      type: 'DEVICES_UPDATED';
      devices: DeviceInfo[];
      device?: DeviceInfo;
      pendingRecovery?: SessionJournal;
    }
  | { type: 'START_DOCK'; launch: SessionPreset; step?: DockingStep; progressPct?: number }
  | {
      type: 'DOCK_STEP_PROGRESS';
      step: DockingStep;
      progressPct: number;
      monitorAssignment?: MonitorAssignment;
    }
  | { type: 'DOCK_READY'; session: ActiveSessionContext; journalDirty: boolean }
  | { type: 'SESSION_HEALTH'; health: SessionHealth }
  | { type: 'STOP_SHORTCUT'; unavailable: boolean }
  | {
      type: 'STOP_SESSION';
      reason: CleanupReason;
      devices?: DeviceInfo[];
      deviceSerial?: string;
      toolHealth?: ToolHealthReport;
    }
  | { type: 'CLEANUP_STEP_PROGRESS'; step: string }
  | {
      type: 'CLEANUP_COMPLETE';
      target:
        | ReadyTarget
        | { state: 'Unauthorized'; device: DeviceInfo; devices: DeviceInfo[] }
        | { state: 'Error'; error: CoreError; device?: DeviceInfo };
    }
  | { type: 'POLL_FATAL'; error: CoreError }
  | { type: 'DISMISS_ERROR'; target: ReadyTarget };

function requireToolHealth(snapshot: EngineSnapshot, fallback?: ToolHealthReport): ToolHealthReport {
  if ('toolHealth' in snapshot && snapshot.toolHealth) {
    return snapshot.toolHealth;
  }
  if (fallback) {
    return fallback;
  }
  throw new InvalidStateInvariantError(
    'MISSING_TOOL_HEALTH',
    `ToolHealthReport is required to leave state ${snapshot.state}`,
  );
}

export function transitionSnapshot(
  current: EngineSnapshot,
  event: StateMachineEvent,
): EngineSnapshot {
  switch (event.type) {
    case 'APP_START':
    case 'RECHECK_TOOLS': {
      assertValidTransition(current.state, 'CheckingTools', event.type);
      return { state: 'CheckingTools' };
    }

    case 'TOOLS_OK': {
      assertValidTransition(current.state, 'WaitingForDevice', event.type);
      if (!event.toolHealth.ok) {
        throw new InvalidStateInvariantError(
          'TOOLS_HEALTH_REQUIRED',
          'Cannot emit TOOLS_OK when toolHealth.ok is false',
        );
      }
      return {
        state: 'WaitingForDevice',
        toolHealth: event.toolHealth,
        ...(event.pendingRecovery ? { pendingRecovery: event.pendingRecovery } : {}),
        devices: [],
      };
    }

    case 'TOOLS_FAILED': {
      assertValidTransition(current.state, 'Error', event.type);
      return {
        state: 'Error',
        ...(event.toolHealth ? { toolHealth: event.toolHealth } : {}),
        error: event.error,
        previousState: current.state,
      };
    }

    case 'DEVICE_UNAUTHORIZED': {
      assertValidTransition(current.state, 'Unauthorized', event.type);
      const toolHealth = requireToolHealth(current);
      return {
        state: 'Unauthorized',
        toolHealth,
        device: event.device,
        devices: event.devices,
      };
    }

    case 'DEVICE_AUTHORIZED': {
      assertValidTransition(current.state, 'Connecting', event.type);
      if (event.device.status !== 'device') {
        throw new InvalidStateInvariantError(
          'AUTHORIZED_DEVICE_STATUS',
          `DEVICE_AUTHORIZED requires status='device', got '${event.device.status}'`,
        );
      }
      const toolHealth = requireToolHealth(current);
      return {
        state: 'Connecting',
        toolHealth,
        device: event.device,
        devices: event.devices,
        ...(event.pendingRecovery ? { pendingRecovery: event.pendingRecovery } : {}),
      };
    }

    case 'DEVICE_LOST': {
      assertValidTransition(current.state, 'WaitingForDevice', event.type);
      const toolHealth = requireToolHealth(current);
      return {
        state: 'WaitingForDevice',
        toolHealth,
        devices: event.devices,
        ...(event.pendingRecovery ? { pendingRecovery: event.pendingRecovery } : {}),
      };
    }

    case 'DEVICES_UPDATED': {
      if (current.state === 'WaitingForDevice') {
        return {
          ...current,
          devices: event.devices,
          ...(event.pendingRecovery !== undefined
            ? { pendingRecovery: event.pendingRecovery }
            : {}),
        };
      }
      if (current.state === 'Unauthorized') {
        return {
          ...current,
          device: event.device ?? current.device,
          devices: event.devices,
        };
      }
      if (current.state === 'Connecting') {
        return {
          ...current,
          device: event.device ?? current.device,
          devices: event.devices,
          ...(event.pendingRecovery !== undefined
            ? { pendingRecovery: event.pendingRecovery }
            : {}),
        };
      }
      throw new InvalidTransitionError(current.state, current.state, event.type);
    }

    case 'START_DOCK': {
      assertValidTransition(current.state, 'Docking', event.type);
      if (current.state !== 'Connecting') {
        throw new InvalidTransitionError(current.state, 'Docking', event.type);
      }
      if (blocksDocking(current.pendingRecovery)) {
        throw new InvalidStateInvariantError(
          'PENDING_RECOVERY_GUARD',
          'Cannot start docking until the prior streams and Android settings are restored',
        );
      }
      const initialProgressPct =
        typeof event.progressPct === 'number' && Number.isFinite(event.progressPct)
          ? Math.max(0, Math.min(100, event.progressPct))
          : 0;
      return {
        state: 'Docking',
        launch: event.launch,
        toolHealth: current.toolHealth,
        device: current.device,
        devices: current.devices,
        step: event.step ?? 'writing-journal',
        progressPct: initialProgressPct,
      };
    }

    case 'DOCK_STEP_PROGRESS': {
      if (current.state !== 'Docking') {
        throw new InvalidTransitionError(current.state, 'Docking', event.type);
      }
      const nextProgressPct = Number.isFinite(event.progressPct)
        ? Math.max(0, Math.min(100, event.progressPct))
        : current.progressPct;
      return {
        ...current,
        step: event.step,
        ...(event.monitorAssignment && {
          launch: { ...current.launch, monitorAssignment: event.monitorAssignment },
        }),
        progressPct: nextProgressPct,
      };
    }

    case 'DOCK_READY': {
      assertValidTransition(current.state, 'ActiveSession', event.type);
      assertActiveSessionInvariants(event.session, event.journalDirty);
      const toolHealth = requireToolHealth(current);
      return {
        state: 'ActiveSession',
        toolHealth,
        session: event.session,
      };
    }

    case 'SESSION_HEALTH': {
      if (current.state !== 'ActiveSession') {
        throw new InvalidTransitionError(current.state, 'ActiveSession', event.type);
      }
      return { ...current, session: { ...current.session, health: event.health } };
    }

    case 'STOP_SHORTCUT': {
      if (current.state !== 'ActiveSession') {
        throw new InvalidTransitionError(current.state, 'ActiveSession', event.type);
      }
      return {
        ...current,
        session: { ...current.session, stopShortcutUnavailable: event.unavailable },
      };
    }

    case 'STOP_SESSION': {
      const { reason } = event;
      assertValidTransition(current.state, 'CleaningUp', event.type);
      if (reason === 'crash-recovery') {
        if (current.state !== 'Connecting') {
          throw new InvalidTransitionError(current.state, 'CleaningUp', event.type);
        }
        if (!current.pendingRecovery?.dirty) {
          throw new InvalidStateInvariantError(
            'CRASH_RECOVERY_GUARD',
            'Crash recovery requires a dirty journal',
          );
        }
      } else if (
        reason !== 'emergency-restore' &&
        current.state !== 'Docking' &&
        (current.state !== 'ActiveSession' || reason === 'dock-rollback')
      ) {
        throw new InvalidTransitionError(current.state, 'CleaningUp', event.type);
      }

      const device = current.state === 'ActiveSession'
        ? current.session.device
        : 'device' in current ? current.device : undefined;
      const deviceSerial = event.deviceSerial ?? device?.serial;
      return {
        state: 'CleaningUp',
        launch: sessionPreset(current),
        toolHealth: requireToolHealth(current, event.toolHealth),
        reason,
        ...(deviceSerial ? { deviceSerial } : {}),
        ...(reason === 'usb-disconnected'
          ? { devices: event.devices ?? [], disconnectedDevice: device }
          : { devices: 'devices' in current ? current.devices : device ? [device] : [] }),
        step: cleanupSteps[reason],
      };
    }

    case 'CLEANUP_STEP_PROGRESS': {
      if (current.state !== 'CleaningUp') {
        throw new InvalidTransitionError(current.state, 'CleaningUp', event.type);
      }
      return {
        ...current,
        step: event.step,
      };
    }

    case 'CLEANUP_COMPLETE': {
      if (current.state !== 'CleaningUp') {
        throw new InvalidTransitionError(current.state, event.target.state, event.type);
      }
      assertValidTransition(current.state, event.target.state, event.type);
      const { toolHealth } = current;
      return event.target.state === 'Error'
        ? { ...event.target, toolHealth, previousState: current.state }
        : { ...event.target, toolHealth };
    }

    case 'POLL_FATAL': {
      assertValidTransition(current.state, 'Error', event.type);
      const toolHealth = 'toolHealth' in current ? current.toolHealth : undefined;
      return {
        state: 'Error',
        ...('device' in current && { device: current.device }),
        ...(toolHealth ? { toolHealth } : {}),
        error: event.error,
        previousState: current.state,
      };
    }

    case 'DISMISS_ERROR': {
      if (current.state !== 'Error') {
        throw new InvalidTransitionError(current.state, event.target.state, event.type);
      }
      assertValidTransition(current.state, event.target.state, event.type);
      if (!current.toolHealth?.ok) {
        throw new InvalidStateInvariantError(
          'DISMISS_REQUIRES_HEALTHY_TOOLS',
          'Cannot dismiss error while bundled tools are missing or corrupt',
        );
      }
      return { ...event.target, toolHealth: current.toolHealth };
    }
  }
}

export function createCoreError(
  code: ErrorCode,
  overrides?: Partial<Omit<CoreError, 'code'>>,
): CoreError {
  const templates: Record<ErrorCode, Omit<CoreError, 'code'>> = {
    STORAGE_FAILED: {
      title: 'Could not load settings or recovery data',
      message: 'ThorDDD paused startup to protect your saved settings and session.',
      hint: 'Check file access, then click Try Again in Companion before restoring display defaults.',
      recoverable: true,
    },
    TOOLS_MISSING: {
      title: 'Some bundled components are missing',
      message:
        "ThorDDD couldn't find all required files in its runtime folder. Reinstall ThorDDD or restore the files if antivirus quarantined them.",
      hint: 'Check Diagnostics to see which runtime files are missing.',
      recoverable: true,
    },
    TOOLS_CORRUPT: {
      title: 'Some bundled components appear damaged',
      message:
        'One or more required runtime files failed integrity checks. Reinstall ThorDDD to restore clean copies.',
      hint: 'Check Diagnostics for affected file names.',
      recoverable: true,
    },
    ADB_SERVER_FAILED: {
      title: "USB connection service didn't respond",
      message:
        'Another tool may be using ADB on this PC. Close any open terminal or emulator windows and try again.',
      hint: 'Verify no conflicting adb.exe process is holding port 5037.',
      recoverable: true,
    },
    DEVICE_DISCONNECTED: {
      title: 'Ayn Thor disconnected',
      message: 'The USB connection dropped while configuring the handheld.',
      hint: 'Reconnect with a direct USB 3.0 cable and try again.',
      recoverable: true,
    },
    DISPLAY_OVERRIDE_FAILED: {
      title: "Couldn't configure the lower display",
      message:
        "Your Ayn Thor didn't accept the lower screen resolution change. Make sure the handheld is unlocked and try again.",
      hint: 'You can also run Restore Thor Display Defaults in Diagnostics.',
      recoverable: true,
    },
    SCRCPY_LAUNCH_FAILED: {
      title: 'A display stream failed to start',
      message:
        "ThorDDD closed both screens and restored your Ayn Thor's display settings so nothing was left out of place.",
      hint: 'Try reconnecting with a direct USB 3.0 port or switching to the Balanced quality preset.',
      recoverable: true,
    },
    SCRCPY_CRASHED: {
      title: 'A display stream stopped unexpectedly',
      message:
        "ThorDDD closed both screens and restored your Ayn Thor's display settings so nothing was left out of place.",
      hint: 'Try reconnecting with a direct USB 3.0 port or switching to the Balanced quality preset.',
      recoverable: true,
    },
    INVALID_TRANSITION: {
      title: 'Unexpected session state transition',
      message: 'ThorDDD blocked an invalid internal state transition to protect your session.',
      hint: 'Dismiss this notice or restart the session cleanly.',
      recoverable: true,
    },
  };

  return {
    code,
    ...templates[code],
    ...overrides,
  };
}
