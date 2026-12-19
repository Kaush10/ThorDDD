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
    if (ms <= 0) {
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

export class NodeFileSystemPort implements FileSystemPort {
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
    try {
      const buffer = Buffer.from(content, 'utf8');
      await handle.writeFile(buffer);
      await handle.sync();
    } catch (err) {
      await handle.close().catch(() => undefined);
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
    await handle.close();
    try {
      await fs.rename(tmpPath, filePath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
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
