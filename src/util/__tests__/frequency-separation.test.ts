import { describe, expect, it, vi } from 'vitest';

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
  separableConvolve,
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

/** The pre-ring two-plane implementation, kept here as an independent Float64 bit-level oracle. */
const fullPlaneGaussianReference = (
  src: Float32Array,
  width: number,
  height: number,
  channels: number,
  kernel: Float64Array,
  edge: 'clamp' | 'mirror'
): Float64Array => {
  const taps = kernel.length;
  const centre = (taps - 1) >> 1;
  const stride = width * channels;
  const tmp = new Float64Array(src.length);
  const out = new Float64Array(src.length);
  const xs = new Int32Array(width * taps);
  for (let x = 0; x < width; x++) {
    for (let k = 0; k < taps; k++) xs[x * taps + k] = extendIndex(x + k - centre, width, edge);
  }
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < channels; c++) {
        let acc = 0;
        for (let k = 0; k < taps; k++) acc += kernel[k] * src[row + xs[x * taps + k] * channels + c];
        tmp[row + x * channels + c] = acc;
      }
    }
  }
  const ys = new Int32Array(height * taps);
  for (let y = 0; y < height; y++) {
    for (let k = 0; k < taps; k++) ys[y * taps + k] = extendIndex(y + k - centre, height, edge);
  }
  for (let y = 0; y < height; y++) {
    const o = y * stride;
    for (let k = 0; k < taps; k++) {
      const w = kernel[k];
      const s = ys[y * taps + k] * stride;
      for (let j = 0; j < stride; j++) out[o + j] += w * tmp[s + j];
    }
  }
  return out;
};

const capturePrivateGaussian64 = (
  img: FloatImage,
  sigma: number,
  opts: { edge?: 'clamp' | 'mirror'; truncate?: number }
) => {
  const allocations: Float64Array[] = [];
  const TrackedFloat64Array = new Proxy(Float64Array, {
    construct(target, args) {
      const value = Reflect.construct(target, args, target) as Float64Array;
      allocations.push(value);
      return value;
    },
  });
  vi.stubGlobal('Float64Array', TrackedFloat64Array);
  try {
    gaussianBlur(img, sigma, opts);
  } finally {
    vi.unstubAllGlobals();
  }
  return allocations;
};

const sameFloat64Bits = (actual: Float64Array, expected: Float64Array): boolean =>
  actual.length === expected.length &&
  Buffer.compare(
    Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength),
    Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength)
  ) === 0;

const sameTypedArrayBytes = (actual: ArrayBufferView, expected: ArrayBufferView): boolean =>
  actual.byteLength === expected.byteLength &&
  Buffer.compare(
    Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength),
    Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength)
  ) === 0;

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

