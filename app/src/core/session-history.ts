import path from 'node:path';
import type { LogBuffer } from './log-buffer';
import type { FileSystemPort } from './ports';
import { SESSION_OUTCOMES, type SessionRecord } from './types';

export const SESSION_HISTORY_FILENAME = 'session-history.json';
export const SESSION_HISTORY_LIMIT = 10;

function isSessionRecord(value: unknown): value is SessionRecord {
  if (typeof value !== 'object' || value === null) return false;
  const { sessionId, startedAt, durationMs, preset, presetLabel, outcome } =
    value as Partial<Record<keyof SessionRecord, unknown>>;
  return (
    typeof sessionId === 'string' &&
    typeof startedAt === 'string' &&
    !Number.isNaN(Date.parse(startedAt)) &&
    (durationMs === null || typeof durationMs === 'number') &&
    typeof preset === 'string' &&
    typeof presetLabel === 'string' &&
    SESSION_OUTCOMES.some((known) => known === outcome)
  );
}

/**
 * The last few dock runs, newest first. Nothing depends on this file, so a damaged or locked one is
 * logged and never holds up docking or recovery.
 */
export class SessionHistoryStore {
  sessions: SessionRecord[] = [];
  private readonly filePath: string;
  private readonly fs: FileSystemPort;
  private readonly logger: LogBuffer;
  private readonly onChange: (sessions: SessionRecord[]) => void;

  constructor(deps: {
    dataDir: string;
    fs: FileSystemPort;
    logger: LogBuffer;
    onChange: (sessions: SessionRecord[]) => void;
  }) {
    this.filePath = path.join(deps.dataDir, SESSION_HISTORY_FILENAME);
    this.fs = deps.fs;
    this.logger = deps.logger;
    this.onChange = deps.onChange;
  }

  async load(): Promise<void> {
    try {
      if (!(await this.fs.exists(this.filePath))) return;
      const parsed: unknown = JSON.parse(await this.fs.readFile(this.filePath));
      if (!Array.isArray(parsed)) throw Error('Expected a list');
      this.sessions = parsed.filter(isSessionRecord).slice(0, SESSION_HISTORY_LIMIT);
    } catch (err) {
      this.logger.warn('journal', `Could not read recent sessions (${String(err)}).`);
    }
  }

  /** Saves a run that has just started. It joins `sessions` when it ends, or at the next launch. */
  async begin(record: SessionRecord): Promise<void> {
    await this.write(this.with(record));
  }

  finish(record: SessionRecord): Promise<void> {
    return this.replace(this.with(record));
  }

  markRecovered(sessionId: string): Promise<void> {
    return this.replace(
      this.sessions.map((s) => (s.sessionId === sessionId ? { ...s, outcome: 'Recovered' } : s)),
    );
  }

  private async replace(sessions: SessionRecord[]): Promise<void> {
    this.sessions = sessions;
    this.onChange(sessions);
    await this.write(sessions);
  }

  private with(record: SessionRecord): SessionRecord[] {
    const others = this.sessions.filter((s) => s.sessionId !== record.sessionId);
    return [record, ...others].slice(0, SESSION_HISTORY_LIMIT);
  }

  private async write(sessions: SessionRecord[]): Promise<void> {
    try {
      await this.fs.writeFileAtomic(this.filePath, `${JSON.stringify(sessions, null, 2)}\n`);
    } catch (err) {
      this.logger.warn('journal', `Could not save recent sessions (${String(err)}).`);
    }
  }
}
