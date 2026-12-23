import type { Clock } from './ports';
import { SystemClock } from './ports';
import type { LogEntry, LogLevel, LogScope } from './types';

type LogAppendListener = (entries: LogEntry[]) => void;

const DEFAULT_LOG_CAPACITY = 1000;

export class LogBuffer {
  private readonly capacity: number;
  private readonly clock: Clock;
  private readonly entries: LogEntry[] = [];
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
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
    for (const listener of [...this.listeners]) {
      try {
        listener([entry]);
      } catch {
        // Isolate subscriber errors so logging never breaks ADB/cleanup paths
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
      return [...this.entries];
    }
    return this.entries.filter((e) => e.level === filter);
  }

  onAppend(listener: LogAppendListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
