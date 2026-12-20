import crypto from 'node:crypto';
import path from 'node:path';
import type { LogBuffer } from './log-buffer';
import type { Clock, FileSystemPort } from './ports';
import { NodeFileSystemPort, SystemClock } from './ports';
import { applyPresetToSettings, inferMatchingPreset } from './presets';
import type {
  AudioCodec,
  DeepPartial,
  QualityPresetId,
  ThemePreference,
  ThorSettings,
  VideoCodec,
} from './types';

export const SETTINGS_FILENAME = 'settings.json';

const VALID_PRESETS = new Set<QualityPresetId>([
  'balanced',
  'competitive-120',
  'maximum-99m',
  'custom',
]);
const VALID_VIDEO_CODECS = new Set<VideoCodec>(['h264', 'h265']);
const VALID_AUDIO_CODECS = new Set<AudioCodec>(['raw', 'opus', 'aac', 'flac', 'none']);
const VALID_THEMES = new Set<ThemePreference>(['system', 'light', 'dark']);

function isRecord(value: unknown): value is Record<string, unknown> {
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

function asNullableString(value: unknown, fallback: string | null): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    return fallback;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function stripUndefinedFields(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    return {};
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) {
      result[key] = entry;
    }
  }
  return result;
}

export function createDefaultSettings(): ThorSettings {
  return {
    schemaVersion: 1,
    onboardingCompleted: false,
    preset: 'maximum-99m',
    display: {
      mappingMode: 'auto',
      topMonitorId: null,
      bottomMonitorId: null,
      manualBottomWindowY: 1080,
      useManualCoordinates: false,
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
      useVirtualDesktop: true,
    },
    general: {
      autoDockOnConnect: false,
      minimizeToTrayOnClose: true,
      launchAtLogin: false,
      theme: 'system',
      globalStopShortcut: 'CommandOrControl+Shift+Q',
    },
    migration: {
      legacyConfigImported: false,
    },
  };
}

