import { Menu, Tray, globalShortcut, nativeTheme, nativeImage } from 'electron';
import { join } from 'node:path';
import type { ThorEngine } from '../core';
import { elapsed } from '../shared';

export function companion(engine: ThorEngine, assets: string, open: () => void, quit: () => void) {
  const shortcut = 'Ctrl+Shift+Q';
  const icon = (suffix = '') =>
    nativeImage.createFromPath(
      join(
        assets,
        'tray-' +
          (nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ? 'dark' : 'light') +
          suffix +
          '.png',
      ),
    );
  const tray = new Tray(icon());
  tray.on('click', open);
  let active = false;
  let previous = '';
  let timer: ReturnType<typeof setInterval> | undefined;
  function refresh() {
    const s = engine.getSnapshot();
    const live = s.state === 'ActiveSession';
    const ready = s.state === 'Connecting' && !s.pendingRecovery?.pendingAndroidRestore;
    const attention = s.state === 'Unauthorized' || s.state === 'Error';
    if (active !== live) {
      active = live;
      if (live) {
        if (
          !globalShortcut.register(shortcut, () => {
            void engine.stopSession('hotkey-stop');
          })
        )
          console.warn('Stop shortcut unavailable');
        timer = setInterval(refresh, 1000);
      } else {
        globalShortcut.unregister(shortcut);
        clearInterval(timer);
      }
    }
    const status = live
      ? 'Dual-Screen Active  ' + elapsed(s.session.startedAtMs)
      : ready
        ? 'Ready · USB connected'
        : s.state === 'Unauthorized'
          ? 'Waiting for approval'
          : s.state === 'Error'
            ? s.error.title
            : s.state === 'Docking'
              ? 'Starting…'
              : s.state === 'CleaningUp'
                ? 'Restoring…'
                : 'Not connected';
    const signature = String(nativeTheme.shouldUseDarkColorsForSystemIntegratedUI) + status;
    if (previous === signature) return;
    previous = signature;
    tray.setImage(icon(live ? '-active' : attention ? '-attention' : ''));
    tray.setToolTip('ThorDDD · ' + status);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Ayn Thor · ' + status, enabled: false },
        { type: 'separator' },
        {
          label: live ? 'End Session' : 'Start Dual-Screen',
          enabled: ready || live,
          accelerator: live ? shortcut : undefined,
          registerAccelerator: false,
          click: () => {
            const current = engine.getSnapshot();
            if (live && current.state === 'ActiveSession') void engine.stopSession();
            else if (
              ready &&
              current.state === 'Connecting' &&
              !current.pendingRecovery?.pendingAndroidRestore
            )
              void engine.startDock();
          },
        },
        {
          label: 'Restore Thor Display Defaults',
          click: () => {
            void engine.emergencyRestore();
          },
        },
        { label: 'Open ThorDDD', click: open },
        { type: 'separator' },
        { label: 'Quit ThorDDD', click: quit },
      ]),
    );
  }
  refresh();
  const off = engine.onStateChange(refresh);
  nativeTheme.on('updated', refresh);
  return () => {
    off();
    nativeTheme.off('updated', refresh);
    clearInterval(timer);
    globalShortcut.unregister(shortcut);
    tray.destroy();
  };
}
