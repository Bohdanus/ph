// Proposed additions from the independent review of PEWORK-1043 (commit e9bc75dca). Place next to
// wiener-tiled-inverse.test.ts (relative imports below assume src/util/__tests__/). Deterministic, no
// wall-clock assertions, plan-level or tiny images only (well under a second in total).
import { describe, expect, it } from 'vitest';

import type { FloatImage } from '../frequency-separation.ts';
import { gaussianPsf, normalizePsf } from '../psf.ts';
import { wienerDeconvolve, wienerPaddedSize } from '../wiener-deconvolution.ts';
import {
  executeTiledWienerInverse,
  planTiledWienerInverse,
  TILED_WIENER_TAIL_BOUND_LIMIT,
  TiledWienerError,
} from '../wiener-tiled-inverse.ts';
import { asymPsf, harnessPadding, texture } from './wiener-tiled-inverse.fixtures.ts';

const errorOf = (fn: () => unknown): TiledWienerError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof TiledWienerError) return e;
    throw e;
  }
  throw new Error('expected a TiledWienerError');
};

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
    return 'none';
  } catch (e) {
    return e instanceof TiledWienerError ? e.code : 'other';
  }
};

/** Records the length of every Float32/Float64/Int32/Uint32 array constructed while `fn` runs. */
const allocationLengths = (fn: () => unknown): { lengths: number[]; error: unknown } => {
  const g = globalThis as unknown as Record<string, unknown>;
  const names = ['Float32Array', 'Float64Array', 'Int32Array', 'Uint32Array'];
  const originals = names.map((n) => g[n]);
  const lengths: number[] = [];
  names.forEach((name, k) => {
    g[name] = new Proxy(originals[k] as new (...a: unknown[]) => { length: number }, {
      construct(t, args) {
        const o = Reflect.construct(t, args, t) as { length: number };
        lengths.push(o.length);
        return o;
      },
    });
  });
  let error: unknown;
  try {
    fn();
  } catch (e) {
    error = e;
  } finally {
    names.forEach((name, k) => {
      g[name] = originals[k];
    });
  }
  return { lengths, error };
};

