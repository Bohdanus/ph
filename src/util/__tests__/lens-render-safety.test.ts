import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Mat3, Vec2 } from '../develop-color.ts';
import {
  DEFAULT_LENS_LIMITS,
  LensInputError,
  admitLensWarp,
  admitLensWarpRegion,
  computeInscribedAutoCrop,
  distortionJacobian,
  sensorPositionsForOutput,
  undistortNormalized,
  warpLensCorrected,
  type LensGeometry,
  type LensRgbImage,
  type LensWarpMethod,
  type LensWarpOptions,
} from '../lens-geometry.ts';

// PEWORK-1398: invalid lens input is refused with a typed error before any allocation, and work is bounded.

function geometry(overrides: Partial<LensGeometry> = {}): LensGeometry {
  return {
    width: 60,
    height: 40,
    k1: 0,
    k2: 0,
    k3: 0,
    p1: 0,
    p2: 0,
    tcaRedScale: 1,
    tcaBlueScale: 1,
    ...overrides,
  };
}

function sourceFor(g: LensGeometry): LensRgbImage {
  const data = new Float32Array(g.width * g.height * 3);
  for (let i = 0; i < data.length; i += 1) data[i] = ((i * 37) % 101) / 100;
  return { width: g.width, height: g.height, data };
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RangeError);
    return String((error as { code?: unknown }).code);
  }
  return 'accepted';
}

