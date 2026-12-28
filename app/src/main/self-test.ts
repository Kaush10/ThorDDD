import { nativeImage } from 'electron';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FakeClock,
  FakeCommandRunner,
  FakeDisplayProvider,
  SessionJournalStore,
  SettingsStore,
  ThorEngine,
  ToolResolver,
  type ToolResolveOptions,
} from '../core';

export async function selfTest(
  options: { toolResolveOptions: ToolResolveOptions; legacyConfigSearchPaths: string[] },
  resources: string,
  assets: string,
  checkRenderer: (engine: ThorEngine) => Promise<boolean>,
) {
  const toolsPromise = new ToolResolver().verify({
    ...options.toolResolveOptions,
    requireLicense: true,
    verifySha256: true,
    strictSha256: true,
  });
  toolsPromise.catch(() => undefined);
  const dataDir = mkdtempSync(join(tmpdir(), 'thor-smoke-'));
  const icons = ['icon.ico', ...['light', 'dark'].flatMap((theme) =>
    ['', '-active', '-attention'].map((state) => `tray-${theme}${state}.png`),
  )];
  const clock = new FakeClock({ instantSleep: true });
  const runner = new FakeCommandRunner();
  runner.onExec(
    (c) => c.args[0] === 'devices',
    () => ({
      exitCode: 0,
      stdout: 'List of devices attached\nTHOR-01A9F2 device model:Ayn_Thor device:thor\n',
    }),
  );
  runner.onExec(
    (c) => c.args.includes('dumpsys'),
    () => ({
      exitCode: 0,
      stdout: 'DisplayInfo{"Lower", displayId 4, real 720 x 1920, density 200, type INTERNAL}\n',
    }),
  );
  runner.onExec(
    (c) => c.args[0] === '/GetCurrentDesktop',
    () => ({ exitCode: 0, stdout: "Current desktop: 'Desktop 1' (desktop number 0)\n" }),
  );
  const engine = new ThorEngine({
    dataDir,
    clock,
    runner,
    displayProvider: new FakeDisplayProvider(),
    autoStartPolling: false,
    ...options,
  });
  try {
    const initial = await engine.start();
    const [tools, rendered] = await Promise.all([toolsPromise, checkRenderer(engine)]);
    const settings = await new SettingsStore({ dataDir }).load();
    const ready = await engine.pollDevicesOnce();
    const active = ready.state === 'Connecting' ? await engine.startDock() : null;
    const journal = new SessionJournalStore({ dataDir });
    const dirty = await journal.load();
    const stopped = await engine.stopSession();
    const clean = await journal.load();
    return {
      tools: {
        ok: tools.ok && tools.virtualDesktopAvailable && tools.files.every((f) => f.sha256Match),
        fileCount: tools.files.length,
      },
      renderer: { ok: rendered },
      icons: { ok: icons.every((file) => !nativeImage.createFromPath(join(assets, file)).isEmpty()) },
      resources: {
        ok: [
          'ThorDock.bat',
          'scripts/cleanup-watchdog.ps1',
          'scripts/launch-scrcpy.ps1',
          'scripts/parse-config.ps1',
          'THIRD_PARTY_NOTICES.md',
        ].every((file) => existsSync(join(resources, file))),
      },
      settingsAndMigration: { ok: settings.migration.legacyConfigImported },
      journalAndRecovery: { ok: dirty?.dirty === true && clean?.dirty === false },
      engineSmoke: {
        ok:
          initial.state === 'WaitingForDevice' &&
          active?.state === 'ActiveSession' &&
          stopped.state === 'Connecting',
      },
    };
  } finally {
    try {
      await engine.shutdown();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
}
