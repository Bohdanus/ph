import { describe, expect, it } from 'vitest';

import {
  decodeSignedBand8,
  encodeSignedBand8,
  extendIndex,
  gaussianBlur,
  gaussianHalo,
  gaussianKernel,
  gaussianKernelTailMass,
  recombineFrequencies,
  recombineRgba8,
  separateFrequencies,
  separateRgba8,
  type FloatImage,
} from '../frequency-separation.ts';

/** mulberry32: small seeded PRNG so every fixture is reproducible. */
const rng = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const randomImage = (width: number, height: number, channels: number, seed: number, scale = 1): FloatImage => {
  const r = rng(seed);
  const data = new Float32Array(width * height * channels);
  for (let i = 0; i < data.length; i++) data[i] = r() * scale;
  return { width, height, channels, data };
};

const maxAbsDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  expect(a.length).toBe(b.length);
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
};

describe('gaussianKernel', () => {
  it('is normalised, symmetric and sized by the halo', () => {
    for (const sigma of [0.3, 1, 2.5, 7]) {
      const k = gaussianKernel(sigma);
      const halo = gaussianHalo(sigma);
      expect(k.length).toBe(2 * halo + 1);
      expect(Array.from(k).reduce((s, v) => s + v, 0)).toBeCloseTo(1, 14);
      for (let i = 0; i < k.length; i++) expect(k[i]).toBe(k[k.length - 1 - i]);
    }
  });

  it('sigma 0 is the identity kernel with no halo', () => {
    expect(Array.from(gaussianKernel(0))).toEqual([1]);
    expect(gaussianHalo(0)).toBe(0);
  });

  it('reports the truncated tail mass, which shrinks as truncate grows', () => {
    const coarse = gaussianKernelTailMass(3, 2);
    const fine = gaussianKernelTailMass(3, 4);
    const def = gaussianKernelTailMass(3);
    expect(coarse).toBeGreaterThan(0.01);
    expect(fine).toBeLessThan(2e-4);
    expect(def).toBeLessThan(2e-6);
    expect(def).toBeLessThan(fine);
  });

  it('matches the continuous Gaussian for an impulse', () => {
    const size = 41;
    const data = new Float32Array(size * size);
    data[20 * size + 20] = 1;
    const sigma = 2;
    const out = gaussianBlur({ width: size, height: size, channels: 1, data }, sigma);
    for (const [dx, dy] of [
      [0, 0],
      [1, 0],
      [2, 3],
      [5, 5],
    ]) {
      const expected = Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma)) / (2 * Math.PI * sigma * sigma);
      expect(Math.abs(out.data[(20 + dy) * size + 20 + dx] - expected)).toBeLessThan(2e-6);
    }
  });

  it('rejects invalid radii', () => {
    expect(() => gaussianKernel(-1)).toThrow(RangeError);
    expect(() => gaussianKernel(Number.NaN)).toThrow(RangeError);
    expect(() => gaussianKernel(1, 0)).toThrow(RangeError);
  });
});

describe('extendIndex', () => {
  it('clamps and mirrors for arbitrarily far indices', () => {
    expect([-3, -1, 0, 4, 5, 9].map((i) => extendIndex(i, 5, 'clamp'))).toEqual([0, 0, 0, 4, 4, 4]);
    expect([-3, -1, 0, 4, 5, 6, 9, 10, 11].map((i) => extendIndex(i, 5, 'mirror'))).toEqual([
      2, 0, 0, 4, 4, 3, 0, 0, 1,
    ]);
    expect(extendIndex(-7, 1, 'mirror')).toBe(0);
  });
});

describe('gaussianBlur', () => {
  it('equals a brute-force 2-D convolution under both edge modes', () => {
    const img = randomImage(13, 9, 2, 5);
    const sigma = 1.7;
    const k = gaussianKernel(sigma);
    const r = (k.length - 1) / 2;
    for (const edge of ['clamp', 'mirror'] as const) {
      const out = gaussianBlur(img, sigma, { edge });
      for (let y = 0; y < img.height; y++) {
        for (let x = 0; x < img.width; x++) {
          for (let c = 0; c < 2; c++) {
            let acc = 0;
            for (let j = -r; j <= r; j++) {
              for (let i = -r; i <= r; i++) {
                const sx = extendIndex(x + i, img.width, edge);
                const sy = extendIndex(y + j, img.height, edge);
                acc += k[i + r] * k[j + r] * img.data[(sy * img.width + sx) * 2 + c];
              }
            }
            expect(Math.abs(out.data[(y * img.width + x) * 2 + c] - acc)).toBeLessThan(1e-6);
          }
        }
      }
    }
  });

  it('has a dependency halo of exactly gaussianHalo(sigma)', () => {
    const size = 61;
    const base = randomImage(size, size, 1, 9);
    const sigma = 1.5;
    const halo = gaussianHalo(sigma);
    const a = gaussianBlur(base, sigma);
    const poked = { ...base, data: Float32Array.from(base.data) };
    poked.data[30 * size + (30 + halo + 1)] += 10;
    const b = gaussianBlur(poked, sigma);
    expect(b.data[30 * size + 30]).toBe(a.data[30 * size + 30]);
    poked.data[30 * size + (30 + halo + 1)] = base.data[30 * size + (30 + halo + 1)];
    poked.data[30 * size + (30 + halo)] += 10;
    expect(gaussianBlur(poked, sigma).data[30 * size + 30]).not.toBe(a.data[30 * size + 30]);
  });

  it('is deterministic', () => {
    const img = randomImage(20, 20, 3, 77);
    expect(maxAbsDiff(gaussianBlur(img, 2.2).data, gaussianBlur(img, 2.2).data)).toBe(0);
  });
});