describe('review gaps (PEWORK-1043)', () => {
  // Kills: tail gate loosened by a few percent (existing refusals are 34% to 54% above the limit).
  it('refuses a truncation whose tail is a few percent above the frozen limit, admits the next radius', () => {
    const shape = { width: 40, height: 40, channels: 1 };
    const g10 = gaussianPsf(1.0);
    const e = errorOf(() => planTiledWienerInverse(shape, g10, { noiseToSignal: 0.01, supportRadius: 14 }));
    expect(e.code).toBe('error-bound-exceeded');
    const tail = e.detail?.tailBound as number;
    expect(tail).toBeGreaterThan(TILED_WIENER_TAIL_BOUND_LIMIT);
    expect(tail).toBeLessThan(1.05 * TILED_WIENER_TAIL_BOUND_LIMIT); // about 1.0190e-3, 4.3% over
    const next = planTiledWienerInverse(shape, g10, { noiseToSignal: 0.01, supportRadius: 15 });
    expect(next.tailBound).toBeLessThan(TILED_WIENER_TAIL_BOUND_LIMIT);
  });

  // Kills: image-height check dropped from resolvePlan (width and channels are already covered).
  it('a plan made for another image height is refused, taller or shorter', () => {
    const psf = asymPsf();
    const plan = planTiledWienerInverse({ width: 41, height: 29, channels: 1 }, psf, { tileCore: 16 });
    expect(executeTiledWienerInverse(texture(41, 29, 1, false), psf, plan).status).toBe('ok');
    expect(codeOf(() => executeTiledWienerInverse(texture(41, 30, 1, false), psf, plan))).toBe('invalid-plan');
    expect(codeOf(() => executeTiledWienerInverse(texture(41, 28, 1, false), psf, plan))).toBe('invalid-plan');
  });

  // Kills: PSF data-length check dropped (a strict prefix of the planned taps would then be accepted).
  it('a plan refuses a PSF whose data is a truncated prefix of the planned taps', () => {
    const img = texture(41, 29, 1, false);
    const psf = asymPsf();
    const plan = planTiledWienerInverse(img, psf, { tileCore: 16 });
    const prefix = { width: 5, height: 5, data: psf.data.slice(0, 24) };
    expect(codeOf(() => executeTiledWienerInverse(img, prefix, plan))).toBe('invalid-plan');
    const longer = { width: 5, height: 5, data: new Float32Array([...psf.data, 0]) };
    expect(codeOf(() => executeTiledWienerInverse(img, longer, plan))).toBe('invalid-plan');
  });

  // Kills: Cx = core / Cy = core in the scratch formula (existing pins use images larger than the core).
  it('planned scratch uses min(core, side) for an image smaller than the default tile core', () => {
    const p = planTiledWienerInverse({ width: 40, height: 30, channels: 1 }, asymPsf(), {});
    expect([p.tileCore, p.tileCount, p.kernelGrid, p.taps]).toEqual([128, 1, 256, 1089]);
    // 16 G^2 + 28 G + 8 T + 4 (w + 2R) + 4 (h + 2R) + 8 (w + 2R)(h + 2R) + 8 (w + h) + 8 c, with w = 40, h = 30, R = 16
    expect(p.scratchBytes).toBe(16 * 256 * 256 + 28 * 256 + 8 * 1089 + 4 * 72 + 4 * 62 + 8 * 72 * 62 + 8 * 70 + 8 * 1);
    expect(p.scratchBytes).toBe(1101272);
  });

  // Kills: scan of non-finite input starting at index 1 (the first sample would reach the filter).
  it('a non-finite first sample is refused as non-finite-input before any full-size array exists', () => {
    const img = texture(41, 29, 2, false);
    const psf = asymPsf();
    const plan = planTiledWienerInverse(img, psf, { tileCore: 16 });
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const data = new Float32Array(img.data);
      data[0] = bad;
      const victim: FloatImage = { ...img, data };
      const { lengths, error } = allocationLengths(() => executeTiledWienerInverse(victim, psf, plan));
      expect((error as TiledWienerError).code).toBe('non-finite-input');
      expect(lengths.filter((n) => n >= 41 * 29)).toEqual([]);
    }
  });

  // Kills: padding domain edges tightened by one (0 and 2^20 are inside the documented range).
  it('padding 0 and padding 2^20 are admitted and define the mean grid', () => {
    const shape = { width: 97, height: 61, channels: 1 };
    const p0 = planTiledWienerInverse(shape, asymPsf(), { padding: 0 });
    expect([p0.padding, p0.meanGridWidth, p0.meanGridHeight]).toEqual([0, 128, 64]);
    const pMax = planTiledWienerInverse(shape, asymPsf(), { padding: 2 ** 20 });
    const grid = wienerPaddedSize(97, 61, 2 ** 20);
    expect([pMax.padding, pMax.meanGridWidth, pMax.meanGridHeight]).toEqual([2 ** 20, grid.width, grid.height]);
  });

  // Kills: kernel taps transposed. Every PSF of the oracle matrix equals its own transpose, so only the slow bit-exact
  // test (through its non-square edge PSFs) noticed; this does the same against the global oracle in well under a second.
  it('a PSF that is not its own transpose agrees with the global oracle within the frozen gate', () => {
    const psf = normalizePsf(5, 3, [1, 2, 4, 2, 1, 0, 1, 6, 3, 1, 0, 0, 1, 1, 1]);
    const noiseToSignal = 0.1;
    const img = texture(37, 23, 1, false);
    const R = 10;
    const padding = harnessPadding(psf, R);
    const out = executeTiledWienerInverse(img, psf, { noiseToSignal, supportRadius: R, padding }).image.data;
    const oracle = wienerDeconvolve(img, psf, { noiseToSignal, padding }).image.data;
    let worst = 0;
    for (let i = 0; i < out.length; i++) worst = Math.max(worst, Math.abs(out[i] - oracle[i]));
    expect(worst).toBeLessThanOrEqual(2 ** -9);
  });
});
