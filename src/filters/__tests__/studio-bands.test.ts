import { describe, expect, it } from 'vitest';

import {
  DUST_AND_SCRATCHES_MAX_RADIUS,
  MEDIAN_MAX_RADIUS,
  SURFACE_BLUR_MAX_RADIUS,
  type StudioAlphaMode,
  type StudioImage8,
} from '../../util/studio-filters.ts';
import {
  STUDIO_MAX_RADIUS,
  STUDIO_UNIT_TARGET_MS,
  assertStudioFilterSpec,
  createStudioFilterJob,
  planStudioGrid,
  studioFilterBytes,
  studioFilterEstimateMs,
  studioFilterTiled,
  studioFilterWhole,
  studioPixelCostNs,
  studioUnitSize,
  type StudioFilterSpec,
} from '../studio-bands.ts';

/**
 * PEWORK-248: the unit splitter. Its whole claim is that the units' pieces join into exactly the
 * bytes the util's whole-raster call returns, so the matrices below are wide: odd sizes, one-pixel
 * units, units larger than the raster, windows larger than the raster, every alpha mode, and
 * images with transparent, partly transparent and noisy pixels so that a window that reaches one
 * pixel too far or too short changes a byte.
 */

const ALPHA_MODES: readonly StudioAlphaMode[] = ['ignore-transparent', 'independent', 'preserve'];

/** mulberry32, so every image is reproducible. */
const makeRandom = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Random RGBA; a quarter of the pixels are fully transparent and a quarter partly so. */
const randomImage = (seed: number, width: number, height: number): StudioImage8 => {
  const rand = makeRandom(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const roll = rand();
    data[i * 4] = Math.floor(rand() * 256);
    data[i * 4 + 1] = Math.floor(rand() * 256);
    data[i * 4 + 2] = Math.floor(rand() * 256);
    data[i * 4 + 3] = roll < 0.25 ? 0 : roll < 0.5 ? Math.floor(rand() * 256) : 255;
  }
  return { width, height, data };
};

/** A smooth ramp with a hard edge and a few outliers: structure the filters actually change. */
const structuredImage = (width: number, height: number): StudioImage8 => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const edge = x * 2 >= width ? 90 : 0;
      data[i] = Math.min(255, Math.floor((x * 120) / Math.max(1, width)) + edge);
      data[i + 1] = Math.min(255, Math.floor((y * 120) / Math.max(1, height)) + edge);
      data[i + 2] = (x + y) % 7 === 0 ? 250 : 40;
      data[i + 3] = y % 5 === 4 ? 128 : 255;
    }
  }
  return { width, height, data };
};

/** The first index at which two byte arrays differ, or -1. */
const firstDifference = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  if (a.length !== b.length) return Math.min(a.length, b.length);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return i;
  return -1;
};

/** Runs every unit of a job and returns its result. */
const runAll = (job: ReturnType<typeof createStudioFilterJob>): Uint8ClampedArray => {
  for (let index = 0; index < job.unitCount; index++) job.runUnit(index);
  const result = job.result();
  job.dispose();
  return result;
};

const SIZES: readonly (readonly [number, number])[] = [
  [1, 1],
  [2, 3],
  [7, 5],
  [13, 9],
  [3, 31],
  [32, 3],
  [17, 17],
];

/** Radii per kind: small, one past the unit, and (for the median) a window far larger than the raster. */
const SPECS: readonly StudioFilterSpec[] = [
  { kind: 'median', radius: 1 },
  { kind: 'median', radius: 3 },
  { kind: 'median', radius: 40 },
  { kind: 'surface-blur', radius: 1, threshold: 255 },
  { kind: 'surface-blur', radius: 3, threshold: 60 },
  { kind: 'surface-blur', radius: 6, threshold: 25 },
  { kind: 'dust-and-scratches', radius: 1, threshold: 0 },
  { kind: 'dust-and-scratches', radius: 4, threshold: 20 },
  { kind: 'dust-and-scratches', radius: 16, threshold: 128 },
];

const describeSpec = (spec: StudioFilterSpec) =>
  `${spec.kind} r=${spec.radius}${'threshold' in spec ? ` t=${spec.threshold}` : ''}`;

