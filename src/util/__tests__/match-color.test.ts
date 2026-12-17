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

describe('documented guarantees (independent review)', () => {
  const target = cloud(48, 40, [90, 110, 160], [14, 12, 18], 11);
  const reference = cloud(40, 40, [190, 130, 80], [34, 30, 26], 29);
  const differingBytes = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
    let n = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
    return n;
  };
  /** Ascending values of Oklab component `channel` (0 = L, 1 = a, 2 = b) over all pixels. */
  const sortedOklab = (data: ArrayLike<number>, channel = 0): number[] => {
    const lab = new Float64Array(3);
    const out: number[] = [];
    for (let i = 0; i < data.length; i += 4) {
      srgb8ToOklab(data[i], data[i + 1], data[i + 2], lab);
      out.push(lab[channel]);
    }
    return out.sort((a, b) => a - b);
  };
  const sortedLightness = (data: ArrayLike<number>): number[] => sortedOklab(data, 0);
  const quantile = (sorted: readonly number[], q: number): number => sorted[Math.floor(q * (sorted.length - 1))];
  const LEVELS = [0.02, 0.1, 0.25, 0.5, 0.75, 0.9, 0.98];

  describe('iteration schedule', () => {
    it('the last iteration is axis-aligned, so the L, a and b distributions match the reference at the end', () => {
      for (const channel of [0, 1, 2]) {
        const wanted = sortedOklab(reference.data, channel);
        for (const iterations of [2, 3, 5, 12]) {
          const got = sortedOklab(matchColor(target, reference, { iterations }), channel);
          for (const q of LEVELS) {
            expect(
              Math.abs(quantile(got, q) - quantile(wanted, q)),
              `channel ${channel}, iterations ${iterations}, level ${q}`
            ).toBeLessThan(0.006);
          }
        }
      }
    });

    it('with 1 or 2 iterations every step is axis-aligned: 2 equals 1, and the first of 3 or more rotates', () => {
      const one = matchColor(target, reference, { iterations: 1 });
      const two = matchColor(target, reference, { iterations: 2 });
      const three = matchColor(target, reference, { iterations: 3 });
      expect(maxAbsDiff(two, one)).toBeLessThanOrEqual(2); // the second pass finds nothing left to move
      expect(maxAbsDiff(three, one)).toBeGreaterThan(15); // one rotated pass between two axis-aligned ones
      expect(differingBytes(three, one)).toBeGreaterThan(differingBytes(two, one) * 10);
    });

    it('the iterations option is an integer clamped to 1..64', () => {
      const at = (iterations: number | undefined) => matchColor(target, reference, { iterations });
      expect(Array.from(at(1000))).toEqual(Array.from(at(64)));
      expect(Array.from(at(0))).toEqual(Array.from(at(1)));
      expect(Array.from(at(-7))).toEqual(Array.from(at(1)));
      expect(Array.from(at(3.9))).toEqual(Array.from(at(3)));
      expect(Array.from(at(NaN))).toEqual(Array.from(at(undefined)));
      expect(differingBytes(at(64), at(63))).toBeGreaterThan(0); // the clamp is not simply "stop early"
    });
  });

  describe('sampling', () => {
    it('is stratified: samples come from the whole image, not its first rows', () => {
      const size = 64;
      const banded = solid(size, size, [40, 40, 40]);
      for (let p = (size * size) / 2; p < size * size; p++) banded.data.set([210, 210, 210, 255], p * 4);
      const wanted = sortedLightness(banded.data);
      const mean = (values: readonly number[]): number => values.reduce((a, v) => a + v, 0) / values.length;
      const noise = cloud(32, 32, [128, 128, 128], [30, 30, 30], 5);
      const out = sortedLightness(matchColor(noise, banded, { maxSamples: 128, iterations: 1 }));
      // Half the reference is dark and half light, so the output mean lightness sits between them.
      expect(Math.abs(mean(out) - mean(wanted))).toBeLessThan(0.04);
      expect(quantile(out, 0.1)).toBeLessThan(quantile(wanted, 0.25) + 0.05);
      expect(quantile(out, 0.9)).toBeGreaterThan(quantile(wanted, 0.75) - 0.05);
    });

    it('the seed changes which pixels are sampled', () => {
      const run = (seed: number) => matchColor(target, reference, { iterations: 1, maxSamples: 100, seed });
      expect(differingBytes(run(1), run(2))).toBeGreaterThan(0);
      expect(Array.from(run(1))).toEqual(Array.from(run(1)));
    });

    it('the seed also draws the rotations: with nothing to subsample, different seeds still differ', () => {
      const small = cloud(20, 20, [90, 110, 160], [14, 12, 18], 3);
      const smallReference = cloud(20, 20, [190, 130, 80], [34, 30, 26], 4);
      const run = (seed: number) => matchColor(small, smallReference, { iterations: 6, seed });
      expect(differingBytes(run(1), run(2))).toBeGreaterThan(0);
      // With a single iteration there is no rotation and nothing to subsample, so the seed is irrelevant.
      const flat = (seed: number) => matchColor(small, smallReference, { iterations: 1, seed });
      expect(Array.from(flat(1))).toEqual(Array.from(flat(2)));
    });

    it('wraps the seed modulo 2^32 instead of clamping it, and falls back to the default for non-finite seeds', () => {
      const run = (seed: number | undefined) => matchColor(target, reference, { maxSamples: 100, seed });
      expect(Array.from(run(2 ** 32 + 5))).toEqual(Array.from(run(5)));
      expect(Array.from(run(-1))).toEqual(Array.from(run(2 ** 32 - 1)));
      expect(Array.from(run(5.9))).toEqual(Array.from(run(5)));
      expect(differingBytes(run(2 ** 40), run(2 ** 40 + 12345))).toBeGreaterThan(0);
      expect(Array.from(run(NaN))).toEqual(Array.from(run(undefined)));
      expect(Array.from(run(Infinity))).toEqual(Array.from(run(undefined)));
    });

    it('clamps maxSamples to at least 64 and falls back to the default for non-finite values', () => {
      const run = (maxSamples: number | undefined) => matchColor(target, reference, { maxSamples });
      expect(Array.from(run(1))).toEqual(Array.from(run(64)));
      expect(Array.from(run(-100))).toEqual(Array.from(run(64)));
      expect(Array.from(run(63))).toEqual(Array.from(run(64)));
      expect(differingBytes(run(64), run(65))).toBeGreaterThan(0);
      expect(Array.from(run(NaN))).toEqual(Array.from(run(undefined)));
    });
  });

  describe('quantile maps', () => {
    it('is an exact rank-to-rank map while a sample set fits in the 512 knots', () => {
      const n = 20;
      const a = cloud(n, n, [90, 110, 160], [20, 18, 24], 61); // 400 distinct-ish pixels
      const b = cloud(n, n, [170, 120, 90], [34, 30, 26], 62);
      const out = matchColor(a, b, { iterations: 1 });
      const got = sortedLightness(out);
      const wanted = sortedLightness(b.data);
      let worst = 0;
      for (let i = 0; i < got.length; i++) worst = Math.max(worst, Math.abs(got[i] - wanted[i]));
      // Only 8-bit rounding of the output remains (about 0.004 in Oklab L); a coarser knot grid is far off.
      expect(worst).toBeLessThan(0.006);
    });

    it('maps a tie group to the mean of the reference over the tied ranks, not to its first rank', () => {
      expect(Array.from(optimalTransport1D([1, 1, 1, 1], [0, 1, 2, 3]))).toEqual([1.5, 1.5, 1.5, 1.5]);
      expect(Array.from(optimalTransport1D([5, 5, 9], [0, 10, 20]))).toEqual([5, 5, 20]);
      const unequal = Array.from(optimalTransport1D([5, 5, 9, 9, 9], [0, 10, 20]));
      expect(unequal[0]).toBe(unequal[1]);
      expect(unequal[0]).toBeCloseTo(2, 9); // mean of the reference curve at levels 0.1 and 0.3
      expect(unequal[2]).toBeCloseTo(46 / 3, 9); // mean over levels 0.5, 0.7 and 0.9
    });
  });

  describe('gamut mapping and statistics', () => {
    it('reduces chroma to (almost exactly) the largest in-gamut value, at constant lightness', () => {
      const rgb = new Float64Array(3);
      const scratch = new Float64Array(3);
      for (const [L, a, b] of [
        [0.6, 0.6, -0.5],
        [0.2, -0.9, 0.9],
        [0.95, 0.4, 0.4],
        [0.5, 0.3, 0.3],
      ] as const) {
        oklabToSrgbGamutMapped(L, a, b, rgb, scratch);
        // The reduced colour sits on the gamut boundary: a channel is at 0 or 1 to within the bisection step.
        const edge = Math.min(...Array.from(rgb).map((v) => Math.min(v, 1 - v)));
        expect(edge, `L ${L} a ${a} b ${b}`).toBeLessThan(2e-4);
        const lab = new Float64Array(3);
        srgb8ToOklab(Math.round(rgb[0] * 255), Math.round(rgb[1] * 255), Math.round(rgb[2] * 255), lab);
        expect(lab[0]).toBeCloseTo(L, 2);
      }
    });

    it('turns any non-finite input into black, including L = +Infinity (which would otherwise be white)', () => {
      const rgb = new Float64Array(3);
      const scratch = new Float64Array(3);
      for (const [L, a, b] of [
        [Number.POSITIVE_INFINITY, 0, 0],
        [Number.NEGATIVE_INFINITY, 0, 0],
        [Number.NaN, 0, 0],
        [0.5, Number.NaN, 0],
        [0.5, 0, Number.POSITIVE_INFINITY],
      ] as const) {
        rgb.fill(0.5);
        oklabToSrgbGamutMapped(L, a, b, rgb, scratch);
        expect(Array.from(rgb), `${L} ${a} ${b}`).toEqual([0, 0, 0]);
      }
      oklabToSrgbGamutMapped(1.5, 0, 0, rgb, scratch);
      expect(Array.from(rgb)).toEqual([1, 1, 1]);
    });

    it('computeOklabStats returns the population covariance (divides by N, not N - 1)', () => {
      const pair: MatchColorImage = {
        data: new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255]),
        width: 2,
        height: 1,
      };
      const stats = computeOklabStats(pair);
      expect(stats.count).toBe(2);
      expect(stats.mean[0]).toBeCloseTo(0.5, 6);
      expect(stats.covariance[0]).toBeCloseTo(0.25, 6); // (0.5^2 + 0.5^2) / 2; the sample variance would be 0.5
      const single = computeOklabStats(solid(1, 1, [200, 100, 50]));
      expect(single.covariance.every((v) => v === 0)).toBe(true);
    });
  });

  describe('control clamps', () => {
    const dark = cloud(32, 32, [30, 32, 34], [6, 6, 6], 41);
    const mild = cloud(32, 32, [120, 110, 100], [10, 10, 10], 42);

    it('luminance and colorIntensity are clamped to 0..200', () => {
      const lum = (luminance: number) => matchColor(target, dark, { luminance });
      expect(Array.from(lum(500))).toEqual(Array.from(lum(200)));
      expect(Array.from(lum(-50))).toEqual(Array.from(lum(0)));
      expect(differingBytes(lum(200), lum(100))).toBeGreaterThan(0);
      const chroma = (colorIntensity: number) => matchColor(target, mild, { colorIntensity });
      expect(Array.from(chroma(500))).toEqual(Array.from(chroma(200)));
      expect(Array.from(chroma(-9))).toEqual(Array.from(chroma(0)));
      expect(differingBytes(chroma(200), chroma(100))).toBeGreaterThan(0);
    });

    it('a negative fade is no fade, and a mask value above 255 counts as 255', () => {
      const fade = (value: number) => matchColor(target, reference, { fade: value });
      expect(Array.from(fade(-50))).toEqual(Array.from(fade(0)));
      expect(differingBytes(fade(5), fade(0))).toBeGreaterThan(0);
      const pixels = target.width * target.height;
      const mask = (value: number) =>
        matchColor(target, reference, { targetMask: new Uint16Array(pixels).fill(value) });
      expect(Array.from(mask(1000))).toEqual(Array.from(mask(255)));
      expect(Array.from(mask(255))).toEqual(Array.from(matchColor(target, reference)));
    });
  });
});
