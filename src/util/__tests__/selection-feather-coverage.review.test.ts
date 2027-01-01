import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PathPixelCanvas, stubPathPixelCanvas } from '@/__tests__/fixtures/pathPixelCanvas.ts';
import type { BitmapSource, Point, Selection, Size } from '../../contexts/general-types.ts';
import { copySelectionToCanvas, createSelectionAlphaMask, getSelectionProcessorSnapshot } from '../selection.ts';
import { encodeRasterSelectionMask } from '../selection-mask.ts';
import { MAX_CREATABLE_DOCUMENT_PIXELS } from '../raster-limits.ts';

/**
 * PEWORK-1303 review: what the first suite leaves open.
 *
 * Goldens marked "from the parent" were produced by the copy code as it stood before the feathered change, so they
 * pin the claim that a hard copy (no feather) is unchanged, byte for byte, including a fractional position, an
 * anti-aliased edge and a raster mask with and without anti-aliasing. The other cases pin the 100,000,000 pixel
 * boundary on both sides, the padding for a fractional radius, a feathered triangle, a stray two-point contour and
 * the scale of a high-density source.
 *
 * Each case names the production line it protects.
 */
const DOCUMENT: Size = { width: 16, height: 16 };
const base = { id: 'selection', isActive: true, lifecycle: 'committed' } as const;
const BOX = { x: 5, y: 5, width: 5, height: 5 };

const square = ({ width, height }: Size): Point[] => [
  { x: 0, y: 0 },
  { x: width, y: 0 },
  { x: width, y: height },
  { x: 0, y: height },
];

const rectangle = (pos: Selection['pos'], featherRadius?: number): Selection => ({
  ...base,
  geometry: 'rectangle',
  sourceTool: 'rectangular-selection',
  pos,
  points: [square(pos)],
  metadata: { featherRadius },
});

const lasso = (
  pos: Selection['pos'],
  points: Point[][],
  metadata: Selection['metadata'],
  sourceTool: Selection['sourceTool'] = 'polygonal-lasso'
): Selection => ({ ...base, geometry: 'polygon', sourceTool, pos, points, metadata });

const raster = (pos: Selection['pos'], size: Size, bits: number[], metadata: Selection['metadata']): Selection => ({
  ...base,
  geometry: 'polygon',
  sourceTool: 'magic-wand',
  pos,
  points: [],
  rasterMask: encodeRasterSelectionMask(Uint8Array.from(bits), size.width, size.height, {
    x: 0,
    y: 0,
    width: size.width,
    height: size.height,
  })!,
  metadata,
});

const solid = (size: Size = DOCUMENT): BitmapSource => {
  const canvas = new PathPixelCanvas(size.width, size.height);
  for (let index = 0; index < size.width * size.height; index += 1) canvas.pixels.set([10, 120, 230, 255], index * 4);
  return canvas as unknown as BitmapSource;
};

const alphaRows = (snapshot: NonNullable<ReturnType<typeof copySelectionToCanvas>>): number[][] => {
  const { width, height } = snapshot.pos;
  const { pixels } = snapshot.bitmap as unknown as PathPixelCanvas;
  return Array.from({ length: height }, (_row, y) =>
    Array.from({ length: width }, (_cell, x) => pixels[(y * width + x) * 4 + 3])
  );
};

/** The copied alpha laid back over the document. */
const copiedOverDocument = (selection: Selection): number[] => {
  const snapshot = copySelectionToCanvas(solid(), selection, DOCUMENT)!;
  const laid = new Array<number>(DOCUMENT.width * DOCUMENT.height).fill(0);
  alphaRows(snapshot).forEach((row, y) =>
    row.forEach((value, x) => {
      laid[(snapshot.pos.y + y) * DOCUMENT.width + snapshot.pos.x + x] = value;
    })
  );
  return laid;
};

