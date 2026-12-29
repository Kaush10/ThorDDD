import { describe, expect, it, vi } from 'vitest';
import {
  checkReadiness,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  parseAdbDevicesOutput,
  parseDumpsysDisplay,
  SessionJournalStore,
  SettingsStore,
  ThorEngine,
} from '../src/core';

const serial = 'THOR-USB';
const list = `List of devices attached\r\n${serial} device model:Ayn_Thor\r\n`;
const resets = [
  'shell wm size reset -d 4',
  'shell wm density reset -d 4',
  'shell settings put global stay_on_while_plugged_in 0',
];

function setup(displays = 'DisplayInfo{"Lower", displayId 4, type INTERNAL}') {
  const fs = new InMemoryFileSystem();
  fs.seedValidToolBinDir('bin');
  const storage = { fs, dataDir: 'data' };
  const journal = new SessionJournalStore(storage);
  const runner = new FakeCommandRunner();
  const usb = { stdout: list, power: '3' as string | null };
  runner.onExec(
    (c) => c.args[0] === 'devices',
    () => usb,
  );
  runner.onExec(
    (c) => c.args.includes('get'),
    () => usb.power === null ? { timedOut: true, exitCode: null } : { stdout: usb.power },
  );
  runner.onExec(
    (c) => c.args.includes('dumpsys'),
    () => ({
      stdout: displays,
    }),
  );
  const launch = () =>
    new ThorEngine({
      ...storage,
      runner,
      autoStartPolling: false,
      clock: new FakeClock(),
      displayProvider: new FakeDisplayProvider(),
      toolResolveOptions: { binDirOverride: 'bin' },
    });
  const engine = launch();
  const ready = async () => {
    await engine.start();
    expect((await engine.pollDevicesOnce()).state).toBe('Connecting');
  };
  const android = () =>
    runner.calls
      .filter((c) => c.args[0] === '-s')
      .map(({ args }) => {
        expect(args[1]).toBe(serial);
        return args.slice(2).join(' ');
      });
  return { ...storage, journal, runner, usb, launch, engine, ready, android };
}

