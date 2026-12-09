import { describe, expect, it } from 'vitest';
import {
  computeOklabStats,
  matchColor,
  oklabToSrgbGamutMapped,
  optimalTransport1D,
  srgb8ToOklab,
  type MatchColorImage,
} from '../match-color.ts';

// Deterministic test PRNG (independent of the module under test).
const makeRng = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
};
const gauss = (rng: () => number) => Math.sqrt(-2 * Math.log(Math.max(rng(), 1e-12))) * Math.cos(2 * Math.PI * rng());
const byte = (v: number) => Math.min(255, Math.max(0, Math.round(v)));

/** A cloud of correlated Gaussian colours around `centre` with per-channel spread `spread` (bytes). */
const cloud = (
  width: number,
  height: number,
  centre: [number, number, number],
  spread: [number, number, number],
  seed: number,
  alpha = 255
): MatchColorImage => {
  const rng = makeRng(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    const shared = gauss(rng);
    for (let c = 0; c < 3; c++) {
      data[p * 4 + c] = byte(centre[c] + spread[c] * (0.6 * shared + 0.8 * gauss(rng)));
    }
    data[p * 4 + 3] = alpha;
  }
  return { data, width, height };
};

const solid = (width: number, height: number, rgb: [number, number, number], alpha = 255): MatchColorImage => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let p = 0; p < width * height; p++) data.set([rgb[0], rgb[1], rgb[2], alpha], p * 4);
  return { data, width, height };
};

const withData = (image: MatchColorImage, data: Uint8ClampedArray): MatchColorImage => ({ ...image, data });

const maxAbsDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
};

describe('optimalTransport1D', () => {
  it('maps equal-size sorted data rank to rank', () => {
    const source = [0.1, 0.4, 0.5, 2, 7];
    const reference = [10, 11, 13, 20, 40];
    expect(Array.from(optimalTransport1D(source, reference))).toEqual(reference);
  });

  it('keeps original order for unsorted input', () => {
    const out = optimalTransport1D([5, 1, 3], [30, 10, 20]);
    expect(Array.from(out)).toEqual([30, 10, 20]);
  });

  it('is the minimum-cost assignment: brute force over every permutation of 6 values', () => {
    const rng = makeRng(7);
    const source = Array.from({ length: 6 }, () => rng() * 10);
    const reference = Array.from({ length: 6 }, () => rng() * 10 - 3);
    const mapped = optimalTransport1D(source, reference);
    const cost = (targets: ArrayLike<number>) => source.reduce((sum, s, i) => sum + (s - targets[i]) ** 2, 0);

    const permute = (items: number[], pick: number[], used: boolean[], best: { v: number }) => {
      if (pick.length === items.length) {
        best.v = Math.min(best.v, cost(pick));
        return;
      }
      for (let i = 0; i < items.length; i++) {
        if (used[i]) continue;
        used[i] = true;
        pick.push(items[i]);
        permute(items, pick, used, best);
        pick.pop();
        used[i] = false;
      }
    };
    const best = { v: Infinity };
    permute(reference, [], [], best);
    expect(cost(mapped)).toBeCloseTo(best.v, 12);
    // It is a permutation of the reference values.
    expect(Array.from(mapped).sort((a, b) => a - b)).toEqual([...reference].sort((a, b) => a - b));
  });

  it('is monotone and gives tied inputs one output, also for unequal sizes', () => {
    const out = optimalTransport1D([1, 1, 1, 2, 3], [0, 10]);
    expect(out[0]).toBe(out[1]);
    expect(out[1]).toBe(out[2]);
    for (let i = 1; i < out.length; i++) expect(out[i]).toBeGreaterThanOrEqual(out[i - 1]);
    expect(out[0]).toBeGreaterThanOrEqual(0);
    expect(out[4]).toBeLessThanOrEqual(10);
  });

  it('degenerates safely on empty input', () => {
    expect(optimalTransport1D([], [1, 2]).length).toBe(0);
    expect(Array.from(optimalTransport1D([1, 2], []))).toEqual([1, 2]);
  });
});

