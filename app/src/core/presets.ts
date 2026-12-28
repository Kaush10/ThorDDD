import { sessionPreset } from './state-machine';
import type {
  Arrangement,
  DevicePreference,
  EngineSnapshot,
  PresetId,
  PresetStream,
  ProfileId,
  QualityPresetId,
  SessionPreset,
  ThorSettings,
  UserProfile,
} from './types';

interface QualityPresetDefinition {
  id: QualityPresetId;
  label: string;
  subtitle: string;
  stream?: PresetStream;
}

export const PRESET_STREAM_KEYS = [
  'topBitrateMbps',
  'bottomBitrateMbps',
  'videoCodec',
  'operatingRateFps',
  'audioCodec',
  'gamepadUhid',
  'turnScreenOff',
] as const satisfies readonly (keyof PresetStream)[];

export const ARRANGEMENT_KEYS = [
  'mappingMode',
  'topMonitorId',
  'bottomMonitorId',
  'useManualCoordinates',
  'manualBottomWindowY',
  'windowMode',
  'alwaysOnTop',
] as const satisfies readonly (keyof Arrangement)[];

export const PROFILE_NAME_MAX = 32;
export const PROFILE_LIMIT = 4000;

export const DEFAULT_PRESET: PresetId = 'maximum-99m';

export const QUALITY_PRESETS: readonly QualityPresetDefinition[] = [
  {
    id: 'balanced',
    label: 'Balanced',
    subtitle: 'Lower USB and CPU load',
    stream: {
      topBitrateMbps: 48,
      bottomBitrateMbps: 24,
      videoCodec: 'h264',
      operatingRateFps: 60,
      audioCodec: 'opus',
      gamepadUhid: true,
      turnScreenOff: false,
    },
  },
  {
    id: 'competitive-120',
    label: 'Competitive 120Hz',
    subtitle: 'Low latency at 120 Hz',
    stream: {
      topBitrateMbps: 64,
      bottomBitrateMbps: 32,
      videoCodec: 'h264',
      operatingRateFps: 120,
      audioCodec: 'raw',
      gamepadUhid: true,
      turnScreenOff: false,
    },
  },
  {
    id: 'maximum-99m',
    label: 'Maximum 99M',
    subtitle: 'Highest fidelity over USB 3',
    stream: {
      topBitrateMbps: 99,
      bottomBitrateMbps: 48,
      videoCodec: 'h264',
      operatingRateFps: 120,
      audioCodec: 'raw',
      gamepadUhid: true,
      turnScreenOff: false,
    },
  },
  {
    id: 'custom',
    label: 'Custom',
    subtitle: 'Your own values',
  },
];

/** Built-in presets, then saved profiles, in the order every menu lists them. */
export function presetChoices(
  profiles: readonly UserProfile[],
): { id: PresetId; label: string }[] {
  return [
    ...QUALITY_PRESETS.map(({ id, label }) => ({ id, label })),
    ...profiles.map(({ id, name }) => ({ id, label: name })),
  ];
}

export function isKnownPreset(value: unknown, profiles: readonly UserProfile[]): value is PresetId {
  return presetChoices(profiles).some(({ id }) => id === value);
}

export function resolvePresetLabel(
  preset: string | undefined,
  profiles: readonly UserProfile[] = [],
): string {
  return presetChoices(profiles).find(({ id }) => id === preset)?.label ?? 'Balanced';
}

/** The launch values stay visible until cleanup finishes, even if a settings write completes. */
export function currentPreset(
  { preset, profiles, stream, display }: ThorSettings,
  snapshot?: EngineSnapshot,
): SessionPreset {
  const launch = snapshot && sessionPreset(snapshot);
  return launch ?? { preset, presetLabel: resolvePresetLabel(preset, profiles), stream, display };
}

export const codecLabel = ({ videoCodec }: Pick<PresetStream, 'videoCodec'>) =>
  videoCodec === 'h264' ? 'H.264' : 'H.265';

export function describeStream(stream: PresetStream): string {
  const { topBitrateMbps, bottomBitrateMbps, operatingRateFps, turnScreenOff } = stream;
  const video = `Top ${topBitrateMbps} Mbps, bottom ${bottomBitrateMbps} Mbps, ${codecLabel(stream)} at ${operatingRateFps} Hz`;
  return turnScreenOff ? `${video}, handheld screens off` : video;
}

export function applyPresetToSettings(
  settings: ThorSettings,
  presetId: PresetId,
): ThorSettings {
  const profile = settings.profiles.find((p) => p.id === presetId);
  if (profile) {
    return {
      ...settings,
      preset: profile.id,
      stream: { ...settings.stream, ...profile.stream },
      display: { ...settings.display, ...profile.arrangement },
    };
  }
  const definition = QUALITY_PRESETS.find((p) => p.id === presetId);
  if (!definition?.stream) {
    return {
      ...settings,
      preset: 'custom',
    };
  }
  return {
    ...settings,
    preset: definition.id,
    stream: {
      ...settings.stream,
      ...definition.stream,
    },
  };
}

export function inferMatchingPreset(stream: ThorSettings['stream']): QualityPresetId {
  const match = QUALITY_PRESETS.find(
    ({ stream: values }) => values && PRESET_STREAM_KEYS.every((key) => stream[key] === values[key]),
  );
  return match?.id ?? 'custom';
}

/** Names what these settings are. A profile also fixes the arrangement, so it wins over a built-in. */
export function matchPreset({
  stream,
  display,
  profiles,
}: Pick<ThorSettings, 'stream' | 'display' | 'profiles'>): PresetId {
  const profile = profiles.find(
    (p) =>
      PRESET_STREAM_KEYS.every((key) => p.stream[key] === stream[key]) &&
      ARRANGEMENT_KEYS.every((key) => p.arrangement[key] === display[key]),
  );
  return profile?.id ?? inferMatchingPreset(stream);
}

