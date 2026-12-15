import { describe, expect, it, vi } from 'vitest';

import {
  ANSCOMBE_CLOSED_FORM_MIN_D,
  ANSCOMBE_PARAMS,
  anscombeInverseClosedForm,
  estimatePoissonGaussianNoise,
  gatDomainMin,
  gatForward,
  gatForwardArray,
  gatInverse,
  gatInverseAlgebraic,
  gatInverseArray,
  predictedNoiseStd,
  type GatParams,
} from '../anscombe.ts';

/** mulberry32 seeded PRNG. */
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

const makeSamplers = (seed: number) => {
  const u = rng(seed);
  const gauss = (): number => {
    const a = Math.max(u(), 1e-300);
    return Math.sqrt(-2 * Math.log(a)) * Math.cos(2 * Math.PI * u());
  };
  /** Exact Poisson by multiplication of uniforms (Knuth); lambda must stay below ~700. */
  const poisson = (lambda: number): number => {
    const limit = Math.exp(-lambda);
    let k = 0;
    let p = 1;
    do {
      k++;
      p *= u();
    } while (p > limit);
    return k - 1;
  };
  return { u, gauss, poisson };
};

const PARAM_GRID: GatParams[] = [];
for (const alpha of [0.25, 1, 2, 7.5]) {
  for (const sigma of [0, 0.5, 3]) {
    for (const mu of [0, 5, -2]) PARAM_GRID.push({ alpha, sigma, mu });
  }
}

describe('generalized Anscombe transform', () => {
  it('algebraic inverse recovers the input to roundoff across gains, read noise and offsets', () => {
    for (const p of PARAM_GRID) {
      const lo = gatDomainMin(p);
      for (const z of [lo, lo + 0.1, 0, 1, 10, 255, 1e4, 3e6].filter((v) => v >= lo)) {
        const back = gatInverseAlgebraic(gatForward(z, p), p);
        expect(Math.abs(back - z)).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(z)) + 1e-9);
      }
    }
  });

  it('uses alpha * D^2 / 4, and the D^2 / (4 alpha) form is measurably wrong for alpha != 1', () => {
    const p: GatParams = { alpha: 2, sigma: 0, mu: 0 };
    const z = 100;
    const d = gatForward(z, p);
    const right = gatInverseAlgebraic(d, p);
    const wrong = (d * d) / (4 * p.alpha) - (3 / 8) * p.alpha;
    expect(right).toBeCloseTo(z, 9);
    expect(Math.abs(wrong - z)).toBeGreaterThan(50);
    expect((wrong + (3 / 8) * p.alpha) / (right + (3 / 8) * p.alpha)).toBeCloseTo(1 / (p.alpha * p.alpha), 9);
  });

  it('reduces to the classic Anscombe 2 sqrt(x + 3/8) for unit gain', () => {
    expect(gatForward(5, ANSCOMBE_PARAMS)).toBeCloseTo(2 * Math.sqrt(5 + 3 / 8), 14);
    expect(gatForward(0, ANSCOMBE_PARAMS)).toBeCloseTo(ANSCOMBE_CLOSED_FORM_MIN_D, 14);
  });

  it('clips below the domain to 0 and is monotone above it', () => {
    for (const p of PARAM_GRID) {
      const lo = gatDomainMin(p);
      expect(gatForward(lo - 1, p)).toBe(0);
      expect(gatForward(lo, p)).toBe(0);
      expect(gatForward(lo + 1, p)).toBeGreaterThan(0);
      expect(gatForward(lo + 3, p)).toBeGreaterThan(gatForward(lo + 2, p));
    }
  });

  it('stabilises the variance of Poisson-Gaussian data to about 1', () => {
    const { poisson, gauss } = makeSamplers(2026);
    const p: GatParams = { alpha: 2, sigma: 2, mu: 3 };
    for (const mean of [8, 30, 120]) {
      // E[z] = alpha * y + mu; choose y so the mean signal is `mean`.
      const y = (mean - p.mu) / p.alpha;
      const n = 20000;
      const d: number[] = [];
      const raw: number[] = [];
      for (let i = 0; i < n; i++) {
        const z = p.alpha * poisson(y) + p.mu + p.sigma * gauss();
        raw.push(z);
        d.push(gatForward(z, p));
      }
      const std = (v: number[]): number => {
        const m = v.reduce((s, x) => s + x, 0) / v.length;
        return Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / (v.length - 1));
      };
      expect(std(d)).toBeGreaterThan(0.93);
      expect(std(d)).toBeLessThan(1.07);
      // The raw data is signal-dependent: variance model alpha*(mean - mu) + sigma^2.
      expect(std(raw) ** 2 / (p.alpha * (mean - p.mu) + p.sigma ** 2)).toBeGreaterThan(0.9);
      expect(std(raw) ** 2 / (p.alpha * (mean - p.mu) + p.sigma ** 2)).toBeLessThan(1.1);
    }
  });

  it('rejects invalid parameters', () => {
    expect(() => gatForward(1, { alpha: 0, sigma: 0, mu: 0 })).toThrow(RangeError);
    expect(() => gatForward(1, { alpha: 1, sigma: -1, mu: 0 })).toThrow(RangeError);
    expect(() => gatInverse(1, { alpha: 1, sigma: 0, mu: Number.NaN })).toThrow(RangeError);
  });

  it('array helpers accept 8-bit input and round-trip to float32 precision', () => {
    const p: GatParams = { alpha: 3, sigma: 1.5, mu: 0 };
    const bytes = Uint8ClampedArray.from({ length: 256 }, (_, i) => i);
    const d = gatForwardArray(bytes, p);
    const back = gatInverseArray(d, p);
    for (let i = 0; i < 256; i++) expect(Math.abs(back[i] - i)).toBeLessThan(2e-4 * Math.max(1, i));
    expect(() => gatForwardArray(bytes, p, new Float32Array(3))).toThrow(RangeError);
  });
});

