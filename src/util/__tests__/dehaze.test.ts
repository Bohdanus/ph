import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ATMOSPHERE_FRACTION,
  DEFAULT_GUIDED_EPSILON,
  DEFAULT_GUIDED_RADIUS,
  DEFAULT_MAX_PIXELS,
  DEFAULT_OMEGA,
  DEFAULT_PATCH_SIZE,
  MIN_ATMOSPHERE,
  T_FLOOR,
  type DehazeBake,
  type Rgb,
  applyDehaze,
  bakeDehaze,
  darkChannel,
  estimateAtmosphere,
  guidedFilter,
} from '../dehaze.ts';

/** Deterministic pseudo-random in [0, 1). */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** A textured scene with dark regions (so the dark channel prior holds), as RGBA bytes. */
function scene(w: number, h: number, seed = 1): Uint8ClampedArray {
  const r = rng(seed);
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const blob = (Math.floor(x / 6) + Math.floor(y / 6)) % 3;
      const base = [40, 120, 200][blob]!;
      out[o] = base * (0.5 + 0.5 * r());
      out[o + 1] = base * 0.6 * (0.5 + 0.5 * r());
      out[o + 2] = base * 0.3 * (0.5 + 0.5 * r());
      out[o + 3] = 255;
    }
  }
  return out;
}

/** Apply the haze model I = J t + A (1 - t) with a depth that grows left to right. */
function haze(j: Uint8ClampedArray, w: number, h: number, A: [number, number, number]) {
  const out = new Uint8ClampedArray(j.length);
  const tAt = (x: number) => 0.9 - 0.86 * (x / (w - 1));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const t = tAt(x);
      for (let c = 0; c < 3; c++) out[o + c] = j[o + c]! * t + A[c]! * 255 * (1 - t);
      out[o + 3] = j[o + 3]!;
    }
  }
  return out;
}

function meanAbsError(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < a.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      sum += Math.abs(a[i + c]! - b[i + c]!);
      n++;
    }
  }
  return sum / n;
}

/** Brute-force clamped patch minimum of min(I / A), with alpha-0 pixels counted as 1. */
function bruteDark(img: ArrayLike<number>, w: number, h: number, patch: number, A: readonly number[]) {
  const rad = (patch - 1) / 2;
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let m = Infinity;
      for (let yy = Math.max(0, y - rad); yy <= Math.min(h - 1, y + rad); yy++) {
        for (let xx = Math.max(0, x - rad); xx <= Math.min(w - 1, x + rad); xx++) {
          const o = (yy * w + xx) * 4;
          const v =
            img[o + 3] === 0
              ? 1
              : Math.min(img[o]! / 255 / A[0]!, img[o + 1]! / 255 / A[1]!, img[o + 2]! / 255 / A[2]!);
          m = Math.min(m, v);
        }
      }
      out[y * w + x] = m;
    }
  }
  return out;
}

