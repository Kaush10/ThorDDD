import { expect, it, vi } from 'vitest';
import { globalShortcut } from 'electron';
import { companion } from '../src/main/tray';
import { createDefaultSettings, type ThorEngine } from '../src/core';
import { fixture } from '../src/renderer/model';

vi.mock('electron', () => ({
  Menu: { buildFromTemplate: vi.fn() },
  Tray: class {
    on() {}
    setImage() {}
    setToolTip() {}
    setContextMenu() {}
    destroy() {}
  },
  nativeTheme: { on: vi.fn(), off: vi.fn() },
  nativeImage: { createFromPath: vi.fn() },
  globalShortcut: { register: vi.fn(() => true), unregister: vi.fn() },
}));
it('owns Ctrl+Shift+Q only between ActiveSession and cleanup', () => {
  let snapshot = fixture('ready', 'light', createDefaultSettings()).snapshot;
  let refresh = () => {};
  const stopSession = vi.fn();
  const engine = {
    getSnapshot: () => snapshot,
    onStateChange: (cb: () => void) => {
      refresh = cb;
      return () => {};
    },
    stopSession,
  };
  const dispose = companion(engine as unknown as ThorEngine, 'assets', vi.fn(), vi.fn());
  try {
    expect(globalShortcut.register).not.toHaveBeenCalled();
    snapshot = fixture('active', 'dark', createDefaultSettings()).snapshot;
    refresh();
    refresh();
    expect(globalShortcut.register).toHaveBeenCalledTimes(1);
    const [key, stop] = vi.mocked(globalShortcut.register).mock.calls[0]!;
    expect(key).toBe('Ctrl+Shift+Q');
    stop();
    expect(stopSession).toHaveBeenCalledWith('hotkey-stop');
    if (snapshot.state !== 'ActiveSession') throw Error('Invalid fixture');
    snapshot = {
      state: 'CleaningUp',
      toolHealth: snapshot.toolHealth,
      step: 'restore',
      reason: 'hotkey-stop',
    };
    refresh();
    expect(globalShortcut.unregister).toHaveBeenCalledWith(key);
  } finally {
    dispose();
  }
});
