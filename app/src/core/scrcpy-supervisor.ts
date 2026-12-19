import type { CommandRunner, SpawnedProcess } from './command-runner';
import { LineRingBuffer } from './command-runner';
import type { LogBuffer } from './log-buffer';
import type { Clock } from './ports';
import { SystemClock } from './ports';
import { buildToolChildEnv } from './tool-resolver';
import type { BundledToolPaths } from './types';

export type ScreenRole = 'top' | 'bottom';

export interface SupervisedScrcpyProcess {
  readonly role: ScreenRole;
  readonly pid: number;
  readonly args: readonly string[];
  readonly process: SpawnedProcess;
  readonly stderrBuffer: LineRingBuffer;
  readonly stdoutBuffer: LineRingBuffer;
  alive: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  disposeListeners(): void;
}

export type PidVerificationStatus = 'scrcpy' | 'other' | 'not-found';

export interface PidVerificationResult {
  status: PidVerificationStatus;
  imageName?: string;
}

export interface ForceKillResult {
  killed: boolean;
  reason: 'killed' | 'not-running' | 'pid-reused-by-other-process' | 'taskkill-failed';
  imageName?: string;
}

export interface StartupStabilityResult {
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

export function parseTasklistCsvForPid(stdout: string, targetPid: number): PidVerificationResult {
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

    const stderrBuffer = new LineRingBuffer(64);
    const stdoutBuffer = new LineRingBuffer(32);

    const offStdout = child.onStdout((chunk) => stdoutBuffer.pushChunk(chunk));
    const offStderr = child.onStderr((chunk) => stderrBuffer.pushChunk(chunk));

    const supervised: SupervisedScrcpyProcess = {
      role,
      pid: child.pid,
      args: [...args],
      process: child,
      stderrBuffer,
      stdoutBuffer,
      alive: child.pid > 0,
      exitCode: null,
      exitSignal: null,
      disposeListeners() {
        offStdout();
        offStderr();
      },
    };

    void child.exited.then(({ exitCode, signal }) => {
      supervised.alive = false;
      supervised.exitCode = exitCode;
      supervised.exitSignal = signal;
    });

    return supervised;
  }

  async waitForStability(
    processes: readonly SupervisedScrcpyProcess[],
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<StartupStabilityResult> {
    for (const proc of processes) {
      if (!proc.alive) {
        return {
          ok: false,
          exitedRole: proc.role,
          exitCode: proc.exitCode,
          stderr: proc.stderrBuffer.getText(),
        };
      }
    }

    if (waitMs <= 0) {
      return { ok: true };
    }

    const exitRace = Promise.race(
      processes.map((proc) =>
        proc.process.exited.then((outcome) => ({
          kind: 'exited' as const,
          role: proc.role,
          exitCode: outcome.exitCode,
          stderr: proc.stderrBuffer.getText(),
        })),
      ),
    );

    const sleepController = new AbortController();
    const onParentAbort = (): void => sleepController.abort();
    if (signal?.aborted) {
      sleepController.abort();
    } else {
      signal?.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      const sleepRace = this.clock
        .sleep(waitMs, sleepController.signal)
        .then(() => ({ kind: 'stable' as const }))
        .catch((error: unknown) => ({ kind: 'aborted' as const, error }));

      const winner = await Promise.race([exitRace, sleepRace]);
      if (winner.kind === 'aborted') {
        throw winner.error;
      }
      if (winner.kind === 'exited') {
        sleepController.abort();
        return {
          ok: false,
          exitedRole: winner.role,
          exitCode: winner.exitCode,
          stderr: winner.stderr,
        };
      }
      return { ok: true };
    } finally {
      signal?.removeEventListener('abort', onParentAbort);
      sleepController.abort();
    }
  }

  async verifyPidIsScrcpy(pid: number): Promise<PidVerificationResult> {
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

  async forceKillVerifiedScrcpyPid(pid: number): Promise<ForceKillResult> {
    const verification = await this.verifyPidIsScrcpy(pid);
    if (verification.status === 'not-found') {
      return { killed: false, reason: 'not-running' };
    }
    if (verification.status === 'other') {
      this.logger?.warn(
        'scrcpy',
        `Refusing to terminate PID ${pid}: belongs to '${verification.imageName}', not scrcpy.exe`,
        { pid, imageName: verification.imageName ?? 'unknown' },
      );
      return {
        killed: false,
        reason: 'pid-reused-by-other-process',
        imageName: verification.imageName,
      };
    }

    const killRes = await this.runner.exec('taskkill', ['/PID', String(pid), '/T', '/F'], {
      timeoutMs: 5_000,
    });
    if (killRes.exitCode === 0 && !killRes.timedOut) {
      this.logger?.info('scrcpy', `Terminated verified scrcpy.exe process PID ${pid}`, { pid });
      return { killed: true, reason: 'killed', imageName: verification.imageName };
    }
    return {
      killed: false,
      reason: 'taskkill-failed',
      imageName: verification.imageName,
    };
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
