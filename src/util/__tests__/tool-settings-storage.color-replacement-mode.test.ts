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

const store = (tool: string) =>
  window.localStorage.setItem(KEY, `{"version":1,"tools":{"color-replacement":${tool}},"drawPresets":{}}`);

beforeEach(() => {
  window.localStorage.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the stored Color Replacement Mode, as a page load reads it', () => {
  it.each([
    'Color ',
    ' color',
    'COLOR',
    'Luminosity',
    'multiply',
    true,
    false,
    0,
    {},
    '__proto__',
    'constructor',
    'toString',
    'hasOwnProperty',
    'valueOf',
    'color\n',
  ])('falls back to Color and keeps the other stored settings when the mode is %j', async (mode) => {
    store(JSON.stringify({ mode, tolerance: 55, limits: 'discontinuous' }));

    const { settings } = await load();

    expect(settings.lastSavedSettings['color-replacement']).toMatchObject({
      mode: 'color',
      tolerance: 55,
      limits: 'discontinuous',
    });
  });

  it('gives a record that stored no mode at all Color, for the next stroke, and keeps what it stored', async () => {
    store(JSON.stringify({ tolerance: 61, limits: 'discontinuous' }));

    const { settings } = await load();

    expect(settings.lastSavedSettings['color-replacement']).toMatchObject({
      mode: 'color',
      tolerance: 61,
      limits: 'discontinuous',
    });
    expect(settings.defaultSettings['color-replacement'].mode).toBe('color');
  });

  it('does not take a mode from an own "__proto__" key, and leaves Object.prototype alone', async () => {
    store('{"__proto__":{"mode":"hue"},"tolerance":44}');

    const { settings } = await load();

    expect(settings.lastSavedSettings['color-replacement']).toMatchObject({ mode: 'color', tolerance: 44 });
    expect(({} as Record<string, unknown>).mode).toBeUndefined();
  });

  it('writes the four modes in storage under their lowercase ids and nothing for the default alongside them', async () => {
    const first = await load();
    first.saveLastSettings({ ...first.settings.lastSavedSettings['color-replacement'], mode: 'saturation' });
    vi.runAllTimers();

    expect(JSON.parse(window.localStorage.getItem(KEY)!).tools['color-replacement']).toEqual({ mode: 'saturation' });
  });

  it('does not store a mode that names none of the four, though the session can hold it', async () => {
    const first = await load();
    first.saveLastSettings({
      ...first.settings.lastSavedSettings['color-replacement'],
      mode: 'Color',
    } as never);
    vi.runAllTimers();

    expect(window.localStorage.getItem(KEY)).toBeNull();
    expect((await load()).settings.lastSavedSettings['color-replacement'].mode).toBe('color');
  });
});
