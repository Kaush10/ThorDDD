import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThorSettings } from '../src/core';

type Startup = Pick<ThorSettings, 'onboardingCompleted'> & {
  general: Pick<ThorSettings['general'], 'theme' | 'launchAtLogin' | 'startMinimized'>;
};

const app = Object.assign(new EventEmitter(), {
  commandLine: { hasSwitch: (_name: string): boolean => false, appendSwitch: () => {} },
  isPackaged: true,
  getAppPath: () => 'app-root',
  getVersion: () => 'test',
  getPath: () => '.',
  requestSingleInstanceLock: () => true,
  whenReady: async () => {},
  setLoginItemSettings: vi.fn(),
  relaunch: vi.fn(),
  quit: () => {},
  exit: () => {},
});
let win: ReturnType<typeof createWindow>;
let settings: Startup;
let publish: (settings: Startup) => void;
let openFromTray: () => void;
let whileStarting: () => void;

function createWindow() {
  return Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      send: () => {},
      setWindowOpenHandler: () => {},
      session: { setPermissionRequestHandler: () => {} },
    }),
    loadFile: vi.fn(async () => {}),
    removeMenu: () => {},
    setBackgroundMaterial: () => {},
    isDestroyed: () => false,
    isMinimized: () => false,
    show: vi.fn(),
    focus: vi.fn(),
    destroy: () => {},
  });
}

// Electron sets this in a packaged app, and Node does not.
Object.assign(process, { resourcesPath: 'resources' });
vi.mock('electron', () => ({
  app,
  nativeTheme: new EventEmitter(),
  screen: new EventEmitter(),
  BrowserWindow: function BrowserWindow() {
    return win;
  },
  ipcMain: { handle: () => {} },
}));
vi.mock('../src/main/tray', () => ({
  companion: (_engine: unknown, _assets: string, open: () => void) => {
    openFromTray = open;
    return () => {};
  },
}));
vi.mock('../src/core', () => ({
  ThorEngine: class {
    start = async () => whileStarting();
    shutdown = async () => {};
    getSettings = () => settings;
    onLogsAppend = () => () => {};
    onSessionsChange = () => () => {};
    onStateChange = () => () => {};
    onSettingsChange = (listener: (settings: Startup) => void) => {
      publish = (next) => {
        settings = next;
        listener(next);
      };
      return () => {};
    };
  },
}));

const saved = (general: Partial<Startup['general']> = {}, onboardingCompleted = true): Startup => ({
  onboardingCompleted,
  general: { theme: 'system', launchAtLogin: false, startMinimized: false, ...general },
});

/** Starts the real main process module up to the point where the page has painted. */
async function start(from: Startup, ...switches: string[]) {
  settings = from;
  app.commandLine.hasSwitch = (name) => switches.includes(name);
  await import('../src/main/index');
  await vi.waitFor(() => expect(win.loadFile).toHaveBeenCalledOnce());
  win.emit('ready-to-show');
}

beforeEach(() => {
  vi.resetModules();
  app.removeAllListeners();
  app.isPackaged = true;
  app.setLoginItemSettings.mockClear();
  win = createWindow();
  whileStarting = () => {};
});

describe('the window at startup', () => {
  it.each([
    ['opens by default', saved(), [], 1],
    ['stays in the tray when Start minimized is on', saved({ startMinimized: true }), [], 0],
    ['stays in the tray when launched with --minimized', saved(), ['minimized'], 0],
    ['opens for a first run, whatever is saved', saved({ startMinimized: true }, false), [], 1],
    ['opens for a first run, whatever the shortcut says', saved({}, false), ['minimized'], 1],
  ])('%s', async (_name, from, switches, shown) => {
    await start(from, ...switches);
    expect(win.show).toHaveBeenCalledTimes(shown);
  });

  it.each([
    ['the tray icon', () => openFromTray()],
    ['a second launch', () => app.emit('second-instance')],
  ])('opens and takes the focus from %s after a minimized start', async (_name, summon) => {
    await start(saved({ startMinimized: true }));
    expect(win.show).not.toHaveBeenCalled();
    summon();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
  });

  it('opens when ThorDDD is launched again while a minimized start is still loading', async () => {
    whileStarting = () => app.emit('second-instance');
    await start(saved({ startMinimized: true }));
    expect(win.show).toHaveBeenCalledOnce();
  });

  it('drops --minimized when ThorDDD is launched again while it is quitting', async () => {
    vi.spyOn(process, 'argv', 'get').mockReturnValue(['ThorDDD.exe', 'app-root', '--minimized']);
    await start(saved(), 'minimized');
    app.emit('before-quit', { preventDefault: () => {} });
    app.emit('second-instance');
    expect(app.relaunch).toHaveBeenCalledExactlyOnceWith({ args: ['app-root'] });
  });
});

describe('the Windows sign-in entry', () => {
  it('follows both settings, and adds --minimized only for a minimized start', async () => {
    await start(saved());
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    publish(saved({ launchAtLogin: true }));
    publish(saved({ launchAtLogin: true, startMinimized: true }));
    publish(saved({ launchAtLogin: true, startMinimized: true, theme: 'dark' }));
    publish(saved({ launchAtLogin: true }));
    publish(saved());
    expect(app.setLoginItemSettings.mock.calls.map(([entry]) => entry)).toEqual([
      { openAtLogin: true, args: [] },
      { openAtLogin: true, args: ['--minimized'] },
      { openAtLogin: true, args: [] },
      { openAtLogin: false, args: [] },
    ]);
  });

  it('keeps the app path first when it runs from source', async () => {
    app.isPackaged = false;
    await start(saved({ startMinimized: true }));
    publish(saved({ launchAtLogin: true, startMinimized: true }));
    expect(app.setLoginItemSettings).toHaveBeenCalledExactlyOnceWith({
      openAtLogin: true,
      args: ['app-root', '--minimized'],
    });
  });
});
