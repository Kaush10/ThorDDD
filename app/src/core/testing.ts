import crypto from 'node:crypto';
import path from 'node:path';
import type { CommandRunner, ExecOptions, ExecResult, SpawnedProcess } from './command-runner';
import type { Clock, FileStat, FileSystemPort, WindowsDisplayProvider } from './ports';
import { SleepAbortedError } from './ports';
import { TOOL_MANIFEST } from './tool-resolver';
import type { WindowsMonitorInfo } from './types';

export class FakeClock implements Clock {
  private currentMs: number;
  private readonly intervals = new Set<{
    callback: () => void;
    ms: number;
    nextAt: number;
  }>();
  private readonly sleepers: Array<{
    wakeAt: number;
    resolve: () => void;
    reject: (err: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];
  private readonly instantSleep: boolean;

  constructor(options?: { startMs?: number; instantSleep?: boolean }) {
    this.currentMs = options?.startMs ?? Date.parse('2026-12-19T12:00:00.000Z');
    this.instantSleep = options?.instantSleep ?? true;
  }

  now(): number {
    return this.currentMs;
  }

  isoNow(): string {
    return new Date(this.currentMs).toISOString();
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new SleepAbortedError());
    }
    if (this.instantSleep || ms <= 0) {
      this.currentMs += Math.max(0, ms);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const sleeper: {
        wakeAt: number;
        resolve: () => void;
        reject: (err: Error) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = {
        wakeAt: this.currentMs + ms,
        resolve,
        reject,
        signal,
      };
      if (signal) {
        const onAbort = (): void => {
          const idx = this.sleepers.indexOf(sleeper);
          if (idx >= 0) {
            this.sleepers.splice(idx, 1);
          }
          reject(new SleepAbortedError());
        };
        sleeper.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.sleepers.push(sleeper);
    });
  }

  advanceBy(ms: number): void {
    const target = this.currentMs + Math.max(0, ms);
    this.currentMs = target;

    const ready = this.sleepers.filter((s) => s.wakeAt <= target);
    for (const s of ready) {
      const idx = this.sleepers.indexOf(s);
      if (idx >= 0) {
        this.sleepers.splice(idx, 1);
      }
      if (s.signal && s.onAbort) {
        s.signal.removeEventListener('abort', s.onAbort);
      }
      s.resolve();
    }

    for (const item of [...this.intervals]) {
      while (item.nextAt <= target) {
        item.nextAt += item.ms;
        item.callback();
      }
    }
  }

  setInterval(callback: () => void, ms: number): () => void {
    const entry = { callback, ms: Math.max(1, ms), nextAt: this.currentMs + Math.max(1, ms) };
    this.intervals.add(entry);
    return () => {
      this.intervals.delete(entry);
    };
  }
}

export class InMemoryFileSystem implements FileSystemPort {
  private readonly files = new Map<string, Buffer>();
  private readonly dirs = new Set<string>();
  readonly atomicWrites: Array<{ path: string; timestamp: number }> = [];

  private normalize(filePath: string): string {
    return path.win32.normalize(filePath).replace(/\\+$/, '').toLowerCase();
  }

