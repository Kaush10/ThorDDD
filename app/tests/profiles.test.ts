import { pathToFileURL } from 'node:url';
import type { BrowserWindow } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import {
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  PROFILE_LIMIT,
  SETTINGS_FILENAME,
  ThorEngine,
} from '../src/core';
import { commands } from '../src/main/commands';
import { registerIPC } from '../src/main/ipc';

const ipc = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>());
vi.mock('electron', () => ({
  ipcMain: { handle: ipc.set.bind(ipc), removeHandler: ipc.delete.bind(ipc) },
}));

async function openApp(fs: InMemoryFileSystem) {
  const engine = new ThorEngine({
    dataDir: 'data',
    fs,
    runner: new FakeCommandRunner(),
    clock: new FakeClock(),
    displayProvider: new FakeDisplayProvider(),
    toolResolveOptions: { binDirOverride: 'bin' },
    autoStartPolling: false,
  });
  await engine.start();
  const saveReport = vi.fn(async (_text: string): Promise<string | null> => 'report.json');
  const copy = vi.fn();
  const api = commands(engine, {
    version: '9.9.9',
    theme: () => 'light',
    machine: () => ({
      platform: 'win32',
      release: '10.0.26100',
      arch: 'x64',
      hostname: 'ATTIC-PC',
      usernames: ['sam'],
    }),
    copy,
    saveReport,
    saveBackup: async () => null,
    chooseBackup: async () => null,
    help: async () => {},
  });
  return { engine, api, saveReport, copy };
}

