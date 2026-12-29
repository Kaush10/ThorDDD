import { app, BrowserWindow, dialog, globalShortcut, nativeTheme } from 'electron';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import {
  createDefaultSettings,
  FakeCommandRunner,
  FakeDisplayProvider,
  FakeClock,
  InMemoryFileSystem,
  LogBuffer,
  SHORTCUT_HINT,
  SHORTCUT_KEYS,
  shortcutLabel,
  ThorEngine,
} from '../src/core';
import { commands } from '../src/main/commands';
import { fileDialogs } from '../src/main/dialogs';
import { forwardEngineEvents, registerIPC } from '../src/main/ipc';
import type { Commands } from '../src/shared';

async function checkDocs(page: Electron.WebContents) {
  const run = (code: string) => page.executeJavaScript(code);
  const debug = page.debugger;
  debug.attach();
  const resize = (height: number, width = 1440) => debug.sendCommand('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false,
  });
  const motion = (value: string) => debug.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }, { name: 'prefers-color-scheme', value: 'dark' }],
  });
  const settle = () => run('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
  const selected = () => run("document.querySelector('[name=tour]:checked').value");
  try {
    await resize(900);
    await motion('no-preference');
    await debug.sendCommand('Page.enable');
    await debug.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
      source: `Object.defineProperty(window, 'chrome', {configurable: false});
        delete window.ScrollTimeline;
        localStorage.setItem('thorddd-theme', 'unknown');`,
    });
    const theme = () => run("document.querySelector('[data-theme-toggle]').ariaChecked");
    for (const file of ['index.html', 'about/index.html']) {
      await page.loadFile(resolve('../docs', file));
      assert.equal(await theme(), 'true', file);
      await run(`localStorage.setItem('thorddd-theme', 'light');
        dispatchEvent(new StorageEvent('storage', {key: 'thorddd-theme', storageArea: localStorage, newValue: 'light'}))`);
      assert.equal(await theme(), 'false', file);
      await run(`localStorage.removeItem('thorddd-theme');
        dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}))`);
      assert.equal(await theme(), 'true', file);
    }
    const pressQ = (shiftKey: boolean) => run(`
      document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Q', shiftKey: ${shiftKey}}));
      document.querySelector('.dock').dataset.state`);
    assert.equal(await pressQ(true), 'docked');
    assert.equal(await pressQ(false), 'stopping');
    await run(`scrollTo({top: document.querySelector('#features').offsetTop - 700, behavior: 'instant'})`);
    await settle();
    const headingY = () => run("document.querySelector('#features h2').getBoundingClientRect().top");
    const top = await headingY();
    await run("dispatchEvent(new Event('resize'))");
    await settle();
    assert.ok(Math.abs(await headingY() - top) < 0.01, 'Heading moved without scrolling');
    await motion('reduce');
    await settle();
    assert.equal(await run("document.querySelector('.strips').classList.contains('parked')"), false);
    await motion('no-preference');
    await settle();
    await run(`scrollTo({top: document.querySelector('.tour').offsetTop - 120, behavior: 'instant'})`);
    await settle();
    const before = await run('scrollY');
    await run("document.querySelector('[name=tour][value=preferences]').click()");
    assert.equal(await run('scrollY'), before);
    await run(`scrollTo({top: document.querySelector('.tour').offsetTop + 450, behavior: 'instant'})`);
    await settle();
    assert.equal(await selected(), 'docked');
    await resize(1200);
    await settle();
    assert.equal(await selected(), 'ready');
    await motion('reduce');
    await settle();
    assert.equal(await run(`(() => {
      const request = window.requestAnimationFrame;
      let calls = 0;
      window.requestAnimationFrame = () => ++calls;
      dispatchEvent(new Event('scroll'));
      window.requestAnimationFrame = request;
      return calls;
    })()`), 0);
    await run("document.querySelector('[name=tour][value=preferences]').click()");
    assert.equal(await selected(), 'preferences');
    await motion('no-preference');
    await settle();
    assert.equal(await selected(), 'ready');
    await resize(700, 320);
    await debug.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await run("document.documentElement.style.fontSize = '24px'");
    await settle();
    assert.ok(await run(`[...document.querySelectorAll('.chapters a')].every(link => {
      link.focus();
      const { left, right } = link.getBoundingClientRect();
      return document.activeElement === link && left >= 0 && right <= innerWidth;
    })`), 'A focused chapter is clipped');
    await run(`document.querySelector('.flow-foot').scrollIntoView({behavior: 'instant'})`);
    await settle();
    const progress = () => run("document.querySelector('.chapters i').getBoundingClientRect().right");
    const beforeEnd = await progress();
    await run("document.querySelector('[name=flow][value=end]').click()");
    await settle();
    assert.ok(await progress() > beforeEnd, 'Shorter instructions should advance chapter progress');
  } finally {
    debug.detach();
  }
}

