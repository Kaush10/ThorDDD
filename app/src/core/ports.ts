import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { WindowsMonitorInfo } from './types';

export class SleepAbortedError extends Error {
  constructor(message = 'Operation aborted') {
    super(message);
    this.name = 'SleepAbortedError';
  }
}

export interface Clock {
  now(): number;
  isoNow(): string;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  setInterval(callback: () => void, ms: number): () => void;
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  isoNow(): string {
    return new Date().toISOString();
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new SleepAbortedError());
    }
    if (!Number.isFinite(ms) || ms <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new SleepAbortedError());
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  setInterval(callback: () => void, ms: number): () => void {
    const handle = setInterval(callback, ms);
    return () => clearInterval(handle);
  }
}

export interface FileStat {
  isFile: boolean;
  isDirectory: boolean;
  sizeBytes: number;
}

export interface FileSystemPort {
  exists(filePath: string): Promise<boolean>;
  stat(filePath: string): Promise<FileStat | null>;
  readFile(filePath: string): Promise<string>;
  writeFileAtomic(filePath: string, content: string): Promise<void>;
  mkdir(dirPath: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
  computeSha256(filePath: string): Promise<string>;
}

const TRANSIENT_RENAME_ERROR_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const DEFAULT_ATOMIC_RENAME_MAX_ATTEMPTS = 5;
const DEFAULT_ATOMIC_RENAME_BASE_DELAY_MS = 20;

function isTransientRenameError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && TRANSIENT_RENAME_ERROR_CODES.has(code);
}

export class NodeFileSystemPort implements FileSystemPort {
  private readonly clock: Clock;
  private readonly renameMaxAttempts: number;
  private readonly renameBaseDelayMs: number;

  constructor(options?: {
    clock?: Clock;
    renameMaxAttempts?: number;
    renameBaseDelayMs?: number;
  }) {
    this.clock = options?.clock ?? new SystemClock();
    this.renameMaxAttempts =
      typeof options?.renameMaxAttempts === 'number' && Number.isFinite(options.renameMaxAttempts)
        ? Math.max(1, Math.floor(options.renameMaxAttempts))
        : DEFAULT_ATOMIC_RENAME_MAX_ATTEMPTS;
    this.renameBaseDelayMs =
      typeof options?.renameBaseDelayMs === 'number' && Number.isFinite(options.renameBaseDelayMs)
        ? Math.max(0, options.renameBaseDelayMs)
        : DEFAULT_ATOMIC_RENAME_BASE_DELAY_MS;
  }

  async exists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  async stat(filePath: string): Promise<FileStat | null> {
    try {
      const s = await fs.stat(filePath);
      return {
        isFile: s.isFile(),
        isDirectory: s.isDirectory(),
        sizeBytes: s.size,
      };
    } catch {
      return null;
    }
  }

  async readFile(filePath: string): Promise<string> {
    return fs.readFile(filePath, 'utf8');
  }

  async writeFileAtomic(filePath: string, content: string): Promise<void> {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    const nonce = crypto.randomBytes(4).toString('hex');
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${nonce}`;
    const handle = await fs.open(tmpPath, 'w');
    let closeAttempted = false;
    try {
      const buffer = Buffer.from(content, 'utf8');
      await handle.writeFile(buffer);
      await handle.sync();
      closeAttempted = true;
      await handle.close();
    } catch (err) {
      if (!closeAttempted) {
        await handle.close().catch(() => undefined);
      }
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
    let lastRenameError: unknown;
    for (let attempt = 0; attempt < this.renameMaxAttempts; attempt += 1) {
      try {
        await fs.rename(tmpPath, filePath);
        return;
      } catch (err) {
        lastRenameError = err;
        if (!isTransientRenameError(err) || attempt + 1 >= this.renameMaxAttempts) {
          break;
        }
        const delayMs = this.renameBaseDelayMs * 2 ** attempt;
        await this.clock.sleep(delayMs);
      }
    }
    await fs.unlink(tmpPath).catch(() => undefined);
    throw lastRenameError;
  }

  async mkdir(dirPath: string): Promise<void> {
    await fs.mkdir(dirPath, { recursive: true });
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    await fs.rename(oldPath, newPath);
  }

  async unlink(filePath: string): Promise<void> {
    await fs.unlink(filePath);
  }

  async computeSha256(filePath: string): Promise<string> {
    const data = await fs.readFile(filePath);
    return crypto.createHash('sha256').update(data).digest('hex').toUpperCase();
  }
}

export interface WindowsDisplayProvider {
  getMonitors(): Promise<WindowsMonitorInfo[]> | WindowsMonitorInfo[];
}