describe('named profiles through the renderer commands', () => {
  it('rejects a queued preset pick when a preceding edit deleted that profile', async () => {
    const { api, engine } = await openApp(new InMemoryFileSystem());
    const { profiles } = await api.saveProfile('Racing');
    const id = profiles[0]!.id;
    const removed = api.deleteProfile(id);
    await expect(api.applyPreset(id)).rejects.toThrow('Unknown preset');
    expect(engine.getSettings()).toEqual(await removed);
  });

  it('saves, activates, renames and deletes, and survives a restart', async () => {
    const fs = new InMemoryFileSystem();
    const first = await openApp(fs);
    await first.api.updateSettings({
      stream: { topBitrateMbps: 80, videoCodec: 'h265' },
      display: { mappingMode: 'manual', topMonitorId: '2', bottomMonitorId: '1' },
    });
    const saved = await first.api.saveProfile('  Night   racing ');
    const [profile] = saved.profiles;
    expect(profile).toMatchObject({
      name: 'Night racing',
      stream: { topBitrateMbps: 80, bottomBitrateMbps: 48, videoCodec: 'h265' },
      arrangement: { mappingMode: 'manual', topMonitorId: '2', bottomMonitorId: '1' },
    });
    expect(profile!.stream).not.toHaveProperty('useVirtualDesktop');
    expect(saved.preset).toBe(profile!.id);

    // Move away from every value the profile holds, then restart.
    await first.api.updateSettings({
      stream: { useVirtualDesktop: false },
      display: { mappingMode: 'auto', bottomDensity: 240 },
    });
    await first.api.applyPreset('balanced');
    const { api, engine } = await openApp(fs);
    expect(engine.getSettings()).toMatchObject({ preset: 'balanced', profiles: [profile] });

    const active = await api.applyPreset(profile!.id);
    expect(active).toMatchObject({
      preset: profile!.id,
      stream: { topBitrateMbps: 80, videoCodec: 'h265', useVirtualDesktop: false },
      display: { mappingMode: 'manual', topMonitorId: '2', bottomDensity: 240 },
    });

    const renamed = await api.renameProfile(profile!.id, 'Rally');
    expect(renamed).toMatchObject({ preset: profile!.id, profiles: [{ name: 'Rally' }] });

    const deleted = await api.deleteProfile(profile!.id);
    expect(deleted).toMatchObject({
      preset: 'custom',
      profiles: [],
      stream: { topBitrateMbps: 80 },
      display: { topMonitorId: '2' },
    });
    expect(JSON.parse(await fs.readFile(`data/${SETTINGS_FILENAME}`))).toEqual(deleted);
  });

  it('replaces a profile saved again under its name, in any case, and keeps its ID', async () => {
    const { api } = await openApp(new InMemoryFileSystem());
    const before = (await api.saveProfile('Couch')).profiles[0]!;
    await api.applyPreset('balanced');
    const { profiles, preset } = await api.saveProfile('COUCH');
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({
      id: before.id,
      name: 'COUCH',
      stream: { topBitrateMbps: 48 },
    });
    expect(preset).toBe(before.id);
  });

  it('duplicates a built-in preset with the current arrangement, and leaves the setup alone', async () => {
    const fs = new InMemoryFileSystem();
    const { api, engine } = await openApp(fs);
    await api.updateSettings({
      display: { mappingMode: 'manual', topMonitorId: '2', bottomMonitorId: '1' },
    });
    const before = engine.getSettings();
    const { profiles, ...rest } = await api.duplicatePreset('balanced');
    expect({ profiles: [], ...rest }).toEqual(before);
    expect(profiles).toEqual([
      {
        id: expect.stringMatching(/^profile:/),
        name: 'Balanced copy',
        stream: {
          topBitrateMbps: 48,
          bottomBitrateMbps: 24,
          videoCodec: 'h264',
          operatingRateFps: 60,
          audioCodec: 'opus',
          gamepadUhid: true,
          turnScreenOff: false,
        },
        arrangement: expect.objectContaining({ topMonitorId: '2', bottomMonitorId: '1' }),
      },
    ]);
    // The copy is a profile like any other, after a restart too.
    const again = await openApp(fs);
    const copy = profiles[0]!.id;
    expect(await again.api.applyPreset(copy)).toMatchObject({
      preset: copy,
      stream: { topBitrateMbps: 48 },
    });
    expect((await again.api.renameProfile(copy, 'Rally')).profiles[0]?.name).toBe('Rally');
  });

  it('keeps the window mode and screen-off choice in a profile, and in a copy of it', async () => {
    const { api } = await openApp(new InMemoryFileSystem());
    await api.updateSettings({ stream: { turnScreenOff: true } });
    expect((await api.updateSettings({ display: { windowMode: 'windowed' } })).preset).toBe('custom');
    const { preset: desk } = await api.saveProfile('Desk');

    // A built-in preset leaves the handheld's screens on. Where the windows go is not its business.
    const balanced = await api.applyPreset('balanced');
    expect([balanced.stream.turnScreenOff, balanced.display.windowMode]).toEqual([false, 'windowed']);
    await api.updateSettings({ display: { windowMode: 'auto' } });

    const chosen = { stream: { turnScreenOff: true }, display: { windowMode: 'windowed' } };
    expect(await api.applyPreset(desk)).toMatchObject({ preset: desk, ...chosen });
    // Either edit leaves the profile, and undoing it names the profile again.
    expect((await api.updateSettings({ display: { windowMode: 'auto' } })).preset).toBe('custom');
    expect((await api.updateSettings({ display: { windowMode: 'windowed' } })).preset).toBe(desk);
    expect((await api.updateSettings({ stream: { turnScreenOff: false } })).preset).not.toBe(desk);

    const [original, copy] = (await api.duplicatePreset(desk)).profiles;
    expect(copy).toEqual({ ...original, id: copy!.id, name: 'Desk copy' });
    expect(await api.applyPreset(copy!.id)).toMatchObject(chosen);
  });

  it('keeps windows on top with a profile, and leaves the choice alone for a built-in preset', async () => {
    const { api } = await openApp(new InMemoryFileSystem());
    const { preset: plain } = await api.saveProfile('Plain');
    expect((await api.updateSettings({ display: { alwaysOnTop: true } })).preset).not.toBe(plain);
    const { preset: chat } = await api.saveProfile('Chat');
    expect(await api.applyPreset(plain)).toMatchObject({ preset: plain, display: { alwaysOnTop: false } });
    expect(await api.applyPreset(chat)).toMatchObject({ preset: chat, display: { alwaysOnTop: true } });
    expect((await api.applyPreset('balanced')).display.alwaysOnTop).toBe(true);
    const copy = (await api.duplicatePreset(chat)).profiles.at(-1)!;
    expect([copy.name, copy.arrangement.alwaysOnTop]).toEqual(['Chat copy', true]);
    await api.applyPreset(copy.id);
    // Clicking the selected window mode again must not switch back to the original.
    expect((await api.updateSettings({ display: { windowMode: 'auto' } })).preset).toBe(copy.id);
    expect((await api.updateSettings({ stream: { videoCodec: copy.stream.videoCodec } })).preset).toBe(copy.id);
  });

  it('duplicates a profile with its own arrangement, under a free name that fits', async () => {
    const { api } = await openApp(new InMemoryFileSystem());
    await api.updateSettings({ display: { mappingMode: 'manual', topMonitorId: '2' } });
    const couch = (await api.saveProfile('Couch')).profiles[0]!;
    await api.updateSettings({ display: { mappingMode: 'auto' } });
    const first = (await api.duplicatePreset(couch.id)).profiles[1]!;
    expect(first).toEqual({ ...couch, id: first.id, name: 'Couch copy' });
    expect(first.id).not.toBe(couch.id);
    await api.duplicatePreset(couch.id);
    const { profiles } = await api.duplicatePreset(first.id);
    expect(profiles.map((p) => p.name)).toEqual([
      'Couch',
      'Couch copy',
      'Couch copy 2',
      'Couch copy 3',
    ]);

    const long = (await api.saveProfile('x'.repeat(32))).preset;
    expect((await api.duplicatePreset(long)).profiles.at(-1)?.name).toBe('x'.repeat(27) + ' copy');
    // The cut would land inside the emoji.
    const emoji = (await api.saveProfile('y'.repeat(26) + '🎮 pad')).preset;
    expect((await api.duplicatePreset(emoji)).profiles.at(-1)?.name).toBe('y'.repeat(26) + ' copy');
  });

  it('allows only one queued copy into the last free slot and still allows replacement', async () => {
    const { api, engine } = await openApp(new InMemoryFileSystem());
    const settings = await api.saveProfile('Desk');
    const base = settings.profiles[0]!;
    const profiles = Array.from({ length: PROFILE_LIMIT - 1 }, (_, i) => ({
      ...base, id: `profile:${i}` as const, name: `Desk ${i}`,
    }));
    await engine.replaceSettings({ ...settings, preset: 'balanced', profiles });
    const first = api.duplicatePreset('balanced');
    const second = api.duplicatePreset('balanced');
    expect((await first).profiles).toHaveLength(PROFILE_LIMIT);
    await expect(second).rejects.toThrow(/profile limit/i);
    await expect(api.saveProfile('New')).rejects.toThrow(/profile limit/i);
    expect((await api.saveProfile('Desk 1')).profiles).toHaveLength(PROFILE_LIMIT);
  });

  it('does not expose a failed copy’s storage path to the renderer', async () => {
    const fs = new InMemoryFileSystem();
    const { api, engine } = await openApp(fs);
    const before = engine.getSettings();
    vi.spyOn(fs, 'writeFileAtomic').mockRejectedValueOnce(Error('private settings location'));
    await expect(api.duplicatePreset('balanced')).rejects.toThrow(/^STORAGE_FAILED$/);
    expect(engine.getSettings()).toBe(before);
  });

  it('names the active preset by what the settings are after an edit', async () => {
    const { api } = await openApp(new InMemoryFileSystem());
    await api.updateSettings({ stream: { topBitrateMbps: 70 } });
    const { preset: profile } = await api.saveProfile('Handheld');

    expect((await api.updateSettings({ stream: { topBitrateMbps: 71 } })).preset).toBe('custom');
    expect((await api.updateSettings({ stream: { topBitrateMbps: 70 } })).preset).toBe(profile);
    // Neither of these is stored in a profile.
    expect((await api.updateSettings({ stream: { useVirtualDesktop: false } })).preset).toBe(profile);
    expect((await api.updateSettings({ display: { bottomWidth: 800 } })).preset).toBe(profile);
    // The arrangement is, but built-in presets do not set one.
    const manual = { display: { mappingMode: 'manual', topMonitorId: '1' } } as const;
    expect((await api.updateSettings(manual)).preset).toBe('custom');
    await api.applyPreset('balanced');
    expect((await api.updateSettings({ display: { mappingMode: 'auto' } })).preset).toBe('balanced');
    // Custom chosen by hand stays Custom, even while the stream still equals Balanced.
    await api.applyPreset('custom');
    expect((await api.updateSettings({ display: { mappingMode: 'manual' } })).preset).toBe('custom');
  });

  it('rejects names and IDs the renderer should not send, and changes nothing', async () => {
    const { api, engine } = await openApp(new InMemoryFileSystem());
    const one = (await api.saveProfile('One')).profiles[0]!;
    await api.saveProfile('Two');
    const before = engine.getSettings();

    for (const name of ['', '   ', '\n', 'x'.repeat(33), 'Balanced', 'maximum 99m', 'CUSTOM', 7, null])
      await expect(api.saveProfile(name as string)).rejects.toThrow('Invalid profile name');
    await expect(api.renameProfile(one.id, 'two')).rejects.toThrow('already in use');
    await expect(api.renameProfile('profile:gone', 'Three')).rejects.toThrow('Unknown profile');
    for (const id of ['balanced', 'profile:', 'profile:../x', null, {}])
      await expect(api.deleteProfile(id as never)).rejects.toThrow('Unknown profile');
    expect(() => api.applyPreset('profile:gone')).toThrow('Unknown preset');
    for (const id of ['profile:gone', 'Balanced', null, {}])
      await expect(api.duplicatePreset(id as never)).rejects.toThrow('Unknown preset');
    expect(engine.getSettings()).toBe(before);

    // Deleting twice is harmless, and changing only the case of a name is a rename.
    await api.deleteProfile('profile:gone');
    expect((await api.renameProfile(one.id, 'ONE')).profiles[0]?.name).toBe('ONE');
  });

  it('keeps every edit when the window and the tray write at the same moment', async () => {
    const { api, engine } = await openApp(new InMemoryFileSystem());
    const heard: string[] = [];
    engine.onSettingsChange((s) => heard.push(s.preset));
    await Promise.all([
      api.updateSettings({ general: { theme: 'dark' } }),
      engine.applyPreset('balanced'),
      api.updateSettings({ display: { bottomDensity: 300 } }),
      api.saveProfile('Desk'),
    ]);
    expect(engine.getSettings()).toMatchObject({
      general: { theme: 'dark' },
      display: { bottomDensity: 300 },
      stream: { topBitrateMbps: 48 },
      profiles: [{ name: 'Desk', stream: { topBitrateMbps: 48 } }],
    });
    expect(heard).toEqual(['maximum-99m', 'balanced', 'balanced', engine.getSettings().preset]);
  });

  it('keeps the old settings and accepts the next edit when a save fails', async () => {
    const fs = new InMemoryFileSystem();
    const { api, engine } = await openApp(fs);
    const before = engine.getSettings();
    vi.spyOn(fs, 'writeFileAtomic').mockRejectedValueOnce(new Error('disk full'));
    await expect(api.saveProfile('Desk')).rejects.toThrow('disk full');
    expect(engine.getSettings()).toBe(before);
    expect((await api.saveProfile('Desk')).profiles).toHaveLength(1);
  });
});

