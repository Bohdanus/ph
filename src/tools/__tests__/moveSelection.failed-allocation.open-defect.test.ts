import { afterEach, describe, expect, it, vi } from 'vitest';

import { armCanvasFaults, installFaultCanvas, releaseAttempts } from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import type { Point } from '../../contexts/general-types.ts';
import type { SelectionProcessorSnapshot } from '../../util/selection.ts';
import { liftSelectionPixels, moveSelectionPixels } from '../moveSelection.ts';

/**
 * Open defect, not fixed: a surface that the cut or the placing makes and then cannot set up is dropped without its
 * sides set to zero, so its backing store waits for collection. Every other surface of the Move of selected pixels is
 * given back, also when the call fails: the mask surface, the surface the pixels are read through, and the cut a call
 * makes for itself. The two surfaces left are the one made for the cut itself (when it has no 2D context, or cannot be
 * written to) and the one made for the result (when it has no 2D context): the call throws, and nobody else holds them.
 */

const size = { width: 6, height: 5 };
const square: Point[] = [
  { x: 1, y: 1 },
  { x: 4, y: 1 },
  { x: 4, y: 3 },
  { x: 1, y: 3 },
];
const selection = { points: [square], featherRadius: 0, antiAlias: false } as unknown as SelectionProcessorSnapshot;
const move = {
  selectionId: 's',
  selection,
  delta: { x: 1, y: 1 },
  layerBounds: { x: 6, y: 5, ...size },
  outlineOrigin: { x: 0, y: 0 },
};

afterEach(() => vi.unstubAllGlobals());

/** Canvas 0 is the mask surface, 1 the surface the pixels are read through, 2 the cut, 3 the result. */
const open = () => {
  // The test canvases rasterize no path: refusing the fill sends the selection mask to its own rasteriser.
  const made = installFaultCanvas({ cpuSelectionMask: true });
  const raster = new TrackedCanvas(size.width, size.height);
  for (let i = 0; i < size.width * size.height; i += 1) raster.ctx.pixels.set([10, 20, 30, 255], i * 4);
  const before = made.length;
  return { made, raster, before };
};

describe('the surface made for the cut when it cannot be set up', () => {
  it('is the third canvas of a cut, and is made whole when nothing fails', () => {
    const { made, raster, before } = open();
    const lift = liftSelectionPixels({ raster: raster as never, size }, selection);
    expect(lift!.moved).toBe(made[before + 2]);
    expect(made.slice(before).map((canvas) => canvas.constructedAs.join('x'))).toEqual(['3x2', '3x2', '3x2']);
  });

  it.fails('is given back once per side when it has no 2D context', () => {
    const { made, raster, before } = open();
    armCanvasFaults([{ kind: 'nullContext', ordinal: 2 }]);
    expect(() => liftSelectionPixels({ raster: raster as never, size }, selection)).toThrow();
    const cut = made[before + 2]!;
    expect(cut.constructedAs).toEqual([3, 2]);
    expect(releaseAttempts(cut)).toEqual({ width: 1, height: 1 });
  });

  it.fails('is given back once per side when the pixels cannot be written to it', () => {
    const { made, raster, before } = open();
    armCanvasFaults([{ kind: 'write', ordinal: 2 }]);
    expect(() => liftSelectionPixels({ raster: raster as never, size }, selection)).toThrow();
    expect(releaseAttempts(made[before + 2]!)).toEqual({ width: 1, height: 1 });
  });
});

describe('the surface made for the result when it cannot be set up', () => {
  it.fails('is given back once per side when it has no 2D context', () => {
    const { made, raster, before } = open();
    armCanvasFaults([{ kind: 'nullContext', ordinal: 3 }]);
    expect(() => moveSelectionPixels({ bitmap: raster as never, size }, move)).toThrow();
    const result = made[before + 3]!;
    expect(result.constructedAs).toEqual([6, 5]);
    expect(releaseAttempts(result)).toEqual({ width: 1, height: 1 });
  });

  it('leaves the cut given back, whatever happens to the result', () => {
    const { made, raster, before } = open();
    armCanvasFaults([{ kind: 'nullContext', ordinal: 3 }]);
    expect(() => moveSelectionPixels({ bitmap: raster as never, size }, move)).toThrow();
    expect(releaseAttempts(made[before + 2]!)).toEqual({ width: 1, height: 1 });
  });
});
