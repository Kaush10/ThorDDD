import { isDeepStrictEqual } from 'node:util';
import { PROFILE_LIMIT, resolvePresetLabel } from './presets';
import { isRecord, sanitizeSettings } from './settings-store';
import { shortcutLabel } from './shortcut';
import type { ThorSettings } from './types';

const FORMAT = 'thorddd-settings';
const VERSION = 1;
export const MAX_BACKUP_BYTES = 1024 * 1024;

const SECTIONS = ['preset', 'profiles', 'devices', 'display', 'stream', 'general'] as const;

/** What a backup holds. Setup progress and the legacy import belong to one PC, so they stay there. */
export type BackupSettings = Pick<ThorSettings, (typeof SECTIONS)[number]>;

export function backupSettings({
  preset,
  profiles,
  devices,
  display,
  stream,
  general,
}: ThorSettings | BackupSettings): BackupSettings {
  return { preset, profiles, devices, display, stream, general };
}

export function serializeBackup(settings: ThorSettings): string {
  const file = { format: FORMAT, version: VERSION, settings: backupSettings(settings) };
  const pretty = `${JSON.stringify(file, null, 2)}\n`;
  return Buffer.byteLength(pretty) <= MAX_BACKUP_BYTES ? pretty : JSON.stringify(file);
}

/** The first value that settings.json would drop or change, or null when it would keep them all. */
function firstRejected(raw: unknown, kept: unknown, path: string[] = []): string | null {
  const nested =
    (isRecord(raw) && isRecord(kept)) || (Array.isArray(raw) && Array.isArray(kept));
  if (!nested) return raw === kept ? null : path.join('.');
  const keptFields: Record<string, unknown> = { ...kept };
  for (const [key, value] of Object.entries(raw)) {
    const at = [...path, key];
    if (!Object.hasOwn(keptFields, key)) return at.join('.');
    const rejected = firstRejected(value, keptFields[key], at);
    if (rejected !== null) return rejected;
  }
  return null;
}

/** Accepts only what settings.json accepts. A setting an older backup lacks gets its default. */
export function parseBackup(text: string): { settings: BackupSettings } | { error: string } {
  let file: unknown;
  try {
    file = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { error: 'That file is not valid JSON.' };
  }
  if (!isRecord(file) || file.format !== FORMAT)
    return { error: 'That file is not a ThorDDD settings backup.' };
  if (file.version !== VERSION)
    return { error: 'This version of ThorDDD cannot read that backup.' };
  const raw = isRecord(file.settings) ? file.settings : {};
  const missing = SECTIONS.find((section) => !Object.hasOwn(raw, section));
  if (missing) return { error: `That backup is incomplete. It has no “${missing}” section.` };
  if (Array.isArray(raw.profiles) && raw.profiles.length > PROFILE_LIMIT)
    return { error: `That backup exceeds the limit of ${PROFILE_LIMIT} saved profiles.` };
  const settings = backupSettings(sanitizeSettings(raw));
  const rejected = firstRejected(file, { format: FORMAT, version: VERSION, settings });
  return rejected === null
    ? { settings }
    : { error: `That backup has an unknown or invalid value at “${rejected}”.` };
}

/** One line that names each part a restore would change. Empty when nothing would. */
export function describeChanges(current: BackupSettings, next: BackupSettings): string {
  const differs = (a: unknown, b: unknown) => !isDeepStrictEqual(a, b);
  const count = (from: number, to: number) => (from === to ? `${to} replaced` : `${from} → ${to}`);
  const { theme, globalStopShortcut, ...behavior } = current.general;
  const { theme: nextTheme, globalStopShortcut: nextShortcut, ...nextBehavior } = next.general;
  return [
    differs(current.profiles, next.profiles) &&
      `Profiles: ${count(current.profiles.length, next.profiles.length)}`,
    differs(current.devices, next.devices) &&
      `Devices: ${count(Object.keys(current.devices).length, Object.keys(next.devices).length)}`,
    current.preset !== next.preset && `Preset: ${resolvePresetLabel(next.preset, next.profiles)}`,
    differs(current.stream, next.stream) && 'Video & audio',
    differs(current.display, next.display) && 'Displays',
    theme !== nextTheme && `Theme: ${nextTheme}`,
    globalStopShortcut !== nextShortcut && `Shortcut: ${shortcutLabel(nextShortcut)}`,
    differs(behavior, nextBehavior) && 'Behavior',
  ]
    .filter(Boolean)
    .join(' · ');
}