describe('device and process boundaries', () => {
  it('does not report shutdown complete while display restoration is still pending', async () => {
    const { engine, runner, ready, journal } = setup();
    await ready();
    await engine.startDock();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    runner.onExecOnce((c) => c.args.includes('reset'), () => pending.then(() => ({})));
    const done = vi.fn();
    const shutdown = engine.shutdown().then(done);
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();
    release();
    await shutdown;
    expect((await journal.load())?.dirty).toBe(false);
  });

  it('rejects option-like serials, prose and partial display IDs without leaking section context', () => {
    expect(
      parseAdbDevicesOutput('--help device\nno device found\n' + list).map((d) => d.serial),
    ).toEqual([serial]);
    expect(
      parseDumpsysDisplay(
        [
          '  Display Id=5',
          '  Display Id=7oops',
          '    DisplayDeviceInfo{"overlay", type INTERNAL}',
          'DisplayInfo{"Bad", displayId 6.5, type INTERNAL}',
          'DisplayInfo{"Huge", displayId 4294967296, type INTERNAL}',
          'DisplayInfo{"Lower", displayId 4, type INTERNAL}',
          'DisplayInfo{"Mirror", displayId 4, type VIRTUAL}',
          'DisplayInfo{"Truncated", displayId 9, type INTERNAL',
        ].join('\r\n'),
      ),
    ).toEqual([expect.objectContaining({ id: 4, type: 'VIRTUAL' })]);
  });

  it('serializes restore and quit even when requested at the first docking notification', async () => {
    const { engine, runner, ready, android } = setup();
    await ready();
    let requests: Promise<unknown>[] = [];
    engine.onStateChange((s) => {
      if (s.state === 'Docking' && !requests.length) {
        requests = [engine.emergencyRestore(), engine.shutdown()];
      }
    });
    await engine.startDock();
    await Promise.all(requests);
    expect(android().slice(0, 4)).toEqual(['shell dumpsys display', ...resets]);
    expect(runner.spawned).toHaveLength(0);
    expect(engine.getSnapshot().state).toBe('WaitingForDevice');
  });

  it('keeps both screens alive on incomplete listings and stops on a valid empty list', async () => {
    const { engine, usb, ready, runner } = setup();
    await ready();
    await engine.startDock();
    for (const stdout of [
      '',
      'List of devices attached\nTHOR-USB\tdev',
      'List of devices attached\nTHOR-USB\tdev\n',
      'List of devices attached\nTHOR-USB dev transport_id:1\n',
      'List of devices attached\nOTHER device\nTHOR-USB dev\n',
    ]) {
      usb.stdout = stdout;
      expect((await engine.pollDevicesOnce()).state).toBe('ActiveSession');
    }
    usb.stdout = 'List of devices attached\n';
    expect((await engine.pollDevicesOnce()).state).toBe('WaitingForDevice');
    expect(runner.spawned.map((p) => p.alive)).toEqual([false, false]);
  });

  it('refuses to dock when two transports share the same ADB serial', async () => {
    const { engine, usb, ready, android } = setup();
    await ready();
    await engine.updateSettings({ general: { autoDockOnConnect: true } });
    usb.stdout = `List of devices attached\n${serial} device transport_id:1\n${serial} device transport_id:2\n`;
    expect(await engine.pollDevicesOnce()).toMatchObject({ error: { code: 'ADB_SERVER_FAILED' } });
    expect(android()).toEqual([]);
  });

  it.each([false, true])('never auto-docks another AYN handheld (Thor attached: %s)', async (attached) => {
    const { engine, usb, android } = setup();
    await engine.start();
    await engine.updateSettings({ general: { autoDockOnConnect: true } });
    usb.stdout = 'List of devices attached\nODIN1 device model:AYN_Odin_2 device:odin2\n';
    if (attached) usb.stdout += `${serial} device model:AYN_Thor\n`;
    expect((await engine.pollDevicesOnce()).state).toBe(attached ? 'ActiveSession' : 'Connecting');
    if (attached) expect(android()).toContain('shell dumpsys display');
    else expect(android()).toEqual([]);
  });

  it.each([null, '', '3\nWarning: unexpected response\n'])('leaves Android untouched on a failed power read (%s)', async (power) => {
    const { engine, ready, usb, android } = setup();
    await ready();
    usb.power = power;
    expect((await engine.startDock()).state).toBe('Error');
    expect(android()).toEqual(['shell dumpsys display', 'shell settings get global stay_on_while_plugged_in']);
  });

  it.each(['8', '15'])('restores the dock charging flag in Android power setting %s', async (power) => {
    const { engine, ready, usb, android, journal } = setup();
    await ready();
    usb.power = power;
    expect((await engine.startDock()).state).toBe('ActiveSession');
    expect((await journal.load())?.originalStayOnValue).toBe(Number(power));
    await engine.stopSession();
    expect(android()).toContain(`shell settings put global stay_on_while_plugged_in ${power}`);
  });

  it('stops docking on a preflight disconnect before wake or launch', async () => {
    const { engine, runner, ready, android } = setup();
    await ready();
    runner.onExecOnce(
      (c) => c.args.includes('size'),
      () => ({
        exitCode: 1,
        stderr: 'device offline',
      }),
    );
    expect(await engine.startDock()).toMatchObject({ error: { code: 'DEVICE_DISCONNECTED' } });
    expect(android().some((cmd) => cmd.endsWith(' 7'))).toBe(false);
    expect(runner.spawned).toHaveLength(0);
  });

  it('rolls back both streams when USB disappears at the last input refresh', async () => {
    const { engine, runner, ready, journal, android } = setup();
    await ready();
    runner.onExec(
      (c) => runner.spawned.length === 2 && c.basename === 'adb.exe' && c.args[0] === '-s',
      () => ({ exitCode: 1, stderr: 'device offline' }),
    );
    expect(await engine.startDock()).toMatchObject({
      state: 'Error',
      error: { code: 'DEVICE_DISCONNECTED' },
    });
    expect(runner.spawned.every((p) => !p.alive)).toBe(true);
    expect(android().slice(-3)).toEqual([...resets.slice(0, 2), resets[2]!.replace(/0$/, '3')]);
    expect(await journal.load()).toMatchObject({ dirty: true, pendingAndroidRestore: true });
  });

  it('closes the top stream if the second spawn throws before returning a handle', async () => {
    const { engine, runner, ready, journal } = setup();
    await ready();
    const spawn = runner.spawn.bind(runner);
    vi.spyOn(runner, 'spawn').mockImplementation((...args) => {
      if (runner.spawned.length) throw Error('spawn failed');
      return spawn(...args);
    });
    expect((await engine.startDock()).state).toBe('Error');
    expect(runner.spawned.map((p) => p.alive)).toEqual([false]);
    expect(await journal.load()).toMatchObject({ dirty: false, scrcpyPids: {} });
  });

  it('does not force-kill a PID if the child exits during verification', async () => {
    const { engine, runner, ready } = setup();
    await ready();
    await engine.startDock();
    const top = runner.spawned[0]!;
    top.ignoreSigterm = true;
    runner.onExec(
      (c) => c.basename === 'tasklist',
      () => {
        top.closeCleanly();
        return { stdout: `"scrcpy.exe","${top.pid}","Console","1","42 K"` };
      },
    );
    await Promise.all([engine.stopSession(), engine.stopSession()]);
    expect(runner.calls.filter((c) => c.basename === 'tasklist')).toHaveLength(1);
    expect(runner.calls.some((c) => c.basename === 'taskkill')).toBe(false);
  });

  it('keeps orphan recovery pending if a process listing lost its opening quote', async () => {
    const { engine, runner, ready, journal, launch } = setup();
    await ready();
    await engine.startDock();
    const pids = (await journal.load())!.scrcpyPids;
    runner.onExec(
      (c) => c.basename === 'tasklist',
      (c) => ({ stdout: `scrcpy.exe","${c.args[1]!.split(' ').pop()}","Console","1","42 K"` }),
    );
    await launch().start();
    expect(runner.calls.some((c) => c.basename === 'taskkill')).toBe(false);
    expect((await journal.load())?.scrcpyPids).toEqual(pids);
  });

  it('never kills a PID from truncated verification output', async () => {
    const { engine, runner, ready, journal } = setup();
    await ready();
    await engine.startDock();
    const top = runner.spawned[0]!;
    top.ignoreSigterm = true;
    runner.onExec(
      (c) => c.basename === 'tasklist',
      () => ({ stdout: `"scrcpy.exe","${top.pid}` }),
    );
    await engine.stopSession();
    expect(runner.calls.some((c) => c.basename === 'taskkill')).toBe(false);
    expect((await journal.load())?.scrcpyPids).toEqual({ top: top.pid });
  });

  it('retains an unconfirmed PID without skipping Android cleanup and retries on restart', async () => {
    const { engine, runner, ready, journal, launch } = setup();
    await ready();
    await engine.startDock();
    const top = runner.spawned[0]!;
    vi.spyOn(top, 'kill').mockImplementation(() => {
      throw Error('access denied');
    });
    runner.onExec(
      (c) => c.basename === 'tasklist',
      () => ({
        stdout: `"scrcpy.exe","${top.pid}","Console","1","42 K"`,
      }),
    );
    runner.onExecOnce(
      (c) => c.basename === 'taskkill',
      () => ({ exitCode: 1 }),
    );
    runner.onExec(
      (c) => c.basename === 'taskkill',
      () => {
        top.closeCleanly();
        return {};
      },
    );
    await engine.stopSession();
    expect(await journal.load()).toMatchObject({
      dirty: true,
      pendingAndroidRestore: false,
      scrcpyPids: { top: top.pid },
    });
    await launch().start();
    expect(top.alive).toBe(false);
    expect(await journal.load()).toMatchObject({ dirty: false, scrcpyPids: {} });
  });

  it('upgrades a stop already restoring power, even with two restores and quit', async () => {
    const { engine, ready, runner, android, journal } = setup();
    await ready();
    await engine.startDock();
    runner.calls.length = 0;
    let requests: Promise<unknown>[] = [];
    runner.onExecOnce(
      (c) => c.args.at(-1) === '3',
      () => {
        requests = [engine.emergencyRestore(), engine.emergencyRestore(), engine.shutdown()];
        return {};
      },
    );
    await engine.stopSession();
    await Promise.all(requests);
    expect(android().slice(-4, -1)).toEqual(resets);
    expect(android().filter((cmd) => cmd === resets[2])).toHaveLength(1);
    expect(engine.getLastRecoveryNotice()?.kind).toBe('emergency-restored');
    expect(await journal.load()).toMatchObject({ dirty: false });
    expect(runner.spawned.every((p) => !p.alive)).toBe(true);
  });

  it('runs all resets despite rejection and retries the emergency power value on reconnect', async () => {
    const { engine, runner, journal, ready, android, launch, usb } = setup();
    await ready();
    await engine.startDock();
    runner.onExecOnce(
      (c) => c.args.includes('size'),
      async () => {
        throw Error('pipe closed');
      },
    );
    await engine.emergencyRestore();
    expect(android().slice(-3)).toEqual(resets);
    expect(await journal.load()).toMatchObject({ dirty: true, originalStayOnValue: 0 });
    usb.stdout = list + 'THOR-OTHER unauthorized\n';
    const restarted = launch();
    await restarted.start();
    usb.stdout = 'List of devices attached\nTHOR-OTHER unauthorized\n';
    await restarted.pollDevicesOnce();
    usb.stdout = list + 'THOR-OTHER unauthorized\n';
    await restarted.pollDevicesOnce();
    expect(android().slice(-4, -1)).toEqual(resets);
    expect(await journal.load()).toMatchObject({ dirty: false });
  });
});

