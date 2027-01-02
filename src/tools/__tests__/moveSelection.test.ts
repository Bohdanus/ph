import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PathPixelCanvas, stubPathPixelCanvas } from '../../__tests__/fixtures/pathPixelCanvas.ts';
import type { BitmapSource, Point, Pos, Size } from '../../contexts/general-types.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import {
  createSelectionAlphaMask,
  createSelectionRegionMask,
  type SelectionProcessorSnapshot,
} from '../../util/selection.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import {
  hasSelectedPixels,
  liftSelectionPixels,
  MAX_SELECTION_MOVE_PIXELS,
  selectionsAfterToolArgs,
} from '../moveSelection.ts';
import { reposition } from '../reposition.ts';
import { commitKindForArgs, toolProcessors } from '../toolProcessors.ts';

/** Every pixel its own opaque colour, so a pixel that lands anywhere wrong is seen. */
function source({ width, height }: Size, alpha = 255) {
  const canvas = new PathPixelCanvas(width, height);
  for (let i = 0; i < width * height; i += 1) canvas.pixels.set([i + 1, 100, 200 - i, alpha], i * 4);
  return canvas;
}
const asBitmap = (canvas: PathPixelCanvas) => canvas as unknown as BitmapSource;
const pixel = (canvas: unknown, x: number, y: number) => {
  const { pixels, width } = canvas as PathPixelCanvas;
  return [...pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)];
};
const rect = (x: number, y: number, width: number, height: number, featherRadius = 0): SelectionProcessorSnapshot => ({
  points: [
    [
      { x, y },
      { x: x + width, y },
      { x: x + width, y: y + height },
      { x, y: y + height },
    ],
  ],
  featherRadius,
  antiAlias: true,
});
const moveArgs = (selection: SelectionProcessorSnapshot, delta: Point, layerBounds: Pos) => ({
  toolName: 'reposition' as const,
  selectionMove: { selectionId: 's', selection, delta, layerBounds, outlineOrigin: { x: 0, y: 0 } },
});
const CLEAR = [0, 0, 0, 0];

beforeEach(stubPathPixelCanvas);
afterEach(() => vi.unstubAllGlobals());

