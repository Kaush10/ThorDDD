import { ipcMain, type BrowserWindow } from 'electron';
import { pathToFileURL } from 'node:url';
import type { Commands } from '../shared';

export function registerIPC(
  win: BrowserWindow,
  renderer: string,
  handlers: Commands,
  closing: () => boolean,
) {
  const url = pathToFileURL(renderer).href;
  for (const [key, handler] of Object.entries(handlers)) {
    ipcMain.handle('thor:' + key, (event, ...args) => {
      const frame = event.senderFrame;
      if (
        closing() ||
        !frame ||
        frame !== win.webContents.mainFrame ||
        frame.url !== url ||
        args.length !== handler.length
      )
        throw Error('Invalid request');
      return Reflect.apply(handler, undefined, args);
    });
  }
}
