import type { Commands, Patch } from '../shared';
import { QUALITY_PRESET_MAP } from '../core/presets';
import { sanitizeSettings } from '../core/settings-store';
import type { ThorEngine, ThorSettings } from '../core';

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
      const comparable =
        typeof v === 'string' && (key === 'topMonitorId' || key === 'bottomMonitorId')
          ? v.trim()
          : v;
      if (
        key === 'globalStopShortcut' ||
        !Object.hasOwn(allowed, key) ||
        !Object.is(comparable, allowed[key])
      )
        throw Error('Invalid setting');
      fields[key] = allowed[key];
    }
  }

  return snapshot;
}

export function commands(
  engine: ThorEngine,
  host: {
    version: string;
    theme: () => 'light' | 'dark';
    settings: (s: ThorSettings) => void;
    copy: (text: string) => void;
    help: () => Promise<void>;
  },
): Commands {
  let pending = Promise.resolve();
  function save(write: () => Promise<ThorSettings>) {
    const result = pending.then(write).then((settings) => {
      host.settings(settings);
      return settings;
    });
    pending = result.then(
      () => {},
      () => {},
    );
    return result;
  }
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
      if (typeof serial !== 'string' || serial.trim().length === 0)
        throw Error('Invalid device serial');
      const snap = engine.getSnapshot();
      if (!('devices' in snap) || !snap.devices.some((d) => d.serial === serial))
        throw Error('Unknown device');
      await engine.selectDevice(serial);
    },
    updateSettings(patch) {
      const valid = validatePatch(patch);
      return save(() => engine.updateSettings(valid));
    },
    applyPreset(id) {
      if (typeof id !== 'string' || !Object.hasOwn(QUALITY_PRESET_MAP, id))
        throw Error('Unknown preset');
      return save(() => engine.applyPreset(id));
    },
    async completeOnboarding() {
      await save(() => engine.updateSettings({ onboardingCompleted: true }));
    },
    async reopenOnboarding() {
      await save(() => engine.updateSettings({ onboardingCompleted: false }));
    },
    async copyDiagnostics() {
      const report = await engine.formatDiagnosticsReport(host.version);
      host.copy(report);
      return report;
    },
    async openExternalHelp(topic) {
      if (topic !== 'usb-debugging') throw Error('Unknown topic');
      await host.help();
    },
  };
}
