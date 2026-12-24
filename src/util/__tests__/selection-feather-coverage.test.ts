import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PathPixelCanvas, stubPathPixelCanvas } from '@/__tests__/fixtures/pathPixelCanvas.ts';
import type { BitmapSource, Point, Selection, Size } from '../../contexts/general-types.ts';
import { capturePaintSelectionSnapshot, createSelectionMaskCanvas } from '../../tools/draw.ts';
import { invert } from '../../tools/invert.ts';
import { copySelectionToCanvas, createSelectionAlphaMask, getSelectionProcessorSnapshot } from '../selection.ts';
import { encodeRasterSelectionMask } from '../selection-mask.ts';

/**
 * PEWORK-1303: one selection held as a rectangle, as an equivalent polygon or as a packed raster
 * mask must give the same document-space coverage in every consumer.
 *
 * The falloff itself is the app's existing one (a smoothstep over a chamfer distance). Whether it
 * matches Photoshop's curve is not claimed here.
 */
const DOCUMENT: Size = { width: 16, height: 16 };

type Box = { x: number; y: number; width: number; height: number };
const BOX: Box = { x: 5, y: 5, width: 5, height: 5 };

const boxContour = ({ width, height }: Box): Point[] => [
  { x: 0, y: 0 },
  { x: width, y: 0 },
  { x: width, y: height },
  { x: 0, y: height },
];

const base = { id: 'selection', isActive: true, lifecycle: 'committed' } as const;

const rectangle = (box: Box, featherRadius?: number): Selection => ({
  ...base,
  geometry: 'rectangle',
  sourceTool: 'rectangular-selection',
  pos: { ...box },
  points: [boxContour(box)],
  metadata: { featherRadius },
});

const polygon = (box: Box, featherRadius?: number): Selection => ({
  ...rectangle(box, featherRadius),
  geometry: 'polygon',
  sourceTool: 'polygonal-lasso',
});

/** `selected` is asked in mask-local pixels. */
const raster = (box: Box, featherRadius?: number, selected: (x: number, y: number) => boolean = () => true) => {
  const { width, height } = box;
  const bits = Uint8Array.from({ length: width * height }, (_, index) =>
    selected(index % width, Math.floor(index / width)) ? 1 : 0
  );
  return {
    ...base,
    geometry: 'polygon',
    sourceTool: 'magic-wand',
    pos: { ...box },
    points: [],
    rasterMask: encodeRasterSelectionMask(bits, width, height, { x: 0, y: 0, width, height })!,
    metadata: { featherRadius },
  } satisfies Selection;
};

const representations = { rectangle, polygon, raster } as const;
type Representation = keyof typeof representations;
const names = Object.keys(representations) as Representation[];

const solid = (alpha = 255, { width, height }: Size = DOCUMENT): BitmapSource => {
  const canvas = new PathPixelCanvas(width, height);
  for (let index = 0; index < width * height; index += 1) canvas.pixels.set([10, 120, 230, alpha], index * 4);
  return canvas as unknown as BitmapSource;
};

/** The copied alpha laid back over the document at the snapshot's own position. */
const copiedAlpha = (selection: Selection, source = solid()): number[] => {
  const snapshot = copySelectionToCanvas(source, selection, DOCUMENT)!;
  const { x: left, y: top, width, height } = snapshot.pos;
  expect(snapshot.bitmap).toMatchObject({ width, height });
  const { pixels } = snapshot.bitmap as unknown as PathPixelCanvas;
  const alpha = new Array<number>(DOCUMENT.width * DOCUMENT.height).fill(0);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      alpha[(top + y) * DOCUMENT.width + left + x] = pixels[(y * width + x) * 4 + 3];
    }
  }
  return alpha;
};

/** What Fill, Invert, Curves, filters and the other mask-driven edits use on a document-sized layer. */
const editAlpha = (selection: Selection): number[] => {
  const snapshot = getSelectionProcessorSnapshot(selection, { x: 0, y: 0 });
  return Array.from(createSelectionAlphaMask(snapshot, DOCUMENT, snapshot));
};

const row = (alpha: number[], y: number) => alpha.slice(y * DOCUMENT.width, (y + 1) * DOCUMENT.width);

