export const DEFAULT_STOP_SHORTCUT = 'CommandOrControl+Shift+Q';

export const SHORTCUT_HINT = 'Hold Ctrl or Alt, then press another key. Esc cancels.';

/** Windows virtual-key codes. Electron registers the same codes, so every keyboard layout agrees. */
const KEYS = new Map<number, string>([
  ...Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', (c) => [c.charCodeAt(0), c] as const),
  ...Array.from({ length: 12 }, (_, i) => [112 + i, `F${i + 1}`] as const),
  [32, 'Space'],
  [33, 'PageUp'],
  [34, 'PageDown'],
  [35, 'End'],
  [36, 'Home'],
  [37, 'Left'],
  [38, 'Up'],
  [39, 'Right'],
  [40, 'Down'],
  [45, 'Insert'],
  [46, 'Delete'],
]);
export const SHORTCUT_KEYS: readonly string[] = [...KEYS.values()];
const KEY_NAMES = new Map(SHORTCUT_KEYS.map((key) => [key.toLowerCase(), key]));

const MODIFIERS = new Map([
  ['commandorcontrol', 'CommandOrControl'],
  ['cmdorctrl', 'CommandOrControl'],
  ['control', 'CommandOrControl'],
  ['ctrl', 'CommandOrControl'],
  ['alt', 'Alt'],
  ['altgraph', 'Alt'],
  ['shift', 'Shift'],
  ['super', 'Super'],
  ['meta', 'Super'],
]);

/** A global shortcut takes these from every other app until the session ends. */
const RESERVED = new Set([
  'Alt+F4',
  'Alt+Space',
  'Ctrl+Alt+Delete',
  'Ctrl+A',
  'Ctrl+C',
  'Ctrl+V',
  'Ctrl+X',
  'Ctrl+Z',
]);

/** The keycap and menu text, such as `Ctrl+Shift+Q`. */
export const shortcutLabel = (shortcut: string) => shortcut.replace('CommandOrControl', 'Ctrl');

export const shortcutWarning = (shortcut: string) => `${shortcutLabel(shortcut)} unavailable`;

/** Accepts an Electron accelerator in any spelling. Returns the one ThorDDD stores, or why not. */
export function checkShortcut(
  value: unknown,
): { shortcut: string; reason: null } | { shortcut: null; reason: string } {
  const refuse = (reason: string) => ({ shortcut: null, reason });
  if (typeof value !== 'string') return refuse(SHORTCUT_HINT);
  const unsupported = 'Use a letter, a number, F1 to F11, or an arrow key.';
  if (/[^\x20-\x7e]/.test(value)) return refuse(unsupported);
  const held = new Set<string>();
  const keys: string[] = [];
  for (const part of value.split('+')) {
    const name = part.trim().toLowerCase();
    const modifier = MODIFIERS.get(name);
    if (modifier) held.add(modifier);
    else keys.push(name);
  }
  if (held.has('Super')) return refuse('Windows keeps the Windows key for its own shortcuts.');
  if (keys.includes('escape') || keys.includes('esc'))
    return refuse('Esc cancels recording. Choose another key.');
  if (!keys.length) return refuse(SHORTCUT_HINT);
  const key = KEY_NAMES.get(keys.join('+'));
  if (!key) return refuse(unsupported);
  if (!held.has('CommandOrControl') && !held.has('Alt'))
    return refuse('Add Ctrl or Alt, so typing cannot trigger it.');
  const shortcut = [
    ...['CommandOrControl', 'Alt', 'Shift'].filter((modifier) => held.has(modifier)),
    key,
  ].join('+');
  const label = shortcutLabel(shortcut);
  // RegisterHotKey reserves F12 for the Windows debugger.
  return key === 'F12' || RESERVED.has(label)
    ? refuse(`Windows already uses ${label}. Choose another shortcut.`)
    : { shortcut, reason: null };
}

/** The accelerator a key press spells, for `checkShortcut` to judge. */
export function pressedShortcut(
  e: Pick<KeyboardEvent, 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey' | 'key' | 'keyCode'>,
): string {
  return [
    e.ctrlKey && 'Ctrl',
    e.altKey && 'Alt',
    e.shiftKey && 'Shift',
    e.metaKey && 'Super',
    // A keypad digit has the same character as a top-row digit but a different virtual key.
    KEYS.get(e.keyCode) ?? (MODIFIERS.has(e.key.toLowerCase()) ? e.key : 'Unidentified'),
  ]
    .filter(Boolean)
    .join('+');
}