describe('array helpers on typed-array views that share a buffer', () => {
  const p: GatParams = { alpha: 3, sigma: 1.5, mu: 0 };
  const transforms: [string, (src: ArrayLike<number>, out?: Float32Array) => Float32Array][] = [
    ['gatForwardArray', (src, out) => gatForwardArray(src, p, out)],
    ['gatInverseArray', (src, out) => gatInverseArray(src, p, 'algebraic', out)],
  ];

  describe.each(transforms)('%s', (_name, run) => {
    /** What the transform gives for an independent copy of the entries, the answer every overlap must match. */
    const expected = (values: number[]) => run(Float32Array.from(values));

    it('gives the independent-snapshot result when the output overlaps the end of the source', () => {
      const base = Float32Array.from([1, 4, 9, 16]);
      const out = run(base.subarray(0, 3), base.subarray(1, 4));
      expect(Array.from(out)).toEqual(Array.from(expected([1, 4, 9])));
      expect(Array.from(base.subarray(1, 4))).toEqual(Array.from(expected([1, 4, 9])));
    });

    it('gives the independent-snapshot result in the opposite direction, and for the very same view', () => {
      const opposite = Float32Array.from([1, 4, 9, 16]);
      run(opposite.subarray(1, 4), opposite.subarray(0, 3));
      expect(Array.from(opposite.subarray(0, 3))).toEqual(Array.from(expected([4, 9, 16])));

      const same = Float32Array.from([1, 4, 9]);
      run(same, same);
      expect(Array.from(same)).toEqual(Array.from(expected([1, 4, 9])));
    });

    it('gives the independent-snapshot result when views of different widths overlap', () => {
      const buffer = new ArrayBuffer(16);
      const bytes = new Uint8Array(buffer, 0, 4);
      bytes.set([1, 4, 9, 16]);
      const out = new Float32Array(buffer, 0, 4);
      run(bytes, out);
      expect(Array.from(out)).toEqual(Array.from(expected([1, 4, 9, 16])));
    });

    it('gives the independent-snapshot result when a narrow source starts inside the output and when its values need full precision', () => {
      const buffer = new ArrayBuffer(32);
      const bytes = new Uint8Array(buffer, 10, 4);
      bytes.set([1, 4, 9, 16]);
      const out = new Float32Array(buffer, 8, 4);
      run(bytes, out);
      expect(Array.from(out)).toEqual(Array.from(expected([1, 4, 9, 16])));

      const wide = new ArrayBuffer(32);
      const doubles = new Float64Array(wide, 0, 3);
      doubles.set([16777217, 33554433, 50331649]);
      const target = new Float32Array(wide, 4, 3);
      run(doubles, target);
      expect(Array.from(target)).toEqual(Array.from(run(Float64Array.of(16777217, 33554433, 50331649))));
    });

    it('returns the output it was given', () => {
      const base = Float32Array.from([1, 4, 9, 16]);
      const out = base.subarray(1, 4);
      expect(run(base.subarray(0, 3), out)).toBe(out);
    });

    it('copies nothing when the source and output are separate, disjoint views of one buffer, or the same view', () => {
      const copy = vi.spyOn(Float64Array, 'from');
      try {
        const base = Float32Array.from([1, 4, 9, 16]);
        run(Float32Array.from([1, 4, 9]));
        run(base.subarray(0, 2), base.subarray(2, 4));
        const same = Float32Array.from([1, 4, 9]);
        run(same, same);
        run([1, 4, 9]);
        expect(copy).not.toHaveBeenCalled();
        expect(Array.from(base.subarray(2, 4))).toEqual(Array.from(expected([1, 4])));
      } finally {
        copy.mockRestore();
      }
    });

    it('still refuses an output of the wrong length', () => {
      const base = Float32Array.from([1, 4, 9, 16]);
      expect(() => run(base.subarray(0, 3), base.subarray(1, 3))).toThrow(RangeError);
    });
  });
});