describe('darkChannel', () => {
  it('matches a brute-force patch minimum, including clamped borders, for every patch size', () => {
    const w = 23;
    const h = 17;
    const img = scene(w, h, 7);
    const A: [number, number, number] = [0.9, 0.8, 0.7];
    for (const patch of [1, 3, 5, 7, 15, 33, 61]) {
      const got = darkChannel(img, w, h, patch, A);
      const want = bruteDark(img, w, h, patch, A);
      for (let i = 0; i < w * h; i++) expect(got[i]).toBeCloseTo(want[i]!, 5);
    }
  });

  it('a patch far larger than the image is the global minimum and allocates no huge scratch', () => {
    const w = 9;
    const h = 5;
    const img = scene(w, h, 4);
    const want = bruteDark(img, w, h, 2 * Math.max(w, h) + 1, [1, 1, 1])[0]!;
    const got = darkChannel(img, w, h, 1_000_000_001);
    for (const v of got) expect(v).toBeCloseTo(want, 6);
  });

  it('counts transparent pixels as 1, so a transparent black region does not darken its neighbours', () => {
    // [opaque 200 grey, transparent black, opaque 200 grey]: the old code gave 0 everywhere.
    const rgba = Uint8ClampedArray.from([200, 200, 200, 255, 0, 0, 0, 0, 200, 200, 200, 255]);
    const dark = darkChannel(rgba, 3, 1, 3);
    for (const v of dark) expect(v).toBeCloseTo(200 / 255, 6);
    // An all-transparent patch is exactly 1.
    expect(Array.from(darkChannel(new Uint8ClampedArray(8), 2, 1, 3))).toEqual([1, 1]);
  });

  it('can exceed 1 when A is below the pixel, which the bake clamps', () => {
    const dark = darkChannel(Uint8ClampedArray.from([255, 255, 255, 255]), 1, 1, 1, [1 / 255, 1 / 255, 1 / 255]);
    expect(dark[0]).toBeCloseTo(255, 3);
  });

  it('rejects an even or non-integer patch size and a mismatched buffer', () => {
    const img = scene(4, 4);
    expect(() => darkChannel(img, 4, 4, 14)).toThrow(RangeError);
    expect(() => darkChannel(img, 4, 4, 2.5)).toThrow(RangeError);
    expect(() => darkChannel(img, 5, 4)).toThrow(RangeError);
    expect(() => darkChannel(img, 4, 4, 2 ** 60 + 1)).toThrow(RangeError);
  });

  it('floors a zero atmosphere channel to MIN_ATMOSPHERE instead of dividing by zero', () => {
    const img = new Uint8ClampedArray(4 * 4).fill(255);
    for (let p = 0; p < 4; p++) img.set([10, 20, 30, 255], p * 4);
    const dark = darkChannel(img, 2, 2, 3, [0, 0, 0]);
    // 10 / 255 / (1 / 255) = 10.
    for (const v of dark) expect(v).toBeCloseTo(10, 4);
  });
});

describe('estimateAtmosphere', () => {
  it('picks the haziest bright pixel, not a lone white speck in a dark region', () => {
    const w = 40;
    const h = 40;
    const A: [number, number, number] = [0.8, 0.82, 0.9];
    const img = haze(scene(w, h, 3), w, h, A);
    // One pure white pixel inside the darkest, clearest area (low dark channel there).
    const speck = (5 * w + 3) * 4;
    img[speck] = img[speck + 1] = img[speck + 2] = 255;
    const est = estimateAtmosphere(img, darkChannel(img, w, h));
    expect(est[0]).toBeLessThan(0.95);
    expect(est[2]).toBeGreaterThan(est[0]);
    for (let c = 0; c < 3; c++) expect(Math.abs(est[c]! - A[c]!)).toBeLessThan(0.15);
  });

  it('among equally hazy candidates takes the most intense pixel, and ignores brighter low-haze pixels', () => {
    // Four pixels; the two with dark channel 0.5 are the candidates (fraction 0.5 of 4 = 2).
    const rgba = Uint8ClampedArray.from([
      130,
      130,
      130,
      255, //   candidate, intensity 390
      128,
      250,
      128,
      255, //   candidate, intensity 506: the winner
      255,
      255,
      255,
      255, //   bright but clear (dark channel 0.1): must not win
      255,
      255,
      255,
      255,
    ]);
    const dark = Float32Array.from([0.5, 0.5, 0.1, 0.1]);
    const est = estimateAtmosphere(rgba, dark, 0.5);
    expect(est[0]).toBeCloseTo(128 / 255, 6);
    expect(est[1]).toBeCloseTo(250 / 255, 6);
    expect(est[2]).toBeCloseTo(128 / 255, 6);
  });

  it('when every pixel ties in the top bin they all remain candidates and the most intense wins', () => {
    const n = 1000;
    const rgba = new Uint8ClampedArray(n * 4);
    for (let p = 0; p < n; p++) rgba.set([100, 100, 100 + (p === 417 ? 80 : 0), 255], p * 4);
    const est = estimateAtmosphere(rgba, new Float32Array(n).fill(1), 0.002);
    expect(est[2]).toBeCloseTo(180 / 255, 6);
  });

  it('floors an all-black opaque image to MIN_ATMOSPHERE per channel', () => {
    const img = new Uint8ClampedArray(4 * 4 * 4);
    for (let p = 0; p < 16; p++) img[p * 4 + 3] = 255;
    expect(estimateAtmosphere(img, new Float32Array(16))).toEqual([MIN_ATMOSPHERE, MIN_ATMOSPHERE, MIN_ATMOSPHERE]);
  });

  it('returns white when every pixel is transparent', () => {
    expect(estimateAtmosphere(new Uint8ClampedArray(16 * 4), new Float32Array(16))).toEqual([1, 1, 1]);
  });

  it('never picks a transparent pixel, even the brightest and haziest one', () => {
    const rgba = Uint8ClampedArray.from([255, 255, 255, 0, 120, 140, 160, 255, 10, 10, 10, 255]);
    const dark = Float32Array.from([1, 0.6, 0.05]);
    const est = estimateAtmosphere(rgba, dark, 0.3);
    expect(est[0]).toBeCloseTo(120 / 255, 6);
    expect(est[1]).toBeCloseTo(140 / 255, 6);
    expect(est[2]).toBeCloseTo(160 / 255, 6);
  });

  it('rejects a dark channel that does not match the pixels, and a bad fraction', () => {
    expect(() => estimateAtmosphere(new Uint8ClampedArray(12), new Float32Array(4))).toThrow(RangeError);
    expect(() => estimateAtmosphere(new Uint8ClampedArray(16), new Float32Array(4), 0)).toThrow(RangeError);
    expect(() => estimateAtmosphere(new Uint8ClampedArray(16), new Float32Array(4), NaN)).toThrow(RangeError);
  });
});

