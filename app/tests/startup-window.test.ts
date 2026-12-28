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
  exit: vi.fn(),
});
const nativeTheme = new EventEmitter();
const screen = new EventEmitter();
let win: ReturnType<typeof createWindow>;
let settings: Startup;
let publish: (settings: Startup) => void;
let tray: { open: () => void; openPreferences: () => void } | undefined;
let whileStarting: () => void;

function createWindow() {
  return Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      send: vi.fn(),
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
  nativeTheme,
  screen,
  BrowserWindow: function BrowserWindow() {
    return win;
  },
  ipcMain: { handle: () => {} },
}));
vi.mock('../src/main/tray', () => ({
  companion: (_engine: unknown, _assets: string, open: () => void, openPreferences: () => void) => {
    tray = { open, openPreferences };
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
  for (const emitter of [app, nativeTheme, screen]) emitter.removeAllListeners();
  app.isPackaged = true;
  app.setLoginItemSettings.mockClear();
  app.relaunch.mockClear();
  app.exit.mockClear();
  win = createWindow();
  whileStarting = () => {};
  tray = undefined;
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
    ['the tray icon', () => tray!.open()],
    ['a second launch', () => app.emit('second-instance')],
  ])('opens and takes the focus from %s after a minimized start', async (_name, summon) => {
    await start(saved({ startMinimized: true }));
    expect(win.show).not.toHaveBeenCalled();
    summon();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
  });

  it('opens Preferences from the tray after a minimized start', async () => {
    await start(saved({ startMinimized: true }));
    tray!.openPreferences();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith('thor:onOpenPreferences', null);
  });

  it.each([
    ['adds the tray icon once the page has loaded', () => {}, true],
    [
      'adds no tray icon when ThorDDD quits while the page loads',
      () => app.emit('before-quit', { preventDefault: () => {} }),
      false,
    ],
  ])('%s', async (_name, whileLoading, added) => {
    let loaded = () => {};
    win.loadFile.mockReturnValueOnce(new Promise<void>((resolve) => (loaded = resolve)));
    await start(saved({ startMinimized: true }));
    expect(tray).toBeUndefined();
    whileLoading();
    loaded();
    await new Promise((resolve) => setTimeout(resolve));
    expect(Boolean(tray)).toBe(added);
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
    expect(app.relaunch).toHaveBeenCalledExactlyOnceWith({ args: ['app-root', '--show'] });
  });

  it('shows a relaunch requested during shutdown even with Start minimized saved', async () => {
    vi.spyOn(process, 'argv', 'get').mockReturnValue(['ThorDDD.exe', '--minimized']);
    const from = saved({ startMinimized: true });
    await start(from, 'minimized');
    app.emit('before-quit', { preventDefault: () => {} });
    app.emit('second-instance');
    const { args } = app.relaunch.mock.calls[0]![0];
    vi.resetModules();
    app.removeAllListeners();
    win = createWindow();
    await start(from, ...args.map((arg: string) => arg.slice(2)));
    expect(win.show).toHaveBeenCalledOnce();
  });
});

describe('the Windows sign-in entry', () => {
  it('syncs a preference saved while quitting before exit', async () => {
    await start(saved({ launchAtLogin: true, startMinimized: true }));
    app.emit('before-quit', { preventDefault: () => {} });
    publish(saved({ launchAtLogin: true }));
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(0));
    expect(app.setLoginItemSettings).toHaveBeenCalledExactlyOnceWith({ openAtLogin: true, args: [] });
    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  it('leaves sign-in alone when only the window preference changes', async () => {
    await start(saved());
    publish(saved({ startMinimized: true }));
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    expect(win.webContents.send).toHaveBeenCalledWith('thor:onSettingsChange', settings);
  });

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
