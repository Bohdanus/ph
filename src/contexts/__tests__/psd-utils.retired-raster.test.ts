/**
 * PEWORK-302 at the export: `savePsd` refuses a layer whose raster the caller retired while the codec import was
 * awaited. A released canvas or a closed bitmap (which reports no size, as the HTML rule says) cannot be drawn, so the
 * export rejects and the caller keeps the record it already has, instead of writing the layer empty into a file that
 * reads as valid. A layer with no raster at all is a real blank layer, and a layer whose other raster is alive is drawn
 * from it; both still export.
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

const UNAVAILABLE = /PSD raster source unavailable: a$/;

describe('a layer raster retired while the import is held', () => {
  it('a released canvas: the export rejects instead of writing the layer empty', async () => {
    const canvas = new OffscreenCanvas(SIZE.width, SIZE.height) as unknown as TrackedCanvas;
    canvas.ctx.pixels.fill(200);
    beginHold(seams.hold);
    const pending = savePsd(layerWith({ tmpCanvas: canvas as unknown as Layer['tmpCanvas'] }), SIZE);
    await settle();
    releaseCanvas(canvas);
    endHold(seams.hold);
    await expect(pending).rejects.toThrow(UNAVAILABLE);
  });

  it('a closed bitmap: the export rejects instead of writing the layer empty', async () => {
    const bitmap = new ClosingBitmap();
    beginHold(seams.hold);
    const pending = savePsd(layerWith({ bitmap: bitmap as unknown as ImageBitmap }), SIZE);
    await settle();
    bitmap.close();
    endHold(seams.hold);
    await expect(pending).rejects.toThrow(UNAVAILABLE);
  });

  it('a hidden layer is refused the same way: its raster is exported as a child as well', async () => {
    const bitmap = new ClosingBitmap();
    const layers = layerWith({ bitmap: bitmap as unknown as ImageBitmap });
    layers.a = { ...layers.a!, visible: false };
    beginHold(seams.hold);
    const pending = savePsd(layers, SIZE);
    await settle();
    bitmap.close();
    endHold(seams.hold);
    await expect(pending).rejects.toThrow(UNAVAILABLE);
  });

  it('a second layer is refused by its own name while the first one is alive', async () => {
    const alive = new ClosingBitmap();
    const retiring = new ClosingBitmap();
    const layers: LayersRecord = {
      a: createMockLayer({
        id: 'a',
        name: 'Bottom',
        isBedrock: true,
        order: 0,
        pos: { x: 0, y: 0, ...SIZE },
        tmpCanvas: null,
        bitmap: alive as unknown as ImageBitmap,
      }),
      b: createMockLayer({
        id: 'b',
        name: 'Top layer',
        order: 1,
        pos: { x: 0, y: 0, ...SIZE },
        tmpCanvas: null,
        bitmap: retiring as unknown as ImageBitmap,
      }),
    };
    beginHold(seams.hold);
    const pending = savePsd(layers, SIZE);
    await settle();
    retiring.close();
    endHold(seams.hold);
    await expect(pending).rejects.toThrow(/PSD raster source unavailable: Top layer$/);
  });

  it('a baked presentation of no extent has nothing to draw and still exports, as it did before', async () => {
    const bitmap = new ClosingBitmap();
    const layers = layerWith({ bitmap: bitmap as unknown as ImageBitmap });
    layers.a = { ...layers.a!, presentationBounds: { x: 0, y: 0, width: 0, height: SIZE.height } };
    beginHold(seams.hold);
    const pending = savePsd(layers, SIZE);
    await settle();
    endHold(seams.hold);
    expect((await pending).byteLength).toBeGreaterThan(0);
  });

  it('a baked presentation of no extent over a live canvas exports as well', async () => {
    const canvas = new OffscreenCanvas(SIZE.width, SIZE.height) as unknown as TrackedCanvas;
    canvas.ctx.pixels.fill(200);
    const layers = layerWith({ tmpCanvas: canvas as unknown as Layer['tmpCanvas'] });
    layers.a = { ...layers.a!, presentationBounds: { x: 0, y: 0, width: SIZE.width, height: 0 } };
    beginHold(seams.hold);
    const pending = savePsd(layers, SIZE);
    await settle();
    endHold(seams.hold);
    expect((await pending).byteLength).toBeGreaterThan(0);
  });

  it('a raster that kept its width but lost its height is retired as well', async () => {
    const bitmap = { width: SIZE.width, height: 0, close() {} };
    beginHold(seams.hold);
    const pending = savePsd(layerWith({ bitmap: bitmap as unknown as ImageBitmap }), SIZE);
    await settle();
    endHold(seams.hold);
    await expect(pending).rejects.toThrow(UNAVAILABLE);
  });

  it('a raster that kept its height but lost its width is retired as well', async () => {
    const bitmap = { width: 0, height: SIZE.height, close() {} };
    beginHold(seams.hold);
    const pending = savePsd(layerWith({ bitmap: bitmap as unknown as ImageBitmap }), SIZE);
    await settle();
    endHold(seams.hold);
    await expect(pending).rejects.toThrow(UNAVAILABLE);
  });

  it('a shape layer whose canvas was retired is not refused: its source can still be drawn', async () => {
    const canvas = new OffscreenCanvas(SIZE.width, SIZE.height) as unknown as TrackedCanvas;
    const layers = layerWith({ tmpCanvas: canvas as unknown as Layer['tmpCanvas'] });
    const position = { x: 0, y: 0, ...SIZE };
    layers.a = {
      ...layers.a!,
      source: {
        kind: 'tool',
        pos: position,
        args: {
          toolName: 'shape',
          figure: 'oval',
          alpha: 1,
          color: '#102030',
          backgroundColor: '#a0b0c0',
          hasFill: true,
          lineWidth: 1,
          lineDash: null,
          lineCap: 'round',
          cornerRadius: 0,
          sides: 5,
          starRatio: 50,
          toolMode: 'shape',
          start: { x: 0, y: 0 },
          end: { x: SIZE.width, y: SIZE.height },
        },
      } as unknown as Layer['source'],
    };
    beginHold(seams.hold);
    const pending = savePsd(layers, SIZE);
    await settle();
    releaseCanvas(canvas);
    endHold(seams.hold);
    expect((await pending).byteLength).toBeGreaterThan(0);
  });

  it.each([
    ['width', { width: Infinity, height: SIZE.height }],
    ['height', { width: SIZE.width, height: Infinity }],
  ])('a raster whose %s is not finite is retired as well', async (_side, size) => {
    const bitmap = { ...size, close() {} };
    beginHold(seams.hold);
    const pending = savePsd(layerWith({ bitmap: bitmap as unknown as ImageBitmap }), SIZE);
    await settle();
    endHold(seams.hold);
    await expect(pending).rejects.toThrow(UNAVAILABLE);
  });

  it('a live raster of one pixel counts as alive: nothing to draw is not a refusal', async () => {
    const canvas = new OffscreenCanvas(1, 1) as unknown as TrackedCanvas;
    const layers = layerWith({ tmpCanvas: canvas as unknown as Layer['tmpCanvas'] });
    layers.a = { ...layers.a!, presentationBounds: { x: 0, y: 0, width: 0, height: SIZE.height } };
    beginHold(seams.hold);
    const pending = savePsd(layers, SIZE);
    await settle();
    endHold(seams.hold);
    expect((await pending).byteLength).toBeGreaterThan(0);
  });

  it('a layer with no raster record at all is not drawn and still exports, as before', async () => {
    beginHold(seams.hold);
    const pending = savePsd(layerWith({}), SIZE);
    await settle();
    endHold(seams.hold);
    const buffer = await pending;
    expect(buffer.byteLength).toBeGreaterThan(0);
  });

  it('a live bitmap exports even when nothing was retired', async () => {
    const bitmap = new ClosingBitmap();
    beginHold(seams.hold);
    const pending = savePsd(layerWith({ bitmap: bitmap as unknown as ImageBitmap }), SIZE);
    await settle();
    endHold(seams.hold);
    expect((await pending).byteLength).toBeGreaterThan(0);
  });
});