beforeEach(() => stubPathPixelCanvas());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('feathered selection coverage across representations', () => {
  it.each(names)('copies a %s with the whole falloff, halo included', (name) => {
    const alpha = copiedAlpha(representations[name](BOX, 2));

    // Worked by hand: distance -1 -> 40, +1 -> 215, +2 -> 255, and -sqrt(2) at a corner -> 15.
    expect(row(alpha, 7)).toEqual([0, 0, 0, 0, 40, 215, 255, 255, 255, 215, 40, 0, 0, 0, 0, 0]);
    expect(row(alpha, 4)).toEqual([0, 0, 0, 0, 15, 40, 40, 40, 40, 40, 15, 0, 0, 0, 0, 0]);
    expect(row(alpha, 3)).toEqual(new Array(16).fill(0));
  });

  it.each(names)('gives Copy, mask-driven edits and paint one coverage for a %s', (name) => {
    const selection = representations[name](BOX, 2);
    const expected = editAlpha(polygon(BOX, 2));

    expect(copiedAlpha(selection)).toEqual(expected);
    expect(editAlpha(selection)).toEqual(expected);

    const paint = createSelectionMaskCanvas(capturePaintSelectionSnapshot(selection), DOCUMENT);
    const paintPixels = (paint as unknown as PathPixelCanvas).pixels;
    expect(expected.map((_, index) => paintPixels[index * 4 + 3])).toEqual(expected);

    const args = { toolName: 'invert', selection: getSelectionProcessorSnapshot(selection, { x: 0, y: 0 }) };
    const [inverted] = invert({ bitmap: solid(), size: DOCUMENT } as never)(args as never);
    const invertedPixels = (inverted as unknown as PathPixelCanvas).pixels;
    // Red 10 inverts to 245, so the red channel is a direct reading of the coverage used.
    const red = expected.map((_, index) => invertedPixels[index * 4]);
    expect(red).toEqual(expected.map((coverage) => Math.round(10 + (235 * coverage) / 255)));
  });

  it.each(names)('multiplies a translucent source by the coverage of a %s and keeps its colour', (name) => {
    const alpha = copiedAlpha(representations[name](BOX, 2), solid(128));

    expect(row(alpha, 7).slice(3, 8)).toEqual([0, 20, 108, 128, 128]);
    const snapshot = copySelectionToCanvas(solid(128), representations[name](BOX, 2), DOCUMENT)!;
    const { pixels, width } = snapshot.bitmap as unknown as PathPixelCanvas;
    const centre = (Math.floor(snapshot.bitmap.height / 2) * width + Math.floor(width / 2)) * 4;
    expect(Array.from(pixels.slice(centre, centre + 3))).toEqual([10, 120, 230]);
  });

  it.each([
    ['touching the document edge', { x: 0, y: 0, width: 5, height: 5 }],
    ['starting before the document origin', { x: -3, y: -2, width: 8, height: 7 }],
    ['running past the far edge', { x: 12, y: 11, width: 9, height: 9 }],
    ['at a fractional position', { x: 5.5, y: 4.25, width: 5, height: 5 }],
    ['one pixel thin at a fractional position', { x: 6.5, y: 3, width: 1, height: 8 }],
  ])('clips only at the document boundary when %s', (_label, box) => {
    const expected = editAlpha(polygon(box, 2));
    expect(expected.some((alpha) => alpha > 0 && alpha < 255)).toBe(true);

    for (const name of names) {
      expect(copiedAlpha(representations[name](box, 2)), name).toEqual(expected);
      expect(editAlpha(representations[name](box, 2)), name).toEqual(expected);
    }
  });

  it('feathers both sides of a hole in a compound path as it does in a raster mask', () => {
    const box = { x: 2, y: 2, width: 11, height: 11 };
    const hole = [3, 8] as const;
    const inHole = (x: number, y: number) => x >= hole[0] && x < hole[1] && y >= hole[0] && y < hole[1];
    const ring = raster(box, 2, (x, y) => !inHole(x, y));
    const compound: Selection = {
      ...polygon(box, 2),
      sourceTool: 'magic-wand',
      points: [
        boxContour(box),
        [
          { x: hole[0], y: hole[0] },
          { x: hole[1], y: hole[0] },
          { x: hole[1], y: hole[1] },
          { x: hole[0], y: hole[1] },
        ],
      ],
    };

    expect(row(copiedAlpha(ring), 7)).toEqual([0, 40, 215, 255, 215, 40, 0, 0, 0, 40, 215, 255, 215, 40, 0, 0]);
    expect(copiedAlpha(compound)).toEqual(copiedAlpha(ring));
    expect(editAlpha(compound)).toEqual(copiedAlpha(ring));
  });
});