describe('closed-form inverse for the plain Anscombe transform', () => {
  it('propagates NaN instead of reporting a finite count', () => {
    expect(anscombeInverseClosedForm(Number.NaN)).toBeNaN();
    expect(gatInverse(Number.NaN, { alpha: 2, sigma: 0, mu: 3 }, 'closedFormPoisson')).toBeNaN();
  });

  it('is exactly 0 at the transform of a zero count and below', () => {
    expect(Math.abs(anscombeInverseClosedForm(ANSCOMBE_CLOSED_FORM_MIN_D))).toBeLessThan(1e-12);
    expect(anscombeInverseClosedForm(0)).toBe(0);
    expect(anscombeInverseClosedForm(-3)).toBe(0);
    expect(gatInverse(0.5, { alpha: 2, sigma: 0, mu: 4 }, 'closedFormPoisson')).toBe(4);
  });

  it('is less biased than the algebraic inverse of the mean stabilised value (Monte Carlo)', () => {
    const { poisson } = makeSamplers(99);
    for (const lambda of [3, 10, 30]) {
      const n = 60000;
      let sumD = 0;
      for (let i = 0; i < n; i++) sumD += gatForward(poisson(lambda), ANSCOMBE_PARAMS);
      const meanD = sumD / n;
      const algebraic = gatInverseAlgebraic(meanD, ANSCOMBE_PARAMS);
      const closed = gatInverse(meanD, ANSCOMBE_PARAMS, 'closedFormPoisson');
      expect(Math.abs(closed - lambda) / lambda).toBeLessThan(0.02);
      expect(Math.abs(closed - lambda)).toBeLessThan(Math.abs(algebraic - lambda));
    }
  });

  it('applies gain and offset and refuses a Gaussian term', () => {
    const p: GatParams = { alpha: 4, sigma: 0, mu: 10 };
    expect(gatInverse(8, p, 'closedFormPoisson')).toBeCloseTo(4 * anscombeInverseClosedForm(8) + 10, 12);
    expect(() => gatInverse(8, { alpha: 1, sigma: 1, mu: 0 }, 'closedFormPoisson')).toThrow(RangeError);
  });
});

