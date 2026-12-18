import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { orderFreeModelRoutes, quarantineFailedNemotronRoutes } from '../free-model-pool.mjs';
import {
  isDisabledFreeModel,
  modelStrengthRank,
  NEMOTRON_COOLDOWN_HOURS,
  SOLAR_MINI_4_5_MODEL,
} from '../lib/free-model-policy.mjs';
import { activeQuarantineKeys, quarantineKey, readQuarantineState } from '../lib/free-model-quarantine.mjs';

const ULTRA = 'nvidia/nemotron-3-ultra-550b-a55b:free';

describe('Nemotron: tried first, cooled down after a failure', () => {
  it('is no longer disabled outright, while the other Solar Mini routes stay disabled', () => {
    expect(isDisabledFreeModel(ULTRA, 'NVIDIA: Nemotron 3 Ultra (free)')).toBe(false);
    expect(isDisabledFreeModel('upstage/solar-mini-other')).toBe(true);
    expect(isDisabledFreeModel(SOLAR_MINI_4_5_MODEL)).toBe(false);
  });

  it('ranks Nemotron 3 Ultra ahead of every other route', () => {
    expect(modelStrengthRank(ULTRA)).toBeLessThan(modelStrengthRank(SOLAR_MINI_4_5_MODEL));
    const ordered = orderFreeModelRoutes([
      { source: 'kilo', model: SOLAR_MINI_4_5_MODEL, name: 'Solar' },
      { source: 'openrouter', model: ULTRA, name: 'Nemotron 3 Ultra' },
    ]);
    expect(ordered[0].model).toBe(ULTRA);
  });

  it('holds a failed Nemotron route for a few hours, so the next run skips it, and releases it afterwards', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'nemotron-cooldown-'));
    const file = join(directory, 'quarantine.json');
    const now = Date.UTC(2026, 11, 18, 12, 0, 0);
    try {
      const held = await quarantineFailedNemotronRoutes(
        [`openrouter/${ULTRA}: 503 overloaded`, 'kilo/other/model:free: 500', `openrouter/${ULTRA}: 429`],
        file,
        now
      );
      expect(held).toEqual([`openrouter/${ULTRA}`]);
      const state = await readQuarantineState(file);
      const key = quarantineKey('openrouter', ULTRA);
      expect(activeQuarantineKeys(state, now + 60_000).has(key)).toBe(true);
      expect(activeQuarantineKeys(state, now + (NEMOTRON_COOLDOWN_HOURS * 3600 + 60) * 1000).has(key)).toBe(false);
      expect(activeQuarantineKeys(state, now + 60_000).has(quarantineKey('kilo', 'other/model:free'))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('records nothing when no Nemotron route failed', async () => {
    expect(
      await quarantineFailedNemotronRoutes(['kilo/other/model:free: 500'], '/nonexistent/never-written.json')
    ).toEqual([]);
  });
});
