import { afterEach, describe, expect, it, vi } from 'vitest';

import { ClonePyramid, cloneMapping, resampleClone, sampleCloneSource } from '../clone-resample.ts';
import { IDENTITY_HOMOGRAPHY } from '../homography.ts';

type Rgba = [number, number, number, number];

function makeImage(width: number, height: number, pixel: (x: number, y: number) => Rgba): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4);
  }
  return { data, width, height, colorSpace: 'srgb' } as ImageData;
}

const gradient = (x: number, y: number): Rgba => [
  (x * 37 + 11) % 256,
  (y * 53 + 7) % 256,
  (x * 13 + y * 29) % 256,
  255,
];

/**
 * Records every `Uint8ClampedArray` construction made while installed and refuses (without calling
 * the real constructor) any length that no engine could back, so a missing extent check can never
 * actually allocate gigabytes. `lengths` is what the code under test asked for.
 */
function recordAllocations(): { lengths: unknown[] } {
  const lengths: unknown[] = [];
  const Real = Uint8ClampedArray;
  class Recording extends Real {
    constructor(...args: [number]) {
      lengths.push(args[0]);
      if (typeof args[0] === 'number' && args[0] > 2 ** 31) throw new RangeError('stub: refused huge allocation');
      super(...args);
    }
  }
  vi.stubGlobal('Uint8ClampedArray', Recording);
  return { lengths };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const SOURCE = new ClonePyramid(makeImage(4, 4, gradient));
const IDENTITY = IDENTITY_HOMOGRAPHY;

describe('resampleClone valid extents', () => {
  it('copies a non-square destination byte for byte under the identity map', () => {
    const image = makeImage(5, 3, gradient);
    const out = resampleClone(new ClonePyramid(image), IDENTITY, 5, 3);
    expect(out).toBeInstanceOf(Uint8ClampedArray);
    expect(out.length).toBe(5 * 3 * 4);
    expect([...out]).toEqual([...image.data]);
  });

  it('handles a tall non-square destination (width != height, both orders)', () => {
    const image = makeImage(2, 6, gradient);
    const out = resampleClone(new ClonePyramid(image), IDENTITY, 2, 6);
    expect(out.length).toBe(2 * 6 * 4);
    expect([...out]).toEqual([...image.data]);
  });

  it('handles a 1x1 source and a 1x1 destination', () => {
    const image = makeImage(1, 1, () => [200, 100, 50, 255]);
    const out = resampleClone(new ClonePyramid(image), IDENTITY, 1, 1);
    expect([...out]).toEqual([200, 100, 50, 255]);
  });

  it('matches sampleCloneSource pixel for pixel when the destination is larger than the source', () => {
    const mapping = cloneMapping({ anchorSrc: { x: 2, y: 2 }, anchorDst: { x: 3, y: 1 }, scaleX: 1.5, scaleY: 0.75 });
    const width = 7;
    const height = 3;
    const out = resampleClone(SOURCE, mapping, width, height);
    expect(out.length).toBe(width * height * 4);
    const expected = new Uint8ClampedArray(width * height * 4);
    const rgba = new Float64Array(4);
    let inside = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!sampleCloneSource(SOURCE, mapping, x, y, rgba)) continue;
        inside++;
        expected.set(rgba, (y * width + x) * 4);
      }
    }
    expect(inside).toBeGreaterThan(0);
    expect(inside).toBeLessThan(width * height);
    expect([...out]).toEqual([...expected]);
  });
});

