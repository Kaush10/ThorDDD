import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  createDefaultSettings,
  currentAssignment,
  currentPreset,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  restoreTarget,
  SETTINGS_FILENAME,
  SESSION_JOURNAL_FILENAME,
  ThorEngine,
  updateDevice,
  type DevicePreference,
  type EngineSnapshot,
} from '../src/core';
import { commands } from '../src/main/commands';
import { parseBackup, serializeBackup } from '../src/core/settings-backup';
import { createBridge } from '../src/preload/bridge';
import { Companion } from '../src/renderer/Companion';
import { Preferences } from '../src/renderer/Preferences';
import { companionBoard, fixture, runCompanionRetry, type UI } from '../src/renderer/model';

const A = 'THOR-A';
const B = 'THOR-B';
const FILE = `data/${SETTINGS_FILENAME}`;

async function launch(attached: string[], fs = new InMemoryFileSystem()) {
  fs.seedValidToolBinDir('bin');
  const usb = { attached, status: new Map<string, string>() };
  const runner = new FakeCommandRunner().onExec(
    (c) => c.args[0] === 'devices',
    () => ({
      stdout:
        'List of devices attached\n' +
        usb.attached.map((s) => `${s} ${usb.status.get(s) ?? 'device'} model:Ayn_Thor\n`).join(''),
    }),
  );
  const engine = new ThorEngine({
    dataDir: 'data',
    fs,
    runner,
    clock: new FakeClock(),
    displayProvider: new FakeDisplayProvider(),
    toolResolveOptions: { binDirOverride: 'bin' },
    autoStartPolling: false,
  });
  const copy = vi.fn((_text: string) => {});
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
    saveReport: async () => null,
    saveBackup: async () => null,
    chooseBackup: async () => null,
    help: async () => {},
  });
  await engine.start();
  await engine.pollDevicesOnce();
  const preset = () => engine.getSettings().preset;
  const launched = () => {
    const s = engine.getSnapshot();
    return s.state === 'ActiveSession' ? [s.session.device.serial, s.session.preset] : s.state;
  };
  return { fs, usb, runner, engine, api, copy, preset, launched };
}

/** Holds the next settings write until the returned function runs. */
function holdNextWrite(fs: InMemoryFileSystem) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const write = fs.writeFileAtomic.bind(fs);
  vi.spyOn(fs, 'writeFileAtomic').mockImplementationOnce(async (file, text) => {
    await gate;
    return write(file, text);
  });
  return release;
}

describe('device preferences in settings.json', () => {
  it('treats prototype keys as serials from the first edit through save, reload and Clear', async () => {
    const serials = ['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty'];
    const { api, fs } = await launch(serials);
    let preview = createDefaultSettings();
    for (const serial of serials) {
      const patch = { nickname: 'Handheld' };
      preview = updateDevice(preview, serial, patch);
      expect(preview.devices[serial]).toEqual({ ...patch, preset: null });
      await api.updateDevice(serial, patch);
    }
    const next = await launch([], fs);
    expect(next.engine.getSettings().devices).toEqual(preview.devices);
    for (const serial of serials) {
      preview = updateDevice(preview, serial, { nickname: null });
      await next.api.updateDevice(serial, { nickname: null });
    }
    expect(Object.keys(preview.devices)).toEqual([]);
    expect(JSON.parse(await fs.readFile(FILE)).devices).toEqual({});
  });

  it('opens a file from before this feature, saves by serial and survives a restart', async () => {
    const fs = new InMemoryFileSystem();
    const { devices: _, ...older } = createDefaultSettings();
    fs.seedFile(FILE, JSON.stringify({ ...older, preset: 'balanced' }));
    const { api, engine } = await launch([A], fs);
    expect(engine.getSettings()).toMatchObject({ preset: 'balanced', devices: {} });

    await api.updateDevice(A, { nickname: '  Backup   Handheld ' });
    await api.updateDevice(A, { preset: 'competitive-120' });
    const saved = { [A]: { nickname: 'Backup Handheld', preset: 'competitive-120' } };
    expect(JSON.parse(await fs.readFile(FILE)).devices).toEqual(saved);
    const next = await launch([], fs);
    expect(next.engine.getSettings().devices).toEqual(saved);

    // A saved device can be edited while it is unplugged, and clearing both choices forgets it.
    await next.api.updateDevice(A, { nickname: null });
    expect(next.engine.getSettings().devices[A]?.preset).toBe('competitive-120');
    expect((await next.api.updateDevice(A, { preset: null })).devices).toEqual({});
  });

  it('keeps the usable parts of a hand-edited file', async () => {
    const fs = new InMemoryFileSystem();
    fs.seedFile(
      FILE,
      JSON.stringify({
        ...createDefaultSettings(),
        devices: {
          [A]: { nickname: 'x'.repeat(33), preset: 'balanced' },
          [B]: { nickname: 'Couch', preset: 'custom' },
          '--bad serial': { nickname: 'Nope' },
          'THOR-C': 'Nope',
          'THOR-D': { preset: 'profile:gone' },
        },
      }),
    );
    const { engine } = await launch([], fs);
    expect(engine.getSettings().devices).toEqual({
      [A]: { nickname: null, preset: 'balanced' },
      [B]: { nickname: 'Couch', preset: null },
      'THOR-D': { nickname: null, preset: 'maximum-99m' },
    });
  });
});

