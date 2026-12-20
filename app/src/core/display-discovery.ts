import type { AdbClient } from './adb-client';
import type { CommandRunner } from './command-runner';
import type { LogBuffer } from './log-buffer';
import { SleepAbortedError } from './ports';
import { buildToolChildEnv } from './tool-resolver';
import type { AndroidDisplayInfo, BundledToolPaths, ThorSettings } from './types';

const DEFAULT_FALLBACK_DISPLAY_ID = 4;

type DisplayType = AndroidDisplayInfo['type'];

function parseDisplayType(block: string): DisplayType {
  const match = /\btype\s+(INTERNAL|EXTERNAL|VIRTUAL)\b/i.exec(block);
  if (!match?.[1]) {
    return 'UNKNOWN';
  }
  const upper = match[1].toUpperCase();
  if (upper === 'INTERNAL' || upper === 'EXTERNAL' || upper === 'VIRTUAL') {
    return upper;
  }
  return 'UNKNOWN';
}

function parseDisplayName(block: string, fallbackId: number): string {
  const quoted = /"([^"]+)"/.exec(block);
  if (quoted?.[1]) {
    return quoted[1].trim();
  }
  return `Display ${fallbackId}`;
}

function parseDimensions(block: string): { width: number; height: number } {
  const realMatch = /\breal\s+(\d+)\s*x\s*(\d+)/i.exec(block);
  if (realMatch?.[1] && realMatch[2]) {
    return {
      width: Number.parseInt(realMatch[1], 10),
      height: Number.parseInt(realMatch[2], 10),
    };
  }
  const genericMatch = /\b(\d{3,5})\s*x\s*(\d{3,5})\b/.exec(block);
  if (genericMatch?.[1] && genericMatch[2]) {
    return {
      width: Number.parseInt(genericMatch[1], 10),
      height: Number.parseInt(genericMatch[2], 10),
    };
  }
  return { width: 0, height: 0 };
}

function parseDensity(block: string): number | undefined {
  const match = /\bdensity\s+(\d+)(?:\s*dpi)?\b/i.exec(block);
  if (!match?.[1]) {
    return undefined;
  }
  const dpi = Number.parseInt(match[1], 10);
  return Number.isFinite(dpi) ? dpi : undefined;
}

function mergeDisplayInfo(
  existing: AndroidDisplayInfo | undefined,
  incoming: AndroidDisplayInfo,
): AndroidDisplayInfo {
  if (!existing) {
    return incoming;
  }
  return {
    id: existing.id,
    name: existing.name.startsWith('Display ') && !incoming.name.startsWith('Display ')
      ? incoming.name
      : existing.name,
    type: existing.type === 'UNKNOWN' ? incoming.type : existing.type,
    width: existing.width > 0 ? existing.width : incoming.width,
    height: existing.height > 0 ? existing.height : incoming.height,
    densityDpi: existing.densityDpi ?? incoming.densityDpi,
    isDefault: existing.isDefault || incoming.isDefault,
    source: existing.source,
  };
}

function extractBraceBlocks(source: string, prefix: string): string[] {
  const blocks: string[] = [];
  let searchFrom = 0;

  while (searchFrom < source.length) {
    const startIdx = source.indexOf(prefix, searchFrom);
    if (startIdx === -1) {
      break;
    }
    const bodyStart = startIdx + prefix.length;
    let depth = 1;
    let cursor = bodyStart;
    while (cursor < source.length && depth > 0) {
      const ch = source[cursor];
      if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
      }
      cursor += 1;
    }
    if (depth === 0) {
      blocks.push(source.slice(bodyStart, cursor - 1));
      searchFrom = cursor;
    } else {
      searchFrom = bodyStart;
    }
  }

  return blocks;
}

