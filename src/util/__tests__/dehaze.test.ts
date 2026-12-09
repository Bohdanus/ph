import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PATCH_SIZE,
  MIN_ATMOSPHERE,
  T_FLOOR,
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

describe('darkChannel', () => {
  it('matches a brute-force patch minimum, including clamped borders', () => {
    const w = 23;
    const h = 17;
    const img = scene(w, h, 7);
    const A: [number, number, number] = [0.9, 0.8, 0.7];
    const got = darkChannel(img, w, h, 5, A);
    const rad = 2;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let m = Infinity;
        for (let yy = Math.max(0, y - rad); yy <= Math.min(h - 1, y + rad); yy++) {
          for (let xx = Math.max(0, x - rad); xx <= Math.min(w - 1, x + rad); xx++) {
            const o = (yy * w + xx) * 4;
            m = Math.min(m, img[o]! / 255 / A[0], img[o + 1]! / 255 / A[1], img[o + 2]! / 255 / A[2]);
          }
        }
        expect(got[y * w + x]).toBeCloseTo(m, 5);
      }
    }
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
  });

  it('survives a zero atmosphere channel without producing Infinity', () => {
    const img = scene(6, 6);
    const dark = darkChannel(img, 6, 6, 3, [0, 0, 0]);
    expect(dark.every(Number.isFinite)).toBe(true);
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

  it('never returns a channel below MIN_ATMOSPHERE', () => {
    const img = new Uint8ClampedArray(4 * 4 * 4); // all black, alpha 0
    const est = estimateAtmosphere(img, new Float32Array(16));
    for (const v of est) expect(v).toBeGreaterThanOrEqual(MIN_ATMOSPHERE);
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

  it('rejects a guide that does not match the size', () => {
    expect(() => guidedFilter(new Float32Array(3), new Float32Array(4), 2, 2)).toThrow(RangeError);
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

  it('bake once: applying twice from one bake equals two independent bakes', () => {
    const bake = bakeDehaze(hazy, w, h);
    const again = bakeDehaze(hazy, w, h);
    expect(Array.from(applyDehaze(hazy, bake, 0.6))).toEqual(Array.from(applyDehaze(hazy, again, 0.6)));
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

    it('output stays inside 0..255', () => {
      expect(applyDehaze(flat, bake, 1).every((v) => v >= 0 && v <= 255)).toBe(true);
    });
  });

  it('an atmosphere override is used verbatim (floored) so tiles can share one A', () => {
    const bake = bakeDehaze(hazy, w, h, { atmosphere: [0.9, 0.9, 0.9] });
    expect(Array.from(bake.atmosphere)).toEqual([0.9, 0.9, 0.9]);
    const zero = bakeDehaze(hazy, w, h, { atmosphere: [0, 0, 0] });
    for (const v of zero.atmosphere) expect(v).toBe(MIN_ATMOSPHERE);
  });

  it('uses the documented defaults: 15x15 patch', () => {
    expect(DEFAULT_PATCH_SIZE).toBe(15);
  });

  it('validates options and sizes', () => {
    expect(() => bakeDehaze(hazy, w, h, { omega: 1.5 })).toThrow(RangeError);
    expect(() => bakeDehaze(hazy, w, h, { guidedEpsilon: 0 })).toThrow(RangeError);
    expect(() => bakeDehaze(hazy, w, h, { atmosphere: [2, 0, 0] })).toThrow(RangeError);
    expect(() => bakeDehaze(hazy, w, h, { atmosphere: [0.5, 0.5] as unknown as [number, number, number] })).toThrow(
      RangeError
    );
    expect(() => bakeDehaze(hazy, w, h, { maxPixels: 10 })).toThrow(RangeError);
    expect(() => bakeDehaze(new Uint8ClampedArray(0), 0, 0)).toThrow(RangeError);
    expect(() => bakeDehaze(hazy, w + 1, h)).toThrow(RangeError);
  });

  it('applyDehaze rejects pixels that do not match the bake size', () => {
    const bake = bakeDehaze(hazy, w, h);
    expect(() => applyDehaze(new Uint8ClampedArray(16), bake, 1)).toThrow(RangeError);
  });

  it('handles a 1x1 image', () => {
    const px = Uint8ClampedArray.from([120, 130, 140, 255]);
    const bake = bakeDehaze(px, 1, 1);
    const out = applyDehaze(px, bake, 1);
    expect(out[3]).toBe(255);
    expect(out.every(Number.isFinite)).toBe(true);
  });
});
