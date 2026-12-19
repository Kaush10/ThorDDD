import { existsSync, mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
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
  SESSION_JOURNAL_FILENAME,
  SETTINGS_FILENAME,
  type ToolResolveOptions,
} from '../core';

export async function selfTest(options: ToolResolveOptions, renderer: string, preload: string) {
  const tools = await new ToolResolver().verify({
    ...options,
    requireLicense: true,
    verifySha256: true,
    strictSha256: true,
  });
  const dataDir = mkdtempSync(join(tmpdir(), 'thor-smoke-'));
  const legacy = join(dataDir, 'settings.txt');
  const clock = new FakeClock({ instantSleep: true });
  const runner = new FakeCommandRunner({ clock });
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
    toolResolveOptions: options,
    legacyConfigSearchPaths: [legacy],
  });
  try {
    writeFileSync(legacy, 'TOP_BITRATE=75M\n');
    const initial = await engine.start();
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
      rendererBundle: { ok: existsSync(renderer) && existsSync(preload) },
      settingsAndMigration: {
        ok: settings.migration.legacyConfigImported && settings.stream.topBitrateMbps === 75,
      },
      journalAndRecovery: { ok: dirty?.dirty === true && !clean?.dirty },
      engineSmoke: {
        ok:
          initial.state === 'WaitingForDevice' &&
          active?.state === 'ActiveSession' &&
          stopped.state === 'Connecting',
      },
    };
  } finally {
    await engine.shutdown();
    for (const file of [
      legacy,
      join(dataDir, SETTINGS_FILENAME),
      join(dataDir, SESSION_JOURNAL_FILENAME),
    ])
      if (existsSync(file)) unlinkSync(file);
    rmdirSync(dataDir);
  }
}