/** Runs the warp with Float32Array construction recorded; the source must be built before. */
function refusal(source: LensRgbImage, g: LensGeometry, options?: LensWarpOptions): { code: string; made: number } {
  let made = 0;
  const Original = Float32Array;
  vi.stubGlobal(
    'Float32Array',
    class extends Original {
      constructor(length: number) {
        super(length);
        made += 1;
      }
    }
  );
  const code = codeOf(() => warpLensCorrected(source, g, options));
  vi.unstubAllGlobals();
  return { code, made };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('method selection', () => {
  it('refuses an unknown method before allocating instead of running the approximation', () => {
    const g = geometry();
    for (const method of ['nope', '', 'toString', 3] as unknown as LensWarpMethod[]) {
      expect(refusal(sourceFor(g), g, { method })).toEqual({ code: 'invalid-method', made: 0 });
      expect(codeOf(() => admitLensWarpRegion({ x: 0, y: 0, width: 1, height: 1 }, g, method))).toBe('invalid-method');
    }
  });

  it('defaults to the per-channel reference: a green-only edge puts nothing into red or blue', () => {
    const g = geometry({ width: 64, height: 32, k1: -0.1, tcaRedScale: 1.0008, tcaBlueScale: 0.9993 });
    const data = new Float32Array(64 * 32 * 3);
    for (let i = 0; i < 64 * 32; i += 1) data[i * 3 + 1] = i % 64 < 29 ? 0 : 1;
    const source = { width: 64, height: 32, data };
    const lowestRed = (options?: LensWarpOptions) =>
      warpLensCorrected(source, g, options).image.data.reduce((low, v, i) => (i % 3 === 0 ? Math.min(low, v) : low), 0);
    // The approximation really has the opposite-signed fringe; it stays available by name only.
    expect(lowestRed({ method: 'difference-aligned' })).toBeLessThan(-0.02);
    expect(lowestRed()).toBe(0);
  });
});

describe('forward map validation', () => {
  it('refuses a lens that folds inside the output, before allocating', () => {
    // r (1 - 0.6 r^2) turns back at r = 0.745, inside the frame, so its corners repeat the interior.
    const g = geometry({ k1: -0.6 });
    expect(refusal(sourceFor(g), g)).toEqual({ code: 'invalid-geometry', made: 0 });
    // The same lens is fine for a window inside the fold.
    const region = { x: 20, y: 10, width: 20, height: 20 };
    expect(warpLensCorrected(sourceFor(g), g, { region }).coverage.every((v) => v === 1)).toBe(true);
    expect(codeOf(() => sensorPositionsForOutput(g, 0.5, 0.5))).toBe('invalid-geometry');
    expect(codeOf(() => sensorPositionsForOutput(g, 30, 20))).toBe('accepted');
  });

  it('refuses a map that has risen again past its fold, where the local Jacobian looks healthy', () => {
    // Slope 1 - 1.8 s + 0.5 s^2 is negative on (0.69, 2.9) and positive again beyond.
    const g = geometry({ k1: -0.6, k2: 0.1 });
    const far = [30 + 36.05 * 2, 20] as const;
    const [a, b, c, d] = distortionJacobian([2, 0], g);
    expect(a * d - b * c).toBeGreaterThan(0);
    expect(codeOf(() => sensorPositionsForOutput(g, far[0], far[1]))).toBe('invalid-geometry');
  });

  it('agrees with a dense Jacobian oracle for tangential terms, neither missing folds nor refusing sound maps', () => {
    let state = 7;
    const random = () => {
      state = (state * 48271) % 2147483647;
      return state / 2147483647;
    };
    let sound = 0;
    let folded = 0;
    for (let run = 0; run < 1500; run += 1) {
      const g = geometry({
        width: 12,
        height: 8,
        k1: -0.33 * random(),
        k2: 0.02 * (random() - 0.5),
        p1: 0.12 * (random() - 0.5),
        p2: 0.12 * (random() - 0.5),
      });
      const focal = Math.hypot(12, 8) / 2;
      let lowest = Infinity;
      for (let j = 0; j <= 28; j += 1) {
        for (let i = 0; i <= 44; i += 1) {
          const u: Vec2 = [(0.5 + i / 4 - 6) / focal, (0.5 + j / 4 - 4) / focal];
          const [a, b, c, d] = distortionJacobian(u, g);
          const s = u[0] ** 2 + u[1] ** 2;
          lowest = Math.min(lowest, a * d - b * c, 1 + 3 * g.k1 * s + 5 * g.k2 * s * s);
        }
      }
      if (Math.abs(lowest) < 2e-3) continue;
      const code = codeOf(() => admitLensWarp({ width: 12, height: 8, data: { length: 288, byteLength: 1152 } }, g));
      expect(code).toBe(lowest > 0 ? 'accepted' : 'invalid-geometry');
      if (lowest > 0) sound += 1;
      else folded += 1;
    }
    expect(sound).toBeGreaterThan(50);
    expect(folded).toBeGreaterThan(20);
  });

  it('refuses an Upright horizon that crosses the output between pixel centres', () => {
    // The inverse has w = 1 - x / 30.2: finite at every pixel centre, opposite signs across the frame.
    const g = geometry({ upright: [1, 0, 0, 0, 1, 0, 1 / 30.2, 0, 1] });
    expect(refusal(sourceFor(g), g)).toEqual({ code: 'invalid-geometry', made: 0 });
    expect(refusal(sourceFor(g), g, { region: { x: 0, y: 0, width: 20, height: 40 } }).code).toBe('accepted');
  });

  it('refuses a map that overflows to non-finite positions', () => {
    const g = geometry({ k1: 5e307 });
    expect(refusal(sourceFor(g), g)).toEqual({ code: 'invalid-geometry', made: 0 });
    expect(() => admitLensWarp(sourceFor(g), g)).toThrow(/infinity/);
  });

  it('refuses a single position folded by the tangential terms alone', () => {
    // On the x axis det J = (1 + 6 p2 x)(1 + 2 p2 x), which is negative for p2 = -0.25 at x = 0.8.
    const g = geometry({ p2: -0.25 });
    const focal = Math.hypot(60, 40) / 2;
    expect(codeOf(() => sensorPositionsForOutput(g, 30 + 0.8 * focal, 20))).toBe('invalid-geometry');
    expect(codeOf(() => sensorPositionsForOutput(g, 30 + 0.6 * focal, 20))).toBe('accepted');
  });
});

describe('typed input refusals', () => {
  it('names non-finite, short, singular and non-invertible Upright matrices', () => {
    const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      for (let i = 0; i < 9; i += 1) {
        const upright = identity.map((v, k) => (k === i ? bad : v)) as unknown as Mat3;
        expect(() => computeInscribedAutoCrop(geometry({ upright }))).toThrow(/Upright.*finite/);
        expect(refusal(sourceFor(geometry()), geometry({ upright }))).toEqual({ code: 'invalid-geometry', made: 0 });
      }
    }
    for (const upright of [
      [1, 0, 0],
      [1, 0, 0, 1, 0, 0, 0, 0, 1],
      // Finite and proportional to the identity, but its inverse overflows.
      identity.map((v) => v * 1e-104),
    ] as unknown as Mat3[]) {
      expect(codeOf(() => sensorPositionsForOutput(geometry({ upright }), 10, 10))).toBe('invalid-geometry');
    }
  });

  it('refuses a fractional sensor size even when the sample count matches', () => {
    const g = geometry({ width: 2.5, height: 4 });
    const source = { width: 2.5, height: 4, data: new Float32Array(30) };
    expect(refusal(source, g, { region: { x: 0, y: 0, width: 2, height: 4 } })).toEqual({
      code: 'invalid-geometry',
      made: 0,
    });
  });

  it('refuses interleaved RGBA: the format is RGB and has no alpha to resample', () => {
    const g = geometry();
    const rgba = { width: 60, height: 40, data: new Float32Array(60 * 40 * 4) };
    expect(refusal(rgba, g)).toEqual({ code: 'invalid-source', made: 0 });
  });

  it('says that a finite Upright has no finite inverse', () => {
    const upright: Mat3 = [1e-104, 0, 0, 0, 1e-104, 0, 0, 0, 1e-104];
    expect(() => computeInscribedAutoCrop(geometry({ upright }))).toThrow(/no finite inverse/);
  });

  it('exposes the error class', () => {
    expect(() => computeInscribedAutoCrop(geometry({ width: 0 }))).toThrow(LensInputError);
  });
});

