import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultSettings, LogBuffer } from '../src/core';
import type { LogEntry, LogLevel } from '../src/core/types';
import { LogsContext } from '../src/renderer/kit';
import {
  createLogStore,
  filterLogs,
  fixture,
  mergeLogEntries,
  opensLogSearch,
} from '../src/renderer/model';
import { Diagnostics } from '../src/renderer/Screens';

const line = (id: number, message = `line-${id}.`, level: LogLevel = 'info'): LogEntry => ({
  id,
  timestamp: '2026-12-27T09:14:02.000Z',
  level,
  scope: 'engine',
  message,
});
const lines = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => line(from + i));
const ids = (entries: LogEntry[]) => entries.map((e) => e.id);

function render(store: ReturnType<typeof createLogStore>) {
  const ui = {
    ...fixture('diagnostics', 'light', createDefaultSettings()),
    board: 'diagnostics' as const,
    go: vi.fn(),
    update: vi.fn(),
    preset: vi.fn(),
    profile: { save: vi.fn(), duplicate: vi.fn(), rename: vi.fn(), remove: vi.fn() },
    device: vi.fn(),
  };
  return renderToStaticMarkup(
    createElement(LogsContext.Provider, { value: store }, createElement(Diagnostics, { ui })),
  );
}
const clearButton = (markup: string) => markup.match(/<button aria-label="Clear session log"[^>]*>/)![0];

describe('session log filter', () => {
  const log = [
    line(1, 'Top screen: WARN: Device disconnected', 'warn'),
    line(2, 'Bottom screen: ERROR: Device disconnected', 'error'),
    line(3, 'Top and bottom streams active'),
    line(4, 'Display 4 override at 480 dpi (100%)'),
  ];

  it('finds text in any letter case and ignores spaces around it', () => {
    expect(ids(filterLogs(log, 'All', 'TOP'))).toEqual([1, 3]);
    expect(ids(filterLogs(log, 'All', '  device disc '))).toEqual([1, 2]);
  });

  it('combines the text with the severity', () => {
    expect(ids(filterLogs(log, 'Warnings', 'disconnected'))).toEqual([1]);
    expect(ids(filterLogs(log, 'Errors', 'disconnected'))).toEqual([2]);
    expect(ids(filterLogs(log, 'Errors', ''))).toEqual([2]);
    expect(filterLogs(log, 'Errors', 'streams')).toEqual([]);
  });

  it('matches punctuation literally', () => {
    expect(ids(filterLogs(log, 'All', '(100%)'))).toEqual([4]);
    expect(filterLogs(log, 'All', '.*')).toEqual([]);
  });

  it('keeps the same list when nothing narrows it, so the rows do not render again', () => {
    expect(filterLogs(log, 'All', '   ')).toBe(log);
  });
});

describe('session log shortcuts', () => {
  const press = (key: string, typing = false, held = {}) =>
    opensLogSearch({ key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...held }, typing);

  it('opens search with Ctrl+F, even from a field or with Caps Lock on', () => {
    expect(press('f', false, { ctrlKey: true })).toBe(true);
    expect(press('F', true, { ctrlKey: true })).toBe(true);
  });

  it('opens search with a slash only when it is not being typed', () => {
    expect(press('/')).toBe(true);
    expect(press('/', true)).toBe(false);
  });

  it('leaves other keys alone, including AltGr combinations', () => {
    expect(press('f')).toBe(false);
    expect(press('/', false, { ctrlKey: true })).toBe(false);
    expect(press('/', false, { altKey: true })).toBe(false);
    expect(press('/', false, { metaKey: true })).toBe(false);
    expect(press('f', false, { ctrlKey: true, altKey: true })).toBe(false);
    expect(press('f', false, { ctrlKey: true, shiftKey: true })).toBe(false);
  });
});

