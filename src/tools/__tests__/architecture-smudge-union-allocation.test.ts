/**
 * PEWORK-280: the size of the canvases the version-2 Smudge processor builds, recorded at the
 * constructor, before any pixel exists.
 *
 * `smudgeV2` works on ONE canvas that covers the layer AND the stroke's working region, so region
 * pixels outside the layer read as transparent and writes have somewhere to land. The region is
 * bounded (`SMUDGE_PICKUP_MAX_REGION_PIXELS`); the union of the region and a distant layer is not,
 * and the canvas is built before the processor knows whether the stroke changed anything. A 32x32
 * layer at the origin of a 6000x4000 document, smudged by one dab at (5950, 3950), has 2,025 pixels
 * of work and a 23,730,729-pixel canvas (about 95 MB of RGBA) for it.
 *
 * PEWORK-282 repaired the no-op case: a working region wholly outside the layer reads only transparent
 * pixels, so with no Finger Painting and no Sample All Layers the processor answers with the identity
 * before it builds the union canvas. The two repair cases that were `it.fails` here are ordinary tests
 * now, the baseline characterizations assert the exact allowed path, and the boundary, mode and
 * premise tests are at the bottom. Genuine growth still builds the union (S-I1b is a separate slice).
 *
 * What this file is: the measurement, an independent estimate of that size that it is checked
 * against across placements, and the repair's acceptance cases. What it is not: a
 * memory measurement (the canvases here are sparse, and a real host's allocation is a separate
 * question), or a claim about the legacy renderer, whose read-back bound `smudge.region.test.ts` covers.
 *
 * Not covered here and why: the selection mask is applied by the gesture around the processor, not
 * in it, so it cannot change what the processor allocates; a dropped (lost) GPU texture is not part
 * of this CPU renderer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Pos } from '../../contexts/general-types.ts';
import type { SmudgeToolArgs } from '../smudge.ts';
import { SMUDGE_PICKUP_MAX_REGION_PIXELS } from '../smudgePickup.ts';
import { applySmudgePickupToRegion } from '../smudgePickup.ts';
import { SMUDGE_ALGORITHM_PICKUP, planSmudgeV2, smudgeRegionOutsideLayer, smudgeTool } from '../smudgeV2.ts';

/**
 * CPU-bound tests that take 15 s on an idle machine under `--coverage` and 30 s or more on a hosted runner, which is
 * the default 30 s ceiling (CI 353, 354, 356 and 357 failed on exactly this). A hang is still caught.
 */
const COVERAGE_RUN_TIMEOUT_MS = 120_000;

type Size = { width: number; height: number };

/**
 * An `OffscreenCanvas` that stores only the pixels written to it (alpha or colour non-zero), so a
 * 24-million-pixel canvas costs nothing here, and records the size of every one constructed.
 */
class SparseCanvas {
  static created: Size[] = [];
  readonly width: number;
  readonly height: number;
  readonly cells = new Map<number, number[]>();

  constructor(width: number, height: number) {
    this.width = Math.floor(width);
    this.height = Math.floor(height);
    SparseCanvas.created.push({ width: this.width, height: this.height });
  }

  set(x: number, y: number, rgba: number[]) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const key = y * this.width + x;
    if (rgba.every((value) => value === 0)) this.cells.delete(key);
    else this.cells.set(key, rgba);
  }

  getContext() {
    return {
      drawImage: (source: SparseCanvas, dx = 0, dy = 0) => {
        for (const [key, rgba] of source.cells) {
          this.set((key % source.width) + dx, Math.floor(key / source.width) + dy, rgba);
        }
      },
      getImageData: (x: number, y: number, w: number, h: number) => {
        const data = new Uint8ClampedArray(w * h * 4);
        for (const [key, rgba] of this.cells) {
          const column = (key % this.width) - x;
          const row = Math.floor(key / this.width) - y;
          if (column < 0 || row < 0 || column >= w || row >= h) continue;
          data.set(rgba, (row * w + column) * 4);
        }
        return { data, width: w, height: h };
      },
      putImageData: (image: { data: Uint8ClampedArray; width: number; height: number }, x: number, y: number) => {
        for (let row = 0; row < image.height; row++) {
          for (let column = 0; column < image.width; column++) {
            const from = (row * image.width + column) * 4;
            this.set(x + column, y + row, Array.from(image.data.subarray(from, from + 4)));
          }
        }
      },
    };
  }
}

