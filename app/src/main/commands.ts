import type { Commands, Patch } from '../shared';
import { QUALITY_PRESETS } from '../core/presets';
import { sanitizeSettings } from '../core/settings-store';
import type { ThorEngine, ThorSettings } from '../core';
import { isDeepStrictEqual } from 'node:util';

export function validatePatch(value: unknown): Patch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid settings');
  const clean = sanitizeSettings(value);
  for (const [group, fields] of Object.entries(value)) {
    if (
      (group !== 'general' && group !== 'display' && group !== 'stream') ||
      !fields ||
      typeof fields !== 'object' ||
      Array.isArray(fields)
    )
      throw Error('Invalid settings group');
    for (const [key, v] of Object.entries(fields)) {
      const allowed: Record<string, unknown> = clean[group];
      if (
        key === 'globalStopShortcut' ||
        !Object.hasOwn(allowed, key) ||
        !isDeepStrictEqual(v, allowed[key])
      )
        throw Error('Invalid setting');
    }
  }
  return value;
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
      if (!QUALITY_PRESETS.some((p) => p.id === id)) throw Error('Unknown preset');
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
