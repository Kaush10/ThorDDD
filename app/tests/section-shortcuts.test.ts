import { describe, expect, it } from 'vitest';
import { goesBack, preferencesFrom, sectionForKey } from '../src/renderer/model';

const ctrl = (keyCode: number, held: Partial<Parameters<typeof sectionForKey>[0]> = {}) => ({
  keyCode,
  repeat: false,
  ctrlKey: true,
  altKey: false,
  metaKey: false,
  shiftKey: false,
  ...held,
});
const [ONE, TWO, THREE, COMMA, IME] = [49, 50, 51, 188, 229];

describe('section shortcuts', () => {
  it('opens Companion, Preferences and Diagnostics', () => {
    expect([ONE, TWO, COMMA, THREE].map((key) => sectionForKey(ctrl(key)))).toEqual([
      'Companion',
      'Preferences',
      'Preferences',
      'Diagnostics',
    ]);
  });

  it.each([
    ['without Ctrl', { ctrlKey: false }],
    ['with Alt, as AltGr sends it', { altKey: true }],
    ['with Shift', { shiftKey: true }],
    ['with the Windows key', { metaKey: true }],
    ['while the key repeats', { repeat: true }],
  ])('does nothing %s', (_, held) => {
    for (const key of [ONE, TWO, COMMA, THREE]) expect(sectionForKey(ctrl(key, held))).toBeUndefined();
  });

  it('does nothing for other keys, or while an IME is composing', () => {
    for (const key of [IME, 48, 52, 'F'.charCodeAt(0)]) expect(sectionForKey(ctrl(key))).toBeUndefined();
  });
});

describe('going back through setup', () => {
  const altLeft = { ...ctrl(37), key: 'ArrowLeft', ctrlKey: false, altKey: true };

  it('takes Alt+Left alone, once per press', () => {
    expect(goesBack(altLeft)).toBe(true);
    for (const other of [
      { altKey: false },
      { ctrlKey: true },
      { shiftKey: true },
      { metaKey: true },
      { repeat: true },
      { key: 'ArrowRight' },
    ])
      expect(goesBack({ ...altLeft, ...other })).toBe(false);
  });
});

describe('Open Preferences…', () => {
  it('returns to the last pane from Companion and Diagnostics', () => {
    for (const board of ['ready', 'active', 'waiting', 'error', 'diagnostics'] as const)
      expect(preferencesFrom(board, 'settings-video')).toBe('settings-video');
  });

  it('leaves unfinished setup and an open pane where they are', () => {
    for (const board of ['onboarding-1', 'onboarding-3', 'settings', 'settings-devices'] as const)
      expect(preferencesFrom(board, 'settings-video')).toBe(board);
  });
});
