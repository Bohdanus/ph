// PROPOSED (PEWORK-1064 review). Paste into src/util/__tests__/ as its own file, or move the `describe` into the
// existing `guards` block of wiener-deconvolution.test.ts (helpers `failCode` and `gray` already exist there).
// Passes at HEAD. Each case is aimed at a mutant of the changed lines that the landed single test does not kill:
//   one-sided sign checks (=== Infinity / === -Infinity / <= MAX_VALUE), first-sample / x==0 / last-row / channel>0
//   skips, "skip the check when a clampRange is given", stricter-than-FLT_MAX thresholds, and the rounding tie.
import { describe, expect, it } from 'vitest';

import type { FloatImage } from '../frequency-separation.ts';
import type { Psf } from '../psf.ts';
import { DeconvolutionError, wienerDeconvolve, type WienerOptions } from '../wiener-deconvolution.ts';

const FLT_MAX = 3.4028234663852886e38;
// Smallest binary64 that Float32 rounds to Infinity (half an ulp above FLT_MAX, ties-to-even).
const FLT_TIE = 2 ** 128 - 2 ** 103;
const KERNEL: Psf = { width: 3, height: 1, data: new Float32Array([0.25, 0.5, 0.25]) };
const OPTIONS: WienerOptions = { noiseToSignal: 0, padding: 0, boundary: 'periodic' };
const IDENTITY: Psf = { width: 1, height: 1, data: new Float32Array([1]) };

const image = (width: number, height: number, channels: number, values: number[]): FloatImage => ({
  width,
  height,
  channels,
  data: Float32Array.from(values),
});

const outcome = (img: FloatImage, options: WienerOptions = OPTIONS, psf: Psf = KERNEL) => {
  const before = img.data.slice();
  try {
    const result = wienerDeconvolve(img, psf, options);
    expect(img.data).toEqual(before);
    return { ok: true as const, data: result.image.data };
  } catch (e) {
    expect(img.data).toEqual(before);
    if (!(e instanceof DeconvolutionError)) throw e;
    return { ok: false as const, code: e.code, message: e.message };
  }
};

// A row [d + m, d, d - m, d] through the quarter-cycle gain 2 gives [d + 2m, d, d - 2m, d]. With d = 1e38 and
// m = 1.5e38 every input is finite, only the first output (4e38) overflows, and the last stays finite (-2e38).
const D = Math.fround(1e38);
const M = Math.fround(1.5e38);
const rowPositiveAtFirst = (sign: 1 | -1): number[] => [sign * (D + M), sign * D, sign * (D - M), sign * D];

describe('Float32 output overflow is rejected for every sign, position and channel', () => {
  it('rejects a positive-only overflow at the very first sample, and a negative-only one', () => {
    for (const sign of [1, -1] as const) {
      const r = outcome(image(4, 1, 1, rowPositiveAtFirst(sign)));
      expect(r).toMatchObject({ ok: false, code: 'non-finite-output' });
    }
  });

  it('accepts the same shape at a lower amplitude and returns the exact doubled swing', () => {
    const d = Math.fround(1e38);
    const m = Math.fround(0.5e38);
    const r = outcome(image(4, 1, 1, [d + m, d, d - m, d]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const expected = [d + 2 * m, d, d - 2 * m, d];
    for (let i = 0; i < 4; i++) expect(Math.abs(r.data[i] - expected[i])).toBeLessThanOrEqual(2e38 * 1e-6);
  });

  it('rejects an overflow that is only in the last row of a multi-row image', () => {
    const calm = [0.25, 0.5, 0.25, 0.5];
    const r = outcome(image(4, 2, 1, [...calm, ...rowPositiveAtFirst(1)]));
    expect(r).toMatchObject({ ok: false, code: 'non-finite-output' });
  });

  it('rejects an overflow that is only in the second channel and names that channel', () => {
    // Overflow lands on x = 1, so the interleaved index (3) differs from the channel number (1).
    const row = [D, D + M, D, D - M];
    const values: number[] = [];
    for (let x = 0; x < 4; x++) values.push(0.25 * (x + 1), row[x]);
    const r = outcome(image(4, 1, 2, values));
    expect(r).toMatchObject({ ok: false, code: 'non-finite-output' });
    if (!r.ok) expect(r.message).toContain('channel 1');
  });

  it('still rejects when a clampRange is given but its bounds lie beyond the Float32 range', () => {
    const img = image(4, 1, 1, [0, Math.fround(3e38), 0, -Math.fround(3e38)]);
    expect(outcome(img, { ...OPTIONS, clampRange: [-1e39, 1e39] })).toMatchObject({
      ok: false,
      code: 'non-finite-output',
    });
    expect(outcome(img, { ...OPTIONS, clampRange: [-1e39, 0] })).toMatchObject({
      ok: false,
      code: 'non-finite-output',
    });
    expect(outcome(img, { ...OPTIONS, clampRange: [0, 1e39] })).toMatchObject({ ok: false, code: 'non-finite-output' });
  });

  it('keeps a clamp at exactly +-FLT_MAX exact', () => {
    const img = image(4, 1, 1, [0, Math.fround(3e38), 0, -Math.fround(3e38)]);
    const r = outcome(img, { ...OPTIONS, clampRange: [-FLT_MAX, FLT_MAX] });
    expect(r.ok).toBe(true);
    if (r.ok) expect(Array.from(r.data)).toEqual([0, FLT_MAX, 0, -FLT_MAX]);
  });

  it('validates the once-rounded sample: below the rounding tie is FLT_MAX, at the tie is overflow', () => {
    const img = image(1, 1, 1, [1]);
    const at = (v: number) => outcome(img, { ...OPTIONS, clampRange: [v, v] }, IDENTITY);
    const justBelowTie = FLT_TIE * (1 - 2 ** -52);
    for (const v of [FLT_MAX, justBelowTie]) {
      const pos = at(v);
      expect(pos.ok).toBe(true);
      if (pos.ok) expect(pos.data[0]).toBe(FLT_MAX);
      const neg = at(-v);
      expect(neg.ok).toBe(true);
      if (neg.ok) expect(neg.data[0]).toBe(-FLT_MAX);
    }
    for (const v of [FLT_TIE, FLT_TIE * (1 + 2 ** -52), 1e39]) {
      expect(at(v)).toMatchObject({ ok: false, code: 'non-finite-output' });
      expect(at(-v)).toMatchObject({ ok: false, code: 'non-finite-output' });
    }
  });
});
