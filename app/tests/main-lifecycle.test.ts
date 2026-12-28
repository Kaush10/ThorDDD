import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';

const app = Object.assign(new EventEmitter(), {
  commandLine: { hasSwitch: () => false, appendSwitch: vi.fn() },
  getAppPath: () => '.', getVersion: () => 'test', getPath: () => '.',
  requestSingleInstanceLock: vi.fn(() => true),
  whenReady: async () => {}, quit: vi.fn(), exit: vi.fn(), relaunch: vi.fn(),
});
const nativeTheme = new EventEmitter();
const screen = new EventEmitter();
const page = Object.assign(new EventEmitter(), {
  isDestroyed: vi.fn(() => false), send: vi.fn(), setWindowOpenHandler: vi.fn(),
  session: { setPermissionRequestHandler: vi.fn() },
});
const win = Object.assign(new EventEmitter(), {
  webContents: page, loadFile: vi.fn(), destroy: vi.fn(), removeMenu: vi.fn(),
  setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn(),
  isDestroyed: () => false, isMinimized: () => true,
  restore: vi.fn(), show: vi.fn(), focus: vi.fn(),
});
const shutdown = vi.fn(async () => {});
const dispose = vi.fn();
vi.mock('electron', () => ({
  app, nativeTheme, screen, BrowserWindow: vi.fn(function () { return win; }),
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../src/main/tray', () => ({ companion: () => dispose }));
vi.mock('../src/core', () => ({
  ThorEngine: class {
    start = vi.fn();
    shutdown = shutdown;
    getSettings = () => ({ general: { theme: 'system' } });
    getMonitors = async () => [];
    onLogsAppend = () => vi.fn();
    onSessionsChange = () => vi.fn();
    onSettingsChange = () => vi.fn();
    onStateChange = () => vi.fn();
  },
}));

it('handles activation, late page events and repeated quit during teardown', async () => {
  await import('../src/main/index');
  await vi.waitFor(() => expect(win.loadFile).toHaveBeenCalledOnce());
  app.emit('second-instance');
  expect(win.restore).toHaveBeenCalledOnce();
  expect(win.focus).toHaveBeenCalledOnce();
  screen.emit('display-added');
  page.isDestroyed.mockReturnValue(true);
  nativeTheme.emit('updated');
  await Promise.resolve();
  expect.soft(page.send).not.toHaveBeenCalled();

  dispose.mockImplementation(() => { throw Error('Tray already destroyed'); });
  const quit = () => app.emit('before-quit', { preventDefault: vi.fn() });
  expect.soft(quit).not.toThrow();
  quit();
  app.emit('second-instance');
  app.emit('second-instance');
  expect.soft(shutdown).toHaveBeenCalledOnce();
  expect(win.focus).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
  expect(app.relaunch).toHaveBeenCalledOnce();
});