describe('moving selected pixels', () => {
  const size = { width: 6, height: 4 };
  const bounds = { x: 0, y: 0, ...size };

  it('moves the pixels, clears where they were and leaves the source alone, with source and target overlapping', () => {
    const bitmap = source(size);
    const before = bitmap.pixels.slice();
    const [canvas, patch] = reposition({ bitmap: asBitmap(bitmap), size })(
      moveArgs(rect(1, 1, 2, 2), { x: 1, y: 0 }, bounds)
    );

    for (let y = 0; y < 4; y += 1) {
      for (let x = 0; x < 6; x += 1) {
        const inTarget = x >= 2 && x < 4 && y >= 1 && y < 3;
        const vacated = x === 1 && y >= 1 && y < 3;
        const expected = inTarget ? pixel(bitmap, x - 1, y) : vacated ? CLEAR : pixel(bitmap, x, y);
        expect(pixel(canvas, x, y), `${x},${y}`).toEqual(expected);
      }
    }
    expect(patch).toBeUndefined();
    expect(bitmap.pixels).toEqual(before);
  });

  it('divides a feathered pixel, so what moves and what stays add up to the original alpha', () => {
    const big = { width: 14, height: 12 };
    const bitmap = source(big, 200);
    const selection = rect(4, 4, 5, 4, 2);
    const lift = liftSelectionPixels({ raster: asBitmap(bitmap), size: big }, selection)!;
    const mask = createSelectionAlphaMask(selection, big, selection);

    let partial = 0;
    for (let y = 0; y < lift.box.height; y += 1) {
      for (let x = 0; x < lift.box.width; x += 1) {
        const docX = lift.box.x + x;
        const docY = lift.box.y + y;
        const moved = pixel(lift.moved, x, y)[3];
        const restIndex = ((docY - lift.region.y) * lift.region.width + docX - lift.region.x) * 4 + 3;
        expect(moved + lift.rest.data[restIndex]).toBe(200);
        expect(moved).toBe(Math.round((200 * mask[docY * big.width + docX]) / 255));
        if (moved > 0 && moved < 200) partial += 1;
      }
    }
    expect(partial).toBeGreaterThan(0);
  });

  it.each([
    ['left and up', { x: -3, y: -2 }, { x: 8, y: 19, width: 8, height: 5 }],
    ['right and down', { x: 5, y: 3 }, { x: 10, y: 20, width: 8, height: 6 }],
  ])('grows the layer to keep pixels moved past its edge: %s', (_name, delta, expected) => {
    const bitmap = source(size);
    const [canvas, patch] = reposition({ bitmap: asBitmap(bitmap), size })(
      moveArgs(rect(1, 1, 2, 2), delta, { x: 10, y: 20, ...size })
    );
    expect(patch).toEqual(expected);
    expect(canvas).toMatchObject({ width: expected.width, height: expected.height });
    const at = (x: number, y: number) => pixel(canvas, x + 10 - expected.x, y + 20 - expected.y);
    expect(at(1 + delta.x, 1 + delta.y)).toEqual(pixel(bitmap, 1, 1));
    expect(at(2 + delta.x, 2 + delta.y)).toEqual(pixel(bitmap, 2, 2));
    expect(at(1, 1)).toEqual(CLEAR);
    expect(at(0, 0)).toEqual(pixel(bitmap, 0, 0));
  });

  it.each([
    ['keeps a fractional size its raster was rounded up from', 5.5, 8.5],
    ['uses the raster size when the layer is no longer the recorded one', 9, 9],
  ])('%s', (_name, recordedWidth, width) => {
    const [canvas, patch] = reposition({ bitmap: asBitmap(source(size)), size })(
      moveArgs(rect(1, 1, 2, 2), { x: -4, y: 0 }, { x: 10, y: 20, width: recordedWidth, height: 4 })
    );
    expect(canvas.width).toBe(9);
    expect(patch).toMatchObject({ x: 7, width, height: 4 });
  });

  it('takes only the part of the selection that is on the layer', () => {
    const bitmap = source(size);
    const [canvas] = reposition({ bitmap: asBitmap(bitmap), size })(
      moveArgs(rect(-5, -5, 6, 6), { x: 2, y: 0 }, bounds)
    );
    expect(pixel(canvas, 0, 0)).toEqual(CLEAR);
    expect(pixel(canvas, 2, 0)).toEqual(pixel(bitmap, 0, 0));
    expect(pixel(canvas, 1, 0)).toEqual(pixel(bitmap, 1, 0));
  });

  it('follows a pixel mask, holes included', () => {
    const bitmap = source(size);
    const encoded = encodeRasterSelectionMask(Uint8Array.from([1, 0, 1]), 3, 1, { x: 0, y: 0, width: 3, height: 1 })!;
    const rasterMask = { ...encoded, x: 1, y: 2 };
    const [canvas] = reposition({ bitmap: asBitmap(bitmap), size })(
      moveArgs({ points: [], rasterMask, featherRadius: 0, antiAlias: true }, { x: 0, y: -2 }, bounds)
    );
    expect([1, 2, 3].map((x) => pixel(canvas, x, 2))).toEqual([CLEAR, pixel(bitmap, 2, 2), CLEAR]);
    expect([1, 2, 3].map((x) => pixel(canvas, x, 0))).toEqual([1, 2, 3].map((x) => pixel(bitmap, x, x === 2 ? 0 : 2)));
  });

  it('computes the same coverage as the whole-raster mask, over the reachable pixels only', () => {
    const big = { width: 20, height: 16 };
    const selection = rect(6, 5, 5, 4, 2);
    const whole = createSelectionAlphaMask(selection, big, selection);
    const region = createSelectionRegionMask(selection, big)!;
    expect(region.bounds.width * region.bounds.height).toBeLessThan(20 * 16);
    const placed = new Uint8Array(whole.length);
    region.alpha.forEach((value, i) => {
      const x = region.bounds.x + (i % region.bounds.width);
      const y = region.bounds.y + Math.floor(i / region.bounds.width);
      placed[y * big.width + x] = value;
    });
    expect(placed).toEqual(whole);
  });

  it('moves a finer backing raster whole, including detail its logical copy does not show', () => {
    // A 6x4 layer kept at 2x. The logical copy is empty; one backing pixel per cell is not.
    const backing = new PathPixelCanvas(12, 8);
    const ink = [9, 9, 9, 255];
    backing.pixels.set(ink, (3 * 12 + 3) * 4);
    backing.pixels.set(ink, (7 * 12 + 11) * 4);
    const [canvas, patch] = reposition({
      bitmap: asBitmap(new PathPixelCanvas(6, 4)),
      size,
      backing: asBitmap(backing),
    })(moveArgs(rect(1, 1, 2, 2), { x: -2, y: 1 }, { x: 10, y: 20, ...size }));

    // Backing (3, 3) is 2 logical pixels further left: past the edge, so the layer grows by one.
    expect(patch).toEqual({ x: 9, y: 20, width: 7, height: 4 });
    expect(canvas).toMatchObject({ width: 14, height: 8 });
    const inked = [];
    for (let y = 0; y < 8; y += 1) for (let x = 0; x < 14; x += 1) if (pixel(canvas, x, y)[3]) inked.push([x, y]);
    expect(inked).toEqual([
      [1, 5],
      [13, 7],
    ]);
  });

  it('changes nothing when the selection holds no visible pixel', () => {
    const bitmap = source(size, 0);
    expect(reposition({ bitmap: asBitmap(bitmap), size })(moveArgs(rect(1, 1, 2, 2), { x: 1, y: 1 }, bounds))).toEqual([
      bitmap,
    ]);
  });

  it('refuses a distance the layer cannot grow to before allocating the grown layer', () => {
    const bitmap = source(size);
    const allocated: number[] = [];
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends PathPixelCanvas {
        constructor(width: number, height: number) {
          allocated.push(width * height);
          super(width, height);
        }
      }
    );
    expect(() =>
      reposition({ bitmap: asBitmap(bitmap), size })(
        moveArgs(rect(1, 1, 2, 2), { x: MAX_SELECTION_MOVE_PIXELS, y: 0 }, bounds)
      )
    ).toThrow(/needs a .* layer/);
    expect(Math.max(...allocated)).toBeLessThanOrEqual(size.width * size.height);
  });

  it('refuses a selection over the pixel limit before allocating anything', () => {
    PathPixelCanvas.constructed = [];
    const huge = { width: 5000, height: 5000 };
    expect(() => createSelectionRegionMask(rect(0, 0, 5000, 5000), huge)).toThrow(/selected area is too large/);
    expect(PathPixelCanvas.constructed).toHaveLength(0);
    expect(toolProcessors.reposition.maxStagingPixelCount).toBe(MAX_SELECTION_MOVE_PIXELS);
  });
});

