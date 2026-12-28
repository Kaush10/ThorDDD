import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyPresetToSettings,
  createDefaultSettings,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  importLegacySettingsOnce,
  InMemoryFileSystem,
  LogBuffer,
  NodeFileSystemPort,
  parseBitrateToMbps,
  parseLegacySettings,
  QUALITY_PRESETS,
  saveProfile,
  SESSION_JOURNAL_FILENAME,
  SessionJournalStore,
  SETTINGS_FILENAME,
  SettingsStore,
  ThorEngine,
} from '../src/core';

describe('Settings Store, Quality Presets & Legacy config/settings.txt Migration', () => {
  // Chaos Matrix #29
  it('imports config/settings.txt once with CRLF/comments/custom bitrates and stays idempotent on second launch', async () => {
    const binDir = 'C:\\ThorDDD\\bin';
    const dataDir = 'C:\\ThorDDD\\AppData';
    const legacyPath = 'C:\\ThorDDD\\config\\settings.txt';
    const fs = new InMemoryFileSystem();
    fs.seedValidToolBinDir(binDir);

    const legacyContent = [
      '# ============================================================',
      '# THOR DOCK CONFIGURATION SETTINGS',
      '# ============================================================',
      '',
      'BOTTOM_WIDTH=800',
      'BOTTOM_HEIGHT=1600',
      'BOTTOM_DENSITY=240',
      'TOP_BITRATE=64M',
      'BOTTOM_BITRATE="32000K"',
      'AUDIO_CODEC=opus',
      'BOTTOM_WIN_Y=1440',
      '# Commented override ignored',
      '# BOTTOM_DISPLAY_ID=2',
      'UNKNOWN_JUNK=abc',
      'MALFORMED_LINE_WITHOUT_EQUALS',
      'BOTTOM_WIDTH_BAD=99999',
    ].join('\r\n');

    fs.seedFile(legacyPath, legacyContent);
    const clock = new FakeClock();
    const runner = new FakeCommandRunner();
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({ exitCode: 0, stdout: 'List of devices attached\n' }),
    );

    // Launch 1: imports legacy settings
    const engine1 = new ThorEngine({
      dataDir,
      fs,
      clock,
      runner,
      displayProvider: new FakeDisplayProvider(),
      toolResolveOptions: { binDirOverride: binDir },
      legacyConfigSearchPaths: [legacyPath],
      autoStartPolling: false,
    });

    await engine1.start();
    const imported = engine1.getSettings();
    expect(imported.display.bottomWidth).toBe(800);
    expect(imported.display.bottomHeight).toBe(1600);
    expect(imported.display.bottomDensity).toBe(240);
    expect(imported.display.manualBottomWindowY).toBe(1440);
    expect(imported.display.mappingMode).toBe('auto');
    expect(imported.display.useManualCoordinates).toBe(false);
    expect(imported.stream.topBitrateMbps).toBe(64);
    expect(imported.stream.bottomBitrateMbps).toBe(32);
    expect(imported.stream.audioCodec).toBe('opus');
    expect(imported.preset).toBe('custom');
    expect(imported.migration.legacyConfigImported).toBe(true);
    expect(imported.migration.legacyConfigImportedAt).toBeDefined();

    // Legacy file must remain completely untouched
    expect(await fs.readFile(legacyPath)).toBe(legacyContent);

    // User changes settings in app
    await engine1.updateSettings({
      display: { bottomWidth: 720 },
      stream: { topBitrateMbps: 99, bottomBitrateMbps: 48, audioCodec: 'raw' },
    });

    // Launch 2: must NOT re-import or clobber user's updated settings
    const engine2 = new ThorEngine({
      dataDir,
      fs,
      clock,
      runner,
      displayProvider: new FakeDisplayProvider(),
      toolResolveOptions: { binDirOverride: binDir },
      legacyConfigSearchPaths: [legacyPath],
      autoStartPolling: false,
    });

    await engine2.start();
    const relaunched = engine2.getSettings();
    expect(relaunched.display.bottomWidth).toBe(720);
    expect(relaunched.stream.topBitrateMbps).toBe(99);
    expect(relaunched.stream.audioCodec).toBe('raw');
    expect(relaunched.preset).toBe('maximum-99m');
  });

  it('handles legacy settings.txt matching Maximum 99M baseline and rejects out-of-bounds values cleanly', async () => {
    const parsed = parseLegacySettings(
      [
        'BOTTOM_WIDTH=100', // below min 320
        'BOTTOM_HEIGHT=99999', // above max 3840
        'BOTTOM_DENSITY=50', // below min 100
        'TOP_BITRATE=500M', // above max 150M
        'BOTTOM_BITRATE=1M', // below min 2M
        'AUDIO_CODEC=mp3', // disallowed
        'BOTTOM_WIN_Y=notanumber',
      ].join('\n'),
    );
    expect(parsed.importedKeys).toEqual([]);
    expect(parsed.warnings).toHaveLength(7);

    const fs = new InMemoryFileSystem();
    const clock = new FakeClock();
    const baselinePath = 'C:\\ThorDDD\\config\\settings.txt';
    fs.seedFile(
      baselinePath,
      [
        'BOTTOM_WIDTH=720',
        'BOTTOM_HEIGHT=1920',
        'BOTTOM_DENSITY=200',
        'TOP_BITRATE=99M',
        'BOTTOM_BITRATE=48M',
        'AUDIO_CODEC=raw',
        'BOTTOM_WIN_Y=1080',
      ].join('\n'),
    );

    const res = await importLegacySettingsOnce({
      settings: createDefaultSettings(),
      searchPaths: [baselinePath],
      fs,
      clock,
    });
    expect(res.imported).toBe(true);
    expect(res.settings.preset).toBe('maximum-99m');
    expect(res.warnings).toEqual([]);
  });

  // Chaos Matrix #30
  it('recovers cleanly from corrupt settings.json and corrupt session-journal.json with backups', async () => {
    const dataDir = 'C:\\ThorDDD\\AppData';
    const fs = new InMemoryFileSystem();
    const clock = new FakeClock();
    const logger = new LogBuffer({ clock });

    // Truncated invalid JSON bytes on disk
    fs.seedFile(path.join(dataDir, SETTINGS_FILENAME), '{"schemaVersion": 1, "preset": "max');
    fs.seedFile(path.join(dataDir, SESSION_JOURNAL_FILENAME), '{"schemaVersion": 1, "dirty": tr');

    const settingsStore = new SettingsStore({ dataDir, fs, clock, logger });
    const journalStore = new SessionJournalStore({ dataDir, fs, clock, logger });

    const settingsRes = await settingsStore.loadWithStatus();
    expect(settingsRes.corruptRecovered).toBe(true);
    expect(settingsRes.backupPath).toBeDefined();
    expect(await fs.exists(settingsRes.backupPath!)).toBe(true);
    expect(settingsRes.settings).toEqual(createDefaultSettings());

    const journalRes = await journalStore.loadWithStatus();
    expect(journalRes.corruptRecovered).toBe(true);
    expect(journalRes.journal).toBeNull();
    expect(journalRes.backupPath).toBeDefined();
    expect(await fs.exists(journalRes.backupPath!)).toBe(true);

    // Corrupt schema (valid JSON but invalid schema fields) also quarantined safely without clobbering same-ms backup
    fs.seedFile(path.join(dataDir, SESSION_JOURNAL_FILENAME), JSON.stringify({ hello: 'world' }));
    const badSchemaRes = await journalStore.loadWithStatus();
    expect(badSchemaRes.corruptRecovered).toBe(true);
    expect(badSchemaRes.journal).toBeNull();
    expect(badSchemaRes.backupPath).toBeDefined();
    expect(badSchemaRes.backupPath).not.toBe(journalRes.backupPath);
    expect(await fs.exists(journalRes.backupPath!)).toBe(true);
    expect(await fs.exists(badSchemaRes.backupPath!)).toBe(true);
  });

  it('supports all 4 curated quality presets and switches to custom when stream parameters are edited', async () => {
    expect(QUALITY_PRESETS.map((p) => p.id)).toEqual([
      'balanced',
      'competitive-120',
      'maximum-99m',
      'custom',
    ]);

    const dataDir = 'C:\\ThorDDD\\AppData';
    const fs = new InMemoryFileSystem();
    const clock = new FakeClock();
    const store = new SettingsStore({ dataDir, fs, clock });

    let current = createDefaultSettings();
    current = await store.applyPreset(current, 'balanced');
    expect(current.preset).toBe('balanced');
    expect(current.stream).toMatchObject({
      topBitrateMbps: 48,
      bottomBitrateMbps: 24,
      videoCodec: 'h264',
      operatingRateFps: 60,
      audioCodec: 'opus',
      gamepadUhid: true,
    });

    current = applyPresetToSettings(current, 'competitive-120');
    expect(current.preset).toBe('competitive-120');
    expect(current.stream.topBitrateMbps).toBe(64);
    expect(current.stream.operatingRateFps).toBe(120);
    expect(current.stream.audioCodec).toBe('raw');

    // Editing bitrate away from preset switches preset to 'custom'
    current = await store.update(current, { stream: { topBitrateMbps: 80 } });
    expect(current.preset).toBe('custom');
    expect(current.stream.topBitrateMbps).toBe(80);
  });

  it('bounds LogBuffer capacity', () => {
    const clock = new FakeClock();
    const logs = new LogBuffer({ capacity: 3, clock });

    logs.info('engine', 'Entry 1');
    logs.info('engine', 'Entry 2');
    logs.warn('adb', 'Entry 3');
    logs.error('scrcpy', 'Stream error');

    const entries = logs.getEntries();
    expect(entries).toHaveLength(3);
    expect(entries[0]?.message).toBe('Entry 2');
  });

  it('loads a settings.json written before profiles existed without changing any of its values', async () => {
    const fs = new InMemoryFileSystem();
    const store = new SettingsStore({ dataDir: 'data', fs, clock: new FakeClock() });
    const { profiles: _, ...before } = {
      ...applyPresetToSettings(createDefaultSettings(), 'competitive-120'),
      onboardingCompleted: true,
    };
    fs.seedFile(`data/${SETTINGS_FILENAME}`, JSON.stringify(before));

    const loaded = await store.load();
    expect(loaded).toEqual({ ...before, profiles: [] });
    expect(loaded.schemaVersion).toBe(1);

    // An edited stream keeps its Custom label, as it did before.
    const custom = { ...before, preset: 'custom', stream: { ...before.stream, topBitrateMbps: 80 } };
    fs.seedFile(`data/${SETTINGS_FILENAME}`, JSON.stringify(custom));
    expect(await store.load()).toEqual({ ...custom, profiles: [] });
  });

  it('keeps the active profile of a settings.json from before the newer window, screen and startup choices', async () => {
    const fs = new InMemoryFileSystem();
    const store = new SettingsStore({ dataDir: 'data', fs, clock: new FakeClock() });
    const saved = saveProfile(createDefaultSettings(), 'Desk', 'profile:desk');
    const added = ['windowMode', 'alwaysOnTop', 'turnScreenOff', 'startMinimized'];
    const old = JSON.stringify(saved, (key, value) => (added.includes(key) ? undefined : value));
    fs.seedFile(`data/${SETTINGS_FILENAME}`, old);
    const loaded = await store.load();
    expect(loaded).toEqual(saved);
    // The filled-in defaults still match what the profile stores.
    const { preset: _, ...unnamed } = loaded;
    expect((await store.save(unnamed)).preset).toBe('profile:desk');

    const typo = {
      ...saved,
      display: { windowMode: 'Windowed', alwaysOnTop: 'true' },
      stream: { turnScreenOff: 'true' },
      general: { startMinimized: 1 },
    };
    fs.seedFile(`data/${SETTINGS_FILENAME}`, JSON.stringify(typo));
    expect(await store.load()).toMatchObject({
      display: { windowMode: 'auto', alwaysOnTop: false },
      stream: { turnScreenOff: false },
      general: { startMinimized: false },
    });
  });

  it('keeps the usable profiles from a hand-edited settings.json and drops the rest', async () => {
    const fs = new InMemoryFileSystem();
    const store = new SettingsStore({ dataDir: 'data', fs, clock: new FakeClock() });
    const base = createDefaultSettings();
    const good = { id: 'profile:a', name: 'Racing', stream: base.stream, arrangement: base.display };
    const load = async (raw: object) => {
      fs.seedFile(`data/${SETTINGS_FILENAME}`, JSON.stringify({ ...base, ...raw }));
      return store.load();
    };

    const { profiles, preset } = await load({
      preset: 'profile:b',
      profiles: [
        good,
        { ...good, id: 'profile:b', name: 'Loud', stream: { topBitrateMbps: 9999, audioCodec: 'mp3' } },
        { ...good, id: 'profile:c', name: 'racing' },
        { ...good, id: 'profile:a', name: 'Same ID' },
        { ...good, id: 'balanced', name: 'Built-in ID' },
        { ...good, id: 'profile:d', name: 'Balanced' },
        { id: 'profile:e' },
        null,
        'Racing',
      ],
    });
    expect(profiles.map((p) => p.name)).toEqual(['Racing', 'Loud']);
    expect(profiles[1]).toMatchObject({
      stream: { topBitrateMbps: 150, bottomBitrateMbps: 48, audioCodec: 'raw' },
      arrangement: { mappingMode: 'auto' },
    });
    expect(preset).toBe('profile:b');

    // A preset that names a missing profile falls back to whatever the values are.
    expect((await load({ preset: 'profile:gone', profiles: [] })).preset).toBe('maximum-99m');
    expect((await load({ profiles: 'none' })).profiles).toEqual([]);
  });

  it('strips UTF-8 BOM, deduplicates repeated legacy keys with last-wins values, and supports G bitrate suffix', () => {
    const bomLegacy = [
      '\uFEFFBOTTOM_WIDTH=720',
      'BOTTOM_WIDTH=800',
      'TOP_BITRATE=1G',
      'BOTTOM_BITRATE=48M',
      'BOTTOM_BITRATE=36M',
    ].join('\n');

    const parsed = parseLegacySettings(bomLegacy);
    expect(parsed.values.bottomWidth).toBe(800);
    expect(parsed.values.bottomBitrateMbps).toBe(36);
    expect(parsed.values.topBitrateMbps).toBeUndefined();
    expect(parsed.importedKeys).toEqual(['BOTTOM_WIDTH', 'BOTTOM_BITRATE']);
    expect(parsed.warnings).toHaveLength(1);

    expect(parseBitrateToMbps('1G', 4, 2000)).toBe(1000);
    expect(parseBitrateToMbps('2g', 1000, 3000)).toBe(2000);
    expect(parseBitrateToMbps('1G', 4, 150)).toBeNull();
  });

  it('imports decimal bit rates and mixed line endings from settings.txt', () => {
    expect(parseLegacySettings('TOP_BITRATE=64000000\rBOTTOM_BITRATE=32000K\r\nBOTTOM_DENSITY=240').values)
      .toEqual({ topBitrateMbps: 64, bottomBitrateMbps: 32, bottomDensity: 240 });
  });

  it('keeps a matching profile when only legacy density is imported', async () => {
    const fs = new InMemoryFileSystem();
    fs.seedFile('settings.txt', 'BOTTOM_DENSITY=240');
    const settings = saveProfile(createDefaultSettings(), 'Desk', 'profile:desk');
    const result = await importLegacySettingsOnce({
      fs, settings, clock: new FakeClock(), searchPaths: ['settings.txt'],
    });
    expect(result.settings.preset).toBe('profile:desk');
  });

  it('retries an empty migration and infers quality from all stream settings', async () => {
    const fs = new InMemoryFileSystem();
    const settings = createDefaultSettings();
    settings.stream.videoCodec = 'h265';
    const migrate = () => importLegacySettingsOnce({
      fs, settings, clock: new FakeClock(), searchPaths: ['settings.txt'],
    });
    fs.seedFile('settings.txt', '\uFEFFBOTTOM_DISPLAY_ID=0\r\nTOP_BITRATE=bad\r\n');
    expect((await migrate()).imported).toBe(false);
    fs.seedFile('settings.txt', '\uFEFFTOP_BITRATE=99M\r\nBOTTOM_HEIGHT=1600\r\n');
    expect(await migrate()).toMatchObject({
      imported: true,
      settings: { preset: 'custom', stream: { videoCodec: 'h265' }, display: { bottomHeight: 1600 } },
    });
  });

  it('performs real NTFS atomic write + overwrite via NodeFileSystemPort without leaving temp files', async () => {
    const tempDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'thorddd-atomic-test-'));
    try {
      const nodeFs = new NodeFileSystemPort();
      const clock = new FakeClock();
      const settingsStore = new SettingsStore({ dataDir: tempDir, fs: nodeFs, clock });
      const journalStore = new SessionJournalStore({ dataDir: tempDir, fs: nodeFs, clock });

      const saved1 = await settingsStore.save(createDefaultSettings());
      const saved2 = await settingsStore.update(saved1, {
        general: { autoDockOnConnect: true, theme: 'dark' },
      });
      expect(saved2.general.autoDockOnConnect).toBe(true);

      const reloaded = await settingsStore.load();
      expect(reloaded.general.theme).toBe('dark');

      const dirty = await journalStore.markDirty({
        sessionId: 'ntfs-session-1',
        deviceSerial: 'THOR2026A01',
        bottomDisplayId: 4,
        originalStayOnValue: 0,
        appliedOverrides: { width: 720, height: 1920, density: 200 },
        virtualDesktopEnabled: true,
      });
      expect(dirty.dirty).toBe(true);

      const clean = await journalStore.markClean(dirty);
      expect(clean.dirty).toBe(false);

      const loadedJournal = await journalStore.load();
      expect(loadedJournal?.dirty).toBe(false);

      // Verify zero stray .tmp.* files remain in directory
      const filesOnDisk = await fsPromises.readdir(tempDir);
      expect(filesOnDisk.sort()).toEqual([SESSION_JOURNAL_FILENAME, SETTINGS_FILENAME]);
    } finally {
      await fsPromises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
