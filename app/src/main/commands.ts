import { constants, open } from 'node:fs/promises';
import { basename } from 'node:path';
import { isAdbSerial } from '../core/adb-client';
import { restoreTarget } from '../core/devices';
import type { Commands, Patch } from '../shared';
import {
  devicePresetChoices,
  isKnownPreset,
  isProfileId,
  parseNickname,
  parseProfileName,
} from '../core/presets';
import {
  type BackupSettings,
  describeChanges,
  MAX_BACKUP_BYTES,
  parseBackup,
  serializeBackup,
} from '../core/settings-backup';
import { createDefaultSettings, sanitizeSettings } from '../core/settings-store';
import { checkShortcut } from '../core/shortcut';
import { blocksDocking, locksSettings } from '../core/state-machine';
import type {
  DevicePreference,
  DiagnosticsHost,
  ProfileId,
  ThorEngine,
  ThorSettings,
  UserProfile,
} from '../core';

type PatchGroup = keyof Patch;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function validatePatch(value: unknown): Patch {
  if (!isPlainObject(value)) throw Error('Invalid settings');
  const snapshot: Partial<Record<PatchGroup, Record<string, unknown>>> = {};
  for (const [group, fields] of Object.entries(value)) {
    if (
      (group !== 'general' && group !== 'display' && group !== 'stream') ||
      !isPlainObject(fields)
    )
      throw Error('Invalid settings group');
    // Snapshot getters once. Only own, sanitized setting names may pass below.
    snapshot[group] = Object.fromEntries(Object.entries(fields));
  }

  const clean = sanitizeSettings(snapshot);

  for (const [group, fields] of Object.entries(snapshot) as Array<
    [PatchGroup, Record<string, unknown>]
  >) {
    const allowed: Record<string, unknown> = clean[group];
    for (const [key, v] of Object.entries(fields)) {
      if (group === 'general' && key === 'globalStopShortcut') {
        const { shortcut, reason } = checkShortcut(v);
        if (reason !== null) throw Error(reason);
        fields[key] = shortcut;
        continue;
      }
      const comparable =
        typeof v === 'string' && (key === 'topMonitorId' || key === 'bottomMonitorId')
          ? v.trim()
          : v;
      if (!Object.hasOwn(allowed, key) || !Object.is(comparable, allowed[key]))
        throw Error('Invalid setting');
      fields[key] = allowed[key];
    }
  }

  return snapshot;
}

function profileName(value: unknown): string {
  const name = parseProfileName(value);
  if (!name) throw Error('Invalid profile name');
  return name;
}

function profileId(value: unknown): ProfileId {
  if (!isProfileId(value)) throw Error('Unknown profile');
  return value;
}

function adbSerial(value: unknown): string {
  if (typeof value !== 'string' || !isAdbSerial(value)) throw Error('Invalid device serial');
  return value;
}

function devicePatch(value: unknown, profiles: readonly UserProfile[]): Partial<DevicePreference> {
  if (!isPlainObject(value)) throw Error('Invalid device settings');
  const { nickname, preset, ...rest } = value;
  if (Object.keys(rest).length) throw Error('Invalid device settings');
  const patch: Partial<DevicePreference> = {};
  if (nickname !== undefined) {
    patch.nickname = nickname === null ? null : parseNickname(nickname);
    if (nickname !== null && !patch.nickname) throw Error('Invalid nickname');
  }
  if (preset !== undefined) {
    const choice = devicePresetChoices(profiles).find(({ id }) => id === preset);
    if (preset !== null && !choice) throw Error('Unknown preset');
    patch.preset = choice?.id ?? null;
  }
  return patch;
}

/** Electron forwards an error's message to the page. A write error's message has the full path. */
const saveError = (error: unknown, fallback: string) =>
  Error((error as NodeJS.ErrnoException)?.code || fallback);

async function readBackup(path: string): Promise<ReturnType<typeof parseBackup>> {
  const unreadable = { error: 'Could not open that file. Try another one.' };
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return unreadable;
      // Read one byte past the limit, even if the file grows after opening.
      const bytes = Buffer.allocUnsafe(MAX_BACKUP_BYTES + 1);
      let used = 0;
      while (used < bytes.length) {
        const { bytesRead } = await file.read(bytes, used, bytes.length - used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used > MAX_BACKUP_BYTES)
        return { error: 'That file is too large to be a ThorDDD settings backup.' };
      return parseBackup(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)));
    } finally {
      await file.close();
    }
  } catch {
    return unreadable;
  }
}

export async function restoreDisplay(engine: ThorEngine, target: string) {
  if (target !== restoreTarget(engine.getSnapshot())) return false;
  await engine.emergencyRestore();
  return engine.getLastRecoveryNotice()?.kind === 'emergency-restored';
}