describe('private Gaussian row ring', () => {
  it('matches the previous full-plane convolution bit for bit across row wrap and both edge modes', () => {
    const cases = [
      { width: 1, height: 8, channels: 4, sigma: 0.5, truncate: 1 },
      { width: 3, height: 9, channels: 1, sigma: 1, truncate: 2 },
      { width: 4, height: 13, channels: 3, sigma: 1.2, truncate: 1 },
      { width: 2, height: 3, channels: 1, sigma: 1, truncate: 2 },
      { width: 600, height: 600, channels: 3, sigma: 0, truncate: 1 },
      { width: 600, height: 600, channels: 3, sigma: 1, truncate: 1 },
    ];
    for (const [index, fixture] of cases.entries()) {
      const img = randomImage(fixture.width, fixture.height, fixture.channels, 700 + index, 10);
      const kernel = gaussianKernel(fixture.sigma, fixture.truncate);
      for (const edge of ['clamp', 'mirror'] as const) {
        const expected = fullPlaneGaussianReference(img.data, img.width, img.height, img.channels, kernel, edge);
        const allocations = capturePrivateGaussian64(img, fixture.sigma, { edge, truncate: fixture.truncate });
        const actual = allocations.filter((array) => array.length === img.data.length).at(-1);
        expect(actual, `missing Float64 output for fixture ${index}/${edge}`).toBeDefined();
        expect(sameFloat64Bits(actual!, expected), `Float64 bits differ for fixture ${index}/${edge}`).toBe(true);
      }
    }
  });

  it('keeps signed zero and nonfinite source values bit-identical to the full-plane reference', () => {
    const data = new Float32Array(600 * 600 * 3);
    data.fill(-0);
    data[2] = Number.NaN;
    data[5] = Number.POSITIVE_INFINITY;
    data[11] = Number.NEGATIVE_INFINITY;
    data[16] = 1.25;
    const img: FloatImage = { width: 600, height: 600, channels: 3, data };
    const sigma = 0.75;
    const truncate = 2;
    const kernel = gaussianKernel(sigma, truncate);
    const expected = fullPlaneGaussianReference(data, img.width, img.height, img.channels, kernel, 'mirror');
    const allocations = capturePrivateGaussian64(img, sigma, { edge: 'mirror', truncate });
    const actual = allocations.filter((array) => array.length === data.length).at(-1);
    expect(actual).toBeDefined();
    expect(sameFloat64Bits(actual!, expected)).toBe(true);
  });

  it('keeps the faster full plane for small images even when the kernel is short', () => {
    const img = randomImage(320, 240, 3, 812, 255);
    const allocations = capturePrivateGaussian64(img, 3, { truncate: 5 });
    expect(allocations.map((array) => array.length)).toEqual([31, img.data.length, img.data.length]);
  });

  it('uses a tap-bounded horizontal plane and preserves 31-tap output bits above the threshold', () => {
    const img = randomImage(600, 600, 3, 815, 255);
    const kernel = gaussianKernel(3, 5);
    const expected = fullPlaneGaussianReference(img.data, img.width, img.height, img.channels, kernel, 'clamp');
    const allocations = capturePrivateGaussian64(img, 3, { truncate: 5 });
    expect(allocations.map((array) => array.length)).toEqual([31, 31 * 600 * 3, img.data.length]);
    expect(sameFloat64Bits(allocations.at(-1)!, expected)).toBe(true);
  });

  it('keeps the full-plane path above the threshold when taps are at least the image height', () => {
    const img = randomImage(500_000, 2, 1, 813);
    const sigma = 1;
    const truncate = 1;
    const kernel = gaussianKernel(sigma, truncate);
    const expected = fullPlaneGaussianReference(img.data, img.width, img.height, img.channels, kernel, 'clamp');
    const allocations = capturePrivateGaussian64(img, sigma, { edge: 'clamp', truncate });
    const fullSize = allocations.filter((array) => array.length === img.data.length);
    expect(fullSize).toHaveLength(2);
    expect(sameFloat64Bits(fullSize.at(-1)!, expected)).toBe(true);
  });

  it('preserves float bands, recombination, and RGBA8 output against the full-plane oracle', () => {
    const width = 600;
    const height = 600;
    const sigma = 1;
    const truncate = 1;
    const edge = 'mirror' as const;
    const float = randomImage(width, height, 3, 814, 255);
    const kernel = gaussianKernel(sigma, truncate);
    const blurred = fullPlaneGaussianReference(float.data, width, height, 3, kernel, edge);
    const low = Float32Array.from(blurred);
    const high = new Float32Array(low.length);
    for (let i = 0; i < high.length; i++) high[i] = float.data[i] - low[i];

    const bands = separateFrequencies(float, { radius: sigma, truncate, edge });
    expect(sameTypedArrayBytes(bands.low, low)).toBe(true);
    expect(sameTypedArrayBytes(bands.high, high)).toBe(true);
    const recombined = recombineFrequencies(bands).data;
    const expectedRecombined = new Float32Array(low.length);
    for (let i = 0; i < expectedRecombined.length; i++) expectedRecombined[i] = low[i] + high[i];
    expect(sameTypedArrayBytes(recombined, expectedRecombined)).toBe(true);

    const rgba = new Uint8ClampedArray(width * height * 4);
    const rgb = new Float32Array(width * height * 3);
    for (let p = 0; p < width * height; p++) {
      rgba[p * 4] = (p * 19) % 256;
      rgba[p * 4 + 1] = (p * 37 + 11) % 256;
      rgba[p * 4 + 2] = (p * 53 + 7) % 256;
      rgba[p * 4 + 3] = (p * 29) % 256;
      rgb[p * 3] = rgba[p * 4];
      rgb[p * 3 + 1] = rgba[p * 4 + 1];
      rgb[p * 3 + 2] = rgba[p * 4 + 2];
    }
    const rgbaBlurred = fullPlaneGaussianReference(rgb, width, height, 3, kernel, edge);
    const expectedLow = new Uint8ClampedArray(width * height * 4);
    const residual = new Float32Array(width * height * 3);
    for (let p = 0; p < width * height; p++) {
      for (let c = 0; c < 3; c++) {
        expectedLow[p * 4 + c] = Math.round(rgbaBlurred[p * 3 + c]);
        residual[p * 3 + c] = rgba[p * 4 + c] - expectedLow[p * 4 + c];
      }
      expectedLow[p * 4 + 3] = rgba[p * 4 + 3];
    }
    const encoded = encodeSignedBand8(residual);
    const expectedHigh = new Uint8ClampedArray(width * height * 4);
    for (let p = 0; p < width * height; p++) {
      expectedHigh[p * 4] = encoded.data[p * 3];
      expectedHigh[p * 4 + 1] = encoded.data[p * 3 + 1];
      expectedHigh[p * 4 + 2] = encoded.data[p * 3 + 2];
      expectedHigh[p * 4 + 3] = rgba[p * 4 + 3];
    }
    const rgbaBands = separateRgba8(rgba, width, height, { radius: sigma, truncate, edge });
    expect(sameTypedArrayBytes(rgbaBands.low, expectedLow)).toBe(true);
    expect(sameTypedArrayBytes(rgbaBands.high, expectedHigh)).toBe(true);
    expect(rgbaBands.clipped).toBe(encoded.clipped);
    expect(rgbaBands.maxClipError).toBe(encoded.maxClipError);
  });

  it('does not change public arbitrary ArrayLike kernel read order', () => {
    const reads: number[] = [];
    const kernel = new Proxy([0.25, 0.5, 0.25], {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) reads.push(Number(property));
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    separableConvolve(new Float32Array([1, 2, 3, 4]), 2, 2, 1, kernel, 1, 'clamp');
    expect(reads).toEqual([...Array.from({ length: 4 }, () => [0, 1, 2]).flat(), ...[0, 1, 2, 0, 1, 2]]);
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

/** Independent 2-D Gaussian blur: the explicit double sum over the kernel, with the border rule applied per tap. */
const bruteBlur = (img: FloatImage, sigma: number, edge: 'clamp' | 'mirror', truncate?: number): Float64Array => {
  const k = gaussianKernel(sigma, truncate);
  const r = (k.length - 1) / 2;
  const out = new Float64Array(img.data.length);
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      for (let c = 0; c < img.channels; c++) {
        let acc = 0;
        for (let j = -r; j <= r; j++) {
          for (let i = -r; i <= r; i++) {
            const sx = extendIndex(x + i, img.width, edge);
            const sy = extendIndex(y + j, img.height, edge);
            acc += k[i + r] * k[j + r] * img.data[(sy * img.width + sx) * img.channels + c];
          }
        }
        out[(y * img.width + x) * img.channels + c] = acc;
      }
    }
  }
  return out;
};

describe('edge and truncate take effect through the separation entry points', () => {
  // A small image so that the border pixels are a large share of it, and a truncation (2 sigma) that discards a
  // visible part of the Gaussian. Reconstruction is border-agnostic, so only the bands themselves can show this.
  const img = randomImage(14, 11, 3, 91, 255);
  const sigma = 1.6;
  const cases = [
    { edge: 'clamp', truncate: 2 },
    { edge: 'mirror', truncate: 2 },
    { edge: 'clamp', truncate: 5 },
    { edge: 'mirror', truncate: 5 },
  ] as const;

  it('gaussianBlur matches the brute-force blur for every edge and truncate, and each option changes the result', () => {
    const results = new Map<string, Float32Array>();
    for (const { edge, truncate } of cases) {
      const out = gaussianBlur(img, sigma, { edge, truncate });
      expect(maxAbsDiff(out.data, bruteBlur(img, sigma, edge, truncate))).toBeLessThan(1e-3);
      results.set(`${edge}/${truncate}`, out.data);
    }
    // Float32 output of 0..255 data is exact to about 2e-5, so a difference of 0.1 is the option, not rounding.
    expect(maxAbsDiff(results.get('clamp/2')!, results.get('mirror/2')!)).toBeGreaterThan(0.1);
    expect(maxAbsDiff(results.get('clamp/2')!, results.get('clamp/5')!)).toBeGreaterThan(0.1);
    expect(maxAbsDiff(results.get('mirror/2')!, results.get('mirror/5')!)).toBeGreaterThan(0.1);
  });

  it('separateFrequencies blurs with the requested edge and truncate and records them', () => {
    for (const { edge, truncate } of cases) {
      const bands = separateFrequencies(img, { radius: sigma, edge, truncate });
      expect(bands.edge).toBe(edge);
      expect(bands.truncate).toBe(truncate);
      expect(maxAbsDiff(bands.low, bruteBlur(img, sigma, edge, truncate))).toBeLessThan(1e-3);
      for (let i = 0; i < img.data.length; i++) expect(bands.high[i]).toBe(Math.fround(img.data[i] - bands.low[i]));
    }
    const defaults = separateFrequencies(img, { radius: sigma });
    expect(defaults.edge).toBe('clamp');
    expect(defaults.truncate).toBe(5);
    expect(maxAbsDiff(defaults.low, bruteBlur(img, sigma, 'clamp'))).toBeLessThan(1e-3);
  });

  it('separateRgba8 rounds the same blur for every edge and truncate and records them', () => {
    const rgba = new Uint8ClampedArray(img.width * img.height * 4);
    for (let p = 0; p < img.width * img.height; p++) {
      for (let c = 0; c < 3; c++) rgba[p * 4 + c] = img.data[p * 3 + c];
      rgba[p * 4 + 3] = 255;
    }
    const rgb = { ...img, data: Float32Array.from(rgba.filter((_, i) => i % 4 !== 3)) };
    const lows: string[] = [];
    for (const { edge, truncate } of cases) {
      const bands = separateRgba8(rgba, img.width, img.height, { radius: sigma, edge, truncate });
      expect(bands.edge).toBe(edge);
      expect(bands.truncate).toBe(truncate);
      const expected = bruteBlur(rgb, sigma, edge, truncate);
      for (let p = 0; p < img.width * img.height; p++) {
        for (let c = 0; c < 3; c++) expect(bands.low[p * 4 + c]).toBe(Math.round(expected[p * 3 + c]));
      }
      lows.push(Array.from(bands.low).join(','));
    }
    expect(new Set(lows).size).toBe(cases.length);
  });

  it('the dependency halo follows truncate: gaussianHalo(sigma, truncate) pixels and not one more', () => {
    const size = 61;
    const base = randomImage(size, size, 1, 14);
    const radius = 1.5;
    for (const truncate of [1.5, 3]) {
      const halo = gaussianHalo(radius, truncate);
      expect(halo).toBe(Math.max(1, Math.ceil(truncate * radius)));
      const a = separateFrequencies(base, { radius, truncate }).low[30 * size + 30];
      const poke = (dx: number): number => {
        const poked = { ...base, data: Float32Array.from(base.data) };
        poked.data[30 * size + 30 + dx] += 10;
        return separateFrequencies(poked, { radius, truncate }).low[30 * size + 30];
      };
      expect(poke(halo + 1)).toBe(a);
      expect(poke(halo)).not.toBe(a);
    }
  });
});

describe('band edits on the RGBA8 low band', () => {
  it('applies edits.low to a copy, and takes alpha from the edited low band', () => {
    const w = 6;
    const src = new Uint8ClampedArray(w * w * 4);
    for (let p = 0; p < w * w; p++) src.set([40 + p, 90, 200 - p, 255], p * 4);
    const bands = separateRgba8(src, w, w, { radius: 1.2 });
    const storedLow = Array.from(bands.low);
    const edited = recombineRgba8(bands, {
      low: (b) => {
        for (let p = 0; p < w * w; p++) b.set([100, 100, 100, 7], p * 4);
      },
    });
    for (let p = 0; p < w * w; p++) {
      for (let c = 0; c < 3; c++) {
        expect(edited[p * 4 + c]).toBe(Math.max(0, Math.min(255, 100 + bands.high[p * 4 + c] - 128)));
      }
      expect(edited[p * 4 + 3]).toBe(7);
    }
    expect(Array.from(bands.low)).toEqual(storedLow);
    // A returned replacement works too, and a wrong-length one is refused.
    const replaced = recombineRgba8(bands, { low: (b) => new Uint8ClampedArray(b.length).fill(128) });
    for (let p = 0; p < w * w; p++) expect(replaced[p * 4]).toBe(Math.max(0, Math.min(255, bands.high[p * 4])));
    expect(() => recombineRgba8(bands, { low: () => new Uint8ClampedArray(3) })).toThrow(RangeError);
  });
});

describe('non-finite samples in the signed 8-bit encoding', () => {
  it('counts NaN as clipped (stored as a zero residual, error Infinity) instead of losing it silently', () => {
    const enc = encodeSignedBand8([NaN]);
    expect(enc.clipped).toBe(1);
    expect(enc.maxClipError).toBe(Infinity);
    expect(Array.from(enc.data)).toEqual([128]);
    expect(Array.from(decodeSignedBand8(enc.data))).toEqual([0]);
  });

  it('counts every kind of lost sample exactly once: NaN, both infinities and the rounded-out-of-range edge', () => {
    const enc = encodeSignedBand8([NaN, 1, Infinity, -Infinity, 127.5, -128.5]);
    expect(Array.from(enc.data)).toEqual([128, 129, 255, 0, 255, 0]);
    expect(enc.clipped).toBe(4); // NaN, +Infinity, -Infinity and 127.5 (rounds to 128); -128.5 rounds to -128 and fits
    expect(enc.maxClipError).toBe(Infinity);
    const finite = encodeSignedBand8([127.5, -128.5, 130]);
    expect(finite.clipped).toBe(2);
    expect(finite.maxClipError).toBeCloseTo(3, 6);
  });

  it('separateRgba8 reports a NaN source sample in `clipped`', () => {
    const w = 8;
    const src: number[] = new Array<number>(w * w * 4).fill(100);
    for (let p = 0; p < w * w; p++) src[p * 4 + 3] = 255;
    expect(separateRgba8(src, w, w, { radius: 1 }).clipped).toBe(0);
    src[(3 * w + 3) * 4 + 1] = NaN;
    const bands = separateRgba8(src, w, w, { radius: 1 });
    expect(bands.clipped).toBeGreaterThan(0);
    expect(bands.maxClipError).toBe(Infinity);
  });
});
