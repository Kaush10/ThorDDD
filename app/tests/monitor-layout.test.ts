import { describe, expect, it } from 'vitest';
import {
  buildDualScrcpyArgs,
  buildScrcpyArgs,
  computeSafeFullscreenOrigin,
  computeSingleWindowedOrigins,
  createDefaultSettings,
  mapDisplaysWithDipConverter,
  resolveMonitorLayout,
  type WindowsMonitorInfo,
} from '../src/core';

describe('Windows Monitor Layout Auto-Detector & scrcpy 4.1 Arg Builder', () => {
  // Chaos Matrix #18
  it('computes dual stacked monitors with mixed DPI (4K 150% top + 1080p 100% bottom)', () => {
    const monitors: WindowsMonitorInfo[] = [
      {
        id: '1',
        label: '4K Top Monitor',
        isPrimary: true,
        scaleFactor: 1.5,
        dipBounds: { x: 0, y: 0, width: 2560, height: 1440 },
        physicalBounds: { x: 0, y: 0, width: 3840, height: 2160 },
      },
      {
        id: '2',
        label: '1080p Bottom Monitor',
        isPrimary: false,
        scaleFactor: 1.0,
        dipBounds: { x: 0, y: 1440, width: 1920, height: 1080 },
        physicalBounds: { x: 0, y: 2160, width: 1920, height: 1080 },
      },
    ];

    const assignment = resolveMonitorLayout(monitors, createDefaultSettings());
    expect(assignment.mode).toBe('dual-auto');
    expect(assignment.fullscreen).toBe(true);
    expect(assignment.topMonitor.id).toBe('1');
    expect(assignment.bottomMonitor.id).toBe('2');
    expect(assignment.topWindowOrigin).toEqual({ x: 64, y: 64 });
    expect(assignment.bottomWindowOrigin).toEqual({ x: 64, y: 2224 });
    expect(assignment.warning).toBeUndefined();
  });

  // Chaos Matrix #19
  it('assigns side-by-side monitors including negative X secondary monitor accurately', () => {
    const monitors: WindowsMonitorInfo[] = [
      {
        id: 'left-sec',
        label: 'Left Secondary',
        isPrimary: false,
        scaleFactor: 1.0,
        dipBounds: { x: -1920, y: 0, width: 1920, height: 1080 },
        physicalBounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      },
      {
        id: 'main',
        label: 'Primary Display',
        isPrimary: true,
        scaleFactor: 1.0,
        dipBounds: { x: 0, y: 0, width: 2560, height: 1440 },
        physicalBounds: { x: 0, y: 0, width: 2560, height: 1440 },
      },
    ];

    const assignment = resolveMonitorLayout(monitors, createDefaultSettings());
    expect(assignment.mode).toBe('dual-auto');
    expect(assignment.fullscreen).toBe(true);
    expect(assignment.topMonitor.id).toBe('main');
    expect(assignment.bottomMonitor.id).toBe('left-sec');
    expect(assignment.topWindowOrigin).toEqual({ x: 64, y: 64 });
    expect(assignment.bottomWindowOrigin).toEqual({ x: -1856, y: 64 });
  });

  // Chaos Matrix #20
  it('falls back cleanly to non-overlapping side-by-side windowed mode on a single monitor', () => {
    const monitors: WindowsMonitorInfo[] = [
      {
        id: 'solo',
        label: 'Laptop Display',
        isPrimary: true,
        scaleFactor: 1.25,
        dipBounds: { x: 0, y: 0, width: 1536, height: 864 },
        physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      },
    ];

    const assignment = resolveMonitorLayout(monitors, createDefaultSettings());
    expect(assignment.mode).toBe('single-windowed');
    expect(assignment.fullscreen).toBe(false);
    expect(assignment.topWindowOrigin).toEqual({ x: 40, y: 40 });
    expect(assignment.bottomWindowOrigin).toEqual({ x: 1056, y: 40 });
    expect(assignment.bottomWindowOrigin.x).toBeGreaterThan(assignment.topWindowOrigin.x);
    expect(assignment.warning).toBe('One monitor detected. Windows will open side by side.');
  });

  it('prefers directly-below monitor in 3-monitor layouts and honors manual legacy BOTTOM_WIN_Y', () => {
    const threeMonitors: WindowsMonitorInfo[] = [
      {
        id: 'primary',
        label: 'Center Top',
        isPrimary: true,
        scaleFactor: 1,
        dipBounds: { x: 0, y: 0, width: 2560, height: 1440 },
        physicalBounds: { x: 0, y: 0, width: 2560, height: 1440 },
      },
      {
        id: 'side',
        label: 'Right Monitor',
        isPrimary: false,
        scaleFactor: 1,
        dipBounds: { x: 2560, y: 0, width: 1920, height: 1080 },
        physicalBounds: { x: 2560, y: 0, width: 1920, height: 1080 },
      },
      {
        id: 'under',
        label: 'Lower Deck',
        isPrimary: false,
        scaleFactor: 1,
        dipBounds: { x: 320, y: 1440, width: 1920, height: 1080 },
        physicalBounds: { x: 320, y: 1440, width: 1920, height: 1080 },
      },
    ];

    const auto3 = resolveMonitorLayout(threeMonitors, createDefaultSettings());
    expect(auto3.topMonitor.id).toBe('primary');
    expect(auto3.bottomMonitor.id).toBe('under');
    expect(auto3.bottomWindowOrigin).toEqual({ x: 384, y: 1504 });

    const manualSettings = createDefaultSettings();
    manualSettings.display.useManualCoordinates = true;
    manualSettings.display.manualBottomWindowY = 1440;
    const manualCoord = resolveMonitorLayout(threeMonitors, manualSettings);
    expect(manualCoord.mode).toBe('dual-manual');
    expect(manualCoord.topWindowOrigin).toEqual({ x: 0, y: 0 });
    expect(manualCoord.bottomWindowOrigin).toEqual({ x: 0, y: 1440 });
    expect(manualCoord.fullscreen).toBe(true);
  });

  it('maps DIP display bounds to physical bounds via injected converter and builds exact scrcpy 4.1 flags', () => {
    const mapped = mapDisplaysWithDipConverter(
      [
        {
          id: 10,
          label: 'OLED 4K',
          scaleFactor: 1.5,
          bounds: { x: 0, y: 0, width: 2560, height: 1440 },
        },
      ],
      10,
      (pt) => ({ x: Math.round(pt.x * 1.5), y: Math.round(pt.y * 1.5) }),
    );
    expect(mapped[0]?.physicalBounds).toEqual({ x: 0, y: 0, width: 3840, height: 2160 });

    const settings = createDefaultSettings();
    const { topArgs, bottomArgs } = buildDualScrcpyArgs({
      serial: 'THOR2026A01',
      bottomDisplayId: 4,
      topWindowOrigin: { x: 64, y: 64 },
      bottomWindowOrigin: { x: 64, y: 2224 },
      fullscreen: true,
      settings,
    });

    expect(topArgs).toEqual([
      '--serial=THOR2026A01',
      '--display-id=0',
      '--window-title=Thor Top Screen',
      '--stay-awake',
      '--gamepad=uhid',
      '--window-x=64',
      '--window-y=64',
      '--fullscreen',
      '--video-bit-rate=99M',
      '--render-driver=direct3d',
      '--video-codec=h264',
      '--video-codec-options=low-latency=1,priority=0,operating-rate=120,bitrate-mode=2,complexity=0,i-frame-interval=10,intra-refresh-period=60',
      '--no-mipmaps',
      '--no-power-on',
      '--no-cleanup',
      '--audio-codec=raw',
      '--background-color=#000000',
    ]);

    expect(bottomArgs).not.toContain('--gamepad=uhid');
    expect(bottomArgs).toContain('--display-id=4');
    expect(bottomArgs).toContain('--no-audio');
    expect(bottomArgs).toContain('--video-bit-rate=48M');
    expect(bottomArgs).toContain('--window-y=2224');
  });

  it('sanitizes non-finite DIP/physical bounds and falls back cleanly on 3+ monitors with duplicate IDs', () => {
    const mapped = mapDisplaysWithDipConverter(
      [
        {
          id: 'dup',
          label: 'Broken Metrics Display',
          scaleFactor: Number.NaN,
          bounds: { x: Number.NaN, y: Number.POSITIVE_INFINITY, width: Number.NaN, height: 1080 },
        },
      ],
      'dup',
      () => ({ x: Number.NaN, y: Number.POSITIVE_INFINITY }),
    );

    expect(mapped).toHaveLength(1);
    expect(Number.isFinite(mapped[0]!.scaleFactor)).toBe(true);
    expect(Number.isFinite(mapped[0]!.dipBounds.x)).toBe(true);
    expect(Number.isFinite(mapped[0]!.dipBounds.y)).toBe(true);
    expect(Number.isFinite(mapped[0]!.dipBounds.width)).toBe(true);
    expect(Number.isFinite(mapped[0]!.physicalBounds.x)).toBe(true);
    expect(Number.isFinite(mapped[0]!.physicalBounds.y)).toBe(true);
    expect(mapped[0]!.physicalBounds.width).toBeGreaterThanOrEqual(1);
    expect(mapped[0]!.physicalBounds.height).toBeGreaterThanOrEqual(1);

    const safeFs = computeSafeFullscreenOrigin({
      x: Number.NaN,
      y: Number.NEGATIVE_INFINITY,
      width: Number.NaN,
      height: Number.POSITIVE_INFINITY,
    });
    expect(Number.isFinite(safeFs.x)).toBe(true);
    expect(Number.isFinite(safeFs.y)).toBe(true);

    const safeWin = computeSingleWindowedOrigins({
      x: Number.NaN,
      y: Number.NaN,
      width: Number.POSITIVE_INFINITY,
      height: Number.NaN,
    });
    expect(Number.isFinite(safeWin.topWindowOrigin.x)).toBe(true);
    expect(Number.isFinite(safeWin.topWindowOrigin.y)).toBe(true);
    expect(Number.isFinite(safeWin.bottomWindowOrigin.x)).toBe(true);
    expect(Number.isFinite(safeWin.bottomWindowOrigin.y)).toBe(true);

    const duplicateMonitors: WindowsMonitorInfo[] = [
      {
        id: 'same-id',
        label: 'Primary',
        isPrimary: true,
        scaleFactor: 1,
        dipBounds: { x: 0, y: 0, width: 1920, height: 1080 },
        physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      },
      {
        id: 'same-id',
        label: 'Clone 2',
        isPrimary: false,
        scaleFactor: 1,
        dipBounds: { x: 1920, y: 0, width: 1920, height: 1080 },
        physicalBounds: { x: 1920, y: 0, width: 1920, height: 1080 },
      },
      {
        id: 'same-id',
        label: 'Clone 3',
        isPrimary: false,
        scaleFactor: 1,
        dipBounds: { x: 0, y: 1080, width: 1920, height: 1080 },
        physicalBounds: { x: 0, y: 1080, width: 1920, height: 1080 },
      },
    ];

    const fallback = resolveMonitorLayout(duplicateMonitors, createDefaultSettings());
    expect(fallback.mode).toBe('single-windowed');
    expect(fallback.fullscreen).toBe(false);
    expect(fallback.topMonitor.id).toBe('same-id');
    expect(fallback.bottomMonitor.id).toBe('same-id');
    expect(Number.isFinite(fallback.topWindowOrigin.x)).toBe(true);
    expect(Number.isFinite(fallback.bottomWindowOrigin.x)).toBe(true);
    expect(fallback.warning).toBeDefined();
  });

  it('rejects flag-injection serials, control chars, whitespace, and invalid numeric scrcpy args', () => {
    const validBase = {
      role: 'top' as const,
      serial: 'THOR2026A01',
      displayId: 0,
      windowOrigin: { x: 64, y: 64 },
      fullscreen: true,
      bitrateMbps: 99,
      videoCodec: 'h264' as const,
      operatingRateFps: 120 as const,
      audioCodec: 'raw' as const,
      gamepadUhid: true,
    };

    for (const badSerial of [
      '',
      '   ',
      ' THOR2026A01',
      'THOR 2026',
      'THOR\n2026',
      'THOR\r2026',
      'THOR\x002026',
      '--fullscreen',
      '-s',
    ]) {
      expect(() => buildScrcpyArgs({ ...validBase, serial: badSerial })).toThrow(
        /Invariant violation/,
      );
    }

    for (const badDisplayId of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => buildScrcpyArgs({ ...validBase, displayId: badDisplayId })).toThrow(
        /display-id/,
      );
    }

    for (const badOrigin of [
      { x: Number.NaN, y: 0 },
      { x: 0, y: Number.POSITIVE_INFINITY },
      { x: Number.NEGATIVE_INFINITY, y: 0 },
    ]) {
      expect(() => buildScrcpyArgs({ ...validBase, windowOrigin: badOrigin })).toThrow(
        /windowOrigin/,
      );
    }

    for (const badBitrate of [Number.NaN, Number.POSITIVE_INFINITY, 0, -12]) {
      expect(() => buildScrcpyArgs({ ...validBase, bitrateMbps: badBitrate })).toThrow(
        /bitrateMbps/,
      );
    }

    // Valid TCP/IP and hyphenated emulator serials remain accepted
    expect(buildScrcpyArgs({ ...validBase, serial: '192.168.1.50:5555' })).toContain(
      '--serial=192.168.1.50:5555',
    );
    expect(buildScrcpyArgs({ ...validBase, serial: 'emulator-5554' })).toContain(
      '--serial=emulator-5554',
    );
  });
});
