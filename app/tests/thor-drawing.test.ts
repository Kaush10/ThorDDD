import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const flat = (markup: string) => markup.replace(/\s+/g, ' ');
const source = read('assets/thor.svg');
const plate = read('src/renderer/plate.css');

function box(id: string) {
  const tag = new RegExp(`<rect id="${id}"[^>]*>`).exec(source)?.[0] ?? '';
  const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((name) =>
    Number(new RegExp(` ${name}="([\\d.]+)"`).exec(tag)?.[1]),
  ) as [number, number, number, number];
  return { x, y, w, h, centre: x + w / 2 };
}
const top = box('thor-top-screen');
const bottom = box('thor-bottom-screen');

describe('Ayn Thor drawing', () => {
  it('keeps the real screen shapes, with the bottom screen landscape and centred', () => {
    expect(top.w / top.h).toBeCloseTo(16 / 9, 2);
    expect(bottom.w / bottom.h).toBeCloseTo(1240 / 1080, 2);
    expect(bottom.w).toBeLessThan(top.w);
    expect(bottom.y).toBeGreaterThan(top.y + top.h);
    expect(bottom.centre).toBe(top.centre);
  });

  it('puts USB-C at the bottom centre', () => {
    const usb = box('thor-usb-c');
    expect(usb.centre).toBe(bottom.centre);
    expect(usb.y).toBeGreaterThan(bottom.y + bottom.h);
  });

  it.each([
    ['top', top],
    ['bottom', bottom],
  ])('lays the app plate %s scene over the drawn screen', (name, { x, y, w, h }) => {
    const rule = flat(new RegExp(`\\.glass\\.${name} \\{([^}]*)\\}`).exec(plate)?.[1] ?? '');
    expect(rule).toContain(`--x: ${x}; --y: ${y}; --w: ${w}; --h: ${h};`);
  });

  it.each(['index.html', 'hero-light.svg', 'hero-dark.svg', 'architecture-light.svg', 'architecture-dark.svg'])(
    'is embedded unchanged in docs/%s',
    (file) => {
      const group = /<g id="thor"[\s\S]*<\/g>(?=\s*<\/svg>)/.exec(source)?.[0] ?? 'missing';
      expect(flat(read(`../docs/${file}`))).toContain(flat(group));
    },
  );
});
