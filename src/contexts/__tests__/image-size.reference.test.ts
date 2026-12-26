// Goes to: src/contexts/__tests__/image-size.reference.test.ts (a new file under src/, no registration needed).
//
// `Image > Image Size` against references that do not share its arithmetic: the place of a layer against exact
// rational rounding, the frame an entry scales from against its documented rule, and the three size limits at
// the exact pixel where each one starts to refuse. These are pure functions; nothing is allocated.
import { describe, expect, it } from 'vitest';

import type { DocumentFrame } from '../document-frame.ts';
import { imageSizeBlocker, imageSizeRefusal, resizeOrigin, scaleLayerPos, type SkippedResize } from '../image-size.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { MAX_IMAGE_SIZE_PIXELS, MAX_PSD_PIXELS, MAX_PSD_SIDE } from '../../util/raster-limits.ts';

/** `round(n / d)` with halves going up, in exact integers: no floating point is involved. */
/** A raster whose size is all that is read: nothing is allocated. */
const raster = (width: number, height: number) => ({ width, height }) as unknown as Layer['bitmap'];

const roundHalfUp = (numerator: bigint, denominator: bigint): bigint => {
  const doubled = 2n * numerator + denominator;
  const twice = 2n * denominator;
  let quotient = doubled / twice;
  if (doubled % twice !== 0n && doubled < 0n !== twice < 0n) quotient -= 1n;
  return quotient;
};
const edge = (offset: number, to: number, from: number) =>
  Number(roundHalfUp(BigInt(offset) * BigInt(to), BigInt(from)));

describe('scaleLayerPos against exact rational rounding', () => {
  it('puts both edges of every layer where round(distance from the origin x new/old) says', () => {
    let cases = 0;
    for (const origin of [0, -7, 13]) {
      for (let from = 1; from <= 12; from += 1) {
        for (const to of [1, 2, 3, 5, 8, 13, 24, 40]) {
          for (let start = -20; start <= 20; start += 3) {
            for (const length of [1, 2, 3, 5, 8, 13]) {
              const frame: DocumentFrame = { x: origin, y: 0, width: from, height: 1 };
              const [first, last] = [edge(start - origin, to, from), edge(start + length - origin, to, from)];
              const placed = scaleLayerPos({ x: start, y: 0, width: length, height: 1 }, frame, {
                ...frame,
                width: to,
              });
              expect(placed.x, `x ${origin}/${from}->${to} @${start}+${length}`).toBe(origin + first);
              expect(placed.width, `w ${origin}/${from}->${to} @${start}+${length}`).toBe(Math.max(1, last - first));
              expect(placed.y).toBe(0);
              expect(placed.height).toBe(1);
              cases += 1;
            }
          }
        }
      }
    }
    expect(cases).toBe(3 * 12 * 8 * 14 * 6);
  });

  it('scales each axis by its own ratio, so a wide change leaves the height alone', () => {
    const frame = { x: 0, y: 0, width: 4, height: 10 };
    expect(scaleLayerPos({ x: 1, y: 3, width: 2, height: 5 }, frame, { ...frame, width: 12 })).toEqual({
      x: 3,
      y: 3,
      width: 6,
      height: 5,
    });
    expect(scaleLayerPos({ x: 1, y: 3, width: 2, height: 5 }, frame, { ...frame, height: 30 })).toEqual({
      x: 1,
      y: 9,
      width: 2,
      height: 15,
    });
  });

  it('never leaves a gap between two layers that touch, and loses no layer', () => {
    const frame = { x: -4, y: 0, width: 11, height: 1 };
    for (let to = 1; to <= 40; to += 1) {
      for (let cut = -3; cut <= 6; cut += 1) {
        const left = scaleLayerPos({ x: -4, y: 0, width: cut + 4, height: 1 }, frame, { ...frame, width: to });
        const right = scaleLayerPos({ x: cut, y: 0, width: 7 - cut, height: 1 }, frame, { ...frame, width: to });
        expect(left.x + left.width, `to ${to} cut ${cut}`).toBeGreaterThanOrEqual(right.x);
        expect(left.width).toBeGreaterThanOrEqual(1);
        expect(right.width).toBeGreaterThanOrEqual(1);
      }
    }
  });
});

