import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TOOL_SETTINGS_STORAGE_KEY as KEY } from '../tool-settings-storage.ts';

/**
 * PEWORK-1302: the Clone Stamp Sample option, as the stored tool settings carry it. A value the options bar
 * does not offer must never reach a stroke, and a user whose stored settings predate the option must load
 * exactly as before.
 */

const stored = (cloneStamp: unknown) => ({ version: 1, tools: { 'clone-stamp': cloneStamp }, drawPresets: {} });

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

const saved = (settings: Awaited<ReturnType<typeof load>>['settings']) =>
  settings.lastSavedSettings['clone-stamp'] as unknown as Record<string, unknown>;

beforeEach(() => window.localStorage.clear());

describe('the stored Clone Stamp Sample', () => {
  it.each(['current-layer', 'current-and-below', 'all-layers'])(
    'keeps %s next to the other stored fields',
    async (value) => {
      const { settings } = await load(stored({ sample: value, size: 22, flow: 40 }));
      expect(saved(settings)).toMatchObject({ sample: value, size: 22, flow: 40 });
    }
  );

  it.each([
    ['null', null],
    ['an empty string', ''],
    ['a shortened name', 'all'],
    ['a label instead of a value', 'All Layers'],
    ['other case', 'ALL-LAYERS'],
    ['trailing space', 'all-layers '],
    ['zero', 0],
    ['one', 1],
    ['true', true],
    ['an inherited property name', '__proto__'],
    ['another inherited property name', 'constructor'],
    ['an object', { value: 'all-layers' }],
    ['an array', ['all-layers']],
  ])('drops %s and keeps the fields beside it', async (_name, value) => {
    const { settings } = await load(stored({ sample: value, size: 22, flow: 40 }));
    expect(saved(settings).sample).toBeUndefined();
    expect(saved(settings)).toMatchObject({ size: 22, flow: 40 });
  });

  it('loads settings saved before the option existed with no sample at all', async () => {
    const { settings } = await load(stored({ size: 31, hardness: 50, alpha: 0.5, flow: 60, aligned: true }));
    expect('sample' in saved(settings)).toBe(false);
    expect('sample' in (settings.defaultSettings['clone-stamp'] as unknown as Record<string, unknown>)).toBe(false);
    expect(saved(settings)).toMatchObject({ size: 31, hardness: 50, alpha: 0.5, flow: 60, aligned: true });
  });

  it('persists Sample, and none of the per-stroke fields a composite stroke records', async () => {
    const { storage } = await load();
    const fields = storage.getPersistedToolSettingFields('clone-stamp');
    expect(fields).toContain('sample');
    expect(fields).not.toContain('layerBounds');
    expect(fields).not.toContain('points');
    expect(fields).not.toContain('samplingOffset');
  });
});