describe('selecting a device’s own preset', () => {
  async function pair() {
    const app = await launch([A, B]);
    await app.api.updateDevice(A, { preset: 'balanced' });
    await app.api.updateDevice(B, { preset: 'competitive-120' });
    return app;
  }

  it('follows the ready device through picks, fallback and reconnects', async () => {
    const { engine, usb, preset } = await pair();
    expect(preset()).toBe('balanced');
    await engine.selectDevice(B);
    expect(preset()).toBe('competitive-120');
    // An authorized fallback brings its own preset, and so does the pick when it returns.
    usb.status.set(B, 'offline');
    await engine.pollDevicesOnce();
    expect(preset()).toBe('balanced');
    usb.status.delete(B);
    await engine.pollDevicesOnce();
    expect(preset()).toBe('competitive-120');
  });

  it('keeps a manual choice until the device reconnects', async () => {
    const { engine, api, usb, preset, launched } = await pair();
    await api.applyPreset('maximum-99m');
    await engine.pollDevicesOnce();
    await engine.startDock();
    expect(launched()).toEqual([A, 'maximum-99m']);
    await engine.stopSession();
    await engine.pollDevicesOnce();
    expect(preset()).toBe('maximum-99m');
    usb.attached = [];
    await engine.pollDevicesOnce();
    usb.attached = [A];
    await engine.pollDevicesOnce();
    expect(preset()).toBe('balanced');
  });

  it('leaves the preset alone for a device without one', async () => {
    const { engine, api, preset } = await pair();
    await api.updateDevice(B, { preset: null });
    await engine.selectDevice(B);
    expect(preset()).toBe('balanced');
  });

  it('restores a profile with its arrangement, and the default once it is deleted', async () => {
    const { engine, api, preset } = await pair();
    await api.updateSettings({ display: { mappingMode: 'manual', topMonitorId: '2' } });
    const { preset: racing, profiles } = await api.saveProfile('Racing');
    await api.updateDevice(B, { preset: racing });
    await api.updateSettings({ display: { mappingMode: 'auto', topMonitorId: null } });
    await engine.selectDevice(B);
    expect(engine.getSettings()).toMatchObject({
      preset: racing,
      display: { mappingMode: 'manual', topMonitorId: '2' },
    });
    await engine.selectDevice(A);
    const after = await api.deleteProfile(profiles[0]!.id);
    expect(after.devices[B]?.preset).toBe('maximum-99m');
    expect(after.devices[A]?.preset).toBe('balanced');
    await engine.selectDevice(B);
    expect(preset()).toBe('maximum-99m');
  });

  it('auto-docks with the preset of the device that connected', async () => {
    const { engine, api, usb, launched } = await pair();
    await api.updateSettings({ general: { autoDockOnConnect: true } });
    usb.attached = [];
    await engine.pollDevicesOnce();
    usb.attached = [B];
    await engine.pollDevicesOnce();
    expect(launched()).toEqual([B, 'competitive-120']);
  });

  it('makes Start wait for the preset of a device that was just picked', async () => {
    const { engine, fs, launched } = await pair();
    const release = holdNextWrite(fs);
    const picking = engine.selectDevice(B);
    const docking = engine.startDock();
    await Promise.resolve();
    expect(engine.getSnapshot().state).toBe('Connecting');
    release();
    await Promise.all([picking, docking]);
    expect(launched()).toEqual([B, 'competitive-120']);
  });

  it('waits for a ready preset edit and publishes it with the launch settings', async () => {
    const { engine, api, fs, launched } = await pair();
    const changes: string[] = [];
    engine.onSettingsChange((s) => changes.push(s.preset));
    const release = holdNextWrite(fs);
    const edit = api.updateDevice(A, { preset: 'maximum-99m' });
    const docking = engine.startDock();
    release();
    await Promise.all([edit, docking]);
    expect(launched()).toEqual([A, 'maximum-99m']);
    expect(changes).toEqual(['maximum-99m']);
  });

  it('keeps a later manual choice ahead of an earlier device edit', async () => {
    const { api, preset } = await pair();
    await Promise.all([
      api.updateDevice(A, { preset: 'maximum-99m' }),
      api.applyPreset('competitive-120'),
    ]);
    expect(preset()).toBe('competitive-120');
  });

  it('does not pass a departing device’s pending preset to a fallback with no preset', async () => {
    const { api, engine, usb, fs, preset } = await pair();
    await api.updateDevice(A, { preset: null });
    const release = holdNextWrite(fs);
    const picking = engine.selectDevice(B);
    await Promise.resolve();
    expect(fs.writeFileAtomic).toHaveBeenCalledOnce();
    const docking = engine.startDock();
    usb.attached = [A];
    const fallback = engine.pollDevicesOnce();
    await vi.waitFor(() => expect(engine.getSnapshot()).toMatchObject({ device: { serial: A } }));
    release();
    await Promise.all([picking, fallback, docking]);
    expect(engine.getSnapshot().state).toBe('Connecting');
    expect(preset()).toBe('balanced');
    expect(JSON.parse(await fs.readFile(FILE)).preset).toBe('balanced');
  });

  it('keeps the saved entry and launch settings when Clear fails, then accepts a retry', async () => {
    const { engine, api, fs } = await pair();
    const before = engine.getSettings();
    vi.spyOn(fs, 'writeFileAtomic').mockRejectedValueOnce(Error('disk full'));
    const clear = () => api.updateDevice(A, { nickname: null, preset: null });
    await expect(clear()).rejects.toThrow('disk full');
    expect(engine.getSettings()).toBe(before);
    expect(JSON.parse(await fs.readFile(FILE))).toEqual(before);
    expect((await clear()).devices).not.toHaveProperty(A);
  });

  it('ends on the last pick when the user switches back during a slow write', async () => {
    const { engine, fs, preset } = await pair();
    const release = holdNextWrite(fs);
    const picks = [engine.selectDevice(B), engine.selectDevice(A)];
    await Promise.resolve();
    release();
    await Promise.all(picks);
    expect(preset()).toBe('balanced');
  });

  it('never changes the preset while a session starts, runs or is put back', async () => {
    const { engine, usb, preset } = await pair();
    const seen: string[] = [];
    const edits: Promise<unknown>[] = [];
    engine.onStateChange((s) => {
      if (seen.at(-1) !== s.state) {
        seen.push(s.state);
        if (s.state !== 'Connecting') edits.push(engine.updateDevice(A, { preset: 'maximum-99m' }));
      }
      if (s.state === 'Docking' || s.state === 'CleaningUp') expect(s.launch?.preset).toBe('balanced');
      if (s.state === 'ActiveSession') expect(s.session.preset).toBe('balanced');
      if (s.state !== 'Connecting') expect(preset()).toBe('balanced');
    });
    await engine.startDock();
    usb.attached = [B, A];
    await engine.selectDevice(B);
    await engine.pollDevicesOnce();
    await engine.stopSession();
    await Promise.all(edits);
    await engine.pollDevicesOnce();
    expect(seen).toEqual(['Docking', 'ActiveSession', 'CleaningUp', 'Connecting']);
    // The edit made during the session counts as soon as that device is ready again.
    expect(preset()).toBe('maximum-99m');
  });

  it('stays ready with the current preset when the switch cannot be saved', async () => {
    const { engine, fs, launched } = await pair();
    vi.spyOn(fs, 'writeFileAtomic').mockRejectedValueOnce(new Error('disk full'));
    await engine.selectDevice(B);
    expect(engine.getLogs('warn').at(-1)?.message).toContain('disk full');
    await engine.startDock();
    expect(launched()).toEqual([B, 'balanced']);
  });
});

