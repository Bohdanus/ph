/**
 * PEWORK-1398, beyond lens-render-safety.test.ts: the literal limits, the source and vignette and upright shape refusals, the
 * sensor edge of the coverage plane, the crop that cannot contain the frame centre, recorded outputs of all three methods, and a
 * seeded brute-force check that the auto-crop never includes a pixel whose source position is off the sensor.
 *
 * Every refusal here is asserted to happen before a Float32Array is made, as the module promises.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Mat3 } from '../develop-color.ts';
import {
  DEFAULT_LENS_LIMITS,
  LensInputError,
  admitLensWarp,
  admitLensWarpRegion,
  computeInscribedAutoCrop,
  sensorPositionsForOutput,
  warpLensCorrected,
  type LensGeometry,
  type LensRgbImage,
  type LensWarpMethod,
  type LensWarpOptions,
} from '../lens-geometry.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

const METHODS: readonly LensWarpMethod[] = ['per-channel', 'difference-spec', 'difference-aligned'];

function geometry(overrides: Partial<LensGeometry> = {}): LensGeometry {
  return { width: 60, height: 40, k1: 0, k2: 0, k3: 0, p1: 0, p2: 0, tcaRedScale: 1, tcaBlueScale: 1, ...overrides };
}

function sourceFor(g: LensGeometry): LensRgbImage {
  const data = new Float32Array(g.width * g.height * 3);
  for (let i = 0; i < data.length; i += 1) data[i] = ((i * 37 + (i >> 3) * 11) % 211) / 210;
  return { width: g.width, height: g.height, data };
}

/** Runs `run` with every Float32Array construction counted. Build the inputs before calling. */
function counting<T>(run: () => T): { result: T | undefined; error: unknown; made: number } {
  let made = 0;
  const Original = Float32Array;
  vi.stubGlobal(
    'Float32Array',
    class extends Original {
      constructor(...args: [number]) {
        super(...args);
        made += 1;
      }
    }
  );
  let result: T | undefined;
  let error: unknown;
  try {
    result = run();
  } catch (caught) {
    error = caught;
  } finally {
    vi.unstubAllGlobals();
  }
  return { result, error, made };
}

function expectRefusal(run: () => unknown, code: string): void {
  const { error, made } = counting(run);
  expect(error).toBeInstanceOf(LensInputError);
  expect((error as LensInputError).code).toBe(code);
  expect(made).toBe(0);
}

/** A source of the size `g` declares, described by its sizes alone, as `admitLensWarp` accepts. */
function claimed(g: LensGeometry, byteLength = g.width * g.height * 3 * 4) {
  return { width: g.width, height: g.height, data: { length: g.width * g.height * 3, byteLength } };
}

