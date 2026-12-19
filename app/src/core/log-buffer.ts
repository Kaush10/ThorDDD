import type { Clock } from './ports';
import { SystemClock } from './ports';
import type { LogEntry, LogLevel, LogScope, ToolHealthReport, WindowsMonitorInfo } from './types';

export type LogAppendListener = (entries: LogEntry[]) => void;

const DEFAULT_LOG_CAPACITY = 1000;
const WINDOWS_USER_PATH_PATTERN =
  /([A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/))([^\\/\r\n\s"'`}\]),;]+)/gi;
const POSIX_USER_PATH_PATTERN =
  /(?<![A-Za-z0-9_:])(\/(?:[Uu]sers|home)\/)([^\\/\r\n\s"'`}\]),;]+)/g;

export function sanitizeDiagnosticText(input: string): string {
  return input
    .replace(WINDOWS_USER_PATH_PATTERN, '$1<user>')
    .replace(POSIX_USER_PATH_PATTERN, '$1<user>');
}

export class LogBuffer {
  private readonly capacity: number;
  private readonly clock: Clock;
  private entries: LogEntry[] = [];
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

  clear(): void {
    this.entries = [];
  }

  onAppend(listener: LogAppendListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  formatDiagnosticsReport(context?: {
    appVersion?: string;
    toolHealth?: ToolHealthReport;
    monitors?: WindowsMonitorInfo[];
  }): string {
    const lines: string[] = [];
    lines.push(`ThorDDD Diagnostics Report (${this.clock.isoNow()})`);
    if (context?.appVersion) {
      lines.push(`App Version: ${context.appVersion}`);
    }
    if (context?.toolHealth) {
      lines.push(
        `Tools: ${context.toolHealth.ok ? 'OK' : 'DEGRADED/ERROR'} (VD available: ${context.toolHealth.virtualDesktopAvailable})`,
      );
      if (context.toolHealth.missingRequired.length > 0) {
        lines.push(`Missing Required: ${context.toolHealth.missingRequired.join(', ')}`);
      }
      if (context.toolHealth.corruptFiles.length > 0) {
        lines.push(`Corrupt Files: ${context.toolHealth.corruptFiles.join(', ')}`);
      }
    }
    if (context?.monitors && context.monitors.length > 0) {
      lines.push('Monitors:');
      for (const m of context.monitors) {
        lines.push(
          `  - ${m.label} [${m.id}] ${m.physicalBounds.width}x${m.physicalBounds.height} @ (${m.physicalBounds.x},${m.physicalBounds.y}) scale=${m.scaleFactor} primary=${m.isPrimary}`,
        );
      }
    }
    lines.push('Recent Logs:');
    for (const entry of this.entries) {
      const metaText = entry.meta ? ` ${JSON.stringify(entry.meta)}` : '';
      lines.push(
        `[${entry.timestamp}] ${entry.level.toUpperCase().padEnd(5)} [${entry.scope}] ${entry.message}${metaText}`,
      );
    }
    return sanitizeDiagnosticText(lines.join('\n'));
  }
}
