import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { gaussianWeights } from '../gaussian.ts';

/**
 * Pins the Gaussian weight tables (PEWORK-267, FLT-05c). The weights come from a local deterministic
 * series, not `Math.exp`, so any change to it changes stored pixels. If this digest must change,
 * bump the filter's `algo` so old history still replays with the old weights.
 *
 * Digest input: for r = 0.1, 0.2 ... 64.0, the line `<r with one decimal>:<weights joined by commas>\n`.
 * Computed by this code and, separately, by an independent Python implementation of the card formula.
 */
const WEIGHT_TABLE_SHA256 = '1700738443e39996a3ead159bc0e56c49896c32c6977a3815ae8f88275faebfd';

describe('Gaussian weight tables', () => {
  it('match the pinned digest for r = 0.1 .. 64.0', () => {
    const hash = createHash('sha256');
    let tables = 0;
    let weights = 0;
    for (let i = 1; i <= 640; i++) {
      const r = i / 10;
      const w = gaussianWeights(r);
      hash.update(`${r.toFixed(1)}:${Array.from(w).join(',')}\n`);
      tables++;
      weights += w.length;
    }
    expect({ tables, weights }).toEqual({ tables: 640, weights: 124288 });
    expect(hash.digest('hex')).toBe(WEIGHT_TABLE_SHA256);
  });

  it('every table is symmetric and sums to exactly 2^14', () => {
    for (let i = 1; i <= 640; i++) {
      const w = Array.from(gaussianWeights(i / 10));
      expect(w.reduce((a, b) => a + b, 0)).toBe(16384);
      expect(w).toEqual([...w].reverse());
    }
  });
});
