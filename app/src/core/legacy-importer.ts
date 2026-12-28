import type { LogBuffer } from './log-buffer';
import type { Clock, FileSystemPort } from './ports';
import { matchPreset } from './presets';
import { AUDIO_CODECS, type AudioCodec, type ThorSettings } from './types';

interface ParsedLegacySettings {
  bottomWidth?: number;
  bottomHeight?: number;
  bottomDensity?: number;
  topBitrateMbps?: number;
  bottomBitrateMbps?: number;
  audioCodec?: AudioCodec;
  bottomWinY?: number;
  bottomDisplayId?: number;
}

interface LegacyParseResult {
  values: ParsedLegacySettings;
  importedKeys: string[];
  warnings: string[];
}

interface LegacyImportResult {
  imported: boolean;
  sourcePath?: string;
  settings: ThorSettings;
  importedKeys: string[];
  warnings: string[];
}

type NumericField = Exclude<keyof ParsedLegacySettings, 'audioCodec'>;
const numericSettings: Record<string, [NumericField, number, number]> = {
  BOTTOM_WIDTH: ['bottomWidth', 320, 3840],
  BOTTOM_HEIGHT: ['bottomHeight', 320, 3840],
  BOTTOM_DENSITY: ['bottomDensity', 100, 640],
  TOP_BITRATE: ['topBitrateMbps', 4, 150],
  BOTTOM_BITRATE: ['bottomBitrateMbps', 2, 100],
  BOTTOM_WIN_Y: ['bottomWinY', -16384, 16384],
  BOTTOM_DISPLAY_ID: ['bottomDisplayId', 1, 64],
};

function stripOuterQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1).trim();
  }
  return value;
}

function parseIntegerInRange(raw: string, min: number, max: number): number | null {
  if (!/^-?\d+$/.test(raw)) {
    return null;
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    return null;
  }
  return n;
}

export function parseBitrateToMbps(raw: string, minMbps: number, maxMbps: number): number | null {
  const match = /^(\d+)\s*([GgMmKk])?$/.exec(raw.trim());
  if (!match?.[1]) {
    return null;
  }
  const numeric = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) {
    return null;
  }
  const unit = match[2]?.toUpperCase();
  let mbps: number;
  // Bare rates in settings.txt are bits per second. Keep older small Mbps values.
  if (unit === 'K' || (!unit && numeric > maxMbps)) {
    const divisor = unit === 'K' ? 1000 : 1_000_000;
    if (numeric < minMbps * divisor || numeric > maxMbps * divisor) {
      return null;
    }
    mbps = Math.round(numeric / divisor);
  } else if (unit === 'G') {
    mbps = numeric * 1000;
    if (!Number.isSafeInteger(mbps)) {
      return null;
    }
  } else {
    mbps = numeric;
  }
  if (mbps < minMbps || mbps > maxMbps) {
    return null;
  }
  return mbps;
}