describe('planStudioGrid', () => {
  it('cuts the raster into cells that cover every pixel exactly once, left to right then top to bottom', () => {
    for (const [width, height] of SIZES) {
      for (const [unitWidth, unitHeight] of [
        [1, 1],
        [2, 3],
        [width, 1],
        [5, height],
        [width, height],
        [width + 4, height + 4],
        [3, 7],
      ] as const) {
        const grid = planStudioGrid(width, height, unitWidth, unitHeight);
        const seen = new Uint8Array(width * height);
        let previous: { x0: number; y0: number } | null = null;
        for (let index = 0; index < grid.count; index++) {
          const { x0, y0, x1, y1 } = grid.rect(index);
          expect(x1 - x0, `unit ${index} is no wider than asked`).toBeLessThanOrEqual(unitWidth);
          expect(y1 - y0, `unit ${index} is no taller than asked`).toBeLessThanOrEqual(unitHeight);
          expect(x1).toBeGreaterThan(x0);
          expect(y1).toBeGreaterThan(y0);
          for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) seen[y * width + x] += 1;
          if (previous) expect(y0 > previous.y0 || (y0 === previous.y0 && x0 > previous.x0)).toBe(true);
          previous = { x0, y0 };
        }
        expect(Array.from(new Set(seen)), `${width}x${height} in ${unitWidth}x${unitHeight}`).toEqual([1]);
        expect(grid.count).toBe(Math.ceil(width / unitWidth) * Math.ceil(height / unitHeight));
      }
    }
  });

  it('puts the smaller cells on the right and bottom edges', () => {
    const grid = planStudioGrid(10, 7, 4, 3);
    expect(grid.columns).toBe(3);
    expect(grid.rows).toBe(3);
    expect(grid.rect(0)).toEqual({ x0: 0, y0: 0, x1: 4, y1: 3 });
    expect(grid.rect(2)).toEqual({ x0: 8, y0: 0, x1: 10, y1: 3 });
    expect(grid.rect(8)).toEqual({ x0: 8, y0: 6, x1: 10, y1: 7 });
  });

  it('has no cells for an empty raster, and refuses a bad size or an index outside the grid', () => {
    expect(planStudioGrid(0, 5, 2, 2).count).toBe(0);
    expect(planStudioGrid(5, 0, 2, 2).count).toBe(0);
    expect(() => planStudioGrid(-1, 5, 2, 2)).toThrow(RangeError);
    expect(() => planStudioGrid(5.5, 5, 2, 2)).toThrow(RangeError);
    expect(() => planStudioGrid(5, 5, 0, 2)).toThrow(RangeError);
    expect(() => planStudioGrid(5, 5, 2, 1.5)).toThrow(RangeError);
    const grid = planStudioGrid(4, 4, 2, 2);
    expect(() => grid.rect(-1)).toThrow(RangeError);
    expect(() => grid.rect(4)).toThrow(RangeError);
    expect(() => grid.rect(0.5)).toThrow(RangeError);
  });
});

