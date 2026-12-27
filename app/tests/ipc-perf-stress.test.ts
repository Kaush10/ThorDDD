import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import {
  FakeClock,
  LogBuffer,
  type DeviceInfo,
  type EngineSnapshot,
  type LogEntry,
  type ThorSettings,
  type ToolHealthReport,
} from '../src/core';
import { forwardEngineEvents } from '../src/main/ipc';
import { createLogStore, mergeLogEntries } from '../src/renderer/model';

const MOCK_TOOL_HEALTH: ToolHealthReport = {
  ok: true,
  paths: {
    binDir: 'bin',
    adbPath: 'bin/adb.exe',
    scrcpyPath: 'bin/scrcpy.exe',
    scrcpyServerPath: 'bin/scrcpy-server',
    virtualDesktopPath: 'bin/VirtualDesktop11-24H2.exe',
  },
  virtualDesktopAvailable: true,
  missingRequired: [],
  corruptFiles: [],
  warnings: [],
  files: [],
};

const THOR_A: DeviceInfo = {
  serial: 'THOR-A',
  status: 'device',
  model: 'Ayn_Thor',
  isLikelyThor: true,
};

function makeFakeWindow() {
  let destroyed = false;
  const send = vi.fn();
  const win = {
    isDestroyed: () => destroyed,
    webContents: {
      isDestroyed: () => destroyed,
      send,
    },
  } as unknown as BrowserWindow;
  return {
    win,
    send,
    destroy: () => {
      destroyed = true;
    },
  };
}

describe('IPC event coalescing and deduplication', () => {
  it('coalesces a 2,000-line synchronous log flood into one bounded batch retaining the newest 1,000 entries', async () => {
    const logger = new LogBuffer({ clock: new FakeClock(), capacity: 1000 });
    const stateListeners = new Set<(s: EngineSnapshot) => void>();
    const settingsListeners = new Set<(s: ThorSettings) => void>();
    const engine = {
      getSnapshot: (): EngineSnapshot => ({ state: 'Idle' }),
      onStateChange: (cb: (s: EngineSnapshot) => void) => {
        stateListeners.add(cb);
        return () => stateListeners.delete(cb);
      },
      onLogsAppend: (cb: (logs: LogEntry[]) => void) => logger.onAppend(cb),
      onSessionsChange: () => () => {},
      onSettingsChange: (cb: (s: ThorSettings) => void) => {
        settingsListeners.add(cb);
        return () => settingsListeners.delete(cb);
      },
    };
    const { win, send } = makeFakeWindow();
    const detach = forwardEngineEvents(engine, win, vi.fn());
    try {
      for (let i = 1; i <= 2000; i += 1) {
        logger.info('engine', `line-${i}`);
      }
      await Promise.resolve();
      expect(send).toHaveBeenCalledTimes(1);
      const [channel, payload] = send.mock.calls[0] as [string, LogEntry[]];
      expect(channel).toBe('thor:onLogsAppend');
      expect(payload).toHaveLength(1000);
      expect(payload[0]!.message).toBe('line-1001');
      expect(payload[999]!.message).toBe('line-2000');
    } finally {
      detach();
    }
  });

  it('paces sustained async log bursts to frame intervals and stops sending after dispose or destroy', async () => {
    vi.useFakeTimers();
    try {
      const logger = new LogBuffer({ clock: new FakeClock(), capacity: 1000 });
      const engine = {
        getSnapshot: (): EngineSnapshot => ({ state: 'Idle' }),
        onStateChange: () => () => {},
        onLogsAppend: (cb: (logs: LogEntry[]) => void) => logger.onAppend(cb),
        onSessionsChange: () => () => {},
        onSettingsChange: () => () => {},
      };
      const { win, send, destroy } = makeFakeWindow();
      const detach = forwardEngineEvents(engine, win, vi.fn());

      // First burst flushes on microtask immediately
      logger.info('engine', 'burst-1');
      await Promise.resolve();
      expect(send).toHaveBeenCalledTimes(1);

      // Additional logs during the 16ms cooldown coalesce into one batch
      for (let i = 1; i <= 50; i += 1) {
        logger.warn('scrcpy', `cooldown-${i}`);
      }
      await Promise.resolve();
      expect(send).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(16);
      expect(send).toHaveBeenCalledTimes(2);
      const [, secondBatch] = send.mock.calls[1] as [string, LogEntry[]];
      expect(secondBatch).toHaveLength(50);
      expect(secondBatch[49]!.message).toBe('cooldown-50');

      // Destroy prevents any queued flush from sending
      logger.error('scrcpy', 'after-destroy');
      destroy();
      vi.advanceTimersByTime(50);
      expect(send).toHaveBeenCalledTimes(2);

      detach();
    } finally {
      vi.useRealTimers();
    }
  });

  it('suppresses redundant identical poll snapshots while forwarding genuine state transitions', async () => {
    const initial: EngineSnapshot = {
      state: 'Connecting',
      toolHealth: MOCK_TOOL_HEALTH,
      device: THOR_A,
      devices: [THOR_A],
    };
    let onState: ((s: EngineSnapshot) => void) | undefined;
    const engine = {
      getSnapshot: () => initial,
      onStateChange: (cb: (s: EngineSnapshot) => void) => {
        onState = cb;
        return () => {
          onState = undefined;
        };
      },
      onLogsAppend: () => () => {},
      onSessionsChange: () => () => {},
      onSettingsChange: () => () => {},
    };
    const { win, send } = makeFakeWindow();
    const detach = forwardEngineEvents(engine, win, vi.fn());
    try {
      // 50 identical cloned poll snapshots produce 0 IPC messages
      for (let i = 0; i < 50; i += 1) {
        onState?.({
          state: 'Connecting',
          toolHealth: MOCK_TOOL_HEALTH,
          device: { ...THOR_A },
          devices: [{ ...THOR_A }],
        });
        await Promise.resolve();
      }
      expect(send).not.toHaveBeenCalled();

      // Genuine device loss is sent once
      const lost: EngineSnapshot = {
        state: 'WaitingForDevice',
        toolHealth: MOCK_TOOL_HEALTH,
        devices: [],
      };
      onState?.(lost);
      await Promise.resolve();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenLastCalledWith('thor:onStateChange', lost);

      // Synchronous burst of multiple transitions collapses to the final snapshot
      onState?.({ state: 'Unauthorized', toolHealth: MOCK_TOOL_HEALTH, device: { ...THOR_A, status: 'unauthorized' }, devices: [{ ...THOR_A, status: 'unauthorized' }] });
      onState?.(initial);
      await Promise.resolve();
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenLastCalledWith('thor:onStateChange', initial);
    } finally {
      detach();
    }
  });
});

