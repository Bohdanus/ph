import { beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'lightshopy:tool-settings';
const stored = (transform: unknown) => ({ version: 1, tools: { transform }, drawPresets: {} });

/** Loads the modules fresh, as a page load does, and hydrates from what is in storage. */
async function load() {
  vi.resetModules();
  const storage = await import('../tool-settings-storage.ts');
  const settings = await import('../../tools/settings.ts');
  const { saveLastSettings } = await import('../settings.ts');
  storage.hydrateToolSettingsFromStorage();
  return { storage, settings, saveLastSettings };
}

beforeEach(() => {
  window.localStorage.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the stored Transform reference point', () => {
  it('survives a reload, and going back to the centre removes it', async () => {
    const first = await load();
    expect(first.settings.lastSavedSettings.transform).not.toHaveProperty('referencePoint');

    first.saveLastSettings({
      ...first.settings.lastSavedSettings.transform,
      referencePoint: 'bottom-left',
      rotate: 30,
    });
    vi.runAllTimers();
    expect(JSON.parse(window.localStorage.getItem(KEY)!).tools.transform).toEqual({ referencePoint: 'bottom-left' });

    const second = await load();
    expect(second.settings.lastSavedSettings.transform).toEqual({
      ...second.settings.defaultSettings.transform,
      referencePoint: 'bottom-left',
    });

    second.saveLastSettings(second.settings.defaultSettings.transform);
    vi.runAllTimers();
    expect(JSON.parse(window.localStorage.getItem(KEY)!).tools.transform).toBeUndefined();
    expect((await load()).settings.lastSavedSettings.transform).not.toHaveProperty('referencePoint');
  });

  it.each(['center', 'middle', 'Top-Left', '', 3, null, ['top']])('ignores a stored %j', async (referencePoint) => {
    window.localStorage.setItem(KEY, JSON.stringify(stored({ referencePoint })));
    const { settings } = await load();
    expect(settings.lastSavedSettings.transform).toStrictEqual(settings.defaultSettings.transform);
  });
});