describe('separateFrequencies / recombineFrequencies (float)', () => {
  it('reconstructs the source to 1e-6 for several radii, channel counts and edge modes', () => {
    let worst = 0;
    for (const edge of ['clamp', 'mirror'] as const) {
      for (const radius of [0, 0.5, 1, 3.3, 12]) {
        for (const channels of [1, 3, 4]) {
          const img = randomImage(31, 23, channels, 100 + channels);
          const bands = separateFrequencies(img, { radius, edge });
          const back = recombineFrequencies(bands);
          worst = Math.max(worst, maxAbsDiff(back.data, img.data));
        }
      }
    }
    expect(worst).toBeLessThan(1e-6);
  });

  it('reconstructs 0..255 data to a relative 1e-6 and keeps negative detail in high', () => {
    const img = randomImage(40, 40, 3, 4, 255);
    const bands = separateFrequencies(img, { radius: 2 });
    expect(maxAbsDiff(recombineFrequencies(bands).data, img.data)).toBeLessThan(255e-6);
    let negative = 0;
    for (const v of bands.high) if (v < 0) negative++;
    expect(negative).toBeGreaterThan(bands.high.length / 4);
  });

  it('maps a constant image to low = constant and high = 0', () => {
    const data = new Float32Array(16 * 12 * 3).fill(0.3);
    const bands = separateFrequencies({ width: 16, height: 12, channels: 3, data }, { radius: 4 });
    expect(maxAbsDiff(bands.low, data)).toBeLessThan(1e-7);
    for (const v of bands.high) expect(Math.abs(v)).toBeLessThan(1e-7);
  });

  it('radius 0 gives low = source and high = 0', () => {
    const img = randomImage(9, 9, 1, 3);
    const bands = separateFrequencies(img, { radius: 0 });
    expect(maxAbsDiff(bands.low, img.data)).toBe(0);
    expect(maxAbsDiff(bands.high, new Float32Array(81))).toBe(0);
  });

  it('puts a smooth ramp in low and a one-pixel line in high', () => {
    const w = 64;
    const data = new Float32Array(w * w);
    for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) data[y * w + x] = x / w + (x === 32 ? 0.5 : 0);
    const bands = separateFrequencies({ width: w, height: w, channels: 1, data }, { radius: 3 });
    expect(bands.high[10 * w + 32]).toBeGreaterThan(0.4);
    expect(Math.abs(bands.high[10 * w + 10])).toBeLessThan(1e-3);
  });

  it('applies per-band edits to copies and never mutates the stored bands', () => {
    const img = randomImage(15, 15, 1, 8);
    const bands = separateFrequencies(img, { radius: 2 });
    const highBefore = Float32Array.from(bands.high);
    const lowBefore = Float32Array.from(bands.low);

    const dropped = recombineFrequencies(bands, { high: (b) => b.fill(0) });
    expect(maxAbsDiff(dropped.data, bands.low)).toBe(0);

    const boosted = recombineFrequencies(bands, {
      high: (b) => {
        for (let i = 0; i < b.length; i++) b[i] *= 2;
      },
    });
    for (let i = 0; i < boosted.data.length; i++) {
      expect(Math.abs(boosted.data[i] - (bands.low[i] + 2 * bands.high[i]))).toBeLessThan(1e-6);
    }

    const replaced = recombineFrequencies(bands, { low: (b) => new Float32Array(b.length).fill(0.5) });
    for (let i = 0; i < replaced.data.length; i++)
      expect(Math.abs(replaced.data[i] - (0.5 + bands.high[i]))).toBeLessThan(1e-6);

    expect(maxAbsDiff(bands.high, highBefore)).toBe(0);
    expect(maxAbsDiff(bands.low, lowBefore)).toBe(0);
    expect(() => recombineFrequencies(bands, { low: () => new Float32Array(3) })).toThrow(RangeError);
  });
});