describe('resampleClone empty extents (documented policy: a zero-area destination is valid and empty)', () => {
  it.each([
    [0, 0],
    [0, 5],
    [5, 0],
  ])('returns an empty buffer for %sx%s without throwing', (width, height) => {
    const out = resampleClone(SOURCE, IDENTITY, width, height);
    expect(out).toBeInstanceOf(Uint8ClampedArray);
    expect(out.length).toBe(0);
  });

  it('treats negative zero as zero', () => {
    expect(resampleClone(SOURCE, IDENTITY, -0, 3).length).toBe(0);
  });

  it.each([
    [0, Number.MAX_SAFE_INTEGER],
    [Number.MAX_SAFE_INTEGER, 0],
  ])('returns before allocating sampling scratch for %sx%s', (width, height) => {
    // Refuse scratch allocation so a regression fails immediately, before any huge row loop.
    vi.stubGlobal(
      'Float64Array',
      class {
        constructor() {
          throw new Error('unexpected sampling scratch allocation');
        }
      }
    );
    let output: Uint8ClampedArray;
    try {
      output = resampleClone(SOURCE, IDENTITY, width, height);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(output.length).toBe(0);
  });
});

describe('resampleClone malformed extents', () => {
  const malformed: Array<[string, number]> = [
    ['fractional', 2.5],
    ['tiny fraction', 1.0000001],
    ['negative', -3],
    ['negative one', -1],
    ['NaN', Number.NaN],
    ['+Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['above MAX_SAFE_INTEGER', 2 ** 53],
    ['MAX_VALUE', Number.MAX_VALUE],
  ];

  describe.each(malformed)('%s (%s)', (_label, bad) => {
    it('rejects it as the width, before allocating', () => {
      const { lengths } = recordAllocations();
      expect(() => resampleClone(SOURCE, IDENTITY, bad, 2)).toThrow(RangeError);
      expect(() => resampleClone(SOURCE, IDENTITY, bad, 2)).toThrow(/width/);
      expect(lengths).toEqual([]);
    });

    it('rejects it as the height, before allocating', () => {
      const { lengths } = recordAllocations();
      expect(() => resampleClone(SOURCE, IDENTITY, 2, bad)).toThrow(RangeError);
      expect(() => resampleClone(SOURCE, IDENTITY, 2, bad)).toThrow(/height/);
      expect(lengths).toEqual([]);
    });
  });

  it('rejects paired negative dimensions whose product is positive', () => {
    const { lengths } = recordAllocations();
    expect(() => resampleClone(SOURCE, IDENTITY, -2, -3)).toThrow(RangeError);
    expect(lengths).toEqual([]);
  });

  it('rejects a fractional pair whose product is integral', () => {
    const { lengths } = recordAllocations();
    expect(() => resampleClone(SOURCE, IDENTITY, 0.5, 4)).toThrow(RangeError);
    expect(lengths).toEqual([]);
  });

  it('rejects an extent that is not a number at all', () => {
    const { lengths } = recordAllocations();
    expect(() => resampleClone(SOURCE, IDENTITY, '4' as unknown as number, 4)).toThrow(RangeError);
    expect(() => resampleClone(SOURCE, IDENTITY, 4, undefined as unknown as number)).toThrow(RangeError);
    expect(lengths).toEqual([]);
  });

  it('still validates the other extent when one is zero', () => {
    expect(() => resampleClone(SOURCE, IDENTITY, 0, 2.5)).toThrow(RangeError);
    expect(() => resampleClone(SOURCE, IDENTITY, -1, 0)).toThrow(RangeError);
  });
});

describe('resampleClone unsafe byte lengths', () => {
  it.each([
    ['2^51 x 1 (4 bytes each = 2^53)', 2 ** 51, 1],
    ['1 x 2^51', 1, 2 ** 51],
    ['2^26 x 2^26 (product past 2^53)', 2 ** 26, 2 ** 26],
    ['MAX_SAFE_INTEGER square', Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
    ['MAX_SAFE_INTEGER x 1', Number.MAX_SAFE_INTEGER, 1],
  ])('refuses %s with a RangeError and never allocates', (_label, width, height) => {
    const { lengths } = recordAllocations();
    expect(() => resampleClone(SOURCE, IDENTITY, width, height)).toThrow(RangeError);
    expect(() => resampleClone(SOURCE, IDENTITY, width, height)).toThrow(/too large|byte/);
    expect(lengths).toEqual([]);
  });

  it('refuses width*height*4 one past Number.MAX_SAFE_INTEGER and accepts the largest exact value', () => {
    // 12 * 750599937895082 = 9007199254740984 <= MAX_SAFE_INTEGER; one more column is 9007199254740996.
    const widthOk = 750599937895082;
    const refused = recordAllocations();
    expect(() => resampleClone(SOURCE, IDENTITY, widthOk + 1, 3)).toThrow(/too large|byte/);
    expect(refused.lengths).toEqual([]);

    // The exact-fit size passes validation and reaches the allocator (which the stub then declines);
    // no finer, invented cap is applied here.
    const accepted = recordAllocations();
    expect(() => resampleClone(SOURCE, IDENTITY, widthOk, 3)).toThrow(/stub: refused huge allocation/);
    expect(accepted.lengths).toEqual([widthOk * 3 * 4]);
  });

  it('accepts the very largest representable length (2^53 - 4 bytes) and refuses the next multiple of 4', () => {
    const largest = recordAllocations();
    expect(() => resampleClone(SOURCE, IDENTITY, 2 ** 51 - 1, 1)).toThrow(/stub: refused huge allocation/);
    expect(largest.lengths).toEqual([Number.MAX_SAFE_INTEGER - 3]);
    const next = recordAllocations();
    expect(() => resampleClone(SOURCE, IDENTITY, 1, 2 ** 51)).toThrow(/too large|byte/);
    expect(next.lengths).toEqual([]);
  });

  it('checks the product the same way whichever extent is the large one', () => {
    const heightOk = 750599937895082;
    const refused = recordAllocations();
    expect(() => resampleClone(SOURCE, IDENTITY, 3, heightOk + 1)).toThrow(/too large|byte/);
    expect(refused.lengths).toEqual([]);
  });

  it('allocates exactly width*height*4 bytes for an ordinary raster', () => {
    const { lengths } = recordAllocations();
    resampleClone(SOURCE, IDENTITY, 3, 2);
    expect(lengths).toEqual([24]);
  });
});
