import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'lightshopy:tool-settings';

/** Loads the modules fresh, as a page load does, and hydrates from what is in storage. */
async function load() {
  vi.resetModules();
  const storage = await import('../tool-settings-storage.ts');
  const settings = await import('../../tools/settings.ts');
  storage.hydrateToolSettingsFromStorage();
  return settings;
}

const store = (leading: unknown) =>
  window.localStorage.setItem(KEY, JSON.stringify({ version: 1, tools: { text: { leading } }, drawPresets: {} }));

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
});

describe('the stored fixed leading: the edges of its range', () => {
  it.each([0.01, 0.011, 1, 42.5, 4999.98, 4999.99])('keeps a stored value of %s', async (leading) => {
    store(leading);

    const settings = await load();

    expect(settings.lastSavedSettings.text.leading).toBe(leading);
  });

  it.each([0, 0.009, 0.0099, 4999.991, 5000, 1e9, -0.01, [1], { v: 1 }, true])(
    'refuses a stored value of %j without touching the other settings',
    async (leading) => {
      window.localStorage.setItem(
        KEY,
        JSON.stringify({ version: 1, tools: { text: { leading, fontSize: 33 } }, drawPresets: {} })
      );

      const settings = await load();

      expect(settings.lastSavedSettings.text).not.toHaveProperty('leading');
      expect(settings.lastSavedSettings.text.fontSize).toBe(33);
    }
  );
});
