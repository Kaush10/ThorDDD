import { currentAssignment } from './monitor-layout';
import { sessionPreset } from './state-machine';
import type { EngineSnapshot, ThorSettings, ToolHealthReport, WindowsMonitorInfo } from './types';

/**
 * `note` still allows a session, with a limit. `blocked` does not. `unknown` means ThorDDD has not
 * looked, or has stopped looking.
 */
export interface ReadinessCheck {
  label: string;
  level: 'ready' | 'note' | 'blocked' | 'unknown';
  status: string;
  /** What was found, or what to do about it. */
  detail: string;
}

/** Everything a session needs, read from what the engine and Windows last reported. */
export function checkReadiness({
  snapshot,
  monitors,
  settings,
}: {
  snapshot: EngineSnapshot;
  monitors: readonly WindowsMonitorInfo[];
  settings: ThorSettings;
}): ReadinessCheck[] {
  const tools = 'toolHealth' in snapshot ? snapshot.toolHealth : undefined;
  const adbFailure =
    snapshot.state === 'Error' && snapshot.error.code === 'ADB_SERVER_FAILED'
      ? snapshot.error
      : null;
  return [
    adbFailure
      ? { label: 'ADB', level: 'blocked', status: 'Not responding', detail: adbFailure.message }
      : checkFiles('ADB', tools, (file) => /^adb/i.test(file)),
    checkFiles('scrcpy', tools, (file) => !/^(adb|virtualdesktop)/i.test(file)),
    checkDesktopHelper(tools),
    checkDevice(snapshot),
    checkMonitors({ snapshot, monitors, settings }),
  ];
}

const NOT_CHECKED = { level: 'unknown', status: 'Not checked' } as const;

function checkFiles(
  label: string,
  tools: ToolHealthReport | undefined,
  belongs: (file: string) => boolean,
): ReadinessCheck {
  if (!tools) return { label, ...NOT_CHECKED, detail: 'Checked each time ThorDDD starts.' };
  const missing = tools.missingRequired.filter(belongs);
  const broken = missing.length ? missing : tools.corruptFiles.filter(belongs);
  if (!broken.length) return { label, level: 'ready', status: 'Ready', detail: 'All files found' };
  const files = broken.length > 2 ? `${broken.length} files` : broken.join(' and ');
  return missing.length
    ? {
        label,
        level: 'blocked',
        status: 'Files missing',
        detail: `Reinstall ThorDDD, or take ${files} out of antivirus quarantine.`,
      }
    : {
        label,
        level: 'blocked',
        status: 'Files damaged',
        detail: `Reinstall ThorDDD to replace ${files}.`,
      };
}

function checkDesktopHelper(tools: ToolHealthReport | undefined): ReadinessCheck {
  const label = 'Virtual desktop helper';
  if (!tools) return { label, ...NOT_CHECKED, detail: 'Checked each time ThorDDD starts.' };
  return tools.virtualDesktopAvailable
    ? { label, level: 'ready', status: 'Ready', detail: 'All files found' }
    : {
        label,
        level: 'note',
        status: 'Unavailable',
        detail: 'Reinstall ThorDDD to get a separate desktop.',
      };
}

export function checkDevice(snapshot: EngineSnapshot): ReadinessCheck {
  const label = 'Ayn Thor';
  const blocked = (status: string, detail: string) =>
    ({ label, level: 'blocked', status, detail }) as const;

  switch (snapshot.state) {
    case 'Idle':
    case 'CheckingTools':
      return { label, ...NOT_CHECKED, detail: 'ThorDDD looks for it once its own files pass.' };
    case 'Error':
      return { label, ...NOT_CHECKED, detail: 'ThorDDD looks for it once this error is cleared.' };
    case 'WaitingForDevice': {
      const found = snapshot.devices.find((d) => d.status !== 'device');
      if (!found) {
        return blocked('Not connected', 'Use a USB data cable and turn on USB debugging.');
      }
      if (found.status === 'recovery') {
        return blocked('In recovery mode', 'Restart it into Android, then reconnect the cable.');
      }
      return found.status === 'offline'
        ? blocked('Offline', 'Unlock it, then reconnect the USB cable.')
        : blocked('Not responding', 'Restart it, then reconnect the USB cable.');
    }
    case 'Unauthorized':
      return blocked(
        snapshot.device.status === 'authorizing' ? 'Authorizing' : 'Not authorized',
        'Unlock it, check “Always allow from this computer”, then tap Allow.',
      );
    case 'Connecting': {
      const { device, pendingRecovery } = snapshot;
      if (pendingRecovery?.scrcpyPids.top || pendingRecovery?.scrcpyPids.bottom) {
        return blocked('Cleanup pending', 'Close the remaining scrcpy windows and retry cleanup.');
      }
      if (pendingRecovery?.pendingAndroidRestore) {
        return blocked(
          'Cleanup pending',
          `Connect and unlock ${pendingRecovery.deviceSerial} so ThorDDD can restore its display.`,
        );
      }
      return device.isLikelyThor
        ? { label, level: 'ready', status: 'Connected', detail: device.serial }
        : {
            label,
            level: 'note',
            status: 'Not recognized',
            detail: `Make sure ${device.serial} is your Ayn Thor before you start.`,
          };
    }
    case 'Docking':
      return { label, level: 'ready', status: 'In use', detail: snapshot.device.serial };
    case 'ActiveSession':
      return { label, level: 'ready', status: 'In use', detail: snapshot.session.device.serial };
    case 'CleaningUp':
      return { label, level: 'unknown', status: 'Cleaning up', detail: snapshot.step };
  }
}

function checkMonitors(input: Parameters<typeof checkReadiness>[0]): ReadinessCheck {
  const { snapshot, monitors, settings } = input;
  const launch = sessionPreset(snapshot);
  const { display } = launch ?? settings;
  const label = 'Monitor layout';
  const note = (status: string, detail: string) =>
    ({ label, level: 'note', status, detail }) as const;
  if (!monitors.length) {
    return note('No monitors found', 'Connect a display to this PC.');
  }

  const { topMonitor, bottomMonitor, fullscreen } = currentAssignment(input);
  const inSession = !!launch?.monitorAssignment;
  const number = (id: string | null) => monitors.findIndex((m) => m.id === id) + 1;
  const pair = `Top ${number(topMonitor.id)} · Bottom ${number(bottomMonitor.id)}`;
  if (inSession && !(number(topMonitor.id) && number(bottomMonitor.id))) {
    return note('Monitor not connected', 'End the session and start again to move its screen.');
  }
  if (!inSession && display.useManualCoordinates && fullscreen) {
    return {
      label,
      level: 'ready',
      status: 'Fixed position',
      detail: `The bottom screen opens at y ${display.manualBottomWindowY}`,
    };
  }
  if (monitors.length === 1) {
    return note('One monitor', 'Connect another to give each screen its own monitor.');
  }
  if (topMonitor.id === bottomMonitor.id) {
    return note(
      `Both on monitor ${number(topMonitor.id)}`,
      'Move one in Preferences to use separate monitors.',
    );
  }
  const saved = [display.topMonitorId, display.bottomMonitorId];
  if (!inSession && display.mappingMode === 'manual' && !saved.every(number)) {
    return note('Monitor not connected', `Until it is back, sessions use ${pair}.`);
  }
  const size = ({ physicalBounds: { width, height } }: WindowsMonitorInfo) => `${width} × ${height}`;
  return {
    label,
    level: 'ready',
    status: pair,
    detail: `${size(topMonitor)} and ${size(bottomMonitor)}`,
  };
}