async function smoke() {
  const fs = new InMemoryFileSystem();
  const clock = new FakeClock({ instantSleep: true });
  const runner = new FakeCommandRunner();
  const logger = new LogBuffer({ clock });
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
  runner.onExec(
    (c) => c.args[0] === '/GetCurrentDesktop',
    () => ({ stdout: "Current desktop: 'Work' (desktop number 1)\n" }),
  );
  const engine = new ThorEngine({
    dataDir: 'data',
    fs,
    clock,
    runner,
    logger,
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
  let saved = '';
  let saveResult: Promise<string | null> = Promise.resolve('report.json');
  const base = commands(engine, {
    ...fileDialogs(win),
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
    saveReport: async (text) => {
      saved = text;
      return saveResult;
    },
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
  let bootstrap = Promise.resolve();
  let failBootstrap = false;
  const handlers: Commands = {
    ...base,
    getInitialState: async () => {
      if (failBootstrap) throw Error('Display list unavailable');
      await bootstrap;
      return base.getInitialState();
    },
    selectDevice: async (serial) => {
      await switchGate;
      return base.selectDevice(serial);
    },
  };
  registerIPC(win, renderer, handlers);
  const ipcCounts = { state: 0, logs: 0 };
  const rawSend = page.send.bind(page);
  page.send = ((channel: string, ...args: unknown[]) => {
    if (channel === 'thor:onStateChange') ipcCounts.state += 1;
    else if (channel === 'thor:onLogsAppend') ipcCounts.logs += 1;
    return rawSend(channel, ...args);
  }) as typeof page.send;
  const detachEvents = forwardEngineEvents(engine, win, (s) =>
    page.send('thor:onSettingsChange', s),
  );
  await win.loadFile(renderer);
  const run = (script: string) => page.executeJavaScript(script);
  const afterPaint = () =>
    run('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
  const waitFor = (expr: string) =>
    run(
      `(async()=>{for(let i=0;i<100;i++){if(${expr})return;await new Promise(r=>setTimeout(r,20))}throw Error('Timed out: '+document.body.innerText)})()`,
    );
  const board = (name: string) => waitFor(`document.querySelector('[data-board="${name}"]')`);
  const click = (name: string) =>
    run(`[...document.querySelectorAll('button')].find(b=>b.textContent==='${name}').click()`);
  // The section shortcuts, as real key presses. The page counts them, so an ignored one still arrived.
  await run("window.heard=0;addEventListener('keydown',()=>window.heard++,true)");
  const chord = (keyCode: string, ...held: 'isautorepeat'[]) => {
    page.sendInputEvent({ type: 'keyDown', keyCode, modifiers: ['control', ...held] });
    page.sendInputEvent({ type: 'keyUp', keyCode, modifiers: ['control'] });
  };
  const ignoresChords = async (name: string) => {
    page.focus();
    await run('window.heard=0');
    for (const key of ['1', '2', ',', '3']) chord(key);
    await waitFor('window.heard===4');
    await afterPaint();
    assert.equal(await run("document.querySelector('[data-board]').dataset.board"), name);
  };
  assert.equal(
    await run("typeof require + ':' + typeof window.thorddd.invoke"),
    'undefined:undefined',
  );
  await board('onboarding-1');
  // Open Preferences in the tray waits for setup, and later keeps the pane that is already open.
  const openPreferences = () => page.send('thor:onOpenPreferences', null);
  openPreferences();
  await afterPaint();
  await board('onboarding-1');
  await ignoresChords('onboarding-1');
  await click('Get Started');
  await board('onboarding-2');
  await engine.pollDevicesOnce();
  await board('onboarding-3');
  await click('‹  Back');
  await board('onboarding-2');
  await engine.pollDevicesOnce();
  await afterPaint();
  assert.ok(await run("document.querySelector('[data-board=onboarding-2]') !== null"));
  attached = [second];
  await engine.pollDevicesOnce();
  await board('onboarding-3');
  assert.ok(await run(`document.body.innerText.includes('${second}')`));
  attached = [];
  await engine.pollDevicesOnce();
  await board('onboarding-2');
  await click('Continue');
  await board('onboarding-3');
  // Alt+Left goes back a step per press. The focus stays put, or leaves with Back for the next button.
  const altLeft = (...held: ('control' | 'shift' | 'isautorepeat')[]) => {
    page.sendInputEvent({ type: 'keyDown', keyCode: 'Left', modifiers: ['alt', ...held] });
    page.sendInputEvent({ type: 'keyUp', keyCode: 'Left', modifiers: ['alt'] });
  };
  const enter = () => {
    page.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    page.sendInputEvent({ type: 'char', keyCode: '\r' });
    page.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  };
  const focusedText = () => run('document.activeElement.textContent');
  page.focus();
  await run('window.heard=0');
  for (const held of ['control', 'shift', 'isautorepeat'] as const) altLeft(held);
  await waitFor('window.heard===3');
  await run(`(() => {
    const press = (target, options) => target.dispatchEvent(new KeyboardEvent('keydown',
      { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true, ...options }));
    press(document.body, { isComposing: true });
    press(document.body, { keyCode: 229 });
    const field = document.body.appendChild(document.createElement('input'));
    press(field);
    field.remove();
  })()`);
  await afterPaint();
  await board('onboarding-3');
  await run("document.querySelector('footer .row button').focus()");
  altLeft();
  await board('onboarding-2');
  assert.equal(await focusedText(), 'Continue');
  altLeft();
  await board('onboarding-1');
  assert.equal(await focusedText(), 'Get Started');
  altLeft();
  await afterPaint();
  await board('onboarding-1');
  for (const goBack of [altLeft, enter]) {
    enter();
    await board('onboarding-2');
    assert.equal(await focusedText(), 'Continue');
    await run("document.querySelector('.step button').focus()");
    goBack();
    await board('onboarding-1');
    assert.equal(await focusedText(), 'Get Started');
  }
  await click('Get Started');
  await click('Continue');
  await board('onboarding-3');
  attached = [first];
  status = 'device';
  await engine.pollDevicesOnce();
  await board('ready');
  openPreferences();
  await board('settings');
  await click('Video & Audio');
  await board('settings-video');
  openPreferences();
  await afterPaint();
  await board('settings-video');
  await click('Balanced');
  await waitFor("document.querySelector('input').value==='48'");
  assert.equal(engine.getSettings().preset, 'balanced');
  // The keys, the title bar and the tray all return to the pane that was open last.
  page.focus();
  for (const [open, name] of [
    [() => chord('1'), 'ready'],
    [() => chord('2'), 'settings-video'],
    [() => chord('2'), 'settings-video'],
    [() => chord('3'), 'diagnostics'],
    [() => chord(','), 'settings-video'],
    [() => click('Diagnostics'), 'diagnostics'],
    [openPreferences, 'settings-video'],
    [() => click('Companion'), 'ready'],
    [() => click('Preferences'), 'settings-video'],
  ] as const) {
    await open();
    await board(name);
  }
  await click('Companion');
  await board('ready');
  await click('Start Dual-Screen');
  await board('active');
  const topStream = runner.spawned[0]!;
  topStream.ignoreSigterm = true;
  runner.onExecOnce((c) => c.basename === 'tasklist', () => ({ exitCode: 1 }));
  await click('End Session');
  await board('ready');
  await waitFor("document.body.innerText.includes('Retry Cleanup')");
  topStream.closeCleanly();
  await click('Retry Cleanup');
  await waitFor("document.body.innerText.includes('Start Dual-Screen')");
  assert.equal(runner.spawned.length, 2);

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
  // The picked device keeps the focus, but takes no text, so the section keys still work from it.
  assert.equal(await run('document.activeElement.type'), 'radio');
  chord('3');
  await board('diagnostics');
  chord('1');
  await board('ready');
  let mark = runner.calls.length;
  await click('Start Dual-Screen');
  await board('active');
  assert.deepEqual(targeted(mark), [second]);
  await click('End Session');
  await board('ready');

  // While that Thor docks and is put back, the choice stays in place and takes no input.
  const holdNext = (arg: string) => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    runner.onExecOnce(
      (c) => c.args.includes(arg),
      () => gate.then(() => ({})),
    );
    return release;
  };
  const assertLocked = async (heading: string) => {
    await waitFor(`document.querySelector('h1')?.textContent==='${heading}'`);
    assert.equal(await run("document.querySelectorAll('.targets button').length"), 0);
    await ignoresChords(await run("document.querySelector('[data-board]').dataset.board"));
    await run(`${group}.querySelector('input:not(:checked)').click()`);
    await run(`window.thorddd.selectDevice('${first}')`);
    assert.equal(await run(`${group}.querySelectorAll('input:disabled').length`), 2);
    assert.equal(await run(`${group}.querySelector('label:has(:checked)').title`), second);
  };
  // Cancel after the first mutation so cleanup has a display to restore.
  const finishDock = holdNext('dismiss-keyguard');
  holdSwitch();
  await run(`${group}.querySelector('input:not(:checked)').click()`);
  await waitFor(`${start}.disabled`);
  const docking = engine.startDock();
  await waitFor(
    `${group}.getAttribute('aria-disabled')==='true'&&${group}.getAttribute('aria-busy')==='false'`,
  );
  finishSwitch();
  await assertLocked('Starting dual-screen mode');
  const finishRestore = holdNext('reset');
  const stopped = engine.stopSession();
  await assertLocked('Restoring display settings');
  finishDock();
  finishRestore();
  await docking;
  await stopped;
  await waitFor(`!${start}.disabled`);
  assert.equal(selected(), second);

  // With auto-dock on, a pick waits for Start instead of docking on the next poll.
  await engine.updateSettings({ general: { autoDockOnConnect: true } });
  for (const serial of [first, second]) {
    await run(`${group}.querySelector('label[title="${serial}"]').click()`);
    await waitFor(`!${start}.disabled&&${group}.querySelector('label:has(:checked)').title==='${serial}'`);
    await engine.pollDevicesOnce();
    assert.equal(selected(), serial);
  }
  await engine.updateSettings({ general: { autoDockOnConnect: false } });

  // Unplug before Start: the picked Thor leaves while its switch is still in flight.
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

  // Duplicate adds one copy, ready to be typed over, and does not change the setup in use.
  const inUse = engine.getSettings().preset;
  const rowNames = () => engine.getSettings().profiles.map((p) => p.name);
  await run(`document.querySelector('[aria-label="Duplicate Balanced"]').click()`);
  await waitFor(`document.activeElement.getAttribute('aria-label')==='New name for Balanced copy'`);
  await page.insertText('Rally');
  page.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
  page.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  await waitFor(`document.querySelector('[aria-label="Use Rally"]')`);
  assert.equal(await focused(), 'Rename Rally');
  assert.deepEqual(rowNames(), ['Couch', 'Rally']);
  assert.equal(engine.getSettings().preset, inUse);
  await run(`document.querySelector('[aria-label="Duplicate Couch"]').click()`);
  await waitFor(`document.activeElement.getAttribute('aria-label')==='New name for Couch copy'`);
  await page.insertText('Unsaved');
  await run(`document.activeElement.blur()`);
  await afterPaint();
  assert.deepEqual(rowNames(), ['Couch', 'Rally', 'Couch copy']);
  await run(`document.querySelector('[aria-label="New name for Couch copy"]').focus()`);
  await page.insertText(' edit');
  assert.equal(await run('document.activeElement.value'), 'Unsaved edit');
  page.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  page.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await afterPaint();
  assert.equal(await focused(), 'Rename Couch copy');
  assert.deepEqual(rowNames(), ['Couch', 'Rally', 'Couch copy']);
  // A profile saved by hand afterwards is not taken for a copy.
  await run(`document.querySelector('[aria-label="Profile name"]').focus()`);
  await page.insertText('Desk');
  await click('Save Profile');
  await waitFor(`document.querySelector('[aria-label="Use Desk"]')`);
  for (const { id } of engine.getSettings().profiles.slice(1)) await engine.deleteProfile(id);
  await waitFor(`document.querySelectorAll('[aria-label^="Use "]').length===1`);
  // Every duplicate button is locked from docking to cleanup, and so is the command behind it.
  const locks = `[...document.querySelectorAll('[aria-label^="Duplicate "]')].map(b=>b.disabled).join()`;
  const copyLocked = async () => {
    await waitFor(`${locks}==='true,true,true,true'`);
    await assert.rejects(run("window.thorddd.duplicatePreset('balanced')"), /locked during a session/);
  };
  const finishCopyDock = holdNext('dumpsys');
  await click('Rename');
  await page.insertText('Stale edit');
  const copyDocking = engine.startDock();
  await copyLocked();
  finishCopyDock();
  await copyDocking;
  await copyLocked();
  const finishCopyRestore = holdNext('reset');
  const copyStopping = engine.stopSession();
  await waitFor("document.querySelector('.prefs nav p').textContent.includes('Locked')");
  await copyLocked();
  finishCopyRestore();
  await copyStopping;
  await waitFor(`${locks}==='false,false,false,false'`);
  assert.deepEqual(rowNames(), ['Couch']);

  // Arrow keys and a drag move a screen the same way, and the readout follows both.
  await click('Displays');
  await board('settings');
  const top = `document.querySelector('[role=slider][aria-label="Top screen"]')`;
  const spots = `[...document.querySelectorAll('.readout dt')].map(d=>d.textContent).join()`;
  const home = 'Top · Monitor 1 · Primary,Bottom · Monitor 2 · Below primary';
  const swapped = 'Top · Monitor 2 · Below primary,Bottom · Monitor 1 · Primary';
  const pressKey = (keyCode: string) => {
    page.sendInputEvent({ type: 'keyDown', keyCode });
    page.sendInputEvent({ type: 'keyUp', keyCode });
  };
  assert.equal(await run(spots), home);
  page.focus();
  // The sidebar is one Tab stop. Its keys move through the panes, and the focus follows.
  const tab = "document.querySelector('[role=tab][aria-selected=true]')";
  await run(`${tab}.focus()`);
  for (const [key, name, pane] of [
    ['Down', 'Video & Audio', 'settings-video'],
    ['End', 'General', 'settings-general'],
    ['Down', 'Displays', 'settings'],
    ['Up', 'General', 'settings-general'],
    ['Up', 'Devices', 'settings-devices'],
    ['Home', 'Displays', 'settings'],
  ] as const) {
    pressKey(key);
    await board(pane);
    assert.equal(await focused(), name);
    assert.equal(await run(`${tab}===document.activeElement`), true);
    assert.equal(await run(`document.querySelectorAll('[role=tab][tabindex="0"]').length`), 1);
  }
  await run(`${top}.focus()`);
  // Nothing is on this side, so the screen stays.
  pressKey('Left');
  pressKey('Down');
  await waitFor(`${spots}==='${swapped}'`);
  assert.equal(await run(`document.activeElement===${top}`), true);
  assert.equal(
    await run(`${top}.getAttribute('aria-valuetext')`),
    'Monitor 2, Below primary, 1920 × 1080, 96 dpi',
  );
  const byKeyboard = engine.getSettings().display;
  assert.deepEqual([byKeyboard.topMonitorId, byKeyboard.bottomMonitorId], ['2', '1']);
  pressKey('Up');
  await waitFor(`${spots}==='${home}'`);
  const center = (selector: string) =>
    run(`(()=>{const r=document.querySelector('${selector}').getBoundingClientRect();
      return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
  // Moves slide into place, so wait for the tiles to settle before aiming at one.
  await run("Promise.all(document.getAnimations().map(a=>a.finished))");
  const from = await center('.monitor.peaks');
  const to = await center('.monitor.valley');
  const preview = async () => {
    await run("Promise.all(document.getAnimations().map(a=>a.finished))");
    page.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...from });
    page.sendInputEvent({ type: 'mouseMove', modifiers: ['leftButtonDown'], ...to });
    await waitFor(`${spots}==='${swapped}'`);
  };
  const release = () => page.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...to });
  for (const cancel of [
    () => pressKey('Escape'),
    () => run(`${top}.dispatchEvent(new PointerEvent('pointercancel',{bubbles:true,pointerId:1}))`),
    () => run("window.dispatchEvent(new Event('blur'))"),
    () => engine.startDock(),
  ]) {
    await preview();
    await cancel();
    await afterPaint();
    assert.equal(await run(spots), home, String(cancel));
    release();
    if (engine.getSnapshot().state === 'ActiveSession') await engine.stopSession();
    await waitFor("document.querySelector('.prefs fieldset:not(:disabled)')");
    assert.equal(engine.getSettings().display.topMonitorId, '1');
  }
  // A device preset can swap the pair under a held pointer.
  await preview();
  await engine.updateSettings({ display: { topMonitorId: '2', bottomMonitorId: '1' } });
  await waitFor(`${top}.getAttribute('aria-valuenow')==='2'`);
  await afterPaint();
  assert.equal(await run("document.querySelector('.monitor.held')===null"), true);
  page.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...from });
  await afterPaint();
  assert.equal(engine.getSettings().display.topMonitorId, '2');
  await engine.updateSettings({ display: { topMonitorId: '1', bottomMonitorId: '2' } });
  await waitFor(`${spots}==='${home}'`);

  // The release can arrive at a different point from the last move.
  await preview();
  page.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...from });
  await afterPaint();
  assert.equal(await run(spots), home);
  assert.equal(engine.getSettings().display.topMonitorId, '1');
  // The readout shows where the screens would land before anything is saved.
  await preview();
  assert.equal(engine.getSettings().display.topMonitorId, '1');
  release();
  await waitFor(`${top}.getAttribute('aria-valuenow')==='2'`);
  assert.deepEqual(engine.getSettings().display, byKeyboard);
  // A display change cancels the old preview. A third monitor uses physical pixels even at 150%.
  pressKey('Up');
  await waitFor(`${spots}==='${home}'`);
  await preview();
  const monitors = await engine.getMonitors();
  const left = {
    id: '3', label: 'Left', isPrimary: false, scaleFactor: 1.5,
    dipBounds: { x: -1280, y: -160, width: 1280, height: 720 },
    physicalBounds: { x: -1920, y: -240, width: 1920, height: 1080 },
  };
  page.send('thor:onDisplaysChanged', [...monitors, left]);
  await waitFor("document.querySelectorAll('.slot').length===3");
  assert.equal(await run(spots), home);
  release();
  await run(`${top}.focus()`);
  pressKey('Left');
  const leftReadout = "document.querySelector('.readout dd').textContent";
  await waitFor(`${leftReadout}==='1920 × 1080 at -1920, -240 · 144 dpi'`);
  const third = engine.getSettings().display;
  assert.equal(third.topMonitorId, '3');
  pressKey('Right');
  await waitFor(`${spots}==='${home}'`);
  await run("Promise.all(document.getAnimations().map(a=>a.finished))");
  const startPoint = await center('.monitor.peaks');
  const endPoint = await center('.slot:has(b)');
  page.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...startPoint });
  page.sendInputEvent({ type: 'mouseMove', modifiers: ['leftButtonDown'], ...endPoint });
  await waitFor(`${leftReadout}==='1920 × 1080 at -1920, -240 · 144 dpi'`);
  page.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...endPoint });
  await waitFor(`${top}.getAttribute('aria-valuenow')==='3'`);
  assert.deepEqual(engine.getSettings().display, third);
  page.send('thor:onDisplaysChanged', monitors);
  await engine.updateSettings({ display: { mappingMode: 'auto', topMonitorId: null, bottomMonitorId: null } });

  // Window mode and screen-off save from real clicks, and take none from docking to cleanup.
  const clickAt = async (selector: string, clickCount = 1) => {
    const at = await center(selector);
    page.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount, ...at });
    page.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount, ...at });
  };
  const doubleClick = async (selector: string) => {
    const at = await center(selector);
    for (const clickCount of [1, 2])
      for (const type of ['mouseDown', 'mouseUp'] as const)
        page.sendInputEvent({ type, button: 'left', clickCount, ...at });
  };
  const windowMode = (n: number) => `[aria-label="Window mode"] button:nth-child(${n})`;
  const picked = `document.querySelector('[aria-label="Window mode"] [aria-pressed=true]').textContent`;
  const screensOff = '[role=switch][aria-label="Turn off handheld screens"]';
  const isOff = `document.querySelector('${screensOff}').getAttribute('aria-checked')`;
  const fits = () =>
    run(`[...document.querySelectorAll('.prefs fieldset > *, .prefs section > :not(fieldset)')].at(-1).getBoundingClientRect().bottom<=innerHeight-24`);
  const onTop = '[role=switch][aria-label="Keep windows on top"]';
  const isOnTop = `document.querySelector('${onTop}').getAttribute('aria-checked')`;
  assert.equal(await run(picked), 'Auto');
  assert.equal(await fits(), true, 'Displays should fit without scrolling');
  const save = fs.writeFileAtomic;
  const rejectSave = async () => { throw Error('STORAGE_FAILED'); };
  const notice = "document.querySelector('.prefs nav [role=status]').textContent";
  // Two monitors on Auto are full screen, where there is no window to keep on top.
  await clickAt(onTop);
  await afterPaint();
  assert.equal(await run(`document.querySelector('${onTop}').disabled`), true);
  assert.equal(engine.getSettings().display.alwaysOnTop, false);
  fs.writeFileAtomic = rejectSave;
  await clickAt(windowMode(3));
  await waitFor(`${notice}.includes('Could not save')`);
  assert.equal(await run(picked), 'Auto');
  fs.writeFileAtomic = save;
  await run(`document.querySelector('${windowMode(3)}').focus()`);
  pressKey('Space');
  await waitFor(`${picked}==='Windowed'`);
  await waitFor(`!${notice}.includes('Could not save')`);
  assert.equal(engine.getSettings().display.windowMode, 'windowed');
  fs.writeFileAtomic = rejectSave;
  await clickAt(onTop);
  await waitFor(`${notice}.includes('Could not save')`);
  assert.equal(await run(isOnTop), 'false');
  fs.writeFileAtomic = save;
  await run(`document.querySelector('${onTop}').focus()`);
  pressKey('Space');
  await waitFor(`${isOnTop}==='true'`);
  await waitFor(`!${notice}.includes('Could not save')`);
  assert.equal(engine.getSettings().display.alwaysOnTop, true);
  await click('Video & Audio');
  await board('settings-video');
  assert.equal(await run(isOff), 'false');
  assert.equal(await fits(), true, 'Video & Audio should fit without scrolling');
  fs.writeFileAtomic = rejectSave;
  await clickAt(screensOff);
  await waitFor(`${notice}.includes('Could not save')`);
  assert.equal(await run(isOff), 'false');
  fs.writeFileAtomic = save;
  await run(`document.querySelector('${screensOff}').focus()`);
  pressKey('Space');
  await waitFor(`${isOff}==='true'`);
  await waitFor(`!${notice}.includes('Could not save')`);
  assert.equal(engine.getSettings().stream.turnScreenOff, true);
  const chosen = engine.getSettings();
  const bothLocked = async (state: string) => {
    assert.equal(engine.getSnapshot().state, state);
    await waitFor(`document.querySelector('${screensOff}').matches(':disabled')`);
    await assert.rejects(run('window.thorddd.updateSettings({stream:{turnScreenOff:false}})'), /locked during a session/);
    await assert.rejects(run('window.thorddd.updateSettings({display:{windowMode:"auto"}})'), /locked during a session/);
    await clickAt(screensOff);
    await click('Displays');
    await board('settings');
    assert.equal(await run(`document.querySelectorAll('[aria-label="Window mode"] button:disabled').length`), 3);
    await clickAt(windowMode(2));
    assert.equal(await run(`document.querySelector('${onTop}').matches(':disabled')`), true, state);
    await assert.rejects(run('window.thorddd.updateSettings({display:{alwaysOnTop:false}})'), /locked during a session/);
    await clickAt(onTop);
    await afterPaint();
    assert.equal(await run(picked), 'Windowed', state);
    assert.equal(await run(isOnTop), 'true', state);
    if (state === 'ActiveSession') {
      const bottomReadout = "document.querySelector('.readout div:last-child dd').textContent";
      page.send('thor:onDisplaysChanged', monitors.slice(0, 1));
      await waitFor(`${bottomReadout}==='Disconnected'`);
      assert.equal(await run(picked), 'Windowed');
      page.send('thor:onDisplaysChanged', monitors);
      await waitFor(`${bottomReadout}==='1920 × 1080 at 0, 1440 · 96 dpi'`);
    }
    await click('Video & Audio');
    await board('settings-video');
    assert.equal(await run(isOff), 'true', state);
    assert.equal(engine.getSettings(), chosen, state);
  };
  const launches = runner.calls.length;
  const finishModeDock = holdNext('dumpsys');
  const modeDocking = engine.startDock();
  await bothLocked('Docking');
  finishModeDock();
  await modeDocking;
  await bothLocked('ActiveSession');
  const streams = runner.calls.slice(launches).filter((c) => c.kind === 'spawn');
  assert.deepEqual(
    streams.map(({ args }) =>
      ['--turn-screen-off', '--fullscreen', '--always-on-top'].map((flag) => args.includes(flag)),
    ),
    [
      [true, false, true],
      [false, false, true],
    ],
  );
  await click('Companion');
  await board('active');
  const session = "document.querySelector('.session')";
  assert.equal(await run(`${session}.querySelector('.targets p').textContent`), 'OLED off · Windowed · Always on top');
  assert.equal(await run(`${session}.scrollHeight<=${session}.clientHeight`), true);
  await click('Preferences');
  await click('Video & Audio');
  const finishModeRestore = holdNext('reset');
  const modeStopping = engine.stopSession();
  await bothLocked('CleaningUp');
  finishModeRestore();
  await modeStopping;
  await waitFor("document.querySelector('.prefs fieldset:not(:disabled)')");
  await clickAt(screensOff);
  await waitFor(`${isOff}==='false'`);
  await click('Displays');
  await board('settings');
  await clickAt(onTop);
  await waitFor(`${isOnTop}==='false'`);
  await clickAt(windowMode(1));
  await waitFor(`${picked}==='Auto'`);
  await click('Profiles');
  await board('settings-profiles');

  await doubleClick('[aria-label="Delete Couch"]');
  await afterPaint();
  assert.equal(await focused(), 'Cancel');
  assert.deepEqual(rowNames(), ['Couch']);
  await click('Cancel');
  const profileName = `document.querySelector('[aria-label="Profile name"]')`;
  await run(`${profileName}.focus()`);
  await page.insertText('Keep this');
  fs.writeFileAtomic = rejectSave;
  await click('Save Profile');
  await waitFor(`${notice}.includes('Could not save')`);
  assert.equal(await run(`${profileName}.value`), 'Keep this');
  fs.writeFileAtomic = save;

  // Choosing a profile from the keyboard leaves focus on the button that chose it.
  await engine.applyPreset('balanced');
  const use = `document.querySelector('[aria-label="Use Couch"]')`;
  await waitFor(`${use}.getAttribute('aria-pressed')==='false'`);
  page.focus();
  await run(`${use}.focus()`);
  page.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
  page.sendInputEvent({ type: 'char', keyCode: '\r' });
  page.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  await waitFor(`${use}.textContent==='In use'`);
  assert.equal(await focused(), 'Use Couch');

  // A tray start can lock Preferences while the keyboard is still on Use.
  await engine.startDock();
  await waitFor("document.querySelector('.prefs nav p').textContent.includes('Locked')");
  await engine.applyPreset('maximum-99m');
  await afterPaint();
  assert.equal(await run(`${use}.textContent`), 'In use');
  assert.equal(await run(`document.activeElement===${use}`), true);
  await run(`${use}.click()`);
  assert.equal((await run('window.thorddd.getInitialState()')).settings.preset, 'maximum-99m');
  await engine.stopSession();
  await waitFor(`${use}.textContent==='Use'`);
  assert.equal(await focused(), 'Use Couch');

  // Name the connected Thor and give it a preset, which is selected at once because it is ready.
  await click('Devices');
  await board('settings-devices');
  await click('Rename');
  assert.equal(await focused(), 'Nickname for Ayn Thor');
  await page.insertText('Backup Handheld');
  await run(`for (const key of ['Enter','Escape']) document.activeElement.dispatchEvent(
    new KeyboardEvent('keydown', {key, isComposing:true, bubbles:true}))`);
  await afterPaint();
  assert.equal(await focused(), 'Nickname for Ayn Thor');
  fs.writeFileAtomic = rejectSave;
  await click('Save Name');
  await waitFor(`${notice}.includes('Could not save')`);
  assert.equal(await run("document.querySelector('.profiles input').value"), 'Backup Handheld');
  fs.writeFileAtomic = save;
  page.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
  page.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  const ownPreset = `document.querySelector('select[aria-label="Preset for Backup Handheld"]')`;
  await waitFor(ownPreset);
  assert.equal(await focused(), 'Rename Backup Handheld');
  await run(
    `${ownPreset}.value='Balanced';${ownPreset}.dispatchEvent(new Event('change',{bubbles:true}))`,
  );
  await waitFor(`${ownPreset}.value==='Balanced'`);
  assert.deepEqual(engine.getSettings().devices, {
    [second]: { nickname: 'Backup Handheld', preset: 'balanced' },
  });
  await click('Companion');
  await waitFor("document.querySelector('h1')?.textContent==='Backup Handheld is ready'");
  assert.equal(engine.getSettings().preset, 'balanced');
  await click('Preferences');
  await click('Devices');
  // A tray start, another rename, or unplugging a saved device ends the current edit.
  await click('Rename');
  await page.insertText('unsaved');
  await engine.startDock();
  await waitFor("document.querySelector('.prefs section[inert]')");
  assert.equal(await run(`Boolean(${ownPreset})`), true);
  await engine.stopSession();
  await waitFor("document.querySelector('.prefs section:not([inert])')");
  await click('Rename');
  await engine.updateDevice(second, { nickname: 'Spare' });
  const spare = `document.querySelector('select[aria-label="Preset for Spare"]')`;
  await waitFor(spare);
  await click('Rename');
  attached = [];
  await engine.pollDevicesOnce();
  await waitFor(`${spare} && !document.body.innerText.includes('Connected')`);
  await click('Clear');
  await waitFor("document.body.innerText.includes('No devices yet.')");
  assert.deepEqual(engine.getSettings().devices, {});
  attached = ['__proto__'];
  await engine.pollDevicesOnce();
  const sameName = await engine.saveProfile('Keep current preset');
  await run(`window.thorddd.updateDevice('__proto__', {nickname:'Spare',preset:'${sameName.preset}'})`);
  await waitFor(spare);
  // A profile can have the same name as the option that clears just the preset.
  await run(`${spare}.selectedIndex=0;${spare}.dispatchEvent(new Event('change',{bubbles:true}))`);
  await waitFor(`${spare}.selectedIndex===0`);
  assert.deepEqual(engine.getSettings().devices['__proto__'], { nickname: 'Spare', preset: null });
  await click('Clear');
  await waitFor(`${spare}===null`);
  attached = [second];
  await engine.pollDevicesOnce();

  // Record a new stop shortcut with real key presses, which stay on the one button.
  await click('General');
  await board('settings-general');
  const stopKeys = () => engine.getSettings().general.globalStopShortcut;
  const recorder = "document.querySelector('.shortcut')";
  const line = `${recorder}.closest('div:has(> div [role=status])').querySelector('[role=status]')`;
  const idle = () => waitFor(`${recorder}.textContent.includes('Change')`);
  const press = (keyCode: string, ...modifiers: ('control' | 'alt' | 'shift')[]) => {
    page.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    if (keyCode === 'Enter') page.sendInputEvent({ type: 'char', keyCode: '\r', modifiers });
    page.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  };
  const startRecording = async (key = 'Space') => {
    await run(`${recorder}.querySelector('button:last-of-type').focus()`);
    press(key);
    await waitFor(`${recorder}.textContent==='Press keys…Cancel'`);
    assert.equal(await run(`${line}.textContent`), SHORTCUT_HINT);
  };
  page.focus();

  // How ThorDDD starts saves from a real click. It does not touch the streams, so a session leaves it open.
  const minimized = '[role=switch][aria-label="Start minimized to the system tray"]';
  const startsMinimized = `document.querySelector('${minimized}').getAttribute('aria-checked')`;
  assert.equal(await fits(), true, 'General should fit without scrolling');
  assert.equal(await run(startsMinimized), 'false');
  await clickAt(minimized);
  await waitFor(`${startsMinimized}==='true'`);
  assert.equal(engine.getSettings().general.startMinimized, true);
  await engine.startDock();
  await waitFor(`${line}.textContent==='Locked until the session ends'`);
  assert.equal(await run("document.querySelectorAll('.shortcut').length"), 1);
  const guide = "[...document.querySelectorAll('button')].find(b=>b.textContent==='Run Setup Guide Again')";
  assert.equal(await run(`${guide}.disabled`), true);
  await run(`document.querySelector('${minimized}').focus()`);
  pressKey('Space');
  await waitFor(`${startsMinimized}==='false'`);
  assert.equal(engine.getSettings().general.startMinimized, false);
  await engine.stopSession();
  await idle();
  assert.equal(await run(`${guide}.disabled`), false);

  await startRecording('Enter');
  await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',
    {key:'Process',keyCode:229,bubbles:true,cancelable:true}))`);
  await afterPaint();
  assert.equal(await run(`${line}.textContent`), SHORTCUT_HINT);
  press('Q');
  await waitFor(`${line}.textContent.startsWith('Add Ctrl or Alt')`);
  // The sidebar keys belong to the recorder here, not to the sidebar.
  for (const key of ['Up', 'Home']) press(key);
  await afterPaint();
  await board('settings-general');
  assert.equal(await run(`${recorder}.textContent`), 'Press keys…Cancel');
  press('F4', 'alt');
  await waitFor(`${line}.textContent.startsWith('Windows already uses Alt+F4')`);
  assert.equal(await run(`${line}.className`), 'warn');
  press('Escape');
  await idle();
  assert.equal(await focused(), 'Change emergency stop shortcut');
  assert.equal(stopKeys(), 'CommandOrControl+Shift+Q');
  // Moving the focus away cancels, by keyboard or by clicking something else.
  await startRecording();
  press('Tab');
  await idle();
  await startRecording();
  await click('Cancel');
  await idle();
  // A section shortcut can be recorded, and holding it down afterwards does not leave the pane.
  await startRecording();
  chord('3');
  await waitFor(`${recorder}.textContent==='Ctrl3ResetChange'`);
  await run('window.heard=0');
  chord('3', 'isautorepeat');
  await waitFor('window.heard===1');
  await afterPaint();
  await board('settings-general');
  // Releasing Space after a capture must not press the button again.
  await startRecording();
  press('Space', 'control');
  await waitFor(`${recorder}.textContent==='CtrlSpaceResetChange'`);
  await afterPaint();
  assert.equal(await run(`${recorder}.textContent`), 'CtrlSpaceResetChange');
  // A rejected settings write leaves the saved keys visible and lets the user retry.
  const write = fs.writeFileAtomic;
  const failWrite = async () => {
    throw Error('STORAGE_FAILED');
  };
  fs.writeFileAtomic = failWrite;
  await startRecording();
  press('F9', 'control', 'alt');
  await waitFor(`${line}.textContent==='Could not save the shortcut. Try again.'`);
  assert.equal(await run(`${recorder}.textContent`), 'CtrlSpaceResetChange');
  assert.equal(stopKeys(), 'CommandOrControl+Space');
  assert.equal(await focused(), 'Change emergency stop shortcut');
  fs.writeFileAtomic = write;
  await startRecording();
  press('F9', 'control', 'alt');
  await waitFor(`${recorder}.textContent==='CtrlAltF9ResetChange'`);
  assert.equal(stopKeys(), 'CommandOrControl+Alt+F9');
  assert.equal(await focused(), 'Change emergency stop shortcut');
  // A tray start ends the recording, and the lock ignores keys until the session is over.
  await startRecording();
  await engine.startDock();
  await waitFor(`${line}.textContent==='Locked until the session ends'`);
  assert.equal(await run(`${recorder}.querySelectorAll('button:disabled').length`), 2);
  press('F8', 'control');
  await engine.stopSession();
  await waitFor(`${recorder}.querySelectorAll('button:disabled').length===0`);
  assert.equal(await run(`${recorder}.textContent`), 'CtrlAltF9ResetChange');
  assert.equal(stopKeys(), 'CommandOrControl+Alt+F9');
  await click('Reset');
  await waitFor(`${recorder}.textContent==='CtrlShiftQChange'`);
  assert.equal(stopKeys(), 'CommandOrControl+Shift+Q');
  assert.equal(await focused(), 'Change emergency stop shortcut');
  // Electron can parse every key the recorder accepts. This only asks, and registers nothing.
  assert.throws(() => globalShortcut.isRegistered('Ctrl+Nonsense'));
  for (const key of SHORTCUT_KEYS)
    assert.equal(globalShortcut.isRegistered(shortcutLabel(`CommandOrControl+Alt+Shift+${key}`)), false);

  // Back up, change things, look at the backup, then restore it. Only the native dialogs are stubs.
  const files = await mkdtemp(join(tmpdir(), 'thor-backup-'));
  try {
    const backup = join(files, 'my-backup.json');
    const broken = join(files, 'broken.json');
    await writeFile(broken, '{"format": "thorddd-settings", ');
    let opened = [backup];
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: backup });
    dialog.showOpenDialog = async () => ({ canceled: !opened.length, filePaths: opened });
    const status = (row: 'backup' | 'reset') =>
      `document.querySelectorAll('.prefs section [role=status]')[${row === 'backup' ? 1 : 2}]`;
    const says = (row: 'backup' | 'reset', text: string) =>
      waitFor(`${status(row)}.textContent===${JSON.stringify(text)}`);

    await engine.updateDevice(second, { nickname: 'Travel' });
    const exported = engine.getSettings();
    await click('Export…');
    await says('backup', 'Saved my-backup.json');
    assert.deepEqual(JSON.parse(await readFile(backup, 'utf8')).settings.profiles, exported.profiles);
    await click('Import…');
    await says('backup', 'my-backup.json matches your current settings');

    await engine.updateSettings({
      general: { theme: 'dark', globalStopShortcut: 'CommandOrControl+Alt+F9' },
    });
    await engine.saveProfile('After the backup');
    const changed = engine.getSettings();
    assert.equal(nativeTheme.themeSource, 'dark');
    // A second click can land on Restore as soon as the file picker returns.
    await clickAt('[aria-label="Import settings…"]');
    await waitFor("document.activeElement.textContent==='Cancel'");
    await clickAt('[aria-label^="Restore settings from"]', 2);
    await afterPaint();
    assert.equal(engine.getSettings(), changed);
    assert.equal(await focused(), 'Cancel', 'Restore double-click focus');
    press('Escape');
    await afterPaint();
    assert.equal(await focused(), 'Import settings…');
    await click('Import…');
    await says(
      'backup',
      `Profiles: ${changed.profiles.length} → ${exported.profiles.length} · Preset: ${
        exported.profiles.find((p) => p.id === exported.preset)?.name
      } · Theme: system · Shortcut: Ctrl+Shift+Q`,
    );
    assert.equal(await focused(), 'Cancel');
    await click('Cancel');
    assert.equal(await focused(), 'Import settings…');
    assert.equal(engine.getSettings(), changed);
    await click('Import…');
    await waitFor("document.activeElement.textContent==='Cancel'");
    fs.writeFileAtomic = failWrite;
    await click('Restore');
    await says('backup', 'Could not restore the backup. Import it again.');
    assert.equal(engine.getSettings(), changed);
    assert.equal(await focused(), 'Import settings…');
    fs.writeFileAtomic = write;
    await click('Import…');
    await waitFor("document.activeElement.textContent==='Cancel'");
    await click('Restore');
    await says('backup', 'Restored my-backup.json');
    assert.equal(nativeTheme.themeSource, 'system');
    assert.equal(await focused(), 'Import settings…');
    assert.deepEqual(engine.getSettings(), exported);
    await waitFor(`${recorder}.textContent==='CtrlShiftQChange'`);

    const choose = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => {
      throw Error('Could not show dialog');
    };
    await click('Import…');
    await says('backup', 'Could not open the backup. Try importing it again.');
    dialog.showOpenDialog = choose;
    opened = [broken];
    await click('Import…');
    await says('backup', 'That file is not valid JSON.');
    assert.ok(await run(`${status('backup')}.classList.contains('warn')`));
    // The error goes away when a session starts, so it cannot hide why Import is disabled.
    await engine.startDock();
    await says('backup', 'Import is locked until the session ends');
    await engine.stopSession();
    const disabled = (name: string) =>
      `document.querySelector('button[aria-label="${name}"]').disabled`;
    await waitFor('!' + disabled('Import settings…'));
    let finish = () => {};
    let pending = new Promise<void>((resolve) => (finish = resolve));
    dialog.showOpenDialog = async () => {
      await pending;
      return { canceled: !opened.length, filePaths: opened };
    };
    opened = [];
    await clickAt('[aria-label="Import settings…"]');
    await waitFor(disabled('Import settings…'));
    finish();
    await waitFor('!' + disabled('Import settings…'));
    await says('backup', 'Profiles, devices and preferences in one file');
    assert.equal(await focused(), 'Import settings…');

    // A late dialog reply must not hide the session lock.
    pending = new Promise<void>((resolve) => (finish = resolve));
    opened = [backup];
    await click('Import…');
    await waitFor(disabled('Import settings…'));
    assert.ok(await run(disabled('Export settings…')));
    assert.ok(await run(disabled('Reset to defaults…')));
    await engine.startDock();
    await says('backup', 'Import is locked until the session ends');
    finish();
    await waitFor('!' + disabled('Export settings…'));
    await says('backup', 'Import is locked until the session ends');
    dialog.showOpenDialog = choose;
    await engine.stopSession();
    await waitFor('!' + disabled('Import settings…'));

    // Reset replaces the preview. A session dismisses confirmation and still allows an export.
    await engine.updateSettings({ general: { theme: 'light' } });
    await click('Import…');
    await waitFor("document.activeElement.textContent==='Cancel'");
    await engine.updateSettings({ general: { theme: 'dark' } });
    await afterPaint();
    assert.equal(await run(`document.querySelector('[aria-label^="Restore settings"]')===null`), true);
    await click('Import…');
    await waitFor("document.activeElement.textContent==='Cancel'");
    await click('Reset…');
    await says('reset', 'Deletes saved profiles and device names. No undo.');
    assert.equal(await run(`document.querySelector('[aria-label^="Restore settings"]')`), null);
    const beforeSession = engine.getSettings();
    await engine.startDock();
    await says('backup', 'Import is locked until the session ends');
    await says('reset', 'Locked until the session ends');
    for (const request of ['importSettings', 'restoreSettings', 'resetSettings'])
      await assert.rejects(run(`window.thorddd.${request}()`), /locked during a session/);
    assert.equal(engine.getSettings(), beforeSession);
    // Exports are available during sessions and can finish after cleanup.
    const saveDialog = dialog.showSaveDialog;
    const pendingExport = new Promise<void>((resolve) => (finish = resolve));
    dialog.showSaveDialog = async () => {
      await pendingExport;
      return { canceled: false, filePath: backup };
    };
    await click('Export…');
    await waitFor(disabled('Export settings…'));
    await engine.stopSession();
    await says('reset', 'Clears profiles, device names and preferences');
    finish();
    await says('backup', 'Saved my-backup.json');
    dialog.showSaveDialog = saveDialog;
    assert.equal(await run("[...document.querySelectorAll('button')].some(b=>b.textContent==='Restore')"), false);

    // Reset asks first, and the setup guide does not come back.
    await doubleClick('[aria-label="Reset to defaults…"]');
    await afterPaint();
    assert.equal(engine.getSettings(), beforeSession);
    assert.equal(await focused(), 'Cancel', 'Reset double-click focus');
    press('Escape');
    await waitFor("document.activeElement.getAttribute('aria-label')==='Reset to defaults…'");
    await click('Reset…');
    assert.equal(await focused(), 'Cancel');
    await click('Cancel');
    assert.equal(await focused(), 'Reset to defaults…');
    await click('Reset…');
    await waitFor("document.activeElement.textContent==='Cancel'");
    fs.writeFileAtomic = failWrite;
    await click('Reset All Settings');
    await says('reset', 'Could not save the defaults. Try resetting again.');
    assert.equal(engine.getSettings(), beforeSession);
    assert.equal(nativeTheme.themeSource, 'dark');
    assert.equal(await focused(), 'Reset to defaults…');
    fs.writeFileAtomic = write;
    await click('Reset…');
    await click('Reset All Settings');
    await says('reset', 'All settings are back to their defaults');
    assert.equal(nativeTheme.themeSource, 'system');
    assert.equal(await focused(), 'Reset to defaults…');
    assert.deepEqual(engine.getSettings(), {
      ...createDefaultSettings(),
      onboardingCompleted: true,
    });
    await engine.updateSettings({ general: { theme: 'light' } });
  } finally {
    await rm(files, { recursive: true, force: true });
  }

  // A number out of range becomes the closest allowed one.
  await click('Video & Audio');
  await board('settings-video');
  const bitrate = `document.querySelector('input[aria-label="Top screen bitrate, Mbps"]')`;
  await run(`${bitrate}.focus()`);
  for (const key of ['Up', 'Down', 'Home', 'End']) pressKey(key);
  await afterPaint();
  await board('settings-video');
  assert.equal(await run(`document.activeElement===${bitrate}`), true);
  await run(`${bitrate}.value='999';${bitrate}.blur()`);
  await waitFor(`${bitrate}.value==='150'`);
  assert.equal(engine.getSettings().stream.topBitrateMbps, 150);

  // A target opens Displays from the pointer or the keyboard, whichever pane was open last.
  const rows = () =>
    run(`(() => {const {top}=document.querySelector('.targets').getBoundingClientRect();
      return [...document.querySelectorAll('.target > *')].map(e=>{const r=e.getBoundingClientRect();return [r.x,r.y-top,r.width,r.height]})})()`);
  await click('Companion');
  await board('ready');
  const unlocked = await rows();
  for (const [row, key] of [[1], [2, 'Enter'], [1, 'Space']] as const) {
    await click('Preferences');
    await click('Video & Audio');
    await board('settings-video');
    await click('Companion');
    await board('ready');
    if (key) {
      await run(`document.querySelector('.target:nth-child(${row})').focus()`);
      press(key);
    } else await clickAt(`.target:nth-child(${row})`);
    await board('settings');
    await click('Companion');
    await board('ready');
  }
  // One more session, so the log is longer than its panel. The targets keep their place, and only read.
  await click('Start Dual-Screen');
  await board('active');
  assert.deepEqual(await rows(), unlocked);
  await clickAt('.target:nth-child(1)');
  await afterPaint();
  await board('active');
  assert.equal(await run("document.querySelectorAll('.targets button').length"), 0);
  await click('End Session');
  await board('ready');
  await click('Diagnostics');
  await board('diagnostics');
  // Every run above is listed, newest first, and a run that ends now joins the open list.
  const sessions = () =>
    run(
      "[...document.querySelectorAll('.sessions tbody tr')].map(r=>[r.cells[2].textContent,r.cells[3].textContent])",
    );
  const before = await sessions();
  assert.equal(before.length, engine.getRecentSessions().length);
  assert.deepEqual(before[0], ['Custom', 'Clean exit']);
  const newest = engine.getRecentSessions()[0]!.sessionId;
  await engine.startDock();
  runner.spawned.at(-1)?.crash(1, 'ERROR: lost');
  await waitFor("document.querySelector('.sessions tbody tr').cells[3].textContent==='Error'");
  // The list is capped, so check that the last run moved down one place.
  assert.equal(engine.getRecentSessions()[1]!.sessionId, newest);
  assert.deepEqual((await sessions())[1], before[0]);
  await engine.dismissError();
  const log = "document.querySelector('.logs')";
  assert.ok(await run(`${log}.scrollHeight>${log}.clientHeight`), 'The log should overflow');
  assert.ok(
    await run(`${log}.scrollHeight-${log}.scrollTop-${log}.clientHeight<2`),
    'The log should open at its newest line',
  );
  await click('Errors');
  await waitFor(`${log}.textContent==='No errors.'`);
  const reported = (text: string) =>
    waitFor(`[...document.querySelectorAll('[role=status]')].some(s=>s.textContent==='${text}')`);
  await click('Copy');
  await reported('Copied to the clipboard');
  await click('Save…');
  await reported('Saved report.json');
  saveResult = Promise.resolve(null);
  await click('Save…');
  await reported('Serials, names and addresses removed');

  // A late save must not replace feedback for the newer clipboard action.
  let finishSave!: (file: string) => void;
  saveResult = new Promise((resolve) => {
    finishSave = resolve;
  });
  await click('Save…');
  await click('Copy');
  await reported('Copied to the clipboard');
  finishSave('late.json');
  await run('window.thorddd.getInitialState()');
  await afterPaint();
  assert.equal(await run("document.body.innerText.includes('Copied to the clipboard')"), true);

  // Clearing the history asks first. Escape and Cancel return the focus, and nothing moves meanwhile.
  const clearer = `document.querySelector('[aria-label="Clear recent sessions"]')`;
  const note = "document.querySelector('.clear-sessions [role=status]').textContent";
  const layout = () =>
    run(`['.logs','#recent-sessions','.sessions'].map(s=>{const r=document.querySelector(s).getBoundingClientRect();return [r.x,r.y,r.height]})`);
  const listed = await sessions();
  const settled = await layout();
  const ask = async () => {
    await run(`${clearer}.focus()`);
    press('Enter');
    await waitFor(`${note}==='No undo.'`);
    assert.equal(await focused(), 'Cancel');
    assert.deepEqual(await layout(), settled);
  };
  page.focus();
  await ask();
  press('Escape');
  await waitFor(`document.activeElement===${clearer}&&${note}===''`);
  await ask();
  press('Tab');
  await waitFor("document.activeElement.textContent==='Clear History'");
  press('Escape');
  await waitFor(`document.activeElement===${clearer}`);
  await ask();
  await click('Cancel');
  await waitFor(`document.activeElement===${clearer}`);
  // Clear History appears under the pointer, so the second click of a double-click must not count.
  await doubleClick('[aria-label="Clear recent sessions"]');
  await waitFor(`${note}==='No undo.'`);
  await run('window.thorddd.getInitialState()');
  await afterPaint();
  assert.deepEqual(await sessions(), listed);
  assert.equal(await focused(), 'Cancel', 'Clear History double-click focus');
  await click('Cancel');
  // A failed write keeps every row and says so without the path.
  fs.writeFileAtomic = async () => { throw Error("EACCES: open 'D:/Private Folder/history.json'"); };
  await assert.rejects(run('window.thorddd.clearSessionHistory()'), /STORAGE_FAILED/);
  const denied = fs.writeFileAtomic;
  let rejectClear = () => {};
  const heldClear = new Promise<void>((resolve) => (rejectClear = resolve));
  fs.writeFileAtomic = async (...args) => {
    await heldClear;
    return denied(...args);
  };
  await ask();
  await click('Clear History');
  await waitFor("document.querySelector('.clear-sessions button').disabled");
  chord('1');
  await board('ready');
  chord('3');
  await board('diagnostics');
  assert.ok(await run("document.querySelector('.clear-sessions button').disabled"));
  chord('F');
  await waitFor("document.activeElement.matches('input')");
  rejectClear();
  await waitFor(`${note}==='Couldn’t clear. Try again.'`);
  assert.ok(await run("document.activeElement.matches('input')"));
  await ask();
  press('Escape');
  await waitFor(`document.activeElement===${clearer}`);
  assert.equal(await run(note), '', 'Canceled history retry');
  await ask();
  await click('Clear History');
  await waitFor(`${note}==='Couldn’t clear. Try again.'&&document.activeElement===${clearer}`);
  assert.equal(await run("document.body.innerText.includes('Private Folder')"), false);
  assert.deepEqual(await layout(), settled);
  assert.deepEqual(await sessions(), listed);
  fs.writeFileAtomic = save;
  // The run in progress outlives the clear, and is the only one listed when it ends.
  await engine.startDock();
  await ask();
  press('Tab');
  press('Enter');
  await waitFor(`document.querySelector('.sessions').textContent==='No sessions yet.'&&${clearer}===null`);
  assert.equal(await run('document.activeElement.id'), 'recent-sessions');
  press('Tab');
  await waitFor("document.activeElement.getAttribute('aria-label')==='Copy Diagnostics'");
  await engine.stopSession();
  // The row arrives before cleanup ends, and Restore below is disabled until then.
  await waitFor(`${clearer}!==null&&!document.querySelector('.titlebar button').disabled`);
  assert.deepEqual((await sessions()).map((row: string[]) => row[1]), ['Clean exit']);
  assert.equal(await run(`document.activeElement===${clearer}`), false);

  // The section keys and the title bar bring the session log back as it was left.
  const search = "document.querySelector('[aria-label=\"Filter session log\"]')";
  const count = "document.querySelector('.count').textContent";
  const logView = () =>
    run(`[document.querySelector('[aria-label=Show] [aria-pressed=true]').textContent,${search}.value]`);
  await run(`${search}.focus()`);
  await page.insertText('lost');
  chord('1');
  await afterPaint();
  await run('document.activeElement.blur()');
  chord('1');
  await board('ready');
  chord('3');
  await board('diagnostics');
  assert.deepEqual(await logView(), ['Errors', 'lost']);

  // A count above zero opens the log on just those lines, and View Log on all of them.
  const strip = () =>
    run("[...document.querySelectorAll('.health, .health :is(dt, dd)')].map(e=>{const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height]})");
  const counts = "[...document.querySelectorAll('.health dd button')].map(b=>b.textContent).join()";
  await click('Companion');
  await click('Start Dual-Screen');
  await board('active');
  assert.equal(await run(counts), '');
  const quiet = await strip();
  await clickAt('.health div:nth-child(4)');
  await afterPaint();
  await board('active');
  runner.spawned.at(-2)!.emitStderr('WARN: slow frame\n');
  runner.spawned.at(-1)!.emitStderr('ERROR: bad frame\n');
  await engine.pollDevicesOnce();
  await waitFor(`${counts}==='1,1'`);
  assert.deepEqual(await strip(), quiet);
  await clickAt('.health div:nth-child(4) dt');
  await board('diagnostics');
  assert.deepEqual(await logView(), ['Warnings', '']);
  assert.ok(await run(`${log}.textContent.includes('slow frame')&&!${log}.textContent.includes('bad frame')`));
  chord('1');
  await board('active');
  await run("document.querySelector('.health div:nth-child(5) button').focus()");
  press('Enter');
  await board('diagnostics');
  assert.deepEqual(await logView(), ['Errors', '']);
  assert.ok(await run(`${log}.textContent.includes('bad frame')&&!${log}.textContent.includes('slow frame')`));
  await click('Companion');
  await click('Diagnostics');
  await board('diagnostics');
  assert.deepEqual(await logView(), ['Errors', '']);
  await click('Companion');
  await click('View Log');
  await board('diagnostics');
  assert.deepEqual(await logView(), ['All', '']);

  // Restoring would close live streams, so it asks first. Every way out leaves the session running.
  const outcome = "document.querySelector('.status')?.textContent";
  const restorer = 'main section:first-child button';
  const card = () =>
    run(`[...document.querySelectorAll('main section:first-child > *')].map(e=>{const r=e.getBoundingClientRect();return [r.y,r.height]})`);
  const asks = async () => {
    await waitFor("document.activeElement.textContent==='Cancel'");
    assert.deepEqual(await card(), resting);
    assert.equal(engine.getSnapshot().state, 'ActiveSession');
  };
  const declined = () =>
    waitFor("document.activeElement.textContent==='Restore Thor Display Defaults'");
  const resting = await card();
  await doubleClick(restorer);
  await run('window.thorddd.getInitialState()');
  await asks();
  press('Escape');
  await declined();
  press('Enter');
  await asks();
  press('Tab');
  await waitFor("document.activeElement.textContent==='Restore Now'");
  press('Escape');
  await declined();
  press('Enter');
  await asks();
  await click('Cancel');
  await declined();
  // The question goes away with its session, and does not come back with the next one.
  press('Enter');
  await asks();
  await engine.stopSession();
  await declined();
  assert.deepEqual((await sessions())[0]?.[1], 'Clean exit');
  await engine.startDock();
  await waitFor("document.querySelector('main').textContent.includes('on Display ')");
  assert.equal(await run("document.body.innerText.includes('Restore Now')"), false);
  press('Enter');
  await asks();
  const finishReset = holdNext('reset');
  press('Tab');
  press('Enter');
  await waitFor(`${outcome}==='Restoring…'&&document.querySelector('${restorer}').disabled`);
  finishReset();
  await waitFor(`${outcome}==='Restored'`);
  await declined();
  assert.deepEqual((await sessions())[0]?.[1], 'Recovered');
  // The answer belongs to the session it ended.
  await engine.startDock();
  await waitFor(`${outcome}===undefined`);
  await engine.stopSession();
  await waitFor(`!document.querySelector('${restorer}').disabled`);
  assert.equal(await run(outcome), undefined);

  // After a crash, View Diagnostics shows every line, whatever the log was narrowed to before.
  await click('Warnings');
  await click('Companion');
  await engine.startDock();
  runner.spawned.at(-1)!.crash(1, 'ERROR: lost');
  await board('error');
  await click('View Diagnostics');
  await board('diagnostics');
  assert.deepEqual(await logView(), ['All', '']);
  await engine.dismissError();
  await waitFor("document.body.innerText.includes('on the lower display')");

  // With no session one click is enough. It reports what the Thor answered, not that it was pressed.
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
  assert.ok(saved);

  // Silent stress gauntlet: rapid 1,500-line log flood stays coalesced and DOM-bounded.
  await click('All');
  const logSendsBefore = ipcCounts.logs;
  for (let i = 1; i <= 1500; i += 1) {
    if (i % 25 === 0) logger.error('scrcpy', `Stress error #${i}`);
    else if (i % 10 === 0) logger.warn('scrcpy', `Stress warn #${i}`);
    else logger.info('engine', `Stress info #${i}`);
  }
  await waitFor(`${log}.textContent.includes('Stress error #1500')`);
  const logSendsAfter = ipcCounts.logs - logSendsBefore;
  assert.ok(logSendsAfter >= 1 && logSendsAfter <= 25, `Expected coalesced IPC logs, got ${logSendsAfter}`);
  assert.equal(engine.getLogs().length, 1000);
  const domRows = await run(`${log}.querySelectorAll('div').length`);
  assert.ok(domRows <= 80, `Expected bounded virtualized DOM rows, got ${domRows}`);
  assert.ok(
    await run(`${log}.scrollHeight-${log}.scrollTop-${log}.clientHeight<20`),
    'Log should stay pinned to bottom after rapid flood',
  );
  // Scrolling up reveals older retained lines without losing tail re-pin on filter reset.
  await run(`${log}.scrollTop = 0; ${log}.dispatchEvent(new Event('scroll'))`);
  await waitFor(`${log}.textContent.includes('Stress info #501')`);
  await click('Errors');
  await waitFor(`${log}.textContent.includes('Stress error #1500')`);
  await click('All');
  await waitFor(`${log}.textContent.includes('Stress error #1500')`);

  // Shortcuts must leave composition, editable controls and open overlays alone.
  const jump = "document.querySelector('.jump')";
  const pinned = `${log}.scrollHeight-${log}.scrollTop-${log}.clientHeight<2`;
  const stolen = await run(`(() => {
    const stolen = [];
    const check = (target, key, options = {}) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
      if (!target.dispatchEvent(event)) stolen.push([target.tagName, key, options]);
    };
    for (const tag of ['input', 'textarea', 'select', 'div']) {
      const field = document.body.appendChild(document.createElement(tag));
      if (tag === 'div') field.contentEditable = 'true';
      field.focus();
      check(field, '/');
      check(field, '2', { ctrlKey: true, keyCode: 50 });
      field.remove();
    }
    const dialog = document.body.appendChild(document.createElement('dialog'));
    dialog.showModal();
    check(dialog, 'f', { ctrlKey: true });
    check(dialog, '2', { ctrlKey: true, keyCode: 50 });
    dialog.close();
    dialog.remove();
    const overlay = document.body.appendChild(document.createElement('div'));
    overlay.popover = 'auto';
    overlay.showPopover();
    check(overlay, '/');
    check(overlay, '2', { ctrlKey: true, keyCode: 50 });
    overlay.remove();
    check(document.body, '2', { ctrlKey: true, keyCode: 50, isComposing: true });
    for (const options of [{ isComposing: true }, { keyCode: 229 }]) {
      check(document.body, '/', options);
      check(document.body, 'f', { ...options, ctrlKey: true });
    }
    return stolen;
  })()`);
  assert.deepEqual(stolen, []);
  const type = (text: string) => {
    for (const keyCode of text)
      for (const event of ['keyDown', 'char', 'keyUp'] as const)
        page.sendInputEvent({ type: event, keyCode });
  };
  // Keep a matching line on screen while an IPC burst evicts the first 30 matches.
  assert.equal(await run(`${jump}===null`), true);
  await run(`${search}.focus()`);
  await page.insertText('Stress');
  await waitFor(`${count}==='1000 of 1000'`);
  await run(`${log}.scrollTop = 4400; ${log}.dispatchEvent(new Event('scroll'))`);
  await waitFor(`${jump}&&${log}.textContent.includes('Stress info #701')`);
  const anchor = `[...${log}.children].find(row=>row.textContent.includes('Stress info #701'))?.getBoundingClientRect().top`;
  const reading = await run(anchor);
  // A log-only update must not reformat the recent sessions table.
  await run(`(() => {
    let calls = 0;
    const proto = Intl.DateTimeFormat.prototype;
    const format = Object.getOwnPropertyDescriptor(proto, 'format');
    Object.defineProperty(proto, 'format', { ...format, get() {
      calls++;
      return format.get.call(this);
    }});
    window.restoreFormat = () => {
      Object.defineProperty(proto, 'format', format);
      return calls;
    };
  })()`);
  for (let i = 0; i < 30; i++) logger.info('engine', 'Arrived while reading');
  await waitFor(`${count}==='970 of 1000'`);
  await afterPaint();
  assert.equal(await run('window.restoreFormat()'), 0);
  assert.equal(await run(anchor), reading);
  assert.ok(await run(`${jump}!==null`));
  assert.equal(await run(`${log}.textContent.includes('Arrived while reading')`), false);
  await click('Jump to latest');
  await waitFor(`${jump}===null&&${log}.textContent.includes('Stress error #1500')&&${pinned}`);
  assert.equal(await run(`document.activeElement===${log}`), true);
  await run("document.querySelector('[aria-label=\"Clear filter\"]').click()");
  await waitFor(`${jump}===null&&${log}.textContent.includes('Arrived while reading')&&${pinned}`);
  logger.info('engine', 'Followed again');
  await waitFor(`${log}.textContent.includes('Followed again')&&${pinned}`);

  // Search from the keyboard, together with the severity. It returns to the newest match.
  await run(`${log}.scrollTop = 0; ${log}.dispatchEvent(new Event('scroll'))`);
  await waitFor(jump);
  page.focus();
  press('F', 'control');
  await waitFor(`document.activeElement===${search}`);
  type('stress ERR');
  await waitFor(`${count}==='39 of 1000'`);
  await waitFor(`${jump}===null&&${log}.textContent.includes('Stress error #1500')&&${pinned}`);
  assert.equal(await run(`${log}.textContent.includes('Stress info')`), false);
  await click('Warnings');
  await waitFor(`${count}==='0 matches'&&${log}.textContent==='No matching log lines.'`);
  await click('Errors');
  await waitFor(`${count}==='39 of 1000'`);
  await click('All');

  // Escape clears the text, then leaves the field. A slash opens search but can also be typed.
  await run(`${search}.focus()`);
  const escaped = await run(`[{ isComposing: true }, { keyCode: 229 }, { altKey: true }].map(options =>
    ${search}.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true, ...options
    })))`);
  assert.deepEqual(escaped, [true, true, true]);
  assert.equal(await run(`${search}.value`), 'stress ERR');
  press('Escape');
  await waitFor(`${search}.value===''&&${count}===''`);
  assert.equal(await run(`document.activeElement===${search}`), true);
  press('Escape');
  await waitFor(`document.activeElement!==${search}`);
  type('/');
  await waitFor(`document.activeElement===${search}`);
  assert.equal(await run(`${search}.value`), '');
  type('/');
  await waitFor(`${search}.value==='/'&&${count}==='0 matches'`);
  await run("document.querySelector('[aria-label=\"Clear filter\"]').click()");
  await waitFor(`${search}.value===''&&document.activeElement===${search}`);

  // Clear is local to the view. Both reports keep the same tail of the engine log.
  const clear = "document.querySelector('[aria-label=\"Clear session log\"]')";
  await click('Clear');
  await waitFor(`${log}.textContent==='Log cleared. The report keeps earlier lines.'&&${clear}.disabled`);
  assert.equal(engine.getLogs().length, 1000);
  copied = '';
  await click('Copy');
  await reported('Copied to the clipboard');
  assert.ok(copied.includes('Followed again'), 'The report should keep cleared lines');
  saved = '';
  saveResult = Promise.resolve('report.json');
  await click('Save…');
  await reported('Saved report.json');
  assert.equal(saved, copied);
  const report = JSON.parse(saved);
  const tail = engine.getLogs().slice(-200).map(
    ({ timestamp, level, scope, message }) => `${timestamp} ${level.toUpperCase()} [${scope}] ${message}`,
  );
  assert.deepEqual(report.logs, tail);
  assert.equal(report.earlierLogLines, 800);
  await click('Companion');
  await board('waiting');
  assert.equal(await run(`document.body.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'f', ctrlKey: true, bubbles: true, cancelable: true
  }))`), true);
  await click('Diagnostics');
  await board('diagnostics');
  assert.equal(await run(`${log}.textContent.startsWith('Log cleared.')`), true);
  logger.warn('engine', 'After clearing');
  await waitFor(`${log}.querySelectorAll('div').length===1&&${log}.textContent.includes('After clearing')`);
  assert.equal(await run(`${clear}.disabled`), false);

  // Background log flood while on Companion must not disrupt ready state or drop logs.
  await click('Companion');
  attached = [second];
  status = 'device';
  await engine.pollDevicesOnce();
  await board('ready');
  for (let i = 1; i <= 1200; i += 1) {
    logger.info('engine', `Background flood #${i}`);
  }
  await click('Diagnostics');
  await board('diagnostics');
  await waitFor(`${log}.textContent.includes('Background flood #1200')`);
  assert.ok(await run(`${jump}===null&&${pinned}`));
  // A multiline error must not change the row pitch as it moves out of the window.
  for (let i = 1; i <= 120; i++) logger.warn('engine', `Warning #${i}`);
  logger.warn('engine', 'Device error\r\nCheck connection');
  await click('Warnings');
  await waitFor(`${count}==='121 of 1000'&&${pinned}`);
  const height = await run(`${log}.scrollHeight`);
  await run(`${log}.scrollTop=0`);
  await waitFor(`${jump}&&${log}.textContent.includes('Warning #1')`);
  assert.equal(await run(`${log}.scrollHeight`), height);
  // The first eviction below the window threshold keeps the remaining warnings in view.
  for (let i = 1; i <= 880; i++) logger.info('engine', `Next batch #${i}`);
  await waitFor(`${count}==='120 of 1000'&&${jump}&&${log}.querySelectorAll('.warn').length===120`);
  assert.equal(await run(`${log}.scrollTop`), 0);
  // Losing all matches while paused at the top should resume following.
  for (let i = 1; i <= 1000; i++) logger.info('engine', `New batch #${i}`);
  await waitFor(`${log}.textContent==='No warnings.'&&!${jump}`);
  logger.warn('engine', 'Next warning');
  await waitFor(`${log}.textContent.includes('Next warning')`);
  assert.equal(await run(`${jump}===null`), true);
  await click('All');
  await waitFor(pinned);
  await run(`${log}.scrollTop=0`);
  await waitFor(jump);
  await click('Companion');
  await board('ready');
  await click('Diagnostics');
  await board('diagnostics');
  await waitFor(`!${jump}&&${log}.textContent.includes('Next warning')&&${pinned}`);
  await click('Companion');
  await board('ready');

  // Unchanged poll storm emits zero redundant state IPC messages.
  const stateSendsBeforePolls = ipcCounts.state;
  for (let i = 0; i < 25; i += 1) {
    await engine.pollDevicesOnce();
  }
  await run('new Promise((r) => setTimeout(r, 0))');
  assert.equal(ipcCounts.state - stateSendsBeforePolls, 0);

  // Repeated hot-plug / unauthorized / reconnect / preset switch cycles.
  const presetCycle = ['balanced', 'competitive-120', 'maximum-99m'] as const;
  for (let i = 0; i < 12; i += 1) {
    attached = [];
    await engine.pollDevicesOnce();
    status = 'unauthorized';
    attached = [first];
    await engine.pollDevicesOnce();
    status = 'device';
    await engine.pollDevicesOnce();
    await engine.applyPreset(presetCycle[i % presetCycle.length]!);
  }
  await board('ready');
  assert.equal(engine.getSettings().preset, 'maximum-99m');
  assert.equal(win.isVisible(), false);

  failBootstrap = true;
  await win.loadFile(renderer);
  await waitFor("document.querySelector('[role=alert]') && document.body.innerText.includes('Try Again')");
  failBootstrap = false;
  await click('Try Again');
  await board('ready');

  // The tray is available once the page loads, even if its first IPC reply is still pending.
  let resume = () => {};
  bootstrap = new Promise<void>((resolve) => (resume = resolve));
  await win.loadFile(renderer);
  openPreferences();
  resume();
  await board('settings');

  // Hidden --demo-state preset & board navigation cycle (zero visible windows, zero errors).
  const demoWin = new BrowserWindow({
    show: false,
    width: 820,
    height: 580,
    useContentSize: true,
    resizable: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: { height: 44 },
    webPreferences: {
      partition: 'demo',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false,
    },
  });
  try {
    demoWin.webContents.on('console-message', (e) => {
      if (e.level === 'error') errors.push('demo: ' + e.message);
    });
    demoWin.webContents.on('preload-error', (_e, _path, err) => errors.push('demo: ' + err.message));
    await demoWin.loadFile(renderer, { query: { demo: 'ready', theme: 'light' } });
    await demoWin.webContents.executeJavaScript(`(async () => {
      for (let i = 0; i < 200; i++) {
        if (window.__THORDDD_DEMO_READY__ && document.querySelector('[data-board="ready"]')) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      if (!window.__THORDDD_DEMO_READY__) throw new Error('Demo did not settle');
      const clickBtn = (label) => {
        const btn = [...document.querySelectorAll('button')].find((b) => b.textContent === label);
        if (!btn) throw new Error('Missing button: ' + label);
        btn.click();
      };
      for (let cycle = 0; cycle < 4; cycle++) {
        clickBtn('Preferences');
        await new Promise((r) => setTimeout(r, 0));
        clickBtn('Video & Audio');
        await new Promise((r) => setTimeout(r, 0));
        clickBtn(cycle % 2 === 0 ? 'Balanced' : 'Maximum 99M');
        await new Promise((r) => setTimeout(r, 0));
        clickBtn('Diagnostics');
        await new Promise((r) => setTimeout(r, 0));
        clickBtn('Companion');
        await new Promise((r) => setTimeout(r, 0));
      }
    })()`);
    assert.equal(demoWin.isVisible(), false);
    await checkDocs(demoWin.webContents);
  } finally {
    if (!demoWin.isDestroyed()) {
      const demoGone = new Promise<void>((resolve) =>
        demoWin.webContents.once('destroyed', () => resolve()),
      );
      demoWin.destroy();
      await demoGone;
    }
  }

  assert.deepEqual(errors, []);
  detachEvents();
  if (!win.isDestroyed()) {
    const gone = new Promise<void>((resolve) => win.webContents.once('destroyed', () => resolve()));
    win.destroy();
    await gone;
  }
  await engine.shutdown();
  console.log(
    'Sandboxed Electron smoke & stress gauntlet passed: onboarding, preset, dock, duplicate preset, sidebar keys, screen arrangement, device choice, device nicknames and presets, stop shortcut, settings backup and reset, section keys, last pane, setup back key, target rows, session health links, guarded restore, session history and its clear, log flood, log search, jump and clear, poll storm, hot-plug churn, hidden demo cycle, teardown, diagnostics. No renderer errors.',
  );
}
app.on('window-all-closed', () => {});
app.disableHardwareAcceleration();
// A hidden window soon drops to one frame a second, and most checks wait for two frames.
app.commandLine.appendSwitch('disable-frame-rate-limit');
app
  .whenReady()
  .then(smoke)
  .then(
    () => app.quit(),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
