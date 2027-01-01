/**
 * Pins the fill-grade contract of `src/util/floodFill.ts`: a 0-255 tolerance, a 4-D RGBA
 * distance, a 4-connected flood, holes kept in the mask, and `null` in place of an empty mask.
 *
 * The wand also folds alpha into its distance but clamps tolerance to 0-100; fill uses its own
 * 0-255 scale. Both entry points preserve holes in their own representations: this module retains
 * the binary mask, while the wand traces every boundary loop. Their pixel coverage is compared
 * below.
 *
 * Every tolerance threshold below is a number rather than a description, because the whole point
 * of the rescaled metric is that a caller can predict which pixels a given tolerance reaches:
 * a 0-255 tolerance maps onto a maximum RGBA distance of `255 * 2`, so a pixel at distance `d` is
 * selected at tolerance `d / 2`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Point } from '../../contexts/general-types.ts';
import { createFloodFillMask, type FloodFillOptions, type FloodFillResult } from '../floodFill.ts';
import { createMagicWandSelectionFromImageData } from '../magicWand.ts';
import { createSelectionAlphaMask } from '../selection.ts';
import { isRasterSelectionSizeWithinBudget, MAX_RASTER_SELECTION_PIXELS } from '../selection-mask.ts';

function createImageData(width: number, height: number, fill: [number, number, number, number]): ImageData {
  const imageData = {
    colorSpace: 'srgb',
    data: new Uint8ClampedArray(width * height * 4),
    height,
    width,
  } as ImageData;

  for (let i = 0; i < width * height; i++) {
    imageData.data[i * 4] = fill[0];
    imageData.data[i * 4 + 1] = fill[1];
    imageData.data[i * 4 + 2] = fill[2];
    imageData.data[i * 4 + 3] = fill[3];
  }

  return imageData;
}

function setPixel(imageData: ImageData, x: number, y: number, color: [number, number, number, number]) {
  const index = (y * imageData.width + x) * 4;
  imageData.data[index] = color[0];
  imageData.data[index + 1] = color[1];
  imageData.data[index + 2] = color[2];
  imageData.data[index + 3] = color[3];
}

function getPixelIndex(x: number, y: number, width: number): number {
  return y * width + x;
}

function countSelectedBytes(mask: Uint8Array): number {
  let count = 0;

  for (let i = 0; i < mask.length; i++) {
    if (mask[i] === 1) count += 1;
  }

  return count;
}

/** A 3x3 image with a 2x2 block in the top-left plus one pixel that only touches it at a corner. */
function createCornerTouchingRegions(): ImageData {
  const imageData = createImageData(3, 3, [0, 0, 0, 255]);

  for (const [x, y] of [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
    [2, 2],
  ]) {
    setPixel(imageData, x, y, [255, 0, 0, 255]);
  }

  return imageData;
}

/**
 * A 5x1 strip seeded at (0,0) with opaque black and four neighbours at RGBA distances 50, 173,
 * 255 and 510, which a 0-255 tolerance reaches at 25, 87, 128 and 255. The last one is the largest
 * distance in RGBA space, so it pins the end of the scale: only tolerance 255 reaches it, and a
 * tolerance of 9999 must behave identically to 255.
 */
function createToleranceStrip(): ImageData {
  const imageData = createImageData(5, 1, [0, 0, 0, 255]);
  setPixel(imageData, 1, 0, [50, 0, 0, 255]);
  setPixel(imageData, 2, 0, [173, 0, 0, 255]);
  setPixel(imageData, 3, 0, [0, 0, 255, 255]);
  setPixel(imageData, 4, 0, [255, 255, 255, 0]);

  return imageData;
}

/** A 6x6 blue image with a 2x2 red block, so the fill is 4 pixels in a 36-pixel buffer. */
function createRedBlockOnBlue(): ImageData {
  const imageData = createImageData(6, 6, [0, 0, 255, 255]);

  for (const [x, y] of [
    [2, 2],
    [3, 2],
    [2, 3],
    [3, 3],
  ]) {
    setPixel(imageData, x, y, [255, 0, 0, 255]);
  }

  return imageData;
}

