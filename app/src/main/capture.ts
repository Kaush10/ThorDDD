import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserWindow } from 'electron';
import { states, type Board } from '../shared';
export async function capture(create: (state: Board) => BrowserWindow, renderer: string, dir: string) {
  await mkdir(dir, { recursive: true });
  const errors: string[] = [];
  for (const theme of ['light', 'dark'])
    for (const demo of states) {
      const win = create(demo);
      try {
        const page = win.webContents;
        page.on('console-message', (e) => {
          if (e.level === 'error' || e.level === 'warning') errors.push(demo + ' ' + e.message);
        });
        page.on('preload-error', () => errors.push('preload failed'));
        await win.loadFile(renderer, { query: { demo, theme } });
        const size = await page.executeJavaScript(`(async()=>{
 for(let i=0;!window.__THORDDD_DEMO_READY__&&i<120;i++)await new Promise(resolve=>requestAnimationFrame(resolve))
 if(!window.__THORDDD_DEMO_READY__)throw Error('Demo did not settle')
 const el=document.querySelector('[data-board]')
 if(!el||el.dataset.board!==new URLSearchParams(location.search).get('demo'))throw Error('Board not rendered')
 return [el.offsetWidth,el.offsetHeight]
 })()`);
        // In hidden windows Chromium can return the background before the first composite.
        let png: Buffer | undefined;
        for (let attempt = 0; attempt < 20; attempt++) {
          await delay(50);
          const shot = await page.capturePage(
            { x: 0, y: 0, width: size[0], height: size[1] },
            { stayHidden: true, stayAwake: true },
          );
          const pixels = shot.toBitmap({ scaleFactor: 2 });
          const colors = new Set<number>();
          for (let i = 0; i + 4 <= pixels.length && colors.size < 64; i += 16)
            colors.add(pixels.readUInt32LE(i));
          if (colors.size >= 64) {
            png = shot.toPNG({ scaleFactor: 2 });
            break;
          }
        }
        if (!png) throw Error('Empty frame: ' + demo);
        if (png.length < 24) throw Error('Invalid PNG buffer: ' + demo);
        const width = png.readUInt32BE(16);
        const height = png.readUInt32BE(20);
        if (width !== size[0] * 2 || height !== size[1] * 2)
          throw Error('Unexpected size ' + demo + ' ' + size + ' ' + width + 'x' + height);
        await writeFile(join(dir, demo + '-' + theme + '@2x.png'), png);
      } finally {
        if (!win.isDestroyed()) win.destroy();
      }
    }
  if (errors.length) throw Error(errors.join('\n'));
  console.log(`Captured ${states.length * 2} boards @2x. 0 console or preload errors.`);
}
