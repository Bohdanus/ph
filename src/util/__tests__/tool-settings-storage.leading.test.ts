import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'lightshopy:tool-settings';

/** Loads the modules fresh, as a page load does, and hydrates from what is in storage. */
async function load() {
  vi.resetModules();
  const storage = await import('../tool-settings-storage.ts');
  const settings = await import('../../tools/settings.ts');
  const preferences = await import('../settings.ts');
  storage.hydrateToolSettingsFromStorage();
  return { settings, preferences };
}

const storedText = (): Record<string, unknown> | undefined =>
  (JSON.parse(window.localStorage.getItem(KEY) ?? '{}') as { tools?: { text?: Record<string, unknown> } }).tools?.text;

beforeEach(() => {
  window.localStorage.clear();
  vi.useFakeTimers();
});

afterEach(() => vi.useRealTimers());

describe('the stored fixed leading', () => {
  it('is absent until the user sets one', async () => {
    const { settings } = await load();

    expect(settings.lastSavedSettings.text).not.toHaveProperty('leading');
    expect(settings.defaultSettings.text).not.toHaveProperty('leading');
  });

  it('survives a reload, and clearing it removes it from storage too', async () => {
    const first = await load();
    first.preferences.saveTextToolPreferences({ leading: 42.5 });
    await vi.advanceTimersByTimeAsync(500);
    expect(storedText()).toEqual({ leading: 42.5 });

    const second = await load();
    expect(second.settings.lastSavedSettings.text.leading).toBe(42.5);

    second.preferences.saveTextToolPreferences({ leading: undefined });
    expect(second.settings.lastSavedSettings.text).not.toHaveProperty('leading');
    await vi.advanceTimersByTimeAsync(500);
    expect(storedText() ?? {}).not.toHaveProperty('leading');
  });

  it.each([
    ['zero', 0],
    ['negative', -12],
    ['over the maximum', 5000],
    ['a string', '42'],
    ['null', null],
  ])('rejects a stored value that is %s', async (_name, leading) => {
    window.localStorage.setItem(KEY, JSON.stringify({ version: 1, tools: { text: { leading } }, drawPresets: {} }));

    const { settings } = await load();

    expect(settings.lastSavedSettings.text).not.toHaveProperty('leading');
  });
});
