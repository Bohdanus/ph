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
 * What this file is: the measurement, an independent estimate of that size that it is checked
 * against across placements, and the behaviour a repair has to reach as `it.fails` cases, so a
 * repair turns them red and the person who makes it removes the marker. What it is not: a fix, a
 * memory measurement (the canvases here are sparse, and a real host's allocation is a separate
 * question), or a claim about the legacy renderer, whose whole-layer readback is PEWORK-221.
 *
 * Not covered here and why: the selection mask is applied by the gesture around the processor, not
 * in it, so it cannot change what the processor allocates; a dropped (lost) GPU texture is not part
 * of this CPU renderer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Pos } from '../../contexts/general-types.ts';
import type { SmudgeToolArgs } from '../smudge.ts';
import { SMUDGE_PICKUP_MAX_REGION_PIXELS } from '../smudgePickup.ts';
import { SMUDGE_ALGORITHM_PICKUP, planSmudgeV2, smudgeTool } from '../smudgeV2.ts';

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
const runProcessor = (layer: SparseCanvas, args: SmudgeToolArgs) => {
  SparseCanvas.created = [];
  const [canvas, patch] = smudgeTool({ bitmap: layer as unknown as ImageBitmap, size: layer })(args);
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

  it('builds the union canvas BEFORE it knows the stroke changed nothing', () => {
    const layer = new SparseCanvas(32, 32); // fully transparent: there is nothing to smudge
    const { canvas, patch } = runProcessor(layer, args);

    // Constructor evidence: the first canvas the processor makes is the 5973x3973 union, then the
    // 32x32 identity result it returns once the dirty check says nothing changed.
    expect(SparseCanvas.created).toEqual([
      { width: 5973, height: 3973 },
      { width: 32, height: 32 },
    ]);
    expect(patch).toBeUndefined();
    expect(canvas.width).toBe(32);
    expect(canvas.height).toBe(32);
    expect(canvas.cells.size).toBe(0);
  });

  it('builds the same canvas when the layer is opaque and the dab is far from it', () => {
    const { canvas, patch } = runProcessor(solidLayer(32, 32), args);
    expect(SparseCanvas.created[0]).toEqual({ width: 5973, height: 3973 });
    // The region is transparent document space (the layer is 5900 pixels away), so there is no
    // colour to carry: the layer comes back unchanged, as the same 32x32 canvas, with no growth.
    expect(patch).toBeUndefined();
    expect(canvas.width).toBe(32);
    expect(canvas.cells.size).toBe(32 * 32);
  });

  // The behaviour a repair must reach. `it.fails`: green while the defect exists, red the day it
  // is fixed, so the marker is removed by whoever fixes it.
  it.fails('constructs no canvas larger than the layer and the region taken separately for empty work', () => {
    runProcessor(new SparseCanvas(32, 32), args);
    const plan = planSmudgeV2(args, 32, 32)!;
    expect(largest()).toBeLessThanOrEqual(32 * 32 + area(plan.region));
  });

  it.fails('constructs no canvas larger than the layer and the region taken separately for a far, opaque layer', () => {
    runProcessor(solidLayer(32, 32), args);
    const plan = planSmudgeV2(args, 32, 32)!;
    expect(largest()).toBeLessThanOrEqual(32 * 32 + area(plan.region));
  });
});

describe('the estimate holds across placements', () => {
  // `point` is in LAYER-LOCAL pixels, which is what the recorded stroke holds (the write window is
  // computed relative to the layer's own origin); the document position is layerBounds + point.
  type Case = { name: string; layer: Size; layerBounds: Pos; documentBounds: Pos; point: { x: number; y: number } };
  const cases: Case[] = [
    {
      name: 'a dab on the layer',
      layer: { width: 64, height: 64 },
      layerBounds: { x: 0, y: 0, width: 64, height: 64 },
      documentBounds: { x: 0, y: 0, width: 400, height: 300 },
      point: { x: 30, y: 30 },
    },
    {
      name: 'a dab right of the layer, in the document',
      layer: { width: 64, height: 64 },
      layerBounds: { x: 0, y: 0, width: 64, height: 64 },
      documentBounds: { x: 0, y: 0, width: 400, height: 300 },
      point: { x: 300, y: 40 },
    },
    {
      name: 'a layer at a negative document origin',
      layer: { width: 64, height: 64 },
      layerBounds: { x: -100, y: -50, width: 64, height: 64 },
      documentBounds: { x: 0, y: 0, width: 400, height: 300 },
      point: { x: 250, y: 200 }, // document (150, 150): lower right of the layer
    },
    {
      name: 'a dab above and left of the layer, still inside the document (document 30, 30)',
      layer: { width: 64, height: 64 },
      layerBounds: { x: 120, y: 90, width: 64, height: 64 },
      documentBounds: { x: 0, y: 0, width: 400, height: 300 },
      point: { x: -90, y: -60 },
    },
    {
      name: 'a cropped document frame away from the layer',
      layer: { width: 64, height: 64 },
      layerBounds: { x: 0, y: 0, width: 64, height: 64 },
      documentBounds: { x: 500, y: 400, width: 300, height: 200 },
      point: { x: 700, y: 550 },
    },
  ];

  it.each(cases)('$name: the biggest canvas is the layer-and-region union', (c) => {
    const args = strokeArgs({ ...framed(c.layerBounds, c.documentBounds), points: [c.point] });
    const plan = planSmudgeV2(args, c.layer.width, c.layer.height);
    expect(plan).not.toBeNull();
    runProcessor(solidLayer(c.layer.width, c.layer.height), args);
    expect(largest()).toBe(area(unionSize(c.layer, plan!.region)));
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

  it('is not the region alone: an estimate that ignores the layer is wrong for every distant case', () => {
    // The negative control for the estimate: if it were the region's own size the first test of
    // this file could not name 23.7 million, and this fails for the far case.
    const layerBounds: Pos = { x: 0, y: 0, width: 32, height: 32 };
    const args = strokeArgs(framed(layerBounds, { x: 0, y: 0, width: 6000, height: 4000 }));
    const plan = planSmudgeV2(args, 32, 32)!;
    runProcessor(new SparseCanvas(32, 32), args);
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