  private ensureParentDirs(filePath: string): void {
    let dir = path.win32.dirname(filePath);
    while (dir && dir !== '.' && !this.dirs.has(this.normalize(dir))) {
      this.dirs.add(this.normalize(dir));
      const parent = path.win32.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }

  seedFile(filePath: string, content: string | Buffer): void {
    this.ensureParentDirs(filePath);
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    this.files.set(this.normalize(filePath), buf);
  }

  seedSizedFile(filePath: string, sizeBytes: number): void {
    this.ensureParentDirs(filePath);
    this.files.set(this.normalize(filePath), Buffer.alloc(sizeBytes, 0x41));
  }

  seedDirectory(dirPath: string): void {
    this.ensureParentDirs(dirPath);
    this.dirs.add(this.normalize(dirPath));
  }

  deleteFile(filePath: string): void {
    this.files.delete(this.normalize(filePath));
  }

  listFiles(): string[] {
    return Array.from(this.files.keys());
  }

  seedValidToolBinDir(
    binDir: string,
    options?: { omit?: readonly string[]; zeroByte?: readonly string[] },
  ): void {
    const omitSet = new Set((options?.omit ?? []).map((f) => f.toLowerCase()));
    const zeroSet = new Set((options?.zeroByte ?? []).map((f) => f.toLowerCase()));
    this.seedDirectory(binDir);
    for (const entry of TOOL_MANIFEST) {
      const lower = entry.filename.toLowerCase();
      if (omitSet.has(lower)) {
        continue;
      }
      const targetPath = path.join(binDir, entry.filename);
      if (zeroSet.has(lower)) {
        this.seedSizedFile(targetPath, 0);
      } else {
        this.seedSizedFile(targetPath, Math.max(entry.minBytes, 2048));
      }
    }
  }

  async exists(filePath: string): Promise<boolean> {
    const key = this.normalize(filePath);
    return this.files.has(key) || this.dirs.has(key);
  }

  async stat(filePath: string): Promise<FileStat | null> {
    const key = this.normalize(filePath);
    const buf = this.files.get(key);
    if (buf !== undefined) {
      return { isFile: true, isDirectory: false, sizeBytes: buf.length };
    }
    if (this.dirs.has(key)) {
      return { isFile: false, isDirectory: true, sizeBytes: 0 };
    }
    return null;
  }

  async readFile(filePath: string): Promise<string> {
    const key = this.normalize(filePath);
    const buf = this.files.get(key);
    if (buf === undefined) {
      throw new Error(`ENOENT: no such file ${filePath}`);
    }
    return buf.toString('utf8');
  }

  async writeFileAtomic(filePath: string, content: string): Promise<void> {
    this.seedFile(filePath, content);
    this.atomicWrites.push({ path: filePath, timestamp: Date.now() });
  }

  async mkdir(dirPath: string): Promise<void> {
    this.seedDirectory(dirPath);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const oldKey = this.normalize(oldPath);
    const buf = this.files.get(oldKey);
    if (buf === undefined) {
      throw new Error(`ENOENT: cannot rename missing file ${oldPath}`);
    }
    this.ensureParentDirs(newPath);
    this.files.set(this.normalize(newPath), buf);
    this.files.delete(oldKey);
  }

  async unlink(filePath: string): Promise<void> {
    const key = this.normalize(filePath);
    if (!this.files.delete(key)) {
      throw new Error(`ENOENT: cannot unlink missing file ${filePath}`);
    }
  }

  async computeSha256(filePath: string): Promise<string> {
    const key = this.normalize(filePath);
    const buf = this.files.get(key);
    if (buf === undefined) {
      throw new Error(`ENOENT: cannot hash missing file ${filePath}`);
    }
    return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
  }
}

export class FakeDisplayProvider implements WindowsDisplayProvider {
  private monitors: WindowsMonitorInfo[];

  constructor(monitors?: WindowsMonitorInfo[]) {
    this.monitors = monitors ?? [
      {
        id: '1',
        label: 'Primary Monitor (2560x1440)',
        isPrimary: true,
        scaleFactor: 1,
        dipBounds: { x: 0, y: 0, width: 2560, height: 1440 },
        physicalBounds: { x: 0, y: 0, width: 2560, height: 1440 },
      },
      {
        id: '2',
        label: 'Lower Monitor (1920x1080)',
        isPrimary: false,
        scaleFactor: 1,
        dipBounds: { x: 0, y: 1440, width: 1920, height: 1080 },
        physicalBounds: { x: 0, y: 1440, width: 1920, height: 1080 },
      },
    ];
  }

  setMonitors(monitors: WindowsMonitorInfo[]): void {
    this.monitors = [...monitors];
  }

  getMonitors(): WindowsMonitorInfo[] {
    return [...this.monitors];
  }
}

export class FakeSpawnedProcess implements SpawnedProcess {
  readonly pid: number;
  readonly exited: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>;
  private resolveExit!: (outcome: {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
  }) => void;
  private readonly stdoutListeners = new Set<(chunk: string) => void>();
  private readonly stderrListeners = new Set<(chunk: string) => void>();
  private hasExited = false;
  readonly killSignals: Array<NodeJS.Signals | undefined> = [];
  ignoreSigterm = false;

