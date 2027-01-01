/**
 * PEWORK-2076: clipping a stroke's coverage to a packed selection builds the selection's mask only where the selection
 * can reach. The oracle is the arithmetic it replaced, over a whole-raster mask, compared byte for byte.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { clipCoverageToSelection } from '../stroke-coverage.ts';
import { createSelectionAlphaMask, type SelectionProcessorSnapshot } from '../selection.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../selection-mask.ts';
import type { Size } from '../../contexts/general-types.ts';

type PackedSelection = SelectionProcessorSnapshot & {
  rasterMask: NonNullable<SelectionProcessorSnapshot['rasterMask']>;
};

const packedSelection = (
  width: number,
  height: number,
  isOn: (x: number, y: number) => boolean,
  x: number,
  y: number,
  featherRadius = 0,
  antiAlias = true
): PackedSelection => {
  const bytes = new Uint8Array(Math.ceil((width * height) / 8));
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const bit = row * width + column;
      if (isOn(column, row)) bytes[bit >>> 3] |= 1 << (bit & 7);
    }
  }
  const data = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
  return { points: [], rasterMask: { width, height, data, x, y }, featherRadius, antiAlias };
};

const clipOverWholeRaster = (
  coverage: Float32Array,
  size: Size,
  selection: SelectionProcessorSnapshot
): Float32Array | null => {
  const mask = createSelectionAlphaMask(selection, size, selection);
  let touched = false;
  for (let index = 0; index < coverage.length; index++) {
    if (!(coverage[index] > 0)) continue;
    const clipped = coverage[index] * ((mask[index] ?? 0) / 255);
    coverage[index] = clipped;
    if (clipped > 0) touched = true;
  }
  return touched ? coverage : null;
};

/** The first byte at which two fields differ, or -1. A whole-field assertion would spend minutes printing its diff. */
const firstDifferingByte = (actual: Float32Array, expected: Float32Array): number => {
  const left = new Uint8Array(actual.buffer);
  const right = new Uint8Array(expected.buffer);
  return left.length === right.length ? left.findIndex((byte, index) => byte !== right[index]) : 0;
};

/** Both the returned value and what is left in the field the caller handed over. */
const expectSameAsWholeRaster = (
  field: Float32Array,
  size: Size,
  selection: SelectionProcessorSnapshot,
  label = ''
): Float32Array | null => {
  const oracleField = field.slice();
  const oracle = clipOverWholeRaster(oracleField, size, selection);
  const actualField = field.slice();
  const actual = clipCoverageToSelection(actualField, size, selection);

  expect(actual === null, `${label}: null`).toBe(oracle === null);
  if (actual !== null) expect(actual, `${label}: returns the caller's own field`).toBe(actualField);
  expect(firstDifferingByte(actualField, oracleField), `${label}: first differing byte`).toBe(-1);
  return actual;
};

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** The smallest Float32, and one that rounds to zero once it is scaled by a partial alpha. */
const TINY = 2 ** -149;

afterEach(() => vi.unstubAllGlobals());

