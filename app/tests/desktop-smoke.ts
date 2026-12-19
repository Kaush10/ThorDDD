import { app, BrowserWindow } from 'electron';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import {
  FakeCommandRunner,
  FakeDisplayProvider,
  FakeClock,
  InMemoryFileSystem,
  ThorEngine,
} from '../src/core';
import { commands } from '../src/main/commands';
import { registerIPC } from '../src/main/ipc';

async function smoke() {
  const fs = new InMemoryFileSystem();
  const clock = new FakeClock({ instantSleep: true });
  const runner = new FakeCommandRunner({ clock });
  fs.seedValidToolBinDir('bin');
  let status = 'unauthorized';
  runner.onExec(
    (c) => c.args[0] === 'devices',
    () => ({
      exitCode: 0,
      stdout: 'List of devices attached\nTHOR-01A9F2 ' + status + ' model:Ayn_Thor device:thor\n',
    }),
  );
  const engine = new ThorEngine({
    dataDir: 'data',
    fs,
    clock,
    runner,
    displayProvider: new FakeDisplayProvider(),
    autoStartPolling: false,
    toolResolveOptions: { binDirOverride: 'bin' },
  });
  await engine.start();
  const win = new BrowserWindow({
    show: false,
    width: 820,
    height: 580,
    useContentSize: true,
    resizable: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: { height: 44 },
    webPreferences: {
      preload: resolve('dist-electron/preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  const page = win.webContents;
  const errors: string[] = [];
  page.on('console-message', (e) => {
    if (e.level === 'error') errors.push(e.message);
  });
  page.on('preload-error', (_e, _path, err) => errors.push(err.message));
  const renderer = resolve('dist-renderer/index.html');
  let copied = '';
  const handlers = commands(engine, {
    theme: () => 'light',
    version: 'test',
    settings: (s) => page.send('thor:onSettingsChange', s),
    copy: (text) => {
      copied = text;
    },
    help: async () => {},
  });
  registerIPC(win, renderer, handlers, () => false);
  engine.onStateChange((s) => page.send('thor:onStateChange', s));
  await win.loadFile(renderer);
  const run = (script: string) => page.executeJavaScript(script);
  const waitFor = (expr: string) =>
    run(
      `(async()=>{for(let i=0;i<100;i++){if(${expr})return;await new Promise(r=>setTimeout(r,20))}throw Error('Timed out: '+document.body.innerText)})()`,
    );
  const board = (name: string) => waitFor(`document.querySelector('[data-board="${name}"]')`);
  const click = (name: string) =>
    run(`[...document.querySelectorAll('button')].find(b=>b.textContent==='${name}').click()`);
  assert.equal(await run("typeof require + ':' + typeof window.thorddd.invoke"), 'undefined:undefined');
  await board('onboarding-1');
  await click('Get Started');
  await board('onboarding-2');
  await engine.pollDevicesOnce();
  await board('onboarding-3');
  await click('‹  Back');
  await board('onboarding-2');
  await engine.pollDevicesOnce();
  await click('Continue');
  await board('onboarding-3');
  status = 'device';
  await engine.pollDevicesOnce();
  await board('ready');
  await click('Preferences');
  await board('settings');
  await click('Video & Audio');
  await board('settings-video');
  await click('Balanced');
  await waitFor("document.querySelector('input').value==='48'");
  assert.equal(engine.getSettings().preset, 'balanced');
  await click('Companion');
  await board('ready');
  await click('Start Dual-Screen');
  await board('active');
  await click('End Session');
  await board('ready');
  await click('Diagnostics');
  await board('diagnostics');
  await click('Copy Diagnostics');
  await waitFor("document.querySelector('.logs')");
  await run('window.thorddd.getInitialState()');
  assert.ok(copied);
  assert.deepEqual(errors, []);
  await engine.shutdown();
  console.log(
    'Sandboxed Electron smoke passed: onboarding, preset, dock, teardown, diagnostics. No renderer errors.',
  );
}
app.disableHardwareAcceleration();
app
  .whenReady()
  .then(smoke)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
