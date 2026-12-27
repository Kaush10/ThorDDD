import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  createDefaultSettings,
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  ThorEngine,
  type EngineSnapshot,
} from '../src/core';
import { Companion } from '../src/renderer/Companion';
import { companionBoard, fixture } from '../src/renderer/model';

const A = 'THOR-A';
const B = 'THOR-B';

async function launch(...attached: string[]) {
  const fs = new InMemoryFileSystem();
  fs.seedValidToolBinDir('bin');
  const usb = { attached };
  const runner = new FakeCommandRunner().onExec(
    (c) => c.args[0] === 'devices',
    () => ({
      stdout: `List of devices attached\n${usb.attached.map((s) => `${s} device model:Ayn_Thor\n`).join('')}`,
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
  await engine.start();
  await engine.pollDevicesOnce();
  const target = () => {
    const s = engine.getSnapshot();
    if (s.state === 'ActiveSession') return s.session.device.serial;
    return s.state === 'Connecting' ? s.device.serial : s.state;
  };
  return { engine, usb, target };
}

function companion(snapshot: EngineSnapshot) {
  const ui = {
    ...fixture('ready', 'light', createDefaultSettings()),
    snapshot,
    isDemoMode: false,
    board: companionBoard(snapshot),
    go: vi.fn(),
    update: vi.fn(),
    preset: vi.fn(),
    profile: { save: vi.fn(), rename: vi.fn(), remove: vi.fn() },
  };
  return renderToStaticMarkup(createElement(Companion, { ui }));
}

describe('choosing between connected devices', () => {
  it('remembers the pick through polls and sessions, and falls back once it is unplugged', async () => {
    const { engine, usb, target } = await launch(A, B);
    expect(target()).toBe(A);
    await engine.selectDevice(B);
    await engine.pollDevicesOnce();
    await engine.startDock();
    await engine.stopSession();
    await engine.pollDevicesOnce();
    expect(target()).toBe(B);
    usb.attached = [A];
    await engine.pollDevicesOnce();
    expect(target()).toBe(A);
  });

  it('lets the user switch while auto-dock is on, and waits for Start', async () => {
    const { engine, usb, target } = await launch();
    await engine.updateSettings({ general: { autoDockOnConnect: true } });
    usb.attached = [A, B];
    expect((await engine.pollDevicesOnce()).state).toBe('ActiveSession');
    expect(target()).toBe(A);
    await engine.stopSession();
    await engine.selectDevice(B);
    expect((await engine.pollDevicesOnce()).state).toBe('Connecting');
    expect(target()).toBe(B);
    // Losing the picked device falls back to the one the user stopped, which still waits.
    usb.attached = [A];
    expect((await engine.pollDevicesOnce()).state).toBe('Connecting');
    expect(target()).toBe(A);
  });

  it('holds the choice in place, locked, until the docked device is put back', async () => {
    const { engine, target } = await launch(A, B);
    await engine.selectDevice(B);
    const seen = new Map<string, EngineSnapshot>();
    const attempts: Promise<unknown>[] = [];
    engine.onStateChange((s) => {
      seen.set(s.state, s);
      if (s.state !== 'Connecting') attempts.push(engine.selectDevice(A));
    });
    const docking = engine.startDock();
    await engine.stopSession();
    await docking;
    await Promise.all(attempts);
    expect([...seen.keys()]).toEqual(['Docking', 'CleaningUp', 'Connecting']);
    for (const state of ['Docking', 'CleaningUp']) {
      const markup = companion(seen.get(state)!);
      expect(markup.match(/<input type="radio"[^>]*disabled=""/g)).toHaveLength(2);
      expect(markup).toMatch(/title="THOR-B"><input[^>]*checked=""/);
      expect(markup).toContain('Keep your Ayn Thor connected.');
    }
    await engine.selectDevice(B);
    await engine.startDock();
    await engine.selectDevice(A);
    expect(target()).toBe(B);
  });

  it('leaves the single-device screens as they were', async () => {
    const { engine } = await launch(A);
    const seen = new Map<string, EngineSnapshot>([['Connecting', engine.getSnapshot()]]);
    engine.onStateChange((s) => seen.set(s.state, s));
    const docking = engine.startDock();
    await engine.stopSession();
    await docking;
    for (const snapshot of seen.values()) expect(companion(snapshot)).not.toContain('radiogroup');
    expect(companion(seen.get('Docking')!)).toContain('<p>Keep your Ayn Thor connected.</p>');
  });
});
