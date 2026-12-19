import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { IpcRenderer } from 'electron';
import {
  createDefaultSettings,
  FakeCommandRunner,
  FakeDisplayProvider,
  InMemoryFileSystem,
  ThorEngine,
} from '../src/core';
import { commands, validatePatch } from '../src/main/commands';
import { createBridge } from '../src/preload/bridge';
import { elapsed, parseBoard, states } from '../src/shared';
import { fixture, companionBoard } from '../src/renderer/model';
import { Companion } from '../src/renderer/Companion';
import { Preferences } from '../src/renderer/Preferences';
import { Setup, Diagnostics, TrayPreview } from '../src/renderer/Screens';
import { Theme } from '../src/renderer/kit';

describe('IPC', () => {
  it('rejects private keys, malformed values and out-of-range device flags', () => {
    for (const patch of [
      null,
      [],
      { migration: {} },
      { general: { globalStopShortcut: 'A' } },
      { display: { bottomDensity: 1 } },
      { stream: { operatingRateFps: 90 } },
      { general: { theme: 'other' } },
      JSON.parse('{"stream":{"__proto__":{}}}'),
    ]) {
      expect(() => validatePatch(patch)).toThrow();
    }
    expect(validatePatch({ stream: { audioCodec: 'opus' } })).toEqual({
      stream: { audioCodec: 'opus' },
    });
  });
  it('exposes named methods, strips privileged events and unsubscribes only the caller', async () => {
    const ipc = Object.assign(new EventEmitter(), { invoke: vi.fn() });
    const api = createBridge(ipc as unknown as IpcRenderer);
    expect(api).not.toHaveProperty('invoke');
    const cb = vi.fn(),
      second = vi.fn();
    const off = api.onThemeChange(cb);
    api.onThemeChange(second);
    ipc.emit('thor:onThemeChange', { sender: {} }, 'dark');
    expect(cb).toHaveBeenCalledWith('dark');
    off();
    ipc.emit('thor:onThemeChange', {}, 'light');
    expect(cb).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
    await api.stopSession();
    expect(ipc.invoke).toHaveBeenCalledWith('thor:stopSession');
  });
  it('serializes setting changes and rejects unlisted presets and devices', async () => {
    const engine = new ThorEngine({
      dataDir: 'data',
      runner: new FakeCommandRunner(),
      displayProvider: new FakeDisplayProvider(),
      fs: new InMemoryFileSystem(),
      autoStartPolling: false,
    });
    const api = commands(engine, {
      version: 'test',
      theme: () => 'dark',
      settings: vi.fn(),
      copy: vi.fn(),
      help: vi.fn(),
    });
    await Promise.all([
      api.updateSettings({ general: { theme: 'light' } }),
      api.applyPreset('balanced'),
    ]);
    expect(engine.getSettings()).toMatchObject({
      general: { theme: 'light' },
      stream: { topBitrateMbps: 48 },
    });
    expect(() => api.applyPreset('unlisted' as never)).toThrow();
    await expect(api.selectDevice('unlisted')).rejects.toThrow();
    await expect(api.openExternalHelp('other' as never)).rejects.toThrow();
  });
});

describe('renderer', () => {
  it('rejects unknown demo names, formats elapsed time without day rollover', () => {
    expect(() => parseBoard('other')).toThrow();
    expect(elapsed(0, 872000)).toBe('00:14:32');
    expect(elapsed(0, 90000000)).toBe('25:00:00');
  });
  it.each(states)('renders %s in both themes without hardware', (board) => {
    for (const theme of ['light', 'dark'] as const) {
      const ui = {
        ...fixture(board, theme, createDefaultSettings()),
        board,
        go: vi.fn(),
        update: vi.fn(),
        preset: vi.fn(),
      };
      const screen = board.startsWith('tray')
        ? createElement(TrayPreview, { active: board === 'tray-active' })
        : createElement(
            board.startsWith('settings')
              ? Preferences
              : board.startsWith('onboarding')
                ? Setup
                : board === 'diagnostics'
                  ? Diagnostics
                  : Companion,
            { ui },
          );
      const markup = renderToStaticMarkup(createElement(Theme.Provider, { value: theme }, screen));
      expect(markup).not.toMatch(/undefined|NaN|[A-Z]:\\/);
      expect(markup.length).toBeGreaterThan(500);
      if (screen.type === Companion) expect(companionBoard(ui.snapshot)).toBe(board);
      if (board === 'active') {
        expect(markup).toContain('00:14:32');
        expect(markup).toContain('End Session');
      }
      if (board === 'diagnostics') expect(markup.match(/class="warn"/g)).toHaveLength(1);
    }
  });
});
