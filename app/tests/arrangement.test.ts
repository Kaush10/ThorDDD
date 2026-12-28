import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  createDefaultSettings,
  FakeClock,
  FakeCommandRunner,
  InMemoryFileSystem,
  monitorNearest,
  monitorSide,
  monitorToward,
  moveScreen,
  resolveMonitorLayout,
  ThorEngine,
  type ThorSettings,
  type WindowsMonitorInfo,
} from '../src/core';
import { commands } from '../src/main/commands';
import { Companion } from '../src/renderer/Companion';
import { Preferences } from '../src/renderer/Preferences';
import { fixture, type UI } from '../src/renderer/model';

function monitor(id: string, x: number, y: number, width = 1920, height = 1080): WindowsMonitorInfo {
  const bounds = { x, y, width, height };
  return {
    id,
    label: `Monitor ${id}`,
    isPrimary: x === 0 && y === 0,
    scaleFactor: 1,
    dipBounds: bounds,
    physicalBounds: bounds,
  };
}

const main = monitor('main', 0, 0, 2560, 1440);
const below = monitor('below', 320, 1440);
const right = monitor('right', 2560, 0);
const farRight = monitor('far-right', 4480, 0);
const left = monitor('left', -1080, -240, 1080, 1920);
const desk = [main, below, right, farRight, left];

const arranged = (display: Partial<ThorSettings['display']>): ThorSettings => {
  const settings = createDefaultSettings();
  return { ...settings, display: { ...settings.display, ...display } };
};
const saved = (topMonitorId: string, bottomMonitorId: string) =>
  arranged({ mappingMode: 'manual', topMonitorId, bottomMonitorId });
const pair = (monitors: WindowsMonitorInfo[], settings: ThorSettings) => {
  const { topMonitor, bottomMonitor, fullscreen } = resolveMonitorLayout(monitors, settings);
  return [topMonitor.id, bottomMonitor.id, fullscreen ? 'full screen' : 'windowed'];
};

describe('a saved arrangement with a monitor unplugged', () => {
  it('keeps the screen whose monitor is still there and moves only the other one', () => {
    expect(pair([main, below], saved('right', 'main'))).toEqual(['below', 'main', 'full screen']);
    expect(pair([main, below], saved('below', 'right'))).toEqual(['below', 'main', 'full screen']);
    expect(pair([main, below], saved('right', 'below'))).toEqual(['main', 'below', 'full screen']);
  });

  it('auto-detects when both are gone, and windows both screens on a lone monitor', () => {
    expect(pair([main, below], saved('right', 'left'))).toEqual(['main', 'below', 'full screen']);
    expect(pair([main], saved('below', 'main'))).toEqual(['main', 'main', 'windowed']);
  });
});

