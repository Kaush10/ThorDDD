import { ipcMain, type BrowserWindow } from 'electron';
import { pathToFileURL } from 'node:url';
import type { Commands } from '../shared';

export function registerIPC(
  win: BrowserWindow,
  renderer: string,
  handlers: Commands,
  closing: () => boolean,
): () => void {
  // Electron's loadFile keeps the tilde in Windows short paths such as RUNNER~1.
  const url = pathToFileURL(renderer).href.replaceAll('%7E', '~');
  const channels: string[] = [];
  for (const [key, handler] of Object.entries(handlers)) {
    const channel = 'thor:' + key;
    channels.push(channel);
    ipcMain.handle(channel, (event, ...args) => {
      const frame = event.senderFrame;
      if (
        closing() ||
        win.isDestroyed() ||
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
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const channel of channels) {
      ipcMain.removeHandler(channel);
    }
  };
}
