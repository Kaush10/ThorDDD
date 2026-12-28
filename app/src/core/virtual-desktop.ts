import type { CommandRunner, ExecResult } from './command-runner';
import type { LogBuffer } from './log-buffer';
import type { BundledToolPaths } from './types';

export const DEFAULT_VIRTUAL_DESKTOP_NAME = 'ThorDDD';

const VD_ERROR_PATTERN = /comexception|exception|not\s+supported|error|failed|unable\s+to/i;
const VD_EXPLICIT_EXCEPTION_PATTERN =
  /\bcomexception\b|\bsystem\.[a-z0-9_.]*exception\b|\bunhandled\s+exception\b/i;
const VD_ERROR_LINE_PREFIX_PATTERN =
  /^(?:error\b|failed\b|unable\s+to\b|exception\b|fatal\b|cannot\b|could not\b)/i;
const SWITCH_OUTPUT = /^(?:switched to desktop '.*' \(desktop number (\d+)\)|switching to virtual desktop number (\d+))$/i;
const CREATE_OUTPUT = /^(?:new desktop|created desktop|switched to|switching to virtual desktop number)\b/im;
const REMOVE_OUTPUT = /^(?:removed desktop '.*' \(desktop number \d+\)|removing virtual desktop number \d+)$/i;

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
  return VD_ERROR_PATTERN.test(withoutQuotedNames);
}

function hasStdoutError(stdout: string): boolean {
  return stdout.split(/\r?\n/).some(isStdoutErrorLine);
}

interface VirtualDesktopCreateResult {
  created: boolean;
  createdName?: string;
  originalIndex?: number;
  warning?: string;
  cleanupPending?: boolean;
}

interface VirtualDesktopCleanupResult {
  switched: boolean;
  removed: boolean;
  warnings: string[];
}

function completed(result: ExecResult): boolean {
  // Windows can report a negative exit as an unsigned DWORD. Positive indices are valid.
  return !result.timedOut && !result.stderr.trim() && result.exitCode !== null &&
    result.exitCode >= 0 && result.exitCode <= 0x7fffffff;
}

export function parseCurrentDesktopResult(result: ExecResult): { ok: boolean; index: number } {
  if (!completed(result)) return { ok: false, index: 0 };
  const match = /^Current desktop:\s*(?:'.*' \(desktop number (\d+)\)|(\d+))$/i.exec(
    result.stdout.trim(),
  );
  if (!match) return { ok: false, index: 0 };
  const index = Number(match[1] ?? match[2]);
  return index <= 0x7fffffff ? { ok: true, index } : { ok: false, index: 0 };
}

function isCommandSuccessful(result: ExecResult, expected: RegExp, targetIndex?: number): boolean {
  if (!completed(result)) return false;
  const output = result.stdout.trim();
  if (!output) return result.exitCode === 0;
  const match = expected.exec(output);
  return !!match && (targetIndex === undefined || Number(match[1] ?? match[2]) === targetIndex);
}

export class VirtualDesktopManager {
  private readonly runner: CommandRunner;
  private readonly tools: BundledToolPaths;
  private readonly logger?: LogBuffer;

  constructor(deps: {
    runner: CommandRunner;
    tools: BundledToolPaths;
    logger?: LogBuffer;
  }) {
    this.runner = deps.runner;
    this.tools = deps.tools;
    this.logger = deps.logger;
  }

  private async run(args: string[], signal?: AbortSignal): Promise<ExecResult> {
    try {
      return await this.runner.exec(this.tools.virtualDesktopPath, args, {
        cwd: this.tools.binDir, timeoutMs: 5_000, signal,
      });
    } catch (err) {
      return { exitCode: null, stdout: '', stderr: String(err), timedOut: false };
    }
  }

  async createAndSwitch(options?: {
    desktopName?: string;
    signal?: AbortSignal;
    /** Runs right before the desktop is created, with the index to return to. */
    beforeCreate?: (originalIndex: number) => Promise<void>;
  }): Promise<VirtualDesktopCreateResult> {
    const desktopName = sanitizeDesktopName(options?.desktopName);
    const current = parseCurrentDesktopResult(await this.run(['/GetCurrentDesktop'], options?.signal));
    if (!current.ok) {
      const warning =
        'VD_UNAVAILABLE: Could not query current Windows Virtual Desktop; continuing on active desktop.';
      this.logger?.warn('vd', warning);
      return { created: false, warning };
    }

    await options?.beforeCreate?.(current.index);
    const createRes = await this.run(
      ['/New', `/Name:${desktopName}`, '/Switch:LAST'], options?.signal,
    );

    if (!isCommandSuccessful(createRes, CREATE_OUTPUT) || hasStdoutError(createRes.stdout)) {
      const detail = createRes.stderr.trim() || `exit ${String(createRes.exitCode)}`;
      const warning = `VD_UNAVAILABLE: Dedicated Virtual Desktop creation failed (${detail}); continuing on active desktop.`;
      this.logger?.warn('vd', warning, { exitCode: createRes.exitCode ?? -1 });
      // A timed-out or partially completed command may already have created the named desktop.
      const cleanupPending = createRes.timedOut ||
        /creating virtual desktop|new desktop|created desktop|set name of desktop/i.test(createRes.stdout);
      return { created: false, warning, cleanupPending };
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

    let returnedTo = targetIndex;
    let switched = isCommandSuccessful(await this.run([`/Switch:${targetIndex}`]), SWITCH_OUTPUT, targetIndex);
    if (!switched && targetIndex !== 0) {
      returnedTo = 0;
      switched = isCommandSuccessful(await this.run(['/Switch:0']), SWITCH_OUTPUT, 0);
    }
    if (!switched) {
      const msg = `Failed to switch back to desktop ${targetIndex}`;
      this.logger?.warn('vd', msg);
      return { switched, removed: false, warnings: [msg] };
    }

    const removeRes = await this.run([`/Remove:${desktopName}`]);
    // Replaying cleanup after a crash between removal and journal flush is safe.
    const absent = !removeRes.timedOut && removeRes.exitCode !== null && !removeRes.stderr.trim() &&
      removeRes.stdout.trim() === `Could not find virtual desktop with name containing '${desktopName}'`;
    const removed = absent || isCommandSuccessful(removeRes, REMOVE_OUTPUT);
    if (!removed) {
      const msg = `Failed to remove Virtual Desktop '${desktopName}'`;
      warnings.push(msg);
      this.logger?.warn('vd', msg);
    } else {
      this.logger?.info('vd', `Restored desktop ${returnedTo} and cleared '${desktopName}'`, {
        originalIndex: targetIndex,
        desktopName,
      });
    }

    return { switched, removed, warnings };
  }
}