describe('device preferences through the renderer commands', () => {
  it('does not auto-dock another device when Try Again rechecks ADB', async () => {
    const { engine, api, usb, runner } = await launch([A, B]);
    await engine.updateSettings({ general: { autoDockOnConnect: true } });
    runner.onExecOnce((c) => c.args.includes('get'), () => ({ timedOut: true, exitCode: null }));
    await api.startDock(A);
    expect(engine.getSnapshot()).toMatchObject({ error: { code: 'ADB_SERVER_FAILED' } });
    usb.attached = [B];
    await runCompanionRetry(engine.getSnapshot(), api, { current: false });
    expect(await engine.pollDevicesOnce()).toMatchObject({ state: 'Connecting', device: { serial: B } });
    expect(runner.spawned).toHaveLength(0);
  });

  it('keeps Try Again pinned to the failed stream when a different device is available', async () => {
    const { engine, api, usb, runner } = await launch([A, B]);
    await engine.startDock();
    runner.spawned[0]!.crash(1);
    await vi.waitFor(() => expect(engine.getSnapshot().state).toBe('Error'));
    await engine.updateSettings({ general: { autoDockOnConnect: true } });
    usb.attached = [B];
    const mark = runner.calls.length;
    await runCompanionRetry(engine.getSnapshot(), api, { current: false });
    expect(engine.getSnapshot()).toMatchObject({ state: 'Connecting', device: { serial: B } });
    expect((await engine.pollDevicesOnce()).state).toBe('Connecting');
    expect(runner.calls.slice(mark).some((c) => c.args[0] === '-s')).toBe(false);
  });

  it('restores the selected handheld after a failed device poll', async () => {
    const { engine, api, usb, runner } = await launch([A, B]);
    await api.selectDevice(B);
    usb.attached = ['--invalid'];
    expect((await engine.pollDevicesOnce()).state).toBe('Error');
    usb.attached = [A, B];
    await api.emergencyRestore(restoreTarget(engine.getSnapshot()));
    const targets = runner.calls.filter((c) => c.args[0] === '-s').map((c) => c.args[1]);
    expect(new Set(targets)).toEqual(new Set([B]));
  });

  it('rejects what the page should not send, and changes nothing', async () => {
    const { api, engine } = await launch([A]);
    const before = engine.getSettings();
    const bad: [string, unknown, string][] = [
      ['-s', { nickname: 'x' }, 'Invalid device serial'],
      ['NEVER-SEEN', { nickname: 'x' }, 'Unknown device'],
      [A, null, 'Invalid device settings'],
      [A, { serial: B }, 'Invalid device settings'],
      [A, { nickname: ' ' }, 'Invalid nickname'],
      [A, { nickname: 'x'.repeat(33) }, 'Invalid nickname'],
      [A, { preset: 'custom' }, 'Unknown preset'],
      [A, { preset: 'profile:gone' }, 'Unknown preset'],
    ];
    for (const [serial, patch, reason] of bad)
      await expect(api.updateDevice(serial, patch as Partial<DevicePreference>)).rejects.toThrow(reason);
    expect(engine.getSettings()).toBe(before);
  });

  it('is on the bridge', () => {
    const invoke = vi.fn();
    const bridge = createBridge({ invoke, on: vi.fn(), removeListener: vi.fn() });
    void bridge.updateDevice(A, { nickname: null });
    expect(invoke).toHaveBeenCalledWith('thor:updateDevice', A, { nickname: null });
  });
});