describe('clearing the session log', () => {
  it('ignores empty clears and replays of a batch already in the bootstrap snapshot', () => {
    const store = createLogStore([]);
    const heard = vi.fn();
    store.subscribe(heard);
    store.clear();
    expect(store.isCleared()).toBe(false);
    store.update(() => lines(1, 5));
    store.clear();
    const empty = store.get();
    store.update((prev) => mergeLogEntries(prev, lines(4, 5)));
    store.update(() => lines(1, 5));
    store.clear();
    expect(store.get()).toBe(empty);
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('retires the clear mark when its line leaves the engine buffer', () => {
    const buffer = new LogBuffer();
    for (let i = 1; i <= 1000; i++) buffer.info('engine', String(i));
    const store = createLogStore(buffer.getEntries());
    store.clear();
    const fresh = buffer.info('engine', 'after');
    store.update((prev) => mergeLogEntries(prev, [fresh]));
    expect(store.get()).toEqual([fresh]);
    for (let i = 0; i < 999; i++) buffer.info('engine', 'later');
    store.update(() => buffer.getEntries());
    expect(store.isCleared()).toBe(false);
    expect(store.get()).toEqual(buffer.getEntries());
  });

  it('recognizes a replacement log that has already reused the cleared id', () => {
    const store = createLogStore(lines(1, 3));
    store.clear();
    const restarted = lines(1, 4).map((e) => ({ ...e, message: 'new run' }));
    store.update(() => restarted);
    expect(ids(store.get())).toEqual([1, 2, 3, 4]);
  });

  it('keeps the first batch of a restarted engine even when its ids overlap', () => {
    const store = createLogStore(lines(1, 5));
    store.clear();
    const first = new LogBuffer().info('engine', 'restarted');
    store.update((prev) => mergeLogEntries(prev, [first]));
    expect(store.get()).toEqual([first]);
  });

  it('hides what was logged so far and shows what comes next', () => {
    const store = createLogStore(lines(1, 5));
    const heard = vi.fn();
    store.subscribe(heard);
    store.clear();
    expect(store.get()).toEqual([]);
    expect(heard).toHaveBeenCalledTimes(1);
    store.update((prev) => mergeLogEntries(prev, lines(6, 7)));
    expect(ids(store.get())).toEqual([6, 7]);
    store.clear();
    store.update((prev) => mergeLogEntries(prev, [line(8)]));
    expect(ids(store.get())).toEqual([8]);
  });

  it('stays cleared when the engine sends its whole log again', () => {
    const store = createLogStore(lines(1, 5));
    store.clear();
    store.update(() => lines(1, 6));
    expect(ids(store.get())).toEqual([6]);
  });

  it('shows a log whose ids started over', () => {
    const store = createLogStore(lines(1, 500));
    store.clear();
    store.update(() => lines(1, 3));
    expect(ids(store.get())).toEqual([1, 2, 3]);
    // The old mark must not hide line 500 when the new log reaches it.
    store.update((prev) => mergeLogEntries(prev, lines(4, 501)));
    expect(store.get()).toHaveLength(501);
  });

  it('says that the log was cleared, and offers Clear only when there is something to clear', () => {
    const empty = render(createLogStore([]));
    expect(empty).toContain('Nothing logged yet.');
    expect(clearButton(empty)).toContain('disabled');

    const store = createLogStore(lines(1, 5));
    expect(clearButton(render(store))).not.toContain('disabled');
    store.clear();
    const cleared = render(store);
    expect(cleared).toContain('Log cleared. The report keeps earlier lines.');
    expect(cleared).not.toContain('line-5.');
    expect(clearButton(cleared)).toContain('disabled');
  });
});

describe('session log window', () => {
  it('renders the newest 60 of a long log, and every line of a short one', () => {
    const long = render(createLogStore(lines(1, 1000)));
    expect(long.match(/line-\d+\./g)).toEqual(lines(941, 1000).map((e) => e.message));
    expect(render(createLogStore(lines(1, 120))).match(/line-\d+\./g)).toHaveLength(120);
  });

  it('shows no count or jump button while the whole log is followed', () => {
    const markup = render(createLogStore(lines(1, 1000)));
    expect(markup).toContain('<span role="status" class="count"></span>');
    expect(markup).not.toContain('Jump to latest');
  });
});