describe('Oklab helpers', () => {
  it('round-trips every grey and a sweep of colours through gamut mapping to the same bytes', () => {
    const lab = new Float64Array(3);
    const rgb = new Float64Array(3);
    const scratch = new Float64Array(3);
    const rng = makeRng(3);
    const colours: [number, number, number][] = [];
    for (let v = 0; v < 256; v++) colours.push([v, v, v]);
    for (let i = 0; i < 500; i++) colours.push([byte(rng() * 255), byte(rng() * 255), byte(rng() * 255)]);
    for (const [r, g, b] of colours) {
      srgb8ToOklab(r, g, b, lab);
      oklabToSrgbGamutMapped(lab[0], lab[1], lab[2], rgb, scratch);
      expect(Math.round(rgb[0] * 255)).toBe(r);
      expect(Math.round(rgb[1] * 255)).toBe(g);
      expect(Math.round(rgb[2] * 255)).toBe(b);
    }
  });

  it('white is achromatic with L = 1 and black is the origin', () => {
    const lab = new Float64Array(3);
    srgb8ToOklab(255, 255, 255, lab);
    expect(lab[0]).toBeCloseTo(1, 6);
    expect(Math.abs(lab[1])).toBeLessThan(1e-6);
    expect(Math.abs(lab[2])).toBeLessThan(1e-6);
    srgb8ToOklab(0, 0, 0, lab);
    expect(Array.from(lab)).toEqual([0, 0, 0]);
  });

  it('maps out-of-gamut and non-finite Oklab to finite in-range values and keeps lightness', () => {
    const rgb = new Float64Array(3);
    const scratch = new Float64Array(3);
    for (const [L, a, b] of [
      [0.6, 0.6, -0.5],
      [0.2, -0.9, 0.9],
      [0.95, 0.4, 0.4],
      [1.7, 0, 0],
      [-0.3, 0.1, 0.1],
      [0.5, Number.NaN, 0],
      [Number.POSITIVE_INFINITY, 0, 0],
    ]) {
      oklabToSrgbGamutMapped(L, a, b, rgb, scratch);
      for (const channel of rgb) {
        expect(Number.isFinite(channel)).toBe(true);
        expect(channel).toBeGreaterThanOrEqual(0);
        expect(channel).toBeLessThanOrEqual(1);
      }
    }
    // Chroma reduction at constant L: the mapped colour's Oklab L matches the requested L.
    oklabToSrgbGamutMapped(0.6, 0.6, -0.5, rgb, scratch);
    const lab = new Float64Array(3);
    srgb8ToOklab(Math.round(rgb[0] * 255), Math.round(rgb[1] * 255), Math.round(rgb[2] * 255), lab);
    expect(lab[0]).toBeCloseTo(0.6, 2);
  });
});