/** A square ring: every lit pixel of `size` x `size` except the `holeSize` x `holeSize` centre. */
function createSquareRing(size: number, holeSize: number): ImageData {
  const imageData = createImageData(size, size, [0, 0, 0, 255]);
  const offset = Math.floor((size - holeSize) / 2);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const inHole = x >= offset && x < offset + holeSize && y >= offset && y < offset + holeSize;
      if (!inHole) setPixel(imageData, x, y, [255, 0, 0, 255]);
    }
  }

  return imageData;
}

describe('flood fill mask', () => {
  it('selects the exact-colour region around the seed and reports a tight bounding box', () => {
    const result = createFloodFillMask(createRedBlockOnBlue(), { x: 2, y: 2 }, { tolerance: 0 });

    expect(result?.selectedPixelCount).toBe(4);
    expect(result?.sampleColor).toEqual({ r: 255, g: 0, b: 0, a: 255 });
    expect(result?.bounds).toEqual({ left: 2, top: 2, right: 3, bottom: 3 });
    expect(result?.mask).toHaveLength(36);
  });

  it('samples the colour at the seed even when the seed is the only match', () => {
    const result = createFloodFillMask(createCornerTouchingRegions(), { x: 2, y: 2 }, { tolerance: 0 });

    expect(result?.selectedPixelCount).toBe(1);
    expect(result?.sampleColor).toEqual({ r: 255, g: 0, b: 0, a: 255 });
    expect(result?.bounds).toEqual({ left: 2, top: 2, right: 2, bottom: 2 });
  });

  it('floors the seed to whole pixels', () => {
    const result = createFloodFillMask(createImageData(3, 3, [10, 20, 30, 255]), { x: 1.9, y: 2.9 });

    expect(result?.selectedPixelCount).toBe(9);
    expect(result?.bounds).toEqual({ left: 0, top: 0, right: 2, bottom: 2 });
  });

  it('selects a one-pixel image as a single selected pixel in a one-pixel bounding box', () => {
    const result = createFloodFillMask(createImageData(1, 1, [7, 8, 9, 255]), { x: 0, y: 0 });

    expect(result?.selectedPixelCount).toBe(1);
    expect([...result!.mask]).toEqual([1]);
    expect(result?.bounds).toEqual({ left: 0, top: 0, right: 0, bottom: 0 });
  });

  it('selects every pixel of a fully matching image, all four edges included', () => {
    const result = createFloodFillMask(createImageData(4, 3, [10, 20, 30, 255]), { x: 2, y: 1 });

    expect(result?.selectedPixelCount).toBe(12);
    expect(countSelectedBytes(result!.mask)).toBe(12);
    expect(result?.bounds).toEqual({ left: 0, top: 0, right: 3, bottom: 2 });
  });
});