describe('work and memory limits', () => {
  const shape = (width: number, height: number) => ({
    width,
    height,
    data: { length: width * height * 3, byteLength: width * height * 12 },
  });

  it('counts source, output and coverage, and accepts 12 and 25 megapixels', () => {
    const lens = { k1: -0.05, k2: 0.01, p1: 0.0005, tcaRedScale: 1.0004, tcaBlueScale: 0.9997 };
    const twelve = admitLensWarp(shape(4000, 3000), geometry({ width: 4000, height: 3000, ...lens }));
    expect(twelve.workingBytes).toBe(12_000_000 * 28);
    for (const method of ['per-channel', 'difference-spec', 'difference-aligned'] as const) {
      const g = geometry({ width: 6250, height: 4000, ...lens });
      expect(codeOf(() => admitLensWarp(shape(6250, 4000), g, { method }))).toBe('accepted');
    }
  });

  it('refuses a frame over the default budget by arithmetic alone', () => {
    const g = geometry({ width: 10000, height: 10000 });
    expect(codeOf(() => admitLensWarp(shape(10000, 10000), g))).toBe('over-budget');
  });

  it('applies an injected byte limit exactly, before allocating, including the difference planes', () => {
    const g = geometry();
    const source = sourceFor(g);
    const need = 60 * 40 * 28;
    const limited = (maxWorkingBytes: number, method: LensWarpMethod = 'per-channel') =>
      refusal(source, g, { method, limits: { maxWorkingBytes } });
    expect(limited(need).code).toBe('accepted');
    expect(limited(need - 1)).toEqual({ code: 'over-budget', made: 0 });
    expect(limited(need, 'difference-spec')).toEqual({ code: 'over-budget', made: 0 });
    expect(limited(Number.NaN)).toEqual({ code: 'over-budget', made: 0 });
  });

  it('bounds the outline samples, by default and by injection', () => {
    const g = geometry();
    expect(codeOf(() => computeInscribedAutoCrop(g, 9, { maxSamplesPerSide: 8 }))).toBe('over-budget');
    expect(codeOf(() => computeInscribedAutoCrop(g, 8, { maxSamplesPerSide: 8 }))).toBe('accepted');
    expect(codeOf(() => computeInscribedAutoCrop(g, DEFAULT_LENS_LIMITS.maxSamplesPerSide + 1))).toBe('over-budget');
  });
});

