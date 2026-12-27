import crypto from 'node:crypto';
import path from 'node:path';
import { isAdbSerial } from './adb-client';
import { DEFAULT_VIRTUAL_DESKTOP_NAME } from './virtual-desktop';
import type { LogBuffer } from './log-buffer';
import type { Clock, FileSystemPort } from './ports';
import { NodeFileSystemPort, SystemClock } from './ports';
import type { SessionJournal } from './types';

export const SESSION_JOURNAL_FILENAME = 'session-journal.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function hasPendingCleanup(journal: SessionJournal): boolean {
  return Boolean(
    journal.pendingAndroidRestore ||
    journal.pendingDesktopCleanup ||
    journal.scrcpyPids.top ||
    journal.scrcpyPids.bottom,
  );
}

export function isValidSessionJournal(value: unknown): value is SessionJournal {
  if (!isRecord(value)) {
    return false;
  }
  if (value.schemaVersion !== 1) {
    return false;
  }
  if (
    typeof value.sessionId !== 'string' ||
    typeof value.dirty !== 'boolean' ||
    typeof value.pendingAndroidRestore !== 'boolean' ||
    typeof value.pendingDesktopCleanup !== 'boolean' ||
    typeof value.deviceSerial !== 'string' ||
    (value.dirty && !isAdbSerial(value.deviceSerial)) ||
    !isPositiveSafeInt(value.bottomDisplayId) ||
    value.bottomDisplayId > 0x7fffffff ||
    !isNonNegativeSafeInt(value.originalStayOnValue) ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string'
  ) {
    return false;
  }

  if (!isRecord(value.appliedOverrides)) {
    return false;
  }
  if (
    !isPositiveSafeInt(value.appliedOverrides.width) ||
    !isPositiveSafeInt(value.appliedOverrides.height) ||
    !isPositiveSafeInt(value.appliedOverrides.density)
  ) {
    return false;
  }

  if (!isRecord(value.scrcpyPids)) {
    return false;
  }
  if (
    (value.scrcpyPids.top !== undefined && !isPositiveSafeInt(value.scrcpyPids.top)) ||
    (value.scrcpyPids.bottom !== undefined && !isPositiveSafeInt(value.scrcpyPids.bottom))
  ) {
    return false;
  }

  if (!isRecord(value.virtualDesktop)) {
    return false;
  }
  if (
    typeof value.virtualDesktop.enabled !== 'boolean' ||
    (value.pendingDesktopCleanup && !value.virtualDesktop.createdName) ||
    (value.virtualDesktop.createdName !== undefined &&
      value.virtualDesktop.createdName !== DEFAULT_VIRTUAL_DESKTOP_NAME) ||
    (value.virtualDesktop.originalIndex !== undefined &&
      !isNonNegativeSafeInt(value.virtualDesktop.originalIndex))
  ) {
    return false;
  }

  return true;
}

interface JournalLoadResult {
  journal: SessionJournal | null;
  corruptRecovered: boolean;
  backupPath?: string;
}

export class SessionJournalStore {
  readonly filePath: string;
  private readonly dataDir: string;
  private readonly fs: FileSystemPort;
  private readonly clock: Clock;
  private readonly logger?: LogBuffer;

  constructor(deps: {
    dataDir: string;
    fs?: FileSystemPort;
    clock?: Clock;
    logger?: LogBuffer;
  }) {
    this.dataDir = deps.dataDir;
    this.filePath = path.join(deps.dataDir, SESSION_JOURNAL_FILENAME);
    this.fs = deps.fs ?? new NodeFileSystemPort();
    this.clock = deps.clock ?? new SystemClock();
    this.logger = deps.logger;
  }

  async load(): Promise<SessionJournal | null> {
    const result = await this.loadWithStatus();
    return result.journal;
  }

  async loadWithStatus(): Promise<JournalLoadResult> {
    const exists = await this.fs.exists(this.filePath);
    if (!exists) {
      return { journal: null, corruptRecovered: false };
    }

    const raw = await this.fs.readFile(this.filePath);
    try {
      const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (!isValidSessionJournal(parsed)) {
        return this.quarantineCorruptFile('Invalid session journal schema');
      }
      if (hasPendingCleanup(parsed)) {
        if (!isAdbSerial(parsed.deviceSerial)) return this.quarantineCorruptFile('Invalid serial');
        parsed.dirty = true;
      }
      return { journal: parsed, corruptRecovered: false };
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'JSON parse error';
      return await this.quarantineCorruptFile(reason);
    }
  }

  private async quarantineCorruptFile(reason: string): Promise<JournalLoadResult> {
    const stamp = this.clock.isoNow().replace(/[:.]/g, '-');
    const nonce = crypto.randomBytes(4).toString('hex');
    const backupPath = path.join(this.dataDir, `session-journal.corrupt.${stamp}.${nonce}.json`);
    await this.fs.rename(this.filePath, backupPath);
    this.logger?.warn(
      'journal',
      `Backed up corrupt session journal (${reason}) and skipped automatic restore.`,
    );
    return { journal: null, corruptRecovered: true, backupPath };
  }

  async writeAtomic(journal: SessionJournal): Promise<SessionJournal> {
    const updated: SessionJournal = {
      ...journal,
      updatedAt: this.clock.isoNow(),
    };
    const serialized = `${JSON.stringify(updated, null, 2)}\n`;
    await this.fs.writeFileAtomic(this.filePath, serialized);
    return updated;
  }

  /**
   * Saves cleanup progress. Cleanup goes on when the write fails: the file on disk is still dirty,
   * so the next launch only repeats the restore.
   */
  async writeProgress(journal: SessionJournal): Promise<SessionJournal> {
    try {
      return await this.writeAtomic(journal);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger?.error('journal', `Could not save cleanup progress (${reason}).`);
      return journal;
    }
  }

  async markDirty(params: {
    sessionId: string;
    deviceSerial: string;
    bottomDisplayId: number;
    originalStayOnValue: number;
    appliedOverrides: SessionJournal['appliedOverrides'];
    deferredDesktop?: SessionJournal['virtualDesktop'];
    virtualDesktopEnabled: boolean;
  }): Promise<SessionJournal> {
    const nowIso = this.clock.isoNow();
    const journal: SessionJournal = {
      schemaVersion: 1,
      sessionId: params.sessionId,
      dirty: true,
      pendingAndroidRestore: true,
      pendingDesktopCleanup: Boolean(params.deferredDesktop),
      deviceSerial: params.deviceSerial,
      bottomDisplayId: params.bottomDisplayId,
      originalStayOnValue: params.originalStayOnValue,
      appliedOverrides: { ...params.appliedOverrides },
      scrcpyPids: {},
      virtualDesktop: params.deferredDesktop ?? {
        enabled: params.virtualDesktopEnabled,
      },
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    return this.writeAtomic(journal);
  }

  finishHostCleanup(current: SessionJournal): Promise<SessionJournal> {
    return this.writeProgress({
      ...current,
      dirty: hasPendingCleanup(current),
      virtualDesktop: current.pendingDesktopCleanup
        ? current.virtualDesktop
        : { enabled: current.virtualDesktop.enabled },
    });
  }

  markClean(current: SessionJournal): Promise<SessionJournal> {
    return this.finishHostCleanup({
      ...current, pendingAndroidRestore: false, pendingDesktopCleanup: false, scrcpyPids: {},
    });
  }
}
