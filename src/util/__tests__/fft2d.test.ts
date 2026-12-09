import { describe, expect, it } from 'vitest';

import { convolve2d } from '../convolve2d.ts';
import {
  MAX_FFT_POINTS,
  OperationAbortedError,
  assertFftSize,
  circularConvolve2d,
  embedPsfCircular,
  fft1d,
  fft2d,
  getFft1dPlan,
  isPowerOfTwo,
  nextPowerOfTwo,
  psfToOtf,
} from '../fft2d.ts';
import type { FloatImage } from '../frequency-separation.ts';
import { gaussianPsf, identityPsf, normalizePsf, psfOrigin, type Psf } from '../psf.ts';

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

const randomComplex = (n: number, seed: number): { re: Float64Array; im: Float64Array } => {
  const r = rng(seed);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    re[i] = r() * 2 - 1;
    im[i] = r() * 2 - 1;
  }
  return { re, im };
};

const randomImage = (width: number, height: number, channels: number, seed: number): FloatImage => {
  const r = rng(seed);
  const data = new Float32Array(width * height * channels);
  for (let i = 0; i < data.length; i++) data[i] = r();
  return { width, height, channels, data };
};

const randomPsf = (width: number, height: number, seed: number): Psf => {
  const r = rng(seed);
  return normalizePsf(
    width,
    height,
    Array.from({ length: width * height }, () => r() + 0.01)
  );
};

const maxAbsDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  expect(a.length).toBe(b.length);
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
};

const naiveDft1d = (re: Float64Array, im: Float64Array, sign: number): { re: Float64Array; im: Float64Array } => {
  const n = re.length;
  const or = new Float64Array(n);
  const oi = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    for (let j = 0; j < n; j++) {
      const a = (sign * 2 * Math.PI * ((k * j) % n)) / n;
      or[k] += re[j] * Math.cos(a) - im[j] * Math.sin(a);
      oi[k] += re[j] * Math.sin(a) + im[j] * Math.cos(a);
    }
  }
  return { re: or, im: oi };
};

const naiveDft2d = (
  re: Float64Array,
  im: Float64Array,
  w: number,
  h: number
): { re: Float64Array; im: Float64Array } => {
  const or = new Float64Array(w * h);
  const oi = new Float64Array(w * h);
  for (let v = 0; v < h; v++) {
    for (let u = 0; u < w; u++) {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const a = -2 * Math.PI * ((u * x) / w + (v * y) / h);
          const c = Math.cos(a);
          const s = Math.sin(a);
          or[v * w + u] += re[y * w + x] * c - im[y * w + x] * s;
          oi[v * w + u] += re[y * w + x] * s + im[y * w + x] * c;
        }
      }
    }
  }
  return { re: or, im: oi };
};

describe('helpers', () => {
  it('isPowerOfTwo / nextPowerOfTwo', () => {
    expect([1, 2, 3, 4, 6, 8, 1023, 1024].map(isPowerOfTwo)).toEqual([
      true,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
    ]);
    expect([1, 2, 3, 5, 64, 65, 1000].map(nextPowerOfTwo)).toEqual([1, 2, 4, 8, 64, 128, 1024]);
    expect(() => nextPowerOfTwo(0)).toThrow(RangeError);
    expect(() => nextPowerOfTwo(2.5)).toThrow(RangeError);
  });

  it('uses radix-2 for powers of two and Bluestein otherwise, caching plans', () => {
    expect(getFft1dPlan(16).radix2).toBe(true);
    expect(getFft1dPlan(15).radix2).toBe(false);
    expect(getFft1dPlan(15)).toBe(getFft1dPlan(15));
  });
});

