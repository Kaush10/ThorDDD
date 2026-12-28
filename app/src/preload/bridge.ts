import type { Bridge, Commands, Events } from '../shared';
import type { IpcRenderer } from 'electron';
export function createBridge(ipc: Pick<IpcRenderer, 'invoke' | 'on' | 'removeListener'>): Bridge {
  function command<K extends keyof Commands>(key: K) {
    return (...args: Parameters<Commands[K]>) => ipc.invoke('thor:' + key, ...args);
  }
  function subscribe<K extends keyof Events>(key: K) {
    return (listener: (value: Events[K]) => void) => {
      if (typeof listener !== 'function') return () => {};
      let active = true;
      const receive = (_: unknown, value: Events[K]) => {
        if (active) listener(value);
      };
      ipc.on('thor:' + key, receive);
      return () => {
        if (!active) return;
        active = false;
        ipc.removeListener('thor:' + key, receive);
      };
    };
  }
  return {
    getInitialState: command('getInitialState'),
    startDock: command('startDock'),
    stopSession: command('stopSession'),
    retryCleanup: command('retryCleanup'),
    emergencyRestore: command('emergencyRestore'),
    recheckTools: command('recheckTools'),
    pollDevicesOnce: command('pollDevicesOnce'),
    dismissError: command('dismissError'),
    selectDevice: command('selectDevice'),
    updateSettings: command('updateSettings'),
    applyPreset: command('applyPreset'),
    saveProfile: command('saveProfile'),
    duplicatePreset: command('duplicatePreset'),
    renameProfile: command('renameProfile'),
    deleteProfile: command('deleteProfile'),
    updateDevice: command('updateDevice'),
    completeOnboarding: command('completeOnboarding'),
    reopenOnboarding: command('reopenOnboarding'),
    copyDiagnostics: command('copyDiagnostics'),
    exportDiagnostics: command('exportDiagnostics'),
    exportSettings: command('exportSettings'),
    importSettings: command('importSettings'),
    restoreSettings: command('restoreSettings'),
    resetSettings: command('resetSettings'),
    clearSessionHistory: command('clearSessionHistory'),
    openExternalHelp: command('openExternalHelp'),
    onStateChange: subscribe('onStateChange'),
    onLogsAppend: subscribe('onLogsAppend'),
    onSessionsChange: subscribe('onSessionsChange'),
    onDisplaysChanged: subscribe('onDisplaysChanged'),
    onSettingsChange: subscribe('onSettingsChange'),
    onThemeChange: subscribe('onThemeChange'),
    onOpenPreferences: subscribe('onOpenPreferences'),
  };
}
