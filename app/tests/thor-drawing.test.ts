import { Resvg } from '@resvg/resvg-js';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const flat = (markup: string) => markup.replace(/\s+/g, ' ');
const source = read('assets/thor.svg');
const plate = read('src/renderer/plate.css');
const page = read('../docs/index.html');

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

  // The landing page draws both on one 1640 x 1160 grid, so a new screenshot can move text under it.
  it.each(['light', 'dark'])('covers nothing but empty window in the %s landing screenshot', (theme) => {
    const png = readFileSync(new URL(`../../docs/screenshots/ready-${theme}.png`, import.meta.url));
    const tag = /<svg class="thor"[^>]*>/.exec(page)?.[0] ?? '';
    const [x, y, width, height] = ['x', 'y', 'width', 'height'].map((name) =>
      Number(new RegExp(` ${name}="(\\d+)"`).exec(tag)?.[1]),
    ) as [number, number, number, number];
    const covered = Math.min(1160, y + height) - y;
    const { pixels } = new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${covered}">
      <image x="${-x}" y="${-y}" width="1640" height="1160" href="data:image/png;base64,${png.toString('base64')}"/>
    </svg>`).render();
    const colors = new Set(new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length / 4));
    expect(colors.size).toBe(1);
  });
});