describe('gatInverseArray passes its kind and parameters through', () => {
  it('applies the closed-form inverse elementwise when asked, and the algebraic one by default', () => {
    const p: GatParams = { alpha: 2, sigma: 0, mu: 3 };
    const d = [0, 1.2, 2, 3, 5, 8, 12];
    const closed = gatInverseArray(d, p, 'closedFormPoisson');
    const algebraic = gatInverseArray(d, p, 'algebraic');
    expect(Array.from(closed)).toEqual(d.map((v) => Math.fround(gatInverse(v, p, 'closedFormPoisson'))));
    expect(Array.from(algebraic)).toEqual(d.map((v) => Math.fround(gatInverseAlgebraic(v, p))));
    expect(Array.from(gatInverseArray(d, p))).toEqual(Array.from(algebraic));
    // The two kinds really differ on this input, so a swapped or ignored kind cannot hide.
    expect(Math.abs(closed[4] - algebraic[4])).toBeGreaterThan(0.5);
  });

  it('refuses the closed-form kind for a Gaussian term, and checks the output length, like the scalar call', () => {
    expect(() => gatInverseArray([1, 2], { alpha: 1, sigma: 1, mu: 0 }, 'closedFormPoisson')).toThrow(RangeError);
    expect(() => gatInverseArray([1, 2], ANSCOMBE_PARAMS, 'closedFormPoisson', new Float32Array(3))).toThrow(
      RangeError
    );
    const out = new Float32Array(2);
    expect(gatInverseArray([4, 6], ANSCOMBE_PARAMS, 'closedFormPoisson', out)).toBe(out);
    expect(out[1]).toBe(Math.fround(anscombeInverseClosedForm(6)));
  });
});

