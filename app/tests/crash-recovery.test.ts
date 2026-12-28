import { describe, expect, it } from 'vitest';
import {
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  SESSION_JOURNAL_FILENAME,
  ThorEngine,
  type SessionJournal,
} from '../src/core';

const SERIAL = 'THOR-CRASH-1';
const JOURNAL = `data/${SESSION_JOURNAL_FILENAME}`;
const ARRANGEMENT = { mappingMode: 'manual', topMonitorId: '2', bottomMonitorId: '1' } as const;

/**
 * The PC and the handheld. Both outlive a crash of the app, so every launch shares them. `effects`
 * lists each change made to them in order, and `dieAfter` stops the app right after one of them.
 */
class World {
  readonly fs = new InMemoryFileSystem();
  readonly effects: string[] = [];
  dieAfter = Infinity;
  diskFull = false;
  /** Runs while Windows makes the desktop. Stopping the dock there also kills the helper. */
  duringNew: (() => void) | null = null;
  usb = true;
  android: Record<string, string> = { stayOn: '3' };
  // A desktop the user named ThorDDD must survive even a crash just before /New.
  desktops = ['Desktop 1', 'Desktop 2', 'ThorDDD'];
  current = 1;
  streams = new Set<number>();
  private nextPid = 5000;

  constructor() {
    this.fs.seedValidToolBinDir('bin');
  }

  /** Runs one change, unless the app is already dead. A dead app never sees another result. */
  private async effect<T>(name: string, change: () => T): Promise<T> {
    if (this.effects.length >= this.dieAfter) return new Promise<never>(() => {});
    this.effects.push(name);
    const result = change();
    if (this.effects.length >= this.dieAfter) return new Promise<never>(() => {});
    return result;
  }

  launch() {
    const runner = new FakeCommandRunner();
    runner.onExec(
      (c) => c.args[0] === 'devices',
      () => ({
        stdout: `List of devices attached\n${this.usb ? `${SERIAL} device model:Ayn_Thor\n` : ''}`,
      }),
    );
    runner.onExec(
      (c) => c.basename === 'adb.exe' && !this.usb,
      () => ({ exitCode: 1, stderr: `error: device '${SERIAL}' not found` }),
    );
    runner.onExec(
      (c) => c.args.includes('dumpsys'),
      () => ({ stdout: 'DisplayInfo{"Lower", displayId 7, real 720 x 1920, type INTERNAL}\n' }),
    );
    runner.onExec(
      (c) => c.args.includes('get'),
      () => ({ stdout: this.android.stayOn }),
    );
    runner.onExec(
      (c) => c.args.includes('put'),
      (c) =>
        this.effect('put stay_on', () => {
          this.android.stayOn = c.args.at(-1)!;
          return {};
        }),
    );
    runner.onExec(
      (c) => c.args.includes('wm') && c.args.includes('-d'),
      ({ args }) => {
        const [setting, value, , display] = args.slice(args.indexOf('wm') + 1);
        return this.effect(`wm ${setting} ${value}`, () => {
          if (value === 'reset') delete this.android[`${setting}@${display}`];
          else this.android[`${setting}@${display}`] = value!;
          return {};
        });
      },
    );
    runner.onExec(
      (c) => c.basename.startsWith('virtualdesktop'),
      ({ args }) => {
        if (args[0] === '/GetCurrentDesktop')
          return { stdout: `Current desktop: 'x' (desktop number ${this.current})\n` };
        // Compare steps across sessions independently of the per-session suffix.
        return this.effect(args.join(' ').replace(/ThorDDD-[0-9a-f]{8}/, 'ThorDDD'), () => {
          const name = /^\/(?:Name|Remove):(.+)/.exec(args.at(args[0] === '/New' ? 1 : 0)!)?.[1];
          if (args[0] === '/New') {
            this.current = this.desktops.push(name!) - 1;
            this.duringNew?.();
            if (this.duringNew) return { exitCode: -1 };
          } else if (name && !this.desktops.includes(name)) {
            return { exitCode: -1, stdout: `Could not find virtual desktop with name containing '${name}'` };
          }
          else if (name) this.desktops = this.desktops.filter((d) => d !== name);
          else this.current = Number(args[0]!.split(':')[1]);
          return {};
        });
      },
    );
    runner.onExec(
      (c) => c.basename === 'tasklist',
      (c) => {
        const pid = Number(/\d+/.exec(c.args[1]!)?.[0]);
        return { stdout: this.streams.has(pid) ? `"scrcpy.exe","${pid}","Console","1","45 K"\r\n` : '' };
      },
    );
    runner.onExec(
      (c) => c.basename === 'taskkill',
      (c) => this.effect('taskkill', () => (this.streams.delete(Number(c.args[1])), {})),
    );
    const spawn = runner.spawn.bind(runner);
    runner.spawn = (...args) => {
      const proc = spawn(...args);
      const pid = this.nextPid++;
      if (this.effects.length < this.dieAfter) {
        this.effects.push('spawn scrcpy');
        this.streams.add(pid);
        void proc.exited.then(() => this.streams.delete(pid));
      }
      return Object.create(proc, { pid: { value: pid } }) as typeof proc;
    };
    const port = Object.create(this.fs) as InMemoryFileSystem;
    port.writeFileAtomic = async (path, content) => {
      if (this.diskFull) throw Error('ENOSPC: no space left on device');
      return this.effect(`write ${path.split('/').at(-1)}`, () => this.fs.seedFile(path, content));
    };

    const engine = new ThorEngine({
      dataDir: 'data',
      fs: port,
      runner,
      clock: new FakeClock(),
      displayProvider: new FakeDisplayProvider(),
      toolResolveOptions: { binDirOverride: 'bin' },
      autoStartPolling: false,
    });
    return engine;
  }

