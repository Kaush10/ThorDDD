import { describe, expect, it } from 'vitest';
import {
  buildDualScrcpyArgs,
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
});
