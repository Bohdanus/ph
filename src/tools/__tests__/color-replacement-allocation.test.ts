import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createBoundedColorReplacementPlan,
  applyColorReplacementPlan,
  createColorReplacementPlan,
  COLOR_REPLACEMENT_MAX_STAGING_PIXELS,
  type ColorReplacementToolArgs,
} from '../colorReplacement.ts';
import { defaultSettings } from '../settings.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

const TYPED_ARRAY_NAMES = ['Float64Array', 'Float32Array', 'Uint8Array', 'Int32Array', 'Uint8ClampedArray'] as const;
type TypedArrayName = (typeof TYPED_ARRAY_NAMES)[number];

type Allocation = { constructor: TypedArrayName; bytes: number };

type BufferConstructor = new (...args: unknown[]) => ArrayBufferView;

const SIDE = 64;
const PIXELS = SIDE * SIDE;
/** What the blur holds at Smoothness 25, a radius of 6 pixels: 13 rows of floats and one row of double sums. */
const RING_BYTES = 13 * SIDE * 4 + SIDE * 8;

/**
 * A SIDE x SIDE blue field with a green stripe, built once before any stubbing so the fixture's own
 * typed-array construction is never counted.
 */
const buildImage = (): ImageData => {
  const data = new Uint8ClampedArray(PIXELS * 4);
  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) {
      const offset = (y * SIDE + x) * 4;
      const green = x >= 40 && x < 48;
      data[offset] = green ? 0 : 20;
      data[offset + 1] = green ? 255 : 20;
      data[offset + 2] = green ? 0 : 200;
      data[offset + 3] = 255;
    }
  }
  return { width: SIDE, height: SIDE, data } as unknown as ImageData;
};

/**
 * Replaces each typed-array global with a recording constructor for the duration of `run`, then
 * restores the originals. Every allocation keeps its real `byteLength`, so behaviour is unchanged. A view over an
 * existing buffer allocates nothing and is not logged.
 */
const recordAllocations = (run: () => void): Allocation[] => {
  const log: Allocation[] = [];

  for (const name of TYPED_ARRAY_NAMES) {
    const Original = globalThis[name] as unknown as BufferConstructor;
    class Recording {
      constructor(...args: unknown[]) {
        const array = new Original(...args);
        if (Object.prototype.toString.call(args[0]) !== '[object ArrayBuffer]')
          log.push({ constructor: name, bytes: array.byteLength });
        return array as unknown as Recording;
      }
    }
    vi.stubGlobal(name, Recording);
  }

  try {
    run();
  } finally {
    vi.unstubAllGlobals();
  }

  return log;
};

const argsFor = (limits: ColorReplacementToolArgs['limits'], smoothness: number): ColorReplacementToolArgs => ({
  ...defaultSettings['color-replacement'],
  color: '#ff0000',
  alpha: 1,
  lineWidth: 10,
  limits,
  smoothness,
  sampleColor: { r: 20, g: 20, b: 200, a: 255 },
  points: [{ x: 20.5, y: 32.5 }],
});

const measure = (
  limits: ColorReplacementToolArgs['limits'],
  smoothness: number,
  sampleColor: ColorReplacementToolArgs['sampleColor'] = argsFor(limits, smoothness).sampleColor
) => {
  const image = buildImage();
  const args = { ...argsFor(limits, smoothness), sampleColor };
  let changed = 0;

  const allocations = recordAllocations(() => {
    const plan = createColorReplacementPlan(image, args);
    if (plan) {
      applyColorReplacementPlan(image, plan, args);
      changed = plan.changedPixelCount;
    }
  });

  const bytes = allocations.reduce((sum, allocation) => sum + allocation.bytes, 0);
  return { allocations, changed, bytesPerPixel: bytes / PIXELS };
};

describe('Color Replacement allocation footprint (measured in the test)', () => {
  it('contiguous, smoothness 0: the flood queue reuses the strength buffer (PEWORK-2240)', () => {
    const result = measure('contiguous', 0);

    expect(result.changed).toBeGreaterThan(0);
    expect(result.allocations.map((allocation) => allocation.constructor).sort()).toEqual(
      ['Float32Array', 'Uint8Array'].sort()
    );
    expect(result.bytesPerPixel).toBe(5);
  });

  it('discontinuous, smoothness 0: no flood queue', () => {
    const result = measure('discontinuous', 0);

    expect(result.changed).toBeGreaterThan(0);
    expect(result.allocations.map((allocation) => allocation.constructor).sort()).toEqual(
      ['Float32Array', 'Uint8Array'].sort()
    );
    expect(result.bytesPerPixel).toBe(5);
  });

  it('contiguous, smoothness 25: adds the blur’s ring of rows, not a second Float32 buffer', () => {
    const result = measure('contiguous', 25);

    expect(result.changed).toBeGreaterThan(0);
    expect(result.bytesPerPixel * PIXELS).toBe(5 * PIXELS + RING_BYTES);
  });

  it('contiguous, nothing under the brush matches the sample: only the eligibility bytes are allocated', () => {
    const result = measure('contiguous', 0, { r: 255, g: 255, b: 255, a: 255 });

    expect(result.changed).toBe(0);
    expect(result.allocations.map((allocation) => allocation.constructor)).toEqual(['Uint8Array']);
    expect(result.bytesPerPixel).toBe(1);
  });

  it('discontinuous, smoothness 25: Float32 coverage + Uint8 eligibility + the blur’s ring of rows', () => {
    const result = measure('discontinuous', 25);

    expect(result.changed).toBeGreaterThan(0);
    expect(result.bytesPerPixel * PIXELS).toBe(5 * PIXELS + RING_BYTES);
  });
});

