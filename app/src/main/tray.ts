import { Menu, Tray, globalShortcut, nativeTheme, nativeImage } from 'electron';
import { join } from 'node:path';
import type { ThorEngine } from '../core';
import { elapsed } from '../shared';

export function companion(engine: ThorEngine, assets: string, open: () => void, quit: () => void) {
  const shortcut = 'Ctrl+Shift+Q';
  const escapeMenuLabel = (label: string) => label.replaceAll('&', '&&');
  const themeBucket = () =>
    nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ? 'dark' : 'light';
  const icon = (suffix = '') =>
    nativeImage.createFromPath(join(assets, 'tray-' + themeBucket() + suffix + '.png'));
  let lastIconKey = `${themeBucket()}:`;
  let lastMenuKey = '';
  let lastTooltip = '';
  const tray = new Tray(icon());
  tray.on('click', open);
  let active = false;
  let shortcutRegistered = false;
  let disposed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  function unregisterShortcut() {
    if (!shortcutRegistered) return;
    globalShortcut.unregister(shortcut);
    shortcutRegistered = false;
  }
  function refresh() {
    if (disposed) return;
    const s = engine.getSnapshot();
    const live = s.state === 'ActiveSession';
    const ready = s.state === 'Connecting' && !s.pendingRecovery?.pendingAndroidRestore;
    const attention = s.state === 'Unauthorized' || s.state === 'Error';
    if (active !== live) {
      active = live;
      if (live) {
        shortcutRegistered = globalShortcut.register(shortcut, () => {
          void engine.stopSession('hotkey-stop');
        });
        if (!shortcutRegistered) console.warn('Stop shortcut unavailable');
        timer = setInterval(refresh, 1000);
      } else {
        unregisterShortcut();
        clearInterval(timer);
        timer = undefined;
      }
    }
    const menuStatus = live
      ? 'Dual-Screen Active'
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
    const tooltipStatus = live
      ? 'Dual-Screen Active  ' + elapsed(s.session.startedAtMs)
      : menuStatus;

    const iconSuffix = live ? '-active' : attention ? '-attention' : '';
    const iconKey = `${themeBucket()}:${iconSuffix}`;
    if (lastIconKey !== iconKey) {
      lastIconKey = iconKey;
      tray.setImage(icon(iconSuffix));
    }

    const tooltip = 'ThorDDD · ' + tooltipStatus;
    if (lastTooltip !== tooltip) {
      lastTooltip = tooltip;
      tray.setToolTip(tooltip);
    }

    const menuKey = `${live ? '1' : '0'}|${ready ? '1' : '0'}|${menuStatus}`;
    if (lastMenuKey !== menuKey) {
      lastMenuKey = menuKey;
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: escapeMenuLabel('Ayn Thor · ' + menuStatus), enabled: false },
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
  }
  refresh();
  const off = engine.onStateChange(refresh);
  nativeTheme.on('updated', refresh);
  return () => {
    disposed = true;
    off();
    nativeTheme.off('updated', refresh);
    clearInterval(timer);
    timer = undefined;
    unregisterShortcut();
    tray.destroy();
  };
}