describe('tolerance', () => {
  it.each([
    ['an omitted tolerance falls back to the default of 32', undefined, 2],
    ['a negative tolerance is clamped to zero', -50, 1],
    ['zero selects only the exact match', 0, 1],
    ['24 is one unit below the threshold for the 50-distance neighbour', 24, 1],
    ['25 is the first tolerance that reaches the 50-distance neighbour', 25, 2],
    ['86 is one unit below the threshold for the 173-distance neighbour', 86, 2],
    ['87 is the first tolerance that reaches the 173-distance neighbour', 87, 3],
    ['127 is one unit below the threshold for the 255-distance neighbour', 127, 3],
    ['128 is the first tolerance that reaches the 255-distance neighbour', 128, 4],
    ['254 cannot reach the maximum distance of the 4-channel metric', 254, 4],
    ['255 is the maximum of the scale and reaches every RGBA distance', 255, 5],
    ['a tolerance above 255 is clamped to the maximum', 9999, 5],
    ['a NaN tolerance falls back to the default rather than matching nothing', Number.NaN, 2],
    ['an infinite tolerance falls back to the default rather than clamping to 255', Number.POSITIVE_INFINITY, 2],
  ])('%s', (_label, tolerance, expectedCount) => {
    const result = createFloodFillMask(createToleranceStrip(), { x: 0, y: 0 }, { tolerance });

    expect(result?.selectedPixelCount).toBe(expectedCount);
  });

  it('includes the neighbours inside the tolerance and excludes the ones past it, mask byte by mask byte', () => {
    const narrow = createFloodFillMask(createToleranceStrip(), { x: 0, y: 0 }, { tolerance: 25 })!;
    const wide = createFloodFillMask(createToleranceStrip(), { x: 0, y: 0 }, { tolerance: 87 })!;

    expect([...narrow.mask]).toEqual([1, 1, 0, 0, 0]);
    expect(narrow.bounds).toEqual({ left: 0, top: 0, right: 1, bottom: 0 });
    expect([...wide.mask]).toEqual([1, 1, 1, 0, 0]);
    expect(wide.bounds).toEqual({ left: 0, top: 0, right: 2, bottom: 0 });
  });
});

describe('alpha participates in fill boundaries', () => {
  it('keeps a transparent center enclosed by an opaque outline separate from the exterior', () => {
    const imageData = createImageData(7, 7, [0, 0, 0, 0]);
    for (let y = 1; y < 6; y++) {
      for (let x = 1; x < 6; x++) {
        if (x === 1 || x === 5 || y === 1 || y === 5) setPixel(imageData, x, y, [0, 0, 0, 255]);
      }
    }

    const result = createFloodFillMask(imageData, { x: 3, y: 3 }, { tolerance: 0 })!;

    expect(result.selectedPixelCount).toBe(9);
    expect(result.mask[getPixelIndex(3, 3, imageData.width)]).toBe(1);
    expect(result.mask[getPixelIndex(0, 0, imageData.width)]).toBe(0);
    expect(result.mask[getPixelIndex(1, 3, imageData.width)]).toBe(0);
  });

  it('includes alpha differences in the same 0-255 tolerance scale as RGB', () => {
    const imageData = createImageData(3, 1, [0, 0, 0, 255]);
    setPixel(imageData, 1, 0, [0, 0, 0, 128]);
    setPixel(imageData, 2, 0, [0, 0, 0, 0]);

    const below = createFloodFillMask(imageData, { x: 0, y: 0 }, { tolerance: 63 })!;
    const above = createFloodFillMask(imageData, { x: 0, y: 0 }, { tolerance: 64 })!;

    expect(below.selectedPixelCount).toBe(1);
    expect(above.selectedPixelCount).toBe(2);
  });

  it('isolates a transparent seed from opaque neighbours at zero tolerance', () => {
    const imageData = createImageData(3, 3, [0, 0, 0, 255]);
    setPixel(imageData, 1, 1, [0, 0, 0, 0]);

    const result = createFloodFillMask(imageData, { x: 1, y: 1 }, { tolerance: 0 });

    expect(result?.selectedPixelCount).toBe(1);
    expect(result?.sampleColor).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    expect(result?.mask[getPixelIndex(0, 0, imageData.width)]).toBe(0);
  });
});

