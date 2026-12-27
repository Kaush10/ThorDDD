import { execFile, spawn } from 'node:child_process';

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
}

export interface SpawnedProcess {
  readonly pid: number;
  readonly exited: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>;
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
  private readonly onLine?: (line: string) => void;
  private readonly lines: string[] = [];
  private remainder = '';

  constructor(maxLines = 64, maxLineLength = 4_096, onLine?: (line: string) => void) {
    this.maxLines = Math.max(1, maxLines);
    this.maxLineLength = Math.max(64, maxLineLength);
    this.onLine = onLine;
  }

  pushChunk(chunk: string): void {
    const combined = this.remainder + chunk;
    const parts = combined.split(/\r\n|\r|\n/);
    this.remainder = (parts.pop() ?? '').slice(-this.maxLineLength);
    for (const line of parts) {
      if (line.length === 0) {
        continue;
      }
      this.onLine?.(line);
      this.lines.push(line.slice(-this.maxLineLength));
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
  exec(file: string, args: string[], options?: ExecOptions): Promise<ExecResult> {
    if (options?.signal?.aborted) {
      return Promise.resolve({ exitCode: null, stdout: '', stderr: 'Aborted', timedOut: false });
    }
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
          // VirtualDesktop returns desktop indices as exit codes. Node's "Command failed"
          // message is only useful when the process couldn't return an exit code.
          const exitCode = !error ? 0 : !error.killed && typeof error.code === 'number' ? error.code : null;
          resolve({
            exitCode,
            stdout,
            stderr: exitCode === null ? stderr || error?.message || '' : stderr,
            timedOut: Boolean(error?.killed && options?.timeoutMs && !options?.signal?.aborted),
          });
        },
      );
    });
  }

  spawn(file: string, args: string[], options?: ExecOptions): SpawnedProcess {
    options?.signal?.throwIfAborted();
    const child = spawn(file, args, {
      shell: false,
      windowsHide: true,
      cwd: options?.cwd,
      env: options?.env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    child.stderr.setEncoding('utf8');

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
        // A failed kill also emits error. Only a failed spawn proves there is no child.
        child.once('error', () => {
          if (!child.pid) settle(null, null);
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
      onStderr(listener) {
        const onError = (err: Error) => listener(err.message);
        child.on('error', onError);
        child.stderr.on('data', listener);
        return () => {
          child.off('error', onError);
          child.stderr.off('data', listener);
        };
      },
      kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
        return child.kill(signal);
      },
    };
  }
}
