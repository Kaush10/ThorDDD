import path from 'node:path';
import type { LogBuffer } from './log-buffer';
import type { FileSystemPort } from './ports';
import { isKnownPreset, isProfileId, PROFILE_NAME_MAX } from './presets';
import { SESSION_OUTCOMES, type SessionRecord } from './types';

export const SESSION_HISTORY_FILENAME = 'session-history.json';
export const SESSION_HISTORY_LIMIT = 10;

function isSessionRecord(value: unknown): value is SessionRecord {
  if (typeof value !== 'object' || value === null) return false;
  const { sessionId, startedAt, durationMs, preset, presetLabel, outcome } =
    value as Partial<Record<keyof SessionRecord, unknown>>;
  return (
    typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    typeof startedAt === 'string' &&
    !Number.isNaN(Date.parse(startedAt)) &&
    (durationMs === null ||
      (typeof durationMs === 'number' && Number.isSafeInteger(durationMs) && durationMs >= 0)) &&
    (isProfileId(preset) || isKnownPreset(preset, [])) &&
    typeof presetLabel === 'string' &&
    presetLabel.length <= PROFILE_NAME_MAX &&
    SESSION_OUTCOMES.some((known) => known === outcome)
  );
}

/**
 * The last few dock runs, newest first. Nothing depends on this file, so a damaged or locked one is
 * logged and never holds up docking or recovery.
 */
export class SessionHistoryStore {
  sessions: SessionRecord[] = [];
  private inProgress?: SessionRecord;
  private writes = Promise.resolve();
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
      const raw = await this.fs.readFile(this.filePath);
      const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (!Array.isArray(parsed)) throw Error('Expected a list');
      const recent = new Map<string, SessionRecord>();
      for (const row of parsed) {
        if (!isSessionRecord(row) || recent.has(row.sessionId)) continue;
        recent.set(row.sessionId, { ...row, startedAt: new Date(row.startedAt).toISOString() });
        if (recent.size === SESSION_HISTORY_LIMIT) break;
      }
      this.sessions = [...recent.values()];
    } catch {
      this.logger.warn('journal', 'Could not read recent sessions.');
    }
  }

  /** Saves a run that has just started. It joins `sessions` when it ends, or at the next launch. */
  begin(record: SessionRecord): Promise<void> {
    this.inProgress = record;
    return this.write();
  }

  finish(record: SessionRecord): Promise<void> {
    if (this.inProgress?.sessionId === record.sessionId) this.inProgress = undefined;
    return this.replace(this.with(record));
  }

  markRecovered(sessionId: string): Promise<void> {
    if (this.inProgress?.sessionId === sessionId) {
      return this.finish({ ...this.inProgress, outcome: 'Recovered' });
    }
    if (!this.sessions.some((s) => s.sessionId === sessionId)) return this.writes;
    return this.replace(
      this.sessions.map((s) => (s.sessionId === sessionId ? { ...s, outcome: 'Recovered' } : s)),
    );
  }

  private replace(sessions: SessionRecord[]): Promise<void> {
    this.sessions = sessions;
    const saved = this.write();
    this.onChange(sessions);
    return saved;
  }

  private with(record: SessionRecord): SessionRecord[] {
    const others = this.sessions.filter((s) => s.sessionId !== record.sessionId);
    return [record, ...others].slice(0, SESSION_HISTORY_LIMIT);
  }

  private write(): Promise<void> {
    const sessions = this.inProgress ? this.with(this.inProgress) : this.sessions;
    this.writes = this.writes.then(async () => {
      try {
        await this.fs.writeFileAtomic(this.filePath, `${JSON.stringify(sessions, null, 2)}\n`);
      } catch (err) {
        this.logger.warn('journal', `Could not save recent sessions (${String(err)}).`);
      }
    });
    return this.writes;
  }
}
