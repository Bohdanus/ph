// Goes to: src/contexts/__tests__/canvas-size.psd-budget.open-defect.test.ts (a new file under src/, no registration needed).
//
// OPEN DEFECT, pinned with `it.fails`. `canvasSizeRefusal` says in its own comment that a canvas grown past the
// PSD limits "could no longer be autosaved", and refuses past 30,000 pixels a side and 67,108,864 pixels for the
// frame. But `savePsd`, which autosave and Save as PSD use, counts the frame AND every layer against that one
// budget. So the command accepts sizes whose document no PSD can hold, and autosave then fails silently with
// a console error. Image Size does count the layers (`imageSizeRefusal`); Canvas Size does not.
//
// When the defect is fixed (the command refusing such a growth, or the budget changing), the two `it.fails`
// cases start passing as ordinary tests and Vitest reports them, which is the cue to delete the wrappers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { canvasSizeRefusal } from '../canvas-size.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { savePsd } from '../psd-utils.ts';
import {
  bitmapFrom,
  imageDataFrom,
  installPixelCanvasElement,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const layerAt = (width: number, height: number, bitmap: Layer['bitmap'] = null): LayersRecord => ({
  a: {
    id: 'a',
    name: 'Photo',
    isBedrock: true,
    tmpCanvas: null,
    bitmap,
    visible: true,
    opacity: 1,
    fillOpacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width, height },
    presentationBounds: null,
    operations: [],
  } as Layer,
});

/** Whether the document the command would leave can be written as a PSD, and why not. */
async function psdVerdict(layers: LayersRecord, size: { width: number; height: number }) {
  try {
    await savePsd(layers, size, { x: 0, y: 0, ...size });
    return 'saved';
  } catch (error) {
    return (error as Error).message;
  }
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
});
afterEach(() => vi.unstubAllGlobals());

describe('Canvas Size and the PSD budget that autosave writes', () => {
  it('NEGATIVE CONTROL: a small accepted size is saved, and a layer over the total budget is named by savePsd', async () => {
    const pixel = bitmapFrom(imageDataFrom(1, 1, [[0, 0, 10, 20, 30]]));
    expect(canvasSizeRefusal({ width: 64, height: 64 }, { width: 8, height: 8 })).toBeNull();
    expect(await psdVerdict(layerAt(1, 1, pixel), { width: 64, height: 64 })).toBe('saved');
    expect(await psdVerdict(layerAt(5000, 5000), { width: 7000, height: 7000 })).toMatch(
      /64 megapixel total raster budget/
    );
  });

  it.fails(
    'DESIRED: a size the command accepts for a 5000 x 5000 layer can be written as a PSD (7000 x 7000)',
    async () => {
      const accepted = canvasSizeRefusal({ width: 7000, height: 7000 }, { width: 5000, height: 5000 }) === null;
      const verdict = await psdVerdict(layerAt(5000, 5000), { width: 7000, height: 7000 });
      expect(accepted && verdict !== 'saved', `accepted, but ${verdict}`).toBe(false);
    }
  );

  it.fails(
    'DESIRED: the largest frame the command accepts leaves room for even a single 1 x 1 layer (8192 x 8192)',
    async () => {
      const accepted = canvasSizeRefusal({ width: 8192, height: 8192 }, { width: 100, height: 100 }) === null;
      const verdict = await psdVerdict(layerAt(1, 1), { width: 8192, height: 8192 });
      expect(accepted && verdict !== 'saved', `accepted, but ${verdict}`).toBe(false);
    }
  );
});
