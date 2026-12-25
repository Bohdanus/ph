/**
 * Review addition for the pixel canvas fixture's clearRect (PEWORK-1424): the scenario the card was written for.
 *
 * Goes in src/__tests__/fixtures/ beside canvas-contract.test.ts. No registration is needed: it is under src/.
 *
 * `drawLayersToCanvas` redraws a canvas of unchanged size by clearing its backing store and drawing again. Photo A is
 * opaque, photo B has transparent and half-transparent pixels, so a clear that leaves the old bytes shows A through B.
 * The expected bytes are written out, not read back from the renderer. With the fixture's earlier clearRect (an alpha 0
 * source-over that changed nothing) the second and third draws left a blend of both photos.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { drawLayersToCanvas } from '../../contexts/layer-renderer.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import { installPixelCanvasElement, readPixelSource, stubPixelOffscreenCanvas } from './pixelCanvas.ts';

const size = { width: 2, height: 2 };
const frame = documentFrameFromSize(size);

/** Four pixels, row by row, as RGBA. */
const PHOTO_A = [10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255];
const PHOTO_B = [210, 190, 170, 255, 0, 0, 0, 0, 90, 70, 50, 128, 0, 0, 0, 0];

const photo = (id: string, data: readonly number[]): Layer => {
  const pixels = new Uint8ClampedArray(data);
  const bitmap = { width: 2, height: 2, pixels, close: vi.fn(() => pixels.fill(0)) } as unknown as ImageBitmap;
  const pos = { x: 0, y: 0, width: 2, height: 2 };
  return {
    id,
    name: id,
    order: 0,
    isBedrock: false,
    tmpCanvas: null,
    bitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'image', bitmap, name: 'photo.png', isBedrock: false, pos },
  };
};

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('pixel canvas fixture: a same-size redraw through drawLayersToCanvas', () => {
  it('shows only the photo drawn last, A then B then A', () => {
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const bytes = () => Array.from(readPixelSource(canvas)!.data);

    expect(drawLayersToCanvas(canvas, [photo('a', PHOTO_A)], frame)).toBe(true);
    expect(bytes()).toEqual(PHOTO_A);

    expect(drawLayersToCanvas(canvas, [photo('b', PHOTO_B)], frame)).toBe(true);
    expect(bytes()).toEqual(PHOTO_B);

    expect(drawLayersToCanvas(canvas, [photo('a', PHOTO_A)], frame)).toBe(true);
    expect(bytes()).toEqual(PHOTO_A);
  });
});