describe('neighbour connectivity', () => {
  it('stops at a corner, so two regions that touch only diagonally are not both selected', () => {
    const result = createFloodFillMask(createCornerTouchingRegions(), { x: 0, y: 0 }, { tolerance: 0 })!;

    // 4-connected, matching Adobe's Contiguous fill and `createContiguousMask` in the wand. An
    // 8-connected flood would report 5 here, and a fill that leaked across a corner would paint
    // into a region the user did not click into.
    expect(result.selectedPixelCount).toBe(4);
    expect(result.mask[getPixelIndex(2, 2, 3)]).toBe(0);
    expect(result.bounds).toEqual({ left: 0, top: 0, right: 1, bottom: 1 });
  });

  it('treats an explicit contiguous: true the same as the default', () => {
    const explicit = createFloodFillMask(
      createCornerTouchingRegions(),
      { x: 0, y: 0 },
      {
        tolerance: 0,
        contiguous: true,
      }
    );
    const implicit = createFloodFillMask(createCornerTouchingRegions(), { x: 0, y: 0 }, { tolerance: 0 });

    expect(explicit).toEqual(implicit);
  });

  it('selects both regions when contiguous is false', () => {
    const result = createFloodFillMask(
      createCornerTouchingRegions(),
      { x: 0, y: 0 },
      {
        tolerance: 0,
        contiguous: false,
      }
    )!;

    expect(result.selectedPixelCount).toBe(5);
    expect(result.mask[getPixelIndex(2, 2, 3)]).toBe(1);
    expect(result.bounds).toEqual({ left: 0, top: 0, right: 2, bottom: 2 });
  });
});

describe('counts and bounds', () => {
  it.each([
    ['a 2x2 block on a 6x6 background', createRedBlockOnBlue(), { x: 2, y: 2 }, { tolerance: 0 }, 4],
    [
      'a 4-connected region with a diagonal neighbour left out',
      createCornerTouchingRegions(),
      { x: 0, y: 0 },
      { tolerance: 0 },
      4,
    ],
    [
      'the same image scanned globally',
      createCornerTouchingRegions(),
      { x: 0, y: 0 },
      { tolerance: 0, contiguous: false },
      5,
    ],
    ['a tolerance strip at 100', createToleranceStrip(), { x: 0, y: 0 }, { tolerance: 100 }, 3],
    ['a 5x5 ring with a one-pixel hole', createSquareRing(5, 1), { x: 0, y: 0 }, { tolerance: 0 }, 24],
    [
      'a fully matching 3x3 image at the default tolerance',
      createImageData(3, 3, [10, 20, 30, 255]),
      { x: 1, y: 1 },
      {},
      9,
    ],
  ])('reports a count equal to the set mask bytes for %s', (_label, imageData, seed, options, expectedCount) => {
    const result = createFloodFillMask(imageData, seed, options)!;

    expect(result.selectedPixelCount).toBe(expectedCount);
    expect(countSelectedBytes(result.mask)).toBe(result.selectedPixelCount);
    expect(result.mask).toHaveLength(imageData.width * imageData.height);
  });

  it('bounds are tight, so unselected pixels inside the bounding box do not widen them', () => {
    const imageData = createImageData(5, 5, [0, 0, 0, 255]);

    for (const [x, y] of [
      [2, 1],
      [1, 2],
      [2, 2],
      [3, 2],
      [2, 3],
    ]) {
      setPixel(imageData, x, y, [9, 9, 9, 255]);
    }

    const result = createFloodFillMask(imageData, { x: 2, y: 2 }, { tolerance: 0 })!;

    // The four corners of the 3x3 bounding box are unselected, so `right` and `bottom` are the
    // last selected pixel indices rather than the box the flood happened to visit.
    expect(result.selectedPixelCount).toBe(5);
    expect(result.bounds).toEqual({ left: 1, top: 1, right: 3, bottom: 3 });
    expect(result.mask[getPixelIndex(1, 1, 5)]).toBe(0);
  });

  it('returns null rather than a result with null bounds when nothing was selected', () => {
    // Nothing selected is the only route to `bounds: null`, so the contract is that no result is
    // returned at all: a caller must never receive a mask it cannot tell apart from an empty one.
    const truncated = { colorSpace: 'srgb', data: new Uint8ClampedArray(0), height: 2, width: 2 } as ImageData;

    expect(createFloodFillMask(truncated, { x: 0, y: 0 })).toBeNull();
    expect(createFloodFillMask(createImageData(4, 4, [0, 0, 0, 255]), { x: 4, y: 4 })).toBeNull();
  });
});