export function sanitizeSettings(raw: unknown): ThorSettings {
  const defaults = createDefaultSettings();
  if (!isRecord(raw)) {
    return defaults;
  }

  const rawDisplay = isRecord(raw.display) ? raw.display : {};
  const rawStream = isRecord(raw.stream) ? raw.stream : {};
  const rawGeneral = isRecord(raw.general) ? raw.general : {};
  const rawMigration = isRecord(raw.migration) ? raw.migration : {};

  const mappingMode =
    rawDisplay.mappingMode === 'manual' || rawDisplay.mappingMode === 'auto'
      ? rawDisplay.mappingMode
      : defaults.display.mappingMode;

  // Display 0 is the top screen. Clamping an invalid ID could target a different display.
  const { bottomDisplayIdOverride: bottomId = defaults.display.bottomDisplayIdOverride } =
    rawDisplay;
  const validBottomId =
    typeof bottomId === 'number' && Number.isInteger(bottomId) && bottomId >= 1 && bottomId <= 64;

  const videoCodec =
    typeof rawStream.videoCodec === 'string' &&
    VALID_VIDEO_CODECS.has(rawStream.videoCodec as VideoCodec)
      ? (rawStream.videoCodec as VideoCodec)
      : defaults.stream.videoCodec;

  const audioCodec =
    typeof rawStream.audioCodec === 'string' &&
    VALID_AUDIO_CODECS.has(rawStream.audioCodec as AudioCodec)
      ? (rawStream.audioCodec as AudioCodec)
      : defaults.stream.audioCodec;

  const operatingRateFps: 60 | 120 =
    rawStream.operatingRateFps === 60 || rawStream.operatingRateFps === 120
      ? rawStream.operatingRateFps
      : defaults.stream.operatingRateFps;

  const theme =
    typeof rawGeneral.theme === 'string' && VALID_THEMES.has(rawGeneral.theme as ThemePreference)
      ? (rawGeneral.theme as ThemePreference)
      : defaults.general.theme;

  const globalStopShortcut =
    typeof rawGeneral.globalStopShortcut === 'string' &&
    rawGeneral.globalStopShortcut.trim().length > 0
      ? rawGeneral.globalStopShortcut.trim()
      : defaults.general.globalStopShortcut;

  const stream: ThorSettings['stream'] = {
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
    useVirtualDesktop: asBool(rawStream.useVirtualDesktop, defaults.stream.useVirtualDesktop),
  };

  const preset =
    typeof raw.preset === 'string' && VALID_PRESETS.has(raw.preset as QualityPresetId)
      ? (raw.preset as QualityPresetId)
      : inferMatchingPreset(stream);

  const importedAt =
    typeof rawMigration.legacyConfigImportedAt === 'string' &&
    rawMigration.legacyConfigImportedAt.trim().length > 0
      ? rawMigration.legacyConfigImportedAt.trim()
      : undefined;

  return {
    schemaVersion: 1,
    onboardingCompleted: asBool(raw.onboardingCompleted, defaults.onboardingCompleted),
    preset,
    display: {
      mappingMode,
      topMonitorId: asNullableString(rawDisplay.topMonitorId, defaults.display.topMonitorId),
      bottomMonitorId: asNullableString(
        rawDisplay.bottomMonitorId,
        defaults.display.bottomMonitorId,
      ),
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
      bottomDisplayIdMode:
        validBottomId && rawDisplay.bottomDisplayIdMode === 'manual'
          ? 'manual'
          : defaults.display.bottomDisplayIdMode,
      bottomDisplayIdOverride: validBottomId ? bottomId : defaults.display.bottomDisplayIdOverride,
      bottomWidth: clampInt(rawDisplay.bottomWidth, defaults.display.bottomWidth, 320, 3840),
      bottomHeight: clampInt(rawDisplay.bottomHeight, defaults.display.bottomHeight, 320, 3840),
      bottomDensity: clampInt(rawDisplay.bottomDensity, defaults.display.bottomDensity, 100, 640),
    },
    stream,
    general: {
      autoDockOnConnect: asBool(rawGeneral.autoDockOnConnect, defaults.general.autoDockOnConnect),
      minimizeToTrayOnClose: asBool(
        rawGeneral.minimizeToTrayOnClose,
        defaults.general.minimizeToTrayOnClose,
      ),
      launchAtLogin: asBool(rawGeneral.launchAtLogin, defaults.general.launchAtLogin),
      theme,
      globalStopShortcut,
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

export interface SettingsLoadResult {
  settings: ThorSettings;
  existed: boolean;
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
        existed: false,
        corruptRecovered: false,
      };
    }

    try {
      const raw = await this.fs.readFile(this.filePath);
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) {
        return await this.quarantineCorruptFile('Settings root must be a JSON object');
      }
      return {
        settings: sanitizeSettings(parsed),
        existed: true,
        corruptRecovered: false,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'JSON parse error';
      return await this.quarantineCorruptFile(reason);
    }
  }

  private async quarantineCorruptFile(reason: string): Promise<SettingsLoadResult> {
    const stamp = this.clock.isoNow().replace(/[:.]/g, '-');
    const nonce = crypto.randomBytes(4).toString('hex');
    const backupPath = path.join(this.dataDir, `settings.corrupt.${stamp}.${nonce}.json`);
    try {
      await this.fs.rename(this.filePath, backupPath);
    } catch {
      // Ignore rename failure and fall back to defaults safely
    }
    this.logger?.warn(
      'settings',
      `Backed up corrupt settings.json (${reason}) and restored defaults.`,
    );
    return {
      settings: createDefaultSettings(),
      existed: false,
      corruptRecovered: true,
      backupPath,
    };
  }

  async save(settings: ThorSettings): Promise<ThorSettings> {
    const sanitized = sanitizeSettings(settings);
    const serialized = `${JSON.stringify(sanitized, null, 2)}\n`;
    await this.fs.writeFileAtomic(this.filePath, serialized);
    return sanitized;
  }

  async update(
    current: ThorSettings,
    patch: DeepPartial<ThorSettings>,
  ): Promise<ThorSettings> {
    const patchRecord = isRecord(patch) ? patch : {};
    const mergedRaw: unknown = {
      ...current,
      ...stripUndefinedFields(patchRecord),
      display: {
        ...current.display,
        ...stripUndefinedFields(patchRecord.display),
      },
      stream: {
        ...current.stream,
        ...stripUndefinedFields(patchRecord.stream),
      },
      general: {
        ...current.general,
        ...stripUndefinedFields(patchRecord.general),
      },
      migration: {
        ...current.migration,
        ...stripUndefinedFields(patchRecord.migration),
      },
    };

    let next = sanitizeSettings(mergedRaw);

    const streamPatched = Boolean(
      patch.stream &&
        (patch.stream.topBitrateMbps !== undefined ||
          patch.stream.bottomBitrateMbps !== undefined ||
          patch.stream.videoCodec !== undefined ||
          patch.stream.operatingRateFps !== undefined ||
          patch.stream.audioCodec !== undefined ||
          patch.stream.gamepadUhid !== undefined),
    );
    if (streamPatched && patch.preset === undefined) {
      next = {
        ...next,
        preset: inferMatchingPreset(next.stream),
      };
    }

    return this.save(next);
  }

  async applyPreset(current: ThorSettings, presetId: QualityPresetId): Promise<ThorSettings> {
    const next = applyPresetToSettings(current, presetId);
    return this.save(next);
  }
}
