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
import type { Commands } from '../src/shared';

async function smoke() {
  const fs = new InMemoryFileSystem();
  const clock = new FakeClock({ instantSleep: true });
  const runner = new FakeCommandRunner();
  fs.seedValidToolBinDir('bin');
  const first = 'THOR-01A9F2';
  const second = 'THOR-02B7C4';
  let attached = [first];
  let status = 'unauthorized';
  runner.onExec(
    (c) => c.args[0] === 'devices',
    () => ({
      exitCode: 0,
      stdout:
        'List of devices attached\n' +
        attached.map((serial) => `${serial} ${status} model:Ayn_Thor device:thor\n`).join(''),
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
  const base = commands(engine, {
    theme: () => 'light',
    version: 'test',
    machine: () => ({
      platform: 'win32',
      release: '10.0.26100',
      arch: 'x64',
      hostname: 'TEST-PC',
      usernames: ['tester'],
    }),
    copy: (text) => {
      copied = text;
    },
    saveReport: async () => null,
    help: async () => {},
  });
  // Holds a device switch in flight, as a slow main process would.
  let switchGate = Promise.resolve();
  let finishSwitch = () => {};
  const holdSwitch = () => {
    switchGate = new Promise((resolve) => {
      finishSwitch = resolve;
    });
  };
  const handlers: Commands = {
    ...base,
    selectDevice: async (serial) => {
      await switchGate;
      return base.selectDevice(serial);
    },
  };
  registerIPC(win, renderer, handlers);
  engine.onStateChange((s) => page.send('thor:onStateChange', s));
  engine.onSettingsChange((s) => page.send('thor:onSettingsChange', s));
  engine.onLogsAppend((logs) => page.send('thor:onLogsAppend', logs));
  await win.loadFile(renderer);
  const run = (script: string) => page.executeJavaScript(script);
  const waitFor = (expr: string) =>
    run(
      `(async()=>{for(let i=0;i<100;i++){if(${expr})return;await new Promise(r=>setTimeout(r,20))}throw Error('Timed out: '+document.body.innerText)})()`,
    );
  const board = (name: string) => waitFor(`document.querySelector('[data-board="${name}"]')`);
  const click = (name: string) =>
    run(`[...document.querySelectorAll('button')].find(b=>b.textContent==='${name}').click()`);
  assert.equal(
    await run("typeof require + ':' + typeof window.thorddd.invoke"),
    'undefined:undefined',
  );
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

  const start =
    "[...document.querySelectorAll('button')].find(b=>b.textContent==='Start Dual-Screen')";
  const group = "document.querySelector('[role=radiogroup]')";
  const serialLine = () => run("document.querySelector('.session code').textContent");
  const options = () =>
    run(
      `[...${group}.querySelectorAll('label')].map(l=>[l.querySelector('strong').textContent,l.querySelector('code').textContent,l.querySelector('input').checked])`,
    );
  const selected = () => {
    const snapshot = engine.getSnapshot();
    return snapshot.state === 'Connecting' ? snapshot.device.serial : snapshot.state;
  };
  // Every serial that a device command was sent to since `mark`.
  const targeted = (mark: number) => {
    const serials = runner.calls.slice(mark).flatMap((c) => {
      const flag = c.args.find((a) => a.startsWith('--serial='));
      return c.args[0] === '-s' ? [c.args[1]] : flag ? [flag.slice('--serial='.length)] : [];
    });
    return [...new Set(serials)];
  };

  // One authorized device keeps the plain serial line.
  assert.equal(await run(`${group}===null`), true);
  assert.equal(await serialLine(), first);

  // A second authorized Thor turns that line into a choice that shows the engine's selection.
  attached = [first, second];
  await engine.pollDevicesOnce();
  await waitFor(`${group}?.querySelectorAll('input').length===2`);
  assert.deepEqual(await options(), [
    ['Ayn Thor', first, true],
    ['Ayn Thor', second, false],
  ]);

  // Arrow Down picks the second Thor. Start stays disabled until the engine confirms the switch.
  holdSwitch();
  page.focus();
  await run(`${group}.querySelector(':checked').focus()`);
  page.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
  page.sendInputEvent({ type: 'keyUp', keyCode: 'Down' });
  await waitFor(
    `${group}.querySelector('label:has(:checked)').title==='${second}'&&${start}.disabled`,
  );
  assert.equal(selected(), first);
  finishSwitch();
  await waitFor(`!${start}.disabled`);
  assert.equal(selected(), second);
  let mark = runner.calls.length;
  await click('Start Dual-Screen');
  await board('active');
  assert.deepEqual(targeted(mark), [second]);
  await click('End Session');
  await board('ready');

  // Unplug before Start: the picked Thor leaves while its switch is still in flight.
  console.log('Expected below: one "Unknown device" handler error for the unplugged Thor.');
  holdSwitch();
  await run(`${group}.querySelector('input:not(:checked)').click()`);
  await waitFor(`${start}.disabled`);
  attached = [second];
  await engine.pollDevicesOnce();
  await waitFor(`${group}===null`);
  finishSwitch();
  await waitFor(`!${start}.disabled`);
  assert.equal(await serialLine(), second);
  mark = runner.calls.length;
  await click('Start Dual-Screen');
  await board('active');
  assert.deepEqual(targeted(mark), [second]);
  await click('End Session');
  await board('ready');

  // A profile row swaps its buttons in place, so focus follows into the confirmation and back out.
  const focused = () =>
    run("document.activeElement.getAttribute('aria-label')||document.activeElement.textContent");
  await click('Preferences');
  await click('Profiles');
  await board('settings-profiles');
  await engine.saveProfile('Couch');
  await waitFor("[...document.querySelectorAll('button')].some(b=>b.textContent==='Delete')");
  await click('Delete');
  assert.equal(await focused(), 'Cancel');
  await click('Cancel');
  assert.equal(await focused(), 'Delete Couch');
  await click('Rename');
  assert.equal(await focused(), 'New name for Couch');
  await click('Cancel');
  assert.equal(await focused(), 'Rename Couch');

  // A number out of range becomes the closest allowed one.
  await click('Video & Audio');
  await board('settings-video');
  const bitrate = `document.querySelector('input[aria-label="Top screen bitrate, Mbps"]')`;
  await run(`${bitrate}.focus();${bitrate}.value='999';${bitrate}.blur()`);
  await waitFor(`${bitrate}.value==='150'`);
  assert.equal(engine.getSettings().stream.topBitrateMbps, 150);

  // One more session, so the log is longer than its panel.
  await click('Companion');
  await click('Start Dual-Screen');
  await board('active');
  await click('End Session');
  await board('ready');
  await click('Diagnostics');
  await board('diagnostics');
  const log = "document.querySelector('.logs')";
  assert.ok(await run(`${log}.scrollHeight>${log}.clientHeight`), 'The log should overflow');
  assert.ok(
    await run(`${log}.scrollHeight-${log}.scrollTop-${log}.clientHeight<2`),
    'The log should open at its newest line',
  );
  await click('Errors');
  await waitFor(`${log}.textContent==='No errors.'`);
  await click('Copy Diagnostics');
  await waitFor("[...document.querySelectorAll('button')].some(b=>b.textContent==='Copied')");

  // Emergency Restore reports what the Thor answered, not that the button was pressed.
  const outcome = "document.querySelector('[role=status]')?.textContent";
  await click('Restore Thor Display Defaults');
  await waitFor(`${outcome}==='Restored'`);
  attached = [];
  runner.onExecOnce(
    (c) => c.args.includes('wm'),
    () => ({ exitCode: 1, stderr: "error: device 'THOR-02B7C4' not found" }),
  );
  await click('Restore Thor Display Defaults');
  await waitFor(`${outcome}==='Not restored'`);
  await run('window.thorddd.getInitialState()');
  assert.ok(copied);
  assert.deepEqual(errors, []);
  await engine.shutdown();
  console.log(
    'Sandboxed Electron smoke passed: onboarding, preset, dock, device choice, teardown, profiles, restore, diagnostics. No renderer errors.',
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