describe('the units join into the whole-raster result, byte for byte', () => {
  it.each(SPECS.map((spec) => [describeSpec(spec), spec] as const))(
    '%s: every alpha mode, odd sizes, one-pixel and oversized units',
    (_name, spec) => {
      for (const [width, height] of SIZES) {
        const images = [randomImage(width * 131 + height, width, height), structuredImage(width, height)];
        for (const image of images) {
          const shapes = [
            [1, 1],
            [3, 2],
            [width, 1],
            [5, height],
            [width, height],
            [width + 3, height + 3],
          ] as const;
          for (const alphaMode of ALPHA_MODES) {
            const whole = studioFilterWhole(image, spec, alphaMode).data;
            for (const [unitWidth, unitHeight] of shapes) {
              // One-pixel units on the big windows are slow and add nothing the others do not show.
              if (unitWidth === 1 && 'threshold' in spec && spec.kind !== 'surface-blur' && width * height > 100)
                continue;
              const job = createStudioFilterJob(image, spec, { alphaMode, unitWidth, unitHeight });
              const joined = runAll(job);
              expect(
                firstDifference(joined, whole),
                `${describeSpec(spec)} ${alphaMode} ${width}x${height} units ${unitWidth}x${unitHeight}`
              ).toBe(-1);
            }
          }
        }
      }
    }
  );

  it('also agrees with the util’s own tiled mode', () => {
    const image = randomImage(5, 23, 19);
    for (const spec of [SPECS[1]!, SPECS[4]!, SPECS[7]!]) {
      for (const alphaMode of ALPHA_MODES) {
        const tiled = studioFilterTiled(image, spec, 6, alphaMode).data;
        const joined = runAll(createStudioFilterJob(image, spec, { alphaMode, unitWidth: 7, unitHeight: 4 }));
        expect(firstDifference(joined, tiled), `${describeSpec(spec)} ${alphaMode}`).toBe(-1);
      }
    }
  });

  it('is exact with the default unit sizes on a photograph-like raster with a transparent band', () => {
    const width = 96;
    const height = 64;
    const image = randomImage(11, width, height);
    for (const spec of [SPECS[0]!, SPECS[3]!, SPECS[5]!, SPECS[7]!]) {
      const job = createStudioFilterJob(image, spec);
      expect(job.unitCount, describeSpec(spec)).toBeGreaterThan(0);
      const joined = runAll(job);
      expect(firstDifference(joined, studioFilterWhole(image, spec).data), describeSpec(spec)).toBe(-1);
    }
  });

  it('runs the units in any order and still joins exactly', () => {
    const image = randomImage(3, 15, 11);
    const spec = SPECS[4]!;
    const job = createStudioFilterJob(image, spec, { unitWidth: 4, unitHeight: 3 });
    const order = Array.from({ length: job.unitCount }, (_, index) => index).reverse();
    for (const index of order) job.runUnit(index);
    expect(firstDifference(job.result(), studioFilterWhole(image, spec).data)).toBe(-1);
  });

  it('does not change its input, and accepts a plain Uint8Array like the util', () => {
    const image = randomImage(9, 12, 10);
    const copy = image.data.slice();
    runAll(createStudioFilterJob(image, SPECS[4]!, { unitWidth: 5, unitHeight: 4 }));
    expect(firstDifference(image.data, copy)).toBe(-1);

    const plain: StudioImage8 = { width: 12, height: 10, data: new Uint8Array(image.data) };
    const joined = runAll(createStudioFilterJob(plain, SPECS[1]!, { unitWidth: 5, unitHeight: 4 }));
    expect(firstDifference(joined, studioFilterWhole(plain, SPECS[1]!).data)).toBe(-1);
  });

  it('leaves an empty raster empty', () => {
    for (const [width, height] of [
      [0, 0],
      [0, 4],
      [4, 0],
    ] as const) {
      const image: StudioImage8 = { width, height, data: new Uint8ClampedArray(0) };
      const job = createStudioFilterJob(image, SPECS[1]!);
      expect(job.unitCount).toBe(0);
      expect(job.result()).toHaveLength(0);
    }
  });

  it('studioFilterBytes is the util’s bytes as a Uint8ClampedArray', () => {
    const image = randomImage(2, 8, 6);
    const bytes = studioFilterBytes(
      { width: 8, height: 6, data: image.data as Uint8ClampedArray },
      { kind: 'median', radius: 2 }
    );
    expect(bytes).toBeInstanceOf(Uint8ClampedArray);
    expect(firstDifference(bytes, studioFilterWhole(image, { kind: 'median', radius: 2 }).data)).toBe(-1);
  });
});

describe('identity settings', () => {
  it('radius 0, and Surface Blur threshold 0, return the pixels untouched with no unit to run', () => {
    const image = randomImage(4, 9, 7);
    for (const spec of [
      { kind: 'median', radius: 0 },
      { kind: 'surface-blur', radius: 0, threshold: 40 },
      { kind: 'surface-blur', radius: 5, threshold: 0 },
      { kind: 'dust-and-scratches', radius: 0, threshold: 40 },
    ] as const satisfies readonly StudioFilterSpec[]) {
      const job = createStudioFilterJob(image, spec);
      expect(job.unitCount, describeSpec(spec)).toBe(0);
      const result = job.result();
      expect(result).not.toBe(image.data);
      expect(firstDifference(result, image.data), describeSpec(spec)).toBe(-1);
      expect(firstDifference(result, studioFilterWhole(image, spec).data), describeSpec(spec)).toBe(-1);
      expect(() => job.runUnit(0)).toThrow(RangeError);
    }
  });

  it('Dust and Scratches at threshold 0 is not the identity: it is the plain median', () => {
    const image = randomImage(8, 11, 9);
    const dust = runAll(createStudioFilterJob(image, { kind: 'dust-and-scratches', radius: 2, threshold: 0 }));
    const median = studioFilterWhole(image, { kind: 'median', radius: 2 }).data;
    expect(firstDifference(dust, median)).toBe(-1);
    expect(firstDifference(dust, image.data)).not.toBe(-1);
  });
});

