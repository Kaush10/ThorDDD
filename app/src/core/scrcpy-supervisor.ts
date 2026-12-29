import type { CommandRunner, SpawnedProcess } from './command-runner';
import { LineRingBuffer } from './command-runner';
import type { LogBuffer } from './log-buffer';
import type { Clock } from './ports';
import { SystemClock } from './ports';
import { buildToolChildEnv } from './tool-resolver';
import type { BundledToolPaths, ScreenRole, SessionJournal, StreamIssues } from './types';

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

type PidVerificationStatus = 'scrcpy' | 'other' | 'not-found' | 'failed';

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

function parseTasklistCsvForPid(stdout: string, targetPid: number): PidVerificationResult {
  // /FO CSV /NH emits five quoted columns. Never act on a truncated PID or image name.
  if (!stdout.includes('"')) return { status: 'not-found' };
  const fields = /^"([^"]+)","(\d+)"(?:,"(?:[^"]|"")*"){3}$/.exec(stdout.trim());
  if (!fields || fields[2] !== String(targetPid)) return { status: 'failed' };
  const imageName = fields[1]!;
  return { status: imageName.toLowerCase() === 'scrcpy.exe' ? 'scrcpy' : 'other', imageName };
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
      return { status: 'failed' };
    }
    return parseTasklistCsvForPid(res.stdout, pid);
  }

  async forceKillVerifiedScrcpyPid(
    pid: number,
    owner: SupervisedScrcpyProcess | SessionJournal,
  ): Promise<boolean> {
    const verification = await this.verifyPidIsScrcpy(pid);
    if ('alive' in owner && !owner.alive) return true;
    if (verification.status === 'failed') return false;
    if (verification.status === 'not-found') return !('alive' in owner);
    if (verification.status === 'other') {
      this.logger?.warn(
        'scrcpy',
        `Refusing to terminate PID ${pid}: belongs to '${verification.imageName}', not scrcpy.exe`,
        { pid, imageName: verification.imageName ?? 'unknown' },
      );
      return true;
    }

    if ('scrcpyPids' in owner) {
      const from = Date.parse(owner.createdAt);
      const through = Date.parse(owner.updatedAt);
      if (!Number.isFinite(from) || !Number.isFinite(through) || through < from) return false;
      // Windows can reuse a journaled PID for a different scrcpy after a crash.
      const check = await this.runner.exec('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `$ErrorActionPreference = 'Stop'
         $p = Get-Process -Id ${pid}
         $start = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds()
         if ($start -lt ${from} -or $start -gt ${through}) { exit 2 }`,
      ], { timeoutMs: 5_000 });
      if (check.exitCode === 2) return true;
      if (check.exitCode !== 0 || check.timedOut) return false;
    }

    const killRes = await this.runner.exec('taskkill', ['/PID', String(pid), '/T', '/F'], {
      timeoutMs: 5_000,
    });
    if (killRes.exitCode === 0 && !killRes.timedOut) {
      this.logger?.info('scrcpy', `Terminated verified scrcpy.exe process PID ${pid}`, { pid });
      return true;
    }
    return false;
  }

  async stopSupervisedProcess(
    proc: SupervisedScrcpyProcess | null | undefined,
    gracefulTimeoutMs = 2_500,
  ): Promise<boolean> {
    if (!proc) return true;
    try {
      if (!proc.alive) return true;

      try {
        proc.process.kill('SIGTERM');
      } catch {
        return await this.forceKillVerifiedScrcpyPid(proc.pid, proc);
      }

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
        return await this.forceKillVerifiedScrcpyPid(proc.pid, proc);
      }
      return true;
    } finally {
      proc.disposeListeners();
    }
  }
}
