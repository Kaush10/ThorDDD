import { describe, expect, it } from 'vitest';
import {
  classifyToolHealthError,
  createDefaultSettings,
  createRedactor,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  formatDiagnostics,
  InMemoryFileSystem,
  LogBuffer,
  SESSION_JOURNAL_FILENAME,
  saveProfile,
  ThorEngine,
  ToolResolver,
  type DiagnosticsHost,
  type DiagnosticsInput,
} from '../src/core';

const HOST: DiagnosticsHost = {
  appVersion: '1.0.0',
  platform: 'win32',
  release: '10.0.26100',
  arch: 'x64',
  hostname: 'LIVINGROOM-RIG-9000.example.lan',
  usernames: ['jordan', 'Jordan Vale'],
};
const SERIAL = 'fakeserial1';
// Addresses are joined here, so a scan of this public repo for address literals stays clean.
const v4 = (...octets: number[]) => octets.join('.');
const v6 = (...groups: string[]) => groups.join(':');
const WIRELESS = `${v4(192, 0, 2, 44)}:5555`;

const redact = createRedactor({
  serials: [SERIAL, WIRELESS],
  hostnames: [HOST.hostname],
  usernames: HOST.usernames,
});

describe('diagnostics redaction', () => {
  // Each row is text a log line can carry, and the private part that must not survive.
  it.each([
    ['known serial', `Active device ${SERIAL} disconnected over USB`, SERIAL],
    ['serial in another case', 'adb: FAKESERIAL1 offline', 'FAKESERIAL1'],
    ['serial glued to other text', `usb:${SERIAL}_mtp`, SERIAL],
    ['serial after an escaped newline', String.raw`attached\n${SERIAL}\tdevice`, SERIAL],
    ['wireless serial', `Android restore incomplete for ${WIRELESS}: timeout`, v4(192, 0, 2, 44)],
    ['unlisted serial in adb text', "error: device 'FAKESERIAL9' not found", 'FAKESERIAL9'],
    ['unlisted serial in adb devices', 'List\nFAKESERIAL9\tunauthorized', 'FAKESERIAL9'],
    ['unlisted serial in adb devices -l', 'FAKESERIAL9 device product:x model:y', 'FAKESERIAL9'],
    ['unlisted serial in scrcpy list', '--> (usb)  FAKESERIAL9   device  Phone', 'FAKESERIAL9'],
    ['serial argument', 'scrcpy --serial=FAKESERIAL9 --display-id=4', 'FAKESERIAL9'],
    ['adb -s argument', 'adb -s FAKESERIAL9 shell', 'FAKESERIAL9'],
    ['quoted adb argument', 'adb -s "FAKESERIAL9" shell', 'FAKESERIAL9'],
    ['single-quoted adb argument', "adb -s 'FAKESERIAL9' shell", 'FAKESERIAL9'],
    ['serial sharing a known prefix', `--serial=${SERIAL}PRIVATE`, 'PRIVATE'],
    ['quoted adb device', 'error: device "FAKESERIAL9" not found', 'FAKESERIAL9'],
    ['serial from the environment', 'ANDROID_SERIAL=FAKESERIAL9', 'FAKESERIAL9'],
    ['ADB key search path', 'ADB_VENDOR_KEYS=D:\\Private Keys\\adbkey', 'Private Keys'],
    ['serial in nested JSON', String.raw`{\"serial\":\"FAKESERIAL9\"}`, 'FAKESERIAL9'],
    ['mDNS serial', 'adb-FAKESERIAL9-x9Zq1p._adb-tls-connect._tcp', 'FAKESERIAL9'],
    ['Windows home', String.raw`open C:\Users\sam\AppData\Local`, 'sam'],
    ['Windows home, forward slashes', 'file:///C:/Users/sam/x.html', 'sam'],
    ['Windows home, lower case', String.raw`c:\users\sam\x`, 'sam'],
    ['Windows home, escaped twice', String.raw`"C:\\\\Users\\\\sam\\\\x"`, 'sam'],
    ['Windows home, percent encoded', 'C:%5CUsers%5Csam%5Cx', 'sam'],
    ['Windows home on another drive', String.raw`\\?\D:\Users\sam\x`, 'sam'],
    ['home folder with a space', String.raw`C:\Users\Sam Rivera\AppData`, 'Rivera'],
    ['home folder with punctuation', 'file:%2FUsers%2FExample, Second; Third%2Fdata', 'Second'],
    ['home folder with an apostrophe', String.raw`C:\Users\Sam O'Hara\AppData`, 'Hara'],
    ['home folder ending the line', String.raw`cwd C:\Users\Sam Rivera`, 'Rivera'],
    ['this user and a longer folder name', String.raw`C:\Users\Jordan Q Vale\x`, 'Vale'],
    ['Git Bash home', '/c/Users/sam/project', 'sam'],
    ['WSL home', '/mnt/c/Users/sam/project', 'sam'],
    ['macOS home', '/Users/sam/Library/Logs', 'sam'],
    ['Linux home', '/home/sam/.config', 'sam'],
    ['user name outside a path', 'Access denied for JORDAN', 'JORDAN'],
    ['user name joined by an underscore', 'jordan_backup', 'jordan'],
    ['IPv4', `connect ${v4(10, 1, 2, 3)}:5555 refused`, v4(10, 1, 2, 3)],
    ['Tailscale IPv4', `route via ${v4(100, 64, 0, 9)}.`, v4(100, 64, 0, 9)],
    ['Tailscale IPv6', `connect ${v6('fd7a', '115c', 'a1e0', '', 'ab12', '3456')}: refused`, 'fd7a'],
    ['IPv6 in brackets', `[${v6('fe80', '', '1ff', 'fe23', '4567', '890a')}]:5555`, '890a'],
    ['full IPv6', `from ${v6('2001', '0db8', '0', '0', '0', '0', '0', '1')} ok`, '2001'],
    ['mapped IPv4', `${v6('', '', 'ffff')}:${v4(10, 1, 2, 3)}`, v4(10, 1, 2, 3)],
    ['MAC address', 'usb0 aa:bb:cc:dd:ee:ff up', 'aa:bb'],
    ['full host name', 'on livingroom-rig-9000.example.lan now', 'livingroom'],
    ['short host name', 'on LIVINGROOM-RIG-9000 now', 'LIVINGROOM'],
    ['NetBIOS host name', String.raw`LIVINGROOM-RIG-\share`, 'LIVINGROOM'],
    ['host after an escaped newline', String.raw`up\nLIVINGROOM-RIG-9000`, 'LIVINGROOM'],
    ['MagicDNS name', 'ping attic-nas.tail0abc1.ts.net', 'attic'],
    ['mDNS name', 'ping attic-nas.local', 'attic'],
    ['network share', String.raw`copy \\ATTIC-NAS\media`, 'ATTIC'],
    ['network share, escaped', String.raw`{"path":"\\\\ATTIC-NAS\\media"}`, 'ATTIC'],
  ])('removes a %s', (_name, text, secret) => {
    expect(redact(text)).not.toContain(secret);
  });

  it('keeps the text a maintainer needs', () => {
    for (const line of [
      '2026-12-19T12:00:00.000Z INFO [engine] Bundled tools verified (15 files)',
      'Session ended at 09:14:02 after 00:14:32',
      'Discovered secondary display ID 4 via dumpsys',
      'WARN: Could not enable low latency on c2.qti.avc.encoder (std::bad_alloc)',
      'Active device disconnected over USB',
      'scrcpy 4.1 on win32 10.0.26100, 2560x1440 @ (0,-1440)',
      'VirtualDesktop11-24H2.exe /GetCurrentDesktop',
    ])
      expect(redact(line)).toBe(line);
    expect(redact(String.raw`open C:\Users\sam\AppData\ThorDDD\settings.json`)).toBe(
      String.raw`open C:\Users\<user>\AppData\ThorDDD\settings.json`,
    );
    expect(
      redact('win=C:/Users/Alice/AppData mac=/Users/Charlie/Library linux=/home/dana/.config'),
    ).toBe('win=C:/Users/<user>/AppData mac=/Users/<user>/Library linux=/home/<user>/.config');
  });

  it('gives each serial and address one stand-in, so two devices stay distinguishable', () => {
    expect(redact(`${SERIAL} lost, ${WIRELESS} found, ${SERIAL} back`)).toBe(
      '<serial-1> lost, <serial-2> found, <serial-1> back',
    );
    const [a, b] = [v4(10, 9, 8, 7), v4(10, 9, 8, 6)];
    const [first, second] = redact(`${a} to ${b} to ${a}`).split(' to ');
    expect(first).not.toBe(second);
    expect(redact(a)).toBe(first);
  });
});