describe('findings from the second review', () => {
  it.each([Number.POSITIVE_INFINITY, DEFAULT_LENS_LIMITS.maxSamplesPerSide * 2])(
    'does not let a caller raise the sample limit to %s',
    (maxSamplesPerSide) => {
      const over = DEFAULT_LENS_LIMITS.maxSamplesPerSide + 1;
      expect(codeOf(() => computeInscribedAutoCrop(geometry(), over, { maxSamplesPerSide }))).toBe('over-budget');
    }
  );

  it('does not let a caller raise the memory limit', () => {
    const g = geometry({ width: 10000, height: 10000 });
    const source = { width: 10000, height: 10000, data: { length: 3e8, byteLength: 1.2e9 } };
    const limits = { maxWorkingBytes: Number.POSITIVE_INFINITY };
    expect(codeOf(() => admitLensWarp(source, g, { limits }))).toBe('over-budget');
  });

  it.each([-1, Number.NaN, 11])('refuses a source that claims %s bytes for 12 values', (byteLength) => {
    const source = { width: 2, height: 2, data: { length: 12, byteLength } };
    expect(codeOf(() => admitLensWarp(source, geometry({ width: 2, height: 2 })))).toBe('invalid-source');
  });

  it('refuses a sensor whose sample count is past exact integers', () => {
    const side = 2 ** 27;
    const source = { width: side, height: side, data: { length: 3 * side * side, byteLength: 0 } };
    const region = { x: 0, y: 0, width: 1, height: 1 };
    const g = geometry({ width: side, height: side });
    expect(codeOf(() => admitLensWarp(source, g, { region }))).toBe('invalid-geometry');
  });
});

