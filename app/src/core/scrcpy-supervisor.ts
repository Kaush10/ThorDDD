import type { CommandRunner, SpawnedProcess } from './command-runner';
import { LineRingBuffer } from './command-runner';
import type { LogBuffer } from './log-buffer';
import type { Clock } from './ports';
import { SystemClock } from './ports';
import { buildToolChildEnv } from './tool-resolver';
import type { BundledToolPaths, StreamIssues } from './types';

type ScreenRole = 'top' | 'bottom';

export interface SupervisedScrcpyProcess {
  readonly role: ScreenRole;
  readonly pid: number;
  readonly process: SpawnedProcess;
  readonly stderrBuffer: LineRingBuffer;
  readonly issues: StreamIssues & { lastWarning: string; lastError: string };
  alive: boolean;
  exitCode: number | null;
  disposeListeners(): void;
}

// scrcpy and its on-device server print WARN and above to stderr, the server with a "[server] " tag.
const STDERR_LEVEL = /^(?:\[server\] )?(WARN|ERROR|CRITICAL): /;

type PidVerificationStatus = 'scrcpy' | 'other' | 'not-found';

interface PidVerificationResult {
  status: PidVerificationStatus;
  imageName?: string;
}

interface StartupStabilityResult {
  ok: boolean;
  exitedRole?: ScreenRole;
  exitCode?: number | null;
  stderr?: string;
}

function parseCsvFields(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

function parseTasklistCsvForPid(stdout: string, targetPid: number): PidVerificationResult {
  const lines = stdout.split(/\r?\n/);
  const targetStr = String(targetPid);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0 || !line.startsWith('"')) {
      continue;
    }
    const fields = parseCsvFields(line);
    const imageName = fields[0]?.trim();
    const pidField = fields[1]?.trim();
    if (!imageName || pidField !== targetStr) {
      continue;
    }
    if (imageName.toLowerCase() === 'scrcpy.exe') {
      return { status: 'scrcpy', imageName };
    }
    return { status: 'other', imageName };
  }

  return { status: 'not-found' };
}

export class ScrcpySupervisor {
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

  spawnScreen(role: ScreenRole, args: string[]): SupervisedScrcpyProcess {
    const child = this.runner.spawn(this.tools.scrcpyPath, args, {
      cwd: this.tools.binDir,
      env: buildToolChildEnv(this.tools),
    });

    const issues = { warnings: 0, errors: 0, lastWarning: '', lastError: '' };
    const stderrBuffer = new LineRingBuffer(64, 4_096, (line) => {
      const level = STDERR_LEVEL.exec(line)?.[1];
      if (level === 'WARN') {
        issues.warnings += 1;
        issues.lastWarning = line;
      } else if (level) {
        issues.errors += 1;
        issues.lastError = line;
      }
    });

    const offStderr = child.onStderr((chunk) => stderrBuffer.pushChunk(chunk));

    const supervised: SupervisedScrcpyProcess = {
      role,
      pid: child.pid,
      process: child,
      stderrBuffer,
      issues,
      alive: child.pid > 0,
      exitCode: null,
      disposeListeners: offStderr,
    };

    void child.exited.then(({ exitCode }) => {
      supervised.alive = false;
      supervised.exitCode = exitCode;
    });

    return supervised;
  }

  async waitForStability(
    processes: readonly SupervisedScrcpyProcess[],
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<StartupStabilityResult> {
    const failure = (proc: SupervisedScrcpyProcess): StartupStabilityResult => ({
      ok: false,
      exitedRole: proc.role,
      exitCode: proc.exitCode,
      stderr: proc.stderrBuffer.getText(),
    });
    const exited = processes.find((proc) => !proc.alive);
    if (exited) return failure(exited);
    if (waitMs <= 0) return { ok: true };

    const timer = new AbortController();
    const sleepSignal = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
    try {
      return await Promise.race([
        ...processes.map((proc) => proc.process.exited.then(() => failure(proc))),
        this.clock.sleep(waitMs, sleepSignal).then(() => ({ ok: true })),
      ]);
    } finally {
      timer.abort();
    }
  }

  private async verifyPidIsScrcpy(pid: number): Promise<PidVerificationResult> {
    if (!Number.isInteger(pid) || pid <= 0) {
      return { status: 'not-found' };
    }
    const res = await this.runner.exec(
      'tasklist',
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { timeoutMs: 5_000 },
    );
    if (res.exitCode !== 0 || res.timedOut) {
      return { status: 'not-found' };
    }
    return parseTasklistCsvForPid(res.stdout, pid);
  }

  async forceKillVerifiedScrcpyPid(pid: number): Promise<void> {
    const verification = await this.verifyPidIsScrcpy(pid);
    if (verification.status === 'not-found') {
      return;
    }
    if (verification.status === 'other') {
      this.logger?.warn(
        'scrcpy',
        `Refusing to terminate PID ${pid}: belongs to '${verification.imageName}', not scrcpy.exe`,
        { pid, imageName: verification.imageName ?? 'unknown' },
      );
      return;
    }

    const killRes = await this.runner.exec('taskkill', ['/PID', String(pid), '/T', '/F'], {
      timeoutMs: 5_000,
    });
    if (killRes.exitCode === 0 && !killRes.timedOut) {
      this.logger?.info('scrcpy', `Terminated verified scrcpy.exe process PID ${pid}`, { pid });
    }
  }

  async stopSupervisedProcess(
    proc: SupervisedScrcpyProcess | null | undefined,
    gracefulTimeoutMs = 2_500,
  ): Promise<void> {
    if (!proc) {
      return;
    }

    try {
      if (!proc.alive) {
        return;
      }

      proc.process.kill('SIGTERM');

      const sleepController = new AbortController();
      const settled = await Promise.race([
        proc.process.exited.then(() => true),
        this.clock
          .sleep(gracefulTimeoutMs, sleepController.signal)
          .then(() => false)
          .catch(() => false),
      ]);
      sleepController.abort();

      if (!settled && proc.alive) {
        await this.forceKillVerifiedScrcpyPid(proc.pid);
      }
    } finally {
      proc.disposeListeners();
    }
  }
}