describe('the layer grows from where it sits now (PEWORK-1450)', () => {
  const size = { width: 6, height: 4 };
  // Where the layer sat at press. A replay with an earlier entry switched off can hold it elsewhere.
  const recorded = { x: 10, y: 10, ...size };
  const run = (layerOrigin: Point | undefined, selection: SelectionProcessorSnapshot, delta: Point) =>
    reposition({ bitmap: asBitmap(source(size)), size, ...(layerOrigin ? { layerOrigin } : {}) })(
      moveArgs(selection, delta, recorded)
    );

  it('grows left and up from the origin it is given, not from the one recorded at press', () => {
    const [, patch] = run({ x: 0, y: 0 }, rect(0, 0, 1, 1), { x: -2, y: -1 });
    expect(patch).toEqual({ x: -2, y: -1, width: 8, height: 5 });
  });

  it('keeps the origin it is given on an axis that grows only on the far side', () => {
    const [, patch] = run({ x: 3.5, y: -7 }, rect(5, 3, 1, 1), { x: 2, y: 1 });
    expect(patch).toEqual({ x: 3.5, y: -7, width: 8, height: 5 });
  });

  it('moves one axis from the given origin and leaves the other where the layer sits', () => {
    expect(run({ x: 4, y: 20 }, rect(0, 0, 1, 1), { x: -3, y: 0 })[1]).toEqual({ x: 1, y: 20, width: 9, height: 4 });
    expect(run({ x: 4, y: 20 }, rect(0, 0, 1, 1), { x: 0, y: -2 })[1]).toEqual({ x: 4, y: 18, width: 6, height: 6 });
  });

  it('uses the recorded position when the caller gives no origin', () => {
    expect(run(undefined, rect(0, 0, 1, 1), { x: -2, y: -1 })[1]).toEqual({ x: 8, y: 9, width: 8, height: 5 });
  });

  it('returns no position when nothing grows, wherever the layer sits', () => {
    expect(run({ x: 99, y: -99 }, rect(1, 1, 1, 1), { x: 1, y: 1 })[1]).toBeUndefined();
  });
});

