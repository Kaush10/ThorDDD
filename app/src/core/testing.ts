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
      const sleeper: (typeof this.sleepers)[number] = {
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
  private readonly monitors: WindowsMonitorInfo[];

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

  getMonitors(): WindowsMonitorInfo[] {
    return [...this.monitors];
  }
}

class FakeSpawnedProcess implements SpawnedProcess {
  readonly pid: number;
  readonly exited: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>;
  private resolveExit!: (outcome: {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
  }) => void;
  private readonly stderrListeners = new Set<(chunk: string) => void>();
  private hasExited = false;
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
    if (this.hasExited) return;
    this.hasExited = true;
    this.resolveExit({ exitCode: 0, signal: null });
  }

  onStderr(listener: (chunk: string) => void): () => void {
    this.stderrListeners.add(listener);
    return () => this.stderrListeners.delete(listener);
  }

  kill(signal?: NodeJS.Signals): boolean {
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

interface RecordedCommandCall {
  kind: 'exec' | 'spawn';
  file: string;
  basename: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export type ExecHandler = (
  call: RecordedCommandCall,
) => Promise<Partial<ExecResult>> | Partial<ExecResult>;

type SpawnHandler = (call: RecordedCommandCall, proc: FakeSpawnedProcess) => void;

interface ExecRule {
  match: (call: RecordedCommandCall) => boolean;
  handler: ExecHandler;
  once: boolean;
}

export class FakeCommandRunner implements CommandRunner {
  readonly calls: RecordedCommandCall[] = [];
  readonly spawned: FakeSpawnedProcess[] = [];
  private readonly execRules: ExecRule[] = [];
  private readonly spawnHandlers: Array<{
    match: (call: RecordedCommandCall) => boolean;
    handler: SpawnHandler;
  }> = [];
  private nextPid = 1001;

  private record(
    kind: RecordedCommandCall['kind'],
    file: string,
    args: string[],
    options?: ExecOptions,
  ): RecordedCommandCall {
    const call = {
      kind,
      file,
      basename: path.win32.basename(file).toLowerCase(),
      args: [...args],
      cwd: options?.cwd,
      env: options?.env,
    };
    this.calls.push(call);
    return call;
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
  ): this {
    this.spawnHandlers.push({ match, handler });
    return this;
  }

  async exec(file: string, args: string[], options?: ExecOptions): Promise<ExecResult> {
    const call = this.record('exec', file, args, options);
    const rule = this.execRules.find((rule) => rule.match(call));
    if (rule?.once) this.execRules.splice(this.execRules.indexOf(rule), 1);
    const powerRead = call.basename === 'adb.exe' && args.includes('get') && args.at(-1) === 'stay_on_while_plugged_in';
    const partial = rule ? await rule.handler(call) : { stdout: powerRead ? 'null\n' : '' };
    return {
      exitCode: partial.exitCode === undefined ? 0 : partial.exitCode,
      stdout: partial.stdout ?? '',
      stderr: partial.stderr ?? '',
      timedOut: partial.timedOut ?? false,
    };
  }

  spawn(file: string, args: string[], options?: ExecOptions): SpawnedProcess {
    const call = this.record('spawn', file, args, options);
    const proc = new FakeSpawnedProcess(this.nextPid++);
    this.spawned.push(proc);

    this.spawnHandlers.find((rule) => rule.match(call))?.handler(call, proc);
    return proc;
  }
}