beforeEach(() => {
  SparseCanvas.created = [];
  vi.stubGlobal('OffscreenCanvas', SparseCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const area = (size: Size) => size.width * size.height;
const largest = () => SparseCanvas.created.reduce((max, size) => Math.max(max, area(size)), 0);

/** A layer of the given size, filled with one opaque colour. */
const solidLayer = (width: number, height: number, rgba: number[] = [200, 40, 40, 255]) => {
  const layer = new SparseCanvas(width, height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) layer.set(x, y, rgba);
  return layer;
};

/** The constructors the processor itself ran: the fixture's own are not part of what is measured. */
const runProcessor = (
  layer: SparseCanvas,
  args: SmudgeToolArgs,
  documentSample?: { bitmap: ImageBitmap; x: number; y: number }
) => {
  SparseCanvas.created = [];
  const [canvas, patch] = smudgeTool({
    bitmap: layer as unknown as ImageBitmap,
    size: layer,
    ...(documentSample ? { documentSample } : {}),
  })(args);
  return { canvas: canvas as unknown as SparseCanvas, patch: patch as Pos | undefined };
};

const strokeArgs = (overrides: Partial<SmudgeToolArgs>): SmudgeToolArgs => ({
  toolName: 'smudge',
  size: 32,
  hardness: 50,
  strength: 85,
  points: [{ x: 5950, y: 3950 }],
  algorithm: SMUDGE_ALGORITHM_PICKUP,
  clipToDocument: true,
  ...overrides,
});

const framed = (layer: Pos, document: Pos) => ({ layerBounds: layer, documentBounds: document });

/**
 * Independent estimate of the work canvas: the bounding box of the layer's pixels (0..w-1, 0..h-1)
 * and the plan's region. It is derived from the documented geometry, not read from the processor.
 */
const unionSize = (layer: Size, region: { x: number; y: number; width: number; height: number }): Size => {
  const left = Math.min(0, region.x);
  const top = Math.min(0, region.y);
  const right = Math.max(layer.width - 1, region.x + region.width - 1);
  const bottom = Math.max(layer.height - 1, region.y + region.height - 1);
  return { width: right - left + 1, height: bottom - top + 1 };
};

describe('the work canvas on a distant dab (the reported case)', () => {
  const layerBounds: Pos = { x: 0, y: 0, width: 32, height: 32 };
  const documentBounds: Pos = { x: 0, y: 0, width: 6000, height: 4000 };
  const args = strokeArgs(framed(layerBounds, documentBounds));

  it('has 2,025 pixels of work and a 23,730,729-pixel union', () => {
    const plan = planSmudgeV2(args, 32, 32)!;
    expect(plan.region).toEqual({ x: 5928, y: 3928, width: 45, height: 45 });
    expect(area(plan.region)).toBe(2025);
    expect(unionSize({ width: 32, height: 32 }, plan.region)).toEqual({ width: 5973, height: 3973 });
    expect(area(unionSize({ width: 32, height: 32 }, plan.region))).toBe(23_730_729);
  });

  it('is below the region budget, which looks at the region and never at the union', () => {
    const plan = planSmudgeV2(args, 32, 32)!;
    expect(area(plan.region)).toBeLessThan(SMUDGE_PICKUP_MAX_REGION_PIXELS);
    expect(area(unionSize({ width: 32, height: 32 }, plan.region))).toBeLessThan(SMUDGE_PICKUP_MAX_REGION_PIXELS);
    // The same stroke at 6100x4100 has a union over the budget and a region still 2,025 pixels:
    // nothing in the processor looks at that.
    const farther = strokeArgs({
      ...framed(layerBounds, { x: 0, y: 0, width: 6100, height: 4100 }),
      points: [{ x: 6050, y: 4050 }],
    });
    const farPlan = planSmudgeV2(farther, 32, 32)!;
    expect(area(farPlan.region)).toBe(2025);
    expect(area(unionSize({ width: 32, height: 32 }, farPlan.region))).toBeGreaterThan(SMUDGE_PICKUP_MAX_REGION_PIXELS);
  });

  it('builds no union canvas for a far dab on an empty layer: only the 32x32 identity result', () => {
    const layer = new SparseCanvas(32, 32); // fully transparent: there is nothing to smudge
    const { canvas, patch } = runProcessor(layer, args);

    // Constructor evidence: the single canvas the processor makes is the 32x32 identity result; the
    // 5973x3973 union it used to build first (23,730,729 pixels) no longer exists.
    expect(SparseCanvas.created).toEqual([{ width: 32, height: 32 }]);
    expect(patch).toBeUndefined();
    expect(canvas.width).toBe(32);
    expect(canvas.height).toBe(32);
    expect(canvas.cells.size).toBe(0);
  });

  it('builds only the identity canvas when the layer is opaque and the dab is far from it, bytes unchanged', () => {
    const { canvas, patch } = runProcessor(solidLayer(32, 32), args);
    expect(SparseCanvas.created).toEqual([{ width: 32, height: 32 }]);
    // The region is transparent document space (the layer is 5900 pixels away), so there is no
    // colour to carry: the layer comes back unchanged, as the same 32x32 canvas, with no growth.
    expect(patch).toBeUndefined();
    expect(canvas.width).toBe(32);
    expect(canvas.cells.size).toBe(32 * 32);
  });

  // The behaviour the repair reaches (these were `it.fails` until PEWORK-282).
  it('constructs no canvas larger than the layer and the region taken separately for empty work', () => {
    runProcessor(new SparseCanvas(32, 32), args);
    const plan = planSmudgeV2(args, 32, 32)!;
    expect(largest()).toBeLessThanOrEqual(32 * 32 + area(plan.region));
  });

  it('constructs no canvas larger than the layer and the region taken separately for a far, opaque layer', () => {
    runProcessor(solidLayer(32, 32), args);
    const plan = planSmudgeV2(args, 32, 32)!;
    expect(largest()).toBeLessThanOrEqual(32 * 32 + area(plan.region));
  });
});

describe('the estimate holds across placements', () => {
  // `point` is in LAYER-LOCAL pixels, which is what the recorded stroke holds (the write window is
  // computed relative to the layer's own origin); the document position is layerBounds + point.
  type Case = {
    name: string;
    layer: Size;
    layerBounds: Pos;
    documentBounds: Pos;
    point: { x: number; y: number };
    /** `layer`: the region is wholly outside the layer, so only the identity canvas exists. `union`: the full path. */
    path: 'layer' | 'union';
  };
  const cases: Case[] = [
    {
      name: 'a dab on the layer',
      layer: { width: 64, height: 64 },
      layerBounds: { x: 0, y: 0, width: 64, height: 64 },
      documentBounds: { x: 0, y: 0, width: 400, height: 300 },
      point: { x: 30, y: 30 },
      path: 'union',
    },
    {
      name: 'a dab right of the layer, in the document',
      layer: { width: 64, height: 64 },
      layerBounds: { x: 0, y: 0, width: 64, height: 64 },
      documentBounds: { x: 0, y: 0, width: 400, height: 300 },
      point: { x: 300, y: 40 },
      path: 'layer',
    },
    {
      name: 'a layer at a negative document origin',
      layer: { width: 64, height: 64 },
      layerBounds: { x: -100, y: -50, width: 64, height: 64 },
      documentBounds: { x: 0, y: 0, width: 400, height: 300 },
      point: { x: 250, y: 200 }, // document (150, 150): lower right of the layer
      path: 'layer',
    },
    {
      name: 'a dab above and left of the layer, still inside the document (document 30, 30)',
      layer: { width: 64, height: 64 },
      layerBounds: { x: 120, y: 90, width: 64, height: 64 },
      documentBounds: { x: 0, y: 0, width: 400, height: 300 },
      point: { x: -90, y: -60 },
      path: 'layer',
    },
    {
      name: 'a cropped document frame away from the layer',
      layer: { width: 64, height: 64 },
      layerBounds: { x: 0, y: 0, width: 64, height: 64 },
      documentBounds: { x: 500, y: 400, width: 300, height: 200 },
      point: { x: 700, y: 550 },
      path: 'layer',
    },
  ];

  it.each(cases)('$name: the biggest canvas is the layer-and-region union, or only the layer when outside', (c) => {
    const args = strokeArgs({ ...framed(c.layerBounds, c.documentBounds), points: [c.point] });
    const plan = planSmudgeV2(args, c.layer.width, c.layer.height);
    expect(plan).not.toBeNull();
    expect(smudgeRegionOutsideLayer(plan!.region, c.layer.width, c.layer.height)).toBe(c.path === 'layer');
    runProcessor(solidLayer(c.layer.width, c.layer.height), args);
    expect(largest()).toBe(area(c.path === 'layer' ? c.layer : unionSize(c.layer, plan!.region)));
  });

  it('is only the layer when the region lies inside it (the ordinary stroke is not charged more)', () => {
    const layerBounds: Pos = { x: 0, y: 0, width: 200, height: 200 };
    const args = strokeArgs({
      ...framed(layerBounds, { x: 0, y: 0, width: 200, height: 200 }),
      points: [{ x: 100, y: 100 }],
    });
    runProcessor(solidLayer(200, 200), args);
    expect(largest()).toBe(200 * 200);
  });

  it('is not the region alone: a stroke that really reaches the layer builds the union, not just the region', () => {
    // The negative control for the estimate: a dab 60 px right of a 32 px layer overlaps nothing, but one whose
    // support overlaps the layer by a column must still be charged the union, which is larger than its region.
    const layerBounds: Pos = { x: 0, y: 0, width: 32, height: 32 };
    const args = strokeArgs({
      ...framed(layerBounds, { x: 0, y: 0, width: 6000, height: 4000 }),
      points: [{ x: 53, y: 16 }],
    });
    const plan = planSmudgeV2(args, 32, 32)!;
    expect(plan.region.x).toBe(31);
    runProcessor(solidLayer(32, 32), args);
    expect(largest()).toBe(area(unionSize({ width: 32, height: 32 }, plan.region)));
    expect(largest()).not.toBe(area(plan.region));
  });
});

describe('real growth', () => {
  it('a stroke from a layer into empty document space grows the layer by what it carried, and builds no canvas larger than the union', () => {
    const layerBounds: Pos = { x: 0, y: 0, width: 32, height: 32 };
    const args = strokeArgs({
      ...framed(layerBounds, { x: 0, y: 0, width: 200, height: 100 }),
      points: [
        { x: 16, y: 16 },
        { x: 90, y: 16 },
      ],
      strength: 100,
    });
    const plan = planSmudgeV2(args, 32, 32)!;
    const { canvas, patch } = runProcessor(solidLayer(32, 32), args);

    expect(largest()).toBe(area(unionSize({ width: 32, height: 32 }, plan.region)));
    // The layer grew to hold the carried colour: a patch in document coordinates, wider than before.
    expect(patch).toBeDefined();
    expect(patch!.x).toBe(0);
    expect(patch!.y).toBeLessThanOrEqual(0);
    expect(patch!.width).toBeGreaterThan(32);
    expect(canvas.width).toBe(patch!.width);
    expect(canvas.height).toBe(patch!.height);
    // Untouched layer pixels keep their bytes where the layer was not smudged: its far-left column.
    expect(canvas.cells.get((0 - patch!.y) * canvas.width + 0)).toEqual([200, 40, 40, 255]);
  });
});

describe('where the region budget redirects a stroke', () => {
  // Only the arithmetic is asserted: running a 24-million-pixel stroke through the engine is the
  // benchmark's job, and what is recorded here is which side of the check the plan falls on.
  const diagonal = (documentWidth: number, documentHeight: number) =>
    strokeArgs({
      ...framed({ x: 0, y: 0, width: 32, height: 32 }, { x: 0, y: 0, width: documentWidth, height: documentHeight }),
      points: [
        { x: 0, y: 0 },
        { x: documentWidth - 1, y: documentHeight - 1 },
      ],
    });

  it('the whole of a 6000x4000 document is exactly at the budget, and the check is strictly greater, so it is NOT redirected', () => {
    const plan = planSmudgeV2(diagonal(6000, 4000), 32, 32)!;
    expect(area(plan.region)).toBe(SMUDGE_PICKUP_MAX_REGION_PIXELS);
  });

  it('one more column of document is over the budget and is redirected to the version-1 renderer', () => {
    const plan = planSmudgeV2(diagonal(6001, 4000), 32, 32)!;
    expect(area(plan.region)).toBeGreaterThan(SMUDGE_PICKUP_MAX_REGION_PIXELS);
  });

  it('a stroke at the budget has a union canvas the size of the region, so the union adds nothing on top', () => {
    const plan = planSmudgeV2(diagonal(6000, 4000), 32, 32)!;
    expect(area(unionSize({ width: 32, height: 32 }, plan.region))).toBe(SMUDGE_PICKUP_MAX_REGION_PIXELS);
  });
});

describe('the region boundary: half-open, touching is outside, one shared pixel is not', () => {
  const LAYER = 64;
  const layerBounds: Pos = { x: 200, y: 200, width: LAYER, height: LAYER };
  // A 32 px dab has margin 16 + 6 = 22, so the region reaches 22 pixels past the dab on every side. The document
  // frame is large and around the layer, so the write window never clips the region (layer-local -200 .. 5800).
  const documentBounds: Pos = { x: 0, y: 0, width: 6000, height: 4000 };
  const strokeAt = (x: number, y: number) => strokeArgs({ ...framed(layerBounds, documentBounds), points: [{ x, y }] });

  type Side = { name: string; touching: [number, number]; overlapping: [number, number] };
  const sides: Side[] = [
    { name: 'right', touching: [86, 32], overlapping: [85, 32] }, // region.x = 64 vs 63
    { name: 'left', touching: [-23, 32], overlapping: [-22, 32] }, // region ends at x = -1 vs 0
    { name: 'below', touching: [32, 86], overlapping: [32, 85] },
    { name: 'above', touching: [32, -23], overlapping: [32, -22] },
  ];

  it.each(sides)('$name: touching the edge is outside (identity canvas only)', ({ touching }) => {
    const args = strokeAt(...touching);
    const plan = planSmudgeV2(args, LAYER, LAYER)!;
    expect(smudgeRegionOutsideLayer(plan.region, LAYER, LAYER)).toBe(true);
    const { canvas, patch } = runProcessor(solidLayer(LAYER, LAYER), args);
    expect(SparseCanvas.created).toEqual([{ width: LAYER, height: LAYER }]);
    expect(patch).toBeUndefined();
    expect(canvas.cells.size).toBe(LAYER * LAYER);
  });

  it.each(sides)('$name: sharing one pixel with the layer takes the full path (union canvas)', ({ overlapping }) => {
    const args = strokeAt(...overlapping);
    const plan = planSmudgeV2(args, LAYER, LAYER)!;
    expect(smudgeRegionOutsideLayer(plan.region, LAYER, LAYER)).toBe(false);
    runProcessor(solidLayer(LAYER, LAYER), args);
    expect(SparseCanvas.created[0]).toEqual(unionSize({ width: LAYER, height: LAYER }, plan.region));
    expect(area(SparseCanvas.created[0])).toBeGreaterThan(LAYER * LAYER);
  });

  it('the predicate itself, on literal rectangles', () => {
    const r = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
    expect(smudgeRegionOutsideLayer(r(64, 0, 5, 5), 64, 64)).toBe(true); // first column at width
    expect(smudgeRegionOutsideLayer(r(63, 0, 5, 5), 64, 64)).toBe(false);
    expect(smudgeRegionOutsideLayer(r(-5, 0, 5, 5), 64, 64)).toBe(true); // last column at -1
    expect(smudgeRegionOutsideLayer(r(-5, 0, 6, 5), 64, 64)).toBe(false);
    expect(smudgeRegionOutsideLayer(r(0, 64, 5, 5), 64, 64)).toBe(true);
    expect(smudgeRegionOutsideLayer(r(0, 63, 5, 5), 64, 64)).toBe(false);
    expect(smudgeRegionOutsideLayer(r(0, -5, 5, 5), 64, 64)).toBe(true);
    expect(smudgeRegionOutsideLayer(r(0, -5, 5, 6), 64, 64)).toBe(false);
    expect(smudgeRegionOutsideLayer(r(10, 10, 5, 5), 64, 64)).toBe(false); // inside
    expect(smudgeRegionOutsideLayer(r(-100, -100, 400, 400), 64, 64)).toBe(false); // covering
  });

  it(
    'a stroke whose first dab is far and whose second touches the layer takes the full path (the region spans both)',
    () => {
      const args = strokeArgs({
        ...framed(layerBounds, documentBounds),
        points: [
          { x: 5950, y: 3950 },
          { x: 40, y: 32 },
        ],
      });
      const plan = planSmudgeV2(args, LAYER, LAYER)!;
      expect(smudgeRegionOutsideLayer(plan.region, LAYER, LAYER)).toBe(false);
      runProcessor(solidLayer(LAYER, LAYER), args);
      expect(SparseCanvas.created[0]).toEqual(unionSize({ width: LAYER, height: LAYER }, plan.region));
    },
    COVERAGE_RUN_TIMEOUT_MS
  );

  it('a cropped document frame and a far layer-local region are judged in the same layer-local frame', () => {
    const args = strokeArgs({
      ...framed({ x: 500, y: 400, width: LAYER, height: LAYER }, { x: 500, y: 400, width: 300, height: 200 }),
      points: [{ x: 250, y: 150 }],
    });
    runProcessor(solidLayer(LAYER, LAYER), args);
    expect(SparseCanvas.created).toEqual([{ width: LAYER, height: LAYER }]);
  });
});

describe('non-square layers: width and height are not interchangeable in the predicate', () => {
  // Every layer above is square, so a predicate that compared an x with the height or a y with the width could not be
  // told from the right one. A wide layer (200 x 32) and a tall one (32 x 200) can: a stroke inside the long axis is
  // past the SHORT side's size, and a stroke past the short side is inside the long side's size.
  const documentBounds: Pos = { x: 0, y: 0, width: 6000, height: 4000 };
  const shapes = [
    { name: 'wide', width: 200, height: 32 },
    { name: 'tall', width: 32, height: 200 },
  ];

  it('the predicate on literal rectangles, 200 x 32 and 32 x 200', () => {
    const r = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
    // wide: x 100 is inside the width 200 (but past the height 32); y 100 is past the height (but inside the width)
    expect(smudgeRegionOutsideLayer(r(100, 0, 5, 5), 200, 32)).toBe(false);
    expect(smudgeRegionOutsideLayer(r(0, 100, 5, 5), 200, 32)).toBe(true);
    expect(smudgeRegionOutsideLayer(r(200, 0, 5, 5), 200, 32)).toBe(true);
    expect(smudgeRegionOutsideLayer(r(199, 0, 5, 5), 200, 32)).toBe(false);
    expect(smudgeRegionOutsideLayer(r(0, 32, 5, 5), 200, 32)).toBe(true);
    expect(smudgeRegionOutsideLayer(r(0, 31, 5, 5), 200, 32)).toBe(false);
    // tall: the same with the roles swapped
    expect(smudgeRegionOutsideLayer(r(100, 0, 5, 5), 32, 200)).toBe(true);
    expect(smudgeRegionOutsideLayer(r(0, 100, 5, 5), 32, 200)).toBe(false);
    expect(smudgeRegionOutsideLayer(r(32, 0, 5, 5), 32, 200)).toBe(true);
    expect(smudgeRegionOutsideLayer(r(31, 0, 5, 5), 32, 200)).toBe(false);
    expect(smudgeRegionOutsideLayer(r(0, 200, 5, 5), 32, 200)).toBe(true);
    expect(smudgeRegionOutsideLayer(r(0, 199, 5, 5), 32, 200)).toBe(false);
  });

  /** Two colours across the layer's long axis, so a stroke along it has something to carry. */
  const twoColourLayer = (width: number, height: number) => {
    const layer = new SparseCanvas(width, height);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const first = width >= height ? x < width / 2 : y < height / 2;
        layer.set(x, y, first ? [220, 30, 30, 255] : [30, 30, 220, 255]);
      }
    return layer;
  };

  it.each(shapes)(
    '$name layer: a stroke along the long axis, inside the layer, smudges it (it is not answered with the identity)',
    ({ width, height }) => {
      const along = width >= height;
      const args = strokeArgs({
        ...framed({ x: 0, y: 0, width, height }, documentBounds),
        strength: 100,
        points: along
          ? [
              { x: 80, y: 16 },
              { x: 120, y: 16 },
            ]
          : [
              { x: 16, y: 80 },
              { x: 16, y: 120 },
            ],
      });
      const layer = twoColourLayer(width, height);
      const before = new Map(layer.cells);
      const plan = planSmudgeV2(args, width, height)!;
      expect(smudgeRegionOutsideLayer(plan.region, width, height)).toBe(false);
      const { canvas } = runProcessor(layer, args);
      // The full path ran (a work canvas covering the layer and the region), and it changed pixels.
      expect(SparseCanvas.created[0]).toEqual(unionSize({ width, height }, plan.region));
      const changed = [...canvas.cells].filter(([key, rgba]) => {
        const old = before.get(key);
        return !old || old.some((value, i) => value !== rgba[i]);
      });
      expect(changed.length).toBeGreaterThan(0);
    }
  );

  it.each(shapes)(
    '$name layer: a dab past the SHORT side but inside the long one is outside, and builds only the identity canvas',
    ({ width, height }) => {
      // wide: (100, 100) is 68 px below a 32-high layer, inside its 200 width. tall: the mirror image on the right.
      const args = strokeArgs({
        ...framed({ x: 0, y: 0, width, height }, documentBounds),
        points: [{ x: 100, y: 100 }],
      });
      const plan = planSmudgeV2(args, width, height)!;
      expect(smudgeRegionOutsideLayer(plan.region, width, height)).toBe(true);
      const { canvas, patch } = runProcessor(twoColourLayer(width, height), args);
      expect(SparseCanvas.created).toEqual([{ width, height }]);
      expect(patch).toBeUndefined();
      expect(canvas.cells.size).toBe(width * height);
    }
  );
});

describe('what must NOT be short-circuited', () => {
  const layerBounds: Pos = { x: 0, y: 0, width: 32, height: 32 };
  const documentBounds: Pos = { x: 0, y: 0, width: 6000, height: 4000 };
  const far = strokeArgs(framed(layerBounds, documentBounds));

  it('Finger Painting drops foreground colour in the far region, so the full path runs and the layer grows', () => {
    const args = strokeArgs({
      ...framed(layerBounds, documentBounds),
      fingerPainting: true,
      color: '#ff0000',
      strength: 100,
    });
    const plan = planSmudgeV2(args, 32, 32)!;
    expect(smudgeRegionOutsideLayer(plan.region, 32, 32)).toBe(true); // outside, and still not skipped
    const { patch } = runProcessor(solidLayer(32, 32), args);
    expect(SparseCanvas.created[0]).toEqual({ width: 5973, height: 3973 });
    expect(patch).toBeDefined();
  });

  it('Sample All Layers reads the composite, so the full path runs and picks up its colour', () => {
    const args = strokeArgs({
      ...framed(layerBounds, documentBounds),
      sampleAllLayers: true,
      strength: 100,
      points: [
        { x: 5935, y: 3950 },
        { x: 5965, y: 3950 },
      ],
    });
    const composite = new SparseCanvas(6000, 4000);
    for (let y = 3900; y < 4000; y++) for (let x = 5900; x < 6000; x++) composite.set(x, y, [10, 200, 30, 255]);
    const { patch } = runProcessor(solidLayer(32, 32), args, {
      bitmap: composite as unknown as ImageBitmap,
      x: 0,
      y: 0,
    });
    const plan = planSmudgeV2(args, 32, 32)!;
    expect(smudgeRegionOutsideLayer(plan.region, 32, 32)).toBe(true); // outside, and still not skipped
    const union = unionSize({ width: 32, height: 32 }, plan.region);
    expect(SparseCanvas.created.some((size) => size.width === union.width && size.height === union.height)).toBe(true);
    expect(patch).toBeDefined();
  });

  it('without either, the same far stroke is skipped: the control that the two cases above differ by exactly those flags', () => {
    runProcessor(solidLayer(32, 32), far);
    expect(SparseCanvas.created).toEqual([{ width: 32, height: 32 }]);
    runProcessor(solidLayer(32, 32), { ...far, fingerPainting: false, sampleAllLayers: false });
    expect(SparseCanvas.created).toEqual([{ width: 32, height: 32 }]);
  });

  it('legitimate growth is untouched: a carry from the layer into empty space still grows it', () => {
    const args = strokeArgs({
      ...framed(layerBounds, { x: 0, y: 0, width: 200, height: 100 }),
      points: [
        { x: 16, y: 16 },
        { x: 90, y: 16 },
      ],
      strength: 100,
    });
    const { patch } = runProcessor(solidLayer(32, 32), args);
    expect(patch).toBeDefined();
    expect(patch!.width).toBeGreaterThan(32);
  });
});

describe('the premise: over a transparent region nothing is written unless a colour source exists', () => {
  const MODES = ['normal', 'darken', 'lighten', 'hue', 'saturation', 'color', 'luminosity'] as const;
  const lcg = (seed: number) => {
    let s = seed >>> 0;
    return (n: number) => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0), (s >>> 8) % n);
  };

  /** A short travelling stroke (2 to 4 dabs within 60 px) from a far base point, so carry and deposit really happen. */
  const randomArgs = (next: (n: number) => number, extra: Partial<SmudgeToolArgs> = {}): SmudgeToolArgs => {
    const bx = 700 + next(4500);
    const by = 700 + next(2800);
    return strokeArgs({
      ...framed({ x: 0, y: 0, width: 16, height: 16 }, { x: 0, y: 0, width: 6000, height: 4000 }),
      size: 4 + next(40),
      hardness: next(101),
      strength: 1 + next(100),
      mode: MODES[next(MODES.length)],
      ...({ preserveAlpha: next(2) === 1 } as Partial<SmudgeToolArgs>),
      points: Array.from({ length: 2 + next(3) }, (_, k) => ({ x: bx + k * (5 + next(20)), y: by + next(40) })),
      ...extra,
    });
  };

  it('200 random travelling far strokes, every mode and strength: the zero region stays zero byte for byte', () => {
    const next = lcg(282);
    let regionsRun = 0;
    for (let i = 0; i < 200; i += 1) {
      const args = randomArgs(next);
      const plan = planSmudgeV2(args, 16, 16);
      if (!plan || !smudgeRegionOutsideLayer(plan.region, 16, 16)) continue;
      if (plan.region.width * plan.region.height > 60_000) continue; // keep the test fast; the premise is per pixel
      const pixels = new Uint8ClampedArray(plan.region.width * plan.region.height * 4);
      applySmudgePickupToRegion(pixels, plan, {
        ...args,
        infiniteCarry: args.strength === 100,
        preserveTexture: false,
      });
      expect(
        pixels.every((byte) => byte === 0),
        `case ${i}: ${JSON.stringify([args.mode, args.strength, args.size])}`
      ).toBe(true);
      regionsRun += 1;
    }
    expect(regionsRun).toBeGreaterThan(120); // the loop must actually exercise the premise
  });

  it('negative control: with Finger Painting the same zero region does change, so the exclusion is load-bearing', () => {
    const next = lcg(283);
    let changed = 0;
    for (let i = 0; i < 40; i += 1) {
      const args = randomArgs(next, { fingerPainting: true, color: '#33cc99', strength: 100 });
      const plan = planSmudgeV2(args, 16, 16);
      if (!plan || plan.region.width * plan.region.height > 60_000) continue;
      const pixels = new Uint8ClampedArray(plan.region.width * plan.region.height * 4);
      applySmudgePickupToRegion(pixels, plan, { ...args, infiniteCarry: true, preserveTexture: false });
      if (pixels.some((byte) => byte !== 0)) changed += 1;
    }
    expect(changed).toBeGreaterThan(10);
  });

  it('the identity answer equals what the full path returns for the same far strokes, which Sample All Layers sends down the full path', () => {
    // Guarded: the far stroke on a sparse layer is answered with the layer itself and no union canvas exists.
    // Unguarded: the same stroke with Sample All Layers (never short-circuited) over a TRANSPARENT composite has
    // nothing to pick up but runs the whole path, union canvas included. Both must return the layer cell for cell.
    const next = lcg(284);
    let compared = 0;
    for (let i = 0; i < 60; i += 1) {
      const args = randomArgs(next);
      const plan = planSmudgeV2(args, 16, 16);
      if (!plan || !smudgeRegionOutsideLayer(plan.region, 16, 16)) continue;
      const layer = new SparseCanvas(16, 16);
      for (let k = 0; k < 40; k += 1) layer.set(next(16), next(16), [next(256), next(256), next(256), 1 + next(255)]);
      const before = new Map(layer.cells);

      const guarded = runProcessor(layer, args);
      expect(SparseCanvas.created, `case ${i}: the guard builds no union canvas`).toEqual([{ width: 16, height: 16 }]);
      expect(guarded.patch).toBeUndefined();
      expect(guarded.canvas.width).toBe(16);
      expect(guarded.canvas.cells).toEqual(before);

      const composite = new SparseCanvas(6000, 4000);
      const full = runProcessor(
        layer,
        { ...args, sampleAllLayers: true },
        { bitmap: composite as unknown as ImageBitmap, x: 0, y: 0 }
      );
      expect(SparseCanvas.created[0], `case ${i}: the full path builds the union`).toEqual(
        unionSize({ width: 16, height: 16 }, plan.region)
      );
      expect(full.patch).toBeUndefined();
      expect(full.canvas.cells, `case ${i}: guarded and full path agree`).toEqual(guarded.canvas.cells);
      compared += 1;
    }
    expect(compared).toBeGreaterThan(20); // the loop must actually exercise the comparison
  });
});