describe('LogBuffer, mergeLogEntries, and LogStore stress behavior', () => {
  it('maintains exact FIFO tail and level filters across 5,000 appends in LogBuffer', () => {
    const buf = new LogBuffer({ clock: new FakeClock(), capacity: 1000 });
    for (let i = 1; i <= 5000; i += 1) {
      if (i % 100 === 0) buf.error('scrcpy', `e-${i}`);
      else if (i % 10 === 0) buf.warn('scrcpy', `w-${i}`);
      else buf.info('engine', `i-${i}`);
    }
    const all = buf.getEntries();
    expect(all).toHaveLength(1000);
    expect(all[0]!.id).toBe(4001);
    expect(all[999]!.id).toBe(5000);
    expect(buf.getEntries('error')).toHaveLength(10);
    expect(buf.getEntries('warn')).toHaveLength(90);
  });

  it('merges monotonic bursts without dropping tail and deduplicates overlapping reconciliation batches', () => {
    const make = (id: number): LogEntry => ({
      id,
      timestamp: '2026-12-26T00:00:00.000Z',
      level: 'info',
      scope: 'engine',
      message: `m-${id}`,
    });
    const base = Array.from({ length: 800 }, (_, i) => make(i + 1));
    const burst = Array.from({ length: 500 }, (_, i) => make(801 + i));
    const merged = mergeLogEntries(base, burst, 1000);
    expect(merged).toHaveLength(1000);
    expect(merged[0]!.id).toBe(301);
    expect(merged[999]!.id).toBe(1300);

    // Overlapping reconciliation IDs fall back to deduplication accurately
    const overlap = mergeLogEntries([make(10), make(11)], [make(11), make(12)], 1000);
    expect(overlap.map((e) => e.id)).toEqual([10, 11, 12]);

    // LogStore isolates notifications and skips unchanged references
    const store = createLogStore([make(1)]);
    const notified = vi.fn();
    const off = store.subscribe(notified);
    store.update((prev) => prev);
    expect(notified).not.toHaveBeenCalled();
    store.update((prev) => mergeLogEntries(prev, [make(2)]));
    expect(notified).toHaveBeenCalledTimes(1);
    expect(store.get().map((e) => e.id)).toEqual([1, 2]);
    off();
    store.update((prev) => mergeLogEntries(prev, [make(3)]));
    expect(notified).toHaveBeenCalledTimes(1);
  });
});
