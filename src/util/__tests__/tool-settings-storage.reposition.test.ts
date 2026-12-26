// Goes in src/util/__tests__/tool-settings-storage.reposition.test.ts. No registration needed: it lives under
// src/, not scripts/__tests__.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'lightshopy:tool-settings';
const stored = (reposition: unknown) => ({ version: 1, tools: { reposition }, drawPresets: {} });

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

beforeEach(() => window.localStorage.clear());

describe('the stored Auto-Select option', () => {
  it.each([
    ['a new user: nothing stored', undefined, true],
    ['a user whose stored settings have no Move options', { version: 1, tools: {}, drawPresets: {} }, true],
    ['a user whose Move options have no field', stored({}), true],
    ['stored on', stored({ autoSelect: true }), true],
    ['stored off', stored({ autoSelect: false }), false],
    ['a string', stored({ autoSelect: 'false' }), true],
    ['a number', stored({ autoSelect: 0 }), true],
    ['null', stored({ autoSelect: null }), true],
    ['an object', stored({ autoSelect: {} }), true],
    ['text that is not JSON', '{not json', true],
    ['a schema version it does not know', { ...stored({ autoSelect: false }), version: 2 }, true],
  ])('%s: Auto-Select starts %s', async (_name, raw, expected) => {
    const { settings } = await load(raw);
    expect(settings.lastSavedSettings.reposition.autoSelect).toBe(expected);
  });

  it('takes only that field from the stored Move options', async () => {
    const { settings } = await load(stored({ autoSelect: false, move: { x: 5, y: 5 }, toolName: 'draw' }));
    expect(settings.lastSavedSettings.reposition).toEqual({
      move: { x: 0, y: 0 },
      autoSelect: false,
      toolName: 'reposition',
    });
  });

  it('is the only persisted Move option, and the default is on', async () => {
    const { storage, settings } = await load();
    expect(storage.getPersistedToolSettingFields('reposition')).toEqual(['autoSelect']);
    expect(settings.defaultSettings.reposition).toEqual({
      move: { x: 0, y: 0 },
      autoSelect: true,
      toolName: 'reposition',
    });
  });

  it('leaves the stored options of every other tool as they were', async () => {
    const other = { version: 1, tools: { crop: { aspectRatio: 1 }, dodge: { protectTones: false } }, drawPresets: {} };
    const alone = await load(other);
    const crop = structuredClone(alone.settings.lastSavedSettings.crop);
    const dodge = structuredClone(alone.settings.lastSavedSettings.dodge);
    const both = await load({ ...other, tools: { ...other.tools, reposition: { autoSelect: false } } });
    expect(both.settings.lastSavedSettings.crop).toEqual(crop);
    expect(both.settings.lastSavedSettings.dodge).toEqual(dodge);
    expect(both.settings.lastSavedSettings.reposition.autoSelect).toBe(false);
  });
});