/** What Fill, Invert and the other mask-driven edits use on a document-sized layer. */
const editMask = (selection: Selection): number[] => {
  const snapshot = getSelectionProcessorSnapshot(selection, { x: 0, y: 0 });
  return Array.from(createSelectionAlphaMask(snapshot, DOCUMENT, snapshot));
};

beforeEach(() => stubPathPixelCanvas());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the pixel limit of a feathered copy', () => {
  // The test canvas refuses to be built over a million pixels, so a copy that is NOT refused shows up as that error:
  // it reached the allocation. A refused copy returns null and builds nothing.
  const reachedAllocation = /too large for a test/;

  it('pins the limit this suite is written for', () => {
    // If the limit moves, the sizes below must be moved on purpose, not by accident.
    expect(MAX_CREATABLE_DOCUMENT_PIXELS).toBe(100_000_000);
  });

  it.each(['rectangle', 'polygon'] as const)(
    'does not refuse a feathered %s whose padded region is exactly the limit',
    (name) => {
      const document = { width: 10_000, height: 10_000 };
      const pos = { x: 0, y: 0, ...document };
      const selection = name === 'rectangle' ? rectangle(pos, 2) : lasso(pos, [square(pos)], { featherRadius: 2 });

      expect(() => copySelectionToCanvas(solid(), selection, document)).toThrow(reachedAllocation);
    }
  );

  it.each(['rectangle', 'polygon'] as const)(
    'refuses a feathered %s one pixel over the limit before anything is allocated',
    (name) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const document = { width: 17, height: 5_882_353 };
      expect(document.width * document.height).toBe(100_000_001);
      const pos = { x: 0, y: 0, ...document };
      const selection = name === 'rectangle' ? rectangle(pos, 2) : lasso(pos, [square(pos)], { featherRadius: 2 });
      const source = solid();
      const allocated = PathPixelCanvas.constructed.length;

      expect(copySelectionToCanvas(source, selection, document)).toBeNull();
      expect(PathPixelCanvas.constructed).toHaveLength(allocated);
      expect(String(error.mock.calls[0][0])).toContain('too large');
    }
  );

  it.each([
    ['a hard polygonal lasso', (pos: Selection['pos']) => lasso(pos, [square(pos)], { featherRadius: 0 })],
    ['a hard rectangle', (pos: Selection['pos']) => rectangle(pos, 0)],
  ])('leaves %s over the limit to the allocation, as before the change', (_label, make) => {
    const document = { width: 10_001, height: 10_000 };
    const pos = { x: 0, y: 0, ...document };

    expect(() => copySelectionToCanvas(solid(), make(pos), document)).toThrow(reachedAllocation);
  });
});