describe('fft1d', () => {
  it('matches a naive DFT for power-of-two, odd, prime and composite lengths (both directions, unnormalised)', () => {
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 15, 16, 17, 31, 33, 64, 100]) {
      const { re, im } = randomComplex(n, n);
      const fwd = naiveDft1d(re, im, -1);
      const a = { re: new Float64Array(re), im: new Float64Array(im) };
      fft1d(a.re, a.im, false);
      expect(maxAbsDiff(a.re, fwd.re)).toBeLessThan(1e-10);
      expect(maxAbsDiff(a.im, fwd.im)).toBeLessThan(1e-10);
      const inv = naiveDft1d(re, im, +1);
      const b = { re: new Float64Array(re), im: new Float64Array(im) };
      fft1d(b.re, b.im, true);
      expect(maxAbsDiff(b.re, inv.re)).toBeLessThan(1e-10);
      expect(maxAbsDiff(b.im, inv.im)).toBeLessThan(1e-10);
    }
  });

  it('has no 1/N inside the 1-D plan: inverse(forward(x)) == N * x', () => {
    const n = 12;
    const { re, im } = randomComplex(n, 5);
    const a = { re: new Float64Array(re), im: new Float64Array(im) };
    fft1d(a.re, a.im, false);
    fft1d(a.re, a.im, true);
    for (let i = 0; i < n; i++) expect(a.re[i]).toBeCloseTo(n * re[i], 10);
  });

  it('Bluestein stays accurate on a large prime length', () => {
    const n = 1009;
    const { re, im } = randomComplex(n, 9);
    const a = { re: new Float64Array(re), im: new Float64Array(im) };
    fft1d(a.re, a.im, false);
    fft1d(a.re, a.im, true);
    for (let i = 0; i < n; i++) {
      a.re[i] /= n;
      a.im[i] /= n;
    }
    expect(maxAbsDiff(a.re, re)).toBeLessThan(1e-12);
    expect(maxAbsDiff(a.im, im)).toBeLessThan(1e-12);
  });

  it('rejects mismatched buffers', () => {
    expect(() => fft1d(new Float64Array(4), new Float64Array(3))).toThrow(RangeError);
  });
});

describe('fft2d', () => {
  it('matches a naive 2-D DFT on non-square, odd and even sizes', () => {
    for (const [w, h] of [
      [1, 1],
      [4, 4],
      [3, 5],
      [6, 4],
      [7, 2],
      [5, 1],
    ] as const) {
      const { re, im } = randomComplex(w * h, w * 31 + h);
      const ref = naiveDft2d(re, im, w, h);
      const a = { re: new Float64Array(re), im: new Float64Array(im) };
      fft2d(a.re, a.im, w, h);
      expect(maxAbsDiff(a.re, ref.re)).toBeLessThan(1e-10);
      expect(maxAbsDiff(a.im, ref.im)).toBeLessThan(1e-10);
    }
  });

  it('forward is unnormalised: DC bin is the plain sum', () => {
    const { re, im } = randomComplex(35, 3);
    let sr = 0;
    let si = 0;
    for (let i = 0; i < 35; i++) {
      sr += re[i];
      si += im[i];
    }
    fft2d(re, im, 7, 5);
    expect(re[0]).toBeCloseTo(sr, 10);
    expect(im[0]).toBeCloseTo(si, 10);
  });

  it('inverse carries exactly one 1/(W*H): round trip is the identity', () => {
    for (const [w, h] of [
      [8, 8],
      [7, 5],
      [16, 3],
      [1, 9],
      [10, 6],
      [32, 17],
    ] as const) {
      const { re, im } = randomComplex(w * h, w + 100 * h);
      const a = { re: new Float64Array(re), im: new Float64Array(im) };
      fft2d(a.re, a.im, w, h);
      fft2d(a.re, a.im, w, h, { inverse: true });
      expect(maxAbsDiff(a.re, re)).toBeLessThan(1e-12);
      expect(maxAbsDiff(a.im, im)).toBeLessThan(1e-12);
    }
  });

  it('satisfies Parseval with the stated scaling and maps an impulse to a flat spectrum', () => {
    const w = 6;
    const h = 5;
    const { re, im } = randomComplex(w * h, 77);
    let energy = 0;
    for (let i = 0; i < w * h; i++) energy += re[i] ** 2 + im[i] ** 2;
    fft2d(re, im, w, h);
    let spec = 0;
    for (let i = 0; i < w * h; i++) spec += re[i] ** 2 + im[i] ** 2;
    expect(spec / (w * h)).toBeCloseTo(energy, 9);

    const ir = new Float64Array(w * h);
    ir[0] = 1;
    const ii = new Float64Array(w * h);
    fft2d(ir, ii, w, h);
    for (let i = 0; i < w * h; i++) {
      expect(ir[i]).toBeCloseTo(1, 12);
      expect(ii[i]).toBeCloseTo(0, 12);
    }
  });

  it('transforms a real signal to a Hermitian spectrum', () => {
    const w = 7;
    const h = 6;
    const re = Float64Array.from({ length: w * h }, (_, i) => Math.sin(i * 1.3) + 0.2 * i);
    const im = new Float64Array(w * h);
    fft2d(re, im, w, h);
    for (let v = 0; v < h; v++) {
      for (let u = 0; u < w; u++) {
        const cu = (w - u) % w;
        const cv = (h - v) % h;
        expect(re[v * w + u]).toBeCloseTo(re[cv * w + cu], 9);
        expect(im[v * w + u]).toBeCloseTo(-im[cv * w + cu], 9);
      }
    }
  });

  it('rejects bad sizes and buffers before doing work', () => {
    expect(() => fft2d(new Float64Array(5), new Float64Array(5), 2, 3)).toThrow(RangeError);
    expect(() => fft2d(new Float64Array(0), new Float64Array(0), 0, 3)).toThrow(RangeError);
    expect(() => fft2d(new Float64Array(0), new Float64Array(0), 1.5, 2)).toThrow(RangeError);
    expect(() => assertFftSize(1 << 14, 1 << 14)).toThrow(/limit/);
    expect(() => assertFftSize(MAX_FFT_POINTS, 1)).not.toThrow();
  });

  it('aborts via AbortSignal, before the first line and mid-transform', () => {
    const ac = new AbortController();
    ac.abort();
    expect(() => fft2d(new Float64Array(16), new Float64Array(16), 4, 4, { signal: ac.signal })).toThrow(
      OperationAbortedError
    );
    let polls = 0;
    const flaky = {
      get aborted() {
        return ++polls > 5;
      },
    } as AbortSignal;
    expect(() => fft2d(new Float64Array(64), new Float64Array(64), 8, 8, { signal: flaky })).toThrow(
      OperationAbortedError
    );
    expect(polls).toBeGreaterThan(5);
    expect(polls).toBeLessThan(10);
  });
});