describe('selection growth uses staged document-space dimensions (PEWORK-1721)', () => {
  const size = { width: 4, height: 4 };

  it.each([
    [
      { width: 3.2, height: 3.4 },
      { width: 3.9, height: 3.8 },
      { width: 4.2, height: 4.4 },
    ],
    [
      { width: 3.5, height: 3.25 },
      { width: 8.5, height: 6.5 },
      { width: 4.5, height: 4.25 },
    ],
  ])('prefers staged extent %o over recorded extent %o', (layerExtent, recordedExtent, expected) => {
    const raster = source(size, 140);
    const before = raster.pixels.slice();
    const recorded = moveArgs(rect(0, 0, 1, 1), { x: -1, y: -1 }, { x: 9, y: 9, ...recordedExtent });
    const recordedBefore = structuredClone(recorded);
    const [canvas, patch] = reposition({
      bitmap: asBitmap(raster),
      size,
      layerOrigin: { x: -0.5, y: 2.25 },
      layerExtent,
    })(recorded);
    expect(patch).toEqual({ x: -1.5, y: 1.25, ...expected });
    expect(canvas).toMatchObject({ width: 5, height: 5 });
    expect(pixel(canvas, 0, 0)).toEqual(pixel(raster, 0, 0));
    expect(pixel(canvas, 1, 1)).toEqual(CLEAR);
    expect(pixel(canvas, 4, 4)).toEqual(pixel(raster, 3, 3));
    expect(raster.pixels).toEqual(before);
    expect(recorded).toEqual(recordedBefore);
  });

  it.each([0, -3, Number.NaN, Number.POSITIVE_INFINITY])(
    'grows from the recorded extent when the staged one is %s',
    (unusable) => {
      const recorded = moveArgs(rect(0, 0, 1, 1), { x: -1, y: -1 }, { x: 9, y: 9, width: 3.5, height: 3.25 });
      const [, patch] = reposition({
        bitmap: asBitmap(source(size, 140)),
        size,
        layerOrigin: { x: -0.5, y: 2.25 },
        layerExtent: { width: unusable, height: unusable },
      })(recorded);

      // The same growth as above, from the recorded size, which rounds up to this raster's own grid.
      expect(patch).toEqual({ x: -1.5, y: 1.25, width: 4.5, height: 4.25 });
    }
  );

  it('keeps the original backing scale when it applies a fractional logical patch', () => {
    const backing = new PathPixelCanvas(8, 8);
    backing.pixels.set([11, 22, 33, 99], (1 * 8 + 1) * 4);
    backing.pixels.set([44, 55, 66, 128], (7 * 8 + 7) * 4);
    const [canvas, patch] = reposition({
      bitmap: asBitmap(new PathPixelCanvas(4, 4)),
      size,
      backing: asBitmap(backing),
      layerExtent: { width: 3.25, height: 3.5 },
    })(moveArgs(rect(0, 0, 1, 1), { x: -1, y: -1 }, { x: 0, y: 0, width: 3.75, height: 3.75 }));
    expect(patch).toEqual({ x: -1, y: -1, width: 4.25, height: 4.5 });
    expect(canvas).toMatchObject({ width: 10, height: 10 });
    expect(pixel(canvas, 1, 1)).toEqual([11, 22, 33, 99]);
    expect(pixel(canvas, 9, 9)).toEqual([44, 55, 66, 128]);
  });
});

describe('the recorded selection move', () => {
  const args = moveArgs(rect(0, 0, 1, 1), { x: 1, y: 0 }, { x: 0, y: 0, width: 1, height: 1 });

  it('is a raster edit, while every other reposition stays geometry', () => {
    expect(commitKindForArgs(toolProcessors.reposition, args)).toBe('raster');
    expect(commitKindForArgs(toolProcessors.reposition, { toolName: 'reposition', move: { x: 1, y: 1 } })).toBe(
      'geometry'
    );
    expect(commitKindForArgs(toolProcessors.reposition, { toolName: 'reposition' })).toBe('geometry');
  });

  it('refuses stored args that cannot be replayed', () => {
    const validate = (value: unknown) => () => toolProcessors.reposition.validateStoredArgs!(value as ToolArgs);
    expect(validate(args)).not.toThrow();
    expect(validate({ toolName: 'reposition', move: { x: 1, y: 1 } })).not.toThrow();
    const broken = { ...args, selectionMove: { ...args.selectionMove, delta: { x: 0.5, y: 0 } } };
    expect(validate(broken)).toThrow(/malformed/);
  });

  it('places the outline absolutely and leaves other selections alone', () => {
    const outline = (id: string) => ({ id, isActive: true, points: [], pos: { x: 3, y: 4, width: 1, height: 1 } });
    const selections = [outline('s'), outline('other')];
    const moved = selectionsAfterToolArgs(selections, args);
    expect(moved[0].pos).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    expect(moved[1]).toBe(selections[1]);
    expect(selectionsAfterToolArgs(moved, args)).toEqual(moved);
    expect(selectionsAfterToolArgs(selections, { toolName: 'reposition', move: { x: 1, y: 1 } })).toBe(selections);
  });
});

