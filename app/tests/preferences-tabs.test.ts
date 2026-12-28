import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultSettings } from '../src/core';
import { Preferences } from '../src/renderer/Preferences';
import { fixture, tabAfterKey, type UI } from '../src/renderer/model';

const press = (key: string, held: Partial<Record<'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey', boolean>> = {}) => ({
  key,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  shiftKey: false,
  ...held,
});

describe('tabAfterKey', () => {
  it('moves one tab with the arrows and wraps at both ends', () => {
    expect(tabAfterKey(press('ArrowDown'), 1, 5)).toBe(2);
    expect(tabAfterKey(press('ArrowUp'), 1, 5)).toBe(0);
    expect(tabAfterKey(press('ArrowDown'), 4, 5)).toBe(0);
    expect(tabAfterKey(press('ArrowUp'), 0, 5)).toBe(4);
  });

  it('jumps to the first and last tab with Home and End', () => {
    expect(tabAfterKey(press('Home'), 3, 5)).toBe(0);
    expect(tabAfterKey(press('End'), 1, 5)).toBe(4);
  });

  it('ignores a key pressed with a modifier', () => {
    for (const held of ['ctrlKey', 'altKey', 'metaKey', 'shiftKey'] as const) {
      for (const key of ['ArrowUp', 'ArrowDown', 'Home', 'End']) {
        expect(tabAfterKey(press(key, { [held]: true }), 2, 5)).toBeNull();
      }
    }
  });

  it('ignores keys the tab list does not handle', () => {
    for (const key of ['Tab', 'Enter', ' ', 'ArrowLeft', 'ArrowRight', 'a', 'G']) {
      expect(tabAfterKey(press(key), 2, 5)).toBeNull();
    }
  });
});

describe('Preferences tab list', () => {
  function render(board: UI['board']) {
    const ui: UI = {
      ...fixture('settings', 'light', createDefaultSettings()),
      board,
      go: vi.fn(),
      update: vi.fn(),
      preset: vi.fn(),
      profile: { save: vi.fn(), duplicate: vi.fn(), rename: vi.fn(), remove: vi.fn() },
      device: vi.fn(),
    };
    return renderToStaticMarkup(createElement(Preferences, { ui }));
  }

  it.each([
    ['settings', 'Displays'],
    ['settings-devices', 'Devices'],
  ] as const)('selects only the %s tab and labels the panel with it', (board, label) => {
    const markup = render(board);
    const list = /<div role="tablist"[^>]*>(.*?)<\/div>/.exec(markup)!;
    expect(list[0]).toContain('aria-orientation="vertical"');
    const tabs = list[1]!.match(/<button[^>]*>.*?<\/button>/g)!;
    expect(tabs.map((tab) => tab.replace(/<[^>]*>/g, ''))).toEqual([
      'Displays',
      'Video &amp; Audio',
      'Profiles',
      'Devices',
      'General',
    ]);
    const selected = tabs.filter((tab) => tab.includes('aria-selected="true"'));
    const tabbable = tabs.filter((tab) => tab.includes('tabindex="0"'));
    expect(selected).toHaveLength(1);
    expect(tabbable).toEqual(selected);
    expect(tabs.filter((tab) => tab.includes('tabindex="-1"'))).toHaveLength(4);
    expect(selected[0]).toContain(`>${label}</button>`);
    expect(selected[0]).toContain(`id="tab-${board}"`);
    expect(tabs.every((tab) => /role="tab".*aria-controls="prefs-panel"/.test(tab))).toBe(true);
    expect(markup).toMatch(
      new RegExp(`<section id="prefs-panel" role="tabpanel" aria-labelledby="tab-${board}"`),
    );
    expect(list[1]).not.toContain('role="status"');
    expect(markup).toMatch(/<\/div><p role="status">.*<\/p><\/nav>/);
  });
});