describe('copies that feathering must not change', () => {
  it.each([undefined, 0])(
    'keeps a hard rectangle and a hard raster mask at their own bounds (feather %s)',
    (feather) => {
      const hard = new Array(DOCUMENT.width).fill(0).fill(255, 5, 10);
      for (const selection of [rectangle(BOX, feather), raster(BOX, feather)]) {
        expect(copySelectionToCanvas(solid(), selection, DOCUMENT)!.pos).toEqual(BOX);
        expect(row(copiedAlpha(selection), 7)).toEqual(hard);
      }
    }
  );

  it('keeps the coverage a recorded edit on a cropped layer replays with', () => {
    // A mask-driven edit feathers inside its own raster, so a layer edge that cuts the selection
    // changes the falloff there. Recorded history depends on these exact values.
    const edgeInside = getSelectionProcessorSnapshot(rectangle(BOX, 2), { x: 6, y: 6 });
    expect(Array.from(createSelectionAlphaMask(edgeInside, { width: 6, height: 1 }, edgeInside))).toEqual([
      255, 255, 255, 215, 40, 0,
    ]);
    const edgeOutside = getSelectionProcessorSnapshot(rectangle(BOX, 2), { x: 10, y: 6 });
    expect(Array.from(createSelectionAlphaMask(edgeOutside, { width: 2, height: 1 }, edgeOutside))).toEqual([0, 0]);
  });
});

describe('refused copies', () => {
  it('copies nothing for an empty selection, which is not the same as no selection', () => {
    const empty: Selection = { ...polygon(BOX, 2), points: [] };

    expect(copySelectionToCanvas(solid(), empty, DOCUMENT)).toBeNull();
    // Present but empty selects no pixel; an absent selection never reaches the mask builder.
    expect(new Set(editAlpha(empty))).toEqual(new Set([0]));
  });

  it.each(names)('copies nothing for a feathered %s that only its halo would bring into the document', (name) => {
    const outside = representations[name]({ x: -5, y: 5, width: 5, height: 5 }, 2);

    expect(new Set(editAlpha(outside))).toEqual(new Set([0]));
    expect(copySelectionToCanvas(solid(), outside, DOCUMENT)).toBeNull();
  });

  it('refuses a malformed raster mask instead of copying the unmasked source', () => {
    const selection = raster(BOX, 2);
    const malformed: Selection = { ...selection, rasterMask: { ...selection.rasterMask, data: 'AAAA' } };

    expect(copySelectionToCanvas(solid(), malformed, DOCUMENT)).toBeNull();
  });

  it.each(names)('refuses an unusable feather radius on a %s and says so', (name) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const radius of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(copySelectionToCanvas(solid(), representations[name](BOX, radius), DOCUMENT)).toBeNull();
    }
    expect(error).toHaveBeenCalledTimes(2);
    expect(String(error.mock.calls[0][0])).toContain('feather radius');
  });

  it.each(['rectangle', 'polygon'] as const)('refuses an oversized feathered %s before allocating', (name) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const source = solid();
    const allocated = PathPixelCanvas.constructed.length;
    const huge = { width: 20_000, height: 20_000 };

    expect(copySelectionToCanvas(source, representations[name]({ x: 0, y: 0, ...huge }, 2), huge)).toBeNull();
    expect(PathPixelCanvas.constructed).toHaveLength(allocated);
    expect(String(error.mock.calls[0][0])).toContain('too large');
  });

  it('refuses a raster mask whose feather halo is oversized before allocating', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const source = solid();
    const allocated = PathPixelCanvas.constructed.length;

    const huge = { width: 40_000, height: 40_000 };
    expect(copySelectionToCanvas(source, raster({ ...BOX, x: 20_000, y: 20_000 }, 15_000), huge)).toBeNull();
    expect(PathPixelCanvas.constructed).toHaveLength(allocated);
    expect(String(error.mock.calls[0][0])).toContain('too large');
  });
});
