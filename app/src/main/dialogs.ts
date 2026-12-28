import { app, dialog, type BrowserWindow } from 'electron';
import { basename, join } from 'node:path';
import { NodeFileSystemPort } from '../core/ports';

const filters = [{ name: 'JSON', extensions: ['json'] }];

/** Every file the page can cause to be read or written is one the user picks here. */
export function fileDialogs(win: BrowserWindow) {
  const save = async (title: string, name: string, text: string) => {
    const day = new Date().toISOString().slice(0, 10);
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title,
      defaultPath: join(app.getPath('documents'), `${name}-${day}.json`),
      filters,
    });
    if (canceled) return null;
    await new NodeFileSystemPort().writeFileAtomic(filePath, text);
    return basename(filePath);
  };
  return {
    saveReport: (text: string) => save('Save Diagnostics', 'thorddd-diagnostics', text),
    saveBackup: (text: string) => save('Export Settings', 'thorddd-settings', text),
    chooseBackup: async () => {
      const { filePaths } = await dialog.showOpenDialog(win, {
        title: 'Import Settings',
        defaultPath: app.getPath('documents'),
        filters,
        properties: ['openFile'],
      });
      return filePaths[0] ?? null;
    },
  };
}