describe('conservative auto-crop', () => {
  /** Farthest any channel reads past the sensor along the crop boundary, in pixels. */
  function overshoot(g: LensGeometry, rect: { x: number; y: number; width: number; height: number }): number {
    let worst = 0;
    for (let i = 0; i <= 4000; i += 1) {
      const t = i / 4000;
      for (const [x, y] of [
        [rect.x + rect.width * t, rect.y],
        [rect.x + rect.width * t, rect.y + rect.height],
        [rect.x, rect.y + rect.height * t],
        [rect.x + rect.width, rect.y + rect.height * t],
      ]) {
        for (const p of Object.values(sensorPositionsForOutput(g, x, y))) {
          worst = Math.max(worst, -p[0], -p[1], p[0] - g.width, p[1] - g.height);
        }
      }
    }
    return worst;
  }

  it.each([
    ['barrel with a magnified red', { k1: -0.1, tcaRedScale: 1.12 }],
    ['mustache', { k1: 0.25, k2: -0.2 }],
    ['off-centre barrel', { k1: -0.1, principal: [250, 200] as Vec2, tcaRedScale: 1.05 }],
    ['tangential', { k1: 0.12, k2: -0.1, p1: 0.01 }],
    ['keystone', { k1: -0.1, tcaRedScale: 1.12, upright: [1, 0.02, -6, -0.01, 1.01, 3, 2e-5, 1e-5, 1] as Mat3 }],
  ])('never reads past the sensor between outline samples: %s', (_name, overrides) => {
    const g = geometry({ width: 600, height: 400, ...overrides });
    for (const samples of [2, 3, 5, 64]) {
      const { scale, rect } = computeInscribedAutoCrop(g, samples);
      expect(overshoot(g, rect)).toBeLessThan(1e-6);
      // Conservative, not timid: growing the crop slightly must leave the sensor.
      const grown = Math.min(1, scale * (samples === 64 ? 1.001 : 1.05));
      const width = 600 * grown;
      const height = 400 * grown;
      expect(overshoot(g, { x: (600 - width) / 2, y: (400 - height) / 2, width, height })).toBeGreaterThan(1e-6);
    }
  });

  it('leaves crops that were already contained bit for bit unchanged', () => {
    // Values recorded from the code before PEWORK-1398.
    const scaleOf = (o: Partial<LensGeometry>, n: number) =>
      computeInscribedAutoCrop(geometry({ width: 600, height: 400, ...o }), n).scale;
    expect(scaleOf({ k1: -0.1, tcaRedScale: 1.12 }, 64)).toBe(0.9165480891473324);
    expect(scaleOf({ k1: 0.25, k2: -0.2 }, 3)).toBe(0.9275362319655892);
    expect(scaleOf({}, 64)).toBe(1);
  });

  it('refuses a fold inside the crop although the lens inverts at every outline point', () => {
    // The radial slope dips to 0.05 near r = 0.7 and recovers; the tangential term folds it there.
    const g = geometry({ width: 600, height: 400, k1: -3.8 / 3, k2: 0.76, p1: 0.02 });
    expect(codeOf(() => computeInscribedAutoCrop({ ...g, p1: 0 }))).toBe('accepted');
    expect(() => computeInscribedAutoCrop(g)).toThrow(/folds over/);
  });

  it('refuses a frame centre that only the chords, not the sensor, contain', () => {
    const g = geometry({ width: 600, height: 400, k1: -0.1 });
    const focal = Math.hypot(600, 400) / 2;
    const topAt = (x: number) => 200 + focal * undistortNormalized([(x - 300) / focal, -200 / focal], g)![1];
    // Barrel sides bend inward, so three samples per side place the top chord above the real edge.
    const between = (topAt(300) + topAt(200)) / 2;
    expect(topAt(200)).toBeLessThan(between);
    const upright: Mat3 = [1, 0, 0, 0, 1, 200 - between, 0, 0, 1];
    expect(() => computeInscribedAutoCrop({ ...g, upright }, 3)).toThrow(/No centred crop/);
  });

  it('refuses an Upright horizon that crosses the outline between samples', () => {
    // w vanishes on x = 310; no sample of a 4-per-side outline lies there.
    const upright: Mat3 = [1, 0, 0, 0, 1, 0, -1 / 310, 0, 1];
    expect(() => computeInscribedAutoCrop(geometry({ width: 600, height: 400, upright }), 4)).toThrow(/infinity/);
  });

  it('refuses a horizon that only touches the bulge between two samples of the same sign', () => {
    const g = geometry({ width: 600, height: 400, k1: 0.12 });
    const focal = Math.hypot(600, 400) / 2;
    const topAt = (x: number) => 200 + focal * undistortNormalized([(x - 300) / focal, -200 / focal], g)![1];
    // The corrected top side is highest at x = 300; three samples per side see only x = 0, 200, 400.
    const horizon = (topAt(300) + topAt(200)) / 2;
    expect(topAt(300)).toBeLessThan(horizon);
    expect(topAt(200)).toBeGreaterThan(horizon);
    // Written about y = horizon so that w = y - horizon is positive on the rest of the sensor.
    const upright: Mat3 = [1, 0, 0, 0, 1, 0, 0, 1, -horizon];
    expect(() => computeInscribedAutoCrop({ ...g, upright }, 3)).toThrow(/infinity/);
  });
});

describe('contracts that already held', () => {
  it('never mutates the source, for any method', () => {
    const g = geometry({ k1: 0.05, tcaRedScale: 1.01, tcaBlueScale: 0.99 });
    const source = sourceFor(g);
    const before = source.data.slice();
    for (const method of ['per-channel', 'difference-spec', 'difference-aligned'] as const) {
      warpLensCorrected(source, g, { method, vignette: { v1: -0.3, v2: 0, v3: 0 } });
    }
    expect(source.data).toEqual(before);
  });

  it.each([
    ['red', { tcaRedScale: 1.1 }],
    ['blue', { tcaBlueScale: 1.1 }],
  ])('clears coverage when only %s leaves the sensor', (_name, overrides) => {
    const g = geometry(overrides);
    const { coverage } = warpLensCorrected(sourceFor(g), g);
    expect(coverage[20 * 60]).toBe(0);
    expect(coverage[20 * 60 + 30]).toBe(1);
  });
});