export function parseLegacySettings(rawContent: string): LegacyParseResult {
  const values: ParsedLegacySettings = {};
  const importedKeySet = new Set<string>();
  const warnings: string[] = [];

  for (const [i, line] of rawContent.split(/\r\n?|\n/).entries()) {
    const lineNum = i + 1;
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) {
      warnings.push(`Line ${lineNum}: ignoring malformed entry.`);
      continue;
    }

    const key = trimmed.slice(0, eqIdx).trim().toUpperCase();
    const rawVal = stripOuterQuotes(trimmed.slice(eqIdx + 1).trim());

    if (rawVal.length === 0) {
      warnings.push(`Line ${lineNum}: empty value for '${key}'.`);
      continue;
    }

    if (key === 'AUDIO_CODEC') {
      const codec = rawVal.toLowerCase() as AudioCodec;
      if (!AUDIO_CODECS.includes(codec)) {
        warnings.push(`Line ${lineNum}: unsupported AUDIO_CODEC '${rawVal}'.`);
        continue;
      }
      values.audioCodec = codec;
    } else {
      if (key === 'TOP_DISPLAY_ID' || key === 'DEVICE_SERIAL' || key === 'WAIT_TIMEOUT') continue;
      const rule = numericSettings[key];
      if (!rule) {
        warnings.push(`Line ${lineNum}: ignoring unknown legacy key '${key}'.`);
        continue;
      }
      const [field, min, max] = rule;
      const bitrate = key.endsWith('_BITRATE');
      const parsed = bitrate
        ? parseBitrateToMbps(rawVal, min, max)
        : parseIntegerInRange(rawVal, min, max);
      if (parsed === null) {
        const unit = bitrate ? 'M' : '';
        const separator = key === 'BOTTOM_WIN_Y' ? ' to ' : '-';
        const range = `${min}${unit}${separator}${max}${unit}`;
        const expected = key === 'BOTTOM_DISPLAY_ID' ? '' : ` (expected ${range})`;
        warnings.push(`Line ${lineNum}: invalid ${key} '${rawVal}'${expected}.`);
        continue;
      }
      values[field] = parsed;
    }
    importedKeySet.add(key);
  }

  return { values, importedKeys: Array.from(importedKeySet), warnings };
}

export async function importLegacySettingsOnce(params: {
  settings: ThorSettings;
  searchPaths: readonly string[];
  fs: FileSystemPort;
  clock: Clock;
  logger?: LogBuffer;
}): Promise<LegacyImportResult> {
  const { settings, searchPaths, fs, clock, logger } = params;

  const skipped: LegacyImportResult = { imported: false, settings, importedKeys: [], warnings: [] };
  if (settings.migration.legacyConfigImported) return skipped;

  let foundPath: string | undefined;
  for (const candidate of searchPaths) {
    if (await fs.exists(candidate)) {
      foundPath = candidate;
      break;
    }
  }

  if (!foundPath) return skipped;

  let rawContent: string;
  try {
    rawContent = await fs.readFile(foundPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to read legacy config';
    logger?.warn('settings', `Could not read legacy settings file: ${msg}`);
    return { ...skipped, warnings: [msg] };
  }

  const parsed = parseLegacySettings(rawContent);
  for (const warning of parsed.warnings) {
    logger?.warn('settings', `Legacy config warning: ${warning}`);
  }

  if (!parsed.importedKeys.length) return { ...skipped, warnings: parsed.warnings };

  const { bottomWinY, bottomDisplayId, topBitrateMbps, bottomBitrateMbps, audioCodec, ...dimensions } =
    parsed.values;
  const nextDisplay = { ...settings.display, ...dimensions };
  if (bottomWinY !== undefined) nextDisplay.manualBottomWindowY = bottomWinY;
  if (bottomDisplayId !== undefined) {
    nextDisplay.bottomDisplayIdOverride = bottomDisplayId;
    if (bottomDisplayId !== 4) nextDisplay.bottomDisplayIdMode = 'manual';
  }

  const nextStream = {
    ...settings.stream,
    topBitrateMbps: topBitrateMbps ?? settings.stream.topBitrateMbps,
    bottomBitrateMbps: bottomBitrateMbps ?? settings.stream.bottomBitrateMbps,
    audioCodec: audioCodec ?? settings.stream.audioCodec,
  };

  const nextPreset = matchPreset({ profiles: settings.profiles, stream: nextStream, display: nextDisplay });

  const migrated: ThorSettings = {
    ...settings,
    preset: nextPreset,
    display: nextDisplay,
    stream: nextStream,
    migration: {
      legacyConfigImported: true,
      legacyConfigImportedAt: clock.isoNow(),
    },
  };

  logger?.info('settings', `Imported legacy config/settings.txt (${parsed.importedKeys.length} keys)`, {
    importedCount: parsed.importedKeys.length,
    preset: nextPreset,
  });

  return {
    imported: true,
    sourcePath: foundPath,
    settings: migrated,
    importedKeys: parsed.importedKeys,
    warnings: parsed.warnings,
  };
}