describe('the shipped limits are the documented numbers', () => {
  it('are 4096 samples per side and 2^30 bytes', () => {
    expect(DEFAULT_LENS_LIMITS).toEqual({ maxSamplesPerSide: 4096, maxWorkingBytes: 1073741824 });
  });

  it('admits 4096 samples per side and refuses 4097 with the default limit', () => {
    const g = geometry({ k1: -0.02 });
    expect(computeInscribedAutoCrop(g, 4096).scale).toBeGreaterThan(0);
    for (const n of [4097, 8192]) {
      expectRefusal(() => computeInscribedAutoCrop(g, n), 'over-budget');
    }
    for (const n of [1, 0, -4, 2.5, Number.NaN]) {
      expectRefusal(() => computeInscribedAutoCrop(g, n), 'invalid-option');
    }
    expect(computeInscribedAutoCrop(g, 2).scale).toBeGreaterThan(0);
  });

  it.each(METHODS)('admits a %s warp that needs exactly 2^30 bytes and refuses one byte more', (method) => {
    const g = geometry();
    const { bytes } = admitLensWarpRegion({ x: 0, y: 0, width: g.width, height: g.height }, g, method);
    const exact = admitLensWarp(claimed(g, 2 ** 30 - bytes), g, { method });
    expect(exact.workingBytes).toBe(2 ** 30);
    expectRefusal(() => admitLensWarp(claimed(g, 2 ** 30 - bytes + 1), g, { method }), 'over-budget');
  });

  it('cannot be raised by a caller, whatever the value, and fails closed on values that are not limits', () => {
    const g = geometry();
    const { bytes } = admitLensWarpRegion({ x: 0, y: 0, width: g.width, height: g.height }, g, 'per-channel');
    const tooBig = claimed(g, 2 ** 30 - bytes + 1);
    for (const raised of [
      2 ** 30 + 1,
      2 ** 31,
      1e12,
      Number.POSITIVE_INFINITY,
      '1e12',
      '2147483648',
      null,
      undefined,
    ]) {
      const limits = { maxWorkingBytes: raised } as unknown as LensWarpOptions['limits'];
      expectRefusal(() => admitLensWarp(tooBig, g, { limits }), 'over-budget');
      const samples = { maxSamplesPerSide: raised } as unknown as Parameters<typeof computeInscribedAutoCrop>[2];
      expectRefusal(() => computeInscribedAutoCrop(g, 4097, samples), 'over-budget');
    }
    for (const closed of [Number.NaN, 0, -1, Number.NEGATIVE_INFINITY]) {
      const limits = { maxWorkingBytes: closed };
      expectRefusal(() => admitLensWarp(claimed(g), g, { limits }), 'over-budget');
      expectRefusal(() => computeInscribedAutoCrop(g, 8, { maxSamplesPerSide: closed }), 'over-budget');
    }
  });

  it('can be lowered, and a lowered limit is exact', () => {
    const g = geometry();
    const { bytes } = admitLensWarpRegion({ x: 0, y: 0, width: g.width, height: g.height }, g, 'per-channel');
    const need = bytes + g.width * g.height * 3 * 4;
    expect(admitLensWarp(claimed(g), g, { limits: { maxWorkingBytes: need } }).workingBytes).toBe(need);
    expectRefusal(() => admitLensWarp(claimed(g), g, { limits: { maxWorkingBytes: need - 1 } }), 'over-budget');
    expect(computeInscribedAutoCrop(g, 100, { maxSamplesPerSide: 100 }).scale).toBeGreaterThan(0);
    expectRefusal(() => computeInscribedAutoCrop(g, 101, { maxSamplesPerSide: 100 }), 'over-budget');
  });
});

describe('a source that is not the sensor the geometry describes', () => {
  const g = geometry();
  const samples = g.width * g.height * 3;

  it.each([
    ['rows and columns swapped, same number of values', 40, 60],
    ['half the width and twice the height', 30, 80],
    ['the right width, the wrong height', 60, 41],
    ['the right height, the wrong width', 61, 40],
  ])('refuses %s', (_label, width, height) => {
    const source = { width, height, data: new Float32Array(samples) };
    expectRefusal(() => warpLensCorrected(source, g), 'invalid-source');
    expectRefusal(() => admitLensWarp(source, g), 'invalid-source');
  });

  it('refuses a data array of the wrong length, whatever the declared size says', () => {
    for (const length of [samples - 1, samples + 1, 0]) {
      const source = { width: g.width, height: g.height, data: new Float32Array(length) };
      expectRefusal(() => warpLensCorrected(source, g), 'invalid-source');
    }
  });

  it.each([
    ['NaN', Number.NaN],
    ['negative', -1],
    ['short', samples - 1],
    ['infinite', Number.POSITIVE_INFINITY],
    ['beyond exact integers', 2 ** 53],
    ['fractional', samples + 0.5],
  ])('refuses a byte length that is %s', (_label, byteLength) => {
    expectRefusal(() => admitLensWarp(claimed(g, byteLength), g), 'invalid-source');
  });

  it('accepts the exact source, so the refusals above are not a refusal of everything', () => {
    const source = sourceFor(g);
    const result = warpLensCorrected(source, g);
    expect(result.image.data).toHaveLength(samples);
    expect(source.data.every((value, i) => Object.is(value, sourceFor(g).data[i]))).toBe(true);
  });
});

