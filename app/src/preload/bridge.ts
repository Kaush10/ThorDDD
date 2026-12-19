import type { Bridge, Commands, Events } from '../shared';
import type { IpcRenderer } from 'electron';
export function createBridge(ipc: Pick<IpcRenderer, 'invoke' | 'on' | 'removeListener'>): Bridge {
  function call<K extends keyof Commands>(key: K, ...args: Parameters<Commands[K]>) {
    return ipc.invoke('thor:' + key, ...args);
  }
  function subscribe<K extends keyof Events>(key: K) {
    return (listener: (value: Events[K]) => void) => {
      if (typeof listener !== 'function') return () => {};
      let active = true;
      const receive = (_: unknown, value: Events[K]) => listener(value);
      ipc.on('thor:' + key, receive);
      return () => {
        if (!active) return;
        active = false;
        ipc.removeListener('thor:' + key, receive);
      };
    };
  }
  return {
    getInitialState: () => call('getInitialState'),
    startDock: () => call('startDock'),
    stopSession: () => call('stopSession'),
    emergencyRestore: () => call('emergencyRestore'),
    recheckTools: () => call('recheckTools'),
    pollDevicesOnce: () => call('pollDevicesOnce'),
    dismissError: () => call('dismissError'),
    selectDevice: (s) => call('selectDevice', s),
    updateSettings: (p) => call('updateSettings', p),
    applyPreset: (p) => call('applyPreset', p),
    completeOnboarding: () => call('completeOnboarding'),
    reopenOnboarding: () => call('reopenOnboarding'),
    copyDiagnostics: () => call('copyDiagnostics'),
    openExternalHelp: (t) => call('openExternalHelp', t),
    onStateChange: subscribe('onStateChange'),
    onLogsAppend: subscribe('onLogsAppend'),
    onDisplaysChanged: subscribe('onDisplaysChanged'),
    onSettingsChange: subscribe('onSettingsChange'),
    onThemeChange: subscribe('onThemeChange'),
  };
}
