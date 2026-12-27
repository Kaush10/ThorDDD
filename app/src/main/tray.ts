import { Menu, Tray, globalShortcut, nativeTheme, nativeImage } from 'electron';
import { join } from 'node:path';
import type { ThorEngine } from '../core';
import { currentDeviceName, dockChoice } from '../core/devices';
import { currentPreset, presetChoices } from '../core/presets';
import { locksSettings } from '../core/state-machine';
import { elapsed } from '../shared';

export function companion(engine: ThorEngine, assets: string, open: () => void, quit: () => void) {
  const shortcut = 'Ctrl+Shift+Q';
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
  let shortcutRegistered = false;
  let disposed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  function unregisterShortcut() {
    if (!shortcutRegistered) return;
    globalShortcut.unregister(shortcut);
    shortcutRegistered = false;
  }
  /** Windows moves a radio check on click. After a failed pick, show what is saved again. */
  function rebuildMenu() {
    lastMenuKey = '';
    refresh();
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
          if (!disposed && engine.getSnapshot().state === 'ActiveSession') void engine.stopSession('hotkey-stop');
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
    const { profiles, devices } = settings;
    const deviceName = currentDeviceName(s, devices);
    const tooltip = ['ThorDDD', deviceName, tooltipStatus].filter(Boolean).join(' · ');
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

    const menuKey = JSON.stringify([
      live,
      ready ? s.device.serial : null,
      menuStatus,
      locked,
      label,
      preset,
      choices,
      deviceName,
      dock,
    ]);
    if (lastMenuKey !== menuKey) {
      lastMenuKey = menuKey;
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: escapeMenuLabel(`${deviceName ?? 'Ayn Thor'} · ${menuStatus}`), enabled: false },
          { type: 'separator' },
          {
            label: live ? 'End Session' : 'Start Dual-Screen',
            enabled: ready || live,
            accelerator: live ? shortcut : undefined,
            registerAccelerator: false,
            click: () => {
              if (disposed) return;
              const current = engine.getSnapshot();
              if (live && current.state === 'ActiveSession') void engine.stopSession();
              else if (
                ready &&
                current.state === 'Connecting' &&
                current.device.serial === s.device.serial &&
                !current.pendingRecovery?.pendingAndroidRestore
              )
                void engine.startDock();
            },
          },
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
            click: () => {
              if (!disposed) void engine.emergencyRestore();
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
    unregisterShortcut();
    tray.destroy();
  };
}
