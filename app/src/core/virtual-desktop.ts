import type { CommandRunner, ExecResult } from './command-runner';
import type { LogBuffer } from './log-buffer';
import type { Clock } from './ports';
import { SystemClock } from './ports';
import type { BundledToolPaths } from './types';

export const DEFAULT_VIRTUAL_DESKTOP_NAME = 'ThorDDD';

const VD_ERROR_PATTERN = /comexception|exception|not\s+supported|error|failed|unable\s+to/i;
const VD_EXPLICIT_EXCEPTION_PATTERN =
  /\bcomexception\b|\bsystem\.[a-z0-9_.]*exception\b|\bunhandled\s+exception\b/i;
const VD_ERROR_LINE_PREFIX_PATTERN =
  /^(?:error\b|failed\b|unable\s+to\b|exception\b|fatal\b|cannot\b)/i;
const VD_SUCCESS_LINE_PATTERN =
  /^(?:current\s+desktop\b|new\s+desktop\b|created\b|switched\s+to\b|removed\b)/i;
const VD_SUCCESS_OUTPUT_PATTERN = /new\s+desktop|created|switched\s+to|desktop\s+number\s+\d+/i;

function sanitizeDesktopName(rawName: string | undefined): string {
  if (typeof rawName !== 'string') {
    return DEFAULT_VIRTUAL_DESKTOP_NAME;
  }
  const cleaned = rawName.replace(/[\u0000-\u001f\u007f]+/g, '').trim();
  return cleaned.length > 0 ? cleaned : DEFAULT_VIRTUAL_DESKTOP_NAME;
}

function isStdoutErrorLine(rawLine: string): boolean {
  const line = rawLine.trim();
  if (line.length === 0) {
    return false;
  }
  if (VD_EXPLICIT_EXCEPTION_PATTERN.test(line)) {
    return true;
  }
  if (VD_ERROR_LINE_PREFIX_PATTERN.test(line)) {
    return true;
  }
  const withoutQuotedNames = line.replace(/'[^']*'|"[^"]*"/g, "''");
  if (VD_SUCCESS_LINE_PATTERN.test(withoutQuotedNames)) {
    return false;
  }
  return VD_ERROR_PATTERN.test(withoutQuotedNames);
}

function hasStdoutError(stdout: string): boolean {
  return stdout.split(/\r?\n/).some((line) => isStdoutErrorLine(line));
}

export interface VirtualDesktopCreateResult {
  created: boolean;
  createdName?: string;
  originalIndex?: number;
  warning?: string;
}

export interface VirtualDesktopCleanupResult {
  switched: boolean;
  removed: boolean;
  warnings: string[];
}

export function parseCurrentDesktopResult(result: ExecResult): { ok: boolean; index: number } {
  if (result.timedOut || result.exitCode === null || result.exitCode < 0) {
    return { ok: false, index: 0 };
  }
  if (VD_ERROR_PATTERN.test(result.stderr) || hasStdoutError(result.stdout)) {
    return { ok: false, index: 0 };
  }
  const match = /desktop\s+number\s+(\d+)/i.exec(result.stdout);
  if (match?.[1]) {
    return { ok: true, index: Number.parseInt(match[1], 10) };
  }
  return { ok: true, index: result.exitCode };
}

function isCreateCommandSuccessful(result: ExecResult): boolean {
  if (result.timedOut || result.exitCode === null || result.exitCode < 0) {
    return false;
  }
  if (VD_ERROR_PATTERN.test(result.stderr) || hasStdoutError(result.stdout)) {
    return false;
  }
  if (result.exitCode === 0) {
    return true;
  }
  return VD_SUCCESS_OUTPUT_PATTERN.test(result.stdout);
}

function isCleanupCommandSuccessful(result: ExecResult): boolean {
  if (result.timedOut || result.exitCode === null || result.exitCode < 0) {
    return false;
  }
  if (VD_ERROR_PATTERN.test(result.stderr) || hasStdoutError(result.stdout)) {
    return false;
  }
  return result.exitCode === 0 || VD_SUCCESS_OUTPUT_PATTERN.test(result.stdout);
}

export class VirtualDesktopManager {
  private readonly runner: CommandRunner;
  private readonly tools: BundledToolPaths;
  private readonly clock: Clock;
  private readonly logger?: LogBuffer;