describe('interior holes', () => {
  it.each([
    ['a single-pixel hole in a 3x3 ring', 3, 1, 8],
    ['a single-pixel hole in a 5x5 ring', 5, 1, 24],
    ['a 2x2 hole in a 5x5 ring', 5, 2, 21],
  ])('keeps %s in the mask without selecting its centre', (_label, size, holeSize, expectedCount) => {
    const imageData = createSquareRing(size, holeSize);
    const offset = Math.floor((size - holeSize) / 2);
    const result = createFloodFillMask(imageData, { x: 0, y: 0 }, { tolerance: 0 })!;

    expect(result.selectedPixelCount).toBe(expectedCount);
    expect(result.mask[getPixelIndex(offset, offset, size)]).toBe(0);
    expect(result.bounds).toEqual({ left: 0, top: 0, right: size - 1, bottom: size - 1 });
  });

  it('matches the Magic Wand contour mask for a ring with an enclosed hole', () => {
    const imageData = createSquareRing(5, 1);
    const fill = createFloodFillMask(imageData, { x: 0, y: 0 }, { tolerance: 0 })!;
    const wand = createMagicWandSelectionFromImageData(imageData, { x: 0, y: 0 }, { tolerance: 0 })!;

    expect(wand.selectedPixelCount).toBe(fill.selectedPixelCount);
    expect(createSelectionAlphaMask(wand.points, { width: 5, height: 5 })).toEqual(
      Uint8Array.from(fill.mask, (selected) => (selected ? 255 : 0))
    );
  });
});

describe('degenerate input', () => {
  it.each([
    ['a negative x', { x: -1, y: 0 }],
    ['a negative y', { x: 0, y: -1 }],
    ['an x past the last column', { x: 4, y: 0 }],
    ['a y past the last row', { x: 0, y: 4 }],
  ])('returns null for a seed with %s', (_label, seed) => {
    expect(createFloodFillMask(createImageData(4, 4, [0, 0, 0, 255]), seed)).toBeNull();
  });

  // PEWORK-590: a seed that is not a coordinate must be refused before the pixel buffer is touched.
  describe('a malformed seed is refused before any pixel is read', () => {
    const seeds: Array<[string, { x: number; y: number }]> = [
      ['NaN x', { x: Number.NaN, y: 0 }],
      ['NaN y', { x: 0, y: Number.NaN }],
      ['NaN x and y', { x: Number.NaN, y: Number.NaN }],
      ['+Infinity x', { x: Number.POSITIVE_INFINITY, y: 0 }],
      ['-Infinity y', { x: 0, y: Number.NEGATIVE_INFINITY }],
      ['a negative x', { x: -1, y: 0 }],
      ['a y past the last row', { x: 0, y: 4 }],
    ];

    /** A valid 4x4 image whose pixel buffer counts every read of `data`. */
    const countingImage = () => {
      const reads = { count: 0 };
      const image = {
        colorSpace: 'srgb',
        width: 4,
        height: 4,
        get data() {
          reads.count += 1;
          return new Uint8ClampedArray(4 * 4 * 4).fill(255);
        },
      } as unknown as ImageData;
      return { image, reads };
    };

    const entries: Array<[string, (image: ImageData, seed: { x: number; y: number }, contiguous: boolean) => unknown]> =
      [
        ['createFloodFillMask', (image, seed, contiguous) => createFloodFillMask(image, seed, { contiguous })],
        [
          'createMagicWandSelectionFromImageData',
          (image, seed, contiguous) => createMagicWandSelectionFromImageData(image, seed, { contiguous }),
        ],
      ];

    describe.each(entries)('%s', (_name, run) => {
      it.each(seeds.flatMap(([label, seed]) => [true, false].map((contiguous) => [label, contiguous, seed] as const)))(
        'returns null for %s, contiguous %s, without reading the pixels',
        (_label, contiguous, seed) => {
          const { image, reads } = countingImage();
          expect(run(image, seed, contiguous)).toBeNull();
          expect(reads.count).toBe(0);
        }
      );

      it('control: a valid fractional seed is not refused and the pixels are read', () => {
        const { image, reads } = countingImage();
        expect(run(image, { x: 1.9, y: 2.5 }, true)).not.toBeNull();
        expect(reads.count).toBeGreaterThan(0);
      });
    });
  });

  it.each([
    ['zero width', 0, 4],
    ['zero height', 4, 0],
  ])('returns null for %s', (_label, width, height) => {
    expect(createFloodFillMask(createImageData(width, height, [0, 0, 0, 255]), { x: 0, y: 0 })).toBeNull();
  });

  it('rejects over-budget dimensions before reading pixel data or allocating a mask', () => {
    const oversized = {
      width: MAX_RASTER_SELECTION_PIXELS + 1,
      height: 1,
      get data() {
        throw new Error('over-budget pixel data must not be read');
      },
    } as unknown as ImageData;

    expect(createFloodFillMask(oversized, { x: 0, y: 0 })).toBeNull();
  });
});