describe('diagnostics commands', () => {
  it('exports and copies the same redacted report, and reports a cancelled save as null', async () => {
    const { api, engine, saveReport, copy } = await openApp(new InMemoryFileSystem());
    await api.updateSettings({ display: { mappingMode: 'auto' } });
    expect(await api.exportDiagnostics()).toBe('report.json');
    const text = saveReport.mock.calls[0]![0];
    expect(JSON.parse(text)).toMatchObject({
      app: { version: '9.9.9', os: 'win32 10.0.26100' },
      state: { name: engine.getSnapshot().state },
      settings: { preset: 'maximum-99m' },
    });
    expect(text).not.toMatch(/ATTIC-PC|\bsam\b/i);

    await api.copyDiagnostics();
    expect(copy).toHaveBeenCalledWith(text);
    saveReport.mockResolvedValueOnce(null);
    expect(await api.exportDiagnostics()).toBeNull();
  });

  it('writes a report only for the app’s own page, and never to a place the page names', async () => {
    const { api, saveReport, copy } = await openApp(new InMemoryFileSystem());
    const url = pathToFileURL('index.html').href;
    const mainFrame = { url };
    const page = { mainFrame, isDestroyed: () => false, once: vi.fn() };
    const win = { webContents: page, isDestroyed: () => false } as unknown as BrowserWindow;
    registerIPC(win, 'index.html', api);

    for (const channel of ['thor:copyDiagnostics', 'thor:exportDiagnostics']) {
      const call = ipc.get(channel)!;
      expect(() => call({ sender: {}, senderFrame: mainFrame })).toThrow('Invalid request');
      expect(() => call({ sender: page, senderFrame: { url } })).toThrow('Invalid request');
      expect(() => call({ sender: page, senderFrame: null })).toThrow('Invalid request');
      expect(() => call({ sender: page, senderFrame: mainFrame }, 'C:/evil.json')).toThrow(
        'Invalid request',
      );
    }
    expect(copy).not.toHaveBeenCalled();
    expect(saveReport).not.toHaveBeenCalled();

    await ipc.get('thor:copyDiagnostics')!({ sender: page, senderFrame: mainFrame });
    expect(copy).toHaveBeenCalledOnce();

    const denied = Object.assign(Error("EACCES: open 'D:/Private Folder/report.json'"), {
      code: 'EACCES',
    });
    saveReport.mockRejectedValueOnce(denied);
    const save = ipc.get('thor:exportDiagnostics')!;
    await expect(save({ sender: page, senderFrame: mainFrame })).rejects.toThrow(/^EACCES$/);
  });
});
