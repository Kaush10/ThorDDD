import { app, BrowserWindow, clipboard, nativeTheme, screen, shell } from 'electron';
import { homedir, hostname, release, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { canSendTo, forwardEngineEvents, registerIPC } from './ipc';
import { ThorEngine, type ThorSettings } from '../core';
import { parseBoard, type Events, type Board } from '../shared';
import { commands } from './commands';
import { companion } from './tray';
import { selfTest } from './self-test';
import { capture } from './capture';
import { fileDialogs } from './dialogs';

const root = app.getAppPath();
const resources = app.isPackaged ? process.resourcesPath : dirname(root);
const assets = join(root, 'assets');
const renderer = join(root, 'dist-renderer', 'index.html');
const preload = join(root, 'dist-electron', 'preload', 'index.cjs');
const options = {
  toolResolveOptions: {
    appRoot: root,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    env: {},
    strictSha256: true,
  },
  legacyConfigSearchPaths: [join(resources, 'config', 'settings.txt')],
};
// Grayscale text like WinUI. Subpixel text also flips to grayscale whenever a hover filter or
// press transform composites a button, which reads as a weight flicker.
app.commandLine.appendSwitch('disable-lcd-text');
const capturing = app.commandLine.hasSwitch('capture-demo');
const testing = app.commandLine.hasSwitch('self-test');
if (capturing || testing) {
  app.on('window-all-closed', () => {});
  app.commandLine.appendSwitch('mute-audio');
  // These windows close as soon as they are checked, which can cut off a GPU context mid-start.
  app.disableHardwareAcceleration();
}
if (capturing) {
  app.commandLine.appendSwitch('force-device-scale-factor', '2');
  // Captures are the static spec frame, so the live halo must not be mid-pulse.
  app.commandLine.appendSwitch('force-prefers-reduced-motion');
}
const theme = () => (nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
const canvas = () => (nativeTheme.shouldUseDarkColors ? '#141416' : '#F5F5F7');
const overlay = () => ({
  color: '#00000000',
  symbolColor: nativeTheme.shouldUseDarkColors ? '#F5F5F7' : '#1D1D1F',
  height: 44,
});

function createWindow(board?: Board) {
  const tray = board?.startsWith('tray-');
  const win = new BrowserWindow({
    width: (tray ? 260 : 820) + (capturing ? 4 : 0),
    height: (board === 'tray-ready' ? 304 : tray ? 272 : 580) + (capturing ? 4 : 0),
    useContentSize: true,
    show: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    frame: !tray && !capturing,
    titleBarStyle: 'hidden',
    titleBarOverlay: tray || capturing ? false : overlay(),
    icon: testing ? undefined : join(assets, 'icon.ico'),
    backgroundColor: canvas(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: board ? undefined : preload,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: !capturing && !testing,
    },
  });
  win.removeMenu();
  if (!board && !capturing && !testing && process.platform === 'win32' && Number(release().split('.')[2]) >= 22621) {
    try {
      win.setBackgroundMaterial('mica');
    } catch {
      // Ignore unsupported backdrop material on hosts that reject Mica
    }
  }
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  return win;
}

async function live() {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  const engine = new ThorEngine({
    dataDir: app.getPath('userData'),
    ...options,
    displayProvider: {
      getMonitors: () =>
        screen.getAllDisplays().map(({ id, label, bounds, scaleFactor }, i) => ({
          id: String(id),
          label: label || 'Display ' + (i + 1),
          scaleFactor,
          isPrimary: id === screen.getPrimaryDisplay().id,
          dipBounds: bounds,
          physicalBounds: screen.dipToScreenRect(null, bounds),
        })),
    },
  });
  let closing = false;
  let dispose: (() => void) | undefined;
  let detachListeners: (() => void) | undefined;
  let lastLogin: ThorSettings['general'] | undefined;
  function syncLogin({ general }: ThorSettings) {
    const { launchAtLogin, startMinimized } = general;
    if (
      lastLogin &&
      (launchAtLogin !== lastLogin.launchAtLogin ||
        (launchAtLogin && startMinimized !== lastLogin.startMinimized))
    ) {
      app.setLoginItemSettings({
        openAtLogin: launchAtLogin,
        args: [...(app.isPackaged ? [] : [root]), ...(startMinimized ? ['--minimized'] : [])],
      });
    }
    lastLogin = general;
  }
  app.on('before-quit', (e) => {
    e.preventDefault();
    if (closing) return;
    closing = true;
    // A second launch asks to see the window, even when Start minimized is saved.
    app.once('second-instance', () => {
      const args = process.argv.slice(1).filter((arg) => !/^--(minimized|show)(=|$)/i.test(arg));
      app.relaunch({ args: [...args, '--show'] });
    });
    let code = 0;
    for (const release of [detachListeners, dispose]) {
      try {
        release?.();
      } catch {
        // Even a failed native teardown must not skip device restoration.
        code = 1;
      }
    }
    // Several device and desktop commands can each take five seconds. A forced exit
    // leaves the journal for recovery and must never count as a successful shutdown.
    const deadline = setTimeout(() => app.exit(1), 60_000);
    engine.shutdown()
      // The final settings write can land after the window and its listeners are gone.
      .then(() => syncLogin(engine.getSettings()))
      .finally(() => clearTimeout(deadline))
      .then(() => app.exit(code), () => app.exit(1));
  });
  // Another launch during startup asks for the window, even when this start is minimized.
  let summoned = app.commandLine.hasSwitch('show');
  const summon = () => {
    summoned = true;
  };
  app.once('second-instance', summon);
  try {
    await engine.start();
  } finally {
    app.off('second-instance', summon);
  }
  if (closing) return;
  const { onboardingCompleted, general } = engine.getSettings();
  lastLogin = general;
  const minimized =
    onboardingCompleted &&
    !summoned &&
    (general.startMinimized || app.commandLine.hasSwitch('minimized'));
  nativeTheme.themeSource = general.theme;
  const win = createWindow();
  const open = () => {
    if (closing || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  app.on('second-instance', open);
  win.on('close', (e) => {
    e.preventDefault();
    if (engine.getSettings().general.minimizeToTrayOnClose) win.hide();
    else app.quit();
  });
  function send<K extends keyof Events>(event: K, data: Events[K]) {
    if (!closing && canSendTo(win)) win.webContents.send('thor:' + event, data);
  }
  const onThemeUpdated = () => {
    if (closing || win.isDestroyed()) return;
    win.setBackgroundColor(canvas());
    win.setTitleBarOverlay(overlay());
    send('onThemeChange', theme());
  };
  nativeTheme.on('updated', onThemeUpdated);
  const displays = () => {
    if (closing || win.isDestroyed()) return;
    void engine.getMonitors()
      .then((monitors) => send('onDisplaysChanged', monitors))
      .catch(() => undefined);
  };
  screen.on('display-added', displays);
  screen.on('display-removed', displays);
  screen.on('display-metrics-changed', displays);
  const offEngine = forwardEngineEvents(engine, win, (settings) => {
    syncLogin(settings);
    send('onSettingsChange', settings);
  });
  detachListeners = () => {
    nativeTheme.off('updated', onThemeUpdated);
    screen.off('display-added', displays);
    screen.off('display-removed', displays);
    screen.off('display-metrics-changed', displays);
    app.off('second-instance', open);
    offEngine();
    // Restoring the Thor can take seconds, and this window can no longer show or accept anything.
    win.destroy();
  };
  connectRenderer(engine, win);
  if (!minimized) win.once('ready-to-show', open);
  await win.loadFile(renderer);
  if (closing) return;
  // Only a loaded page can answer Open Preferences, and a minimized start shows the tray first.
  dispose = companion(
    engine,
    assets,
    open,
    () => {
      send('onOpenPreferences', null);
      open();
    },
    () => app.quit(),
  );
}

function connectRenderer(engine: ThorEngine, win: BrowserWindow) {
  const handlers = commands(engine, {
    version: app.getVersion(),
    theme,
    machine: () => ({
      platform: process.platform,
      release: release(),
      arch: process.arch,
      hostname: hostname(),
      usernames: [userInfo().username, basename(homedir())],
    }),
    copy: (text) => clipboard.writeText(text),
    ...fileDialogs(win),
    help: () => shell.openExternal('https://developer.android.com/studio/debug/dev-options#enable'),
  });
  registerIPC(win, renderer, handlers);
}

app
  .whenReady()
  .then(async () => {
    if (testing) {
      const checks = await selfTest(options, resources, assets, async (engine) => {
        const win = createWindow();
        connectRenderer(engine, win);
        try {
          await win.loadFile(renderer);
          return await win.webContents.executeJavaScript(`new Promise((resolve) => {
            const trigger = () => {
              if (!document.querySelector('[data-board="onboarding-1"] h1')) return false;
              // Keep requests in flight, so every run closes the window in the middle of some.
              const ask = () => window.thorddd.getInitialState().then(ask);
              for (let n = 0; n < 50; n++) ask();
              return true;
            };
            if (trigger()) return resolve(true);
            const timer = setTimeout(() => { obs.disconnect(); resolve(false); }, 5000);
            const obs = new MutationObserver(() => {
              if (trigger()) {
                clearTimeout(timer);
                obs.disconnect();
                resolve(true);
              }
            });
            obs.observe(document.documentElement, { childList: true, subtree: true });
          })`);
        } finally {
          if (!win.isDestroyed()) {
            const gone = new Promise<void>((resolve) =>
              win.webContents.once('destroyed', () => resolve()),
            );
            win.destroy();
            await gone;
          }
        }
      });
      const ok = Object.values(checks).every((check) => check.ok);
      console.log(JSON.stringify({ ok, version: app.getVersion(), isPackaged: app.isPackaged, checks }));
      if (ok) app.quit();
      else app.exit(1);
    } else if (capturing) {
      await capture(createWindow, renderer, join(root, 'out', 'captures'));
      app.quit();
    } else if (app.commandLine.hasSwitch('demo-state')) {
      const board = parseBoard(app.commandLine.getSwitchValue('demo-state'));
      nativeTheme.themeSource =
        app.commandLine.getSwitchValue('demo-theme') === 'dark' ? 'dark' : 'light';
      const win = createWindow(board);
      win.once('ready-to-show', () => win.show());
      await win.loadFile(renderer, { query: { demo: board, theme: theme() } });
    } else await live();
  })
  .catch((error) => {
    console.error(error);
    if (capturing || testing) app.exit(1);
    else app.quit();
  });