export function parseDumpsysDisplay(stdout: string): AndroidDisplayInfo[] {
  const byId = new Map<number, AndroidDisplayInfo>();

  // Pass 1: Direct DisplayInfo{...} blocks containing `displayId <N>` (supports nested `{...}` blocks)
  for (const body of extractBraceBlocks(stdout, 'DisplayInfo{')) {
    const idMatch = /\bdisplayId\s+(\d+)\b/i.exec(body);
    if (!idMatch?.[1]) {
      continue;
    }
    const id = Number.parseInt(idMatch[1], 10);
    const dims = parseDimensions(body);
    const densityDpi = parseDensity(body);
    const info: AndroidDisplayInfo = {
      id,
      name: parseDisplayName(body, id),
      type: parseDisplayType(body),
      width: dims.width,
      height: dims.height,
      ...(densityDpi !== undefined ? { densityDpi } : {}),
      isDefault: id === 0 || /\bFLAG_DEFAULT_DISPLAY\b/.test(body),
      source: 'dumpsys',
    };
    byId.set(id, mergeDisplayInfo(byId.get(id), info));
  }

  // Pass 2: Contextual line scan associating Display Id=<N> / mDisplayId=<N> with DisplayDeviceInfo{...}
  const lines = stdout.split(/\r?\n/);
  let currentId: number | null = null;
  let currentIdIndent = -1;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      currentId = null;
      currentIdIndent = -1;
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    const isDisplayDeviceLine = line.startsWith('DisplayDeviceInfo{');
    if (indent === 0 && !isDisplayDeviceLine) {
      currentId = null;
      currentIdIndent = -1;
    } else if (currentId !== null && indent < currentIdIndent) {
      currentId = null;
      currentIdIndent = -1;
    }

    const headerIdMatch =
      /(?:^Display\s+Id\s*=\s*(\d+)|^Display\s+(\d+)\s*:|\bmDisplayId\s*=\s*(\d+))/i.exec(line);
    if (headerIdMatch) {
      const idStr = headerIdMatch[1] ?? headerIdMatch[2] ?? headerIdMatch[3];
      if (idStr !== undefined) {
        currentId = Number.parseInt(idStr, 10);
        currentIdIndent = indent;
      }
    }

    if (currentId !== null) {
      for (const body of extractBraceBlocks(line, 'DisplayDeviceInfo{')) {
        const dims = parseDimensions(body);
        const densityDpi = parseDensity(body);
        const info: AndroidDisplayInfo = {
          id: currentId,
          name: parseDisplayName(body, currentId),
          type: parseDisplayType(body),
          width: dims.width,
          height: dims.height,
          ...(densityDpi !== undefined ? { densityDpi } : {}),
          isDefault: currentId === 0 || /\bFLAG_DEFAULT_DISPLAY\b/.test(body),
          source: 'dumpsys',
        };
        byId.set(currentId, mergeDisplayInfo(byId.get(currentId), info));
      }
    }
  }

  return Array.from(byId.values()).sort((a, b) => a.id - b.id);
}

export function parseScrcpyListDisplays(stdout: string): AndroidDisplayInfo[] {
  const results: AndroidDisplayInfo[] = [];
  const seen = new Set<number>();
  const lines = stdout.split(/\r?\n/);

  for (const rawLine of lines) {
    const match = /--display-id=(\d+)\s+\((\d+)x(\d+)\)(?:\s+(.*))?/.exec(rawLine);
    if (!match?.[1] || !match[2] || !match[3]) {
      continue;
    }
    const id = Number.parseInt(match[1], 10);
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const width = Number.parseInt(match[2], 10);
    const height = Number.parseInt(match[3], 10);
    const trailingName = match[4]?.trim();
    results.push({
      id,
      name: trailingName || (id === 0 ? 'Primary Display' : `Secondary Display ${id}`),
      type: 'UNKNOWN',
      width,
      height,
      isDefault: id === 0,
      source: 'scrcpy-list',
    });
  }

  return results.sort((a, b) => a.id - b.id);
}

export function selectSecondaryDisplay(
  candidates: readonly AndroidDisplayInfo[],
): AndroidDisplayInfo | undefined {
  const eligible = candidates.filter(
    (d) => d.id !== 0 && !d.isDefault && d.type !== 'VIRTUAL',
  );
  if (eligible.length === 0) {
    return undefined;
  }

  const internals = eligible.filter((d) => d.type === 'INTERNAL');
  const pool = internals.length > 0 ? internals : eligible;

  const preferredFour = pool.find((d) => d.id === DEFAULT_FALLBACK_DISPLAY_ID);
  if (preferredFour) {
    return preferredFour;
  }

  return [...pool].sort((a, b) => a.id - b.id)[0];
}