describe('guidedFilter', () => {
  it('returns a constant input unchanged whatever the guide', () => {
    const w = 15;
    const h = 11;
    const r = rng(9);
    const guide = Float32Array.from({ length: w * h }, () => r());
    const input = new Float32Array(w * h).fill(0.37);
    const q = guidedFilter(guide, input, w, h, 4, 1e-3);
    for (const v of q) expect(v).toBeCloseTo(0.37, 5);
  });

  it('follows the guide across an edge instead of blurring through it', () => {
    const w = 40;
    const h = 8;
    const guide = new Float32Array(w * h);
    const input = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        guide[y * w + x] = x < 20 ? 0.1 : 0.9;
        input[y * w + x] = x < 20 ? 0.2 : 0.8;
      }
    }
    const q = guidedFilter(guide, input, w, h, 6, 1e-4);
    // Pixels right next to the edge stay close to their own side.
    expect(q[4 * w + 19]).toBeCloseTo(0.2, 1);
    expect(q[4 * w + 20]).toBeCloseTo(0.8, 1);
  });

  it('does not modify its inputs', () => {
    const guide = Float32Array.from([0.1, 0.5, 0.9, 0.3]);
    const input = Float32Array.from([0.2, 0.4, 0.6, 0.8]);
    guidedFilter(guide, input, 2, 2, 1, 1e-3);
    expect(Array.from(guide)).toEqual(Array.from(Float32Array.from([0.1, 0.5, 0.9, 0.3])));
    expect(Array.from(input)).toEqual(Array.from(Float32Array.from([0.2, 0.4, 0.6, 0.8])));
  });

  it('rejects a guide that does not match the size, and bad size, radius or epsilon', () => {
    const four = () => new Float32Array(4);
    expect(() => guidedFilter(new Float32Array(3), four(), 2, 2)).toThrow(RangeError);
    expect(() => guidedFilter(four(), four(), 0, 0)).toThrow(RangeError);
    expect(() => guidedFilter(four(), four(), -2, -2)).toThrow(RangeError);
    expect(() => guidedFilter(four(), four(), 2.5, 1.6)).toThrow(RangeError);
    expect(() => guidedFilter(four(), four(), 2, 2, -1)).toThrow(RangeError);
    expect(() => guidedFilter(four(), four(), 2, 2, 1.5)).toThrow(RangeError);
    expect(() => guidedFilter(four(), four(), 2, 2, NaN)).toThrow(RangeError);
    expect(() => guidedFilter(four(), four(), 2, 2, 1, 0)).toThrow(RangeError);
    expect(() => guidedFilter(four(), four(), 2, 2, 1, Infinity)).toThrow(RangeError);
  });
});