describe('vignette and upright values that are not numbers a warp can use', () => {
  const g = geometry();

  it.each(['v1', 'v2', 'v3'] as const)('refuses a vignette whose %s is not finite', (key) => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const vignette = { v1: -0.1, v2: 0, v3: 0, [key]: bad };
      const source = sourceFor(g);
      expectRefusal(() => warpLensCorrected(source, g, { vignette }), 'invalid-option');
    }
    expect(
      warpLensCorrected(sourceFor(g), g, { vignette: { v1: -0.1, v2: 0.02, v3: 0 } }).image.data.every(Number.isFinite)
    ).toBe(true);
  });

  it.each([
    ['one value too many', [1, 0, 0, 0, 1, 0, 0, 0, 1, 1]],
    ['one value too few', [1, 0, 0, 0, 1, 0, 0, 0]],
    ['an empty array', []],
    ['a NaN entry', [1, 0, 0, 0, 1, 0, 0, 0, Number.NaN]],
    ['an Infinity entry', [1, 0, 0, 0, Number.POSITIVE_INFINITY, 0, 0, 0, 1]],
    ['a singular matrix', [1, 0, 0, 0, 0, 0, 0, 0, 1]],
  ])('refuses an upright with %s', (_label, values) => {
    const upright = values as unknown as Mat3;
    const source = sourceFor(g);
    expectRefusal(() => warpLensCorrected(source, geometry({ upright }), undefined), 'invalid-geometry');
    expectRefusal(() => computeInscribedAutoCrop(geometry({ upright }), 8), 'invalid-geometry');
  });
});

describe('coverage at the edge of the sensor', () => {
  // A half pixel translation puts output pixel centres exactly on whole sensor coordinates, so the edge itself is tested.
  // An 8 by 4 sensor is used because its centre and focal length make every one of those coordinates exact in floating point.
  const half: Mat3 = [1, 0, -0.5, 0, 1, -0.5, 0, 0, 1];
  const g = geometry({ width: 8, height: 4, upright: half });
  const region = { x: -1, y: -1, width: g.width + 2, height: g.height + 2 };

  it.each(METHODS)('counts a position exactly on the sensor edge as covered, %s', (method) => {
    const source = sourceFor(g);
    const { coverage } = warpLensCorrected(source, g, { method, region });
    for (let j = 0; j < region.height; j += 1) {
      for (let i = 0; i < region.width; i += 1) {
        // Output pixel i reads sensor coordinate i (centre i - 1 + 0.5, shifted by the half pixel).
        const onSensor = i >= 0 && i <= g.width && j >= 0 && j <= g.height;
        expect(coverage[j * region.width + i], `pixel ${i},${j}`).toBe(onSensor ? 1 : 0);
      }
    }
  });
});

describe('a lens whose warped sensor cannot contain the frame centre', () => {
  it('refuses the crop instead of returning one', () => {
    const g = geometry({ k1: 0.2, principal: [90, 20] });
    const { error, made } = counting(() => computeInscribedAutoCrop(g, 16));
    expect(error).toBeInstanceOf(LensInputError);
    expect((error as LensInputError).code).toBe('invalid-geometry');
    expect((error as LensInputError).message).toMatch(/frame centre/);
    expect(made).toBe(0);
    expect(computeInscribedAutoCrop(geometry({ k1: 0.2, principal: [30, 20] }), 16).scale).toBeGreaterThan(0);
  });
});

describe('recorded outputs of every method', () => {
  // A quantised FNV-1a over the image and the coverage plane, recorded from the parent of the safety change: valid input must
  // give the same pixels. The values are rounded to 2^-16 so a last-bit change of the platform maths cannot move a hash.
  function digest(...planes: Float32Array[]): string {
    let h = 0x811c9dc5;
    for (const plane of planes) {
      for (let i = 0; i < plane.length; i += 1) {
        h ^= Math.round(plane[i] * 65536) | 0;
        h = Math.imul(h, 0x01000193) >>> 0;
      }
    }
    return h.toString(16).padStart(8, '0');
  }
  const barrel = geometry({ width: 48, height: 32, k1: -0.08, k2: 0.01, tcaRedScale: 1.002, tcaBlueScale: 0.998 });
  const pincushion = geometry({
    width: 48,
    height: 32,
    k1: 0.06,
    k2: -0.004,
    p1: 0.002,
    p2: -0.001,
    tcaRedScale: 0.9985,
    tcaBlueScale: 1.0015,
  });
  const shift = geometry({
    width: 40,
    height: 30,
    k1: -0.04,
    tcaRedScale: 1.001,
    tcaBlueScale: 0.999,
    principal: [26, 12],
    upright: [1, 0.004, 1.5, -0.003, 1, -0.75, 0.00004, -0.00002, 1],
  });
  const cases: ReadonlyArray<[string, LensGeometry, LensWarpOptions, Record<LensWarpMethod, string>]> = [
    [
      'a barrel lens over the frame',
      barrel,
      {},
      { 'per-channel': 'ee9844b5', 'difference-spec': '9f947cfa', 'difference-aligned': '791cfe47' },
    ],
    [
      'a pincushion lens with a vignette, over a region that leaves the sensor',
      pincushion,
      { region: { x: -2, y: -2, width: 40, height: 30 }, vignette: { v1: -0.3, v2: 0.05, v3: 0 } },
      { 'per-channel': '0b8021cc', 'difference-spec': 'a0e1ac97', 'difference-aligned': '1cdc7207' },
    ],
    [
      'a shifted optical centre with an upright, over an inner region',
      shift,
      { region: { x: 3, y: 2, width: 30, height: 24 } },
      { 'per-channel': '96d9fcb9', 'difference-spec': '6bc8bc9e', 'difference-aligned': 'e4a7f9d8' },
    ],
  ];

  it.each(
    cases.flatMap(([label, g, options, digests]) =>
      METHODS.map((method) => [label, method, g, options, digests[method]] as const)
    )
  )('%s, %s', (_label, method, g, options, expected) => {
    const result = warpLensCorrected(sourceFor(g), g, { ...options, method });
    expect(digest(result.image.data, result.coverage)).toBe(expected);
  });
});

