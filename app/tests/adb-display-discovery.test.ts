import { describe, expect, it } from 'vitest';
import {
  AdbClient,
  AdbSerialRequiredError,
  buildBundledToolPaths,
  createDefaultSettings,
  DisplayDiscoveryService,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  normalizeStayOnRestoreValue,
  parseAdbDevicesOutput,
  ThorEngine,
} from '../src/core';

const REALISTIC_DUMPSYS_DISPLAY_4 = `
DISPLAY MANAGER (dumpsys display)
  Display States: size=3
    Display Id=0
    Display State=ON
    DisplayDeviceInfo{"Built-in Screen": uniqueId="local:4630946446083148420", 1920 x 1080, modeId 1, renderFrameRate 120.0, real 1920 x 1080, density 400, 395.0 x 395.0 dpi, FLAG_DEFAULT_DISPLAY, FLAG_ROTATES_WITH_CONTENT, FLAG_SECURE, type INTERNAL, state ON}

    Display Id=4
    Display State=ON
    DisplayDeviceInfo{"Secondary Built-in Screen": uniqueId="local:4630946446083148421", 1080 x 1240, modeId 2, real 1080 x 1240, density 320, FLAG_SECURE, type INTERNAL, state ON}

    Display Id=9
    Display State=ON
    DisplayDeviceInfo{"scrcpy-virtual": uniqueId="virtual:com.genymobile.scrcpy", 1280 x 720, modeId 3, real 1280 x 720, density 240, type VIRTUAL, state ON}
`;

const SHIFTED_FIRMWARE_DUMPSYS = `
LogicalDisplay{mDisplayId=0}
  mBaseDisplayInfo=DisplayInfo{"Primary OLED", displayId 0, real 1920 x 1080, density 400, flags FLAG_DEFAULT_DISPLAY, type INTERNAL}
LogicalDisplay{mDisplayId=2}
  mBaseDisplayInfo=DisplayInfo{"Lower OLED", displayId 2, real 1080 x 1240, density 320, flags FLAG_SECURE, type INTERNAL}
LogicalDisplay{mDisplayId=5}
  mBaseDisplayInfo=DisplayInfo{"Overlay", displayId 5, real 1280 x 720, density 160, type VIRTUAL}
`;