describe('signed 8-bit band encoding', () => {
  it('round-trips integers in [-128, 127] exactly', () => {
    const band = new Float32Array(256);
    for (let i = 0; i < 256; i++) band[i] = i - 128;
    const enc = encodeSignedBand8(band);
    expect(enc.clipped).toBe(0);
    expect(Array.from(enc.data)).toEqual(Array.from({ length: 256 }, (_, i) => i));
    expect(maxAbsDiff(decodeSignedBand8(enc.data), band)).toBe(0);
  });

  it('rounds fractional values (<= 0.5 loss) and reports clipping loss', () => {
    const band = Float32Array.from([-0.4, 0.4, 3.6, -3.6, 127.4, 130, -128.2, -200]);
    const enc = encodeSignedBand8(band);
    const dec = decodeSignedBand8(enc.data);
    expect(Array.from(dec)).toEqual([0, 0, 4, -4, 127, 127, -128, -128]);
    expect(enc.clipped).toBe(2);
    expect(enc.maxClipError).toBeCloseTo(72, 5);
    for (const i of [0, 1, 2, 3, 4, 6]) expect(Math.abs(dec[i] - band[i])).toBeLessThanOrEqual(0.5);
  });
});

describe('RGBA8 separation', () => {
  const grain = (width: number, height: number, amplitude: number, seed: number): Uint8ClampedArray => {
    const r = rng(seed);
    const out = new Uint8ClampedArray(width * height * 4);
    for (let p = 0; p < width * height; p++) {
      for (let c = 0; c < 3; c++) out[p * 4 + c] = 128 + Math.round((r() - 0.5) * 2 * amplitude);
      out[p * 4 + 3] = Math.floor(r() * 256);
    }
    return out;
  };

  it('is byte-exact when nothing clips, and preserves alpha in both bands', () => {
    const src = grain(33, 21, 40, 12);
    for (const radius of [1, 2.5, 6]) {
      const bands = separateRgba8(src, 33, 21, { radius });
      expect(bands.clipped).toBe(0);
      expect(Array.from(recombineRgba8(bands))).toEqual(Array.from(src));
      for (let p = 0; p < 33 * 21; p++) {
        expect(bands.low[p * 4 + 3]).toBe(src[p * 4 + 3]);
        expect(bands.high[p * 4 + 3]).toBe(src[p * 4 + 3]);
      }
    }
  });

  it('is byte-exact wherever the residual fits and loses exactly the excess where it does not', () => {
    const w = 24;
    const h = 24;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = (x + y) % 2 === 0 ? 255 : 0; // hard checkerboard: residual about +-128 or more
        src.set([v, v, v, 255], (y * w + x) * 4);
      }
    }
    const bands = separateRgba8(src, w, h, { radius: 1 });
    expect(bands.clipped).toBeGreaterThan(0);
    const back = recombineRgba8(bands);
    let clippedSeen = 0;
    for (let p = 0; p < w * h; p++) {
      for (let c = 0; c < 3; c++) {
        const i = p * 4 + c;
        const residual = src[i] - bands.low[i];
        if (residual >= -128 && residual <= 127) {
          expect(back[i]).toBe(src[i]);
        } else {
          clippedSeen++;
          const kept = Math.max(-128, Math.min(127, residual));
          expect(back[i]).toBe(bands.low[i] + kept);
          expect(Math.abs(back[i] - src[i])).toBe(Math.abs(residual - kept));
        }
      }
    }
    expect(clippedSeen).toBe(bands.clipped);
    expect(bands.maxClipError).toBeGreaterThan(0);
  });

  it('maps a flat colour to itself with a neutral (128) high band', () => {
    const src = new Uint8ClampedArray(10 * 10 * 4);
    for (let p = 0; p < 100; p++) src.set([10, 200, 77, 255], p * 4);
    const bands = separateRgba8(src, 10, 10, { radius: 3 });
    for (let p = 0; p < 100; p++) {
      expect(Array.from(bands.low.slice(p * 4, p * 4 + 3))).toEqual([10, 200, 77]);
      expect(Array.from(bands.high.slice(p * 4, p * 4 + 3))).toEqual([128, 128, 128]);
    }
    expect(Array.from(recombineRgba8(bands))).toEqual(Array.from(src));
  });

  it('supports band edits on copies', () => {
    const src = grain(12, 12, 30, 21);
    const bands = separateRgba8(src, 12, 12, { radius: 2 });
    const smoothed = recombineRgba8(bands, { high: (b) => b.fill(128) });
    for (let p = 0; p < 144; p++) {
      for (let c = 0; c < 3; c++) expect(smoothed[p * 4 + c]).toBe(bands.low[p * 4 + c]);
    }
    expect(Array.from(recombineRgba8(bands))).toEqual(Array.from(src));
  });

  it('rejects mismatched buffers', () => {
    expect(() => separateRgba8(new Uint8ClampedArray(10), 2, 2, { radius: 1 })).toThrow(RangeError);
  });
});