describe('the job’s own accounting', () => {
  const image = randomImage(6, 10, 8);
  const spec: StudioFilterSpec = { kind: 'median', radius: 2 };
  const make = () => createStudioFilterJob(image, spec, { unitWidth: 5, unitHeight: 4 });

  it('refuses a result before every unit has run, so a partial raster cannot leave', () => {
    const job = make();
    expect(job.unitCount).toBe(4);
    expect(() => job.result()).toThrow('Only 0 of 4 units have run.');
    job.runUnit(0);
    job.runUnit(1);
    job.runUnit(2);
    expect(() => job.result()).toThrow('Only 3 of 4 units have run.');
    job.runUnit(3);
    expect(job.result()).toHaveLength(image.data.length);
  });

  it('refuses a unit that has already run, and a unit that does not exist', () => {
    const job = make();
    job.runUnit(2);
    expect(() => job.runUnit(2)).toThrow('Unit 2 has already run.');
    expect(() => job.runUnit(4)).toThrow(RangeError);
    expect(() => job.runUnit(-1)).toThrow(RangeError);
  });

  it('after dispose, runs nothing and returns nothing', () => {
    const job = make();
    job.runUnit(0);
    job.dispose();
    expect(() => job.runUnit(1)).toThrow('disposed');
    expect(() => job.result()).toThrow('disposed');
    job.dispose();
  });

  it('keeps the result it handed out alive after dispose: the job drops its own references only', () => {
    const job = make();
    for (let index = 0; index < job.unitCount; index++) job.runUnit(index);
    const result = job.result();
    const copy = result.slice();
    job.dispose();
    expect(firstDifference(result, copy)).toBe(-1);
  });

  it('does not count a unit that threw: its result is still missing', () => {
    const job = createStudioFilterJob(image, spec, { unitWidth: 5, unitHeight: 4 });
    job.runUnit(0);
    expect(() => job.runUnit(99)).toThrow(RangeError);
    expect(() => job.result()).toThrow('Only 1 of 4 units have run.');
  });
});

describe('the job’s pinned filter parameters', () => {
  it.each([
    ['surface-blur', 'radius'],
    ['surface-blur', 'threshold'],
    ['dust-and-scratches', 'radius'],
    ['dust-and-scratches', 'threshold'],
  ] as const)('keeps %s %s across units', (kind, parameter) => {
    const image = structuredImage(12, 8);
    const spec = { kind, radius: 2, threshold: 45 };
    const expected = studioFilterWhole(image, { ...spec }).data;
    const changed = { ...spec, ...(parameter === 'radius' ? { radius: 1 } : { threshold: 200 }) };
    expect(firstDifference(expected, studioFilterWhole(image, changed).data)).not.toBe(-1);
    const job = createStudioFilterJob(image, spec, { unitWidth: 6, unitHeight: 4 });
    expect(job.unitCount).toBe(4);
    job.runUnit(0);
    spec.radius = changed.radius;
    spec.threshold = changed.threshold;
    for (let index = 1; index < job.unitCount; index++) job.runUnit(index);
    expect(firstDifference(job.result(), expected)).toBe(-1);
    job.dispose();
  });

  it('pins the median radius too', () => {
    const image = structuredImage(12, 8);
    const spec = { kind: 'median' as const, radius: 2 };
    const expected = studioFilterWhole(image, { ...spec }).data;
    const job = createStudioFilterJob(image, spec, { unitWidth: 6, unitHeight: 4 });
    job.runUnit(0);
    spec.radius = 1;
    expect(firstDifference(expected, studioFilterWhole(image, spec).data)).not.toBe(-1);
    for (let index = 1; index < job.unitCount; index++) job.runUnit(index);
    expect(firstDifference(job.result(), expected)).toBe(-1);
    job.dispose();
  });
});