describe('resizeOrigin, the frame an Image Size entry scales from', () => {
  const frame = (width: number): DocumentFrame => ({ x: 0, y: 0, width, height: 5 });
  const [F0, F1, F2, F3] = [frame(7), frame(14), frame(21), frame(28)];
  const skipped = (recorded: DocumentFrame, actual: DocumentFrame): SkippedResize => ({ recorded, actual });

  it('is the frame the entry recorded when no earlier Image Size is switched off', () => {
    expect(resizeOrigin(F1, F1, null)).toEqual(F1);
    expect(resizeOrigin(F1, F0, null)).toEqual(F1);
  });

  it('is the frame the pixels really had when the entry follows a switched-off resize that recorded its start', () => {
    // The resize to F1 is off: the layers still sit in F0, and the document frame is F0.
    expect(resizeOrigin(F1, F0, skipped(F1, F0))).toEqual(F0);
    // The switched-off resize itself started from a frame the pixels had before an earlier one, F2.
    expect(resizeOrigin(F1, F0, skipped(F1, F2))).toEqual(F2);
  });

  it('keeps the recorded frame when it does not start where the switched-off resize ended', () => {
    expect(resizeOrigin(F2, F0, skipped(F1, F3))).toEqual(F2);
  });

  it('keeps the recorded frame when the document is already in it, even after a switched-off resize', () => {
    expect(resizeOrigin(F1, F1, skipped(F1, F3))).toEqual(F1);
  });

  it('tells two frames apart by every field', () => {
    const moved = { ...F1, x: 3 };
    expect(resizeOrigin(F1, moved, skipped(F1, F0))).toEqual(F0);
    expect(resizeOrigin(F1, { ...F1, height: 6 }, skipped(F1, F0))).toEqual(F0);
    expect(resizeOrigin(moved, F0, skipped(F1, F2))).toEqual(moved);
  });
});

describe('imageSizeBlocker for a raster with no pixels', () => {
  const layer = (width: number, height: number): Layer =>
    ({
      id: 'a',
      name: 'Empty',
      isBedrock: false,
      tmpCanvas: null,
      bitmap: { width, height },
      pos: { x: 0, y: 0, width: 4, height: 3 },
      operations: [],
    }) as unknown as Layer;
  const record = (...layers: Layer[]): LayersRecord => Object.fromEntries(layers.map((entry) => [entry.id, entry]));

  it.each([
    [0, 3],
    [4, 0],
    [0, 0],
  ])('refuses a %i x %i raster and names the layer', (width, height) => {
    expect(imageSizeBlocker(record(layer(width, height)))).toMatch(/"Empty" has no pixels to resize/);
  });

  it('accepts a one pixel raster', () => {
    expect(imageSizeBlocker(record(layer(1, 1)))).toBeNull();
  });
});

