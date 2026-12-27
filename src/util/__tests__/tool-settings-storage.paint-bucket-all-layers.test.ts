import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TOOL_SETTINGS_STORAGE_KEY as KEY } from '../tool-settings-storage.ts';

/**
 * The Paint Bucket's All Layers option, as the stored tool settings carry it: a stored boolean comes back as it was, a
 * value the options bar cannot produce never reaches a click, a user whose stored settings predate the option loads
 * exactly as before with the option off, and the Magic Eraser, which has no such option, drops a stray one.
 */

const stored = (tools: Record<string, unknown>) => ({ version: 1, tools, drawPresets: {} });

/** Loads the modules fresh, as a page load does, and hydrates from what is in storage. */
async function load(raw?: unknown) {
  vi.resetModules();
  window.localStorage.clear();
  if (raw !== undefined) window.localStorage.setItem(KEY, typeof raw === 'string' ? raw : JSON.stringify(raw));
  const storage = await import('../tool-settings-storage.ts');
  const settings = await import('../../tools/settings.ts');
  storage.hydrateToolSettingsFromStorage();
  return { storage, settings };
}

const saved = (settings: Awaited<ReturnType<typeof load>>['settings'], tool: 'paint-bucket' | 'magic-eraser') =>
  settings.lastSavedSettings[tool] as unknown as Record<string, unknown>;

beforeEach(() => window.localStorage.clear());

describe('the stored Paint Bucket All Layers', () => {
  it.each([true, false])('keeps %s next to the other stored fields', async (value) => {
    const { settings } = await load(
      stored({ 'paint-bucket': { sampleAllLayers: value, tolerance: 40, contiguous: false, alpha: 0.5 } })
    );
    expect(saved(settings, 'paint-bucket')).toMatchObject({
      sampleAllLayers: value,
      tolerance: 40,
      contiguous: false,
      alpha: 0.5,
    });
  });

  it.each([
    ['the string "true"', 'true'],
    ['one', 1],
    ['zero', 0],
    ['null', null],
    ['an object', { on: true }],
    ['an array', [true]],
  ])('drops %s and keeps the fields beside it', async (_name, value) => {
    const { settings } = await load(
      stored({ 'paint-bucket': { sampleAllLayers: value, tolerance: 40, contiguous: false } })
    );
    expect(saved(settings, 'paint-bucket').sampleAllLayers).toBeUndefined();
    expect(saved(settings, 'paint-bucket')).toMatchObject({ tolerance: 40, contiguous: false });
  });

  it('loads settings saved before the option existed with the option off: no field at all', async () => {
    const { settings } = await load(stored({ 'paint-bucket': { tolerance: 40, contiguous: false, alpha: 0.5 } }));
    expect('sampleAllLayers' in saved(settings, 'paint-bucket')).toBe(false);
    expect(saved(settings, 'paint-bucket')).toMatchObject({ tolerance: 40, contiguous: false, alpha: 0.5 });
  });

  it('is off by default, as a missing field, and persists as a field of its own', async () => {
    const { settings, storage } = await load();
    expect('sampleAllLayers' in (settings.defaultSettings['paint-bucket'] as unknown as Record<string, unknown>)).toBe(
      false
    );
    expect(storage.getPersistedToolSettingFields('paint-bucket')).toContain('sampleAllLayers');
    // A click's own record fields are not settings.
    expect(storage.getPersistedToolSettingFields('paint-bucket')).not.toContain('layerBounds');
    expect(storage.getPersistedToolSettingFields('paint-bucket')).not.toContain('pos');
  });

  it('is not a Magic Eraser setting: a stored one is dropped, and the eraser does not persist the field', async () => {
    const { settings, storage } = await load(stored({ 'magic-eraser': { sampleAllLayers: true, tolerance: 40 } }));
    expect(saved(settings, 'magic-eraser').sampleAllLayers).toBeUndefined();
    expect(saved(settings, 'magic-eraser')).toMatchObject({ tolerance: 40 });
    expect(storage.getPersistedToolSettingFields('magic-eraser')).not.toContain('sampleAllLayers');
  });
});