describe('specs and sizes are refused as the util refuses them', () => {
  const image = randomImage(1, 4, 4);
  const invalid: readonly StudioFilterSpec[] = [
    { kind: 'median', radius: -1 },
    { kind: 'median', radius: 1.5 },
    { kind: 'median', radius: MEDIAN_MAX_RADIUS + 1 },
    { kind: 'surface-blur', radius: SURFACE_BLUR_MAX_RADIUS + 1, threshold: 10 },
    { kind: 'surface-blur', radius: 2, threshold: -1 },
    { kind: 'surface-blur', radius: 2, threshold: 256 },
    { kind: 'surface-blur', radius: 2, threshold: Number.NaN },
    { kind: 'dust-and-scratches', radius: DUST_AND_SCRATCHES_MAX_RADIUS + 1, threshold: 10 },
    { kind: 'dust-and-scratches', radius: 2, threshold: 256 },
    { kind: 'dust-and-scratches', radius: Number.NaN, threshold: 10 },
  ];

  it.each(invalid.map((spec) => [describeSpec(spec), spec] as const))('%s', (_name, spec) => {
    expect(() => studioFilterWhole(image, spec)).toThrow(RangeError);
    expect(() => createStudioFilterJob(image, spec)).toThrow(RangeError);
    expect(() => assertStudioFilterSpec(spec)).toThrow(RangeError);
  });

  it('accepts the largest radius of each kind, and takes its cap from the util', () => {
    expect(STUDIO_MAX_RADIUS).toEqual({
      median: MEDIAN_MAX_RADIUS,
      'surface-blur': SURFACE_BLUR_MAX_RADIUS,
      'dust-and-scratches': DUST_AND_SCRATCHES_MAX_RADIUS,
    });
    expect([MEDIAN_MAX_RADIUS, SURFACE_BLUR_MAX_RADIUS, DUST_AND_SCRATCHES_MAX_RADIUS]).toEqual([100, 64, 16]);
    expect(() => assertStudioFilterSpec({ kind: 'median', radius: 100 })).not.toThrow();
    expect(() => assertStudioFilterSpec({ kind: 'surface-blur', radius: 64, threshold: 255 })).not.toThrow();
    expect(() => assertStudioFilterSpec({ kind: 'dust-and-scratches', radius: 16, threshold: 0 })).not.toThrow();
  });

  it('refuses a raster whose data is not width * height * 4, and half a unit size', () => {
    expect(() =>
      createStudioFilterJob({ width: 3, height: 3, data: new Uint8ClampedArray(35) }, { kind: 'median', radius: 1 })
    ).toThrow(RangeError);
    expect(() => createStudioFilterJob(image, { kind: 'median', radius: 1 }, { unitWidth: 2 })).toThrow(RangeError);
    expect(() => createStudioFilterJob(image, { kind: 'median', radius: 1 }, { unitHeight: 2 })).toThrow(RangeError);
    expect(() => createStudioFilterJob(image, { kind: 'median', radius: 1 }, { unitWidth: 0, unitHeight: 2 })).toThrow(
      RangeError
    );
  });
});