describe('device preferences in the report', () => {
  it('names no saved device, connected or not', async () => {
    const { api, copy, fs } = await launch([A, B]);
    await api.updateDevice(A, { nickname: 'Sam’s Thor (blue)', preset: 'balanced' });
    await api.updateDevice(B, { nickname: 'Backup Handheld' });
    const next = await launch([A], fs);
    await next.api.copyDiagnostics();
    await api.copyDiagnostics();
    for (const text of [copy, next.copy].map((spy) => spy.mock.calls[0]![0])) {
      expect(text).not.toMatch(/THOR-[AB]|blue|backup|handheld/i);
    }
    const report = JSON.parse(next.copy.mock.calls[0]![0]);
    expect(report.settings.savedDevices).toBe(2);
    expect(report.devices).toEqual([
      expect.objectContaining({ serial: '<serial-1>', ownPreset: 'Balanced' }),
    ]);
  });

  it('stays under the size limit with thousands of saved devices', async () => {
    const fs = new InMemoryFileSystem();
    const devices = Object.fromEntries(
      Array.from({ length: 5_000 }, (_, i) => [`SAVED-${i}`, { nickname: `Handheld ${i}` }]),
    );
    fs.seedFile(FILE, JSON.stringify({ ...createDefaultSettings(), devices }));
    const { api } = await launch([A], fs);
    const text = await api.copyDiagnostics();
    expect(text.length).toBeLessThan(65_536);
    expect(JSON.parse(text).settings.savedDevices).toBe(5_000);
  });
});

