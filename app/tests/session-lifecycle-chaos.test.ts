import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  LineRingBuffer,
  SESSION_JOURNAL_FILENAME,
  ScrcpySupervisor,
  SleepAbortedError,
  ThorEngine,
  type BundledToolPaths,
  type SessionJournal,
} from '../src/core';

const BIN_DIR = 'C:\\ThorDDD\\bin';
const DATA_DIR = 'C:\\ThorDDD\\AppData';
const THOR_SERIAL = 'THOR2026A01';
const THOR_DEVICE_LINE = `${THOR_SERIAL} device product:ayn_thor model:Ayn_Thor device:thor transport_id:1`;
const DUMPSYS_WITH_DISPLAY_4 =
  'DisplayInfo{"Built-in", displayId 0, real 1920 x 1080, density 400, FLAG_DEFAULT_DISPLAY, type INTERNAL}\n' +
  'DisplayInfo{"Lower", displayId 4, real 720 x 1920, density 200, type INTERNAL}\n';

function removeCommand(runner: FakeCommandRunner) {
  const name = runner.calls.find((c) => c.args[0] === '/New')?.args[1];
  expect(name).toMatch(/^\/Name:ThorDDD-[0-9a-f]{8}$/);
  return name!.replace('/Name:', '/Remove:');
}

function createHarness(options?: { instantSleep?: boolean }) {
  const fs = new InMemoryFileSystem();
  fs.seedValidToolBinDir(BIN_DIR);
  const clock = new FakeClock({ instantSleep: options?.instantSleep ?? true });
  const runner = new FakeCommandRunner();
  const displayProvider = new FakeDisplayProvider();
  return { fs, clock, runner, displayProvider };
}

