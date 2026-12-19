import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

type RGBA = [number, number, number, number];
const css = readFileSync(new URL('../src/renderer/tokens.css', import.meta.url), 'utf8');

function token(theme: 'light' | 'dark', name: string): RGBA {
  const value = new RegExp(`--color-${theme}-${name}:\\s*([^;]+);`).exec(css)?.[1]?.trim() ?? '';
  const hex = /^#(\w\w)(\w\w)(\w\w)$/.exec(value);
  if (hex) return [hex[1], hex[2], hex[3]].map((h) => parseInt(h ?? '', 16)).concat(1) as RGBA;
  const rgb = /^rgb\((\d+) (\d+) (\d+) \/ (\d+)%\)$/.exec(value);
  if (!rgb) throw Error(`Unparsed token ${theme}-${name}: ${value}`);
  return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), Number(rgb[4]) / 100];
}

const over = ([r, g, b, a]: RGBA, [R, G, B]: RGBA): RGBA => [
  r * a + R * (1 - a),
  g * a + G * (1 - a),
  b * a + B * (1 - a),
  1,
];
const linear = (v: number) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
const luminance = ([r, g, b]: RGBA) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
const contrast = (a: RGBA, b: RGBA) => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

// Every small-text color the UI paints, on every background it is painted on.
const pairs: [fg: string, tint: string | null, grounds: string[]][] = [
  ['text-primary', null, ['canvas', 'surface', 'recessed']],
  ['text-secondary', null, ['canvas', 'surface', 'recessed']],
  ['text-tertiary', null, ['canvas', 'surface']],
  ['accent-text', null, ['canvas', 'surface']],
  ['accent-text', 'accent-soft', ['canvas', 'surface']],
  ['green', 'green-bg', ['canvas', 'surface']],
  ['amber', 'amber-bg', ['canvas', 'surface']],
  ['red', 'red-bg', ['canvas', 'surface']],
];

describe('theme tokens', () => {
  for (const theme of ['light', 'dark'] as const)
    it(`keep small text at WCAG AA in ${theme}`, () => {
      const failures = pairs.flatMap(([fg, tint, grounds]) =>
        grounds.flatMap((ground) => {
          const base = token(theme, ground);
          const ratio = contrast(token(theme, fg), tint ? over(token(theme, tint), base) : base);
          return ratio < 4.5 ? [`${fg} on ${tint ? tint + '/' : ''}${ground}: ${ratio.toFixed(2)}`] : [];
        }),
      );
      expect(failures).toEqual([]);
    });
});