  async journal(): Promise<SessionJournal | null> {
    return (await this.fs.exists(JOURNAL))
      ? (JSON.parse(await this.fs.readFile(JOURNAL)) as SessionJournal)
      : null;
  }
}

/** Runs until the app finishes or dies. */
async function untilDead(world: World, run: () => Promise<unknown>) {
  let done = false;
  void run().then(() => (done = true));
  for (let idle = 0, seen = -1; !done && idle < 3; ) {
    await new Promise((resolve) => setImmediate(resolve));
    idle = world.effects.length === seen ? idle + 1 : 0;
    seen = world.effects.length;
  }
}

async function session(world: World) {
  const engine = world.launch();
  await engine.start();
  await engine.updateSettings({ display: ARRANGEMENT });
  await engine.pollDevicesOnce();
  await engine.startDock();
  await engine.stopSession();
}

async function relaunch(world: World) {
  world.dieAfter = Infinity;
  const engine = world.launch();
  await engine.start();
  await engine.pollDevicesOnce();
  return engine;
}

/** What an outside observer sees once recovery is over. */
async function outcome(world: World, engine: ThorEngine) {
  const { android, desktops, current, streams } = world;
  const { dirty = false } = (await world.journal()) ?? {};
  const { state } = engine.getSnapshot();
  return { android, desktops, current, streams: streams.size, dirty, state };
}

const restored = {
  android: { stayOn: '3' },
  desktops: ['Desktop 1', 'Desktop 2', 'ThorDDD'],
  current: 1,
  streams: 0,
  dirty: false,
  state: 'Connecting',
};

describe('crash recovery', () => {
  it('restores the original power setting after a screen-off session is interrupted', async () => {
    const world = new World();
    const engine = await relaunch(world);
    await engine.updateSettings({ display: ARRANGEMENT, stream: { turnScreenOff: true } });
    expect(await engine.startDock()).toMatchObject({
      state: 'ActiveSession', session: { stream: { turnScreenOff: true } },
    });
    expect(await world.journal()).toMatchObject({ dirty: true, originalStayOnValue: 3 });
    expect(await outcome(world, await relaunch(world))).toEqual(restored);
  });

  it('puts the handheld and the PC back after a crash at any step of a session', async () => {
    const whole = new World();
    await session(whole);
    const steps = whole.effects;
    expect(steps).toEqual(expect.arrayContaining(['wm size 720x1920', 'spawn scrcpy']));

    for (let step = 1; step <= steps.length; step += 1) {
      const world = new World();
      world.dieAfter = step;
      await untilDead(world, () => session(world));
      expect(world.effects).toEqual(steps.slice(0, step));
      const interrupted = (await world.journal())?.dirty;
      const engine = await relaunch(world);
      if (interrupted) {
        // A crash before the run is on record leaves nothing to correct.
        const { outcome: ended = 'Recovered' } = engine.getRecentSessions()[0] ?? {};
        expect.soft(ended, `history after step ${step}, ${steps[step - 1]}`).toBe('Recovered');
      }
      expect
        .soft(await outcome(world, engine), `died after step ${step}, ${steps[step - 1]}`)
        .toEqual({
          ...restored,
          // Only a journaled PID is ever killed. One that never got there stays for the user to close.
          streams: steps[step - 1] === 'spawn scrcpy' ? 1 : 0,
        });
    }
  });

  it('finishes the same recovery when the app dies again at any step of it', async () => {
    const crashed = async () => {
      const world = new World();
      const engine = world.launch();
      await engine.start();
      await engine.pollDevicesOnce();
      await engine.startDock();
      return world;
    };
    const once = await crashed();
    const before = once.effects.length;
    await relaunch(once);
    const steps = once.effects.slice(before);
    expect(steps).toEqual(expect.arrayContaining(['taskkill', '/Remove:ThorDDD', 'wm size reset']));

    for (let step = 1; step <= steps.length; step += 1) {
      const world = await crashed();
      world.dieAfter = before + step;
      await untilDead(world, async () => {
        const engine = world.launch();
        await engine.start();
        await engine.pollDevicesOnce();
      });
      const engine = await relaunch(world);
      expect.soft(engine.getRecentSessions(), steps[step - 1]).toMatchObject([{ outcome: 'Recovered' }]);
      expect
        .soft(await outcome(world, engine), `died after step ${step}, ${steps[step - 1]}`)
        .toEqual(restored);
    }
  });

  it('removes the desktop when the user stops while Windows is making it', async () => {
    const world = new World();
    const engine = world.launch();
    await engine.start();
    await engine.pollDevicesOnce();
    let stopping: Promise<unknown> | undefined;
    world.duringNew = () => (stopping = engine.stopSession());
    await engine.startDock().catch(() => {});
    await stopping;
    expect(world.effects).toContain('/New /Name:ThorDDD /Switch:LAST');
    expect(await outcome(world, engine)).toEqual(restored);
  });

  it('ends the session and restores everything when the journal cannot be written', async () => {
    const world = new World();
    const engine = world.launch();
    await engine.start();
    await engine.pollDevicesOnce();
    await engine.startDock();
    world.diskFull = true;
    await engine.stopSession();
    // The journal on disk is stale, so the next launch repeats a restore that changes nothing.
    expect(await outcome(world, engine)).toEqual({ ...restored, dirty: true });
    world.diskFull = false;
    expect(await outcome(world, await relaunch(world))).toEqual(restored);
  });
});