describe('the padding of a feathered copy', () => {
  // Padding is the radius rounded UP to whole pixels: a copy cut short of the halo would drop falloff that the
  // document-sized mask has.
  it.each([
    [0.4, { x: 4, y: 4, width: 7, height: 7 }],
    [1, { x: 4, y: 4, width: 7, height: 7 }],
    [2, { x: 3, y: 3, width: 9, height: 9 }],
    [2.2, { x: 2, y: 2, width: 11, height: 11 }],
    [2.5, { x: 2, y: 2, width: 11, height: 11 }],
  ])('pads a feather of %s to %o for every representation', (feather, expected) => {
    const mask = raster(BOX, BOX, new Array(25).fill(1), { featherRadius: feather });
    const selections = [
      rectangle(BOX, feather),
      lasso(BOX, [square(BOX)], { featherRadius: feather }),
      lasso(BOX, [square(BOX)], { featherRadius: feather }, 'magic-wand'),
      mask,
    ];
    for (const selection of selections) {
      expect(copySelectionToCanvas(solid(), selection, DOCUMENT)!.pos).toEqual(expected);
      expect(copiedOverDocument(selection)).toEqual(editMask(selection));
    }
  });

  it('copies a feathered triangle, whose three points are the least a contour can have', () => {
    const triangle = lasso(
      { x: 4, y: 4, width: 6, height: 6 },
      [
        [
          { x: 0, y: 0 },
          { x: 6, y: 0 },
          { x: 0, y: 6 },
        ],
      ],
      {
        featherRadius: 2,
      }
    );
    const copied = copiedOverDocument(triangle);

    expect(copySelectionToCanvas(solid(), triangle, DOCUMENT)).not.toBeNull();
    expect(copied.some((alpha) => alpha > 0 && alpha < 255)).toBe(true);
    expect(copied).toEqual(editMask(triangle));
  });

  it('does not let a stray two-point contour widen the copy of a feathered compound path', () => {
    const outline = square(BOX);
    const plain = lasso(BOX, [outline], { featherRadius: 2 }, 'magic-wand');
    const stray = lasso(
      BOX,
      [
        outline,
        [
          { x: -4, y: -4 },
          { x: -3, y: -4 },
        ],
      ],
      { featherRadius: 2 },
      'magic-wand'
    );

    expect(copySelectionToCanvas(solid(), stray, DOCUMENT)!.pos).toEqual(
      copySelectionToCanvas(solid(), plain, DOCUMENT)!.pos
    );
    expect(copiedOverDocument(stray)).toEqual(copiedOverDocument(plain));
  });

  it('keeps a rectangle that carries a stray raster mask a rectangle', () => {
    const stray = raster(BOX, BOX, new Array(25).fill(0).fill(1, 0, 5), {});
    for (const feather of [undefined, 2]) {
      const selection: Selection = { ...rectangle(BOX, feather), rasterMask: stray.rasterMask };
      expect(copiedOverDocument(selection)).toEqual(copiedOverDocument(rectangle(BOX, feather)));
    }
  });

  it('treats a negative radius as no feather and refuses a radius that is not a number', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const makers = [
      (feather?: number) => rectangle(BOX, feather),
      (feather?: number) => lasso(BOX, [square(BOX)], { featherRadius: feather }),
      (feather?: number) => raster(BOX, BOX, new Array(25).fill(1), { featherRadius: feather }),
    ];
    for (const make of makers) {
      const hard = copySelectionToCanvas(solid(), make(0), DOCUMENT)!;
      const negative = copySelectionToCanvas(solid(), make(-2), DOCUMENT)!;
      expect(negative.pos).toEqual(hard.pos);
      expect(alphaRows(negative)).toEqual(alphaRows(hard));
      expect(copySelectionToCanvas(solid(), make('2' as unknown as number), DOCUMENT)).toBeNull();
    }
    expect(error).toHaveBeenCalledTimes(makers.length);
  });
});

