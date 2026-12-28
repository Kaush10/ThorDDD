import { describe, expect, it } from 'vitest';
import {
  createCoreError,
  createDefaultSettings,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  InvalidStateInvariantError,
  InvalidTransitionError,
  isTransitionAllowed,
  ThorEngine,
  transitionSnapshot,
  type ActiveSessionContext,
  type DeviceInfo,
  type EngineSnapshot,
  type EngineStateName,
  type ToolHealthReport,
} from '../src/core';

const MOCK_TOOL_HEALTH: ToolHealthReport = {
  ok: true,
  paths: {
    binDir: 'C:\\ThorDDD\\bin',
    adbPath: 'C:\\ThorDDD\\bin\\adb.exe',
    scrcpyPath: 'C:\\ThorDDD\\bin\\scrcpy.exe',
    scrcpyServerPath: 'C:\\ThorDDD\\bin\\scrcpy-server',
    virtualDesktopPath: 'C:\\ThorDDD\\bin\\VirtualDesktop11-24H2.exe',
  },
  virtualDesktopAvailable: true,
  missingRequired: [],
  corruptFiles: [],
  warnings: [],
  files: [],
};

const MOCK_THOR: DeviceInfo = {
  serial: 'THOR2026A01',
  status: 'device',
  product: 'ayn_thor',
  model: 'Ayn_Thor',
  device: 'thor',
  transportId: '1',
  isLikelyThor: true,
};

const launch = {
  preset: 'maximum-99m' as const,
  presetLabel: 'Maximum 99M',
  stream: createDefaultSettings().stream,
  display: createDefaultSettings().display,
};

function makeSession(overrides?: Partial<ActiveSessionContext>): ActiveSessionContext {
  const topMonitor = {
    id: '1',
    label: 'Primary',
    isPrimary: true,
    scaleFactor: 1,
    dipBounds: { x: 0, y: 0, width: 2560, height: 1440 },
    physicalBounds: { x: 0, y: 0, width: 2560, height: 1440 },
  };
  const bottomMonitor = {
    id: '2',
    label: 'Secondary',
    isPrimary: false,
    scaleFactor: 1,
    dipBounds: { x: 0, y: 1440, width: 1920, height: 1080 },
    physicalBounds: { x: 0, y: 1440, width: 1920, height: 1080 },
  };
  return {
    sessionId: 'session-1',
    device: MOCK_THOR,
    bottomDisplayId: 4,
    startedAtMs: 1_700_000_000_000,
    topPid: 1001,
    bottomPid: 1002,
    topAlive: true,
    bottomAlive: true,
    virtualDesktopActive: true,
    monitorAssignment: {
      mode: 'dual-auto',
      topMonitor,
      bottomMonitor,
      topWindowOrigin: { x: 64, y: 64 },
      bottomWindowOrigin: { x: 64, y: 1504 },
      fullscreen: true,
    },
    ...launch,
    health: {
      top: { warnings: 0, errors: 0 },
      bottom: { warnings: 0, errors: 0 },
      reconnects: 0,
    },
    ...overrides,
  };
}

