import type { Clock } from './ports';
import { SystemClock } from './ports';
import type { LogEntry, LogLevel, LogScope } from './types';

type LogAppendListener = (entries: LogEntry[]) => void;

const DEFAULT_LOG_CAPACITY = 1000;

export class LogBuffer {
  private readonly capacity: number;
  private readonly clock: Clock;
  private entries: LogEntry[] = [];
  private head = 0;
  private nextId = 1;
  private readonly listeners = new Set<LogAppendListener>();

  constructor(options?: { capacity?: number; clock?: Clock }) {
    const requestedCapacity = options?.capacity;
    this.capacity =
      typeof requestedCapacity === 'number' && Number.isFinite(requestedCapacity)
        ? Math.max(1, Math.floor(requestedCapacity))
        : DEFAULT_LOG_CAPACITY;
    this.clock = options?.clock ?? new SystemClock();
  }

  append(
    level: LogLevel,
    scope: LogScope,
    message: string,
    meta?: Record<string, string | number | boolean>,
  ): LogEntry {
    const entry: LogEntry = {
      id: this.nextId++,
      timestamp: this.clock.isoNow(),
      level,
      scope,
      message,
      ...(meta ? { meta } : {}),
    };
    this.entries.push(entry);
    const overflow = this.entries.length - this.head - this.capacity;
    if (overflow > 0) {
      this.head += overflow;
      if (this.head >= this.capacity) {
        this.entries = this.entries.slice(this.head);
        this.head = 0;
      }
    }
    if (this.listeners.size > 0) {
      const batch = [entry];
      const targets = this.listeners.size === 1 ? this.listeners : [...this.listeners];
      for (const listener of targets) {
        try {
          listener(batch);
        } catch {
          // Isolate subscriber errors so logging never breaks ADB/cleanup paths
        }
      }
    }
    return entry;
  }

  info(scope: LogScope, message: string, meta?: Record<string, string | number | boolean>): LogEntry {
    return this.append('info', scope, message, meta);
  }

  warn(scope: LogScope, message: string, meta?: Record<string, string | number | boolean>): LogEntry {
    return this.append('warn', scope, message, meta);
  }

  error(scope: LogScope, message: string, meta?: Record<string, string | number | boolean>): LogEntry {
    return this.append('error', scope, message, meta);
  }

  getEntries(filter?: LogLevel): LogEntry[] {
    if (!filter) {
      return this.entries.slice(this.head);
    }
    const result: LogEntry[] = [];
    for (let i = this.head; i < this.entries.length; i += 1) {
      const entry = this.entries[i]!;
      if (entry.level === filter) {
        result.push(entry);
      }
    }
    return result;
  }

  onAppend(listener: LogAppendListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
