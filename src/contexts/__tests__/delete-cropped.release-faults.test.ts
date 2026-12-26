/**
 * PEWORK-1486: Delete Cropped Pixels hands back the canvases it made when a step fails, and that cleanup must not
 * become the failure. These tests drive the real functions with a canvas stand-in whose size reset can be refused
 * and whose draw, context and readback can fail, so what is asserted is what the command would see:
 *  - the error that is reported is the one that started the failure, not a refused reset
 *  - every canvas made is tried, and both sides of each, even when a reset before it was refused
 *  - the conservative answers of the empty-step scan survive a refused reset
 *  - a canvas that was borrowed (the layer's own raster) is never reset, and a good run resets nothing it keeps
 * The stand-in canvas ignores what is drawn: what is drawn and kept is covered by delete-cropped.units.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { borrowedRaster, RefusableCanvas, refusals, resetRefusals } from '../../__tests__/fixtures/refusableCanvas.ts';
import { clipLayersToFrame, clipRaster, hasCroppedPixels } from '../delete-cropped.ts';
import type { BitmapSource } from '../general-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';

function layerOf(id: string, bitmap: BitmapSource): Layer {
  return createMockLayer({ id, name: id, bitmap, pos: { x: 0, y: 0, width: 8, height: 8 } });
}

/** Three 8x8 rasters, each of which loses pixels to the 4x4 frame. */
const FRAME = { x: 2, y: 2, width: 4, height: 4 };

function threeLayers() {
  const borrowed = [borrowedRaster(8, 8), borrowedRaster(8, 8), borrowedRaster(8, 8)];
  const layers: LayersRecord = Object.fromEntries(
    borrowed.map(({ source }, index) => [`layer-${index}`, layerOf(`layer-${index}`, source)])
  );
  return { layers, borrowed };
}

beforeEach(() => {
  resetRefusals();
  vi.stubGlobal('OffscreenCanvas', RefusableCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('clipLayersToFrame when a step fails part way', () => {
  it('reports the failing draw, and tries every canvas it made and both sides of each, though resets are refused', () => {
    const { layers, borrowed } = threeLayers();
    refusals.drawRefused.add(2);
    refusals.widthResetRefused.add(0);
    refusals.widthResetRefused.add(1);
    refusals.heightResetRefused.add(1);

    expect(() => clipLayersToFrame(layers, FRAME)).toThrow('draw refused');

    expect(RefusableCanvas.made).toHaveLength(3);
    for (const canvas of RefusableCanvas.made) {
      expect([canvas.index, canvas.widthWrites, canvas.heightWrites]).toEqual([canvas.index, [0], [0]]);
    }
    // The sides whose reset was not refused are given back, so a refused side does not keep the other one.
    expect(RefusableCanvas.made.map((canvas) => [canvas.width, canvas.height])).toEqual([
      [8, 0],
      [8, 8],
      [0, 0],
    ]);
    expect(borrowed.map(({ writes }) => writes)).toEqual([[], [], []]);
  });

  it('reports a missing 2D context, not a refused reset, and still tries the canvases it made', () => {
    const { layers } = threeLayers();
    refusals.noContext.add(2);
    refusals.widthResetRefused.add(0);
    refusals.widthResetRefused.add(2);

    expect(() => clipLayersToFrame(layers, FRAME)).toThrow('A 2D canvas context is required to delete cropped pixels');

    expect(RefusableCanvas.made.map((canvas) => [canvas.widthWrites, canvas.heightWrites])).toEqual([
      [[0], [0]],
      [[0], [0]],
      [[0], [0]],
    ]);
  });

  it('gives back nothing it keeps: a run that succeeds resets no canvas and returns the canvases it made', () => {
    const { layers, borrowed } = threeLayers();

    const clipped = clipLayersToFrame(layers, FRAME);

    expect(RefusableCanvas.made).toHaveLength(3);
    for (const canvas of RefusableCanvas.made) {
      expect([canvas.widthWrites, canvas.heightWrites, canvas.width, canvas.height]).toEqual([[], [], 8, 8]);
    }
    expect(Object.values(clipped).map((layer) => layer.tmpCanvas)).toEqual(RefusableCanvas.made);
    expect(borrowed.map(({ writes }) => writes)).toEqual([[], [], []]);
  });
});

describe('clipRaster on its own', () => {
  it('reports the failing draw rather than a refused reset of its half-made canvas', () => {
    refusals.drawRefused.add(0);
    refusals.widthResetRefused.add(0);
    refusals.heightResetRefused.add(0);
    const { source } = borrowedRaster(8, 8);

    expect(() => clipRaster(source, { x: 2, y: 2, width: 4, height: 4 })).toThrow('draw refused');

    expect(RefusableCanvas.made[0]!.widthWrites).toEqual([0]);
    expect(RefusableCanvas.made[0]!.heightWrites).toEqual([0]);
  });
});

describe('the empty-step scan when a reset is refused', () => {
  const oneLayer = () => {
    const { source, writes } = borrowedRaster(8, 8);
    const layers: LayersRecord = { only: layerOf('only', source) };
    return { layers, writes };
  };

  it('still says yes when the readback fails: unreadable counts as holding pixels', () => {
    const { layers, writes } = oneLayer();
    refusals.readbackRefused = true;
    refusals.widthResetRefused.add(0);

    expect(hasCroppedPixels(layers, FRAME)).toBe(true);

    expect(RefusableCanvas.made[0]!.widthWrites).toEqual([0]);
    expect(RefusableCanvas.made[0]!.heightWrites).toEqual([0]);
    expect(writes).toEqual([]);
  });

  it('still says yes when there is no context to read with', () => {
    const { layers } = oneLayer();
    refusals.noContext.add(0);
    refusals.heightResetRefused.add(0);

    expect(hasCroppedPixels(layers, FRAME)).toBe(true);
    expect(RefusableCanvas.made[0]!.heightWrites).toEqual([0]);
  });

  it('still says no for a scan that found nothing in any of its four strips, rather than failing the command', () => {
    const { layers, writes } = oneLayer();
    for (const index of [0, 1, 2, 3]) refusals.widthResetRefused.add(index);

    expect(hasCroppedPixels(layers, FRAME)).toBe(false);

    expect(RefusableCanvas.made.map((canvas) => [canvas.widthWrites, canvas.heightWrites, canvas.height])).toEqual([
      [[0], [0], 0],
      [[0], [0], 0],
      [[0], [0], 0],
      [[0], [0], 0],
    ]);
    expect(writes).toEqual([]);
  });

  it('still says yes for a scan that found a pixel', () => {
    const { layers } = oneLayer();
    refusals.readbackFindsPixel = true;
    refusals.widthResetRefused.add(0);

    expect(hasCroppedPixels(layers, FRAME)).toBe(true);
  });
});
