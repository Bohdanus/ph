import { describe, expect, it } from 'vitest';
import { needsConsentFor, planFirstUse } from '../plan.ts';
import type { ModelSet } from '../types.ts';
import { fixture } from './fixtures.ts';

/**
 * PEWORK-1025 independent review, HARDENING. `ModelSet` is a plain type, not a branded one: `validateModelSet`
 * guarantees integer sizes in 1..2^31-1, but `planFirstUse` and `needsConsentFor` trust whatever they are handed.
 * `NaN >= 500_000` is false, so a forged or corrupted size of NaN, a negative number or a missing size plans a SILENT
 * download. That is not reachable through the validator today, so the three cases below are expected failures (a
 * tripwire, not a bug report); the fix is a finite, non-negative check in `needsConsentFor` (for example
 * `!(Number.isFinite(bytes) && bytes >= 0 && bytes < CONSENT_THRESHOLD_BYTES)`), and these become plain `it` then.
 * A string and Infinity already ask, and stay plain tests.
 */
describe('a size that is not a plain count of bytes is never silent', () => {
  const garbage: [string, unknown][] = [
    ['NaN', Number.NaN],
    ['-1', -1],
    ['a string', '600000'],
    ['undefined', undefined],
    ['Infinity', Number.POSITIVE_INFINITY],
  ];
  // Silent today, so expected to fail until needsConsentFor hardens (see the note above).
  const silentToday = new Set(['NaN', '-1', 'undefined']);
  for (const [name, value] of garbage) {
    const test = silentToday.has(name) ? it.fails : it;
    test(`needsConsentFor(${name}) asks`, () => {
      expect(needsConsentFor(value as number)).toBe(true);
    });
    test(`a set whose only file has size ${name} is not planned as a silent download`, () => {
      const { set } = fixture([{ id: 'w', bytes: 600_000 }]);
      const forged = { ...set, assets: set.assets.map((a) => ({ ...a, bytes: value })) } as unknown as ModelSet;
      expect(planFirstUse(forged, new Map()).kind).not.toBe('silent-download');
    });
  }
});
