import { execFile, spawn } from 'node:child_process';
import type { Clock } from './ports';
import { SystemClock } from './ports';

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface SpawnedProcess {
  readonly pid: number;
  readonly exited: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>;
  onStdout(listener: (chunk: string) => void): () => void;
  onStderr(listener: (chunk: string) => void): () => void;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface CommandRunner {
  exec(file: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
  spawn(file: string, args: string[], options?: ExecOptions): SpawnedProcess;
}

export class LineRingBuffer {
  private readonly maxLines: number;
  private readonly maxLineLength: number;
  private readonly lines: string[] = [];
  private remainder = '';

  constructor(maxLines = 64, maxLineLength = 4_096) {
    this.maxLines = Math.max(1, maxLines);
    this.maxLineLength = Math.max(64, maxLineLength);
  }

  pushChunk(chunk: string): void {
    const combined = this.remainder + chunk;
    const parts = combined.split(/\r\n|\r|\n/);
    const nextRemainder = parts.pop() ?? '';
    this.remainder =
      nextRemainder.length > this.maxLineLength
        ? nextRemainder.slice(-this.maxLineLength)
        : nextRemainder;
    for (const line of parts) {
      if (line.length === 0) {
        continue;
      }
      this.lines.push(
        line.length > this.maxLineLength ? line.slice(-this.maxLineLength) : line,
      );
      if (this.lines.length > this.maxLines) {
        this.lines.shift();
      }
    }
  }

  getLines(): string[] {
    if (this.remainder.trim().length > 0) {
      return [...this.lines, this.remainder.trim()].slice(-this.maxLines);
    }
    return [...this.lines];
  }

  getText(): string {
    return this.getLines().join('\n');
  }
}

export class NodeCommandRunner implements CommandRunner {
  private readonly clock: Clock;

  constructor(clock?: Clock) {
    this.clock = clock ?? new SystemClock();
  }

  exec(file: string, args: string[], options?: ExecOptions): Promise<ExecResult> {
    const startMs = this.clock.now();
    return new Promise<ExecResult>((resolve) => {
      execFile(
        file,
        args,
        {
          shell: false,
          windowsHide: true,
          cwd: options?.cwd,
          env: options?.env,
          timeout: options?.timeoutMs,
          signal: options?.signal,
          maxBuffer: 16 * 1024 * 1024,
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          const durationMs = Math.max(0, this.clock.now() - startMs);
          if (!error) {
            resolve({
              exitCode: 0,
              stdout: stdout ?? '',
              stderr: stderr ?? '',
              timedOut: false,
              durationMs,
            });
            return;
          }
          const execError = error as NodeJS.ErrnoException & {
            code?: number | string;
            killed?: boolean;
            signal?: NodeJS.Signals | null;
          };
          const timedOut = Boolean(execError.killed && options?.timeoutMs && !options?.signal?.aborted);
          const numericCode = typeof execError.code === 'number' ? execError.code : null;
          resolve({
            exitCode: numericCode,
            stdout: stdout ?? '',
            stderr: stderr || execError.message || '',
            timedOut,
            durationMs,
          });
        },
      );
    });
  }

  spawn(file: string, args: string[], options?: ExecOptions): SpawnedProcess {
    const child = spawn(file, args, {
      shell: false,
      windowsHide: true,
      cwd: options?.cwd,
      env: options?.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutListeners = new Set<(chunk: string) => void>();
    const stderrListeners = new Set<(chunk: string) => void>();

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');

    child.stdout?.on('data', (chunk: string) => {
      for (const listener of stdoutListeners) {
        listener(chunk);
      }
    });

    child.stderr?.on('data', (chunk: string) => {
      for (const listener of stderrListeners) {
        listener(chunk);
      }
    });

    const abortSignal = options?.signal;
    const onAbort = (): void => {
      child.kill('SIGTERM');
    };

    let settled = false;
    const exited = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        const settle = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
          if (settled) {
            return;
          }
          settled = true;
          abortSignal?.removeEventListener('abort', onAbort);
          resolve({ exitCode, signal });
        };
        child.once('close', (code, signal) => settle(code, signal));
        child.once('error', (err) => {
          for (const listener of stderrListeners) {
            listener(err.message);
          }
          settle(null, null);
        });
      },
    );

    if (abortSignal) {
      if (abortSignal.aborted) {
        child.kill('SIGTERM');
      } else if (!settled) {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }

    return {
      pid: child.pid ?? 0,
      exited,
      onStdout(listener: (chunk: string) => void): () => void {
        stdoutListeners.add(listener);
        return () => stdoutListeners.delete(listener);
      },
      onStderr(listener: (chunk: string) => void): () => void {
        stderrListeners.add(listener);
        return () => stderrListeners.delete(listener);
      },
      kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
        return child.kill(signal);
      },
    };
  }
}
