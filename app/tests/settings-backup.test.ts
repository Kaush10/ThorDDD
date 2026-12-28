import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { globalShortcut, Menu, type BrowserWindow } from 'electron';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultSettings,
  describeChanges,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  MAX_BACKUP_BYTES,
  parseBackup,
  PROFILE_LIMIT,
  sanitizeSettings,
  serializeBackup,
  SettingsStore,
  ThorEngine,
  type ThorSettings,
} from '../src/core';
import { commands } from '../src/main/commands';
import { registerIPC } from '../src/main/ipc';
import { companion } from '../src/main/tray';
import { fixture, type UI } from '../src/renderer/model';
import { Preferences } from '../src/renderer/Preferences';

const ipc = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>());
vi.mock('electron', () => ({
  ipcMain: { handle: ipc.set.bind(ipc), removeHandler: ipc.delete.bind(ipc) },
  Menu: { buildFromTemplate: vi.fn((template) => ({ template })) },
  Tray: class {
    on() {}
    setImage() {}
    setToolTip() {}
    setContextMenu() {}
    destroy() {}
  },
  nativeTheme: { shouldUseDarkColorsForSystemIntegratedUI: false, on: vi.fn(), off: vi.fn() },
  nativeImage: { createFromPath: vi.fn(() => ({})) },
  globalShortcut: { register: vi.fn(() => true), unregister: vi.fn(), unregisterAll: vi.fn() },
}));

/** Settings with something of the user's own in every section. */
function personal(): ThorSettings {
  const { settings } = fixture('ready', 'light', createDefaultSettings());
  return sanitizeSettings({
    ...settings,
    preset: 'profile:night-racing',
    display: { ...settings.display, bottomDensity: 240, topMonitorId: '2528732444' },
    general: { ...settings.general, theme: 'dark', globalStopShortcut: 'Ctrl+Alt+F9' },
    migration: { legacyConfigImported: true, legacyConfigImportedAt: '2026-01-01T00:00:00.000Z' },
  });
}

type Json = Record<string, any>;
/** A valid backup file after one edit. */
function edited(edit: (file: Json) => void): string {
  const file = JSON.parse(serializeBackup(personal())) as Json;
  edit(file);
  return JSON.stringify(file);
}
const errorOf = (text: string) => {
  const result = parseBackup(text);
  return 'error' in result ? result.error : null;
};