describe('the conservative auto-crop never includes a pixel the sensor does not cover (seeded)', () => {
  function rng(seed: number) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** How far outside the sensor, in pixels, any channel of any sampled crop pixel reads. */
  function overshoot(g: LensGeometry, rect: { x: number; y: number; width: number; height: number }): number {
    let worst = 0;
    const visit = (x: number, y: number) => {
      const { red, green, blue } = sensorPositionsForOutput(g, x, y);
      for (const p of [red, green, blue]) worst = Math.max(worst, -p[0], -p[1], p[0] - g.width, p[1] - g.height);
    };
    const edge = 60;
    for (let i = 0; i <= edge; i += 1) {
      const t = i / edge;
      visit(rect.x + rect.width * t, rect.y);
      visit(rect.x + rect.width * t, rect.y + rect.height);
      visit(rect.x, rect.y + rect.height * t);
      visit(rect.x + rect.width, rect.y + rect.height * t);
    }
    for (let i = 0; i <= 8; i += 1)
      for (let j = 0; j <= 8; j += 1) visit(rect.x + (rect.width * i) / 8, rect.y + (rect.height * j) / 8);
    return worst;
  }

  it('over 70 random lenses, with off-centre optical centres, shift and chromatic scales', () => {
    const rand = rng(99);
    const between = (a: number, b: number) => a + (b - a) * rand();
    let cropped = 0;
    let refused = 0;
    let worst = 0;
    for (let n = 0; n < 70; n += 1) {
      const width = 100 + Math.floor(rand() * 500);
      const height = 80 + Math.floor(rand() * 400);
      const g: LensGeometry = {
        width,
        height,
        k1: between(-0.15, 0.3),
        k2: between(-0.2, 0.05),
        k3: rand() < 0.2 ? between(-0.02, 0.02) : 0,
        p1: rand() < 0.4 ? between(-0.015, 0.015) : 0,
        p2: rand() < 0.4 ? between(-0.015, 0.015) : 0,
        tcaRedScale: rand() < 0.5 ? between(0.99, 1.12) : 1,
        tcaBlueScale: rand() < 0.5 ? between(0.9, 1.01) : 1,
        ...(rand() < 0.35
          ? { principal: [width * between(-0.1, 1.1), height * between(0.3, 0.7)] as [number, number] }
          : {}),
        ...(rand() < 0.3
          ? {
              upright: [
                1,
                between(-0.03, 0.03),
                between(-8, 8),
                between(-0.03, 0.03),
                1,
                between(-8, 8),
                between(-5e-5, 5e-5),
                between(-5e-5, 5e-5),
                1,
              ] as unknown as Mat3,
            }
          : {}),
      };
      const samplesPerSide = [2, 3, 5, 16, 64][Math.floor(rand() * 5)];
      let crop;
      try {
        crop = computeInscribedAutoCrop(g, samplesPerSide);
      } catch (error) {
        expect(error).toBeInstanceOf(LensInputError);
        refused += 1;
        continue;
      }
      cropped += 1;
      worst = Math.max(worst, overshoot(g, crop.rect));
    }
    // Not vacuous: most of these lenses are croppable, and some are refused.
    expect(cropped).toBeGreaterThanOrEqual(30);
    expect(refused).toBeGreaterThanOrEqual(5);
    expect(worst).toBeLessThanOrEqual(1e-4);
  });
});
