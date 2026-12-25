/**
 * Gradient settings stored by an older build (no type, no Reverse) or by a hand edit (a type this build does not know)
 * must load without throwing, fall back to Linear with Reverse off, and keep every other valid field.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'lightshopy:tool-settings';
const stored = (gradient: unknown) => ({ version: 1, tools: { gradient }, drawPresets: {} });

/** Loads the modules fresh, as a page load does, and hydrates from what is in storage. */
async function load(raw: unknown) {
  vi.resetModules();
  window.localStorage.clear();
  window.localStorage.setItem(KEY, JSON.stringify(raw));
  const storage = await import('../tool-settings-storage.ts');
  const settings = await import('../../tools/settings.ts');
  storage.hydrateToolSettingsFromStorage();
  return settings.lastSavedSettings.gradient as Record<string, unknown>;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  window.localStorage.clear();
});

describe('stored Gradient settings from before the new types and Reverse', () => {
  it('keep the colours and opacity, default the type to Linear and leave Reverse off', async () => {
    const gradient = await load(stored({ colorA: '#112233', colorB: '#aabbcc', alpha: 0.5 }));

    expect(gradient).toMatchObject({ type: 'linear', colorA: '#112233', colorB: '#aabbcc', alpha: 0.5 });
    expect('reverse' in gradient).toBe(false);
  });

  it.each(['Angle', 'ANGLE', 'angular', '', null, 3, ['angle'], { type: 'angle' }])(
    'refuse the type %j, keep the other valid fields and do not throw',
    async (type) => {
      const gradient = await load(stored({ type, colorA: '#112233', reverse: true }));

      expect(gradient).toMatchObject({ type: 'linear', colorA: '#112233', reverse: true });
    }
  );

  it.each([[null], ['linear'], [[]], [7], ['{"type":"angle"}']])(
    'ignore a Gradient entry that is not an object (%j)',
    async (entry) => {
      const gradient = await load(stored(entry));

      expect(gradient).toMatchObject({ type: 'linear', colorA: '#000000' });
      expect('reverse' in gradient).toBe(false);
    }
  );
});