export function presetStreamOf({ useVirtualDesktop: _, ...stream }: ThorSettings['stream']): PresetStream {
  return stream;
}

export function arrangementOf(display: ThorSettings['display']): Arrangement {
  const {
    mappingMode,
    topMonitorId,
    bottomMonitorId,
    useManualCoordinates,
    manualBottomWindowY,
    windowMode,
    alwaysOnTop,
  } = display;
  return {
    mappingMode,
    topMonitorId,
    bottomMonitorId,
    useManualCoordinates,
    manualBottomWindowY,
    windowMode,
    alwaysOnTop,
  };
}

export function isProfileId(value: unknown): value is ProfileId {
  return typeof value === 'string' && /^profile:[\w-]{1,64}$/.test(value);
}

/** Lists show presets and profiles by name, so names are unique across both, ignoring case. */
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The tidy form of a typed name, or null when it is empty or too long. */
export function parseNickname(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.replace(/[\p{Cc}\s]+/gu, ' ').trim();
  return name.length > 0 && name.length <= PROFILE_NAME_MAX ? name : null;
}

/** Like a nickname, except that a built-in preset's name is taken. */
export function parseProfileName(value: unknown): string | null {
  const name = parseNickname(value);
  return name && !QUALITY_PRESETS.some((p) => sameName(p.label, name)) ? name : null;
}

export function findProfileByName(
  profiles: readonly UserProfile[],
  name: string,
): UserProfile | undefined {
  return profiles.find((p) => sameName(p.name, name));
}

/** Stores the current quality and arrangement. An existing profile with this name is replaced. */
export function saveProfile(settings: ThorSettings, name: string, newId: ProfileId): ThorSettings {
  const existing = findProfileByName(settings.profiles, name);
  if (!existing && settings.profiles.length >= PROFILE_LIMIT) throw Error('Profile limit reached');
  const profile: UserProfile = {
    id: existing?.id ?? newId,
    name,
    stream: presetStreamOf(settings.stream),
    arrangement: arrangementOf(settings.display),
  };
  return {
    ...settings,
    preset: profile.id,
    profiles: existing
      ? settings.profiles.map((p) => (p === existing ? profile : p))
      : [...settings.profiles, profile],
  };
}

/** "Couch copy", then "Couch copy 2". A copy of a copy counts on, and a long name makes room. */
function copyName(label: string, profiles: readonly UserProfile[]): string {
  const taken = new Set(profiles.map((p) => p.name.toLowerCase()));
  const original = label.replace(/ copy( \d+)?$/, '');
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? ' copy' : ` copy ${n}`;
    const room = original.slice(0, PROFILE_NAME_MAX - suffix.length);
    // The cut can land inside an emoji, or just after a space.
    const name = room.replace(/[\uD800-\uDBFF]$/, '').trimEnd() + suffix;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

/**
 * Adds a profile with another preset's values, and leaves the setup in use alone. A built-in preset
 * has no arrangement of its own, so its copy takes the current one.
 */
export function duplicatePreset(
  settings: ThorSettings,
  id: PresetId,
  newId: ProfileId,
): ThorSettings {
  const { profiles } = settings;
  if (!isKnownPreset(id, profiles)) throw Error('Unknown preset');
  const name = copyName(resolvePresetLabel(id, profiles), profiles);
  const copied = saveProfile(applyPresetToSettings(settings, id), name, newId);
  return { ...settings, profiles: copied.profiles };
}

export function renameProfile(settings: ThorSettings, id: ProfileId, name: string): ThorSettings {
  if (!settings.profiles.some((p) => p.id === id)) throw Error('Unknown profile');
  const holder = findProfileByName(settings.profiles, name);
  if (holder && holder.id !== id) throw Error('Profile name already in use');
  return {
    ...settings,
    profiles: settings.profiles.map((p) => (p.id === id ? { ...p, name } : p)),
  };
}

/** Removes the profile and keeps its values in use. They only lose their name. */
export function deleteProfile(settings: ThorSettings, id: ProfileId): ThorSettings {
  const profiles = settings.profiles.filter((p) => p.id !== id);
  return {
    ...settings,
    profiles,
    devices: Object.fromEntries(
      Object.entries(settings.devices).map(([serial, saved]) => [
        serial,
        saved.preset === id ? { ...saved, preset: DEFAULT_PRESET } : saved,
      ]),
    ),
    preset: settings.preset === id ? matchPreset({ ...settings, profiles }) : settings.preset,
  };
}

/** Presets a device can bring with it. Custom holds no values of its own to go back to. */
export function devicePresetChoices(profiles: readonly UserProfile[]) {
  return presetChoices(profiles).filter(({ id }) => id !== 'custom');
}

export function savedDevice(
  devices: ThorSettings['devices'],
  serial: string,
): DevicePreference | undefined {
  return Object.hasOwn(devices, serial) ? devices[serial] : undefined;
}

/** The preset to select when this device becomes ready, or null to keep the current one. */
export function devicePreset({ devices }: Pick<ThorSettings, 'devices'>, serial: string) {
  return savedDevice(devices, serial)?.preset ?? null;
}

export function updateDevice(
  settings: ThorSettings,
  serial: string,
  patch: Partial<DevicePreference>,
): ThorSettings {
  const saved = savedDevice(settings.devices, serial) ?? { nickname: null, preset: null };
  const next = { ...saved, ...patch };
  const devices = { ...settings.devices, [serial]: next };
  if (!next.nickname && !next.preset) delete devices[serial];
  return { ...settings, devices };
}