describe('large images', () => {
  const LARGE = 2000;

  it('fills all four million pixels of a 2000x2000 image contiguously', () => {
    // No wall-clock assertion here: the dedicated scaling spec covers algorithm cost, and
    // duplicating it as a second clock would add a machine-dependent failure. What is left is what a
    // clock could never check anyway — that the flood reaches every pixel of a 4M-pixel buffer,
    // that the mask agrees with the count, and that the bounds cover the whole image.
    const imageData = createImageData(LARGE, LARGE, [12, 34, 56, 255]);

    const result = createFloodFillMask(imageData, { x: 1000, y: 1000 }, { tolerance: 0 })!;

    expect(result.selectedPixelCount).toBe(LARGE * LARGE);
    expect(countSelectedBytes(result.mask)).toBe(LARGE * LARGE);
    expect(result.bounds).toEqual({ left: 0, top: 0, right: LARGE - 1, bottom: LARGE - 1 });
  }, 30_000);

  it('scans every pixel of the same image when contiguous is false', () => {
    const imageData = createImageData(LARGE, LARGE, [12, 34, 56, 255]);

    const result = createFloodFillMask(imageData, { x: 0, y: 0 }, { tolerance: 0, contiguous: false })!;

    // Seeded in a corner: the global scan ignores the seed's position, so this also pins that
    // the bounds are the whole image rather than the region a flood from (0,0) would reach.
    expect(result.selectedPixelCount).toBe(LARGE * LARGE);
    expect(countSelectedBytes(result.mask)).toBe(LARGE * LARGE);
    expect(result.bounds).toEqual({ left: 0, top: 0, right: LARGE - 1, bottom: LARGE - 1 });
  }, 30_000);
});

/**
 * The implementation this module had when the contiguous search kept a `visited` array beside the
 * returned mask. It is the oracle for PEWORK-2084: the one-buffer search must return the same bytes,
 * count, bounds, sample colour and nulls. Keep it as it was; do not share code with the module.
 */