describe('hard copies are what they were before the change (goldens from the parent)', () => {
  it('copies a hard rectangle at a fractional position as whole pixels', () => {
    const snapshot = copySelectionToCanvas(
      solid(),
      rectangle({ x: 4.5, y: 3.25, width: 5.5, height: 4.5 }, 0),
      DOCUMENT
    )!;

    expect(snapshot.pos).toEqual({ x: 5, y: 3, width: 5, height: 5 });
    expect(
      alphaRows(snapshot)
        .flat()
        .every((alpha) => alpha === 255)
    ).toBe(true);
  });

  it('copies a hard lasso triangle with its anti-aliased edge', () => {
    const triangle = lasso(
      { x: 3.25, y: 4.5, width: 6, height: 5.5 },
      [
        [
          { x: 0, y: 0 },
          { x: 6, y: 1.5 },
          { x: 2, y: 5.5 },
        ],
      ],
      { featherRadius: 0 }
    );
    const snapshot = copySelectionToCanvas(solid(), triangle, DOCUMENT)!;

    expect(snapshot.pos).toEqual({ x: 2, y: 3, width: 9, height: 8 });
    expect(alphaRows(snapshot)).toEqual([
      [0, 0, 0, 0, 0, 0, 0, 0, 0],
      [0, 68, 48, 0, 0, 0, 0, 0, 0],
      [0, 100, 255, 239, 175, 112, 48, 0, 0],
      [0, 12, 247, 255, 255, 255, 171, 4, 0],
      [0, 0, 167, 255, 255, 171, 4, 0, 0],
      [0, 0, 76, 255, 171, 4, 0, 0, 0],
      [0, 0, 4, 151, 4, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0, 0, 0],
    ]);
  });

  it('copies a hard lasso with anti-aliasing off as 0 and 255 only', () => {
    const triangle = lasso(
      { x: 3.25, y: 4.5, width: 6, height: 5.5 },
      [
        [
          { x: 0, y: 0 },
          { x: 6, y: 1.5 },
          { x: 2, y: 5.5 },
        ],
      ],
      { featherRadius: 0, antiAlias: false }
    );
    const values = new Set(alphaRows(copySelectionToCanvas(solid(), triangle, DOCUMENT)!).flat());

    expect(values.has(255)).toBe(true);
    expect([...values].every((alpha) => alpha === 0 || alpha === 255)).toBe(true);
  });

  it('keeps the fractional coverage of a hard raster mask, and thresholds it only with anti-aliasing off', () => {
    const plus = [0, 1, 0, 1, 1, 1, 0, 1, 0];
    const pos = { x: 4.5, y: 4.25, width: 3, height: 3 };
    const smooth = copySelectionToCanvas(solid(), raster(pos, pos, plus, { featherRadius: 0 }), DOCUMENT)!;
    const hard = copySelectionToCanvas(
      solid(),
      raster(pos, pos, plus, { featherRadius: 0, antiAlias: false }),
      DOCUMENT
    )!;

    expect(smooth.pos).toEqual({ x: 4, y: 4, width: 4, height: 4 });
    expect(alphaRows(smooth)).toEqual([
      [0, 96, 96, 0],
      [96, 223, 223, 96],
      [32, 159, 159, 32],
      [0, 32, 32, 0],
    ]);
    expect(alphaRows(hard)).toEqual([
      [0, 0, 0, 0],
      [0, 255, 255, 0],
      [0, 255, 255, 0],
      [0, 0, 0, 0],
    ]);
  });
});

describe('a feathered copy of a high-density source', () => {
  it('reads the source at its own scale, as a hard copy does', () => {
    // Red is 8 times the source column, so the copied red channel says which source pixel each copied pixel read.
    const source = new PathPixelCanvas(32, 32);
    for (let y = 0; y < 32; y += 1) {
      for (let x = 0; x < 32; x += 1) source.pixels.set([x * 8, 100, 200, 255], (y * 32 + x) * 4);
    }
    const snapshot = copySelectionToCanvas(
      source as unknown as BitmapSource,
      rectangle({ x: 6, y: 6, width: 5, height: 5 }, 2),
      DOCUMENT,
      { x: 2, y: 2 }
    )!;
    const { pixels, width } = snapshot.bitmap as unknown as PathPixelCanvas;

    expect(snapshot.pos).toEqual({ x: 4, y: 4, width: 9, height: 9 });
    const red = Array.from({ length: width }, (_, x) => pixels[x * 4]);
    expect(red).toEqual(Array.from({ length: width }, (_, x) => (2 * (4 + x) + 1) * 8));
  });
});

describe('a source scale that is not a positive finite number', () => {
  it.each([
    ['zero across', { x: 0, y: 1 }],
    ['zero down', { x: 1, y: 0 }],
    ['negative across', { x: -1, y: 1 }],
    ['negative down', { x: 1, y: -1 }],
    ['NaN across', { x: Number.NaN, y: 1 }],
    ['NaN down', { x: 1, y: Number.NaN }],
    ['infinite across', { x: Number.POSITIVE_INFINITY, y: 1 }],
    ['infinite down', { x: 1, y: Number.POSITIVE_INFINITY }],
  ])('copies nothing for a scale that is %s, hard or feathered', (_name, scale) => {
    for (const selection of [rectangle(BOX), rectangle(BOX, 2)]) {
      expect(copySelectionToCanvas(solid(), selection, DOCUMENT, scale)).toBeNull();
    }
  });
});
