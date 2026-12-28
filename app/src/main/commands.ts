import { isAdbSerial } from '../core/adb-client';
import type { Commands, Patch } from '../shared';
import {
  devicePresetChoices,
  isKnownPreset,
  isProfileId,
  parseNickname,
  parseProfileName,
} from '../core/presets';
import { sanitizeSettings } from '../core/settings-store';
import { checkShortcut } from '../core/shortcut';
import type { DevicePreference, DiagnosticsHost, ProfileId, ThorEngine, UserProfile } from '../core';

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

export function commands(
  engine: ThorEngine,
  host: {
    version: string;
    theme: () => 'light' | 'dark';
    machine: () => Omit<DiagnosticsHost, 'appVersion'>;
    copy: (text: string) => void;
    saveReport: (text: string) => Promise<string | null>;
    help: () => Promise<void>;
  },
): Commands {
  const report = () => engine.formatDiagnostics({ appVersion: host.version, ...host.machine() });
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
    async startDock() {
      const s = engine.getSnapshot();
      if (s.state === 'Connecting' && !s.pendingRecovery?.pendingAndroidRestore)
        await engine.startDock();
    },
    async stopSession() {
      await engine.stopSession();
    },
    async emergencyRestore() {
      await engine.emergencyRestore();
      return engine.getLastRecoveryNotice()?.kind === 'emergency-restored';
    },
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
      return engine.updateSettings(validatePatch(patch));
    },
    applyPreset(id) {
      if (!isKnownPreset(id, engine.getSettings().profiles)) throw Error('Unknown preset');
      return engine.applyPreset(id);
    },
    async saveProfile(name) {
      return engine.saveProfile(profileName(name));
    },
    async renameProfile(id, name) {
      return engine.renameProfile(profileId(id), profileName(name));
    },
    async deleteProfile(id) {
      return engine.deleteProfile(profileId(id));
    },
    async updateDevice(serial, patch) {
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
    async exportDiagnostics() {
      try {
        return await host.saveReport(await report());
      } catch (error) {
        // Electron forwards the error message to the page. A write error includes the full path.
        throw Error((error as NodeJS.ErrnoException)?.code || 'Could not save diagnostics');
      }
    },
    async openExternalHelp(topic) {
      if (topic !== 'usb-debugging') throw Error('Unknown topic');
      await host.help();
    },
  };
}
