import { describe, expect, it } from 'vitest';
import {
  AdbClient,
  buildBundledToolPaths,
  createDefaultSettings,
  DisplayDiscoveryService,
  FakeCommandRunner,
  SleepAbortedError,
  type ExecHandler,
} from '../src/core';

const virtualFour = 'DisplayInfo{displayId 4, type VIRTUAL}';
const defaultFour = 'DisplayInfo{displayId 4, type INTERNAL, FLAG_DEFAULT_DISPLAY}';

function listDisplays(...ids: number[]): string {
  return ids.map((id) => `--display-id=${id} (1080x1240)`).join('\n');
}

function setup(dumpsys: string, list: ExecHandler) {
  const tools = buildBundledToolPaths('bin');
  const runner = new FakeCommandRunner();
  runner.onExecOnce(
    (call) => call.args.includes('dumpsys'),
    () => ({ stdout: dumpsys }),
  );
  runner.onExec((call) => call.args.includes('--list-displays'), list);
  const adb = new AdbClient({ runner, tools });
  const discovery = new DisplayDiscoveryService({ adb, runner, tools });
  return { discovery, runner, settings: createDefaultSettings() };
}

describe('automatic display discovery across probes', () => {
  it.each(['WARN: ignoring --display-id=4 (720x1920)', '--display-id=4 (0x0)'])(
    'ignores a non-display line in the list (%s)', async (line) => {
      const { discovery, settings } = setup('', () => ({ stderr: line, stdout: listDisplays(7) }));
      await expect(discovery.discoverBottomDisplay('DEVICE', settings)).resolves.toMatchObject({ id: 7 });
    },
  );

  it.each([virtualFour, defaultFour])('skips ID 4 in the scrcpy list after %s', async (info) => {
    const { discovery, settings } = setup(info, () => ({ stdout: listDisplays(4, 7) }));

    await expect(discovery.discoverBottomDisplay('DEVICE', settings)).resolves.toMatchObject({
      id: 7,
      source: 'scrcpy-list',
    });
  });

  it('excludes every rejected ID and keeps an uncontradicted fallback', async () => {
    const dumpsys = [
      'DisplayInfo{displayId 2, type VIRTUAL}',
      'DisplayInfo{displayId 3, FLAG_DEFAULT_DISPLAY}',
    ].join('\n');
    const { discovery, settings } = setup(dumpsys, () => ({ stderr: listDisplays(0, 2, 3) }));

    await expect(discovery.discoverBottomDisplay('DEVICE', settings)).resolves.toMatchObject({
      id: 4,
      source: 'fallback',
    });
  });

  it.each([
    [virtualFour, { stdout: listDisplays(0, 4) }],
    [defaultFour, { exitCode: 1 }],
  ] as const)('rejects an ineligible fallback after %s', async (info, result) => {
    const { discovery, settings } = setup(info, () => result);

    await expect(discovery.discoverBottomDisplay('DEVICE', settings)).rejects.toThrow(
      /No eligible secondary display.*ID 4/,
    );
  });

  it('forgets exclusions on the next discovery when both probes return no data', async () => {
    const { discovery, settings, runner } = setup(virtualFour, () => ({ stdout: '' }));
    await expect(discovery.discoverBottomDisplay('DEVICE', settings)).rejects.toThrow();

    await expect(discovery.discoverBottomDisplay('DEVICE', settings)).resolves.toMatchObject({
      id: 4,
      source: 'fallback',
    });
    expect(runner.calls).toHaveLength(4);
  });

  it('checks a manual ID without auto-selecting a different display', async () => {
    const { discovery, runner, settings } = setup(virtualFour, () => ({ stdout: listDisplays(7) }));
    settings.display.bottomDisplayIdMode = 'manual';
    settings.display.bottomDisplayIdOverride = 4;

    await expect(discovery.discoverBottomDisplay('DEVICE', settings)).resolves.toMatchObject({
      id: 4,
      source: 'override',
    });
    expect(runner.calls.map((c) => c.args)).toEqual([['-s', 'DEVICE', 'shell', 'wm', 'size', '-d', '4']]);
  });

  it('prefers an internal display over external ID 4 without calling scrcpy', async () => {
    const dumpsys = [
      'DisplayInfo{displayId 4, type EXTERNAL}',
      'DisplayInfo{displayId 7, type INTERNAL}',
    ].join('\n');
    const { discovery, runner, settings } = setup(dumpsys, () => ({ stdout: listDisplays(4) }));

    await expect(discovery.discoverBottomDisplay('DEVICE', settings)).resolves.toMatchObject({
      id: 7,
      source: 'dumpsys',
    });
    expect(runner.calls).toHaveLength(1);
  });

  it('propagates an abort during scrcpy before rejecting the fallback', async () => {
    const controller = new AbortController();
    const { discovery, settings } = setup(virtualFour, () => {
      controller.abort();
      return { stdout: listDisplays(4) };
    });

    await expect(
      discovery.discoverBottomDisplay('DEVICE', settings, controller.signal),
    ).rejects.toThrow(SleepAbortedError);
  });
});
