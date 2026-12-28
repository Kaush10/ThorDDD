import { describe, expect, it } from 'vitest';
import { createDefaultSettings, sanitizeSettings } from '../src/core/settings-store';
import {
  checkShortcut,
  DEFAULT_STOP_SHORTCUT,
  pressedShortcut,
  SHORTCUT_HINT,
  shortcutLabel,
} from '../src/core/shortcut';
import { validatePatch } from '../src/main/commands';

const BARE = 'Add Ctrl or Alt, so typing cannot trigger it.';
const UNSUPPORTED = 'Use a letter, a number, F1 to F11, or an arrow key.';
const taken = (label: string) => `Windows already uses ${label}. Choose another shortcut.`;

describe('checkShortcut', () => {
  it.each([
    ['CommandOrControl+Shift+Q', 'CommandOrControl+Shift+Q', 'Ctrl+Shift+Q'],
    [' shift + ctrl + q ', 'CommandOrControl+Shift+Q', 'Ctrl+Shift+Q'],
    ['Shift+Alt+Control+7', 'CommandOrControl+Alt+Shift+7', 'Ctrl+Alt+Shift+7'],
    ['Alt+f11', 'Alt+F11', 'Alt+F11'],
    ['Ctrl+pageup', 'CommandOrControl+PageUp', 'Ctrl+PageUp'],
    ['Ctrl+Shift+C', 'CommandOrControl+Shift+C', 'Ctrl+Shift+C'],
  ])('stores %s as %s and shows %s', (typed, stored, label) => {
    expect(checkShortcut(typed)).toEqual({ shortcut: stored, reason: null });
    expect(shortcutLabel(stored)).toBe(label);
  });

  it.each([
    [undefined, SHORTCUT_HINT],
    ['', UNSUPPORTED],
    ['Q', BARE],
    ['F5', BARE],
    ['Shift+Q', BARE],
    ['Ctrl+Shift', SHORTCUT_HINT],
    ['Escape', 'Esc cancels recording. Choose another key.'],
    ['Ctrl+Shift+Esc', 'Esc cancels recording. Choose another key.'],
    ['Super+Ctrl+Q', 'Windows keeps the Windows key for its own shortcuts.'],
    ['Ctrl+A+B', UNSUPPORTED],
    ['Ctrl++', UNSUPPORTED],
    ['Ctrl+F13', UNSUPPORTED],
    ['Alt+F12', taken('Alt+F12')],
    ['Ctrl+Tab', UNSUPPORTED],
    ['Alt+F4', taken('Alt+F4')],
    ['Alt+Space', taken('Alt+Space')],
    ['Alt+Control+Delete', taken('Ctrl+Alt+Delete')],
    ['CommandOrControl+C', taken('Ctrl+C')],
  ])('refuses %s with a reason', (typed, reason) => {
    expect(checkShortcut(typed)).toEqual({ shortcut: null, reason });
  });
});

it('reads a key press by its virtual-key code, not by the character it types', () => {
  const press = (key: string, keyCode: number, held: Partial<KeyboardEvent> = {}) =>
    checkShortcut(
      pressedShortcut({
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        metaKey: false,
        ...held,
        key,
        keyCode,
      }),
    );
  const ctrl = { ctrlKey: true };
  expect(press('!', 49, { ...ctrl, shiftKey: true }).shortcut).toBe('CommandOrControl+Shift+1');
  // AltGr types @ here, and a Cyrillic layout types й.
  expect(press('@', 81, { ...ctrl, altKey: true }).shortcut).toBe('CommandOrControl+Alt+Q');
  expect(press('й', 81, ctrl).shortcut).toBe('CommandOrControl+Q');
  expect(press('F9', 120, { altKey: true }).shortcut).toBe('Alt+F9');
  // Holding a modifier is the start of a shortcut, not a mistake.
  expect(press('Control', 17, ctrl).reason).toBe(SHORTCUT_HINT);
  expect(press('AltGraph', 18, { ...ctrl, altKey: true }).reason).toBe(SHORTCUT_HINT);
  expect(press('+', 187, ctrl).reason).toBe(UNSUPPORTED);
  // Num Lock switches the keypad between a distinct digit and a navigation key.
  expect(press('1', 97, ctrl).reason).toBe(UNSUPPORTED);
  expect(press('End', 35, ctrl).shortcut).toBe('CommandOrControl+End');
  expect(press('1', 97, { ...ctrl, shiftKey: true }).reason).toBe(UNSUPPORTED);
});

it('loads saved shortcuts and replaces unusable ones with the default', () => {
  const load = (globalStopShortcut: unknown) =>
    sanitizeSettings({ general: { theme: 'dark', globalStopShortcut } }).general;
  expect(createDefaultSettings().general.globalStopShortcut).toBe('CommandOrControl+Shift+Q');
  expect(load('CommandOrControl+Shift+Q').globalStopShortcut).toBe('CommandOrControl+Shift+Q');
  expect(load('Ctrl+Alt+F9').globalStopShortcut).toBe('CommandOrControl+Alt+F9');
  // The Kelvin sign folds to ASCII k, which would bind a different key.
  for (const broken of [undefined, null, 7, '', 'Q', 'Alt+F4', 'Ctrl+Nonsense', 'Alt+\u212a', 'Ctrl+\nQ'])
    expect(load(broken)).toMatchObject({ theme: 'dark', globalStopShortcut: DEFAULT_STOP_SHORTCUT });
});

it('lets the page change the shortcut only to a valid one, and says why not', () => {
  const patch = (globalStopShortcut: unknown) =>
    validatePatch({ general: { theme: 'dark', globalStopShortcut } });
  expect(patch('Ctrl+Alt+F9')).toEqual({
    general: { theme: 'dark', globalStopShortcut: 'CommandOrControl+Alt+F9' },
  });
  expect(() => patch('Alt+F4')).toThrow(taken('Alt+F4'));
  expect(() => patch('Q')).toThrow(BARE);
  expect(() => patch(null)).toThrow(SHORTCUT_HINT);
  expect(() => validatePatch({ stream: { globalStopShortcut: 'Alt+7' } })).toThrow('Invalid setting');
});