describe('Session Lifecycle & Chaos Matrix (#21–#28 + Safety Invariants)', () => {
  // Chaos Matrix #21
  it('auto-advances WaitingForDevice -> Unauthorized -> Connecting when user approves on 3rd poll', async () => {
    const { fs, clock, runner, displayProvider } = createHarness();
    let pollNum = 0;

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => {
        pollNum += 1;
        if (pollNum <= 2) {
          return {
            exitCode: 0,
            stdout: `List of devices attached\n${THOR_SERIAL} unauthorized usb:1-2 transport_id:1\n`,
          };
        }
        return {
          exitCode: 0,
          stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n`,
        };
      },
    );

    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });

    const states: string[] = [];
    engine.onStateChange((s) => states.push(s.state));

    await engine.start();
    expect(engine.getSnapshot().state).toBe('WaitingForDevice');

    await engine.pollDevicesOnce(); // Poll 1: unauthorized
    expect(engine.getSnapshot().state).toBe('Unauthorized');

    await engine.pollDevicesOnce(); // Poll 2: still unauthorized
    expect(engine.getSnapshot().state).toBe('Unauthorized');

    await engine.pollDevicesOnce(); // Poll 3: authorized!
    expect(engine.getSnapshot().state).toBe('Connecting');
    expect(states).toEqual([
      'CheckingTools',
      'WaitingForDevice',
      'Unauthorized',
      'Unauthorized',
      'Connecting',
    ]);
  });

  // Invariant #4: Journal-Before-Mutation
  it('flushes dirty session-journal.json atomically before any Android mutation executes', async () => {
    const { fs, clock, runner, displayProvider } = createHarness();
    const order: string[] = [];

    const origWriteAtomic = fs.writeFileAtomic.bind(fs);
    fs.writeFileAtomic = async (filePath, content) => {
      if (filePath.endsWith(SESSION_JOURNAL_FILENAME)) {
        const parsed = JSON.parse(content) as SessionJournal;
        if (parsed.dirty && order.indexOf('journal-dirty') === -1) {
          order.push('journal-dirty');
        }
      }
      return origWriteAtomic(filePath, content);
    };

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({ exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({ exitCode: 0, stdout: DUMPSYS_WITH_DISPLAY_4 }),
    );
    runner.onExec(
      (c) =>
        c.basename === 'adb.exe' &&
        (c.args.includes('put') || c.args.includes('wm')),
      () => {
        if (!order.includes('first-android-mutation')) {
          order.push('first-android-mutation');
        }
        return { exitCode: 0 };
      },
    );
    runner.onExec(
      (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
      () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
    );

    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });

    await engine.start();
    await engine.pollDevicesOnce();
    const active = await engine.startDock();
    expect(active.state).toBe('ActiveSession');
    expect(order).toEqual(['journal-dirty', 'first-android-mutation']);

    await engine.shutdown();
  });

  // Chaos Matrix #22
  it('rolls back Top scrcpy, Android Display 4, stay_on, and VD when Bottom scrcpy fails 100ms into startup', async () => {
    const { fs, clock, runner, displayProvider } = createHarness({ instantSleep: false });

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({ exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({ exitCode: 0, stdout: DUMPSYS_WITH_DISPLAY_4 }),
    );
    runner.onExec(
      (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
      () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
    );

    let bottomSpawned = false;
    runner.onSpawn(
      (c) => c.basename === 'scrcpy.exe' && c.args.includes('--display-id=4'),
      (_call, proc) => {
        bottomSpawned = true;
        // Simulate crash 100ms after spawn during the 3000ms readiness window
        setTimeout(() => proc.crash(1, 'ERROR: Could not open video stream'), 5);
      },
    );

    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });

    await engine.start();
    await engine.pollDevicesOnce();

    const dockPromise = engine.startDock();

    // Advance virtual clock through wake (1000ms), VD settle (1000ms), top stagger (1000ms)
    for (let step = 0; step < 6 && !bottomSpawned; step += 1) {
      await Promise.resolve();
      clock.advanceBy(1_000);
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(bottomSpawned).toBe(true);

    // Advance 100ms while bottom crashes before 3000ms window finishes
    clock.advanceBy(100);
    const finalSnap = await dockPromise;

    expect(finalSnap.state).toBe('Error');
    if (finalSnap.state === 'Error') {
      expect(finalSnap.error.code).toBe('SCRCPY_LAUNCH_FAILED');
    }

    // Surviving Top process (PID 1001) must be terminated
    const topProc = runner.spawned[0]!;
    expect(topProc.pid).toBe(1001);
    expect(topProc.alive).toBe(false);

    // Android Display 4 + stay_on reset + VD removal must all have run
    const adbArgs = runner.calls
      .filter((c) => c.basename === 'adb.exe')
      .map((c) => c.args.join(' '));
    expect(adbArgs).toContain(`-s ${THOR_SERIAL} shell wm size reset -d 4`);
    expect(adbArgs).toContain(`-s ${THOR_SERIAL} shell wm density reset -d 4`);
    expect(adbArgs).toContain(`-s ${THOR_SERIAL} shell settings put global stay_on_while_plugged_in 0`);
    expect(adbArgs).toContain(`-s ${THOR_SERIAL} shell input keyevent 223`);

    const vdArgs = runner.calls
      .filter((c) => c.basename === 'virtualdesktop11-24h2.exe')
      .map((c) => c.args.join(' '));
    expect(vdArgs).toContain(removeCommand(runner));

    // Journal cleaned up after rollback
    const rawJournal = await fs.readFile(path.join(DATA_DIR, SESSION_JOURNAL_FILENAME));
    const journal = JSON.parse(rawJournal) as SessionJournal;
    expect(journal.dirty).toBe(false);
    expect(journal.pendingAndroidRestore).toBe(false);
  });

  // Chaos Matrix #23 (Bottom crash + Top crash mid-session)
  it.each(['bottom', 'top'] as const)(
    'tears down sibling stream, resets Android + VD, and surfaces SCRCPY_CRASHED when %s stream crashes mid-session',
    async (crashingRole) => {
      const { fs, clock, runner, displayProvider } = createHarness();

      runner.onExec(
        (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
        () => ({ exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` }),
      );
      runner.onExec(
        (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
        () => ({ exitCode: 0, stdout: DUMPSYS_WITH_DISPLAY_4 }),
      );
      runner.onExec(
        (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
        () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
      );

      const engine = new ThorEngine({
        dataDir: DATA_DIR,
        fs,
        clock,
        runner,
        displayProvider,
        toolResolveOptions: { binDirOverride: BIN_DIR },
        autoStartPolling: false,
      });

      await engine.start();
      await engine.pollDevicesOnce();
      const active = await engine.startDock();
      expect(active.state).toBe('ActiveSession');

      const topProc = runner.spawned[0]!;
      const bottomProc = runner.spawned[1]!;

      // Simulate 60 seconds passing before crash
      clock.advanceBy(60_000);
      const callsBeforeCrash = runner.calls.length;

      if (crashingRole === 'bottom') {
        bottomProc.crash(1, 'ERROR: Surface lost');
      } else {
        topProc.crash(1, 'ERROR: Encoder crashed');
      }

      await vi.waitFor(() => {
        expect(engine.getSnapshot().state).toBe('Error');
      });

      const snap = engine.getSnapshot();
      expect(snap.state).toBe('Error');
      if (snap.state === 'Error') {
        expect(snap.error.code).toBe('SCRCPY_CRASHED');
      }

      // Sibling process must be killed
      expect(topProc.alive).toBe(false);
      expect(bottomProc.alive).toBe(false);

      const postCrashCalls = runner.calls.slice(callsBeforeCrash);
      const adbPost = postCrashCalls
        .filter((c) => c.basename === 'adb.exe')
        .map((c) => c.args.join(' '));
      expect(adbPost).toContain(`-s ${THOR_SERIAL} shell wm size reset -d 4`);
      expect(adbPost).toContain(`-s ${THOR_SERIAL} shell wm density reset -d 4`);
      expect(adbPost).toContain(`-s ${THOR_SERIAL} shell settings put global stay_on_while_plugged_in 0`);
      expect(adbPost).toContain(`-s ${THOR_SERIAL} shell input keyevent 223`);

      const vdPost = postCrashCalls
        .filter((c) => c.basename === 'virtualdesktop11-24h2.exe')
        .map((c) => c.args.join(' '));
      expect(vdPost).toContain('/Switch:0');
      expect(vdPost).toContain(removeCommand(runner));

      // Never uses taskkill /IM
      expect(
        runner.calls.some((c) => c.basename === 'taskkill' && c.args.includes('/IM')),
      ).toBe(false);
    },
  );

  // Chaos Matrix #24 & #25
  it('keeps pendingAndroidRestore=true on USB pull mid-session (#24) and auto-restores on reconnect (#25)', async () => {
    const { fs, clock, runner, displayProvider } = createHarness();
    let usbAttached = true;

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({
        exitCode: 0,
        stdout: usbAttached
          ? `List of devices attached\n${THOR_DEVICE_LINE}\n`
          : 'List of devices attached\n',
      }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({ exitCode: 0, stdout: DUMPSYS_WITH_DISPLAY_4 }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === '-s',
      () => {
        if (!usbAttached) {
          return { exitCode: 1, stderr: `error: device '${THOR_SERIAL}' not found` };
        }
        return { exitCode: 0, stdout: '0\n' };
      },
    );
    runner.onExec(
      (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
      () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
    );

    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });

    await engine.start();
    await engine.pollDevicesOnce();
    const active = await engine.startDock();
    expect(active.state).toBe('ActiveSession');

    // Pull USB mid-session: ADB fails with device not found and both scrcpy streams exit
    usbAttached = false;
    const topProc = runner.spawned[0]!;
    const bottomProc = runner.spawned[1]!;
    topProc.crash(1, 'ERROR: Device disconnected');
    bottomProc.crash(1, 'ERROR: Device disconnected');

    await vi.waitFor(() => {
      expect(engine.getSnapshot().state).toBe('WaitingForDevice');
    });

    const waitingSnap = engine.getSnapshot();
    expect(waitingSnap.state).toBe('WaitingForDevice');
    if (waitingSnap.state === 'WaitingForDevice') {
      expect(waitingSnap.pendingRecovery?.pendingAndroidRestore).toBe(true);
      expect(waitingSnap.pendingRecovery?.dirty).toBe(true);
    }

    // Verify journal persisted pendingAndroidRestore: true while VD was cleaned up
    const midJournal = JSON.parse(
      await fs.readFile(path.join(DATA_DIR, SESSION_JOURNAL_FILENAME)),
    ) as SessionJournal;
    expect(midJournal.dirty).toBe(true);
    expect(midJournal.pendingAndroidRestore).toBe(true);
    expect(midJournal.pendingDesktopCleanup).toBe(false);
    expect(runner.calls.map((c) => c.args[0])).toContain(removeCommand(runner));

    // #25: Reconnect the same Thor serial -> automatic deferred Android restore before Ready
    const callsBeforeReconnect = runner.calls.length;
    usbAttached = true;
    const recoveredSnap = await engine.pollDevicesOnce();

    expect(recoveredSnap.state).toBe('Connecting');
    if (recoveredSnap.state === 'Connecting') {
      expect(recoveredSnap.pendingRecovery).toBeUndefined();
    }

    const reconnectAdbCalls = runner.calls
      .slice(callsBeforeReconnect)
      .filter((c) => c.basename === 'adb.exe')
      .map((c) => c.args.join(' '));
    expect(reconnectAdbCalls).toContain(`-s ${THOR_SERIAL} shell wm size reset -d 4`);
    expect(reconnectAdbCalls).toContain(`-s ${THOR_SERIAL} shell wm density reset -d 4`);
    expect(reconnectAdbCalls).toContain(
      `-s ${THOR_SERIAL} shell settings put global stay_on_while_plugged_in 0`,
    );

    const cleanJournal = JSON.parse(
      await fs.readFile(path.join(DATA_DIR, SESSION_JOURNAL_FILENAME)),
    ) as SessionJournal;
    expect(cleanJournal.dirty).toBe(false);
    expect(cleanJournal.pendingAndroidRestore).toBe(false);
  });

  // Chaos Matrix #26
  it('recovers dirty startup crash journal, kills verified scrcpy PID 4412, and refuses recycled notepad PID 9999', async () => {
    const { fs, clock, runner, displayProvider } = createHarness();

    const dirtyJournal: SessionJournal = {
      schemaVersion: 1,
      sessionId: 'crashed-session-99',
      dirty: true,
      pendingAndroidRestore: true,
      pendingDesktopCleanup: true,
      deviceSerial: THOR_SERIAL,
      bottomDisplayId: 4,
      originalStayOnValue: 0,
      appliedOverrides: { width: 720, height: 1920, density: 200 },
      scrcpyPids: { top: 4412, bottom: 9999 },
      virtualDesktop: { enabled: true, createdName: 'ThorDDD', originalIndex: 2 },
      createdAt: '2026-12-19T11:00:00.000Z',
      updatedAt: '2026-12-19T11:01:00.000Z',
    };
    fs.seedFile(
      path.join(DATA_DIR, SESSION_JOURNAL_FILENAME),
      JSON.stringify(dirtyJournal, null, 2),
    );

    runner.onExec(
      (c) => c.basename === 'tasklist' && c.args.includes('PID eq 4412'),
      () => ({
        exitCode: 0,
        stdout: '"scrcpy.exe","4412","Console","1","45,120 K"\r\n',
      }),
    );
    runner.onExec(
      (c) => c.basename === 'tasklist' && c.args.includes('PID eq 9999'),
      () => ({
        exitCode: 0,
        stdout: '"notepad.exe","9999","Console","1","12,400 K"\r\n',
      }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({ exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` }),
    );

    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });

    await engine.start();

    // PID 4412 (scrcpy.exe) MUST be killed; PID 9999 (notepad.exe) MUST NEVER be killed!
    const taskkillCalls = runner.calls.filter((c) => c.basename === 'taskkill');
    expect(taskkillCalls).toHaveLength(1);
    expect(taskkillCalls[0]?.args).toEqual(['/PID', '4412', '/T', '/F']);
    expect(taskkillCalls.some((c) => c.args.includes('9999'))).toBe(false);
    expect(taskkillCalls.some((c) => c.args.includes('/IM'))).toBe(false);

    // Virtual desktop cleaned up immediately on startup
    const vdCalls = runner.calls
      .filter((c) => c.basename === 'virtualdesktop11-24h2.exe')
      .map((c) => c.args.join(' '));
    expect(vdCalls).toContain('/Switch:2');
    expect(vdCalls).toContain('/Remove:ThorDDD');

    // Next poll detects connected Thor and runs automatic Android restore
    const readySnap = await engine.pollDevicesOnce();
    expect(readySnap.state).toBe('Connecting');
    expect(engine.getLastRecoveryNotice()?.kind).toBe('restored-after-crash');

    const adbCalls = runner.calls
      .filter((c) => c.basename === 'adb.exe')
      .map((c) => c.args.join(' '));
    expect(adbCalls).toContain(`-s ${THOR_SERIAL} shell wm size reset -d 4`);
    expect(adbCalls).toContain(`-s ${THOR_SERIAL} shell wm density reset -d 4`);
    expect(adbCalls).toContain(
      `-s ${THOR_SERIAL} shell settings put global stay_on_while_plugged_in 0`,
    );

    const finalJournal = JSON.parse(
      await fs.readFile(path.join(DATA_DIR, SESSION_JOURNAL_FILENAME)),
    ) as SessionJournal;
    expect(finalJournal.dirty).toBe(false);
    expect(finalJournal.pendingAndroidRestore).toBe(false);
    expect(finalJournal.pendingDesktopCleanup).toBe(false);
  });

  it('restores the journaled Thor after a crash while a different connected device stays selected', async () => {
    const { fs, clock, runner, displayProvider } = createHarness();
    const otherSerial = 'THOR2026B02';

    const dirtyJournal: SessionJournal = {
      schemaVersion: 1,
      sessionId: 'crashed-session-two-devices',
      dirty: true,
      pendingAndroidRestore: true,
      pendingDesktopCleanup: false,
      deviceSerial: THOR_SERIAL,
      bottomDisplayId: 4,
      originalStayOnValue: 0,
      appliedOverrides: { width: 720, height: 1920, density: 200 },
      scrcpyPids: {},
      virtualDesktop: { enabled: false },
      createdAt: '2026-12-19T11:00:00.000Z',
      updatedAt: '2026-12-19T11:01:00.000Z',
    };
    fs.seedFile(
      path.join(DATA_DIR, SESSION_JOURNAL_FILENAME),
      JSON.stringify(dirtyJournal, null, 2),
    );

    // adb lists the other Thor first, so it is the device the engine selects.
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({
        exitCode: 0,
        stdout:
          'List of devices attached\n' +
          `${otherSerial} device product:ayn_thor model:Ayn_Thor device:thor transport_id:2\n` +
          `${THOR_DEVICE_LINE}\n`,
      }),
    );

    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });

    await engine.start();
    const ready = await engine.pollDevicesOnce();

    const adbCalls = runner.calls
      .filter((c) => c.basename === 'adb.exe')
      .map((c) => c.args.join(' '));
    expect(adbCalls).toContain(`-s ${THOR_SERIAL} shell wm size reset -d 4`);
    expect(adbCalls).toContain(`-s ${THOR_SERIAL} shell wm density reset -d 4`);
    expect(adbCalls).toContain(
      `-s ${THOR_SERIAL} shell settings put global stay_on_while_plugged_in 0`,
    );
    expect(adbCalls.filter((args) => args.startsWith(`-s ${otherSerial} `))).toEqual([]);

    // The restore unlocks Start without moving the selection off the other device.
    expect(ready).toMatchObject({ state: 'Connecting', device: { serial: otherSerial } });
    expect(ready).not.toHaveProperty('pendingRecovery');
    expect(engine.getLastRecoveryNotice()?.kind).toBe('restored-after-crash');

    const finalJournal = JSON.parse(
      await fs.readFile(path.join(DATA_DIR, SESSION_JOURNAL_FILENAME)),
    ) as SessionJournal;
    expect(finalJournal.dirty).toBe(false);
    expect(finalJournal.pendingAndroidRestore).toBe(false);
  });

  // Chaos Matrix #27
  it('degrades gracefully when VirtualDesktop11-24H2.exe fails with COMException and skips /Remove on teardown', async () => {
    const { fs, clock, runner, displayProvider } = createHarness();

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({ exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({ exitCode: 0, stdout: DUMPSYS_WITH_DISPLAY_4 }),
    );
    runner.onExec(
      (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
      () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
    );
    runner.onExec(
      (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/New',
      () => ({
        exitCode: 1,
        stderr: 'System.Runtime.InteropServices.COMException: Interface not registered',
      }),
    );

    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });

    await engine.start();
    await engine.pollDevicesOnce();
    const active = await engine.startDock();

    expect(active.state).toBe('ActiveSession');
    if (active.state === 'ActiveSession') {
      expect(active.session.virtualDesktopActive).toBe(false);
    }

    const warnings = engine.getLogs('warn');
    expect(warnings.some((w) => w.scope === 'vd' && w.message.includes('VD_UNAVAILABLE'))).toBe(
      true,
    );

    await engine.stopSession('user-stop');
    const vdRemoveCalls = runner.calls.filter(
      (c) =>
        c.basename === 'virtualdesktop11-24h2.exe' &&
        c.args.some((arg) => arg.startsWith('/Remove')),
    );
    expect(vdRemoveCalls).toHaveLength(0);
  });

  // Chaos Matrix #28
  it('returns to the original desktop and removes only the desktop it named', async () => {
    const { fs, clock, runner, displayProvider } = createHarness();

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({ exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({ exitCode: 0, stdout: DUMPSYS_WITH_DISPLAY_4 }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('get'),
      () => ({ exitCode: 0, stdout: '2\n' }),
    );
    runner.onExec(
      (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
      () => ({ exitCode: 1, stdout: "Current desktop: 'Work' (desktop number 1)\n" }),
    );

    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });

    await engine.start();
    await engine.pollDevicesOnce();
    const active = await engine.startDock();
    expect(active.state).toBe('ActiveSession');

    const callsBeforeStop = runner.calls.length;
    await engine.stopSession('user-stop');

    const postStopCalls = runner.calls.slice(callsBeforeStop);
    const vdCalls = postStopCalls
      .filter((c) => c.basename === 'virtualdesktop11-24h2.exe')
      .map((c) => c.args);

    expect(vdCalls).toEqual([['/Switch:1'], [removeCommand(runner)]]);
    expect(
      runner.calls.some(
        (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args.includes('/r'),
      ),
    ).toBe(false);

    // Also verifies original stay_on_while_plugged_in (2) is restored cleanly
    const adbPost = postStopCalls
      .filter((c) => c.basename === 'adb.exe')
      .map((c) => c.args.join(' '));
    expect(adbPost).toContain(
      `-s ${THOR_SERIAL} shell settings put global stay_on_while_plugged_in 2`,
    );
  });

  it('does not report an Emergency Restore as done when no device took it', async () => {
    const { fs, clock, runner, displayProvider } = createHarness();
    let attached = `${THOR_DEVICE_LINE}\n`;
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({ exitCode: 0, stdout: `List of devices attached\n${attached}` }),
    );
    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });
    await engine.start();

    await engine.emergencyRestore();
    expect(engine.getLastRecoveryNotice()?.kind).toBe('emergency-restored');

    // The earlier success must not stand in for this attempt.
    attached = '';
    await engine.emergencyRestore();
    expect(engine.getLastRecoveryNotice()).toBeNull();
    expect(engine.getLogs('warn').at(-1)?.message).toContain('No authorized Ayn Thor found');
  });

  it('supports one-click Emergency Restore and clean shutdown teardown', async () => {
    const { fs, clock, runner, displayProvider } = createHarness();

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({ exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({ exitCode: 0, stdout: DUMPSYS_WITH_DISPLAY_4 }),
    );
    runner.onExec(
      (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
      () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
    );

    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });

    await engine.start();
    await engine.pollDevicesOnce();

    const restored = await engine.emergencyRestore();
    expect(restored.state).toBe('Connecting');
    expect(engine.getLastRecoveryNotice()?.kind).toBe('emergency-restored');

    const adbArgs = runner.calls
      .filter((c) => c.basename === 'adb.exe')
      .map((c) => c.args.join(' '));
    expect(adbArgs).toContain(`-s ${THOR_SERIAL} shell wm size reset -d 4`);
    expect(adbArgs).toContain(`-s ${THOR_SERIAL} shell wm density reset -d 4`);
    expect(adbArgs).toContain(
      `-s ${THOR_SERIAL} shell settings put global stay_on_while_plugged_in 0`,
    );
    expect(adbArgs).toContain(`-s ${THOR_SERIAL} shell input keyevent 223`);

    // Dock and verify shutdown tears down cleanly with zero live child processes
    await engine.startDock();
    expect(engine.getSnapshot().state).toBe('ActiveSession');
    await engine.shutdown();
    expect(runner.spawned.every((p) => !p.alive)).toBe(true);
  });

  it('keeps the bundled-tools error after Emergency Restore runs with scrcpy.exe missing', async () => {
    const { clock, runner, displayProvider } = createHarness();
    const fs = new InMemoryFileSystem();
    fs.seedValidToolBinDir(BIN_DIR, { omit: ['scrcpy.exe'] });

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({ exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` }),
    );

    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });

    expect(await engine.start()).toMatchObject({
      state: 'Error',
      error: { code: 'TOOLS_MISSING' },
    });

    const restored = await engine.emergencyRestore();

    // adb.exe is intact, so the Thor is still reset.
    expect(runner.calls.some((c) => c.basename === 'scrcpy.exe')).toBe(false);
    expect(runner.calls.map((c) => c.args.join(' '))).toContain(
      `-s ${THOR_SERIAL} shell wm size reset -d 4`,
    );
    // Start needs scrcpy.exe, so the engine must not report a ready device.
    expect(restored).toMatchObject({
      state: 'Error',
      error: { code: 'TOOLS_MISSING' },
      toolHealth: { ok: false },
    });
  });

  it('escalates to verified taskkill /PID after SIGTERM timeout while leaving unrelated scrcpy PIDs untouched', async () => {
    const { fs, clock, runner, displayProvider } = createHarness();

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({ exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({ exitCode: 0, stdout: DUMPSYS_WITH_DISPLAY_4 }),
    );
    runner.onExec(
      (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
      () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
    );

    // Top scrcpy (PID 1001) ignores SIGTERM and must be force-killed after PID verification
    runner.onSpawn(
      (c) => c.basename === 'scrcpy.exe' && c.args.includes('--display-id=0'),
      (_call, proc) => {
        proc.ignoreSigterm = true;
      },
    );
    runner.onExec(
      (c) => c.basename === 'tasklist' && c.args.includes('PID eq 1001'),
      () => ({
        exitCode: 0,
        stdout: '"scrcpy.exe","1001","Console","1","40,000 K"\r\n',
      }),
    );
    runner.onExec(
      (c) => c.basename === 'taskkill' && c.args.includes('1001'),
      () => {
        runner.spawned[0]?.crash(1);
        return { exitCode: 0 };
      },
    );

    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });

    await engine.start();
    await engine.pollDevicesOnce();
    await engine.startDock();
    expect(engine.getSnapshot().state).toBe('ActiveSession');

    const snap = await engine.stopSession('user-stop');
    expect(snap.state).toBe('Connecting');

    const taskkillCalls = runner.calls.filter((c) => c.basename === 'taskkill');
    expect(taskkillCalls).toHaveLength(1);
    expect(taskkillCalls[0]?.args).toEqual(['/PID', '1001', '/T', '/F']);
    // Unrelated scrcpy instances (e.g. PID 8888) are never killed via /IM
    expect(taskkillCalls.some((c) => c.args.includes('/IM'))).toBe(false);
    expect(taskkillCalls.some((c) => c.args.includes('8888'))).toBe(false);
  });

  it('handles clean user window close (exit 0) without entering Error and suppresses auto-dock bounce', async () => {
    const { fs, clock, runner, displayProvider } = createHarness();

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({ exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({ exitCode: 0, stdout: DUMPSYS_WITH_DISPLAY_4 }),
    );
    runner.onExec(
      (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
      () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
    );

    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });

    await engine.start();
    await engine.updateSettings({ general: { autoDockOnConnect: true } });
    await engine.pollDevicesOnce();
    expect(engine.getSnapshot().state).toBe('ActiveSession');

    // User closes top scrcpy window cleanly
    runner.spawned[0]!.closeCleanly();

    await vi.waitFor(() => {
      expect(engine.getSnapshot().state).toBe('Connecting');
    });

    // Sibling bottom window is closed and polling does NOT re-dock immediately
    expect(runner.spawned[1]!.alive).toBe(false);
    expect((await engine.pollDevicesOnce()).state).toBe('Connecting');
  });

  it('aborts mid-dock cleanly on cancel and rolls back partial mutations on DISPLAY_OVERRIDE_FAILED', async () => {
    const { fs, clock, runner, displayProvider } = createHarness();

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({ exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({ exitCode: 0, stdout: DUMPSYS_WITH_DISPLAY_4 }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('720x1920'),
      () => ({ exitCode: 1, stderr: 'Error: Display 4 unavailable' }),
    );

    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });

    await engine.start();
    await engine.pollDevicesOnce();
    const failed = await engine.startDock();

    expect(failed.state).toBe('Error');
    if (failed.state === 'Error') {
      expect(failed.error.code).toBe('DISPLAY_OVERRIDE_FAILED');
    }

    // Dismissing error returns cleanly to Connecting since tools are healthy
    const dismissed = await engine.dismissError();
    expect(dismissed.state).toBe('Connecting');
  });

  it('transitions to Error(ADB_SERVER_FAILED) on fatal ADB poll failure and recovers via recheckTools()', async () => {
    const { fs, clock, runner, displayProvider } = createHarness();
    let adbBroken = true;

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () =>
        adbBroken
          ? { exitCode: 1, stderr: 'adb server version mismatch; cannot bind tcp:5037' }
          : { exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` },
    );

    const engine = new ThorEngine({
      dataDir: DATA_DIR,
      fs,
      clock,
      runner,
      displayProvider,
      toolResolveOptions: { binDirOverride: BIN_DIR },
      autoStartPolling: false,
    });

    await engine.start();
    const errSnap = await engine.pollDevicesOnce();
    expect(errSnap.state).toBe('Error');
    if (errSnap.state === 'Error') {
      expect(errSnap.error.code).toBe('ADB_SERVER_FAILED');
    }

    adbBroken = false;
    await engine.recheckTools();
    const readySnap = await engine.pollDevicesOnce();
    expect(readySnap.state).toBe('Connecting');
  });

  it('does not trigger unhandled SleepAbortedError when scrcpy exits early during waitForStability and still propagates parent abort', async () => {
    const clock = new FakeClock({ instantSleep: false });
    const runner = new FakeCommandRunner();
    const tools: BundledToolPaths = {
      binDir: BIN_DIR,
      adbPath: path.join(BIN_DIR, 'adb.exe'),
      scrcpyPath: path.join(BIN_DIR, 'scrcpy.exe'),
      scrcpyServerPath: path.join(BIN_DIR, 'scrcpy-server'),
      virtualDesktopPath: path.join(BIN_DIR, 'VirtualDesktop11-24H2.exe'),
    };
    const supervisor = new ScrcpySupervisor({ runner, tools, clock });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const top = supervisor.spawnScreen('top', ['--display-id=0']);
      const stabilityPromise = supervisor.waitForStability([top], 3_000);

      // Crash scrcpy while waitForStability is actively sleeping
      runner.spawned[0]!.crash(1, 'ERROR: stream terminated early');
      const result = await stabilityPromise;
      // Flush macrotask/microtask queues so any unhandled rejection fires
      await new Promise((r) => setTimeout(r, 10));

      expect(result.ok).toBe(false);
      expect(result.exitedRole).toBe('top');
      expect(result.exitCode).toBe(1);
      expect(unhandled).toHaveLength(0);

      // Parent AbortSignal abort must still reject cleanly with SleepAbortedError
      const bottom = supervisor.spawnScreen('bottom', ['--display-id=4']);
      const parentAbort = new AbortController();
      const abortWait = supervisor.waitForStability([bottom], 3_000, parentAbort.signal);
      parentAbort.abort();
      await expect(abortWait).rejects.toBeInstanceOf(SleepAbortedError);

      // Already-aborted parent AbortSignal must reject immediately with SleepAbortedError
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        supervisor.waitForStability([bottom], 3_000, preAborted.signal),
      ).rejects.toBeInstanceOf(SleepAbortedError);
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('re-checks live state and shutdown after listDevices() so mid-poll startDock/stopSession/emergencyRestore/shutdown never throw InvalidTransitionError or auto-dock', async () => {
    // Case A: Mid-poll startDock() while listDevices() fails with AdbServerError
    {
      const { fs, clock, runner, displayProvider } = createHarness();
      let pollCount = 0;
      let releaseSecondPoll!: () => void;
      const secondPollGate = new Promise<void>((resolve) => {
        releaseSecondPoll = resolve;
      });

      runner.onExec(
        (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
        async () => {
          pollCount += 1;
          if (pollCount === 1) {
            return { exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` };
          }
          await secondPollGate;
          return { exitCode: 1, stderr: 'adb server version mismatch; cannot bind tcp:5037' };
        },
      );
      runner.onExec(
        (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
        () => ({ exitCode: 0, stdout: DUMPSYS_WITH_DISPLAY_4 }),
      );
      runner.onExec(
        (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
        () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
      );

      const engine = new ThorEngine({
        dataDir: DATA_DIR,
        fs,
        clock,
        runner,
        displayProvider,
        toolResolveOptions: { binDirOverride: BIN_DIR },
        autoStartPolling: false,
      });

      await engine.start();
      await engine.pollDevicesOnce();
      expect(engine.getSnapshot().state).toBe('Connecting');

      const inFlightPoll = engine.pollDevicesOnce();
      const dockPromise = engine.startDock();
      expect(engine.getSnapshot().state).toBe('Docking');

      // Release failing ADB poll while engine is Docking -> must NOT throw InvalidTransitionError
      releaseSecondPoll();
      const pollSnap = await inFlightPoll;
      expect(pollSnap.state === 'Docking' || pollSnap.state === 'ActiveSession').toBe(true);
      await dockPromise;
      await engine.shutdown();
    }

    // Case B: Mid-poll shutdown() with autoDockOnConnect=true must never launch startDock()
    {
      const { fs, clock, runner, displayProvider } = createHarness();
      let releasePoll!: () => void;
      const pollGate = new Promise<void>((resolve) => {
        releasePoll = resolve;
      });

      runner.onExec(
        (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
        async () => {
          await pollGate;
          return { exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` };
        },
      );

      const engine = new ThorEngine({
        dataDir: DATA_DIR,
        fs,
        clock,
        runner,
        displayProvider,
        toolResolveOptions: { binDirOverride: BIN_DIR },
        autoStartPolling: false,
      });

      await engine.start();
      await engine.updateSettings({ general: { autoDockOnConnect: true } });

      const inFlightPoll = engine.pollDevicesOnce();
      await engine.shutdown();
      releasePoll();

      const snap = await inFlightPoll;
      expect(snap.state).toBe('WaitingForDevice');
      expect(runner.spawned).toHaveLength(0);
    }

    // Case C: Mid-poll emergencyRestore() transitions to CleaningUp while poll succeeds
    {
      const { fs, clock, runner, displayProvider } = createHarness();
      let releasePoll!: () => void;
      const pollGate = new Promise<void>((resolve) => {
        releasePoll = resolve;
      });
      let releaseRestore!: () => void;
      const restoreGate = new Promise<void>((resolve) => {
        releaseRestore = resolve;
      });

      runner.onExecOnce(
        (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
        async () => {
          await pollGate;
          return {
            exitCode: 0,
            stdout: `List of devices attached\n${THOR_SERIAL} unauthorized usb:1-2 transport_id:1\n`,
          };
        },
      );
      runner.onExec(
        (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
        async () => {
          await restoreGate;
          return { exitCode: 0, stdout: 'List of devices attached\n' };
        },
      );

      const engine = new ThorEngine({
        dataDir: DATA_DIR,
        fs,
        clock,
        runner,
        displayProvider,
        toolResolveOptions: { binDirOverride: BIN_DIR },
        autoStartPolling: false,
      });

      await engine.start();
      const inFlightPoll = engine.pollDevicesOnce();
      const restorePromise = engine.emergencyRestore();
      expect(engine.getSnapshot().state).toBe('CleaningUp');

      releasePoll();
      const pollSnap = await inFlightPoll;
      expect(pollSnap.state).toBe('CleaningUp');

      releaseRestore();
      await restorePromise;
    }
  });

  it('waits (bounded) for active docking unwind in stopSession() before cleanup and skips post-cleanup adb.listDevices() on shutdown', async () => {
    // Part 1: stopSession() during Docking waits for in-flight VD step to unwind before running cleanup
    {
      const { fs, clock, runner, displayProvider } = createHarness({ instantSleep: false });
      const events: string[] = [];
      let releaseVdCreate!: () => void;
      const vdCreateGate = new Promise<void>((resolve) => {
        releaseVdCreate = resolve;
      });
      let vdCreateStarted = false;

      runner.onExec(
        (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
        () => ({ exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` }),
      );
      runner.onExec(
        (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
        () => ({ exitCode: 0, stdout: DUMPSYS_WITH_DISPLAY_4 }),
      );
      runner.onExec(
        (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
        () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
      );
      runner.onExec(
        (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/New',
        async () => {
          vdCreateStarted = true;
          events.push('vd-create-start');
          await vdCreateGate;
          events.push('vd-create-finish');
          return { exitCode: 0, stdout: 'Created desktop ThorDDD\n' };
        },
      );
      runner.onExec(
        (c) => c.basename === 'virtualdesktop11-24h2.exe' && !!c.args[0]?.startsWith('/Remove:'),
        () => {
          events.push('vd-remove');
          return { exitCode: 0 };
        },
      );

      const engine = new ThorEngine({
        dataDir: DATA_DIR,
        fs,
        clock,
        runner,
        displayProvider,
        toolResolveOptions: { binDirOverride: BIN_DIR },
        autoStartPolling: false,
      });

      await engine.start();
      await engine.pollDevicesOnce();

      const dockPromise = engine.startDock();
      // Advance wake settle (1000ms) so dock reaches VD creation
      for (let i = 0; i < 6 && !vdCreateStarted; i += 1) {
        await Promise.resolve();
        clock.advanceBy(1_000);
        await new Promise((r) => setTimeout(r, 2));
      }
      expect(vdCreateStarted).toBe(true);
      expect(engine.getSnapshot().state).toBe('Docking');

      const stopPromise = engine.stopSession('user-stop');
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 5));

      // Cleanup must NOT have started VD removal while vdCreate is still unwinding
      expect(events).toEqual(['vd-create-start']);

      releaseVdCreate();
      const [_, stopSnap] = await Promise.all([dockPromise, stopPromise]);
      expect(stopSnap.state).toBe('Connecting');
      expect(events).toEqual(['vd-create-start', 'vd-create-finish', 'vd-remove']);
    }

    // Part 1b: stopSession() unwind wait is bounded if docking hangs indefinitely
    {
      const { fs, clock, runner, displayProvider } = createHarness({ instantSleep: false });
      let vdCreateStarted = false;

      runner.onExec(
        (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
        () => ({ exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` }),
      );
      runner.onExec(
        (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
        () => ({ exitCode: 0, stdout: DUMPSYS_WITH_DISPLAY_4 }),
      );
      runner.onExec(
        (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
        () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
      );
      runner.onExec(
        (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/New',
        () => {
          vdCreateStarted = true;
          return new Promise(() => {}); // Hung step that never resolves
        },
      );

      const engine = new ThorEngine({
        dataDir: DATA_DIR,
        fs,
        clock,
        runner,
        displayProvider,
        toolResolveOptions: { binDirOverride: BIN_DIR },
        autoStartPolling: false,
      });

      await engine.start();
      await engine.pollDevicesOnce();
      void engine.startDock();

      for (let i = 0; i < 6 && !vdCreateStarted; i += 1) {
        await Promise.resolve();
        clock.advanceBy(1_000);
        await new Promise((r) => setTimeout(r, 2));
      }
      expect(vdCreateStarted).toBe(true);

      const stopPromise = engine.stopSession('user-stop');
      await Promise.resolve();
      // Advance virtual clock past bounded unwind wait so stopSession proceeds to cleanup
      clock.advanceBy(3_000);
      const stopSnap = await stopPromise;
      expect(stopSnap.state).toBe('Connecting');
    }

    // Part 2: shutdown() skips post-cleanup adb.listDevices()
    {
      const { fs, clock, runner, displayProvider } = createHarness();
      runner.onExec(
        (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
        () => ({ exitCode: 0, stdout: `List of devices attached\n${THOR_DEVICE_LINE}\n` }),
      );
      runner.onExec(
        (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
        () => ({ exitCode: 0, stdout: DUMPSYS_WITH_DISPLAY_4 }),
      );
      runner.onExec(
        (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
        () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
      );

      const engine = new ThorEngine({
        dataDir: DATA_DIR,
        fs,
        clock,
        runner,
        displayProvider,
        toolResolveOptions: { binDirOverride: BIN_DIR },
        autoStartPolling: false,
      });

      await engine.start();
      await engine.pollDevicesOnce();
      await engine.startDock();
      expect(engine.getSnapshot().state).toBe('ActiveSession');

      const devicesCallsBeforeShutdown = runner.calls.filter(
        (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      ).length;

      await engine.shutdown();

      const devicesCallsAfterShutdown = runner.calls.filter(
        (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      ).length;
      expect(devicesCallsAfterShutdown).toBe(devicesCallsBeforeShutdown);
    }
  });

  it('bounds LineRingBuffer remainder on CR-only progress streams and delimiter-less chunks', () => {
    const ring = new LineRingBuffer(4);
    for (let i = 1; i <= 500; i += 1) {
      ring.pushChunk(`progress ${i}%\r`);
    }

    expect(ring.getLines()).toEqual([
      'progress 497%',
      'progress 498%',
      'progress 499%',
      'progress 500%',
    ]);
    expect(ring.getText().length).toBeLessThan(200);

    // Split CRLF across chunk boundary must not insert blank lines or drop text
    const crlfRing = new LineRingBuffer(4);
    crlfRing.pushChunk('first\r');
    crlfRing.pushChunk('\nsecond\r\nthird');
    expect(crlfRing.getLines()).toEqual(['first', 'second', 'third']);

    // Delimiter-less giant stream must stay bounded
    const unboundedRing = new LineRingBuffer(4);
    for (let i = 0; i < 20; i += 1) {
      unboundedRing.pushChunk('x'.repeat(2_000));
    }
    expect(unboundedRing.getText().length).toBeLessThanOrEqual(4_096);
  });
});