describe('estimatePoissonGaussianNoise', () => {
  const synth = (
    width: number,
    height: number,
    p: GatParams,
    seed: number,
    signal: (x: number, y: number) => number
  ): Float32Array => {
    const { poisson, gauss } = makeSamplers(seed);
    const out = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        out[y * width + x] = p.alpha * poisson(signal(x, y)) + p.mu + p.sigma * gauss();
      }
    }
    return out;
  };

  const expectWithin = (actual: number, expected: number, rel: number): void => {
    expect(Math.abs(actual - expected) / expected).toBeLessThan(rel);
  };

  it('recovers gain and the noise-level curve of a gradient within 10%', () => {
    const truth: GatParams = { alpha: 2, sigma: 3, mu: 0 };
    const w = 256;
    // Signal ramp from 10 to 100 photons => mean 20..200 signal units, plus a gentle vertical slope.
    const data = synth(w, w, truth, 31, (x, y) => 10 + (90 * x) / w + 5 * (y / w));
    const est = estimatePoissonGaussianNoise(data, w, w, { mu: 0 });
    expectWithin(est.alpha, truth.alpha, 0.1);
    for (const m of [30, 60, 100, 150, 200]) {
      expectWithin(predictedNoiseStd(est, m), predictedNoiseStd(truth, m), 0.1);
    }
    expect(est.patches).toBe((w / 8) ** 2);
  });

  it('honours a known black offset mu', () => {
    const truth: GatParams = { alpha: 1.5, sigma: 4, mu: 12 };
    const w = 256;
    const data = synth(w, w, truth, 8, (x) => 5 + (120 * x) / w);
    const est = estimatePoissonGaussianNoise(data, w, w, { mu: truth.mu });
    expectWithin(est.alpha, truth.alpha, 0.1);
    for (const m of [30, 80, 150]) expectWithin(predictedNoiseStd(est, m), predictedNoiseStd(truth, m), 0.1);
  });

  it('is robust to textured patches and works on one channel of an interleaved image', () => {
    const truth: GatParams = { alpha: 2, sigma: 3, mu: 0 };
    const w = 256;
    const flat = synth(w, w, truth, 5, (x) => 10 + (90 * x) / w);
    // Add strong texture to a quarter of the image (a checker far above the noise).
    const inter = new Float32Array(w * w * 3);
    for (let y = 0; y < w; y++) {
      for (let x = 0; x < w; x++) {
        const textured = y < w / 4 && ((x >> 1) + (y >> 1)) % 2 === 0;
        inter[(y * w + x) * 3 + 1] = flat[y * w + x] + (textured ? 60 : 0);
        inter[(y * w + x) * 3] = 7; // other channels must be ignored
      }
    }
    const est = estimatePoissonGaussianNoise(inter, w, w, { channels: 3, channel: 1 });
    expectWithin(est.alpha, truth.alpha, 0.1);
    for (const m of [40, 100, 180]) expectWithin(predictedNoiseStd(est, m), predictedNoiseStd(truth, m), 0.1);
  });

  it('uses options.bins for the number of mean bins and reduces it when there are too few patches', () => {
    const truth: GatParams = { alpha: 1, sigma: 2, mu: 0 };
    const w = 128; // 256 patches of 8x8
    const data = synth(w, w, truth, 41, (x) => 5 + (80 * x) / w);
    const counts = (bins?: number): number[] =>
      estimatePoissonGaussianNoise(data, w, w, { bins }).bins.map((b) => b.count);
    expect(counts()).toHaveLength(8);
    expect(counts(4)).toHaveLength(4);
    expect(counts(16)).toHaveLength(16);
    expect(counts(1)).toHaveLength(1);
    // Fewer bins means more patches in each (rejected patches aside, which are few on Gaussian noise).
    expect(Math.min(...counts(4))).toBeGreaterThan(Math.max(...counts(16)));
    // Too few patches for the request: floor(patches / 3) bins at most.
    const tiny = estimatePoissonGaussianNoise(data.subarray(0, 32 * 32), 32, 32, { bins: 50 });
    expect(tiny.patches).toBe(16);
    expect(tiny.bins.length).toBeLessThanOrEqual(5);
  });

  it('measures the std of pure Gaussian noise on a constant image', () => {
    const { gauss } = makeSamplers(12);
    const w = 128;
    const data = new Float32Array(w * w);
    for (let i = 0; i < data.length; i++) data[i] = 100 + 5 * gauss();
    const est = estimatePoissonGaussianNoise(data, w, w);
    expectWithin(predictedNoiseStd(est, 100), 5, 0.1);
  });

  it('skips clipped patches via validRange and is deterministic', () => {
    const truth: GatParams = { alpha: 1, sigma: 2, mu: 0 };
    const w = 128;
    const raw = synth(w, w, truth, 77, (x) => 2 + (60 * x) / w);
    const clipped = Float32Array.from(raw, (v) => Math.min(v, 40));
    const a = estimatePoissonGaussianNoise(clipped, w, w, { validRange: [0, 39.5] });
    const b = estimatePoissonGaussianNoise(clipped, w, w, { validRange: [0, 39.5] });
    expect(a).toEqual(b);
    expect(a.patches).toBeLessThan((w / 8) ** 2);
    for (const m of [10, 20]) expectWithin(predictedNoiseStd(a, m), predictedNoiseStd(truth, m), 0.15);
  });

  it('rejects images with too few patches and bad options', () => {
    expect(() => estimatePoissonGaussianNoise(new Float32Array(16 * 8), 16, 8)).toThrow(RangeError);
    expect(() => estimatePoissonGaussianNoise(new Float32Array(10), 16, 16)).toThrow(RangeError);
    expect(() => estimatePoissonGaussianNoise(new Float32Array(64 * 64), 64, 64, { patchSize: 2 })).toThrow(RangeError);
  });
});
