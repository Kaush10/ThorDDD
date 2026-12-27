import { ipcMain, type BrowserWindow } from 'electron';
import { pathToFileURL } from 'node:url';
import type { Commands } from '../shared';

/**
 * Handlers live as long as the page. A window reports `closed` before its page is destroyed, and the
 * page can still send requests in between.
 */
export function registerIPC(win: BrowserWindow, renderer: string, handlers: Commands): void {
  // Electron's loadFile keeps the tilde in Windows short paths such as RUNNER~1.
  const url = pathToFileURL(renderer).href.replaceAll('%7E', '~');
  const channels: string[] = [];
  for (const [key, handler] of Object.entries(handlers)) {
    const channel = 'thor:' + key;
    channels.push(channel);
    ipcMain.handle(channel, (event, ...args) => {
      // The page is on its way out and nothing is left to read a reply.
      if (win.isDestroyed()) return;
      const frame = event.senderFrame;
      if (
        win.webContents.isDestroyed() ||
        !frame ||
        frame !== win.webContents.mainFrame ||
        frame.url !== url ||
        args.length !== handler.length
      )
        throw Error('Invalid request');
      return Reflect.apply(handler, undefined, args);
    });
  }
  win.webContents.once('destroyed', () => {
    for (const channel of channels) ipcMain.removeHandler(channel);
  });
}