describe('bakeDehaze / applyDehaze', () => {
  const w = 48;
  const h = 36;
  const A: [number, number, number] = [0.85, 0.85, 0.9];
  const clear = scene(w, h, 11);
  const hazy = haze(clear, w, h, A);

  it('recovers contrast: the dehazed image is closer to the clear scene than the hazy one', () => {
    const bake = bakeDehaze(hazy, w, h);
    const out = applyDehaze(hazy, bake, 1);
    expect(meanAbsError(out, clear)).toBeLessThan(meanAbsError(hazy, clear) * 0.7);
  });

  it('estimates an atmospheric light near the true one', () => {
    const bake = bakeDehaze(hazy, w, h);
    for (let c = 0; c < 3; c++) expect(Math.abs(bake.atmosphere[c]! - A[c]!)).toBeLessThan(0.15);
  });

  it('transmission is within [0, 1] and lower where the haze is denser', () => {
    const bake = bakeDehaze(hazy, w, h);
    expect(bake.transmission.every((t) => t >= 0 && t <= 1)).toBe(true);
    const row = 18 * w;
    let left = 0;
    let right = 0;
    for (let x = 0; x < 8; x++) {
      left += bake.transmission[row + x]!;
      right += bake.transmission[row + w - 1 - x]!;
    }
    expect(right).toBeLessThan(left);
  });

  it('strength 0 is an exact copy and never aliases the input', () => {
    const bake = bakeDehaze(hazy, w, h);
    const out = applyDehaze(hazy, bake, 0);
    expect(Array.from(out)).toEqual(Array.from(hazy));
    expect(out).not.toBe(hazy);
  });

  it('copies alpha unchanged at every strength, including alpha 0', () => {
    const img = Uint8ClampedArray.from(hazy);
    for (let p = 0; p < w * h; p++) img[p * 4 + 3] = p % 5 === 0 ? 0 : (p * 7) % 256;
    const bake = bakeDehaze(img, w, h);
    for (const s of [0.3, 1]) {
      const out = applyDehaze(img, bake, s);
      for (let p = 0; p < w * h; p++) expect(out[p * 4 + 3]).toBe(img[p * 4 + 3]);
    }
  });

  it('removes more haze as strength rises (monotonic in the transmission blend)', () => {
    const bake = bakeDehaze(hazy, w, h);
    const e = [0, 0.25, 0.5, 0.75, 1].map((s) => meanAbsError(applyDehaze(hazy, bake, s), clear));
    for (let i = 1; i < e.length; i++) expect(e[i]!).toBeLessThanOrEqual(e[i - 1]! + 1e-6);
  });

  it('clamps strength into 0..1 and rejects NaN', () => {
    const bake = bakeDehaze(hazy, w, h);
    expect(Array.from(applyDehaze(hazy, bake, 7))).toEqual(Array.from(applyDehaze(hazy, bake, 1)));
    expect(Array.from(applyDehaze(hazy, bake, -2))).toEqual(Array.from(hazy));
    expect(() => applyDehaze(hazy, bake, NaN)).toThrow(RangeError);
  });

  it('applies J = (I - A) / max(T_FLOOR, 1 - s (1 - t)) + A per pixel from the bake, without mutating it', () => {
    const bake = bakeDehaze(hazy, w, h);
    const tBefore = Array.from(bake.transmission);
    const hazyBefore = Array.from(hazy);
    const s = 0.6;
    const out = applyDehaze(hazy, bake, s);
    const want = new Uint8ClampedArray(hazy.length);
    for (let p = 0; p < w * h; p++) {
      const t = Math.max(T_FLOOR, 1 - s * (1 - bake.transmission[p]!));
      for (let c = 0; c < 3; c++) {
        const a = bake.atmosphere[c]! * 255;
        want[p * 4 + c] = (hazy[p * 4 + c]! - a) / t + a;
      }
      want[p * 4 + 3] = hazy[p * 4 + 3]!;
    }
    expect(Array.from(out)).toEqual(Array.from(want));
    expect(Array.from(bake.transmission)).toEqual(tBefore);
    expect(Array.from(hazy)).toEqual(hazyBefore);
  });

  // A flat 206 image with A = 204 (0.8): dark channel clips to 1, so the transmission is 1 - omega = 0.05,
  // below T_FLOOR. Exact expected values follow from J = (I - A) / max(t_s, T_FLOOR) + A.
  describe('exact arithmetic on a flat image', () => {
    const flat = new Uint8ClampedArray(w * h * 4).fill(206);
    const bake = bakeDehaze(flat, w, h, { atmosphere: [0.8, 0.8, 0.8] });
    const A255 = 0.8 * 255;

    it('the transmission floor, not the raw 0.05, divides at full strength', () => {
      expect(bake.transmission[0]).toBeCloseTo(0.05, 4);
      const expected = A255 + (206 - A255) / T_FLOOR; // about 220.7, not 244 as an unfloored 0.05 would give
      expect(applyDehaze(flat, bake, 1)[0]).toBe(Math.round(expected));
    });

    it('strength blends the transmission: t_s = 1 - s * (1 - t)', () => {
      const ts = 1 - 0.5 * (1 - bake.transmission[0]!);
      expect(applyDehaze(flat, bake, 0.5)[0]).toBe(Math.round(A255 + (206 - A255) / ts)); // about 208
      expect(applyDehaze(flat, bake, 0.5)[0]).not.toBe(applyDehaze(flat, bake, 1)[0]);
    });

    it('clamps out-of-range recoveries to exactly 0 and 255', () => {
      // Same size as the bake, different pixels: 250 -> 587 clamps to 255; 10 -> -1412 clamps to 0.
      const px = new Uint8ClampedArray(w * h * 4);
      for (let p = 0; p < w * h; p++) px.set([250, 10, 206, 77], p * 4);
      const out = applyDehaze(px, bake, 1);
      expect(Array.from(out.subarray(0, 4))).toEqual([255, 0, Math.round(A255 + (206 - A255) / T_FLOOR), 77]);
    });
  });

  it('an atmosphere override is used verbatim (floored) so tiles can share one A', () => {
    const bake = bakeDehaze(hazy, w, h, { atmosphere: [0.9, 0.9, 0.9] });
    expect(Array.from(bake.atmosphere)).toEqual([0.9, 0.9, 0.9]);
    const zero = bakeDehaze(hazy, w, h, { atmosphere: [0, 0, 0] });
    for (const v of zero.atmosphere) expect(v).toBe(MIN_ATMOSPHERE);
  });

  it('omitted options behave exactly like the documented defaults, and the patch size matters', () => {
    const implicit = bakeDehaze(hazy, w, h);
    const explicit = bakeDehaze(hazy, w, h, {
      patchSize: 15,
      atmosphereFraction: 0.002,
      omega: 0.95,
      guidedRadius: 24,
      guidedEpsilon: 1e-4,
      maxPixels: 16_000_000,
    });
    expect([
      DEFAULT_PATCH_SIZE,
      DEFAULT_ATMOSPHERE_FRACTION,
      DEFAULT_OMEGA,
      DEFAULT_GUIDED_RADIUS,
      DEFAULT_GUIDED_EPSILON,
      DEFAULT_MAX_PIXELS,
    ]).toEqual([15, 0.002, 0.95, 24, 1e-4, 16_000_000]);
    expect(Array.from(implicit.transmission)).toEqual(Array.from(explicit.transmission));
    expect(implicit.atmosphere).toEqual(explicit.atmosphere);
    const small = bakeDehaze(hazy, w, h, { patchSize: 3 });
    expect(Array.from(small.transmission)).not.toEqual(Array.from(implicit.transmission));
  });

  it('validates options and sizes', () => {
    expect(() => bakeDehaze(hazy, w, h, { omega: 1.5 })).toThrow(RangeError);
    expect(() => bakeDehaze(hazy, w, h, { guidedEpsilon: 0 })).toThrow(RangeError);
    expect(() => bakeDehaze(hazy, w, h, { atmosphere: [2, 0, 0] })).toThrow(RangeError);
    expect(() => bakeDehaze(hazy, w, h, { atmosphere: [0.5, 0.5] as unknown as [number, number, number] })).toThrow(
      RangeError
    );
    expect(() => bakeDehaze(hazy, w, h, { maxPixels: 10 })).toThrow(RangeError);
    expect(() => bakeDehaze(hazy, w, h, { maxPixels: NaN })).toThrow(RangeError);
    expect(() => bakeDehaze(hazy, w, h, { maxPixels: Infinity })).toThrow(RangeError);
    expect(() => bakeDehaze(hazy, w, h, { maxPixels: 0 })).toThrow(RangeError);
    expect(bakeDehaze(hazy, w, h, { maxPixels: w * h }).width).toBe(w);
    expect(() => bakeDehaze(new Uint8ClampedArray(0), 0, 0)).toThrow(RangeError);
    expect(() => bakeDehaze(hazy, w + 1, h)).toThrow(RangeError);
  });

  it('applyDehaze rejects pixels or a transmission that do not match the bake size', () => {
    const bake = bakeDehaze(hazy, w, h);
    expect(() => applyDehaze(new Uint8ClampedArray(16), bake, 1)).toThrow(RangeError);
    const short = { ...bake, transmission: bake.transmission.subarray(1) };
    expect(() => applyDehaze(hazy, short, 1)).toThrow(/transmission/);
    expect(() => applyDehaze(hazy, short, 0)).toThrow(/transmission/);
  });

  it('handles a 1x1 image: the pixel is its own atmosphere, so it is a fixed point', () => {
    const px = Uint8ClampedArray.from([120, 130, 140, 255]);
    const bake = bakeDehaze(px, 1, 1);
    expect(bake.atmosphere[0]).toBeCloseTo(120 / 255, 6);
    expect(bake.atmosphere[1]).toBeCloseTo(130 / 255, 6);
    expect(bake.atmosphere[2]).toBeCloseTo(140 / 255, 6);
    expect(bake.transmission[0]).toBeCloseTo(1 - DEFAULT_OMEGA, 5);
    expect(Array.from(applyDehaze(px, bake, 1))).toEqual([120, 130, 140, 255]);
  });

  describe('transparent pixels', () => {
    /** The hazy scene with row `row` set to transparent `rgb`. */
    function withTransparentRow(rgb: number, row: number) {
      const img = Uint8ClampedArray.from(hazy);
      for (let x = 0; x < w; x++) img.set([rgb, rgb, rgb, 0], (row * w + x) * 4);
      return img;
    }
    /** The hazy scene with a transparent block of `rgb` over x 4..15, y 8..19. */
    function withTransparentBlock(rgb: number) {
      const img = Uint8ClampedArray.from(hazy);
      for (let y = 8; y < 20; y++) for (let x = 4; x < 16; x++) img.set([rgb, rgb, rgb, 0], (y * w + x) * 4);
      return img;
    }

    it('a transparent white row does not become the atmospheric light', () => {
      // patchSize 1 so the row's own dark channel (old code: 1, the maximum) is not masked by neighbours.
      const bake = bakeDehaze(withTransparentRow(255, 2), w, h, { patchSize: 1 });
      for (let c = 0; c < 3; c++) expect(Math.abs(bake.atmosphere[c]! - A[c]!)).toBeLessThan(0.15);
      expect(bake.atmosphere[0]).toBeLessThan(0.95);
    });

    it('the bake ignores the RGB under alpha 0: transparent white and black rows give the same bake', () => {
      const white = bakeDehaze(withTransparentRow(255, 2), w, h);
      const black = bakeDehaze(withTransparentRow(0, 2), w, h);
      expect(white.atmosphere).toEqual(black.atmosphere);
      expect(Array.from(white.transmission)).toEqual(Array.from(black.transmission));
    });

    it('a transparent black region does not lower the dark channel or raise the transmission of its neighbours', () => {
      const black = withTransparentBlock(0);
      const white = withTransparentBlock(255);
      const Ash: [number, number, number] = [0.85, 0.85, 0.9];
      const darkB = darkChannel(black, w, h, 15, Ash);
      const want = bruteDark(black, w, h, 15, Ash);
      for (let i = 0; i < w * h; i++) expect(darkB[i]).toBeCloseTo(want[i]!, 5);
      // An opaque pixel right next to the block keeps a non-zero dark channel.
      expect(darkB[14 * w + 16]).toBeGreaterThan(0.2);
      const bakeB = bakeDehaze(black, w, h, { atmosphere: Ash });
      const bakeW = bakeDehaze(white, w, h, { atmosphere: Ash });
      expect(Array.from(bakeB.transmission)).toEqual(Array.from(bakeW.transmission));
    });
  });
});