describe('moving a screen', () => {
  it('puts it on the chosen monitor from any arrangement, and never stacks the two', () => {
    for (const top of desk)
      for (const bottom of desk)
        for (const target of desk)
          for (const role of ['top', 'bottom'] as const) {
            const before = saved(top.id, bottom.id);
            const move = moveScreen(resolveMonitorLayout(desk, before), role, target);
            const after = resolveMonitorLayout(desk, arranged(move));
            const [moved, other, stayed] =
              role === 'top'
                ? [after.topMonitor, after.bottomMonitor, bottom]
                : [after.bottomMonitor, after.topMonitor, top];
            const traded = role === 'top' ? top : bottom;
            expect(moved.id).toBe(target.id);
            expect(other.id).toBe(stayed.id === target.id ? traded.id : stayed.id);
          }
  });

  it('replaces a fixed window position', () => {
    const fixed = arranged({ useManualCoordinates: true, manualBottomWindowY: 1080 });
    const move = moveScreen(resolveMonitorLayout(desk, fixed), 'bottom', right);
    expect(pair(desk, arranged({ ...fixed.display, ...move }))).toEqual([
      'main',
      'right',
      'full screen',
    ]);
  });

  it.each([
    ['main', 'down', 'below'],
    ['main', 'right', 'right'],
    ['main', 'left', 'left'],
    ['main', 'up', undefined],
    ['below', 'up', 'main'],
    ['right', 'right', 'far-right'],
    ['far-right', 'left', 'right'],
    ['far-right', 'right', undefined],
    ['left', 'right', 'main'],
  ] as const)('from %s, the %s arrow reaches %s', (from, direction, to) => {
    const start = desk.find((m) => m.id === from)!;
    expect(monitorToward(desk, start, direction)?.id).toBe(to);
  });

  it('reads a stack as vertical when widths differ or scaling makes the edges overlap', () => {
    const wide = monitor('wide', 0, 0, 3841, 2161);
    const under = monitor('under', 0, 2160, 1920, 1080);
    expect(monitorToward([wide, under], wide, 'down')).toBe(under);
    expect(monitorToward([wide, under], under, 'up')).toBe(wide);
    for (const sideways of ['left', 'right'] as const) {
      expect(monitorToward([wide, under], wide, sideways)).toBeUndefined();
    }
  });

  it.each([
    [below, 'down'],
    [right, 'right'],
    [farRight, 'right'],
    [left, 'left'],
    [monitor('above', 200, -1080), 'up'],
    // A diagonal neighbor reads as the side it is further out on.
    [monitor('corner', 2560, 1000), 'right'],
    [monitor('low-corner', 2000, 1440), 'down'],
  ] as const)('places %o on one side of the primary monitor', (other, side) => {
    expect(monitorSide(main, other)).toBe(side);
  });

  it('snaps a drop to the monitor under it, or to the closest one', () => {
    expect(monitorNearest(desk, { x: 100, y: 1500 }).id).toBe('main');
    expect(monitorNearest(desk, { x: 400, y: 1500 }).id).toBe('below');
    expect(monitorNearest(desk, { x: 3000, y: 5000 }).id).toBe('below');
    expect(monitorNearest(desk, { x: 90000, y: -50 }).id).toBe('far-right');
    expect(monitorNearest(desk, { x: -5000, y: 0 }).id).toBe('left');
  });
});

describe('an arrangement from the canvas to the settings file and back', () => {
  async function openApp(fs: InMemoryFileSystem, monitors: { current: WindowsMonitorInfo[] }) {
    const engine = new ThorEngine({
      dataDir: 'data',
      fs,
      runner: new FakeCommandRunner(),
      clock: new FakeClock(),
      displayProvider: { getMonitors: () => monitors.current },
      toolResolveOptions: { binDirOverride: 'bin' },
      autoStartPolling: false,
    });
    await engine.start();
    const api = commands(engine, {
      version: '9.9.9',
      theme: () => 'light',
      machine: () => ({ platform: '', release: '', arch: '', hostname: '', usernames: [] }),
      copy: vi.fn(),
      saveReport: async () => null,
      saveBackup: async () => null,
      chooseBackup: async () => null,
      help: async () => {},
    });
    const now = async () => {
      const state = await api.getInitialState();
      return { ...state, layout: pair(state.monitors, state.settings) };
    };
    const move = async (role: 'top' | 'bottom', target: WindowsMonitorInfo) => {
      const state = await now();
      const layout = resolveMonitorLayout(state.monitors, state.settings);
      return api.updateSettings({ display: moveScreen(layout, role, target) });
    };
    return { api, now, move };
  }

  it('is stored by a profile, replaced by the next move and brought back by the profile', async () => {
    const fs = new InMemoryFileSystem();
    const monitors = { current: desk };
    const first = await openApp(fs, monitors);
    await first.move('bottom', right);
    const { preset: profile } = await first.api.saveProfile('Racing');

    expect((await first.move('top', right)).preset).not.toBe(profile);
    expect((await first.now()).layout).toEqual(['right', 'main', 'full screen']);

    const second = await openApp(fs, monitors);
    expect((await second.now()).layout).toEqual(['right', 'main', 'full screen']);
    await second.api.applyPreset(profile);
    expect((await second.now()).layout).toEqual(['main', 'right', 'full screen']);
    // Moving the screens back to what a profile stores names that profile again.
    await second.move('top', right);
    expect((await second.move('top', main)).preset).toBe(profile);
  });

  it('survives unplugging a monitor and returns when it is plugged back in', async () => {
    const monitors = { current: desk };
    const { api, now, move } = await openApp(new InMemoryFileSystem(), monitors);
    await move('top', right);
    await move('bottom', main);
    const { preset: profile } = await api.saveProfile('Desk');
    monitors.current = [main, below];
    expect((await now()).layout).toEqual(['below', 'main', 'full screen']);
    expect((await now()).settings).toMatchObject({
      preset: profile,
      display: { topMonitorId: 'right' },
    });
    monitors.current = desk;
    expect((await now()).layout).toEqual(['right', 'main', 'full screen']);
  });
});

