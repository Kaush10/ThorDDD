import { describe, expect, it } from 'vitest';
import {
  buildDualScrcpyArgs,
  createDefaultSettings,
  FakeClock,
  importLegacySettingsOnce,
  InMemoryFileSystem,
  sanitizeSettings,
} from '../src/core';
import { validatePatch } from '../src/main/commands';

function importDisplayId(id: number) {
  const fs = new InMemoryFileSystem();
  const path = 'settings.txt';
  fs.seedFile(path, `TOP_DISPLAY_ID=0\nBOTTOM_DISPLAY_ID=${id}\nBOTTOM_WIDTH=800`);
  return importLegacySettingsOnce({
    settings: createDefaultSettings(),
    searchPaths: [path],
    fs,
    clock: new FakeClock(),
  });
}

describe('Secondary Android display ID', () => {
  const invalidIds = [0, -1, 2.5, 65];

  it.each(invalidIds)('warns and skips only the invalid legacy ID %s', async (id) => {
    const result = await importDisplayId(id);
    expect(result.warnings).toEqual([expect.stringContaining('invalid BOTTOM_DISPLAY_ID')]);
    expect(result.importedKeys).toEqual(['BOTTOM_WIDTH']);
    expect(result.settings.display).toMatchObject({
      bottomWidth: 800,
      bottomDisplayIdMode: 'auto',
      bottomDisplayIdOverride: 4,
    });
  });

  it.each(invalidIds)('restores automatic selection for persisted manual ID %s', (id) => {
    const settings = sanitizeSettings({
      display: { bottomDisplayIdMode: 'manual', bottomDisplayIdOverride: id },
    });
    expect(settings.display).toMatchObject({
      bottomDisplayIdMode: 'auto',
      bottomDisplayIdOverride: 4,
    });
  });

  it.each(invalidIds)('rejects ID %s with or without an explicit manual mode', (id) => {
    const display = { bottomDisplayIdOverride: id };
    expect(() => validatePatch({ display })).toThrow('Invalid setting');
    expect(() =>
      validatePatch({ display: { ...display, bottomDisplayIdMode: 'manual' } }),
    ).toThrow('Invalid setting');
  });

  it('allows a mode-only patch without supplying a new display ID', () => {
    const patch = { display: { bottomDisplayIdMode: 'manual' } };
    expect(validatePatch(patch)).toEqual(patch);
  });

  it.each([1, 4, 64])('preserves ID %s and keeps the top stream on display 0', async (id) => {
    const result = await importDisplayId(id);
    expect(result.warnings).toEqual([]);
    expect(result.importedKeys).toContain('BOTTOM_DISPLAY_ID');
    expect(result.settings.display).toMatchObject({
      bottomDisplayIdMode: id === 4 ? 'auto' : 'manual',
      bottomDisplayIdOverride: id,
    });

    const display = { bottomDisplayIdMode: 'manual', bottomDisplayIdOverride: id };
    expect(validatePatch({ display })).toEqual({ display });
    const settings = sanitizeSettings({ display });
    expect(settings.display).toMatchObject(display);

    const { topArgs, bottomArgs } = buildDualScrcpyArgs({
      serial: 'test-device',
      bottomDisplayId: settings.display.bottomDisplayIdOverride,
      topWindowOrigin: { x: 0, y: 0 },
      bottomWindowOrigin: { x: 0, y: 1080 },
      fullscreen: true,
      settings,
    });
    expect(topArgs).toContain('--display-id=0');
    expect(bottomArgs).toContain(`--display-id=${id}`);
  });
});