describe('applyDehaze rejects a corrupt bake atmosphere', () => {
  it('throws for NaN, infinite and out-of-range atmosphere instead of silently zeroing a channel', () => {
    const w = 16;
    const src = new Uint8ClampedArray(w * w * 4);
    for (let i = 0; i < w * w; i++) src.set([(i % w) * 10, 80, 90, 255], i * 4);
    const bake = bakeDehaze(src, w, w);
    for (const bad of [
      [NaN, 0.5, 0.5],
      [0.5, Infinity, 0.5],
      [0.5, 0.5, -0.1],
      [1.2, 0.5, 0.5],
    ] as const) {
      expect(() => applyDehaze(src, { ...bake, atmosphere: bad }, 1)).toThrow(RangeError);
    }
    expect(() => applyDehaze(src, bake, 1)).not.toThrow();
  });
});

describe('applyDehaze rejects a malformed bake', () => {
  const px = () => Uint8ClampedArray.from([80, 100, 120, 255]);
  const bakeOf = (transmission: number[], atmosphere: readonly number[] = [0.5, 0.5, 0.5]): DehazeBake => ({
    width: transmission.length,
    height: 1,
    transmission: Float32Array.from(transmission),
    atmosphere: atmosphere as Rgb,
  });

  it.each([NaN, Infinity, -Infinity, -0.01, 1.01, 2])('throws for transmission %s at a non-zero strength', (t) => {
    expect(() => applyDehaze(px(), bakeOf([t]), 1)).toThrow(RangeError);
    expect(() => applyDehaze(px(), bakeOf([t]), 0.01)).toThrow(/transmission/);
  });

  it('finds an invalid transmission in the last pixel and leaves the inputs alone', () => {
    const rgba = Uint8ClampedArray.from([80, 100, 120, 255, 10, 20, 30, 0, 200, 210, 220, 9]);
    const before = Array.from(rgba);
    const bake = bakeOf([0.5, 1, NaN]);
    expect(() => applyDehaze(rgba, bake, 1)).toThrow(/transmission\[2\]/);
    expect(Array.from(rgba)).toEqual(before);
    expect(Array.from(bake.transmission)).toEqual([0.5, 1, NaN]);
  });

  it.each([[[]], [[0.5, 0.5]], [[0.5, 0.5, 0.5, 0.5]]])('throws for atmosphere %j at every strength', (atmosphere) => {
    for (const s of [1, 0, -1]) expect(() => applyDehaze(px(), bakeOf([1], atmosphere), s)).toThrow(/atmosphere/);
  });

  it('zero and negative strength never read the transmission and copy hidden RGB exactly', () => {
    const rgba = Uint8ClampedArray.from([80, 100, 120, 255, 13, 77, 201, 0]);
    for (const s of [0, -0, -3]) {
      const out = applyDehaze(rgba, bakeOf([NaN, 2]), s);
      expect(out).not.toBe(rgba);
      expect(Array.from(out)).toEqual([80, 100, 120, 255, 13, 77, 201, 0]);
    }
  });

  it('accepts the inclusive bounds 0 and 1 for transmission', () => {
    const grey = Uint8ClampedArray.from([80, 100, 120, 255, 130, 130, 130, 40]);
    const a = 127.5;
    const floored = Math.round(a + (130 - a) / T_FLOOR);
    expect(Array.from(applyDehaze(grey, bakeOf([1, 0]), 1))).toEqual([
      80,
      100,
      120,
      255,
      floored,
      floored,
      floored,
      40,
    ]);
  });
});
