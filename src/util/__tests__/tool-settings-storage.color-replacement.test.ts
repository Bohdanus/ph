import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'lightshopy:tool-settings';

/** Loads the modules fresh, as a page load does, and hydrates from what is in storage. */
async function load() {
  vi.resetModules();
  const storage = await import('../tool-settings-storage.ts');
  const settings = await import('../../tools/settings.ts');
  const { saveLastSettings } = await import('../settings.ts');
  storage.hydrateToolSettingsFromStorage();
  return { settings, saveLastSettings };
}

beforeEach(() => {
  window.localStorage.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the stored Color Replacement Mode', () => {
  it.each(['hue', 'saturation', 'luminosity'] as const)('brings %s back after a reload', async (mode) => {
    const first = await load();
    expect(first.settings.lastSavedSettings['color-replacement'].mode).toBe('color');

    first.saveLastSettings({ ...first.settings.lastSavedSettings['color-replacement'], mode });
    vi.runAllTimers();
    expect(JSON.parse(window.localStorage.getItem(KEY)!).tools['color-replacement']).toEqual({ mode });

    expect((await load()).settings.lastSavedSettings['color-replacement'].mode).toBe(mode);
  });

  it.each(['normal', 'Hue', '', 3, null, ['hue']])('ignores a stored %j', async (mode) => {
    window.localStorage.setItem(
      KEY,
      JSON.stringify({ version: 1, tools: { 'color-replacement': { mode, tolerance: 55 } }, drawPresets: {} })
    );

    const { settings } = await load();
    expect(settings.lastSavedSettings['color-replacement']).toMatchObject({ mode: 'color', tolerance: 55 });
  });
});