describe('imageSizeRefusal at the exact limits', () => {
  /** A layer that fills the frame, with a raster the test sizes: only widths and heights are read. */
  const filling = (frame: DocumentFrame, backing = raster(frame.width, frame.height)): LayersRecord => ({
    a: {
      id: 'a',
      name: 'Photo',
      isBedrock: true,
      tmpCanvas: null,
      bitmap: backing,
      pos: { x: frame.x, y: frame.y, width: frame.width, height: frame.height },
      operations: [],
    } as unknown as Layer,
  });
  const same = (frame: DocumentFrame, layers: LayersRecord) =>
    imageSizeRefusal({ width: frame.width, height: frame.height }, frame, layers);

  describe('the side limit', () => {
    it.each([
      [29_999, 1, null],
      [30_000, 1, null],
      [30_001, 1, /30,000 pixels per side/],
      [1, 30_000, null],
      [1, 30_001, /30,000 pixels per side/],
    ])('%i x %i from 10 x 10', (width, height, expected) => {
      const frame = { x: 0, y: 0, width: 10, height: 10 };
      const refusal = imageSizeRefusal({ width, height }, frame, filling(frame));
      if (expected === null) expect(refusal).toBeNull();
      else expect(refusal).toMatch(expected);
    });

    it('lets a document that was opened wider than the limit get narrower, and refuses any growth of that side', () => {
      const wide = { x: 0, y: 0, width: 40_000, height: 1 };
      const layers = filling(wide);
      expect(imageSizeRefusal({ width: 35_000, height: 1 }, wide, layers)).toBeNull();
      expect(imageSizeRefusal({ width: 40_000, height: 1 }, wide, layers)).toBeNull();
      expect(imageSizeRefusal({ width: 40_001, height: 1 }, wide, layers)).toMatch(/30,000/);
      const tall = { x: 0, y: 0, width: 1, height: 40_000 };
      expect(imageSizeRefusal({ width: 1, height: 35_000 }, tall, filling(tall))).toBeNull();
      expect(imageSizeRefusal({ width: 1, height: 40_001 }, tall, filling(tall))).toMatch(/30,000/);
    });
  });

  describe('the PSD total: the frame and every layer together, which autosave writes', () => {
    it('allows exactly the budget and refuses one pixel more, for a growing document', () => {
      // A 4096 x 4096 frame and the layer that fills it are 33.5 MP together; 8192 x 4096 twice is the budget.
      const half = { x: 0, y: 0, width: 4096, height: 4096 };
      expect(imageSizeRefusal({ width: 8192, height: 4096 }, half, filling(half))).toBeNull();
      expect(imageSizeRefusal({ width: 8192, height: 4097 }, half, filling(half))).toMatch(/67,108,864 pixels/);
      expect(imageSizeRefusal({ width: 8193, height: 4096 }, half, filling(half))).toMatch(/67,108,864 pixels/);
    });

    it('lets a document that is already above the budget shrink a little, stay the same size, but not grow', () => {
      const big = { x: 0, y: 0, width: 8000, height: 8000 };
      const layers = filling(big);
      expect(2 * 8000 * 8000).toBeGreaterThan(MAX_PSD_PIXELS);
      expect(imageSizeRefusal({ width: 7999, height: 8000 }, big, layers)).toBeNull();
      expect(same(big, layers)).toBeNull();
      expect(imageSizeRefusal({ width: 8001, height: 8000 }, big, layers)).toMatch(/67,108,864 pixels/);
    });

    it('counts the frame and the layers, each on its own', () => {
      const frame = { x: 0, y: 0, width: 4096, height: 4096 };
      const small: LayersRecord = {
        a: { ...filling(frame).a!, pos: { x: 0, y: 0, width: 4096, height: 1024 }, bitmap: raster(4096, 1024) },
      };
      // The layer alone would pass (8192 x 1750 is 14 MP); only with the 57 MP frame is the total over the budget.
      expect(imageSizeRefusal({ width: 8192, height: 4096 }, frame, small)).toBeNull();
      expect(imageSizeRefusal({ width: 8192, height: 7000 }, frame, small)).toMatch(/67,108,864 pixels/);
      // And the frame alone would pass: it is the layer, 10000 x 10000 once doubled, that pushes it over.
      const tiny = { x: 0, y: 0, width: 100, height: 100 };
      const huge: LayersRecord = {
        a: { ...filling(tiny).a!, pos: { x: 0, y: 0, width: 5000, height: 5000 }, bitmap: raster(5000, 5000) },
      };
      expect(imageSizeRefusal({ width: 100, height: 100 }, tiny, huge)).toBeNull();
      expect(imageSizeRefusal({ width: 200, height: 200 }, tiny, huge)).toMatch(/67,108,864 pixels/);
    });
  });

  describe('old and new rasters together', () => {
    const frame = { x: 0, y: 0, width: 1000, height: 1000 };
    const withRaster = (pixels: number) => filling(frame, raster(pixels, 1));
    // A raster that is no longer the size of its layer is still counted at its real size. The new layer is 1 MP.
    const limit = MAX_IMAGE_SIZE_PIXELS - 1_000_000;

    it('allows the old and new rasters exactly at the limit, and refuses one pixel more', () => {
      expect(same(frame, withRaster(limit))).toBeNull();
      expect(same(frame, withRaster(limit + 1))).toMatch(/needs too much memory/);
    });
  });

  describe('the furthest a layer may sit from the origin', () => {
    const farthest = 0x7fffffff - MAX_PSD_SIDE;
    const frame = { x: 0, y: 0, width: 4, height: 4 };
    const at = (x: number, y: number): LayersRecord => ({
      a: { ...filling(frame).a!, pos: { x, y, width: 1, height: 1 }, bitmap: raster(1, 1) },
    });

    it.each([
      ['x', farthest, 0],
      ['y', 0, farthest],
      ['x', -farthest, 0],
    ])('allows %s at the limit and refuses one pixel further', (_axis, x, y) => {
      expect(same(frame, at(x, y))).toBeNull();
      const beyond = x === 0 ? at(x, y + Math.sign(y)) : at(x + Math.sign(x), y);
      expect(same(frame, beyond)).toMatch(/too far from the image/);
    });
  });
});