describe('State Machine & Core Invariants', () => {
  // Chaos Matrix #1
  it('completes valid happy-path lifecycle across all primary states', () => {
    let snap: EngineSnapshot = { state: 'Idle' };

    snap = transitionSnapshot(snap, { type: 'APP_START' });
    expect(snap.state).toBe('CheckingTools');

    snap = transitionSnapshot(snap, { type: 'TOOLS_OK', toolHealth: MOCK_TOOL_HEALTH });
    expect(snap.state).toBe('WaitingForDevice');

    snap = transitionSnapshot(snap, {
      type: 'DEVICE_AUTHORIZED',
      device: MOCK_THOR,
      devices: [MOCK_THOR],
    });
    expect(snap.state).toBe('Connecting');

    snap = transitionSnapshot(snap, { type: 'START_DOCK', launch });
    expect(snap.state).toBe('Docking');

    snap = transitionSnapshot(snap, {
      type: 'DOCK_STEP_PROGRESS',
      step: 'launching-bottom-screen',
      progressPct: 88,
    });
    expect(snap.state).toBe('Docking');
    if (snap.state === 'Docking') {
      expect(snap.step).toBe('launching-bottom-screen');
      expect(snap.progressPct).toBe(88);
    }

    snap = transitionSnapshot(snap, {
      type: 'DOCK_READY',
      session: makeSession(),
      journalDirty: true,
    });
    expect(snap.state).toBe('ActiveSession');

    snap = transitionSnapshot(snap, { type: 'STOP_SESSION', reason: 'user-stop' });
    expect(snap.state).toBe('CleaningUp');

    snap = transitionSnapshot(snap, {
      type: 'CLEANUP_COMPLETE',
      target: { state: 'Connecting', device: MOCK_THOR, devices: [MOCK_THOR] },
    });
    expect(snap.state).toBe('Connecting');
  });

  // Chaos Matrix #2
  it('rejects illegal state jumps explicitly without mutating state', () => {
    const waiting: EngineSnapshot = {
      state: 'WaitingForDevice',
      toolHealth: MOCK_TOOL_HEALTH,
      devices: [],
    };
    expect(() =>
      transitionSnapshot(waiting, {
        type: 'DOCK_READY',
        session: makeSession(),
        journalDirty: true,
      }),
    ).toThrow(InvalidTransitionError);

    const unauthorized: EngineSnapshot = {
      state: 'Unauthorized',
      toolHealth: MOCK_TOOL_HEALTH,
      device: { ...MOCK_THOR, status: 'unauthorized' },
      devices: [{ ...MOCK_THOR, status: 'unauthorized' }],
    };
    expect(() => transitionSnapshot(unauthorized, { type: 'START_DOCK', launch })).toThrow(
      InvalidTransitionError,
    );

    const idle: EngineSnapshot = { state: 'Idle' };
    expect(() => transitionSnapshot(idle, { type: 'START_DOCK', launch })).toThrow(InvalidTransitionError);

    const docking: EngineSnapshot = {
      state: 'Docking',
      launch,
      toolHealth: MOCK_TOOL_HEALTH,
      device: MOCK_THOR,
      devices: [MOCK_THOR],
      step: 'waking-device',
      progressPct: 35,
    };
    expect(() => transitionSnapshot(docking, { type: 'START_DOCK', launch })).toThrow(
      InvalidTransitionError,
    );

    // Dismissing error while tools are broken is also blocked
    const brokenToolsError: EngineSnapshot = {
      state: 'Error',
      toolHealth: { ...MOCK_TOOL_HEALTH, ok: false, missingRequired: ['SDL3.dll'] },
      error: createCoreError('TOOLS_MISSING'),
      previousState: 'CheckingTools',
    };
    expect(() =>
      transitionSnapshot(brokenToolsError, {
        type: 'DISMISS_ERROR',
        target: { state: 'WaitingForDevice', devices: [] },
      }),
    ).toThrow(InvalidStateInvariantError);
  });

  // Chaos Matrix #3
  it('rejects entering ActiveSession without valid PIDs, authorized device, and dirty journal', () => {
    const docking: EngineSnapshot = {
      state: 'Docking',
      launch,
      toolHealth: MOCK_TOOL_HEALTH,
      device: MOCK_THOR,
      devices: [MOCK_THOR],
      step: 'refreshing-input',
      progressPct: 96,
    };

    expect(() =>
      transitionSnapshot(docking, {
        type: 'DOCK_READY',
        session: makeSession({ topPid: 0 }),
        journalDirty: true,
      }),
    ).toThrow(InvalidStateInvariantError);

    expect(() =>
      transitionSnapshot(docking, {
        type: 'DOCK_READY',
        session: makeSession({ bottomPid: -1 }),
        journalDirty: true,
      }),
    ).toThrow(InvalidStateInvariantError);

    expect(() =>
      transitionSnapshot(docking, {
        type: 'DOCK_READY',
        session: makeSession({ device: { ...MOCK_THOR, status: 'unauthorized' } }),
        journalDirty: true,
      }),
    ).toThrow(InvalidStateInvariantError);

    expect(() =>
      transitionSnapshot(docking, {
        type: 'DOCK_READY',
        session: makeSession(),
        journalDirty: false,
      }),
    ).toThrow(InvalidStateInvariantError);
  });

  // Chaos Matrix #4
  it('enforces cleanup re-entrancy lock when stopSession() is fired 5x concurrently', async () => {
    const binDir = 'C:\\ThorDDD\\bin';
    const dataDir = 'C:\\ThorDDD\\AppData';
    const fs = new InMemoryFileSystem();
    fs.seedValidToolBinDir(binDir);
    const clock = new FakeClock({ instantSleep: true });
    const runner = new FakeCommandRunner();

    let wmResetCount = 0;
    let vdRemoveCount = 0;

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({
        exitCode: 0,
        stdout:
          'List of devices attached\nTHOR2026A01 device product:ayn_thor model:Ayn_Thor device:thor transport_id:1\n',
      }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({
        exitCode: 0,
        stdout:
          'DisplayInfo{"Built-in", displayId 0, real 1920 x 1080, density 400, FLAG_DEFAULT_DISPLAY, type INTERNAL}\n' +
          'DisplayInfo{"Lower", displayId 4, real 720 x 1920, density 200, type INTERNAL}\n',
      }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('size') && c.args.includes('reset'),
      async () => {
        wmResetCount += 1;
        await Promise.resolve();
        return { exitCode: 0 };
      },
    );
    runner.onExec(
      (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
      () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
    );
    runner.onExec(
      (c) =>
        c.basename === 'virtualdesktop11-24h2.exe' &&
        c.args.some((a) => a.startsWith('/Remove:')),
      async () => {
        vdRemoveCount += 1;
        await Promise.resolve();
        return { exitCode: 0 };
      },
    );

    const engine = new ThorEngine({
      dataDir,
      fs,
      clock,
      runner,
      displayProvider: new FakeDisplayProvider(),
      toolResolveOptions: { binDirOverride: binDir },
      autoStartPolling: false,
    });

    await engine.start();
    await engine.pollDevicesOnce();
    const active = await engine.startDock();
    expect(active.state).toBe('ActiveSession');

    // Reset counter right before teardown so we count teardown calls exclusively
    wmResetCount = 0;
    vdRemoveCount = 0;

    const results = await Promise.all([
      engine.stopSession('hotkey-stop'),
      engine.stopSession('user-stop'),
      engine.stopSession('user-stop'),
      engine.stopSession('app-quit'),
      engine.stopSession('stream-exited'),
    ]);

    for (const snap of results) {
      expect(snap.state).toBe('Connecting');
    }
    expect(wmResetCount).toBe(1);
    expect(vdRemoveCount).toBe(1);
  });

  // Chaos Matrix #5
  it('enforces auto-dock anti-bounce latch until USB physically disconnects and reconnects', async () => {
    const binDir = 'C:\\ThorDDD\\bin';
    const dataDir = 'C:\\ThorDDD\\AppData';
    const fs = new InMemoryFileSystem();
    fs.seedValidToolBinDir(binDir);
    const clock = new FakeClock({ instantSleep: true });
    const runner = new FakeCommandRunner();

    let deviceConnected = true;

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({
        exitCode: 0,
        stdout: deviceConnected
          ? 'List of devices attached\nTHOR2026A01 device product:ayn_thor model:Ayn_Thor device:thor transport_id:1\n'
          : 'List of devices attached\n',
      }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({
        exitCode: 0,
        stdout:
          'DisplayInfo{"Lower", displayId 4, real 720 x 1920, density 200, type INTERNAL}\n',
      }),
    );
    runner.onExec(
      (c) => c.basename === 'virtualdesktop11-24h2.exe' && c.args[0] === '/GetCurrentDesktop',
      () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
    );

    const engine = new ThorEngine({
      dataDir,
      fs,
      clock,
      runner,
      displayProvider: new FakeDisplayProvider(),
      toolResolveOptions: { binDirOverride: binDir },
      autoStartPolling: false,
    });

    await engine.start();
    await engine.updateSettings({ general: { autoDockOnConnect: true } });

    // First poll auto-docks immediately
    const dockedSnap = await engine.pollDevicesOnce();
    expect(dockedSnap.state).toBe('ActiveSession');

    // User manually stops while Thor stays plugged in
    const stoppedSnap = await engine.stopSession('user-stop');
    expect(stoppedSnap.state).toBe('Connecting');

    // Subsequent polls while still plugged must NOT bounce back into ActiveSession
    const stillReady1 = await engine.pollDevicesOnce();
    expect(stillReady1.state).toBe('Connecting');
    const stillReady2 = await engine.pollDevicesOnce();
    expect(stillReady2.state).toBe('Connecting');

    // Physical unplug clears the anti-bounce latch
    deviceConnected = false;
    const waitingSnap = await engine.pollDevicesOnce();
    expect(waitingSnap.state).toBe('WaitingForDevice');

    // Reconnecting physically triggers auto-dock again
    deviceConnected = true;
    const redockedSnap = await engine.pollDevicesOnce();
    expect(redockedSnap.state).toBe('ActiveSession');

    await engine.shutdown();
  });

  it('guards isTransitionAllowed own keys, bottomDisplayId invariant, and non-finite DOCK_STEP_PROGRESS', () => {
    expect(isTransitionAllowed('UnknownState' as EngineStateName, 'CheckingTools')).toBe(false);
    expect(isTransitionAllowed('constructor' as EngineStateName, 'CheckingTools')).toBe(false);
    expect(isTransitionAllowed('toString' as EngineStateName, 'CheckingTools')).toBe(false);
    expect(isTransitionAllowed('__proto__' as EngineStateName, 'CheckingTools')).toBe(false);
    expect(isTransitionAllowed('Idle', 'CheckingTools')).toBe(true);

    const docking: EngineSnapshot = {
      state: 'Docking',
      launch,
      toolHealth: MOCK_TOOL_HEALTH,
      device: MOCK_THOR,
      devices: [MOCK_THOR],
      step: 'launching-bottom-screen',
      progressPct: 72,
    };

    // Invalid bottomDisplayId values must fail ActiveSession invariant
    for (const badDisplayId of [-1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        transitionSnapshot(docking, {
          type: 'DOCK_READY',
          session: makeSession({ bottomDisplayId: badDisplayId }),
          journalDirty: true,
        }),
      ).toThrow(InvalidStateInvariantError);
    }

    // Valid non-negative integer bottomDisplayId succeeds
    const validZero = transitionSnapshot(docking, {
      type: 'DOCK_READY',
      session: makeSession({ bottomDisplayId: 0 }),
      journalDirty: true,
    });
    expect(validZero.state).toBe('ActiveSession');

    // Non-finite progressPct falls back to current.progressPct instead of emitting NaN
    const afterNaN = transitionSnapshot(docking, {
      type: 'DOCK_STEP_PROGRESS',
      step: 'refreshing-input',
      progressPct: Number.NaN,
    });
    expect(afterNaN.state).toBe('Docking');
    if (afterNaN.state === 'Docking') {
      expect(afterNaN.step).toBe('refreshing-input');
      expect(afterNaN.progressPct).toBe(72);
    }

    const afterInf = transitionSnapshot(docking, {
      type: 'DOCK_STEP_PROGRESS',
      step: 'refreshing-input',
      progressPct: Number.POSITIVE_INFINITY,
    });
    if (afterInf.state === 'Docking') {
      expect(afterInf.progressPct).toBe(72);
    }

    // START_DOCK with NaN progressPct falls back cleanly to 0
    const connecting: EngineSnapshot = {
      state: 'Connecting',
      toolHealth: MOCK_TOOL_HEALTH,
      device: MOCK_THOR,
      devices: [MOCK_THOR],
    };
    const started = transitionSnapshot(connecting, {
      type: 'START_DOCK',
      launch,
      progressPct: Number.NaN,
    });
    expect(started.state).toBe('Docking');
    if (started.state === 'Docking') {
      expect(started.progressPct).toBe(0);
    }
  });
});