  constructor(deps: {
    runner: CommandRunner;
    tools: BundledToolPaths;
    clock?: Clock;
    logger?: LogBuffer;
  }) {
    this.runner = deps.runner;
    this.tools = deps.tools;
    this.clock = deps.clock ?? new SystemClock();
    this.logger = deps.logger;
  }

  async getCurrentDesktopIndex(signal?: AbortSignal): Promise<{ ok: boolean; index: number }> {
    const res = await this.runner.exec(this.tools.virtualDesktopPath, ['/GetCurrentDesktop'], {
      cwd: this.tools.binDir,
      timeoutMs: 5_000,
      signal,
    });
    return parseCurrentDesktopResult(res);
  }

  async createAndSwitch(options?: {
    desktopName?: string;
    settleMs?: number;
    signal?: AbortSignal;
  }): Promise<VirtualDesktopCreateResult> {
    const desktopName = sanitizeDesktopName(options?.desktopName);
    const current = await this.getCurrentDesktopIndex(options?.signal);
    if (!current.ok) {
      const warning =
        'VD_UNAVAILABLE: Could not query current Windows Virtual Desktop; continuing on active desktop.';
      this.logger?.warn('vd', warning);
      return { created: false, warning };
    }

    const createRes = await this.runner.exec(
      this.tools.virtualDesktopPath,
      ['/New', `/Name:${desktopName}`, '/Switch:LAST'],
      {
        cwd: this.tools.binDir,
        timeoutMs: 5_000,
        signal: options?.signal,
      },
    );

    if (!isCreateCommandSuccessful(createRes)) {
      const detail = createRes.stderr.trim() || `exit ${String(createRes.exitCode)}`;
      const warning = `VD_UNAVAILABLE: Dedicated Virtual Desktop creation failed (${detail}); continuing on active desktop.`;
      this.logger?.warn('vd', warning, { exitCode: createRes.exitCode ?? -1 });
      return { created: false, warning };
    }

    const settleMs = options?.settleMs ?? 1_000;
    if (settleMs > 0) {
      await this.clock.sleep(settleMs, options?.signal);
    }

    this.logger?.info('vd', `Switched to dedicated Virtual Desktop '${desktopName}'`, {
      desktopName,
      originalIndex: current.index,
    });
    return {
      created: true,
      createdName: desktopName,
      originalIndex: current.index,
    };
  }

  async restoreAndRemove(options: {
    originalIndex?: number;
    desktopName?: string;
  }): Promise<VirtualDesktopCleanupResult> {
    const targetIndex =
      typeof options.originalIndex === 'number' &&
      Number.isInteger(options.originalIndex) &&
      options.originalIndex >= 0
        ? options.originalIndex
        : 0;
    const desktopName = sanitizeDesktopName(options.desktopName);
    const warnings: string[] = [];

    let switched = false;
    const switchRes = await this.runner.exec(
      this.tools.virtualDesktopPath,
      [`/Switch:${targetIndex}`],
      { cwd: this.tools.binDir, timeoutMs: 5_000 },
    );

    if (isCleanupCommandSuccessful(switchRes)) {
      switched = true;
    } else if (targetIndex !== 0) {
      const fallbackRes = await this.runner.exec(this.tools.virtualDesktopPath, ['/Switch:0'], {
        cwd: this.tools.binDir,
        timeoutMs: 5_000,
      });
      if (isCleanupCommandSuccessful(fallbackRes)) {
        switched = true;
      } else {
        const msg = `Failed to switch back to desktop ${targetIndex} or fallback 0`;
        warnings.push(msg);
        this.logger?.warn('vd', msg);
      }
    } else {
      const msg = `Failed to switch back to desktop ${targetIndex}`;
      warnings.push(msg);
      this.logger?.warn('vd', msg);
    }

    const removeRes = await this.runner.exec(
      this.tools.virtualDesktopPath,
      [`/Remove:${desktopName}`],
      { cwd: this.tools.binDir, timeoutMs: 5_000 },
    );
    const removed = isCleanupCommandSuccessful(removeRes);
    if (!removed) {
      const msg = `Failed to remove Virtual Desktop '${desktopName}'`;
      warnings.push(msg);
      this.logger?.warn('vd', msg);
    } else {
      this.logger?.info('vd', `Restored desktop ${targetIndex} and removed '${desktopName}'`, {
        originalIndex: targetIndex,
        desktopName,
      });
    }

    return { switched, removed, warnings };
  }
}