function reportInput(): DiagnosticsInput {
  const settings = saveProfile(createDefaultSettings(), 'Sam and Alex co-op', 'profile:one');
  settings.display.topMonitorId = '2528732444';
  settings.display.bottomMonitorId = '777000111';
  const device = { serial: SERIAL, status: 'device', model: 'Ayn_Thor', isLikelyThor: true } as const;
  return {
    generatedAt: '2026-12-19T12:00:00.000Z',
    host: HOST,
    toolHealth: null,
    settings,
    snapshot: {
      state: 'Error',
      previousState: 'ActiveSession',
      device,
      error: {
        code: 'SCRCPY_CRASHED',
        title: 'Top screen stream stopped unexpectedly',
        message: '',
        hint: '',
        recoverable: true,
        details: `ERROR: "${SERIAL}" vanished\nC:\\Users\\Jordan Vale\\x`,
      },
    },
    monitors: [
      {
        id: '2528732444',
        label: 'Studio 27',
        isPrimary: true,
        scaleFactor: 1.5,
        dipBounds: { x: 0, y: 0, width: 1707, height: 960 },
        physicalBounds: { x: 0, y: 0, width: 2560, height: 1440 },
      },
    ],
    journal: {
      schemaVersion: 1,
      sessionId: 'b1946ac9-0000-4000-8000-000000000001',
      dirty: true,
      pendingAndroidRestore: true,
      pendingDesktopCleanup: false,
      deviceSerial: 'old-device-77',
      bottomDisplayId: 4,
      originalStayOnValue: 0,
      appliedOverrides: { width: 720, height: 1920, density: 200 },
      scrcpyPids: {},
      virtualDesktop: { enabled: true },
      createdAt: '2026-12-19T11:00:00.000Z',
      updatedAt: '2026-12-19T11:30:00.000Z',
    },
    sessions: [
      {
        sessionId: 'two',
        startedAt: '2026-12-19T10:00:00.000Z',
        durationMs: 872_400,
        preset: 'profile:one',
        presetLabel: 'Sam and Alex co-op',
        outcome: 'Error',
      },
      {
        sessionId: 'one',
        startedAt: '2026-12-18T10:00:00.000Z',
        durationMs: null,
        preset: 'balanced',
        presetLabel: 'Balanced',
        outcome: 'Recovered',
      },
    ],
    logs: [
      {
        id: 1,
        timestamp: '2026-12-19T11:59:00.000Z',
        level: 'warn',
        scope: 'adb',
        message: 'Android restore incomplete for old-device-77',
        meta: { serial: 'unplugged-phone-3', cwd: 'C:\\Users\\Jordan Vale\\AppData', tries: 3 },
      },
    ],
    serials: ['unplugged-phone-3'],
  };
}