describe('embedPsfCircular / psfToOtf', () => {
  it('places the origin tap at (0, 0) and wraps negative offsets', () => {
    const k: Psf = { width: 3, height: 3, data: new Float32Array(9) };
    k.data[1 * 3 + 1] = 0.5; // origin
    k.data[0 * 3 + 0] = 0.25; // offset (-1, -1)
    k.data[1 * 3 + 2] = 0.25; // offset (+1, 0)
    const e = embedPsfCircular(k, 5, 4);
    expect(e[0]).toBeCloseTo(0.5, 7);
    expect(e[3 * 5 + 4]).toBeCloseTo(0.25, 7);
    expect(e[0 * 5 + 1]).toBeCloseTo(0.25, 7);
    expect(e.reduce((s, v) => s + v, 0)).toBeCloseTo(1, 6);
    const c = embedPsfCircular(k, 5, 4, 'correlation');
    expect(c[0 * 5 + 4]).toBeCloseTo(0.25, 7); // (+1,0) -> (-1,0)
    expect(c[1 * 5 + 1]).toBeCloseTo(0.25, 7); // (-1,-1) -> (+1,+1)
  });

  it('folds colliding taps when the kernel is larger than the grid', () => {
    const k = randomPsf(7, 7, 1);
    const e = embedPsfCircular(k, 3, 2);
    expect(e.reduce((s, v) => s + v, 0)).toBeCloseTo(1, 6);
  });

  it('OTF of the identity is all ones; OTF DC is the kernel sum; correlation OTF is the conjugate', () => {
    const o = psfToOtf(identityPsf(), 6, 5);
    for (let i = 0; i < 30; i++) {
      expect(o.re[i]).toBeCloseTo(1, 12);
      expect(o.im[i]).toBeCloseTo(0, 12);
    }
    const k = randomPsf(3, 5, 2);
    const h = psfToOtf(k, 8, 8);
    const hc = psfToOtf(k, 8, 8, 'correlation');
    expect(h.re[0]).toBeCloseTo(1, 6);
    for (let i = 0; i < 64; i++) {
      expect(hc.re[i]).toBeCloseTo(h.re[i], 9);
      expect(hc.im[i]).toBeCloseTo(-h.im[i], 9);
    }
  });
});

