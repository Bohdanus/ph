/**
 * PEWORK-1485: Image Size makes a new canvas for every layer and is all or nothing, so when one layer fails the canvases
 * made so far, and the half-made one that failed, must be given back and the failure must stay the one that is reported.
 * A canvas stand-in whose size reset can be refused and whose context and draw can fail drives the real functions:
 *  - the failing layer's own canvas is given back, not only the ones that were returned
 *  - every canvas is tried, and both sides of each, even when an earlier reset was refused
 *  - the error is the context or draw failure, never a refused reset
 *  - a layer's own raster is never reset, and a run that succeeds resets nothing it returns
 * The stand-in ignores what is drawn: the pixels of a resize are covered by image-size.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { borrowedRaster, RefusableCanvas, refusals, resetRefusals } from '../../__tests__/fixtures/refusableCanvas.ts';
import type { DocumentFrame } from '../document-frame.ts';
import { resampleRaster, resizeLayers } from '../image-size.ts';
import type { LayerOperation, LayersRecord } from '../layer-types.ts';

const BEFORE: DocumentFrame = { x: 0, y: 0, width: 2, height: 3 };
const AFTER: DocumentFrame = { x: 0, y: 0, width: 4, height: 6 };

/** Three layers over the whole 2x3 document, the middle one hidden, each with a raster that is its own. */
function threeLayers() {
  const rasters = [borrowedRaster(2, 3), borrowedRaster(2, 3), borrowedRaster(2, 3)];
  const layers: LayersRecord = Object.fromEntries(
    rasters.map(({ source }, index) => [
      `layer-${index}`,
      createMockLayer({
        id: `layer-${index}`,
        name: `Layer ${index}`,
        order: index,
        visible: index !== 1,
        bitmap: source,
        pos: { x: 0, y: 0, width: 2, height: 3 },
      }),
    ])
  );
  return { layers, rasters };
}

const writesOf = (canvases: RefusableCanvas[]) => canvases.map((canvas) => [canvas.widthWrites, canvas.heightWrites]);

beforeEach(() => {
  resetRefusals();
  vi.stubGlobal('OffscreenCanvas', RefusableCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resizeLayers when a layer fails part way', () => {
  it('reports the failing draw and gives back all three canvases, though earlier resets were refused', () => {
    const { layers, rasters } = threeLayers();
    refusals.drawRefused.add(2);
    refusals.widthResetRefused.add(0);
    refusals.heightResetRefused.add(1);

    expect(() => resizeLayers(layers, BEFORE, AFTER, 'nearest')).toThrow('draw refused');

    expect(RefusableCanvas.made).toHaveLength(3);
    expect(writesOf(RefusableCanvas.made)).toEqual([
      [[0], [0]],
      [[0], [0]],
      [[0], [0]],
    ]);
    // Each side whose reset was not refused is given back, so a refused side does not keep the other.
    expect(RefusableCanvas.made.map((canvas) => [canvas.width, canvas.height])).toEqual([
      [4, 0],
      [0, 6],
      [0, 0],
    ]);
    expect(rasters.map(({ writes }) => writes)).toEqual([[], [], []]);
  });

  it('reports a missing 2D context for the third layer and gives back the canvas it was making', () => {
    const { layers, rasters } = threeLayers();
    refusals.noContext.add(2);
    refusals.widthResetRefused.add(2);

    expect(() => resizeLayers(layers, BEFORE, AFTER, 'smooth')).toThrow(
      'A 2D canvas context is required to resample a layer'
    );

    expect(writesOf(RefusableCanvas.made)).toEqual([
      [[0], [0]],
      [[0], [0]],
      [[0], [0]],
    ]);
    expect(rasters.map(({ writes }) => writes)).toEqual([[], [], []]);
  });

  it('allocates nothing for a layer it cannot resize, and says which', () => {
    const { layers } = threeLayers();
    layers['layer-1'] = {
      ...layers['layer-1']!,
      name: 'Blocked',
      operations: [{ kind: 'affine-transform' } as unknown as LayerOperation],
    };

    expect(() => resizeLayers(layers, BEFORE, AFTER, 'smooth')).toThrow('Layer "Blocked" has an editable transform');

    expect(RefusableCanvas.made).toHaveLength(0);
  });

  it('succeeds on a retry after a failure, and leaves the retry canvases alone', () => {
    const { layers } = threeLayers();
    refusals.drawRefused.add(1);
    expect(() => resizeLayers(layers, BEFORE, AFTER, 'nearest')).toThrow('draw refused');
    refusals.drawRefused.clear();

    const resized = resizeLayers(layers, BEFORE, AFTER, 'nearest');

    const [failedFirst, failedSecond, ...retry] = RefusableCanvas.made;
    expect(writesOf([failedFirst!, failedSecond!])).toEqual([
      [[0], [0]],
      [[0], [0]],
    ]);
    expect(retry).toHaveLength(3);
    expect(writesOf(retry)).toEqual([
      [[], []],
      [[], []],
      [[], []],
    ]);
    Object.values(resized).forEach((layer, index) => expect(layer.tmpCanvas).toBe(retry[index]));
  });
});

describe('resizeLayers when every layer succeeds', () => {
  it('keeps the layers in order and hidden ones hidden, and returns canvases that were never reset', () => {
    const { layers, rasters } = threeLayers();

    const resized = resizeLayers(layers, BEFORE, AFTER, 'smooth');

    expect(Object.keys(resized)).toEqual(['layer-0', 'layer-1', 'layer-2']);
    expect(Object.values(resized).map((layer) => layer.visible)).toEqual([true, false, true]);
    expect(Object.values(resized).map((layer) => layer.pos)).toEqual([
      { x: 0, y: 0, width: 4, height: 6 },
      { x: 0, y: 0, width: 4, height: 6 },
      { x: 0, y: 0, width: 4, height: 6 },
    ]);
    expect(RefusableCanvas.made).toHaveLength(3);
    for (const [index, canvas] of RefusableCanvas.made.entries()) {
      const layer = resized[`layer-${index}`]!;
      expect(layer.tmpCanvas).toBe(canvas);
      expect(layer.bitmap).toBe(canvas);
      expect([canvas.widthWrites, canvas.heightWrites, canvas.width, canvas.height]).toEqual([[], [], 4, 6]);
    }
    expect(rasters.map(({ writes }) => writes)).toEqual([[], [], []]);
  });
});

describe('resampleRaster on its own', () => {
  it.each([
    ['a draw that fails', () => refusals.drawRefused.add(0), 'draw refused'],
    ['no 2D context', () => refusals.noContext.add(0), 'A 2D canvas context is required to resample a layer'],
  ])('reports %s and gives back its canvas though both resets are refused', (_label, arrange, message) => {
    arrange();
    refusals.widthResetRefused.add(0);
    refusals.heightResetRefused.add(0);
    const { source, writes } = borrowedRaster(2, 3);

    expect(() => resampleRaster(source, { width: 4, height: 6 }, 'nearest')).toThrow(message);

    expect(writesOf(RefusableCanvas.made)).toEqual([[[0], [0]]]);
    expect(writes).toEqual([]);
  });

  it('returns a canvas it has not reset when nothing fails', () => {
    const { source } = borrowedRaster(2, 3);

    const canvas = resampleRaster(source, { width: 4, height: 6 }, 'nearest');

    expect([canvas.width, canvas.height]).toEqual([4, 6]);
    expect(writesOf(RefusableCanvas.made)).toEqual([[[], []]]);
  });
});
