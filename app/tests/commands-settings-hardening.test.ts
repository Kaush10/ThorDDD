import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  applyPresetToSettings,
  createDefaultSettings,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  QUALITY_PRESETS,
  sanitizeSettings,
  SETTINGS_FILENAME,
  SettingsStore,
  ThorEngine,
  type QualityPresetId,
} from '../src/core';
import { commands, validatePatch } from '../src/main/commands';

describe('SettingsStore, Presets & Commands Hardening', () => {
  it('trims nullable monitor ID strings and prevents explicit undefined patches from wiping saved settings', async () => {
    const sanitized = sanitizeSettings({
      display: {
        topMonitorId: '  display-1  ',
        bottomMonitorId: '\tdisplay-2\n',
      },
      migration: {
        legacyConfigImported: true,
        legacyConfigImportedAt: '  2026-01-01T00:00:00.000Z  ',
      },
    });
    expect(sanitized.display.topMonitorId).toBe('display-1');
    expect(sanitized.display.bottomMonitorId).toBe('display-2');
    expect(sanitized.migration.legacyConfigImportedAt).toBe('2026-01-01T00:00:00.000Z');

    const whitespaceOnly = sanitizeSettings({
      display: {
        topMonitorId: '   ',
        bottomMonitorId: '',
      },
    });
    expect(whitespaceOnly.display.topMonitorId).toBeNull();
    expect(whitespaceOnly.display.bottomMonitorId).toBeNull();

    const fs = new InMemoryFileSystem();
    const clock = new FakeClock();
    const store = new SettingsStore({ dataDir: 'C:\\ThorDDD\\AppData', fs, clock });

    const saved = await store.save({
      ...createDefaultSettings(),
      onboardingCompleted: true,
      preset: 'competitive-120',
      display: {
        ...createDefaultSettings().display,
        topMonitorId: 'mon-top',
        bottomMonitorId: 'mon-bot',
        bottomWidth: 800,
        bottomHeight: 1600,
      },
      stream: {
        ...createDefaultSettings().stream,
        topBitrateMbps: 64,
        bottomBitrateMbps: 32,
      },
      general: {
        ...createDefaultSettings().general,
        autoDockOnConnect: true,
        theme: 'dark',
      },
    });

    const updated = await store.update(saved, {
      onboardingCompleted: undefined,
      preset: undefined,
      display: {
        bottomWidth: undefined,
        topMonitorId: undefined,
        bottomMonitorId: null,
        bottomHeight: 1440,
      },
      stream: {
        topBitrateMbps: undefined,
      },
      general: {
        autoDockOnConnect: undefined,
        theme: undefined,
      },
    });

    expect(updated.onboardingCompleted).toBe(true);
    expect(updated.preset).toBe('competitive-120');
    expect(updated.display.bottomWidth).toBe(800);
    expect(updated.display.topMonitorId).toBe('mon-top');
    expect(updated.display.bottomMonitorId).toBeNull();
    expect(updated.display.bottomHeight).toBe(1440);
    expect(updated.stream.topBitrateMbps).toBe(64);
    expect(updated.general.autoDockOnConnect).toBe(true);
    expect(updated.general.theme).toBe('dark');
  });

  it('appends a random hex nonce to quarantined corrupt settings backups so same-ms failures never collide', async () => {
    const dataDir = 'C:\\ThorDDD\\AppData';
    const settingsPath = path.join(dataDir, SETTINGS_FILENAME);
    const fs = new InMemoryFileSystem();
    const clock = new FakeClock({ startMs: 1_700_000_000_000 });
    const store = new SettingsStore({ dataDir, fs, clock });

    fs.seedFile(settingsPath, '{corrupt-1');
    const first = await store.loadWithStatus();
    expect(first.corruptRecovered).toBe(true);
    expect(first.backupPath).toMatch(/settings\.corrupt\..+\.[0-9a-f]{8}\.json$/);

    // Same millisecond on FakeClock: second corruption must NOT overwrite the first backup
    fs.seedFile(settingsPath, '{corrupt-2');
    const second = await store.loadWithStatus();
    expect(second.corruptRecovered).toBe(true);
    expect(second.backupPath).toMatch(/settings\.corrupt\..+\.[0-9a-f]{8}\.json$/);
    expect(second.backupPath).not.toBe(first.backupPath);

    expect(await fs.readFile(first.backupPath!)).toBe('{corrupt-1');
    expect(await fs.readFile(second.backupPath!)).toBe('{corrupt-2');
  });

  it('falls back safely to custom when applyPresetToSettings receives an unknown or prototype presetId', () => {
    const base = createDefaultSettings();

    for (const badId of ['does-not-exist', 'constructor', 'toString', '__proto__', '']) {
      const next = applyPresetToSettings(base, badId as QualityPresetId);
      expect(next.preset).toBe('custom');
      expect(next.stream).toEqual(base.stream);
    }

    // Baseline preset values remain preserved
    const balanced = applyPresetToSettings(base, 'balanced');
    expect(balanced.preset).toBe('balanced');
    expect(balanced.stream.topBitrateMbps).toBe(
      QUALITY_PRESETS.find((p) => p.id === 'balanced')!.stream!.topBitrateMbps,
    );
  });

  it('returns fresh plain objects from validatePatch, trims monitor IDs, and rejects non-plain prototypes or getter TOCTOU', () => {
    // Whitespace-padded monitor IDs are accepted and normalized to trimmed values
    const paddedInput = {
      display: {
        topMonitorId: '  display-1  ',
        bottomMonitorId: ' display-2 ',
      },
    };
    const validatedPadded = validatePatch(paddedInput);
    expect(validatedPadded).toEqual({
      display: {
        topMonitorId: 'display-1',
        bottomMonitorId: 'display-2',
      },
    });
    expect(validatedPadded).not.toBe(paddedInput);
    expect(validatedPadded.display).not.toBe(paddedInput.display);

    // Whitespace-only monitor IDs and padded enum strings are rejected
    expect(() => validatePatch({ display: { topMonitorId: '   ' } })).toThrow();
    expect(() => validatePatch({ stream: { audioCodec: '  raw  ' } })).toThrow();
    expect(() => validatePatch({ display: { bottomWidth: undefined } })).toThrow();
    const docked = { display: { windowMode: 'windowed' }, stream: { turnScreenOff: true } };
    expect(validatePatch(docked)).toEqual(docked);
    for (const windowMode of ['Windowed', 'maximized', null, true]) {
      expect(() => validatePatch({ display: { windowMode } })).toThrow('Invalid setting');
    }
    expect(() => validatePatch({ stream: { turnScreenOff: 'true' } })).toThrow('Invalid setting');
    const pinned = { display: { alwaysOnTop: true }, general: { startMinimized: true } };
    expect(validatePatch(pinned)).toEqual(pinned);
    expect(() => validatePatch({ display: { alwaysOnTop: 1 } })).toThrow('Invalid setting');
    expect(() => validatePatch({ general: { startMinimized: 'yes' } })).toThrow('Invalid setting');

    // Non-plain prototypes at root or group level are rejected
    const customProtoRoot = Object.create({ stream: { audioCodec: 'opus' } });
    expect(() => validatePatch(customProtoRoot)).toThrow('Invalid settings');
    class FakePatch {
      stream = { audioCodec: 'opus' };
    }
    expect(() => validatePatch(new FakePatch())).toThrow('Invalid settings');
    expect(() => validatePatch({ stream: new Date() })).toThrow('Invalid settings group');
    expect(() =>
      validatePatch({ stream: Object.create({ audioCodec: 'opus' }) }),
    ).toThrow('Invalid settings group');

    // Getter properties are evaluated once and never retained on the returned patch
    let getterReads = 0;
    const getterGroup: Record<string, unknown> = {};
    Object.defineProperty(getterGroup, 'audioCodec', {
      enumerable: true,
      get() {
        getterReads += 1;
        return getterReads === 1 ? 'opus' : 'invalid';
      },
    });
    const validatedFromGetter = validatePatch({ stream: getterGroup });
    expect(getterReads).toBe(1);
    expect(validatedFromGetter).toEqual({ stream: { audioCodec: 'opus' } });
    const desc = Object.getOwnPropertyDescriptor(validatedFromGetter.stream, 'audioCodec');
    expect(desc?.get).toBeUndefined();
    expect(desc?.value).toBe('opus');
  });

  it('guards selectDevice and applyPreset against non-string or empty runtime inputs', async () => {
    const engine = new ThorEngine({
      dataDir: 'C:\\ThorDDD\\AppData',
      runner: new FakeCommandRunner(),
      displayProvider: new FakeDisplayProvider(),
      fs: new InMemoryFileSystem(),
      autoStartPolling: false,
    });
    const api = commands(engine, {
      version: 'test',
      theme: () => 'dark',
      machine: () => ({
        platform: 'win32',
        release: '10.0.26100',
        arch: 'x64',
        hostname: 'TEST-PC',
        usernames: ['tester'],
      }),
      copy: vi.fn(),
      saveReport: vi.fn(),
      saveBackup: vi.fn(),
      chooseBackup: vi.fn(),
      help: vi.fn(),
    });

    for (const badSerial of [null, undefined, 123, {}, '', '   ']) {
      await expect(api.selectDevice(badSerial as never)).rejects.toThrow('Invalid device serial');
    }

    for (const badPreset of [null, undefined, 42, {}, ['balanced'], 'unknown']) {
      expect(() => api.applyPreset(badPreset as never)).toThrow('Unknown preset');
    }
  });
});
