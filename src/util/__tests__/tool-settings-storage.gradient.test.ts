import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'lightshopy:tool-settings';
const stored = (gradient: unknown) => ({ version: 1, tools: { gradient }, drawPresets: {} });
const storedGradient = () => JSON.parse(window.localStorage.getItem(KEY)!).tools.gradient as Record<string, unknown>;

/** Loads the modules fresh, as a page load does, and hydrates from what is in storage. */
async function load(raw?: unknown) {
  vi.resetModules();
  window.localStorage.clear();
  if (raw !== undefined) window.localStorage.setItem(KEY, JSON.stringify(raw));
  const storage = await import('../tool-settings-storage.ts');
  const { saveLastSettings } = await import('../settings.ts');
  const settings = await import('../../tools/settings.ts');
  storage.hydrateToolSettingsFromStorage();
  return { settings, saveLastSettings };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  window.localStorage.clear();
});

describe('the stored Gradient type and Reverse', () => {
  it.each(['linear', 'radial', 'angle', 'reflected', 'diamond'])('restores the %s type', async (type) => {
    const { settings } = await load(stored({ type }));

    expect(settings.lastSavedSettings.gradient.type).toBe(type);
  });

  it('refuses a type it does not know and any Reverse value but true', async () => {
    for (const reverse of [false, 'true', 1, null]) {
      const { settings } = await load(stored({ type: 'spiral', reverse }));

      expect(settings.lastSavedSettings.gradient.type).toBe('linear');
      expect('reverse' in settings.lastSavedSettings.gradient).toBe(false);
    }
  });

  it('stores Reverse while it is on and drops the field when it is turned off', async () => {
    const { settings, saveLastSettings } = await load();

    saveLastSettings({ ...settings.lastSavedSettings.gradient, type: 'diamond', reverse: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(storedGradient()).toEqual({ type: 'diamond', reverse: true });

    saveLastSettings({ ...settings.lastSavedSettings.gradient, reverse: undefined });
    await vi.advanceTimersByTimeAsync(500);
    expect(storedGradient()).toEqual({ type: 'diamond' });
  });
});