describe('clipCoverageToSelection with a packed selection', () => {
  it('equals the whole-raster mask for seeded placements, holes, feathers and coverage everywhere', () => {
    const random = seeded(2076);
    const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)];
    const whole = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
    let painted = 0;
    let excluded = 0;
    let clippedOutside = 0;

    for (let run = 0; run < 1500; run += 1) {
      const size = { width: whole(1, 40), height: whole(1, 30) };
      const density = pick([0, 0.2, 0.6, 1, 1]);
      const place = (extent: number) => whole(-22, extent + 4) + pick([0, 0.5, 0.25, random()]);
      const selection = packedSelection(
        whole(1, 16),
        whole(1, 16),
        () => random() < density,
        place(size.width),
        place(size.height),
        pick([0, 0, 0.5, 1, 2.5, 7, 250]),
        pick([true, false])
      );
      const field = new Float32Array(size.width * size.height);
      const everywhere = random() < 0.5;
      for (let index = 0; index < field.length; index += 1) {
        if (everywhere || random() < 0.15) field[index] = pick([1, random(), 0.5, TINY]);
      }

      const clipped = expectSameAsWholeRaster(field, size, selection, `run ${run}`);
      if (clipped === null) excluded += 1;
      else painted += 1;
      const after = field.slice();
      clipCoverageToSelection(after, size, selection);
      if (after.some((value, index) => value === 0 && field[index] > TINY)) clippedOutside += 1;
    }

    // The comparison is only worth something if both outcomes, and real clipping, were common.
    expect(painted).toBeGreaterThan(300);
    expect(excluded).toBeGreaterThan(300);
    expect(clippedOutside).toBeGreaterThan(500);
  });

  it.each([1, 250])(
    'equals the whole-raster mask with a feather of %d on a selection far from every edge',
    (feather) => {
      const size = { width: 900, height: 820 };
      const selection = packedSelection(40, 30, (x, y) => (x + y) % 9 !== 0, 430.5, 390.25, feather);

      const clipped = expectSameAsWholeRaster(new Float32Array(size.width * size.height).fill(1), size, selection);

      expect(clipped).not.toBeNull();
      // Outside the halo every positive value was cleared, not left behind.
      expect(clipped![0]).toBe(0);
      expect(clipped![clipped!.length - 1]).toBe(0);
    }
  );

  it('clears the field and returns null when the selection lies wholly outside the raster', () => {
    const size = { width: 20, height: 20 };
    const field = new Float32Array(400).fill(1);
    const selection = packedSelection(4, 4, () => true, 30, -9, 3);

    expect(clipCoverageToSelection(field, size, selection)).toBeNull();
    expect(field.every((value) => value === 0)).toBe(true);
  });

  const square = [
    { x: 2, y: 2 },
    { x: 14, y: 2 },
    { x: 14, y: 12 },
    { x: 2, y: 12 },
  ];
  const valid = packedSelection(8, 8, () => true, 3, 3, 1);
  it.each<[string, SelectionProcessorSnapshot]>([
    ['no packed mask', { points: [square], featherRadius: 1, antiAlias: true }],
    ['a placement that is not a number', { ...valid, rasterMask: { ...valid.rasterMask, x: Number.NaN } }],
    ['an unbounded placement', { ...valid, rasterMask: { ...valid.rasterMask, y: Number.NEGATIVE_INFINITY } }],
    ['a feather that is not a number', { ...valid, featherRadius: Number.NaN }],
  ])('keeps the whole-raster answer for %s', (label, selection) => {
    const size = { width: 16, height: 16 };

    expectSameAsWholeRaster(new Float32Array(256).fill(0.75), size, selection, label);
  });

  it('clips to the outline, wherever it reaches, when the packed mask cannot be read', () => {
    const size = { width: 16, height: 16 };
    // The packed rectangle lies clear of the outline, so bounds taken from it would miss the selection.
    const selection: SelectionProcessorSnapshot = {
      points: [square.map(({ x, y }) => ({ x: x / 2, y: y / 2 }))],
      rasterMask: { width: 4, height: 4, data: 'AA==AA==', x: 11, y: 11 },
      featherRadius: 0,
      antiAlias: true,
    };

    const clipped = expectSameAsWholeRaster(new Float32Array(256).fill(0.75), size, selection);

    expect(clipped?.[3 * size.width + 3]).toBe(0.75);
  });

  /** The length of every typed array made while `work` runs. */
  const allocatedDuring = (work: () => void): number[] => {
    const lengths: number[] = [];
    const counted = <T extends Uint8ArrayConstructor | Float32ArrayConstructor>(real: T): T =>
      new Proxy(real, {
        construct(target, args, newTarget) {
          const made = Reflect.construct(target, args, newTarget) as { length: number };
          lengths.push(made.length);
          return made;
        },
      });
    vi.stubGlobal('Uint8Array', counted(Uint8Array));
    vi.stubGlobal('Float32Array', counted(Float32Array));
    try {
      work();
    } finally {
      vi.unstubAllGlobals();
    }
    return lengths;
  };

  it('allocates nothing of the raster size for a small selection on a 12 MP raster', () => {
    const size = { width: 4000, height: 3000 };
    const field = new Float32Array(size.width * size.height);
    field[900 * size.width + 1010] = 1;
    field[0] = 1;
    const selection = packedSelection(128, 128, () => true, 1000.5, 900, 250);
    let result: Float32Array | null = null;

    const lengths = allocatedDuring(() => {
      result = clipCoverageToSelection(field, size, selection);
    });

    expect(result).toBe(field);
    expect(field[0]).toBe(0);
    // The halo-bounded region is about 630 x 630.
    expect(Math.max(...lengths)).toBeGreaterThan(128 * 128);
    expect(Math.max(...lengths)).toBeLessThan(700 * 700);
  });

  // PEWORK-2109: over the selection pixel limit the reach decides, not the raster.
  describe('on a raster over the selection pixel limit', () => {
    const size = { width: 4100, height: 4100 };

    /** Weights where a stroke would have them: rows through the selection, its halo and the corners. */
    const strokeOver = (x: number, y: number, reach: number) => {
      const field = new Float32Array(size.width * size.height);
      const clamp = (value: number, extent: number) => Math.min(extent - 1, Math.max(0, Math.floor(value)));
      for (let row = clamp(y - reach, size.height); row <= clamp(y + 128 + reach, size.height); row += 17) {
        for (let column = clamp(x - reach, size.width); column <= clamp(x + 128 + reach, size.width); column += 1) {
          field[row * size.width + column] = 0.75;
        }
      }
      field[0] = field[field.length - 1] = 1;
      return field;
    };

    it.each([
      ['inside, hard', 1200, 900, 0, true],
      ['inside, aliased', 1200, 900, 0, false],
      ['inside, feathered by 250', 1200, 900, 250, true],
      ['at a negative fractional origin', -6.4, -4.6, 250, true],
      ['over the far edge, fractional', 4040.5, 4061.25, 7, false],
      ['reaching no pixel', 4600, 200, 7, true],
    ])('%s: allocates by the reach and clips as the whole-raster mask does', (label, x, y, feather, antiAlias) => {
      const selection = packedSelection(128, 128, (cx, cy) => (cx * 7 + cy) % 9 !== 0, x, y, feather, antiAlias);
      const field = strokeOver(x, y, feather + 20);
      const expectedField = field.slice();
      const expected = clipOverWholeRaster(expectedField, size, selection);
      let actual: Float32Array | null = null;

      const lengths = allocatedDuring(() => {
        actual = clipCoverageToSelection(field, size, selection);
      });

      expect(actual === null, label).toBe(expected === null);
      expect(firstDifferingByte(field, expectedField), label).toBe(-1);
      expect(Math.max(0, ...lengths), label).toBeLessThanOrEqual((128 + 2 * feather + 2) ** 2);
    });

    it.each([
      ['exactly the limit', 1, MAX_RASTER_SELECTION_PIXELS],
      ['one column over it', 1.5, 4100 * 4100],
    ])('a reach of %s', (_reach, x, largest) => {
      // The region helper throws when asked for more than the limit.
      const selection = packedSelection(4096, 4096, () => true, x, 1, 0, false);
      const field = new Float32Array(size.width * size.height);
      field[0] = 1;
      field[5 * size.width + 5] = 1;

      const lengths = allocatedDuring(() => clipCoverageToSelection(field, size, selection));

      expect(Math.max(...lengths)).toBe(largest);
      expect([field[0], field[5 * size.width + 5]]).toEqual([0, 1]);
    });

    // Wide and flat, so that even such a feather reaches less than the limit: only the feather rules the region out.
    it.each([
      ['a feather the distance transform reads as unbounded', 1_000_000],
      ['a negative feather', -3],
    ])('%s keeps the whole-raster mask', (_case, feather) => {
      const flat = { width: 2_000_000, height: 10 };
      const selection = packedSelection(4, 4, () => true, 4, 4, feather);
      const field = new Float32Array(flat.width * flat.height);
      field[5 * flat.width + 5] = 1;

      const lengths = allocatedDuring(() => clipCoverageToSelection(field, flat, selection));

      expect(Math.max(...lengths)).toBe(flat.width * flat.height);
    });

    // A fractional origin, where a mask that reads a missing `antiAlias` as off differs from one that reads it as on.
    it.each(['antiAlias', 'points'] as const)('a snapshot without `%s` clips as it did', (missing) => {
      const selection = packedSelection(16, 16, () => true, 1200.4, 900);
      delete (selection as unknown as Record<string, unknown>)[missing];
      const field = strokeOver(1200, 900, 20);
      const expectedField = field.slice();
      clipOverWholeRaster(expectedField, size, selection);

      clipCoverageToSelection(field, size, selection);

      expect(firstDifferingByte(field, expectedField)).toBe(-1);
    });

    it('a size that is not a whole number of pixels keeps the whole-raster mask', () => {
      const fractional = { width: 4100.5, height: 4100 };
      const field = new Float32Array(64);
      field[0] = 1;
      const selection = packedSelection(4, 4, () => true, 0, 0);

      const lengths = allocatedDuring(() => clipCoverageToSelection(field, fractional, selection));

      expect(Math.max(...lengths)).toBeGreaterThanOrEqual(4100 * 4100);
    });
  });

  // PEWORK-2116: the ordinary marquee, one rectangle on whole pixels, is read only where it can reach.
  describe('with one rectangle on whole pixels', () => {
    const rectangle = (x: number, y: number, featherRadius = 0, antiAlias = true): SelectionProcessorSnapshot => ({
      points: [
        [
          { x, y },
          { x: x + 128, y },
          { x: x + 128, y: y + 128 },
          { x, y: y + 128 },
        ],
      ],
      featherRadius,
      antiAlias,
    });

    /** Weights over the rectangle, its halo and beyond, on some rows, and in two corners of the raster. */
    const strokeNear = (size: Size, x: number, y: number, reach: number) => {
      const field = new Float32Array(size.width * size.height);
      const clamp = (value: number, extent: number) => Math.min(extent - 1, Math.max(0, Math.floor(value)));
      for (let row = clamp(y - reach, size.height); row <= clamp(y + 128 + reach, size.height); row += 17) {
        for (let column = clamp(x - reach, size.width); column <= clamp(x + 128 + reach, size.width); column += 1) {
          field[row * size.width + column] = 0.75;
        }
      }
      field[0] = field[field.length - 1] = 1;
      return field;
    };

    const photo = { width: 4000, height: 3000 };
    const overTheLimit = { width: 4100, height: 4100 };

    it.each([
      ['inside, hard', photo, 1200, 900, 0, true],
      ['inside, aliased', photo, 1200, 900, 0, false],
      ['inside, feathered by 250', photo, 1200, 900, 250, true],
      ['over the near edge', photo, -6, -4, 250, true],
      ['over the far edge', photo, 3940, 2950, 7, false],
      ['reaching no pixel', photo, 4600, 200, 7, true],
      ['on a raster over the selection pixel limit', overTheLimit, 1200, 900, 250, true],
    ])(
      '%s: allocates by the reach and clips as the whole-raster mask does',
      (label, size, x, y, feather, antiAlias) => {
        const selection = rectangle(x, y, feather, antiAlias);
        const field = strokeNear(size, x, y, feather + 20);
        const expectedField = field.slice();
        const expected = clipOverWholeRaster(expectedField, size, selection);
        let actual: Float32Array | null = null;

        const lengths = allocatedDuring(() => {
          actual = clipCoverageToSelection(field, size, selection);
        });

        expect(actual === null, label).toBe(expected === null);
        expect(firstDifferingByte(field, expectedField), label).toBe(-1);
        expect(Math.max(0, ...lengths), label).toBeLessThanOrEqual((128 + 2 * feather + 2) ** 2);
      }
    );

    const small = { width: 640, height: 480 };
    const fractionalCorner = (): SelectionProcessorSnapshot => rectangle(100.5, 90, 2);
    const slanted = (): SelectionProcessorSnapshot => {
      const selection = rectangle(100, 90, 2);
      selection.points[0]![2] = { x: 240, y: 230 };
      return selection;
    };
    const without = (field: 'antiAlias' | 'featherRadius') => (): SelectionProcessorSnapshot => {
      const selection = rectangle(100, 90, 2);
      delete (selection as unknown as Record<string, unknown>)[field];
      return selection;
    };

    it.each([
      ['a corner between pixels', small, fractionalCorner],
      ['an outline that is not a rectangle', small, slanted],
      ['a snapshot without `antiAlias`', small, without('antiAlias')],
      ['a snapshot without `featherRadius`', small, without('featherRadius')],
      ['a negative feather', small, () => rectangle(100, 90, -3)],
      ['a feather the distance transform reads as unbounded', small, () => rectangle(100, 90, 1_000_000)],
      ['a size that is not a whole number of pixels', { width: 640.5, height: 480 }, () => rectangle(100, 90, 2)],
    ])('%s keeps the whole-raster mask', (label, size, make) => {
      const field = new Float32Array(Math.floor(size.width) * Math.floor(size.height));
      field.fill(0.5);
      const expectedField = field.slice();
      clipOverWholeRaster(expectedField, size, make());

      const lengths = allocatedDuring(() => clipCoverageToSelection(field, size, make()));

      expect(firstDifferingByte(field, expectedField), label).toBe(-1);
      expect(Math.max(...lengths), label).toBeGreaterThanOrEqual(Math.floor(size.width) * Math.floor(size.height));
    });
  });

  it('would see a whole-raster allocation if one were made', () => {
    const size = { width: 4000, height: 3000 };
    const field = new Float32Array(size.width * size.height);
    field[0] = 1;
    const selection = packedSelection(4, 4, () => true, Number.NaN, 0);

    const lengths = allocatedDuring(() => clipCoverageToSelection(field, size, selection));

    expect(Math.max(...lengths)).toBe(size.width * size.height);
  });
});