describe('ADB Client & Display Discovery', () => {
  // Chaos Matrix #12
  it('parses adb devices -l states accurately and ranks Ayn Thor first', () => {
    const raw = [
      '* daemon not running; starting now at tcp:5037',
      '* daemon started successfully',
      'List of devices attached',
      'PIXEL99999     device       product:husky model:Pixel_8_Pro device:husky transport_id:1',
      'OFFLINE001     offline      transport_id:2',
      'UNAUTH0001     unauthorized usb:1-3 transport_id:3',
      'AUTHING001     authorizing  usb:1-4 transport_id:4',
      'THOR2026A01    device       product:ayn_thor model:Ayn_Thor device:thor transport_id:5',
      '',
    ].join('\r\n');

    const devices = parseAdbDevicesOutput(raw);
    expect(devices).toHaveLength(5);

    // Ayn Thor ranked #1
    expect(devices[0]).toMatchObject({
      serial: 'THOR2026A01',
      status: 'device',
      product: 'ayn_thor',
      model: 'Ayn_Thor',
      device: 'thor',
      transportId: '5',
      isLikelyThor: true,
    });

    const bySerial = new Map(devices.map((d) => [d.serial, d]));
    expect(bySerial.get('PIXEL99999')?.status).toBe('device');
    expect(bySerial.get('PIXEL99999')?.isLikelyThor).toBe(false);
    expect(bySerial.get('UNAUTH0001')?.status).toBe('unauthorized');
    expect(bySerial.get('OFFLINE001')?.status).toBe('offline');
    expect(bySerial.get('AUTHING001')?.status).toBe('authorizing');
  });

  // Chaos Matrix #13 (Multi-device disambiguation & Invariant #10)
  it('pins -s <selectedSerial> on every ADB and scrcpy command with two devices attached', async () => {
    const binDir = 'C:\\ThorDDD\\bin';
    const dataDir = 'C:\\ThorDDD\\AppData';
    const fs = new InMemoryFileSystem();
    fs.seedValidToolBinDir(binDir);
    const clock = new FakeClock();
    const runner = new FakeCommandRunner({ clock });

    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args[0] === 'devices',
      () => ({
        exitCode: 0,
        stdout:
          'List of devices attached\n' +
          'PIXEL_DEV_1 device product:husky model:Pixel_8 device:husky transport_id:1\n' +
          'THOR_DEV_2  device product:ayn_thor model:Ayn_Thor device:thor transport_id:2\n',
      }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({ exitCode: 0, stdout: REALISTIC_DUMPSYS_DISPLAY_4 }),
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
    const ready = await engine.pollDevicesOnce();
    expect(ready.state).toBe('Connecting');
    if (ready.state === 'Connecting') {
      expect(ready.device.serial).toBe('THOR_DEV_2');
      expect(ready.devices).toHaveLength(2);
    }

    // Explicitly switch selection to the second device and verify pinning follows selection
    await engine.selectDevice('PIXEL_DEV_1');
    const active = await engine.startDock();
    expect(active.state).toBe('ActiveSession');

    const adbDeviceCalls = runner.calls.filter(
      (c) => c.basename === 'adb.exe' && c.args[0] !== 'devices',
    );
    expect(adbDeviceCalls.length).toBeGreaterThan(0);
    for (const call of adbDeviceCalls) {
      expect(call.args[0]).toBe('-s');
      expect(call.args[1]).toBe('PIXEL_DEV_1');
    }

    const scrcpySpawns = runner.calls.filter(
      (c) => c.kind === 'spawn' && c.basename === 'scrcpy.exe',
    );
    expect(scrcpySpawns).toHaveLength(2);
    for (const spawnCall of scrcpySpawns) {
      expect(spawnCall.args).toContain('--serial=PIXEL_DEV_1');
    }

    await engine.shutdown();
  });

  it('rejects empty serial at AdbClient boundary (Invariant #10)', () => {
    const tools = buildBundledToolPaths('C:\\ThorDDD\\bin');
    const runner = new FakeCommandRunner();
    const adb = new AdbClient({ runner, tools });
    expect(() => adb.execDevice('   ', ['shell', 'wm', 'size'])).toThrow(AdbSerialRequiredError);
  });

  // Chaos Matrix #14
  it('discovers secondary internal display ID 4 from dumpsys display and ignores VIRTUAL displays', async () => {
    const tools = buildBundledToolPaths('C:\\ThorDDD\\bin');
    const runner = new FakeCommandRunner();
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({ exitCode: 0, stdout: REALISTIC_DUMPSYS_DISPLAY_4 }),
    );

    const adb = new AdbClient({ runner, tools });
    const discovery = new DisplayDiscoveryService({ adb, runner, tools });
    const found = await discovery.discoverBottomDisplay('THOR2026A01', createDefaultSettings());

    expect(found.id).toBe(4);
    expect(found.type).toBe('INTERNAL');
    expect(found.source).toBe('dumpsys');
  });

  // Chaos Matrix #15
  it('discovers shifted firmware secondary display ID (Display 2) via dumpsys', async () => {
    const tools = buildBundledToolPaths('C:\\ThorDDD\\bin');
    const runner = new FakeCommandRunner();
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({ exitCode: 0, stdout: SHIFTED_FIRMWARE_DUMPSYS }),
    );

    const adb = new AdbClient({ runner, tools });
    const discovery = new DisplayDiscoveryService({ adb, runner, tools });
    const found = await discovery.discoverBottomDisplay('THOR2026A01', createDefaultSettings());

    expect(found.id).toBe(2);
    expect(found.source).toBe('dumpsys');
  });

  // Chaos Matrix #16
  it('falls back to scrcpy --list-displays when dumpsys display yields garbled output', async () => {
    const tools = buildBundledToolPaths('C:\\ThorDDD\\bin');
    const runner = new FakeCommandRunner();
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({ exitCode: 0, stdout: 'corrupted or empty output' }),
    );
    runner.onExec(
      (c) => c.basename === 'scrcpy.exe' && c.args.includes('--list-displays'),
      () => ({
        exitCode: 0,
        stdout: [
          'List of displays:',
          '    --display-id=0    (1920x1080)',
          '    --display-id=4    (1080x1240)',
        ].join('\n'),
      }),
    );

    const adb = new AdbClient({ runner, tools });
    const discovery = new DisplayDiscoveryService({ adb, runner, tools });
    const found = await discovery.discoverBottomDisplay('THOR2026A01', createDefaultSettings());

    expect(found.id).toBe(4);
    expect(found.source).toBe('scrcpy-list');
    const scrcpyListCall = runner.calls.find((c) => c.basename === 'scrcpy.exe');
    expect(scrcpyListCall?.args).toEqual(['--serial=THOR2026A01', '--list-displays']);
  });

  // Chaos Matrix #17
  it('guarantees deterministic -d 4 fallback when both dumpsys and scrcpy --list-displays fail', async () => {
    const tools = buildBundledToolPaths('C:\\ThorDDD\\bin');
    const runner = new FakeCommandRunner();
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('dumpsys'),
      () => ({ exitCode: 1, stderr: 'dumpsys unavailable' }),
    );
    runner.onExec(
      (c) => c.basename === 'scrcpy.exe' && c.args.includes('--list-displays'),
      () => ({ exitCode: 1, stderr: 'scrcpy list failed' }),
    );

    const adb = new AdbClient({ runner, tools });
    const discovery = new DisplayDiscoveryService({ adb, runner, tools });
    const found = await discovery.discoverBottomDisplay('THOR2026A01', createDefaultSettings());

    expect(found.id).toBe(4);
    expect(found.source).toBe('fallback');
  });

  it('retries display overrides during slow clamshell wake and normalizes stay_on values', async () => {
    const tools = buildBundledToolPaths('C:\\ThorDDD\\bin');
    const clock = new FakeClock({ instantSleep: true });
    const runner = new FakeCommandRunner({ clock });

    let sizeCalls = 0;
    runner.onExec(
      (c) => c.basename === 'adb.exe' && c.args.includes('720x1920'),
      () => {
        sizeCalls += 1;
        if (sizeCalls < 3) {
          return { exitCode: 1, stderr: 'Error: Invalid displayId 4' };
        }
        return { exitCode: 0 };
      },
    );

    const adb = new AdbClient({ runner, tools, clock });
    const result = await adb.applyDisplayOverrides(
      'THOR2026A01',
      4,
      { width: 720, height: 1920, density: 200 },
      { maxAttempts: 5, retryDelayMs: 500 },
    );

    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(3);

    expect(normalizeStayOnRestoreValue('0\n')).toBe(0);
    expect(normalizeStayOnRestoreValue('2\r\n')).toBe(2);
    expect(normalizeStayOnRestoreValue('6')).toBe(6);
    expect(normalizeStayOnRestoreValue('7')).toBe(0);
    expect(normalizeStayOnRestoreValue('null\n')).toBe(0);
    expect(normalizeStayOnRestoreValue('')).toBe(0);
  });
});
