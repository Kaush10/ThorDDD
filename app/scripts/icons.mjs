import { build } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Resvg } from '@resvg/resvg-js';
import { mkdirSync, writeFileSync } from 'node:fs';
await build({
  entryPoints: ['src/renderer/kit.tsx'],
  bundle: true,
  platform: 'node',
  packages: 'external',
  outfile: 'out/kit.cjs',
});
const { AppIcon } = await import('../out/kit.cjs');
mkdirSync('assets', { recursive: true });
function svg(props) {
  return renderToStaticMarkup(createElement(AppIcon, props)).replace(
    '<svg ',
    '<svg xmlns="http://www.w3.org/2000/svg" ',
  );
}
const png = (source) => new Resvg(source).render().asPng();
writeFileSync('assets/icon.svg', svg({ size: 256 }));
for (const [theme, glyphColor] of Object.entries({ light: '#1D1D1F', dark: '#F5F5F7' })) {
  const source = svg({ size: 16, variant: 'glyph', glyphColor });
  writeFileSync('assets/tray-' + theme + '.svg', source);
  for (const [state, fill] of Object.entries({
    '': '',
    '-active': '#30D158',
    '-attention': '#FF9F0A',
  })) {
    // The status dot sits in a transparent ring cut from the glyph so it reads at 16px.
    const mark = fill
      ? source
          .replace(
            /(<svg[^>]*>)/,
            '$1<mask id="badge"><rect width="256" height="256" fill="#fff"/><circle cx="208" cy="208" r="52"/></mask><g mask="url(#badge)">',
          )
          .replace('</svg>', `</g><circle cx="208" cy="208" r="36" fill="${fill}"/></svg>`)
      : source;
    for (const scale of [1, 2])
      writeFileSync(
        'assets/tray-' + theme + state + (scale === 2 ? '@2x' : '') + '.png',
        new Resvg(mark, { fitTo: { mode: 'zoom', value: scale } }).render().asPng(),
      );
  }
}
const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const header = Buffer.alloc(6 + sizes.length * 16);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
const frames = sizes.map((size, index) => {
  const frame = png(svg({ size })),
    entry = 6 + index * 16;
  header[entry] = header[entry + 1] = size % 256;
  header.writeUInt16LE(1, entry + 4);
  header.writeUInt16LE(32, entry + 6);
  header.writeUInt32LE(frame.length, entry + 8);
  header.writeUInt32LE(offset, entry + 12);
  offset += frame.length;
  return frame;
});
writeFileSync('assets/icon.ico', Buffer.concat([header, ...frames]));