export function commands(
  engine: ThorEngine,
  host: {
    version: string;
    theme: () => 'light' | 'dark';
    machine: () => Omit<DiagnosticsHost, 'appVersion'>;
    copy: (text: string) => void;
    saveReport: (text: string) => Promise<string | null>;
    saveBackup: (text: string) => Promise<string | null>;
    /** Resolves to the full path, which stays in the main process. */
    chooseBackup: () => Promise<string | null>;
    help: () => Promise<void>;
  },
): Commands {
  const report = () => engine.formatDiagnostics({ appVersion: host.version, ...host.machine() });
  // The checked backup stays here, so the page can only confirm it, not supply one.
  let backup: { settings: BackupSettings; current: ThorSettings } | null = null;
  let session = 0;
  engine.onStateChange(({ state }) => {
    if (locksSettings(state)) {
      backup = null;
      session++;
    }
  });

  let busy = false;
  const requireUnlocked = () => {
    if (locksSettings(engine.getSnapshot().state)) throw Error('Settings are locked during a session');
  };
  const exclusive = <T>(mode: 'export' | 'change', action: () => Promise<T>) => async () => {
    if (mode === 'change') requireUnlocked();
    if (busy) throw Error('Another file or settings operation is in progress');
    busy = true;
    try {
      return await action();
    } finally {
      busy = false;
    }
  };
  return {
    async getInitialState() {
      const monitors = await engine.getMonitors();
      return {
        appVersion: host.version,
        isDemoMode: false,
        resolvedTheme: host.theme(),
        monitors,
        settings: engine.getSettings(),
        snapshot: engine.getSnapshot(),
        recentLogs: engine.getLogs(),
        recentSessions: engine.getRecentSessions(),
      };
    },
    async startDock(serial) {
      const s = engine.getSnapshot();
      if (s.state === 'Connecting' && s.device.serial === serial && !blocksDocking(s.pendingRecovery))
        await engine.startDock();
    },
    async stopSession() {
      await engine.stopSession();
    },
    async retryCleanup() {
      await engine.retryCleanup();
    },
    emergencyRestore: (target) => restoreDisplay(engine, target),
    async pollDevicesOnce() {
      await engine.pollDevicesOnce();
    },
    async dismissError() {
      await engine.dismissError();
    },
    async recheckTools() {
      if (engine.getSnapshot().state === 'Error') await engine.recheckTools();
    },
    async selectDevice(serial) {
      await engine.selectDevice(adbSerial(serial));
    },
    updateSettings(patch) {
      const valid = validatePatch(patch);
      if (valid.display || valid.stream) requireUnlocked();
      return engine.updateSettings(valid);
    },
    applyPreset(id) {
      requireUnlocked();
      if (!isKnownPreset(id, engine.getSettings().profiles)) throw Error('Unknown preset');
      return engine.applyPreset(id);
    },
    async saveProfile(name) {
      requireUnlocked();
      return engine.saveProfile(profileName(name));
    },
    async duplicatePreset(id) {
      // A queued request can outlive cleanup. Reject it at arrival as well as at write time.
      requireUnlocked();
      return engine.duplicatePreset(id);
    },
    async renameProfile(id, name) {
      requireUnlocked();
      return engine.renameProfile(profileId(id), profileName(name));
    },
    async deleteProfile(id) {
      requireUnlocked();
      return engine.deleteProfile(profileId(id));
    },
    async updateDevice(serial, patch) {
      requireUnlocked();
      return engine.updateDevice(
        adbSerial(serial),
        devicePatch(patch, engine.getSettings().profiles),
      );
    },
    async completeOnboarding() {
      await engine.updateSettings({ onboardingCompleted: true });
    },
    async reopenOnboarding() {
      await engine.updateSettings({ onboardingCompleted: false });
    },
    async copyDiagnostics() {
      const text = await report();
      host.copy(text);
      return text;
    },
    exportDiagnostics: exclusive('export', async () => {
      try {
        return await host.saveReport(await report());
      } catch (error) {
        throw saveError(error, 'Could not save diagnostics');
      }
    }),
    exportSettings: exclusive('export', async () => {
      const text = serializeBackup(engine.getSettings());
      if (Buffer.byteLength(text) > MAX_BACKUP_BYTES)
        return { error: 'These settings exceed the 1 MB backup limit.' };
      try {
        return await host.saveBackup(text);
      } catch (error) {
        throw saveError(error, 'Could not export settings');
      }
    }),
    importSettings: exclusive('change', async () => {
      backup = null;
      const started = session;
      let path;
      try {
        path = await host.chooseBackup();
      } catch (error) {
        throw saveError(error, 'Could not open the backup dialog');
      }
      if (!path) return null;
      const read = await readBackup(path);
      if ('error' in read) return read;
      // A session can start from the tray while the dialog is open.
      if (session !== started) throw Error('Settings are locked during a session');
      const current = engine.getSettings();
      const summary = describeChanges(current, read.settings);
      if (summary) backup = { settings: read.settings, current };
      return { file: basename(path), summary };
    }),
    restoreSettings: exclusive('change', async () => {
      const chosen = backup;
      backup = null;
      if (!chosen) throw Error('No backup to restore');
      return engine.replaceSettings(chosen.settings, chosen.current);
    }),
    resetSettings: exclusive('change', async () => {
      backup = null;
      return engine.replaceSettings(createDefaultSettings());
    }),
    async clearSessionHistory() {
      await engine.clearSessionHistory();
    },
    async openExternalHelp(topic) {
      if (topic !== 'usb-debugging') throw Error('Unknown topic');
      await host.help();
    },
  };
}
