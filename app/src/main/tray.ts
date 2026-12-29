import { Menu, Tray, globalShortcut, nativeTheme, nativeImage } from 'electron';
import { join } from 'node:path';
import type { ThorEngine } from '../core';
import { currentDeviceName, dockChoice, restoreTarget } from '../core/devices';
import { describeWindowMode } from '../core/monitor-layout';
import { currentPreset, presetChoices } from '../core/presets';
import { shortcutLabel, shortcutWarning } from '../core/shortcut';
import { blocksDocking, locksSettings } from '../core/state-machine';
import { elapsed } from '../shared';
import { restoreDisplay } from './commands';

export function companion(
  engine: ThorEngine,
  assets: string,
  open: () => void,
  openPreferences: () => void,
  quit: () => void,
) {
  const escapeMenuLabel = (label: string) => label.replaceAll('&', '&&');
  const themeBucket = () =>
    nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ? 'dark' : 'light';
  const iconCache = new Map<string, ReturnType<typeof nativeImage.createFromPath>>();
  const icon = (suffix = '') => {
    const key = `${themeBucket()}:${suffix}`;
    let cached = iconCache.get(key);
    if (!cached) {
      cached = nativeImage.createFromPath(join(assets, 'tray-' + themeBucket() + suffix + '.png'));
      iconCache.set(key, cached);
    }
    return cached;
  };
  let lastIconKey = `${themeBucket()}:`;
  let lastMenuKey = '';
  let lastTooltip = '';
  const tray = new Tray(icon());
  tray.on('click', open);
  let active = false;
  let wantedShortcut: string | null = null;
  let registeredStop: (() => void) | null = null;
  let disposed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** Holds the saved shortcut during a session and none outside it. Each one is tried once. */
  function syncShortcut() {
    const s = engine.getSnapshot();
    const session = !disposed && s.state === 'ActiveSession' ? s.session : null;
    const wanted = session && shortcutLabel(engine.getSettings().general.globalStopShortcut);
    if (wantedShortcut === wanted) return;
    if (registeredStop) {
      registeredStop = null;
      try {
        globalShortcut.unregister(wantedShortcut!);
      } catch {
        // This tray owns the app's only global shortcut.
        try {
          globalShortcut.unregisterAll();
        } catch {
          // Even if Electron is shutting down, the old callback is now inert.
        }
      }
    }
    wantedShortcut = wanted;
    if (!session || !wanted) return;
    const stop = () => {
      if (registeredStop === stop && engine.getSnapshot().state === 'ActiveSession')
        void engine.stopSession('hotkey-stop');
    };
    try {
      if (globalShortcut.register(wanted, stop)) registeredStop = stop;
    } catch {
      // A native registration error leaves the menu usable for stopping.
    }
    engine.reportStopShortcut(!registeredStop);
  }
  /** Windows moves a radio check on click. After a failed pick, show what is saved again. */
  function rebuildMenu() {
    lastMenuKey = '';
    refresh();
  }
  function refresh() {
    if (disposed) return;
    // This can publish a newer snapshot, so read the snapshot after it.
    syncShortcut();
    if (disposed) return;
    const s = engine.getSnapshot();
    const live = s.state === 'ActiveSession';
    const ready = s.state === 'Connecting' && !blocksDocking(s.pendingRecovery);
    const attention = s.state === 'Unauthorized' || s.state === 'Error';
    if (active !== live) {
      active = live;
      if (live) {
        timer = setInterval(refresh, 1000);
      } else {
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
                : s.state === 'Connecting'
                  ? 'Cleanup pending'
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

    const settings = engine.getSettings();
    const { profiles, devices, general } = settings;
    const shortcut = shortcutLabel(general.globalStopShortcut);
    const warning =
      live && s.session.stopShortcutUnavailable && shortcutWarning(general.globalStopShortcut);
    const deviceName = currentDeviceName(s, devices);
    // How this session's streams opened, from its launch settings.
    const mode = live ? describeWindowMode(s.session.display, s.session.monitorAssignment) : null;
    // Keep the warning and window mode intact within the Windows tooltip limit.
    const status = [tooltipStatus, warning, mode].filter(Boolean).join(' · ');
    const room = 127 - 'ThorDDD ·  · '.length - status.length;
    const name = deviceName && deviceName.length > room
      ? deviceName.slice(0, room - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…'
      : deviceName;
    const tooltip = ['ThorDDD', name, status].filter(Boolean).join(' · ');
    if (lastTooltip !== tooltip) {
      lastTooltip = tooltip;
      tray.setToolTip(tooltip);
    }

    const { preset, presetLabel: label } = currentPreset(settings, s);
    const locked = locksSettings(s.state);
    // Electron checks the first item of a radio group that has no checked item, and a separator
    // starts a new group. So unsaved edits show as Custom, and the list has no separator.
    const choices = presetChoices(profiles).filter(({ id }) => id !== 'custom' || preset === id);

    const dock = dockChoice(s, null, devices);
    const target = restoreTarget(s);
    const storageBlocked = s.state === 'Error' && s.error.code === 'STORAGE_FAILED';

    const menuKey = JSON.stringify([
      live && shortcut,
      warning,
      target,
      storageBlocked,
      menuStatus,
      mode,
      locked,
      label,
      preset,
      choices,
      deviceName,
      dock,
    ]);
    if (lastMenuKey !== menuKey) {
      lastMenuKey = menuKey;
      const restore = () => {
        if (!disposed) void restoreDisplay(engine, target);
      };
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: escapeMenuLabel(`${deviceName ?? 'Ayn Thor'} · ${menuStatus}`), enabled: false },
          ...(mode ? [{ label: mode, enabled: false }] : []),
          { type: 'separator' },
          {
            label: live ? 'End Session' : 'Start Dual-Screen',
            enabled: ready || live,
            accelerator: live && !warning ? shortcut : undefined,
            registerAccelerator: false,
            click: () => {
              if (disposed) return;
              const current = engine.getSnapshot();
              if (live && current.state === 'ActiveSession') void engine.stopSession();
              else if (
                ready &&
                current.state === 'Connecting' &&
                current.device.serial === s.device.serial &&
                !blocksDocking(current.pendingRecovery)
              )
                void engine.startDock();
            },
          },
          ...(warning ? [{ label: warning, enabled: false }] : []),
          ...(dock
            ? [
                {
                  label: escapeMenuLabel(`Device · ${deviceName}`),
                  enabled: !dock.locked,
                  submenu: dock.options.map(({ serial, name }) => ({
                    label: escapeMenuLabel(`${name} (${serial})`),
                    type: 'radio' as const,
                    checked: serial === dock.selected,
                    click: () => {
                      if (!disposed) engine.selectDevice(serial).catch(rebuildMenu);
                    },
                  })),
                },
              ]
            : []),
          {
            label: escapeMenuLabel(`Preset · ${label}`),
            enabled: !locked,
            submenu: choices.map((choice) => ({
              label: escapeMenuLabel(choice.label),
              type: 'radio',
              checked: choice.id === preset,
              click: () => {
                if (disposed || locksSettings(engine.getSnapshot().state)) return;
                engine.applyPreset(choice.id).catch(rebuildMenu);
              },
            })),
          },
          {
            label: 'Restore Thor Display Defaults',
            enabled: !storageBlocked,
            ...(live
              ? { submenu: [{ label: 'End Session and Restore', click: restore }] }
              : { click: restore }),
          },
          { label: 'Open ThorDDD', click: open },
          { label: 'Open Preferences…', click: openPreferences },
          { type: 'separator' },
          { label: 'Quit ThorDDD', click: quit },
        ]),
      );
    }
  }
  refresh();
  const off = engine.onStateChange(refresh);
  const offSettings = engine.onSettingsChange(refresh);
  nativeTheme.on('updated', refresh);
  return () => {
    if (disposed) return;
    disposed = true;
    off();
    offSettings();
    nativeTheme.off('updated', refresh);
    clearInterval(timer);
    timer = undefined;
    syncShortcut();
    tray.destroy();
  };
}