export class DisplayDiscoveryService {
  private readonly adb: AdbClient;
  private readonly runner: CommandRunner;
  private readonly tools: BundledToolPaths;
  private readonly logger?: LogBuffer;

  constructor(deps: {
    adb: AdbClient;
    runner: CommandRunner;
    tools: BundledToolPaths;
    logger?: LogBuffer;
  }) {
    this.adb = deps.adb;
    this.runner = deps.runner;
    this.tools = deps.tools;
    this.logger = deps.logger;
  }

  async discoverBottomDisplay(
    serial: string,
    settings: ThorSettings,
    signal?: AbortSignal,
  ): Promise<AndroidDisplayInfo> {
    if (settings.display.bottomDisplayIdMode === 'manual') {
      const overrideId = settings.display.bottomDisplayIdOverride;
      this.logger?.info('adb', `Using manual secondary display override ID ${overrideId}`, {
        displayId: overrideId,
      });
      return {
        id: overrideId,
        name: `Secondary Display (Manual ID ${overrideId})`,
        type: 'INTERNAL',
        width: settings.display.bottomWidth,
        height: settings.display.bottomHeight,
        densityDpi: settings.display.bottomDensity,
        isDefault: overrideId === 0,
        source: 'override',
      };
    }

    if (signal?.aborted) {
      throw new SleepAbortedError('Display discovery aborted');
    }

    // Tier 1: dumpsys display
    const excludedIds = new Set<number>();
    const dumpsysRes = await this.adb.dumpsysDisplay(serial, signal);
    if (signal?.aborted) {
      throw new SleepAbortedError('Display discovery aborted');
    }
    if (dumpsysRes.exitCode === 0 && !dumpsysRes.timedOut && dumpsysRes.stdout.trim().length > 0) {
      const parsed = parseDumpsysDisplay(dumpsysRes.stdout);
      const selected = selectSecondaryDisplay(parsed);
      if (selected) {
        this.logger?.info('adb', `Discovered secondary display ID ${selected.id} via dumpsys`, {
          displayId: selected.id,
          source: 'dumpsys',
        });
        return selected;
      }

      // Every parsed display was ineligible. scrcpy omits the type and default flag.
      for (const display of parsed) {
        excludedIds.add(display.id);
      }
    }

    // Tier 2: scrcpy --list-displays
    const scrcpyRes = await this.runner.exec(
      this.tools.scrcpyPath,
      [`--serial=${serial}`, '--list-displays'],
      {
        cwd: this.tools.binDir,
        env: buildToolChildEnv(this.tools),
        timeoutMs: 8_000,
        signal,
      },
    );
    if (signal?.aborted) {
      throw new SleepAbortedError('Display discovery aborted');
    }
    if (scrcpyRes.exitCode === 0 && !scrcpyRes.timedOut) {
      const combined = `${scrcpyRes.stdout}\n${scrcpyRes.stderr}`;
      const parsed = parseScrcpyListDisplays(combined).filter((d) => !excludedIds.has(d.id));
      const selected = selectSecondaryDisplay(parsed);
      if (selected) {
        this.logger?.info(
          'adb',
          `Discovered secondary display ID ${selected.id} via scrcpy --list-displays`,
          { displayId: selected.id, source: 'scrcpy-list' },
        );
        return selected;
      }
    }

    if (excludedIds.has(DEFAULT_FALLBACK_DISPLAY_ID)) {
      throw new Error(
        `No eligible secondary display found. dumpsys marked fallback ID ${DEFAULT_FALLBACK_DISPLAY_ID} as virtual or default.`,
      );
    }

    this.logger?.info(
      'adb',
      `Secondary display auto-discovery fell back to default ID ${DEFAULT_FALLBACK_DISPLAY_ID}`,
      { displayId: DEFAULT_FALLBACK_DISPLAY_ID, source: 'fallback' },
    );
    return {
      id: DEFAULT_FALLBACK_DISPLAY_ID,
      name: 'Secondary Display (Default)',
      type: 'INTERNAL',
      width: 720,
      height: 1920,
      isDefault: false,
      source: 'fallback',
    };
  }
}
