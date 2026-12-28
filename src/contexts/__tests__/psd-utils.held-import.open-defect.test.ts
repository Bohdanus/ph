/**
 * PEWORK-302 open defect at the export: `savePsd` ignores what `drawLayerSource` returns. A layer record that still
 * holds a raster the caller has since retired (a released canvas, a closed bitmap that now reports no size) is not
 * refused: the draw returns false without throwing, and the layer is written empty into a file that reads as valid.
 * `it.fails` pins the behaviour the export should have (it rejects, so the caller keeps its previous record). When the
 * defect is fixed these cases start passing, `it.fails` turns red, and they are to be turned into plain tests.
 *
 * Replaced: canvases and the codec import (held through a retained namespace object, see the seam module).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { savePsd } from '../psd-utils.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { installPixelCanvasElement } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, type TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { releaseCanvas } from '../../util/release-canvas.ts';
import { beginHold, endHold, type HoldSeam } from './held-codec-import.seam.ts';

const seams = vi.hoisted(() => ({
  hold: { ns: null, plain: null, release: () => undefined, promise: Promise.resolve(), held: 0 } as HoldSeam,
}));

vi.mock('ag-psd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ag-psd')>();
  seams.hold.plain = { ...actual };
  seams.hold.ns = { ...actual };
  return seams.hold.ns;
});

const SIZE = { width: 4, height: 3 };

/** A bitmap that follows the HTML rule for a closed one: no size and no pixels. */
class ClosingBitmap {
  private closed = false;
  readonly pixels = new Uint8ClampedArray(SIZE.width * SIZE.height * 4).fill(200);
  get width() {
    return this.closed ? 0 : SIZE.width;
  }
  get height() {
    return this.closed ? 0 : SIZE.height;
  }
  close() {
    this.closed = true;
    this.pixels.fill(0);
  }
}

function layerWith(raster: Partial<Pick<Layer, 'tmpCanvas' | 'bitmap'>>): LayersRecord {
  const layer = createMockLayer({
    id: 'a',
    name: 'a',
    isBedrock: true,
    pos: { x: 0, y: 0, ...SIZE },
    tmpCanvas: null,
    bitmap: null,
    ...raster,
  });
  return { a: layer };
}

async function settle() {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

beforeEach(async () => {
  await import('ag-psd');
  installTrackedCanvas();
  installPixelCanvasElement();
});

afterEach(() => {
  endHold(seams.hold);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a layer raster retired while the import is held', () => {
  it.fails('a released canvas: the export rejects instead of writing the layer empty', async () => {
    const canvas = new OffscreenCanvas(SIZE.width, SIZE.height) as unknown as TrackedCanvas;
    canvas.ctx.pixels.fill(200);
    beginHold(seams.hold);
    const pending = savePsd(layerWith({ tmpCanvas: canvas as unknown as Layer['tmpCanvas'] }), SIZE);
    await settle();
    releaseCanvas(canvas);
    endHold(seams.hold);
    await expect(pending).rejects.toThrow();
  });

  it.fails('a closed bitmap: the export rejects instead of writing the layer empty', async () => {
    const bitmap = new ClosingBitmap();
    beginHold(seams.hold);
    const pending = savePsd(layerWith({ bitmap: bitmap as unknown as ImageBitmap }), SIZE);
    await settle();
    bitmap.close();
    endHold(seams.hold);
    await expect(pending).rejects.toThrow();
  });
});
