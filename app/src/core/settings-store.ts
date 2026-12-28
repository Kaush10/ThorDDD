import crypto from 'node:crypto';
import path from 'node:path';
import { isAdbSerial } from './adb-client';
import type { LogBuffer } from './log-buffer';
import type { Clock, FileSystemPort } from './ports';
import { NodeFileSystemPort, SystemClock } from './ports';
import {
  applyPresetToSettings,
  ARRANGEMENT_KEYS,
  arrangementOf,
  DEFAULT_PRESET,
  devicePresetChoices,
  isKnownPreset,
  isProfileId,
  matchPreset,
  parseNickname,
  parseProfileName,
  PRESET_STREAM_KEYS,
  presetStreamOf,
} from './presets';
import { checkShortcut, DEFAULT_STOP_SHORTCUT } from './shortcut';
import {
  AUDIO_CODECS,
  type AudioCodec,
  type DeepPartial,
  type DevicePreference,
  type PresetId,
  type ThemePreference,
  type ThorSettings,
  type UserProfile,
  type VideoCodec,
  WINDOW_MODES,
  type WindowMode,
} from './types';

export const SETTINGS_FILENAME = 'settings.json';

const VALID_VIDEO_CODECS = new Set<VideoCodec>(['h264', 'h265']);
const VALID_THEMES = new Set<ThemePreference>(['system', 'light', 'dark']);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const rounded = Math.trunc(value);
  return Math.max(min, Math.min(max, rounded));
}

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function monitorId(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null;
}

function definedFields(value: object | undefined) {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, entry]) => entry !== undefined));
}

export function createDefaultSettings(): ThorSettings {
  return {
    schemaVersion: 1,
    onboardingCompleted: false,
    preset: DEFAULT_PRESET,
    profiles: [],
    devices: {},
    display: {
      mappingMode: 'auto',
      topMonitorId: null,
      bottomMonitorId: null,
      manualBottomWindowY: 1080,
      useManualCoordinates: false,
      windowMode: 'auto',
      alwaysOnTop: false,
      bottomDisplayIdMode: 'auto',
      bottomDisplayIdOverride: 4,
      bottomWidth: 720,
      bottomHeight: 1920,
      bottomDensity: 200,
    },
    stream: {
      topBitrateMbps: 99,
      bottomBitrateMbps: 48,
      videoCodec: 'h264',
      operatingRateFps: 120,
      audioCodec: 'raw',
      gamepadUhid: true,
      turnScreenOff: false,
      useVirtualDesktop: true,
    },
    general: {
      autoDockOnConnect: false,
      minimizeToTrayOnClose: true,
      launchAtLogin: false,
      startMinimized: false,
      theme: 'system',
      globalStopShortcut: DEFAULT_STOP_SHORTCUT,
    },
    migration: {
      legacyConfigImported: false,
    },
  };
}

function sanitizeDisplay(raw: unknown): ThorSettings['display'] {
  const rawDisplay = isRecord(raw) ? raw : {};
  const defaults = createDefaultSettings();

  const mappingMode =
    rawDisplay.mappingMode === 'manual' || rawDisplay.mappingMode === 'auto'
      ? rawDisplay.mappingMode
      : defaults.display.mappingMode;

  // Display 0 is the top screen. Clamping an invalid ID could target a different display.
  const { bottomDisplayIdOverride: bottomId = defaults.display.bottomDisplayIdOverride } =
    rawDisplay;
  const validBottomId =
    typeof bottomId === 'number' && Number.isInteger(bottomId) && bottomId >= 1 && bottomId <= 64;

  return {
    mappingMode,
    topMonitorId: monitorId(rawDisplay.topMonitorId),
    bottomMonitorId: monitorId(rawDisplay.bottomMonitorId),
    manualBottomWindowY: clampInt(
      rawDisplay.manualBottomWindowY,
      defaults.display.manualBottomWindowY,
      -16384,
      16384,
    ),
    useManualCoordinates: asBool(
      rawDisplay.useManualCoordinates,
      defaults.display.useManualCoordinates,
    ),
    windowMode: WINDOW_MODES.includes(rawDisplay.windowMode as WindowMode)
      ? (rawDisplay.windowMode as WindowMode)
      : defaults.display.windowMode,
    alwaysOnTop: asBool(rawDisplay.alwaysOnTop, defaults.display.alwaysOnTop),
    bottomDisplayIdMode:
      validBottomId && rawDisplay.bottomDisplayIdMode === 'manual'
        ? 'manual'
        : defaults.display.bottomDisplayIdMode,
    bottomDisplayIdOverride: validBottomId ? bottomId : defaults.display.bottomDisplayIdOverride,
    bottomWidth: clampInt(rawDisplay.bottomWidth, defaults.display.bottomWidth, 320, 3840),
    bottomHeight: clampInt(rawDisplay.bottomHeight, defaults.display.bottomHeight, 320, 3840),
    bottomDensity: clampInt(rawDisplay.bottomDensity, defaults.display.bottomDensity, 100, 640),
  };
}