function referenceFloodFill(imageData: ImageData, seed: Point, options: FloodFillOptions = {}): FloodFillResult | null {
  const { data, width, height } = imageData;
  if (width <= 0 || height <= 0 || !isRasterSelectionSizeWithinBudget(width, height)) return null;

  const seedX = Math.floor(seed.x);
  const seedY = Math.floor(seed.y);
  if (!(seedX >= 0 && seedY >= 0 && seedX < width && seedY < height)) return null;

  const seedIndex = seedY * width + seedX;
  const sampleColor = {
    r: data[seedIndex * 4],
    g: data[seedIndex * 4 + 1],
    b: data[seedIndex * 4 + 2],
    a: data[seedIndex * 4 + 3],
  };
  const requested = options.tolerance ?? 32;
  const resolved = Number.isFinite(requested) ? requested : 32;
  const tolerance = (Math.max(0, Math.min(255, resolved)) / 255) * Math.sqrt(255 * 255 * 4);

  const pixelCount = width * height;
  const mask = new Uint8Array(pixelCount);
  let selectedPixelCount = 0;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const isMatch = (index: number) => {
    const dr = data[index * 4] - sampleColor.r;
    const dg = data[index * 4 + 1] - sampleColor.g;
    const db = data[index * 4 + 2] - sampleColor.b;
    const da = data[index * 4 + 3] - sampleColor.a;
    return dr * dr + dg * dg + db * db + da * da <= tolerance * tolerance;
  };
  const select = (index: number) => {
    const y = (index / width) | 0;
    const x = index - y * width;
    mask[index] = 1;
    selectedPixelCount += 1;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  };

  if (options.contiguous === false) {
    for (let index = 0; index < pixelCount; index++) {
      if (isMatch(index)) select(index);
    }
  } else {
    const visited = new Uint8Array(pixelCount);
    const stack = [seedIndex];
    visited[seedIndex] = 1;
    const visit = (neighbor: number) => {
      if (visited[neighbor]) return;
      visited[neighbor] = 1;
      stack.push(neighbor);
    };

    while (stack.length > 0) {
      const index = stack.pop()!;
      if (!isMatch(index)) continue;
      select(index);

      const y = (index / width) | 0;
      const x = index - y * width;
      if (x > 0) visit(index - 1);
      if (x < width - 1) visit(index + 1);
      if (y > 0) visit(index - width);
      if (y < height - 1) visit(index + width);
    }
  }

  if (selectedPixelCount === 0) return null;

  return { mask, sampleColor, selectedPixelCount, bounds: { left: minX, top: minY, right: maxX, bottom: maxY } };
}

type Rgba = [number, number, number, number];

const RED: Rgba = [255, 0, 0, 255];
const BLUE: Rgba = [0, 0, 255, 255];

/** Builds an image from rows of text: `#` is red, every other character is blue. */
function createPattern(rows: string[]): ImageData {
  const imageData = createImageData(rows[0].length, rows.length, BLUE);
  rows.forEach((row, y) => {
    [...row].forEach((cell, x) => {
      if (cell === '#') setPixel(imageData, x, y, RED);
    });
  });

  return imageData;
}

/** A 300x300 red image with a blue obstacle every few pixels: rejects everywhere and a deep worklist. */
function createLargeObstacleField(): ImageData {
  const size = 300;
  const imageData = createImageData(size, size, RED);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if ((x * 7 + y * 13) % 23 === 0) setPixel(imageData, x, y, BLUE);
    }
  }

  return imageData;
}

function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