describe('matchColor', () => {
  const target = cloud(48, 40, [90, 110, 160], [14, 12, 18], 11);
  const reference = cloud(40, 40, [190, 130, 80], [34, 30, 26], 29);

  it('is an identity when the reference equals the target', () => {
    const out = matchColor(target, target);
    expect(maxAbsDiff(out, target.data)).toBeLessThanOrEqual(1);
    // In practice it is byte-exact, not merely within tolerance.
    expect(Array.from(out)).toEqual(Array.from(target.data));
  });

  it('is an identity for a different buffer with the same pixels, and with subsampling active', () => {
    const copy = withData(target, new Uint8ClampedArray(target.data));
    expect(maxAbsDiff(matchColor(target, copy, { maxSamples: 200 }), target.data)).toBeLessThanOrEqual(1);
  });

  it('moves target mean and spread toward the reference in Oklab', () => {
    const before = computeOklabStats(target);
    const ref = computeOklabStats(reference);
    const after = computeOklabStats(withData(target, matchColor(target, reference)));

    for (let c = 0; c < 3; c++) {
      const std = (stats: typeof ref) => Math.sqrt(stats.covariance[c * 4]);
      // Mean: the residual is a small fraction of the distance that had to be covered.
      expect(Math.abs(after.mean[c] - ref.mean[c])).toBeLessThan(0.1 * Math.abs(before.mean[c] - ref.mean[c]) + 0.003);
      // Spread: within 10 percent of the reference's.
      expect(std(after)).toBeGreaterThan(0.9 * std(ref));
      expect(std(after)).toBeLessThan(1.1 * std(ref));
      expect(Math.abs(std(after) - std(ref))).toBeLessThan(Math.abs(std(before) - std(ref)));
    }
    // Cross-covariance (the full 3-D match, not only marginals) is close as well.
    const frob = (a: readonly number[], b: readonly number[]) =>
      Math.sqrt(a.reduce((sum, v, i) => sum + (v - b[i]) ** 2, 0));
    const norm = frob(ref.covariance, new Array(9).fill(0));
    expect(frob(after.covariance, ref.covariance) / norm).toBeLessThan(0.15);
    expect(frob(before.covariance, ref.covariance) / norm).toBeGreaterThan(0.5);
  });

  it('transfers a solid colour cast onto a neutral target', () => {
    const grey = cloud(32, 32, [128, 128, 128], [25, 25, 25], 5);
    const out = matchColor(grey, solid(8, 8, [200, 60, 60]));
    const stats = computeOklabStats(withData(grey, out));
    const ref = computeOklabStats(solid(8, 8, [200, 60, 60]));
    expect(Math.abs(stats.mean[1] - ref.mean[1])).toBeLessThan(0.01);
    expect(Math.abs(stats.mean[2] - ref.mean[2])).toBeLessThan(0.01);
  });

  it('fade 100 returns the target bytes exactly and fade 50 lies between target and full effect', () => {
    expect(Array.from(matchColor(target, reference, { fade: 100 }))).toEqual(Array.from(target.data));
    expect(Array.from(matchColor(target, reference, { fade: 250 }))).toEqual(Array.from(target.data));

    const full = matchColor(target, reference, { fade: 0 });
    const half = matchColor(target, reference, { fade: 50 });
    expect(maxAbsDiff(full, target.data)).toBeGreaterThan(20);
    for (let i = 0; i < full.length; i += 4) {
      for (let c = 0; c < 3; c++) {
        const lo = Math.min(target.data[i + c], full[i + c]);
        const hi = Math.max(target.data[i + c], full[i + c]);
        expect(half[i + c]).toBeGreaterThanOrEqual(lo - 1);
        expect(half[i + c]).toBeLessThanOrEqual(hi + 1);
        expect(Math.abs(half[i + c] - (target.data[i + c] + full[i + c]) / 2)).toBeLessThanOrEqual(1);
      }
    }
  });

  it('colorIntensity 0 gives a chroma-less result and 200 is more saturated than 100', () => {
    const grey = matchColor(target, reference, { colorIntensity: 0 });
    for (let i = 0; i < grey.length; i += 4) {
      expect(Math.abs(grey[i] - grey[i + 1])).toBeLessThanOrEqual(1);
      expect(Math.abs(grey[i + 1] - grey[i + 2])).toBeLessThanOrEqual(1);
    }
    const chromaMean = (data: Uint8ClampedArray) => {
      const lab = new Float64Array(3);
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) {
        srgb8ToOklab(data[i], data[i + 1], data[i + 2], lab);
        sum += Math.hypot(lab[1], lab[2]);
      }
      return sum / (data.length / 4);
    };
    const normal = chromaMean(matchColor(target, reference));
    const strong = chromaMean(matchColor(target, reference, { colorIntensity: 200 }));
    const weak = chromaMean(matchColor(target, reference, { colorIntensity: 50 }));
    expect(weak).toBeLessThan(normal);
    expect(strong).toBeGreaterThan(normal);
  });

  it('luminance scales lightness: 0 is black, 200 is brighter than 100', () => {
    const lightnessMean = (data: Uint8ClampedArray) => {
      const lab = new Float64Array(3);
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) {
        srgb8ToOklab(data[i], data[i + 1], data[i + 2], lab);
        sum += lab[0];
      }
      return sum / (data.length / 4);
    };
    const black = matchColor(target, reference, { luminance: 0 });
    for (let i = 0; i < black.length; i += 4) expect([black[i], black[i + 1], black[i + 2]]).toEqual([0, 0, 0]);
    const dim = lightnessMean(matchColor(target, reference, { luminance: 60 }));
    const normal = lightnessMean(matchColor(target, reference, { luminance: 100 }));
    const bright = lightnessMean(matchColor(target, reference, { luminance: 150 }));
    expect(dim).toBeLessThan(normal);
    expect(bright).toBeGreaterThan(normal);
  });

  it('target mask limits the effect: unselected pixels keep exact bytes, selected ones change', () => {
    const mask = new Uint8Array(target.width * target.height);
    for (let p = 0; p < mask.length; p++) mask[p] = p % target.width < target.width / 2 ? 255 : 0;
    const out = matchColor(target, reference, { targetMask: mask });
    let changed = 0;
    for (let p = 0; p < mask.length; p++) {
      const i = p * 4;
      const same = out[i] === target.data[i] && out[i + 1] === target.data[i + 1] && out[i + 2] === target.data[i + 2];
      if (mask[p] === 0) expect(same).toBe(true);
      else if (!same) changed++;
    }
    expect(changed).toBeGreaterThan(mask.reduce((n, v) => n + (v ? 1 : 0), 0) * 0.9);
  });

  it('a partial mask value blends proportionally', () => {
    const full = matchColor(target, reference);
    const maskHalf = new Uint8Array(target.width * target.height).fill(128);
    const half = matchColor(target, reference, { targetMask: maskHalf });
    for (let i = 0; i < full.length; i += 4) {
      for (let c = 0; c < 3; c++) {
        const expected = target.data[i + c] + (full[i + c] - target.data[i + c]) * (128 / 255);
        expect(Math.abs(half[i + c] - expected)).toBeLessThanOrEqual(1.5);
      }
    }
  });

  it('reference mask selects which reference colours are used', () => {
    const w = 20;
    const h = 10;
    const ref = solid(w, h, [220, 40, 40]);
    const maskLeft = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        if (x >= w / 2) ref.data.set([40, 40, 220, 255], p * 4);
        maskLeft[p] = x < w / 2 ? 255 : 0;
      }
    }
    const maskRight = maskLeft.map((v) => 255 - v);
    const grey = cloud(24, 24, [128, 128, 128], [20, 20, 20], 9);
    const red = matchColor(grey, ref, { referenceMask: maskLeft });
    const blue = matchColor(grey, ref, { referenceMask: maskRight });
    const meanOf = (data: Uint8ClampedArray, c: number) => {
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) sum += data[i + c];
      return sum / (data.length / 4);
    };
    expect(meanOf(red, 0)).toBeGreaterThan(meanOf(red, 2) + 60);
    expect(meanOf(blue, 2)).toBeGreaterThan(meanOf(blue, 0) + 60);
  });

  it('is deterministic for a seed, including when subsampled, and the seed changes only sampling noise', () => {
    const big = cloud(120, 100, [100, 120, 150], [30, 30, 30], 21);
    const bigRef = cloud(110, 90, [180, 120, 90], [40, 30, 30], 22);
    const options = { maxSamples: 300, seed: 1234 } as const;
    const a = matchColor(big, bigRef, options);
    const b = matchColor(big, bigRef, options);
    expect(Array.from(a)).toEqual(Array.from(b));

    const other = matchColor(big, bigRef, { ...options, seed: 99 });
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - other[i]);
    expect(sum / a.length).toBeLessThan(12);
  });

  it('preserves alpha, leaves alpha-0 pixels untouched, ignores them for statistics, and never mutates inputs', () => {
    const base = cloud(30, 30, [90, 110, 160], [14, 12, 18], 3);
    const data = new Uint8ClampedArray(base.data);
    for (let p = 0; p < 900; p++) {
      data[p * 4 + 3] = p % 7 === 0 ? 0 : (p * 37) % 256 || 1;
      if (p % 7 === 0) data.set([255, 0, 255], p * 4); // junk colour under transparent pixels
    }
    const image = withData(base, data);
    const dataBefore = new Uint8ClampedArray(data);
    const refBefore = new Uint8ClampedArray(reference.data);

    const out = matchColor(image, reference);
    for (let p = 0; p < 900; p++) {
      expect(out[p * 4 + 3]).toBe(data[p * 4 + 3]);
      if (data[p * 4 + 3] === 0) expect(Array.from(out.slice(p * 4, p * 4 + 3))).toEqual([255, 0, 255]);
    }
    expect(Array.from(data)).toEqual(Array.from(dataBefore));
    expect(Array.from(reference.data)).toEqual(Array.from(refBefore));

    // Transparent junk does not leak into the transfer: changing it leaves opaque-pixel output identical.
    const data2 = new Uint8ClampedArray(data);
    for (let p = 0; p < 900; p += 7) data2.set([0, 255, 0], p * 4);
    const out2 = matchColor(withData(base, data2), reference);
    for (let p = 0; p < 900; p++) {
      if (data[p * 4 + 3] === 0) continue;
      expect(Array.from(out2.slice(p * 4, p * 4 + 4))).toEqual(Array.from(out.slice(p * 4, p * 4 + 4)));
    }
  });

  it('returns an exact copy when either image has nothing eligible', () => {
    const clear = solid(8, 8, [10, 20, 30], 0);
    expect(Array.from(matchColor(target, clear))).toEqual(Array.from(target.data));
    expect(Array.from(matchColor(clear, reference))).toEqual(Array.from(clear.data));
    const none = new Uint8Array(target.width * target.height);
    expect(Array.from(matchColor(target, reference, { targetMask: none }))).toEqual(Array.from(target.data));
    expect(
      Array.from(matchColor(target, reference, { referenceMask: new Uint8Array(reference.width * reference.height) }))
    ).toEqual(Array.from(target.data));
  });

  it('produces valid output for a degenerate (single-colour) target and for extreme controls', () => {
    const flat = solid(16, 16, [128, 128, 128]);
    const out = matchColor(flat, reference);
    const firstPixel = Array.from(out.slice(0, 4));
    for (let i = 0; i < out.length; i += 4) expect(Array.from(out.slice(i, i + 4))).toEqual(firstPixel);

    const wild = matchColor(target, reference, { luminance: 200, colorIntensity: 200, iterations: 64 });
    expect(wild.length).toBe(target.data.length);
    for (let i = 0; i < wild.length; i += 4) expect(wild[i + 3]).toBe(255);
    // Non-finite controls fall back to defaults instead of poisoning the output.
    const nan = matchColor(target, reference, { luminance: Number.NaN, colorIntensity: Number.NaN, fade: Number.NaN });
    expect(Array.from(nan)).toEqual(Array.from(matchColor(target, reference)));
  });

  it('maps a flat target to the mean of the reference range, not the midrange', () => {
    const n = 100;
    const flat = new Uint8ClampedArray(n * 4);
    const ref = new Uint8ClampedArray(n * 4);
    for (let p = 0; p < n; p++) {
      flat.set([128, 128, 128, 255], p * 4);
      const v = p < 90 ? 0 : 255;
      ref.set([v, v, v, 255], p * 4);
    }
    const out = matchColor(
      { data: flat, width: 10, height: 10 },
      { data: ref, width: 10, height: 10 },
      {
        iterations: 1,
      }
    );
    const meanL = computeOklabStats(withData({ data: flat, width: 10, height: 10 }, out)).mean[0];
    expect(meanL).toBeGreaterThan(0.05);
    expect(meanL).toBeLessThan(0.15);
  });

  it('works with a single iteration (marginal match) and a tiny sample budget', () => {
    const one = matchColor(target, reference, { iterations: 1, maxSamples: 64 });
    const before = computeOklabStats(target);
    const ref = computeOklabStats(reference);
    const after = computeOklabStats(withData(target, one));
    expect(Math.abs(after.mean[0] - ref.mean[0])).toBeLessThan(Math.abs(before.mean[0] - ref.mean[0]));
  });

  it('rejects buffers and masks whose length disagrees with the dimensions', () => {
    const bad = { data: new Uint8ClampedArray(10), width: 2, height: 2 };
    expect(() => matchColor(bad, reference)).toThrow(RangeError);
    expect(() => matchColor(target, bad)).toThrow(RangeError);
    expect(() => matchColor(target, reference, { targetMask: new Uint8Array(3) })).toThrow(RangeError);
    expect(() => matchColor(target, reference, { referenceMask: new Uint8Array(3) })).toThrow(RangeError);
  });
});