describe('cost model and unit sizes', () => {
  it('prices Surface Blur by its window: 16 ns a tap and 200 ns a pixel, over the util’s offsets', () => {
    // 5, 13 and 797 are the numbers of lattice points with dx*dx + dy*dy <= r*r.
    expect(studioPixelCostNs({ kind: 'surface-blur', radius: 1, threshold: 10 })).toBe(200 + 16 * 5);
    expect(studioPixelCostNs({ kind: 'surface-blur', radius: 2, threshold: 10 })).toBe(200 + 16 * 13);
    expect(studioPixelCostNs({ kind: 'surface-blur', radius: 16, threshold: 10 })).toBe(200 + 16 * 797);
  });

  it('prices Median and Dust and Scratches by a base and a small rise with the radius', () => {
    expect(studioPixelCostNs({ kind: 'median', radius: 10 })).toBe(600 + 22 * 10);
    expect(studioPixelCostNs({ kind: 'dust-and-scratches', radius: 16, threshold: 0 })).toBe(600 + 22 * 16);
  });

  it('grows with the radius for every kind', () => {
    for (const kind of ['median', 'surface-blur', 'dust-and-scratches'] as const) {
      let previous = 0;
      for (let radius = 1; radius <= STUDIO_MAX_RADIUS[kind]; radius++) {
        const cost = studioPixelCostNs({ kind, radius, threshold: 10 } as StudioFilterSpec);
        expect(cost, `${kind} r=${radius}`).toBeGreaterThan(previous);
        previous = cost;
      }
    }
  });

  it('estimates the measured anchors: Surface Blur r=16 about 13 s a megapixel, Median r=10 about 0.8 s', () => {
    expect(studioFilterEstimateMs({ kind: 'surface-blur', radius: 16, threshold: 30 }, 1_000_000)).toBeCloseTo(
      12_952,
      6
    );
    expect(studioFilterEstimateMs({ kind: 'median', radius: 10 }, 1_000_000)).toBeCloseTo(820, 6);
    expect(studioFilterEstimateMs({ kind: 'median', radius: 10 }, 0)).toBe(0);
  });

  it('sizes a unit to cost about the target: whole rows where a row is cheap, a few pixels where it is not', () => {
    const rowCheap = studioUnitSize({ kind: 'median', radius: 1 }, 4000, 3000);
    expect(rowCheap.unitWidth).toBe(4000);
    expect(rowCheap.unitHeight).toBe(1);

    const wide = studioUnitSize({ kind: 'surface-blur', radius: 16, threshold: 30 }, 4000, 3000);
    expect(wide).toEqual({ unitWidth: 231, unitHeight: 1 });

    const dear = studioUnitSize({ kind: 'surface-blur', radius: 64, threshold: 30 }, 4000, 3000);
    expect(dear.unitHeight).toBe(1);
    expect(dear.unitWidth).toBeLessThan(20);

    const cheapSmall = studioUnitSize({ kind: 'dust-and-scratches', radius: 1, threshold: 0 }, 100, 50);
    expect(cheapSmall.unitWidth).toBe(100);
    expect(cheapSmall.unitHeight).toBeGreaterThan(1);
  });

  it('keeps every unit within the target cost and the raster, for every kind and radius at 12 MP', () => {
    const targetNs = STUDIO_UNIT_TARGET_MS * 1e6;
    for (const kind of ['median', 'surface-blur', 'dust-and-scratches'] as const) {
      for (const radius of [1, 2, 5, 10, 16, STUDIO_MAX_RADIUS[kind]]) {
        const spec = { kind, radius, threshold: 20 } as StudioFilterSpec;
        const { unitWidth, unitHeight } = studioUnitSize(spec, 4000, 3000);
        const cost = studioPixelCostNs(spec);
        expect(unitWidth, `${kind} r=${radius}`).toBeLessThanOrEqual(4000);
        expect(unitHeight, `${kind} r=${radius}`).toBeLessThanOrEqual(3000);
        // Within the target, except when a single pixel (or the filter's minimum width) already costs more.
        const minWidth = kind === 'surface-blur' ? 1 : 2 * (2 * radius + 1);
        if (unitWidth > minWidth)
          expect(unitWidth * unitHeight * cost, `${kind} r=${radius}`).toBeLessThanOrEqual(targetNs);
        // And not wastefully small: at least half the target unless the raster's width caps it.
        if (unitWidth < 4000 && unitWidth >= minWidth) {
          expect(unitWidth * unitHeight * cost, `${kind} r=${radius}`).toBeGreaterThan(targetNs / 2);
        }
      }
    }
  });

  it('keeps Median and Dust and Scratches units at least two windows wide, so the histogram rebuild stays small', () => {
    const narrow = studioUnitSize({ kind: 'median', radius: 100 }, 4000, 3000, 0.1);
    expect(narrow).toEqual({ unitWidth: 402, unitHeight: 1 });
    const surface = studioUnitSize({ kind: 'surface-blur', radius: 64, threshold: 9 }, 4000, 3000, 0.0001);
    expect(surface).toEqual({ unitWidth: 1, unitHeight: 1 });
  });

  it('sizes an empty or one-pixel raster without dividing by zero', () => {
    expect(studioUnitSize({ kind: 'median', radius: 3 }, 0, 0)).toEqual({ unitWidth: 1, unitHeight: 1 });
    expect(studioUnitSize({ kind: 'surface-blur', radius: 3, threshold: 5 }, 1, 1)).toEqual({
      unitWidth: 1,
      unitHeight: 1,
    });
  });
});