describe('whether a selection holds any pixels', () => {
  const size = { width: 14, height: 12 };
  const sparse = () => {
    const canvas = new PathPixelCanvas(size.width, size.height);
    canvas.pixels.set([10, 20, 30, 1], (6 * size.width + 6) * 4);
    canvas.pixels.set([10, 20, 30, 255], (1 * size.width + 12) * 4);
    return { raster: asBitmap(canvas), size };
  };

  it.each([
    ['one faint pixel inside', rect(5, 5, 4, 4)],
    ['nothing inside', rect(1, 1, 3, 3)],
    ['a faint pixel only under the feathered edge', rect(8, 8, 3, 3, 3)],
    ['an opaque pixel inside', rect(11, 0, 3, 3)],
    ['a selection off the layer', rect(40, 40, 3, 3)],
  ])('answers as the cut would, for %s', (_name, selection) => {
    const lift = liftSelectionPixels(sparse(), selection);
    expect(hasSelectedPixels(sparse(), selection)).toBe(lift !== null);
  });

  it('makes no surface for the pixels that would move, and hands the one it reads through over', () => {
    const made: unknown[] = [];
    const Canvas = globalThis.OffscreenCanvas;
    const input = sparse();
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Canvas {
        constructor(width: number, height: number) {
          super(width, height);
          made.push(this);
        }
      }
    );
    const retired: unknown[] = [];

    expect(hasSelectedPixels(input, rect(5, 5, 4, 4), (surface) => retired.push(surface))).toBe(true);

    // The selection mask has a surface of its own; the other one is the read.
    expect(made).toHaveLength(2);
    expect(retired).toHaveLength(1);
    expect(made).toContain(retired[0]);
  });
});

describe('the memory a lift takes', () => {
  it('keeps no second alpha plane the size of the region', () => {
    // At two raster pixels per logical pixel the region (400) differs from the selection's own mask (100).
    const raster = { width: 40, height: 40 };
    const bitmap = source(raster, 200);
    const lengths: number[] = [];
    class Counted extends Uint8Array {
      constructor(...args: unknown[]) {
        super(...(args as ConstructorParameters<typeof Uint8Array>));
        lengths.push(this.length);
      }
    }
    vi.stubGlobal('Uint8Array', Counted);

    const lift = liftSelectionPixels({ raster: asBitmap(bitmap), size: { width: 20, height: 20 } }, rect(2, 2, 10, 10));

    expect(lift!.box).toEqual({ x: 4, y: 4, width: 20, height: 20 });
    expect(lengths).not.toContain(400);
  });

  it('tables the columns and rows of a wide region only, and none to look for a first pixel', () => {
    const from = () => ({ raster: asBitmap(source({ width: 40, height: 40 }, 200)), size: { width: 40, height: 40 } });
    const wide = from();
    const thin = from();
    const looked = from();
    const tables: number[] = [];
    class Counted extends Int32Array {
      constructor(...args: unknown[]) {
        super(...(args as ConstructorParameters<typeof Int32Array>));
        tables.push(this.length);
      }
    }
    vi.stubGlobal('Int32Array', Counted);

    liftSelectionPixels(wide, rect(2, 2, 20, 10));
    expect(tables.splice(0)).toEqual([20, 10]);
    // 30 x 2 pixels: the two tables would be 128 bytes against the 60 a plane of answers took.
    expect(liftSelectionPixels(thin, rect(2, 2, 30, 2))!.box.width).toBe(30);
    expect(tables.splice(0)).toEqual([]);
    expect(hasSelectedPixels(looked, rect(2, 2, 20, 10))).toBe(true);
    expect(tables).toEqual([]);
  });
});