describe('circularConvolve2d agrees with the direct periodic oracle', () => {
  const asym = (w: number, h: number): Psf => {
    // Off-centre, asymmetric taps; origin tap deliberately absent.
    const data = new Float32Array(w * h);
    const ox = psfOrigin(w);
    const oy = psfOrigin(h);
    // Taps clamp into small kernels and may collide there; accumulate and renormalise.
    data[oy * w + Math.min(w - 1, ox + 1)] += 0.6;
    data[Math.max(0, oy - 1) * w + Math.max(0, ox - 1)] += 0.3;
    data[Math.min(h - 1, oy + 1) * w + ox] += 0.1;
    return normalizePsf(w, h, data);
  };

  it('centred impulse image times an asymmetric PSF, odd and even image and kernel sizes', () => {
    for (const [iw, ih] of [
      [5, 5],
      [7, 4],
      [3, 9],
      [8, 8],
      [6, 5],
    ] as const) {
      for (const [kw, kh] of [
        [3, 3],
        [3, 1],
        [1, 3],
        [4, 3],
        [5, 5],
        [2, 2],
      ] as const) {
        const data = new Float32Array(iw * ih);
        data[Math.floor(ih / 2) * iw + Math.floor(iw / 2)] = 1;
        const img: FloatImage = { width: iw, height: ih, channels: 1, data };
        const psf = asym(kw, kh);
        for (const mode of ['convolution', 'correlation'] as const) {
          const a = circularConvolve2d(img, psf, { mode });
          const b = convolve2d(img, psf, { boundary: 'periodic', mode });
          expect(maxAbsDiff(a.data, b.data)).toBeLessThan(1e-6);
        }
      }
    }
  });

  it('random multi-channel images, random kernels, odd sizes included', () => {
    for (const [iw, ih, ch] of [
      [5, 7, 1],
      [9, 6, 3],
      [16, 16, 2],
      [11, 13, 4],
      [1, 5, 1],
    ] as const) {
      const img = randomImage(iw, ih, ch, iw * 13 + ih);
      for (const psf of [randomPsf(3, 3, 1), randomPsf(5, 3, 2), randomPsf(4, 4, 3), gaussianPsf(1.2)]) {
        for (const mode of ['convolution', 'correlation'] as const) {
          const a = circularConvolve2d(img, psf, { mode });
          const b = convolve2d(img, psf, { boundary: 'periodic', mode });
          expect(maxAbsDiff(a.data, b.data)).toBeLessThan(1e-6);
        }
      }
    }
  });

  it('kernels larger than the image fold exactly like the periodic direct sum', () => {
    for (const [iw, ih, kw, kh] of [
      [3, 3, 7, 7],
      [2, 5, 9, 3],
      [4, 1, 5, 5],
      [3, 3, 4, 6],
    ] as const) {
      const img = randomImage(iw, ih, 2, kw + kh);
      const psf = randomPsf(kw, kh, kw * kh);
      const a = circularConvolve2d(img, psf);
      const b = convolve2d(img, psf, { boundary: 'periodic' });
      expect(maxAbsDiff(a.data, b.data)).toBeLessThan(1e-6);
    }
  });

  it('the identity PSF is the identity and passthrough channels are copied bit-exactly', () => {
    const img = randomImage(6, 5, 4, 5);
    const id = circularConvolve2d(img, identityPsf());
    expect(maxAbsDiff(id.data, img.data)).toBeLessThan(1e-6);
    const out = circularConvolve2d(img, gaussianPsf(1), { passthroughChannels: [3] });
    for (let p = 3; p < out.data.length; p += 4) expect(out.data[p]).toBe(img.data[p]);
  });

  it('is deterministic and aborts', () => {
    const img = randomImage(9, 9, 2, 8);
    const psf = gaussianPsf(1);
    expect(Array.from(circularConvolve2d(img, psf).data)).toEqual(Array.from(circularConvolve2d(img, psf).data));
    const ac = new AbortController();
    ac.abort();
    expect(() => circularConvolve2d(img, psf, { signal: ac.signal })).toThrow(OperationAbortedError);
  });

  it('validates image and kernel', () => {
    expect(() =>
      circularConvolve2d({ width: 2, height: 2, channels: 1, data: new Float32Array(3) }, identityPsf())
    ).toThrow(RangeError);
    expect(() =>
      circularConvolve2d(randomImage(2, 2, 1, 1), { width: 1, height: 1, data: new Float32Array([0.5]) })
    ).toThrow(/sums to/);
  });
});