describe('the window mode and screen-off choice during a session', () => {
  it('applies a restored device profile even if only its name matches the current settings', async () => {
    const { engine, api, usb, runner } = await launch([]);
    await api.updateSettings({ display: { windowMode: 'windowed' } });
    const desk = await api.saveProfile('Desk');
    const profile = desk.profiles[0]!.id;
    const file = updateDevice(desk, A, { preset: profile });
    const backup = parseBackup(serializeBackup({
      ...file, preset: profile,
      display: { ...file.display, windowMode: 'fullscreen' },
      stream: { ...file.stream, turnScreenOff: true },
    }));
    if ('error' in backup) throw Error(backup.error);
    await engine.replaceSettings(backup.settings);
    usb.attached = [A];
    await engine.pollDevicesOnce();
    await engine.startDock();
    const args = runner.calls.filter((c) => c.kind === 'spawn').map((c) => c.args);
    expect(args).toHaveLength(2);
    expect(args.flat()).not.toContain('--turn-screen-off');
    expect(args.flat()).not.toContain('--fullscreen');
  });

  it('rejects a queued device pick if its profile has just been deleted', async () => {
    const { engine, api } = await launch([A, B]);
    await api.updateDevice(B, { preset: 'balanced' });
    const profile = (await api.saveProfile('Desk')).profiles[0]!.id;
    const deleted = api.deleteProfile(profile);
    await expect(api.updateDevice(B, { preset: profile })).rejects.toThrow(/Unknown preset/);
    await deleted;
    expect(engine.getSettings().devices[B]?.preset).toBe('balanced');
  });

  it.each([SETTINGS_FILENAME, SESSION_JOURNAL_FILENAME])('keeps malformed %s content out of copied diagnostics', async (file) => {
    const fs = new InMemoryFileSystem();
    fs.seedFile(`data/${file}`, '{"devices":{"THOR-X":oops}}');
    const { api, copy } = await launch([], fs);
    await api.copyDiagnostics();
    expect(copy.mock.calls[0]![0]).not.toContain('THOR-X');
  });

  it('finishes a pending edit before Start takes the launch snapshot', async () => {
    const { engine, api, fs, runner } = await launch([A]);
    const release = holdNextWrite(fs);
    const edit = api.updateSettings({
      stream: { turnScreenOff: true }, display: { windowMode: 'windowed', alwaysOnTop: true },
    });
    await Promise.resolve();
    const start = engine.startDock();
    release();
    await edit;
    expect(await start).toMatchObject({
      state: 'ActiveSession',
      session: { stream: { turnScreenOff: true }, monitorAssignment: { fullscreen: false } },
    });
    const streams = runner.calls.filter((c) => c.kind === 'spawn');
    expect(streams.map((c) => c.args.includes('--turn-screen-off'))).toEqual([true, false]);
    expect(streams.flatMap((c) => c.args)).not.toContain('--fullscreen');
    expect(streams.map((c) => c.args.includes('--always-on-top'))).toEqual([true, true]);
  });

  it('records the selected profile when Start follows Save Profile immediately', async () => {
    const { api, engine, fs } = await launch([A]);
    const release = holdNextWrite(fs);
    const edit = api.saveProfile('Desk');
    const start = engine.startDock();
    release();
    const { preset } = await edit;
    expect(await start).toMatchObject({ session: { preset, presetLabel: 'Desk' } });
  });

  it('ignores a restore sent before the current session started', async () => {
    const { engine, api } = await launch([A]);
    const idle = restoreTarget(engine.getSnapshot());
    await api.startDock(A);
    expect(await api.emergencyRestore(idle)).toBe(false);
    expect(engine.getSnapshot().state).toBe('ActiveSession');
  });

  it('reports an incomplete emergency restore to the renderer until both streams close', async () => {
    const { api, runner, engine } = await launch([A]);
    await api.startDock(A);
    const top = runner.spawned[0]!;
    top.ignoreSigterm = true;
    runner.onExecOnce((c) => c.basename === 'tasklist', () => ({ exitCode: 1 }));
    expect(await api.emergencyRestore(restoreTarget(engine.getSnapshot()))).toBe(false);
    top.closeCleanly();
    expect(await api.emergencyRestore(restoreTarget(engine.getSnapshot()))).toBe(true);
  });

  it('keeps launch targets through cleanup when another monitor is plugged in', async () => {
    const { engine, api } = await launch([A]);
    const monitors = await engine.getMonitors();
    const extra = { ...monitors[0]!, id: '3', isPrimary: false };
    const pairs = new Set<string>();
    engine.onStateChange((snapshot) => {
      if (snapshot.state !== 'CleaningUp' &&
          !(snapshot.state === 'Docking' && snapshot.step === 'launching-top-screen')) return;
      const layout = currentAssignment({
        snapshot, monitors: [monitors[0]!, extra], settings: engine.getSettings(),
      });
      pairs.add(`${snapshot.state} ${layout.bottomMonitor.id}`);
    });
    await api.startDock(A);
    await api.stopSession();
    expect([...pairs]).toEqual(['Docking 2', 'CleaningUp 2']);
  });

  it('saves how the app starts during a session, because it does not touch the streams', async () => {
    const { engine, api } = await launch([A]);
    await engine.startDock();
    expect((await api.updateSettings({ general: { startMinimized: true } })).general.startMinimized).toBe(true);
    expect(engine.getSnapshot().state).toBe('ActiveSession');
  });

  it('rejects locked renderer writes at arrival, including mixed patches and profile selection', async () => {
    const { engine, api, fs } = await launch([A]);
    const profile = (await api.saveProfile('Desk')).profiles[0]!.id;
    const before = engine.getSettings();
    const seen = new Set<string>();
    const edits: Promise<unknown>[] = [];
    engine.onStateChange(({ state }) => {
      if (state === 'Connecting' || seen.has(state)) return;
      seen.add(state);
      for (const change of [
        () => api.updateSettings({ stream: { turnScreenOff: true } }),
        () => api.updateSettings({ display: { windowMode: 'fullscreen' } }),
        () => api.updateSettings({ display: { alwaysOnTop: true } }),
        () => api.updateSettings({ display: { windowMode: 'windowed' }, general: { theme: 'dark' } }),
        () => api.applyPreset(profile),
        () => api.applyPreset('balanced'),
        () => api.updateDevice(A, { preset: profile }),
        () => api.saveProfile('New'),
        () => api.renameProfile(profile, 'Changed'),
        () => api.deleteProfile(profile),
      ]) {
        edits.push(expect((async () => change())()).rejects.toThrow(/locked during a session/));
      }
    });
    await engine.startDock();
    await engine.stopSession();
    expect([...seen]).toEqual(['Docking', 'ActiveSession', 'CleaningUp']);
    await Promise.all(edits);
    expect(engine.getSettings()).toBe(before);
    expect(JSON.parse(await fs.readFile(FILE))).toEqual(before);
  });

  it('does not issue another wake command after asking the top stream to turn the panels off', async () => {
    const { engine, api, runner } = await launch([A]);
    await api.updateSettings({ stream: { turnScreenOff: true } });
    await engine.startDock();
    const top = runner.calls.findIndex((c) => c.args.includes('--turn-screen-off'));
    expect(top).toBeGreaterThan(0);
    expect(runner.calls.slice(0, top).some((c) => c.args.includes('224'))).toBe(true);
    expect(runner.calls.slice(top).some((c) => c.args.includes('224'))).toBe(false);
    await engine.stopSession();
    expect(runner.calls.some((c) => c.args.includes('223'))).toBe(true);
  });

  it('stay as they were at Start until cleanup ends, and an edit waits for the next dock', async () => {
    const { engine, api, runner } = await launch([A]);
    await api.updateSettings({ stream: { turnScreenOff: true }, display: { windowMode: 'windowed' } });
    const seen = new Set<string>();
    const monitors = await engine.getMonitors();
    const layouts = new Set<string>();
    engine.onStateChange((s) => {
      const settings = engine.getSettings();
      const layout = currentAssignment({ snapshot: s, monitors, settings });
      layouts.add(`${s.state} ${layout.fullscreen}`);
      seen.add(`${s.state} ${currentPreset(engine.getSettings(), s).stream.turnScreenOff}`);
    });
    // The write lands while docking, before either stream has launched.
    runner.onExecOnce(
      (c) => c.args.includes('dumpsys'),
      async () => {
        await engine.updateSettings({ stream: { turnScreenOff: false }, display: { windowMode: 'auto' } });
        return {};
      },
    );
    const streams = () => runner.calls.filter((c) => c.kind === 'spawn').map((c) => c.args);
    await engine.startDock();
    expect(engine.getSnapshot()).toMatchObject({
      state: 'ActiveSession',
      session: { stream: { turnScreenOff: true }, monitorAssignment: { fullscreen: false } },
    });
    expect(streams().map((args) => args.includes('--turn-screen-off'))).toEqual([true, false]);
    expect(streams().flat()).not.toContain('--fullscreen');

    await engine.stopSession();
    expect([...layouts]).toEqual([
      'Docking false', 'ActiveSession false', 'CleaningUp false', 'Connecting true',
    ]);
    expect([...seen]).toEqual([
      'Docking true',
      'ActiveSession true',
      'CleaningUp true',
      'Connecting false',
    ]);

    await engine.startDock();
    expect(streams().flat().filter((arg) => arg === '--turn-screen-off')).toHaveLength(1);
    expect(streams().slice(2).every((args) => args.includes('--fullscreen'))).toBe(true);
  });
});