describe('backup file', () => {
  it('brings back every choice and leaves out what belongs to this PC', () => {
    const settings = personal();
    const { preset, profiles, devices, display, stream, general } = settings;
    const text = serializeBackup(settings);
    expect(parseBackup(`\uFEFF${text}`)).toEqual({
      settings: { preset, profiles, devices, display, stream, general },
    });
    expect(text).not.toMatch(/onboarding|migration|legacy/i);
  });

  it('fills a setting that an older backup does not have', () => {
    const result = parseBackup(edited(({ settings }) => delete settings.general.globalStopShortcut));
    expect(result).toMatchObject({
      settings: { general: { theme: 'dark', globalStopShortcut: 'CommandOrControl+Shift+Q' } },
    });
  });

  it('restores a backup from before the newer window, screen and startup choices unchanged', () => {
    const { preset, profiles, devices, display, stream, general } = personal();
    const old = edited(({ settings }) => {
      delete settings.display.windowMode;
      delete settings.display.alwaysOnTop;
      delete settings.stream.turnScreenOff;
      delete settings.general.startMinimized;
      for (const profile of settings.profiles) {
        delete profile.arrangement.windowMode;
        delete profile.arrangement.alwaysOnTop;
        delete profile.stream.turnScreenOff;
      }
    });
    expect(old).not.toMatch(/windowMode|alwaysOnTop|turnScreenOff|startMinimized/);
    expect(parseBackup(old)).toEqual({
      settings: { preset, profiles, devices, display, stream, general },
    });
    expect([display.windowMode, stream.turnScreenOff]).toEqual(['auto', false]);
    expect([display.alwaysOnTop, general.startMinimized]).toEqual([false, false]);
  });

  it.each([
    ['', 'not valid JSON'],
    ['{"format":', 'not valid JSON'],
    ['null', 'not a ThorDDD settings backup'],
    ['[]', 'not a ThorDDD settings backup'],
    [JSON.stringify(createDefaultSettings()), 'not a ThorDDD settings backup'],
    [edited((f) => (f.version = 2)), 'cannot read that backup'],
    [edited((f) => delete f.settings.stream), 'no “stream” section'],
    [edited((f) => (f.settings = null)), 'incomplete'],
  ])('refuses a file that is not a readable backup: %.40s', (text, reason) => {
    expect(errorOf(text)).toContain(reason);
  });

  it.each<[string, (settings: Json) => void]>([
    ['stream.topBitrateMbps', (s) => (s.stream.topBitrateMbps = 9000)],
    ['stream.videoCodec', (s) => (s.stream.videoCodec = 'av1')],
    ['display.bottomDisplayIdOverride', (s) => (s.display.bottomDisplayIdOverride = 0)],
    ['display', (s) => (s.display = [])],
    ['general', (s) => (s.general = null)],
    ['profiles.2', (s) => s.profiles.push(null)],
    ['profiles.0', (s) => s.profiles.unshift(null)],
    ['general.theme', (s) => (s.general.theme = 'sepia')],
    ['general.globalStopShortcut', (s) => (s.general.globalStopShortcut = 'CommandOrControl+C')],
    ['stream.turnScreenOff', (s) => (s.stream.turnScreenOff = 'yes')],
    ['display.windowMode', (s) => (s.display.windowMode = 'maximized')],
    ['display.alwaysOnTop', (s) => (s.display.alwaysOnTop = 'yes')],
    ['general.startMinimized', (s) => (s.general.startMinimized = 1)],
    ['profiles.0.arrangement.alwaysOnTop', (s) => (s.profiles[0].arrangement.alwaysOnTop = null)],
    ['profiles.1.stream.turnScreenOff', (s) => (s.profiles[1].stream.turnScreenOff = 1)],
    ['profiles.0.arrangement.windowMode', (s) => (s.profiles[0].arrangement.windowMode = null)],
    ['general.telemetry', (s) => (s.general.telemetry = true)],
    ['migration', (s) => (s.migration = { legacyConfigImported: false })],
    ['preset', (s) => (s.preset = 'profile:missing')],
    ['profiles.0.stream.topBitrateMbps', (s) => (s.profiles[0].stream.topBitrateMbps = 1)],
    ['profiles.1', (s) => (s.profiles[1].name = 'NIGHT RACING')],
    ['devices.THOR-02B7C4.preset', (s) => (s.devices['THOR-02B7C4'].preset = 'custom')],
    ['devices.-s', (s) => (s.devices['-s'] = { nickname: 'Flag', preset: null })],
  ])('names the value it refuses: %s', (path, edit) => {
    expect(errorOf(edited(({ settings }) => edit(settings)))).toContain(`“settings.${path}”`);
  });

  it('accepts prototype names only as device serials, never as settings fields', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const entry = { nickname: 'Travel', preset: null };
      const text = edited(({ settings }) => {
        settings.devices = { [key]: entry };
      });
      const result = parseBackup(text);
      if ('error' in result) throw Error(result.error);
      expect(Object.entries(result.settings.devices)).toEqual([[key, entry]]);
      const invalid = edited(({ settings }) => {
        settings.general = { [key]: entry };
      });
      expect(errorOf(invalid)).toContain(`settings.general.${key}`);
    }
  });

  it('describes only what a restore would change', () => {
    const current = createDefaultSettings();
    expect(describeChanges(current, createDefaultSettings())).toBe('');
    expect(describeChanges(current, personal())).toBe(
      'Profiles: 0 → 2 · Devices: 0 → 2 · Preset: Night racing · Displays · Theme: dark · Shortcut: Ctrl+Alt+F9 · Behavior',
    );
    const renamed = personal();
    renamed.profiles[0]!.name = 'Day racing';
    renamed.stream.useVirtualDesktop = false;
    expect(describeChanges(personal(), renamed)).toBe('Profiles: 2 replaced · Video & audio');
    const docked = personal();
    docked.stream.turnScreenOff = true;
    docked.display.windowMode = 'windowed';
    expect(describeChanges(personal(), docked)).toBe('Video & audio · Displays');
    const pinned = personal();
    pinned.display.alwaysOnTop = true;
    pinned.profiles[0]!.arrangement.alwaysOnTop = true;
    pinned.general.startMinimized = true;
    expect(describeChanges(personal(), pinned)).toBe('Profiles: 2 replaced · Displays · Behavior');
    expect(parseBackup(serializeBackup(pinned))).toMatchObject({
      settings: {
        display: { alwaysOnTop: true },
        profiles: [{ arrangement: { alwaysOnTop: true } }, { arrangement: { alwaysOnTop: false } }],
        general: { startMinimized: true },
      },
    });
  });
});

