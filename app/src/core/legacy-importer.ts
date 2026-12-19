import type { LogBuffer } from './log-buffer';
import type { Clock, FileSystemPort } from './ports';
import { inferMatchingPreset } from './presets';
import type { AudioCodec, ThorSettings } from './types';

export interface ParsedLegacySettings {
  bottomWidth?: number;
  bottomHeight?: number;
  bottomDensity?: number;
  topBitrateMbps?: number;
  bottomBitrateMbps?: number;
  audioCodec?: AudioCodec;
  bottomWinY?: number;
  bottomDisplayId?: number;
}

export interface LegacyParseResult {
  values: ParsedLegacySettings;
  importedKeys: string[];
  warnings: string[];
}

export interface LegacyImportResult {
  imported: boolean;
  sourcePath?: string;
  settings: ThorSettings;
  importedKeys: string[];
  warnings: string[];
}

const AUDIO_CODEC_ALLOWLIST = new Set<AudioCodec>(['raw', 'opus', 'aac', 'flac', 'none']);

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
  const unit = match[2]?.toUpperCase() ?? 'M';
  let mbps: number;
  if (unit === 'K') {
    if (numeric < minMbps * 1000 || numeric > maxMbps * 1000) {
      return null;
    }
    mbps = Math.round(numeric / 1000);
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

  const normalizedContent = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent;
  const lines = normalizedContent.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const trimmed = lines[i]?.trim() ?? '';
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

    switch (key) {
      case 'BOTTOM_WIDTH': {
        const parsed = parseIntegerInRange(rawVal, 320, 3840);
        if (parsed === null) {
          warnings.push(`Line ${lineNum}: invalid BOTTOM_WIDTH '${rawVal}' (expected 320-3840).`);
        } else {
          values.bottomWidth = parsed;
          importedKeySet.add(key);
        }
        break;
      }
      case 'BOTTOM_HEIGHT': {
        const parsed = parseIntegerInRange(rawVal, 320, 3840);
        if (parsed === null) {
          warnings.push(`Line ${lineNum}: invalid BOTTOM_HEIGHT '${rawVal}' (expected 320-3840).`);
        } else {
          values.bottomHeight = parsed;
          importedKeySet.add(key);
        }
        break;
      }
      case 'BOTTOM_DENSITY': {
        const parsed = parseIntegerInRange(rawVal, 100, 640);
        if (parsed === null) {
          warnings.push(`Line ${lineNum}: invalid BOTTOM_DENSITY '${rawVal}' (expected 100-640).`);
        } else {
          values.bottomDensity = parsed;
          importedKeySet.add(key);
        }
        break;
      }
      case 'TOP_BITRATE': {
        const parsed = parseBitrateToMbps(rawVal, 4, 150);
        if (parsed === null) {
          warnings.push(`Line ${lineNum}: invalid TOP_BITRATE '${rawVal}' (expected 4M-150M).`);
        } else {
          values.topBitrateMbps = parsed;
          importedKeySet.add(key);
        }
        break;
      }
      case 'BOTTOM_BITRATE': {
        const parsed = parseBitrateToMbps(rawVal, 2, 100);
        if (parsed === null) {
          warnings.push(`Line ${lineNum}: invalid BOTTOM_BITRATE '${rawVal}' (expected 2M-100M).`);
        } else {
          values.bottomBitrateMbps = parsed;
          importedKeySet.add(key);
        }
        break;
      }
      case 'AUDIO_CODEC': {
        const normalized = rawVal.toLowerCase() as AudioCodec;
        if (!AUDIO_CODEC_ALLOWLIST.has(normalized)) {
          warnings.push(`Line ${lineNum}: unsupported AUDIO_CODEC '${rawVal}'.`);
        } else {
          values.audioCodec = normalized;
          importedKeySet.add(key);
        }
        break;
      }
      case 'BOTTOM_WIN_Y': {
        const parsed = parseIntegerInRange(rawVal, -16384, 16384);
        if (parsed === null) {
          warnings.push(
            `Line ${lineNum}: invalid BOTTOM_WIN_Y '${rawVal}' (expected -16384 to 16384).`,
          );
        } else {
          values.bottomWinY = parsed;
          importedKeySet.add(key);
        }
        break;
      }
      case 'BOTTOM_DISPLAY_ID': {
        const parsed = parseIntegerInRange(rawVal, 0, 64);
        if (parsed === null) {
          warnings.push(`Line ${lineNum}: invalid BOTTOM_DISPLAY_ID '${rawVal}'.`);
        } else {
          values.bottomDisplayId = parsed;
          importedKeySet.add(key);
        }
        break;
      }
      case 'TOP_DISPLAY_ID':
      case 'DEVICE_SERIAL':
      case 'WAIT_TIMEOUT':
        // Known CLI-only legacy settings; ignore quietly without warning
        break;
      default:
        warnings.push(`Line ${lineNum}: ignoring unknown legacy key '${key}'.`);
        break;
    }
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

  if (settings.migration.legacyConfigImported) {
    return {
      imported: false,
      settings,
      importedKeys: [],
      warnings: [],
    };
  }

  let foundPath: string | undefined;
  for (const candidate of searchPaths) {
    if (await fs.exists(candidate)) {
      foundPath = candidate;
      break;
    }
  }

  if (!foundPath) {
    return {
      imported: false,
      settings,
      importedKeys: [],
      warnings: [],
    };
  }

  let rawContent: string;
  try {
    rawContent = await fs.readFile(foundPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to read legacy config';
    logger?.warn('settings', `Could not read legacy settings file: ${msg}`);
    return {
      imported: false,
      settings,
      importedKeys: [],
      warnings: [msg],
    };
  }

  const parsed = parseLegacySettings(rawContent);
  for (const warning of parsed.warnings) {
    logger?.warn('settings', `Legacy config warning: ${warning}`);
  }

  const nextDisplay = {
    ...settings.display,
    ...(parsed.values.bottomWidth !== undefined ? { bottomWidth: parsed.values.bottomWidth } : {}),
    ...(parsed.values.bottomHeight !== undefined
      ? { bottomHeight: parsed.values.bottomHeight }
      : {}),
    ...(parsed.values.bottomDensity !== undefined
      ? { bottomDensity: parsed.values.bottomDensity }
      : {}),
    ...(parsed.values.bottomWinY !== undefined
      ? { manualBottomWindowY: parsed.values.bottomWinY }
      : {}),
    ...(parsed.values.bottomDisplayId !== undefined
      ? {
          bottomDisplayIdOverride: parsed.values.bottomDisplayId,
          ...(parsed.values.bottomDisplayId !== 4 ? { bottomDisplayIdMode: 'manual' as const } : {}),
        }
      : {}),
  };

  const nextStream = {
    ...settings.stream,
    ...(parsed.values.topBitrateMbps !== undefined
      ? { topBitrateMbps: parsed.values.topBitrateMbps }
      : {}),
    ...(parsed.values.bottomBitrateMbps !== undefined
      ? { bottomBitrateMbps: parsed.values.bottomBitrateMbps }
      : {}),
    ...(parsed.values.audioCodec !== undefined ? { audioCodec: parsed.values.audioCodec } : {}),
  };

  const streamMatchesMaximum =
    nextStream.topBitrateMbps === 99 &&
    nextStream.bottomBitrateMbps === 48 &&
    nextStream.audioCodec === 'raw';

  const nextPreset = streamMatchesMaximum ? 'maximum-99m' : inferMatchingPreset(nextStream);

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
