// Goes to: src/util/__tests__/smudge-engine.selection-blend.test.ts
// Registration: none (a src/ test; no REVIEWED / BUDGETED / Windows skip-map entry is needed).
// Runtime: well under 1 s.
// Kills: E13 (selection blend operands swapped). E12 (`>= 1` against `> 1`) is equivalent and stays alive: at coverage 1
// the blend returns the smudged pixel either way.
import { describe, expect, it } from 'vitest';

import { smudgeDabs, type FloatRaster, type SmudgeEngineParams } from '../smudge-engine.ts';
import { emitStrokeDabs } from '../smudge-spline.ts';

/**
 * PEWORK-1403 split `smudgeDabs` into a resumable piece and a wrapper that applies the selection once, after the
 * last dab. The existing test checks a half selection, where `original + (smudged - original) * c` and its operands
 * swapped agree. This one uses a quarter and three quarters, against the same stroke run without a selection.
 * (The Smudge tool does not pass a selection; this is the engine's own contract.)
 */
const raster = (width: number, height: number): FloatRaster => {
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const left = x < width / 2;
      data[p] = left ? 0.8 : 0.1;
      data[p + 1] = left ? 0.1 : 0.2;
      data[p + 2] = left ? 0.1 : 0.7;
      data[p + 3] = 1;
    }
  }
  return { width, height, data };
};

describe('smudgeDabs: a fractional selection is a mask on the finished stroke', () => {
  it.each([0.25, 0.75])(
    'coverage %s leaves exactly that share of the way from the original to the full result',
    (coverage) => {
      const width = 80;
      const height = 40;
      const params: SmudgeEngineParams = { diameter: 16, hardness: 100, strength: 0.9 };
      const dabs = emitStrokeDabs(
        [
          { x: 20, y: 20 },
          { x: 60, y: 20 },
        ],
        { diameter: 16, spacing: 0.04 }
      );
      const before = raster(width, height);
      const full = raster(width, height);
      smudgeDabs(full, dabs, params);
      const masked = raster(width, height);
      smudgeDabs(masked, dabs, { ...params, selection: new Float32Array(width * height).fill(coverage) });
      let moved = 0;
      for (let i = 0; i < before.data.length; i++) {
        const expected = before.data[i] + (full.data[i] - before.data[i]) * coverage;
        expect(masked.data[i]).toBeCloseTo(expected, 5);
        if (Math.abs(full.data[i] - before.data[i]) > 0.05) moved += 1;
      }
      // Not vacuous: the stroke really moved colour, so the masked result differs from both ends.
      expect(moved).toBeGreaterThan(50);
    }
  );
});
