import { savedDevice } from './presets';
import { locksSettings } from './state-machine';
import type { DeviceInfo, EngineSnapshot, ThorSettings } from './types';

type SavedDevices = ThorSettings['devices'];

export function restoreTarget(snapshot: EngineSnapshot) {
  if (snapshot.state === 'ActiveSession') return `session:${snapshot.session.sessionId}`;
  if ('device' in snapshot && snapshot.device) return `${snapshot.state}:${snapshot.device.serial}`;
  return snapshot.state;
}

export const modelName = ({ model, isLikelyThor }: DeviceInfo) =>
  model?.replaceAll('_', ' ') ?? (isLikelyThor ? 'Ayn Thor' : 'Android device');

const nicknameOf = (serial: string, saved: SavedDevices) =>
  savedDevice(saved, serial)?.nickname ?? null;

const deviceName = (device: DeviceInfo, saved: SavedDevices) =>
  nicknameOf(device.serial, saved) ?? modelName(device);

/** What to call the device in use, or null when there is none to name. */
export function currentDeviceName(snapshot: EngineSnapshot, saved: SavedDevices): string | null {
  switch (snapshot.state) {
    case 'Unauthorized':
      // ADB reports no model until the user approves this PC.
      return nicknameOf(snapshot.device.serial, saved);
    case 'Connecting':
    case 'Docking':
      return deviceName(snapshot.device, saved);
    case 'ActiveSession':
      return deviceName(snapshot.session.device, saved);
    case 'CleaningUp': {
      const { deviceSerial, devices } = snapshot;
      if (!deviceSerial) return null;
      const device =
        snapshot.disconnectedDevice ??
        devices.find((d) => d.serial === deviceSerial && d.status === 'device');
      return device ? deviceName(device, saved) : nicknameOf(deviceSerial, saved);
    }
    default:
      // An error can carry a fallback device instead of the one that failed, so it names neither.
      return null;
  }
}

/**
 * The choice of device to dock, present only when several authorized devices are connected. It stays
 * in place but locked while one of them is docking or being restored. `switchingTo` is a pick the
 * engine has not confirmed yet. It is shown only while that device is still connected.
 */
export function dockChoice(
  snapshot: EngineSnapshot,
  switchingTo: string | null,
  saved: SavedDevices,
): {
  options: { serial: string; name: string }[];
  selected: string;
  locked: boolean;
} | null {
  const { state } = snapshot;
  if (state !== 'Connecting' && state !== 'Docking' && state !== 'CleaningUp') return null;
  const options = snapshot.devices
    .filter((d) => d.status === 'device')
    .map((d) => ({ serial: d.serial, name: deviceName(d, saved) }));
  if (options.length < 2) return null;
  const docked = state === 'CleaningUp' ? snapshot.deviceSerial : snapshot.device.serial;
  if (!docked || !options.some((o) => o.serial === docked)) return null;
  const locked = locksSettings(state);
  const picked = locked ? undefined : options.find((o) => o.serial === switchingTo);
  return { options, selected: picked?.serial ?? docked, locked };
}