describe('diagnostics report', () => {
  it('redacts literal nicknames in errors and metadata without breaking common words', () => {
    const input = reportInput();
    const nickname = 'Jordan [a+b].*';
    input.settings.devices = {
      'away-9': { nickname, preset: null },
      'away-8': { nickname: '(spare?)', preset: null },
      'away-7': { nickname: 'an', preset: null },
      'away-6': { nickname: '.', preset: null },
    };
    if (input.snapshot.state === 'Error')
      input.snapshot.error.details = `USB(spare?)lost: ${nickname} away-9`;
    input.logs = [
      {
        ...input.logs[0]!,
        message: `Android scan: an ${v4(192, 0, 2, 44)}`,
        meta: { details: `${nickname} away-8`, 'away-9': 'USB(spare?)lost' },
      },
    ];
    const report = JSON.parse(formatDiagnostics(input));
    expect(report.state.details).toBe('USB<name>lost: <name> <serial-4>');
    expect(report.logs[0]).toContain('Android scan: <name> <address-1>');
    expect(report.logs[0]).toContain('"<serial-4>":"USB<name>lost"');
    expect(report.logs[0]).toContain('"details":"<name> <serial-5>"');
  });

  it('fits ten sessions and the newest logs even when saved profiles alone exceed the limit', () => {
    const input = reportInput();
    input.settings.profiles = Array.from({ length: 200 }, (_, i) => ({
      ...input.settings.profiles[0]!,
      id: `profile:${i}`,
      name: `Home ${i}`,
    }));
    input.sessions = Array.from({ length: 10 }, (_, i) => ({
      ...input.sessions[0]!,
      sessionId: String(i),
    }));
    const text = formatDiagnostics(input);
    expect(text.length).toBeLessThan(65_536);
    const report = JSON.parse(text);
    expect(report.recentSessions).toHaveLength(10);
    expect(report.logs.at(-1)).toContain('Android restore incomplete');
  });

  it('redacts the cleanup target, device nicknames and profile names echoed in logs', async () => {
    const input = reportInput();
    const fs = new InMemoryFileSystem();
    fs.seedValidToolBinDir('bin');
    input.snapshot = {
      state: 'CleaningUp',
      devices: [],
      deviceSerial: SERIAL,
      reason: 'user-stop',
      step: 'Closing windows',
      toolHealth: await new ToolResolver(fs).verify({ binDirOverride: 'bin' }),
    };
    input.sessions = [{ ...input.sessions[0]!, presetLabel: 'Old favorite' }];
    input.logs = [{ ...input.logs[0]!, message: `${SERIAL} Sam and Alex co-op, Old favorite, away-9, ATTIC handheld` }];
    input.settings.devices = { 'away-9': { nickname: 'Attic Handheld', preset: null } };
    const text = formatDiagnostics(input);
    for (const name of [SERIAL, 'Old favorite', 'Sam and Alex co-op', 'away-9', 'handheld']) {
      expect(text).not.toContain(name);
    }
  });

  it('distinguishes unreadable files from mismatches without publishing the install path', async () => {
    const input = reportInput();
    const fs = new InMemoryFileSystem();
    const binDirOverride = 'D:/Private Build/bin';
    fs.seedValidToolBinDir(binDirOverride, { omit: ['SDL3.dll'] });
    input.toolHealth = await new ToolResolver({
      stat: async (file) => {
        if (file.endsWith('LICENSE.txt')) throw Object.assign(Error(file), { code: 'EPERM' });
        return fs.stat(file);
      },
      computeSha256: async (file) => {
        if (file.endsWith('adb.exe')) throw Object.assign(Error(file), { code: 'EACCES' });
        return fs.computeSha256(file);
      },
    }).verify({ binDirOverride, strictSha256: true });
    const details = classifyToolHealthError(input.toolHealth)!.details!;
    input.logs = [{ ...input.logs[0]!, message: details, meta: { details } }];
    const text = formatDiagnostics(input);
    expect(JSON.parse(text).tools.files).toMatchObject({
      'adb.exe': 'unreadable',
      'LICENSE.txt': 'unreadable',
      'scrcpy.exe': 'mismatch',
      'SDL3.dll': 'missing',
    });
    expect(text).not.toContain('Private Build');
  });

  it('can copy diagnostics with an oversized device key in saved settings', () => {
    const input = reportInput();
    const key = 'DEVICE'.repeat(60_000);
    input.settings.devices[key] = { nickname: null, preset: 'balanced' };
    const text = formatDiagnostics(input);
    expect(text.length).toBeLessThan(65_536);
    expect(JSON.parse(text).settings.savedDevices).toBe(1);
  });

  it('keeps the newest diagnostics within one comment even with long or binary output', () => {
    const input = reportInput();
    const line = input.logs[0]!;
    const binary = Buffer.from([0, 255, 65, 66]).toString();
    const details = 'output '.repeat(20_000);
    if (input.snapshot.state === 'Error') input.snapshot.error.details = details;
    input.logs = [
      ...Array.from({ length: 200 }, () => ({ ...line, message: 'warning '.repeat(100) })),
      { ...line, message: binary, meta: { details } },
      { ...line, message: 'last warning' },
    ];
    const text = formatDiagnostics(input);
    expect(text.length).toBeLessThan(65_536);
    const report = JSON.parse(text);
    expect(report.logs.at(-1)).toContain('last warning');
    expect(report.logs.at(-2)).toContain('omitted');
    expect(report.earlierLogLines + report.logs.length).toBe(input.logs.length);
    expect(text).not.toMatch(/\\u0000|\uFFFD/);
  });

  it('is valid JSON, repeats exactly, and holds no identifier from any section', () => {
    const text = formatDiagnostics(reportInput());
    expect(formatDiagnostics(reportInput())).toBe(text);
    for (const secret of [
      SERIAL,
      'old-device-77',
      'unplugged-phone-3',
      'Jordan',
      'Vale',
      'LIVINGROOM',
      '2528732444',
      '777000111',
      'co-op',
    ])
      expect(text).not.toContain(secret);

    const report = JSON.parse(text);
    expect(report).toMatchObject({
      app: { version: '1.0.0', os: 'win32 10.0.26100', arch: 'x64' },
      state: { name: 'Error', code: 'SCRCPY_CRASHED' },
      devices: [{ serial: '<serial-1>', model: 'Ayn_Thor' }],
      monitors: [{ id: 'monitor-1', label: 'Studio 27' }],
      settings: {
        preset: 'profile:one',
        display: { topMonitorId: 'monitor-1', bottomMonitorId: 'not connected' },
        profiles: [{ id: 'profile:one', stream: { topBitrateMbps: 99 } }],
      },
      journal: { deviceSerial: '<serial-2>', pendingAndroidRestore: true },
    });
    expect(report.recentSessions).toEqual([
      '2026-12-19T10:00:00.000Z Error, 872 s, Saved profile',
      '2026-12-18T10:00:00.000Z Recovered, unknown length, Balanced',
    ]);
    expect(report.logs).toEqual([
      '2026-12-19T11:59:00.000Z WARN [adb] Android restore incomplete for <serial-2> ' +
        String.raw`{"serial":"<serial-3>","cwd":"C:\\Users\\<user>\\AppData","tries":3}`,
    ]);
  });

  it('says which bundled files passed SHA-256, which preset is active, and what it left out', () => {
    const input = reportInput();
    const file = { path: `C:\\Users\\Jordan Vale\\bin`, category: 'dll', required: true, sizeBytes: 9 } as const;
    input.toolHealth = {
      ok: false,
      paths: { binDir: '', adbPath: '', scrcpyPath: '', scrcpyServerPath: '', virtualDesktopPath: '' },
      virtualDesktopAvailable: false,
      missingRequired: ['SDL3.dll'],
      corruptFiles: ['adb.exe'],
      warnings: [],
      files: [
        { ...file, filename: 'adb.exe', exists: true, sha256Match: false },
        { ...file, filename: 'scrcpy.exe', exists: true, sha256Match: true },
        { ...file, filename: 'SDL3.dll', exists: false },
        { ...file, filename: 'LICENSE.txt', exists: true },
      ],
    };
    const [line] = input.logs;
    input.logs = Array.from({ length: 1000 }, (_, i) => ({ ...line!, message: `line ${i}` }));

    const text = formatDiagnostics(input);
    expect(text).not.toMatch(/jordan/i);
    const report = JSON.parse(text);
    expect(report.tools).toMatchObject({
      sha256Verified: '1 of 4',
      files: {
        'adb.exe': 'mismatch',
        'scrcpy.exe': 'match',
        'SDL3.dll': 'missing',
        'LICENSE.txt': 'not checked',
      },
    });
    expect(report.preset).toBe('Saved profile: Top 99 Mbps, bottom 48 Mbps, H.264 at 120 Hz');
    expect(report.earlierLogLines).toBe(800);
    expect(report.logs).toHaveLength(200);
    expect(report.logs.at(-1)).toContain('line 999');
    // GitHub refuses a comment longer than this, and that is where a copied report goes.
    expect(text.length).toBeLessThan(65_536);

    input.settings = createDefaultSettings();
    expect(JSON.parse(formatDiagnostics(input)).preset).toMatch(/^Maximum 99M: /);

    input.settings.display.windowMode = 'windowed';
    input.settings.display.alwaysOnTop = true;
    input.settings.general.startMinimized = true;
    input.settings.stream.turnScreenOff = true;
    input.settings.preset = 'custom';
    const docked = JSON.parse(formatDiagnostics(input));
    expect(docked.preset).toMatch(/^Custom: .* at 120 Hz, handheld screens off$/);
    expect(docked.settings).toMatchObject({
      display: { windowMode: 'windowed', alwaysOnTop: true },
      stream: { turnScreenOff: true },
      general: { startMinimized: true },
    });
  });

  it('collects engine state, the journal on disk and logs, and hides a phone that was unplugged', async () => {
    const fs = new InMemoryFileSystem();
    fs.seedValidToolBinDir('bin');
    fs.seedFile(
      `data/${SESSION_JOURNAL_FILENAME}`,
      JSON.stringify({ ...reportInput().journal, dirty: false, pendingAndroidRestore: false }),
    );
    let attached = 'FAKESERIAL9 device model:Phone\n';
    const runner = new FakeCommandRunner().onExec(
      (c) => c.args[0] === 'devices',
      () => ({ stdout: `List of devices attached\n${attached}` }),
    );
    const logger = new LogBuffer();
    const engine = new ThorEngine({
      logger,
      dataDir: 'data',
      fs,
      runner,
      clock: new FakeClock(),
      displayProvider: new FakeDisplayProvider(),
      toolResolveOptions: { binDirOverride: 'bin' },
      autoStartPolling: false,
    });
    await engine.start();
    await engine.pollDevicesOnce();
    attached = '';
    await engine.pollDevicesOnce();
    logger.warn('adb', 'late reply from FAKESERIAL9');

    const report = JSON.parse(await engine.formatDiagnostics(HOST));
    expect(report.state).toEqual({ name: 'WaitingForDevice' });
    expect(report.tools.ok).toBe(true);
    expect(report.journal).toMatchObject({ dirty: false, deviceSerial: '<serial-1>' });
    expect(report.logs.join('\n')).toContain('Bundled tools verified');
    expect(report.logs.at(-1)).toContain('late reply from <serial-2>');
  });
});