describe('persistent recovery', () => {
  it('does not reset an unrelated phone when missing tools prevent device selection', async () => {
    const { fs, engine, runner, usb } = setup();
    fs.seedFile('bin/scrcpy.exe', '');
    usb.stdout = 'List of devices attached\nPHONE device model:Pixel\n';
    expect((await engine.start()).state).toBe('Error');
    await engine.emergencyRestore();
    await engine.emergencyRestore();
    expect(runner.calls.filter((c) => c.args[0] === '-s').map((c) => c.args)).toEqual([]);
    expect(engine.getLastRecoveryNotice()).toBeNull();
  });

  it('can switch back to Auto after choosing an absent display', async () => {
    const { ready, engine, runner, journal } = setup();
    await ready();
    await engine.updateSettings({ display: { bottomDisplayIdMode: 'manual', bottomDisplayIdOverride: 63 } });
    runner.onExec(
      (c) => c.args.includes('wm') && c.args.at(-1) === '63',
      () => ({ exitCode: 1, stderr: 'Invalid display' }),
    );
    expect((await engine.startDock()).state).toBe('Error');
    expect((await journal.load())?.dirty).not.toBe(true);
    await engine.updateSettings({ display: { bottomDisplayIdMode: 'auto' } });
    await engine.dismissError();
    expect(await engine.startDock()).toMatchObject({ session: { bottomDisplayId: 4 } });
    await engine.stopSession();
  });

  it('leaves a newer scrcpy process alone when Windows reuses a journaled PID', async () => {
    const { ready, engine, runner, journal, launch } = setup();
    await ready();
    await engine.startDock();
    runner.onExec(
      (c) => c.basename === 'tasklist',
      (c) => ({ stdout: `"scrcpy.exe","${c.args[1]!.split(' ').pop()}","Console","1","42 K"` }),
    );
    runner.onExec((c) => c.basename === 'powershell.exe', () => ({ exitCode: 2 }));
    await launch().start();
    expect(runner.calls.some((c) => c.basename === 'taskkill')).toBe(false);
    expect((await journal.load())?.scrcpyPids).toEqual({});
  });

  it.each(['dock', 'emergency'])('resets only the discovered lower display during %s', async (action) => {
    const { ready, engine, android } = setup([
      'DisplayInfo{"External", displayId 4, type EXTERNAL}',
      'DisplayInfo{"Lower", displayId 7, type INTERNAL}',
    ].join('\n'));
    await ready();
    if (action === 'dock') {
      expect(await engine.startDock()).toMatchObject({ session: { bottomDisplayId: 7 } });
      await engine.stopSession();
    } else {
      await engine.emergencyRestore();
    }
    const changes = android().filter((cmd) => cmd.includes(' -d '));
    expect(changes).toContain('shell wm density reset -d 7');
    expect(changes.every((cmd) => cmd.endsWith(' -d 7'))).toBe(true);
  });

  it('does not report successful recovery with an unconfirmed stream', async () => {
    const { ready, engine, runner } = setup();
    await ready();
    await engine.startDock();
    const top = runner.spawned[0]!;
    top.ignoreSigterm = true;
    runner.onExec((c) => c.basename === 'tasklist', () => ({ exitCode: 1 }));
    const snapshot = await engine.emergencyRestore();
    expect(top.alive).toBe(true);
    expect(engine.getLastRecoveryNotice()?.kind).not.toBe('emergency-restored');
    const checks = checkReadiness({ snapshot, settings: engine.getSettings(), monitors: [] });
    expect(checks).toContainEqual(expect.objectContaining({ level: 'blocked', status: 'Cleanup pending' }));
  });

  it('requires a durable record before a standalone emergency restore', async () => {
    const { ready, engine, android, fs } = setup();
    await ready();
    vi.spyOn(fs, 'writeFileAtomic').mockRejectedValueOnce(Error('disk full'));
    await engine.emergencyRestore();
    expect(android().filter((cmd) => cmd.includes(' reset '))).toEqual([]);
    expect(engine.getLastRecoveryNotice()?.kind).not.toBe('emergency-restored');
  });

  it('retries an interrupted restore even when other devices share a serial', async () => {
    const { ready, engine, usb, runner, journal, android } = setup();
    await ready();
    runner.onExecOnce(
      (c) => c.args.includes('density'),
      () => ({ timedOut: true, exitCode: null }),
    );
    await engine.emergencyRestore();
    expect(await journal.load()).toMatchObject({ dirty: true, pendingAndroidRestore: true });
    expect(android().slice(-3)).toEqual(resets);
    usb.stdout = list + 'OTHER device transport_id:2\nOTHER device transport_id:3\n';
    await engine.pollDevicesOnce();
    expect(android().filter((cmd) => cmd === resets[2])).toHaveLength(2);
    expect(android().filter((cmd) => cmd === 'shell input keyevent 223')).toHaveLength(1);
    expect((await journal.load())?.dirty).toBe(false);
  });

  it('never resets the device if the first journal write fails', async () => {
    const { engine, fs, ready, android } = setup();
    await ready();
    vi.spyOn(fs, 'writeFileAtomic').mockRejectedValueOnce(Error('disk full'));
    expect((await engine.startDock()).state).toBe('Error');
    expect(android()).toEqual(['shell dumpsys display', 'shell settings get global stay_on_while_plugged_in']);
  });

  it('keeps valid settings and dirty journal files in place across read errors and BOMs', async () => {
    const { fs, dataDir, engine, ready, journal, launch } = setup();
    await ready();
    await engine.updateSettings({ general: { theme: 'dark' } });
    await engine.startDock();
    const settings = new SettingsStore({ fs, dataDir });
    for (const path of [settings.filePath, journal.filePath]) {
      const raw = '\uFEFF' + (await fs.readFile(path));
      fs.seedFile(path, raw);
      const read = fs.readFile.bind(fs);
      const spy = vi.spyOn(fs, 'readFile').mockImplementation(async (file) => {
        if (file === path) throw Error('locked');
        return read(file);
      });
      const next = launch();
      expect(await next.start()).toMatchObject({
        state: 'Error',
        error: { code: 'STORAGE_FAILED' },
      });
      await expect(next.applyPreset('balanced')).rejects.toThrow();
      spy.mockRestore();
      expect(await fs.readFile(path)).toBe(raw);
      const changed = vi.fn();
      next.onSettingsChange(changed);
      await next.recheckTools();
      expect(changed).toHaveBeenCalledWith(expect.objectContaining({
        general: expect.objectContaining({ theme: 'dark' }),
      }));
    }
    expect((await settings.load()).general.theme).toBe('dark');
    expect((await journal.load())?.pendingAndroidRestore).toBe(true);
  });

  it('surfaces a truncated journal and preserves its bytes if quarantine is blocked', async () => {
    const { fs, engine, journal } = setup();
    const raw = '{"dirty":true,';
    fs.seedFile(journal.filePath, raw);
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(Error('locked'));
    expect((await engine.start()).state).toBe('Error');
    expect(await fs.readFile(journal.filePath)).toBe(raw);
    expect(await engine.recheckTools()).toMatchObject({ error: { code: 'STORAGE_FAILED' } });
    expect((await engine.recheckTools()).state).toBe('WaitingForDevice');
  });

  it('preserves an unfinished desktop across a dock without the optional helper', async () => {
    const { fs, engine, ready, runner, journal, launch } = setup();
    runner.onExec(
      (c) => c.args[0] === '/GetCurrentDesktop',
      () => ({
        stdout: "Current desktop: 'Work' (desktop number 2)",
      }),
    );
    await ready();
    await engine.startDock();
    fs.seedFile('bin/VirtualDesktop11-24H2.exe', '');
    const restarted = launch();
    await restarted.start();
    await restarted.pollDevicesOnce();
    expect((await restarted.startDock()).state).toBe('ActiveSession');
    await restarted.stopSession();
    expect(await journal.load()).toMatchObject({
      dirty: true,
      pendingDesktopCleanup: true,
      virtualDesktop: { originalIndex: 2 },
    });
    fs.seedValidToolBinDir('bin');
    await launch().start();
    expect((await journal.load())?.dirty).toBe(false);
    expect(runner.calls.at(-2)?.args).toEqual(['/Switch:2']);
  });

  it('never invokes damaged ADB components during emergency recovery', async () => {
    const { fs, engine, runner } = setup();
    fs.seedFile('bin/adb.exe', '');
    expect((await engine.start()).state).toBe('Error');
    await engine.emergencyRestore();
    expect(runner.calls).toHaveLength(0);
  });

  it('skips desktop creation on unrecognized output and never removes an unrelated desktop', async () => {
    const { ready, runner, engine } = setup();
    await ready();
    runner.onExec(
      (c) => c.args[0] === '/GetCurrentDesktop',
      () => ({
        exitCode: 1,
        stdout: 'Access denied',
      }),
    );
    await engine.startDock();
    await engine.emergencyRestore();
    expect(
      runner.calls.filter((c) => c.basename.startsWith('virtualdesktop')).map((c) => c.args),
    ).toEqual([['/GetCurrentDesktop']]);
  });

  it('keeps desktop cleanup pending after a partial launch and failed return', async () => {
    const { engine, ready, runner, journal, launch } = setup();
    await ready();
    runner.onExec(
      (c) => c.args[0] === '/GetCurrentDesktop',
      () => ({
        stdout: "Current desktop: 'Work' (desktop number 2)",
      }),
    );
    runner.onExec(
      (c) => c.args[0] === '/New',
      () => ({
        timedOut: true,
        exitCode: null,
        stdout: 'Creating virtual desktop number 3',
      }),
    );
    runner.onExecOnce(
      (c) => c.args[0] === '/Switch:2',
      async () => {
        throw Error('busy');
      },
    );
    runner.onExecOnce(
      (c) => c.args[0] === '/Switch:0',
      () => ({ stdout: 'unexpected response' }),
    );
    expect(await engine.startDock()).toMatchObject({
      state: 'ActiveSession',
      session: { virtualDesktopActive: false },
    });
    await engine.stopSession();
    expect(runner.calls.some((c) => c.args[0]?.startsWith('/Remove'))).toBe(false);
    expect(await journal.load()).toMatchObject({
      dirty: true,
      pendingAndroidRestore: false,
      pendingDesktopCleanup: true,
    });
    runner.onExecOnce(
      (c) => !!c.args[0]?.startsWith('/Remove:'),
      ({ args }) => ({
        exitCode: null,
        stdout: `Could not find virtual desktop with name containing '${args[0]!.slice(8)}'`,
        stderr: 'Command failed',
      }),
    );
    await launch().start();
    expect((await journal.load())?.pendingDesktopCleanup).toBe(true);
    await launch().start();
    expect((await journal.load())?.dirty).toBe(false);
  });
});