describe('arrangement canvas', () => {
  function render(overrides: Partial<UI> = {}) {
    const ui: UI = {
      ...fixture('settings', 'light', createDefaultSettings()),
      board: 'settings',
      go: vi.fn(),
      update: vi.fn(),
      preset: vi.fn(),
      profile: { save: vi.fn(), duplicate: vi.fn(), rename: vi.fn(), remove: vi.fn() },
      device: vi.fn(),
      ...overrides,
    };
    return renderToStaticMarkup(createElement(Preferences, { ui }));
  }
  /** The two screens in the markup, with where each is drawn. */
  const screens = (markup: string) =>
    ['peaks', 'valley'].map((scene) => {
      const tag = new RegExp(`<div[^>]*monitor ${scene}[^>]*>`).exec(markup)?.[0] ?? '';
      const [x, y, width, height] = ['left', 'top', 'width', 'height'].map((side) =>
        Number(new RegExp(`[";]${side}:([\\d.]+)px`).exec(tag)?.[1]),
      );
      const value = /aria-valuetext="([^"]*)"/.exec(tag)?.[1];
      const focusable = /tabindex="0"/i.test(tag);
      return { x: x!, y: y!, width: width!, height: height!, value, focusable };
    });

  it('draws each screen on its real monitor, to scale', () => {
    const [top, bottom] = screens(render({ monitors: desk, settings: saved('left', 'below') }));
    expect(top).toMatchObject({ value: 'Monitor 5, Left of primary, 1080 × 1920, 96 dpi', focusable: true });
    expect(bottom).toMatchObject({
      value: 'Monitor 2, Below primary, 1920 × 1080, 96 dpi',
      focusable: true });
    expect(top!.x).toBeLessThan(bottom!.x);
    expect(top!.y).toBeLessThan(bottom!.y);
    expect(top!.height).toBeGreaterThan(top!.width);
    expect(bottom!.width).toBeGreaterThan(bottom!.height);
  });

  /** The line under the canvas for each screen. */
  const readout = (markup: string) =>
    [...markup.matchAll(/<dt>([^<]*)<\/dt><dd>([^<]*)<\/dd>/g)].map((m) => [m[1], m[2]]);

  it('reads out the side, size, position and Windows density of each screen', () => {
    const sharp = { ...right, scaleFactor: 1.5 };
    expect(readout(render({ monitors: [main, sharp, left], settings: saved('left', 'right') }))).toEqual([
      ['Top · Monitor 3 · Left of primary', '1080 × 1920 at -1080, -240 · 96 dpi'],
      ['Bottom · Monitor 2 · Right of primary', '1920 × 1080 at 2560, 0 · 144 dpi'],
    ]);
    expect(readout(render({ monitors: [main] })).map(([place]) => place)).toEqual([
      'Top · Monitor 1 · Left half',
      'Bottom · Monitor 1 · Right half',
    ]);
  });

  it('puts both screens side by side on a lone monitor, with nothing to move', () => {
    const markup = render({ monitors: [main] });
    const [top, bottom] = screens(markup);
    expect(top!.y).toBe(bottom!.y);
    expect(top!.x + top!.width).toBeLessThanOrEqual(bottom!.x);
    expect([top!.focusable, bottom!.focusable]).toEqual([false, false]);
    expect(markup).toContain('One monitor. Both screens open side by side.');
  });

  it('says what each window mode does with the monitors there are', () => {
    const pane = (count: number, windowMode: ThorSettings['display']['windowMode']) => {
      const markup = render({ monitors: [main, below].slice(0, count), settings: arranged({ windowMode }) });
      const row = markup.slice(markup.indexOf('>Window mode<'));
      return [
        /aria-pressed="true"[^>]*>(?:<[^>]*>)*([^<]*)</.exec(row)?.[1],
        /<span[^>]*>([^<]*)</.exec(row)?.[1],
        readout(markup).map(([place]) => place!.split(' · ')[2]).join(),
      ];
    };
    const [fills, floats] = ['Each screen fills its monitor', 'Each screen opens in a window you can move'];
    expect(pane(2, 'auto')).toEqual(['Auto', fills, 'Primary,Below primary']);
    expect(pane(2, 'fullscreen')).toEqual(['Fullscreen', fills, 'Primary,Below primary']);
    expect(pane(2, 'windowed')).toEqual(['Windowed', floats, 'Primary,Below primary']);
    expect(pane(1, 'auto')).toEqual(['Auto', floats, 'Left half,Right half']);
    expect(pane(1, 'windowed')).toEqual(['Windowed', floats, 'Left half,Right half']);
    expect(pane(1, 'fullscreen')).toEqual([
      'Fullscreen',
      'Both fill one monitor. Press Alt+Tab to switch.',
      'Primary,Primary',
    ]);
  });

  it('offers to keep windows on top only while the screens open in windows', () => {
    const row = (count: number, display: Partial<ThorSettings['display']>) => {
      const markup = render({ monitors: [main, below].slice(0, count), settings: arranged(display) });
      const from = markup.slice(markup.indexOf('>Keep windows on top<'));
      const toggle = /<button role="switch"[^>]*>/.exec(from)?.[0] ?? '';
      return [
        /aria-checked="(\w+)"/.exec(toggle)?.[1],
        toggle.includes('disabled=""') ? 'disabled' : 'enabled',
        from.slice(0, from.indexOf(toggle)).includes('Only for windowed streams'),
      ];
    };
    expect(row(2, { windowMode: 'windowed' })).toEqual(['false', 'enabled', false]);
    expect(row(1, { alwaysOnTop: true })).toEqual(['true', 'enabled', false]);
    // Two monitors on Auto fill both, the same as Fullscreen. The saved choice stays visible.
    expect(row(2, { alwaysOnTop: true })).toEqual(['true', 'disabled', true]);
    expect(row(1, { windowMode: 'fullscreen' })).toEqual(['false', 'disabled', true]);
  });

  it('names a chosen window mode before the monitors a profile would store', () => {
    const layout = (settings: ThorSettings) =>
      /Layout: ([^<]*)\.</.exec(render({ board: 'settings-profiles', settings }))?.[1];
    const swapped = saved('2', '1');
    expect(layout(arranged({}))).toBe('Auto-detect');
    expect(layout(arranged({ windowMode: 'windowed' }))).toBe('Windowed');
    expect(layout(swapped)).toBe('Top 2 · Bottom 1');
    expect(layout(arranged({ alwaysOnTop: true }))).toBe('Auto-detect · On top');
    expect(layout(arranged({ ...swapped.display, windowMode: 'windowed', alwaysOnTop: true }))).toBe(
      'Windowed on top · Top 2 · Bottom 1',
    );
    expect(layout(arranged({ windowMode: 'fullscreen', alwaysOnTop: true }))).toBe('Fullscreen');
    expect(layout(arranged({ ...swapped.display, windowMode: 'fullscreen' }))).toBe(
      'Fullscreen · Top 2 · Bottom 1',
    );
  });

  it('shows the running session, locked, whatever the next one would use', () => {
    const { snapshot } = fixture('active', 'light', createDefaultSettings());
    const markup = render({ snapshot, settings: saved('2', '1') });
    expect(screens(markup).map((s) => s.value)).toEqual([
      'Monitor 1, Primary, 2560 × 1440, 96 dpi',
      'Monitor 2, Below primary, 1920 × 1080, 96 dpi',
    ]);
    expect(markup).not.toContain('inert=""');
    expect(markup).toMatch(/<fieldset[^>]* disabled=""/);
    expect(markup).toMatch(/role="slider"[^>]*aria-disabled="true"/);
    expect(markup).toContain('Locked until the session ends');
    expect(render()).not.toMatch(/inert=""|Locked/);
  });

  it('shows the launch mode and pair when later settings would window and swap the screens', () => {
    const { snapshot } = fixture('active', 'light', createDefaultSettings());
    const settings = saved('2', '1');
    settings.display.windowMode = 'windowed';
    const markup = render({ settings, snapshot });
    const mode = markup.slice(markup.indexOf('>Window mode<'));
    expect(mode).toMatch(/aria-pressed="true"[^>]*><span[^>]*>Auto</);
    expect(markup).toContain('Each screen fills its monitor');
    expect(markup).toContain('>Top 1 · Bottom 2<');
    expect(markup).not.toContain('>Top 2 · Bottom 1</span>');
  });

  it('distinguishes the fallback preview from a connected display', () => {
    const markup = render({ monitors: [] });
    expect(markup).toContain('No monitors');
    expect(markup).not.toContain('One monitor.');
  });

  it('does not describe an ignored fixed coordinate as the windowed placement', () => {
    const settings = arranged({ useManualCoordinates: true, windowMode: 'windowed' });
    expect(render({ settings })).not.toContain('Fixed window position');
    expect(render({ settings, board: 'settings-profiles' })).not.toContain('Fixed window position');
  });

  it('says on every pane when an edit takes effect, and still names the preset in a session', () => {
    const { snapshot, settings } = fixture('active', 'light', createDefaultSettings());
    expect(render({ snapshot })).not.toContain('Drag a screen');
    for (const board of ['settings', 'settings-video', 'settings-profiles'] as const) {
      expect(render({ board })).toContain('Changes apply the next time you dock.');
      expect(render({ board, snapshot, settings })).toContain('Locked until the session ends.');
    }
    expect(render({ board: 'settings-general', snapshot })).toContain('Changes apply right away.');
    expect(render({ board: 'settings-video', snapshot, settings })).toContain(
      'Profile “Night racing”. Top 80 Mbps, bottom 24 Mbps, H.265 at 120 Hz.',
    );
  });

  it('keeps the session assignments but follows changes in Windows scale and position', () => {
    const { snapshot, monitors } = fixture('active', 'light', createDefaultSettings());
    const moved = { ...monitor('2', -1920, -240), scaleFactor: 1.5 };
    const markup = render({ snapshot, monitors: [monitors[0]!, moved] });
    expect(readout(markup)[1]).toEqual([
      'Bottom · Monitor 2 · Left of primary',
      '1920 × 1080 at -1920, -240 · 144 dpi',
    ]);
  });

  it('keeps showing a session on a monitor that was just unplugged', () => {
    const { snapshot, monitors } = fixture('active', 'light', createDefaultSettings());
    const markup = render({ snapshot, monitors: monitors.slice(0, 1) });
    const [top, bottom] = screens(markup);
    expect(markup).toContain('Monitor not connected');
    expect(readout(markup)[1]![0]).toBe('Bottom · Monitor 2 · Below primary');
    expect(bottom!.y).toBeGreaterThanOrEqual(top!.y + top!.height);
    const remaining = { ...monitors[1]!, isPrimary: true };
    expect(readout(render({ snapshot, monitors: [remaining] })).map(([place]) => place)).toEqual([
      'Top · Monitor 2 · Above primary',
      'Bottom · Monitor 1 · Primary',
    ]);
  });

  it('marks a disconnected stream when the remaining display moves into its old position', () => {
    const active = fixture('active', 'light', createDefaultSettings());
    const monitors = [monitor('2', 0, 0)];
    const markup = render({ ...active, monitors });
    const [top, bottom] = screens(markup);
    expect(top!.y + top!.height).toBeLessThanOrEqual(bottom!.y);
    const companion = (connected: WindowsMonitorInfo[]) =>
      renderToStaticMarkup(createElement(Companion, {
        ui: { ...active, board: 'active', monitors: connected } as UI,
      }));
    expect(companion(monitors)).toMatch(/Top screen.*Disconnected.*Bottom screen.*1920 × 1080/);
    expect(companion(active.monitors)).not.toContain('Disconnected');
  });

  it('keeps a disconnected tile clear of a surviving display that changed resolution', () => {
    const { snapshot } = fixture('active', 'light', createDefaultSettings());
    const [top, bottom] = screens(render({ snapshot, monitors: [monitor('1', 0, 0, 3840, 2160)] }));
    expect(bottom!.y).toBeGreaterThanOrEqual(top!.y + top!.height);
  });
});