function sanitizeStream(raw: unknown): ThorSettings['stream'] {
  const rawStream = isRecord(raw) ? raw : {};
  const defaults = createDefaultSettings();

  const videoCodec =
    typeof rawStream.videoCodec === 'string' &&
    VALID_VIDEO_CODECS.has(rawStream.videoCodec as VideoCodec)
      ? (rawStream.videoCodec as VideoCodec)
      : defaults.stream.videoCodec;

  const audioCodec =
    typeof rawStream.audioCodec === 'string' &&
    AUDIO_CODECS.includes(rawStream.audioCodec as AudioCodec)
      ? (rawStream.audioCodec as AudioCodec)
      : defaults.stream.audioCodec;

  const operatingRateFps: 60 | 120 =
    rawStream.operatingRateFps === 60 || rawStream.operatingRateFps === 120
      ? rawStream.operatingRateFps
      : defaults.stream.operatingRateFps;

  return {
    topBitrateMbps: clampInt(rawStream.topBitrateMbps, defaults.stream.topBitrateMbps, 4, 150),
    bottomBitrateMbps: clampInt(
      rawStream.bottomBitrateMbps,
      defaults.stream.bottomBitrateMbps,
      2,
      100,
    ),
    videoCodec,
    operatingRateFps,
    audioCodec,
    gamepadUhid: asBool(rawStream.gamepadUhid, defaults.stream.gamepadUhid),
    turnScreenOff: asBool(rawStream.turnScreenOff, defaults.stream.turnScreenOff),
    useVirtualDesktop: asBool(rawStream.useVirtualDesktop, defaults.stream.useVirtualDesktop),
  };
}

function sanitizeProfiles(raw: unknown): UserProfile[] {
  const profiles: UserProfile[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!isRecord(entry) || !isProfileId(entry.id)) continue;
    const { id } = entry;
    const name = parseProfileName(entry.name);
    if (!name || ids.has(id) || names.has(name.toLowerCase())) continue;
    ids.add(id);
    names.add(name.toLowerCase());
    profiles.push({
      id,
      name,
      stream: presetStreamOf(sanitizeStream(entry.stream)),
      arrangement: arrangementOf(sanitizeDisplay(entry.arrangement)),
    });
  }
  return profiles;
}

function sanitizeDevices(raw: unknown, profiles: UserProfile[]): Record<string, DevicePreference> {
  const devices: [string, DevicePreference][] = [];
  const choices = new Map<unknown, PresetId>(devicePresetChoices(profiles).map(({ id }) => [id, id]));
  for (const [serial, entry] of Object.entries(isRecord(raw) ? raw : {})) {
    if (!isAdbSerial(serial) || !isRecord(entry)) continue;
    const nickname = parseNickname(entry.nickname);
    const preset =
      choices.get(entry.preset) ?? (isProfileId(entry.preset) ? DEFAULT_PRESET : null);
    if (nickname || preset) devices.push([serial, { nickname, preset }]);
  }
  return Object.fromEntries(devices);
}

export function sanitizeSettings(raw: unknown): ThorSettings {
  const defaults = createDefaultSettings();
  if (!isRecord(raw)) {
    return defaults;
  }

  const rawGeneral = isRecord(raw.general) ? raw.general : {};
  const rawMigration = isRecord(raw.migration) ? raw.migration : {};

  const theme =
    typeof rawGeneral.theme === 'string' && VALID_THEMES.has(rawGeneral.theme as ThemePreference)
      ? (rawGeneral.theme as ThemePreference)
      : defaults.general.theme;

  const display = sanitizeDisplay(raw.display);
  const stream = sanitizeStream(raw.stream);
  const profiles = sanitizeProfiles(raw.profiles);
  const preset = isKnownPreset(raw.preset, profiles)
    ? raw.preset
    : matchPreset({ stream, display, profiles });

  const importedAt =
    typeof rawMigration.legacyConfigImportedAt === 'string' &&
    rawMigration.legacyConfigImportedAt.trim().length > 0
      ? rawMigration.legacyConfigImportedAt.trim()
      : undefined;

  return {
    schemaVersion: 1,
    onboardingCompleted: asBool(raw.onboardingCompleted, defaults.onboardingCompleted),
    preset,
    profiles,
    devices: sanitizeDevices(raw.devices, profiles),
    display,
    stream,
    general: {
      autoDockOnConnect: asBool(rawGeneral.autoDockOnConnect, defaults.general.autoDockOnConnect),
      minimizeToTrayOnClose: asBool(
        rawGeneral.minimizeToTrayOnClose,
        defaults.general.minimizeToTrayOnClose,
      ),
      launchAtLogin: asBool(rawGeneral.launchAtLogin, defaults.general.launchAtLogin),
      startMinimized: asBool(rawGeneral.startMinimized, defaults.general.startMinimized),
      theme,
      globalStopShortcut:
        checkShortcut(rawGeneral.globalStopShortcut).shortcut ?? DEFAULT_STOP_SHORTCUT,
    },
    migration: {
      legacyConfigImported: asBool(
        rawMigration.legacyConfigImported,
        defaults.migration.legacyConfigImported,
      ),
      ...(importedAt ? { legacyConfigImportedAt: importedAt } : {}),
    },
  };
}