describe('restore and reset', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'thor-backup-test-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function openApp() {
    const fs = new InMemoryFileSystem();
    fs.seedValidToolBinDir('bin');
    const runner = new FakeCommandRunner();
    runner.onExec(
      (c) => c.args[0] === 'devices',
      () => ({ stdout: 'List of devices attached\nTHOR-01A9F2 device model:Ayn_Thor\n' }),
    );
    runner.onExec(
      (c) => c.args[0] === '/GetCurrentDesktop',
      () => ({ stdout: "Current desktop: 'Work' (desktop number 1)\n" }),
    );
    const store = new SettingsStore({ dataDir: 'data', fs });
    await store.save({ ...createDefaultSettings(), onboardingCompleted: true });
    const engine = new ThorEngine({
      dataDir: 'data',
      fs,
      runner,
      clock: new FakeClock({ instantSleep: true }),
      displayProvider: new FakeDisplayProvider(),
      toolResolveOptions: { binDirOverride: 'bin' },
      autoStartPolling: false,
    });
    await engine.start();
    await engine.pollDevicesOnce();
    const saveBackup = vi.fn(async (_text: string): Promise<string | null> => 'backup.json');
    const chooseBackup = vi.fn(async (): Promise<string | null> => null);
    const api = commands(engine, {
      version: '9.9.9',
      theme: () => 'light',
      machine: () => ({ platform: '', release: '', arch: '', hostname: '', usernames: [] }),
      copy: () => {},
      saveReport: async () => null,
      saveBackup,
      chooseBackup,
      help: async () => {},
    });
    const choose = async (text: string) => {
      const file = join(dir, 'chosen.json');
      await writeFile(file, text);
      chooseBackup.mockResolvedValueOnce(file);
    };
    return { fs, store, engine, api, saveBackup, chooseBackup, choose };
  }

  it('previews first, then restores once and saves everything but setup progress', async () => {
    const { store, engine, api, choose } = await openApp();
    const before = engine.getSettings();
    await choose(serializeBackup(personal()));
    expect(await api.importSettings()).toEqual({
      file: 'chosen.json',
      summary: describeChanges(before, personal()),
    });
    expect(engine.getSettings()).toBe(before);

    await api.restoreSettings();
    const { onboardingCompleted, migration } = before;
    const restored = { ...personal(), onboardingCompleted, migration };
    expect(engine.getSettings()).toEqual(restored);
    expect(await store.load()).toEqual(restored);
    await expect(api.restoreSettings()).rejects.toThrow('No backup to restore');
  });

  it('never restores a matching file or a preview superseded by a reset', async () => {
    const { api, choose, engine } = await openApp();
    await choose(serializeBackup(engine.getSettings()));
    expect(await api.importSettings()).toMatchObject({ summary: '' });
    await api.saveProfile('Desk');
    await expect(api.restoreSettings()).rejects.toThrow('No backup to restore');
    await choose(serializeBackup(personal()));
    await api.importSettings();
    await api.resetSettings();
    await expect(api.restoreSettings()).rejects.toThrow('No backup to restore');
  });

  it('keeps an edit queued between preview and confirmation', async () => {
    const { api, choose, store } = await openApp();
    await choose(serializeBackup(personal()));
    await api.importSettings();
    const edit = api.saveProfile('Desk');
    await expect(api.restoreSettings()).rejects.toThrow('Settings changed since import');
    expect(await store.load()).toEqual(await edit);
  });

  it('blocks overlapping dialogs and replacements, then allows a retry', async () => {
    const { api, chooseBackup, saveBackup, choose, fs } = await openApp();
    let cancel = () => {};
    saveBackup.mockImplementationOnce(() => new Promise((resolve) => (cancel = () => resolve(null))));
    const saving = api.exportSettings();
    const actions = [api.exportSettings, api.importSettings, api.resetSettings, api.restoreSettings];
    for (const action of actions)
      await expect(action()).rejects.toThrow('in progress');
    expect(saveBackup).toHaveBeenCalledOnce();
    expect(chooseBackup).not.toHaveBeenCalled();
    cancel();
    await saving;

    await choose(serializeBackup(personal()));
    const choosing = api.importSettings();
    await expect(api.importSettings()).rejects.toThrow('in progress');
    await choosing;
    expect(chooseBackup).toHaveBeenCalledOnce();
    vi.spyOn(fs, 'writeFileAtomic').mockRejectedValueOnce(Error('disk full'));
    const restoring = api.restoreSettings();
    await expect(api.resetSettings()).rejects.toThrow('in progress');
    await expect(restoring).rejects.toThrow('STORAGE_FAILED');
    await api.resetSettings();
  });

  it('keeps dialog and settings file paths out of errors and logs', async () => {
    const { api, chooseBackup, engine, fs } = await openApp();
    const denied = Error("Access denied: 'D:/Private Folder/settings.json'");
    vi.spyOn(fs, 'writeFileAtomic').mockRejectedValueOnce(
      Object.assign(new Error(denied.message), { code: 'EACCES', path: 'D:/Private Folder/settings.json' }),
    );
    await expect(api.updateSettings({ general: { startMinimized: true } })).rejects.toThrow(/^STORAGE_FAILED$/);
    chooseBackup.mockRejectedValueOnce(denied);
    await expect(api.importSettings()).rejects.toThrow(/^Could not open the backup dialog$/);
    vi.spyOn(fs, 'writeFileAtomic').mockRejectedValueOnce(denied);
    await expect(api.resetSettings()).rejects.toThrow(/^STORAGE_FAILED$/);
    expect(JSON.stringify(engine.getLogs())).not.toContain('Private Folder');
  });

  it('forgets an earlier backup when the next file is refused', async () => {
    const { engine, api, choose } = await openApp();
    await choose(serializeBackup(personal()));
    await api.importSettings();
    await choose('{');
    expect(await api.importSettings()).toEqual({ error: 'That file is not valid JSON.' });
    await expect(api.restoreSettings()).rejects.toThrow('No backup to restore');
    expect(engine.getSettings().profiles).toEqual([]);
  });

  it('refuses an oversized or unreadable file without naming its folder', async () => {
    const { api, choose, chooseBackup } = await openApp();
    await choose(' '.repeat(MAX_BACKUP_BYTES + 1));
    expect(await api.importSettings()).toEqual({
      error: 'That file is too large to be a ThorDDD settings backup.',
    });
    const device = process.platform === 'win32' ? '\\\\.\\NUL' : '/dev/null';
    for (const path of [join(dir, 'gone.json'), dir, device]) {
      chooseBackup.mockResolvedValueOnce(path);
      expect(await api.importSettings()).toEqual({
        error: 'Could not open that file. Try another one.',
      });
    }
    expect(await api.importSettings()).toBeNull();
  });

  it('counts bytes through the last byte and never silently replaces invalid UTF-8', async () => {
    const { api, choose, chooseBackup } = await openApp();
    const text = edited(({ settings }) => (settings.profiles[0].name = 'Café'));
    const exact = text + ' '.repeat(MAX_BACKUP_BYTES - Buffer.byteLength(text));
    await choose(exact);
    expect(await api.importSettings()).toMatchObject({ file: 'chosen.json' });
    await choose(exact + ' ');
    expect(await api.importSettings()).toMatchObject({ error: expect.stringContaining('too large') });
    const file = join(dir, 'damaged.json');
    const bytes = Buffer.from(text);
    bytes[bytes.indexOf('Café')] = 0xff;
    await writeFile(file, bytes);
    chooseBackup.mockResolvedValueOnce(file);
    expect(await api.importSettings()).toEqual({ error: 'Could not open that file. Try another one.' });
  });

  it('rejects compact imports that exceed the saved profile limit', () => {
    const text = edited(({ settings }) => {
      settings.preset = 'balanced';
      settings.devices = {};
      settings.profiles = Array.from({ length: PROFILE_LIMIT + 1 }, (_, i) => ({
        id: 'profile:' + i,
        name: 'Desk ' + i,
      }));
    });
    expect('error' in parseBackup(text)).toBe(true);
  });

  it('compacts large exports and never saves a backup too large to import', async () => {
    const { api, choose, saveBackup } = await openApp();
    const importProfiles = async (length: number) => {
      const text = edited(({ settings }) => {
        settings.preset = 'balanced';
        settings.devices = {};
        settings.profiles = Array.from({ length }, (_, i) => ({
          id: 'profile:' + i,
          name: 'Desk ' + i,
        }));
      });
      await choose(text);
      await api.importSettings();
      return api.restoreSettings();
    };
    const restored = await importProfiles(2200);
    await api.exportSettings();
    const text = saveBackup.mock.calls[0]![0];
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_BACKUP_BYTES);
    await choose(text);
    expect(await api.importSettings()).toMatchObject({ summary: '' });
    expect(restored.profiles).toHaveLength(2200);

    await importProfiles(4000);
    expect(await api.exportSettings()).toEqual({
      error: 'These settings exceed the 1 MB backup limit.',
    });
    expect(saveBackup).toHaveBeenCalledOnce();
  });

  it('exports the current settings, and a failed write reports only its code', async () => {
    const { engine, api, saveBackup } = await openApp();
    await api.saveProfile('Desk');
    expect(await api.exportSettings()).toBe('backup.json');
    expect(saveBackup).toHaveBeenCalledWith(serializeBackup(engine.getSettings()));
    saveBackup.mockRejectedValueOnce(
      Object.assign(Error("EACCES: open 'D:/Private Folder/backup.json'"), { code: 'EACCES' }),
    );
    await expect(api.exportSettings()).rejects.toThrow(/^EACCES$/);
  });

  it('resets every choice, on disk too, without repeating setup or the legacy import', async () => {
    const { store, engine, api, choose } = await openApp();
    await choose(serializeBackup(personal()));
    await api.importSettings();
    await api.restoreSettings();
    const migration = { legacyConfigImported: true };
    await engine.updateSettings({ migration });
    await api.resetSettings();
    const reset = { ...createDefaultSettings(), onboardingCompleted: true, migration };
    expect(engine.getSettings()).toEqual(reset);
    expect(await store.load()).toEqual(reset);
  });

  it('refuses import, restore and reset for a whole session, and still exports', async () => {
    const { engine, api, choose, chooseBackup } = await openApp();
    await choose(serializeBackup(personal()));
    await api.importSettings();
    const before = engine.getSettings();
    const locked = /locked during a session/;
    const states = new Set<string>();
    const refusals: Promise<unknown>[] = [];
    engine.onStateChange(({ state }) => {
      if (states.has(state)) return;
      states.add(state);
      if (state === 'Connecting') return;
      refusals.push(expect(engine.replaceSettings(personal())).rejects.toThrow(locked));
      refusals.push(expect(api.importSettings()).rejects.toThrow(locked));
      refusals.push(expect(api.resetSettings()).rejects.toThrow(locked));
    });
    await engine.startDock();
    await expect(api.restoreSettings()).rejects.toThrow(locked);
    expect(await api.exportSettings()).toBe('backup.json');
    await engine.stopSession();
    await Promise.all(refusals);
    await expect(api.restoreSettings()).rejects.toThrow('No backup to restore');
    expect([...states]).toEqual(['Docking', 'ActiveSession', 'CleaningUp', 'Connecting']);
    expect(chooseBackup).toHaveBeenCalledTimes(1);
    expect(engine.getSettings()).toBe(before);
  });

  it('refuses a file chosen after a session started behind the dialog', async () => {
    const { engine, api, choose, chooseBackup } = await openApp();
    await choose(serializeBackup(personal()));
    const file = await chooseBackup();
    chooseBackup.mockImplementationOnce(async () => {
      await engine.startDock();
      await engine.stopSession();
      return file;
    });
    await expect(api.importSettings()).rejects.toThrow(/locked during a session/);
  });

  function holdNextWrite(fs: InMemoryFileSystem) {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const write = fs.writeFileAtomic.bind(fs);
    vi.spyOn(fs, 'writeFileAtomic').mockImplementationOnce(async (file, text) => {
      await gate;
      return write(file, text);
    });
    return release;
  }

  it('rejects a duplicate requested while locked even if the queue drains after cleanup', async () => {
    const { api, fs, engine } = await openApp();
    await engine.startDock();
    const release = holdNextWrite(fs);
    const theme = api.updateSettings({ general: { theme: 'dark' } });
    const copy = expect(api.duplicatePreset('balanced')).rejects.toThrow(/locked during a session/);
    await engine.stopSession();
    release();
    await theme;
    await copy;
    expect(engine.getSettings().profiles).toEqual([]);
  });

  it.each(['restore', 'duplicate'])('finishes a %s before Start locks settings', async (operation) => {
    const { fs, engine } = await openApp();
    const release = holdNextWrite(fs);
    const editing = operation === 'restore'
      ? engine.replaceSettings(personal())
      : engine.duplicatePreset('balanced');
    await Promise.resolve();
    const docking = engine.startDock();
    expect(engine.getSnapshot().state).toBe('Connecting');
    release();
    await editing;
    expect(await docking).toMatchObject({
      state: 'ActiveSession',
      session: { preset: operation === 'restore' ? 'profile:night-racing' : 'maximum-99m' },
    });
  });

  it('gives the tray and the next session the restored preset and stop shortcut', async () => {
    const { engine, api, choose } = await openApp();
    const presetItem = () =>
      (vi.mocked(Menu.buildFromTemplate).mock.lastCall![0] as { label?: string }[]).find((item) =>
        item.label?.startsWith('Preset'),
      )?.label;
    const dispose = companion(engine, 'assets', vi.fn(), vi.fn(), vi.fn());
    try {
      await choose(serializeBackup(personal()));
      await api.importSettings();
      await api.restoreSettings();
      expect(presetItem()).toBe('Preset · Night racing');
      await engine.startDock();
      expect(globalShortcut.register).toHaveBeenLastCalledWith('Ctrl+Alt+F9', expect.any(Function));
      await engine.stopSession();
      await api.resetSettings();
      expect(presetItem()).toBe('Preset · Maximum 99M');
      await engine.startDock();
      expect(globalShortcut.register).toHaveBeenLastCalledWith('Ctrl+Shift+Q', expect.any(Function));
      await engine.stopSession();
    } finally {
      dispose();
    }
  });

  it('answers only the app’s own page, which cannot name a file or supply settings', async () => {
    const { engine, api, saveBackup, chooseBackup } = await openApp();
    const mainFrame = { url: pathToFileURL('index.html').href };
    const page = { mainFrame, isDestroyed: () => false, once: vi.fn() };
    registerIPC(
      { webContents: page, isDestroyed: () => false } as unknown as BrowserWindow,
      'index.html',
      api,
    );
    const before = engine.getSettings();
    for (const key of ['exportSettings', 'importSettings', 'restoreSettings', 'resetSettings']) {
      const call = ipc.get(`thor:${key}`)!;
      expect(() => call({ sender: {}, senderFrame: mainFrame })).toThrow('Invalid request');
      expect(() => call({ sender: page, senderFrame: mainFrame }, 'C:/evil.json')).toThrow(
        'Invalid request',
      );
    }
    expect(saveBackup).not.toHaveBeenCalled();
    expect(chooseBackup).not.toHaveBeenCalled();
    expect(engine.getSettings()).toBe(before);
  });
});

describe('General pane', () => {
  const pane = (board: 'settings-general' | 'active') => {
    const data = fixture(board, 'light', createDefaultSettings());
    return renderToStaticMarkup(
      createElement(Preferences, { ui: { ...data, board: 'settings-general' } as UI }),
    );
  };
  const disabled = (markup: string, name: string) =>
    markup.match(new RegExp(`<button aria-label="${name}"[^>]*>`))![0].includes('disabled=""');

  it('keeps Export available during a session and disables Import and Reset', () => {
    const names = ['Export settings…', 'Import settings…', 'Reset to defaults…'];
    expect(names.map((name) => disabled(pane('settings-general'), name))).toEqual([false, false, false]);
    expect(names.map((name) => disabled(pane('active'), name))).toEqual([false, true, true]);
    expect(pane('active')).toContain('Import is locked until the session ends');
  });
});