  constructor(pid: number) {
    this.pid = pid;
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  get alive(): boolean {
    return !this.hasExited;
  }

  emitStdout(chunk: string): void {
    for (const listener of this.stdoutListeners) {
      listener(chunk);
    }
  }

  emitStderr(chunk: string): void {
    for (const listener of this.stderrListeners) {
      listener(chunk);
    }
  }

  crash(exitCode = 1, stderr?: string): void {
    if (this.hasExited) {
      return;
    }
    if (stderr) {
      this.emitStderr(stderr);
    }
    this.hasExited = true;
    this.resolveExit({ exitCode, signal: null });
  }

  closeCleanly(): void {
    if (this.hasExited) {
      return;
    }
    this.hasExited = true;
    this.resolveExit({ exitCode: 0, signal: null });
  }

  onStdout(listener: (chunk: string) => void): () => void {
    this.stdoutListeners.add(listener);
    return () => this.stdoutListeners.delete(listener);
  }

  onStderr(listener: (chunk: string) => void): () => void {
    this.stderrListeners.add(listener);
    return () => this.stderrListeners.delete(listener);
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.killSignals.push(signal);
    if (this.hasExited) {
      return false;
    }
    if (this.ignoreSigterm && signal === 'SIGTERM') {
      return true;
    }
    this.hasExited = true;
    this.resolveExit({ exitCode: 0, signal: signal ?? 'SIGTERM' });
    return true;
  }
}

export interface RecordedCommandCall {
  kind: 'exec' | 'spawn';
  file: string;
  basename: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timestampMs: number;
}

export type ExecHandler = (
  call: RecordedCommandCall,
) => Promise<Partial<ExecResult>> | Partial<ExecResult>;

export type SpawnHandler = (call: RecordedCommandCall, proc: FakeSpawnedProcess) => void;

interface ExecRule {
  match: (call: RecordedCommandCall) => boolean;
  handler: ExecHandler;
  once: boolean;
}

export class FakeCommandRunner implements CommandRunner {
  readonly calls: RecordedCommandCall[] = [];
  readonly spawned: FakeSpawnedProcess[] = [];
  private readonly execRules: ExecRule[] = [];
  private spawnHandlers: Array<{
    match: (call: RecordedCommandCall) => boolean;
    handler: SpawnHandler;
    once: boolean;
  }> = [];
  private nextPid = 1001;
  private readonly clock?: Clock;

  constructor(options?: { clock?: Clock; startingPid?: number }) {
    this.clock = options?.clock;
    if (options?.startingPid) {
      this.nextPid = options.startingPid;
    }
  }

  private basenameOf(file: string): string {
    return path.win32.basename(file).toLowerCase();
  }

  onExec(
    match: (call: RecordedCommandCall) => boolean,
    handler: ExecHandler,
    options?: { once?: boolean },
  ): this {
    this.execRules.push({ match, handler, once: Boolean(options?.once) });
    return this;
  }

  onExecOnce(match: (call: RecordedCommandCall) => boolean, handler: ExecHandler): this {
    return this.onExec(match, handler, { once: true });
  }

  onSpawn(
    match: (call: RecordedCommandCall) => boolean,
    handler: SpawnHandler,
    options?: { once?: boolean },
  ): this {
    this.spawnHandlers.push({ match, handler, once: Boolean(options?.once) });
    return this;
  }

  async exec(file: string, args: string[], options?: ExecOptions): Promise<ExecResult> {
    const call: RecordedCommandCall = {
      kind: 'exec',
      file,
      basename: this.basenameOf(file),
      args: [...args],
      cwd: options?.cwd,
      env: options?.env ? { ...options.env } : undefined,
      timestampMs: this.clock?.now() ?? Date.now(),
    };
    this.calls.push(call);

    for (let i = 0; i < this.execRules.length; i += 1) {
      const rule = this.execRules[i]!;
      if (rule.match(call)) {
        if (rule.once) {
          this.execRules.splice(i, 1);
        }
        const partial = await rule.handler(call);
        return {
          exitCode: partial.exitCode ?? 0,
          stdout: partial.stdout ?? '',
          stderr: partial.stderr ?? '',
          timedOut: partial.timedOut ?? false,
          durationMs: partial.durationMs ?? 1,
        };
      }
    }

    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
      durationMs: 1,
    };
  }

  spawn(file: string, args: string[], options?: ExecOptions): SpawnedProcess {
    const call: RecordedCommandCall = {
      kind: 'spawn',
      file,
      basename: this.basenameOf(file),
      args: [...args],
      cwd: options?.cwd,
      env: options?.env ? { ...options.env } : undefined,
      timestampMs: this.clock?.now() ?? Date.now(),
    };
    this.calls.push(call);

    const proc = new FakeSpawnedProcess(this.nextPid++);
    this.spawned.push(proc);

    for (let i = 0; i < this.spawnHandlers.length; i += 1) {
      const rule = this.spawnHandlers[i]!;
      if (rule.match(call)) {
        if (rule.once) {
          this.spawnHandlers.splice(i, 1);
        }
        rule.handler(call, proc);
        break;
      }
    }

    return proc;
  }
}