interface SettingsLoadResult {
  settings: ThorSettings;
  corruptRecovered: boolean;
  backupPath?: string;
}

export class SettingsStore {
  readonly filePath: string;
  private readonly dataDir: string;
  private readonly fs: FileSystemPort;
  private readonly clock: Clock;
  private readonly logger?: LogBuffer;

  constructor(deps: {
    dataDir: string;
    fs?: FileSystemPort;
    clock?: Clock;
    logger?: LogBuffer;
  }) {
    this.dataDir = deps.dataDir;
    this.filePath = path.join(deps.dataDir, SETTINGS_FILENAME);
    this.fs = deps.fs ?? new NodeFileSystemPort();
    this.clock = deps.clock ?? new SystemClock();
    this.logger = deps.logger;
  }

  async load(): Promise<ThorSettings> {
    const res = await this.loadWithStatus();
    return res.settings;
  }

  async loadWithStatus(): Promise<SettingsLoadResult> {
    const exists = await this.fs.exists(this.filePath);
    if (!exists) {
      return {
        settings: createDefaultSettings(),
        corruptRecovered: false,
      };
    }

    const raw = await this.fs.readFile(this.filePath);
    try {
      const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (!isRecord(parsed)) {
        return this.quarantineCorruptFile('Settings root must be a JSON object');
      }
      return {
        settings: sanitizeSettings(parsed),
        corruptRecovered: false,
      };
    } catch {
      // Parser messages can quote private file contents in diagnostics.
      return this.quarantineCorruptFile('Invalid JSON');
    }
  }

  private async quarantineCorruptFile(reason: string): Promise<SettingsLoadResult> {
    const stamp = this.clock.isoNow().replace(/[:.]/g, '-');
    const nonce = crypto.randomBytes(4).toString('hex');
    const backupPath = path.join(this.dataDir, `settings.corrupt.${stamp}.${nonce}.json`);
    await this.fs.rename(this.filePath, backupPath);
    this.logger?.warn(
      'settings',
      `Backed up corrupt settings.json (${reason}) and restored defaults.`,
    );
    return {
      settings: createDefaultSettings(),
      corruptRecovered: true,
      backupPath,
    };
  }

  async save(
    settings: Omit<ThorSettings, 'preset'> & { preset?: PresetId },
  ): Promise<ThorSettings> {
    const sanitized = sanitizeSettings(settings);
    const serialized = `${JSON.stringify(sanitized, null, 2)}\n`;
    try {
      await this.fs.writeFileAtomic(this.filePath, serialized);
    } catch (error) {
      // Node includes both file names in an atomic rename failure sent back over IPC.
      if ((error as NodeJS.ErrnoException)?.path) throw Error('STORAGE_FAILED');
      throw error;
    }
    return sanitized;
  }

  async update(
    current: ThorSettings,
    patch: DeepPartial<ThorSettings>,
  ): Promise<ThorSettings> {
    const stream = definedFields(patch.stream);
    const display = definedFields(patch.display);
    const merged = {
      ...current,
      onboardingCompleted: patch.onboardingCompleted ?? current.onboardingCompleted,
      display: { ...current.display, ...display },
      stream: { ...current.stream, ...stream },
      general: { ...current.general, ...definedFields(patch.general) },
      migration: { ...current.migration, ...definedFields(patch.migration) },
    };
    // sanitizeSettings names the preset again only when the edit touches what a preset stores. An
    // arrangement belongs to profiles alone, so it can only leave one or complete one.
    const renames =
      PRESET_STREAM_KEYS.some((key) => merged.stream[key] !== current.stream[key]) ||
      (ARRANGEMENT_KEYS.some((key) => merged.display[key] !== current.display[key]) &&
        [current.preset, matchPreset(merged)].some(isProfileId));
    return this.save({ ...merged, preset: patch.preset ?? (renames ? undefined : current.preset) });
  }

  applyPreset(current: ThorSettings, presetId: PresetId): Promise<ThorSettings> {
    if (!isKnownPreset(presetId, current.profiles)) throw Error('Unknown preset');
    return this.save(applyPresetToSettings(current, presetId));
  }
}