describe('nicknames on screen', () => {
  function render(screen: typeof Companion, snapshot: EngineSnapshot, devices: UI['settings']['devices']) {
    const base = fixture('ready', 'light', createDefaultSettings());
    const ui: UI = {
      ...base,
      settings: { ...base.settings, devices },
      snapshot,
      isDemoMode: false,
      board: screen === Companion ? companionBoard(snapshot) : 'settings-devices',
      go: vi.fn(),
      update: vi.fn(),
      preset: vi.fn(),
      profile: { save: vi.fn(), duplicate: vi.fn(), rename: vi.fn(), remove: vi.fn() },
      device: vi.fn(),
    };
    return renderToStaticMarkup(createElement(screen, { ui }));
  }
  const named = { [B]: { nickname: 'Backup Handheld', preset: 'balanced' } } as const;

  it('names the ready device, the choice and the session, and falls back to the model', async () => {
    const { engine } = await launch([A, B]);
    const first = render(Companion, engine.getSnapshot(), named);
    expect(first).toContain('Ayn Thor is ready');
    expect(first).toContain(`<strong>Ayn Thor</strong><code>${A}</code>`);
    expect(first).toContain(`<strong>Backup Handheld</strong><code>${B}</code>`);
    await engine.selectDevice(B);
    expect(render(Companion, engine.getSnapshot(), named)).toContain('Backup Handheld is ready');
    await engine.startDock();
    expect(render(Companion, engine.getSnapshot(), named)).toContain('Session time · Backup Handheld');
    expect(render(Companion, engine.getSnapshot(), {})).toContain(`Session time · ${B}`);
  });

  it('lists connected and saved devices in Preferences, but not unauthorized ones', async () => {
    const { engine, usb } = await launch([A, 'THOR-C']);
    usb.status.set('THOR-C', 'unauthorized');
    await engine.pollDevicesOnce();
    const markup = render(Preferences, engine.getSnapshot(), named);
    expect(markup).toContain(`${A} · Connected`);
    expect(markup).toContain('aria-label="Preset for Backup Handheld"');
    expect(markup).not.toContain('THOR-C');
    expect(render(Preferences, { state: 'Idle' }, {})).toContain('No devices yet.');
  });
});