describe('parity with the two-buffer contiguous search (PEWORK-2084)', () => {
  const REJECT_CASES: Array<[string, string[], Point]> = [
    ['every pixel matching, so nothing is rejected', ['###', '###', '###'], { x: 1, y: 1 }],
    ['one matched pixel rejected against on all four sides', ['...', '.#.', '...'], { x: 1, y: 1 }],
    ['one matched pixel in the top-left corner', ['#..', '...', '...'], { x: 0, y: 0 }],
    ['one matched pixel in the bottom-right corner', ['...', '...', '..#'], { x: 2, y: 2 }],
    ['a rejected column on the left only', ['.###', '.###', '.###'], { x: 2, y: 1 }],
    ['a rejected column on the right only', ['###.', '###.', '###.'], { x: 1, y: 1 }],
    ['a rejected row above only', ['....', '####', '####'], { x: 1, y: 2 }],
    ['a rejected row below only', ['####', '####', '....'], { x: 1, y: 0 }],
    ['a full border of rejected pixels', ['.....', '.###.', '.###.', '.###.', '.....'], { x: 2, y: 2 }],
    ['disjoint regions', ['##..##', '##..##', '......', '##..##'], { x: 0, y: 0 }],
    ['interior holes', ['#####', '#.#.#', '#####', '#.#.#', '#####'], { x: 0, y: 0 }],
    ['a diagonal barrier', ['####.', '###.#', '##.##', '#.###', '.####'], { x: 0, y: 0 }],
    ['a ragged region', ['..#...', '.###..', '..#.#.', '#.###.', '......'], { x: 2, y: 2 }],
  ];

  it.each(REJECT_CASES)('returns the same binary result for %s', (_label, rows, seed) => {
    const imageData = createPattern(rows);

    expect(createFloodFillMask(imageData, seed, { tolerance: 0 })).toEqual(
      referenceFloodFill(imageData, seed, { tolerance: 0 })
    );
  });

  it('returns the same result when the pixel buffer stops short of the raster', () => {
    const whole = createImageData(4, 4, RED);
    const truncated = { ...whole, width: 4, height: 4, data: whole.data.slice(0, 10 * 4) } as ImageData;
    const result = createFloodFillMask(truncated, { x: 0, y: 0 });

    expect(result?.selectedPixelCount).toBe(10);
    expect(result).toEqual(referenceFloodFill(truncated, { x: 0, y: 0 }));
  });

  it('returns the same result while the worklist grows past its first allocation', () => {
    const imageData = createLargeObstacleField();
    const result = createFloodFillMask(imageData, { x: 150, y: 150 }, { tolerance: 0 });

    expect(result).toEqual(referenceFloodFill(imageData, { x: 150, y: 150 }, { tolerance: 0 }));
  });

  it('matches over 1500 seeded images, seeds and options', () => {
    const random = createSeededRandom(2084);
    const pick = <T>(values: T[]): T => values[Math.floor(random() * values.length)];
    const palette: Rgba[] = [RED, [250, 6, 0, 255], BLUE, [0, 0, 0, 255], [0, 0, 0, 128], [0, 0, 0, 0], [255, 0, 0, 0]];
    const tolerances = [undefined, Number.NaN, -1, 0, 1, 4, 32, 64, 128, 255, 9999];
    let contiguousWithRejects = 0;
    let nulls = 0;

    for (let run = 0; run < 1500; run++) {
      const width = 1 + Math.floor(random() * 24);
      const height = 1 + Math.floor(random() * 24);
      // A dominant colour gives large regions with holes; without one the regions are mostly tiny.
      const dominant = pick(palette);
      const dominance = pick([0, 0.6, 0.9]);
      const imageData = createImageData(width, height, dominant);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          if (random() >= dominance) setPixel(imageData, x, y, pick(palette));
        }
      }

      const inside = { x: random() * width, y: random() * height };
      const seed = pick([inside, inside, inside, inside, { x: -0.5, y: inside.y }, { x: inside.x, y: height }]);
      const options = { tolerance: pick(tolerances), contiguous: random() < 0.75 };
      const expected = referenceFloodFill(imageData, seed, options);
      const label = `run ${run}: ${width}x${height} at ${seed.x},${seed.y} with ${JSON.stringify(options)}`;

      expect(createFloodFillMask(imageData, seed, options), label).toEqual(expected);
      if (!expected) nulls += 1;
      else if (options.contiguous && expected.selectedPixelCount < width * height) contiguousWithRejects += 1;
    }

    // Guards the generator itself: a run of all-matching or all-null cases would prove nothing.
    expect(contiguousWithRejects).toBeGreaterThan(500);
    expect(nulls).toBeGreaterThan(100);
  });
});

describe('contiguous search memory', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('allocates one pixel-sized byte array, the returned mask, while the worklist grows', () => {
    const imageData = createLargeObstacleField();
    const byteLengths: number[] = [];
    let worklists = 0;
    vi.stubGlobal(
      'Uint8Array',
      class extends Uint8Array {
        constructor(length: number) {
          super(length);
          byteLengths.push(length);
        }
      }
    );
    vi.stubGlobal(
      'Int32Array',
      class extends Int32Array {
        constructor(length: number) {
          super(length);
          worklists += 1;
        }
      }
    );

    const result = createFloodFillMask(imageData, { x: 150, y: 150 }, { tolerance: 0 });

    expect(result).not.toBeNull();
    expect(byteLengths).toEqual([300 * 300]);
    expect(worklists).toBeGreaterThan(1);
  });
});