describe('Color Replacement admission boundary (from reading the code, checked without allocating)', () => {
  /**
   * The budget check runs before any buffer is allocated, and a null `sampleColor` returns before
   * the coverage buffer is created. The zero-length `data` is therefore never read, so no large
   * buffer is needed to exercise the admission check.
   */
  const sizedImage = (width: number, height: number): ImageData =>
    ({ width, height, data: new Uint8ClampedArray(0) }) as unknown as ImageData;
  const unsampledArgs = { ...argsFor('contiguous', 0), sampleColor: null, points: [] };

  it('accepts a raster of exactly COLOR_REPLACEMENT_MAX_STAGING_PIXELS pixels', () => {
    expect(COLOR_REPLACEMENT_MAX_STAGING_PIXELS).toBe(8_388_608);
    expect(() => createColorReplacementPlan(sizedImage(4096, 2048), unsampledArgs)).not.toThrow();
    expect(createColorReplacementPlan(sizedImage(4096, 2048), unsampledArgs)).toBeNull();
  });

  it('refuses a raster of one pixel more', () => {
    expect(() => createColorReplacementPlan(sizedImage(8_388_609, 1), unsampledArgs)).toThrow(RangeError);
  });
});

describe('a stroke that cannot reach the raster', () => {
  const STRIPE = { r: 0, g: 255, b: 0, a: 255 };
  const planFor = (limits: ColorReplacementToolArgs['limits'], points: ColorReplacementToolArgs['points']) => {
    const image = buildImage();
    let plan: ReturnType<typeof createColorReplacementPlan> = null;
    const log = recordAllocations(() => {
      plan = createColorReplacementPlan(image, { ...argsFor(limits, 25), sampleColor: STRIPE, points });
    });
    return {
      plan: plan as ReturnType<typeof createColorReplacementPlan>,
      planes: log.filter((a) => a.bytes >= PIXELS),
    };
  };

  // The brush radius is 10, so each of these ends more than a radius outside one side.
  const OFF: [string, ColorReplacementToolArgs['points']][] = [
    ['left', [{ x: -11, y: 30 }]],
    ['right', [{ x: SIDE + 11, y: 30 }]],
    ['above', [{ x: 30, y: -11 }]],
    ['below', [{ x: 30, y: SIDE + 11 }]],
    [
      'left, along a segment',
      [
        { x: -40, y: -5 },
        { x: -12, y: 200 },
      ],
    ],
  ];

  it.each(['contiguous', 'discontinuous'] as const)('plans nothing and makes no plane for a %s stroke', (limits) => {
    for (const [side, points] of OFF) {
      const { plan, planes } = planFor(limits, points);
      expect(plan, side).toBeNull();
      expect(planes, side).toEqual([]);
    }
  });

  it.each(['contiguous', 'discontinuous'] as const)(
    'still plans a %s stroke whose segment crosses the raster between two outside ends',
    (limits) => {
      const { plan } = planFor(limits, [
        { x: -30, y: 30 },
        { x: SIDE + 30, y: 30 },
      ]);
      expect(plan!.changedPixelCount).toBeGreaterThan(0);
    }
  );

  // The planner the tool area asks on release.
  it.each(['contiguous', 'discontinuous'] as const)('plans nothing on release either, for a %s stroke', (limits) => {
    for (const [side, points] of OFF) {
      let plan: unknown = 'unasked';
      const log = recordAllocations(() => {
        plan = createBoundedColorReplacementPlan(buildImage(), {
          ...argsFor(limits, 25),
          sampleColor: STRIPE,
          points,
        });
      });
      expect(plan, side).toBeNull();
      // The image itself is the only thing the size of the raster.
      expect(log.filter((a) => a.bytes >= PIXELS).length, side).toBe(1);
    }
  });

  // A point with no bounds says nothing about where the brush was, so the whole raster is looked at, as before.
  it('does not rule out a stroke with a point that is not a number', () => {
    const { planes } = planFor('contiguous', [
      { x: Number.NaN, y: 30 },
      { x: -100, y: 30 },
    ]);
    expect(planes.length).toBeGreaterThan(0);
  });

  it('still plans a stroke that only just reaches in from outside', () => {
    const { plan } = planFor('contiguous', [{ x: 44, y: -9 }]);
    expect(plan!.changedPixelCount).toBeGreaterThan(0);
  });
});
