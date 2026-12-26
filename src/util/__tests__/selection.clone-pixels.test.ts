/**
 * The pixels `cloneBitmapToCanvas` hands back, and the ones it was given, stay exactly as they were, semi-transparent
 * ones included (PEWORK-1561).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ownedBitmapFrom, readPixelSource, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import { cloneBitmapToCanvas } from '../selection.ts';

/** 3×2: opaque, half, nearly clear, nearly opaque, clear and quarter. */
const RGBA = [
  [10, 20, 30, 255],
  [200, 100, 50, 128],
  [7, 8, 9, 1],
  [90, 91, 92, 254],
  [0, 0, 0, 0],
  [255, 0, 255, 64],
].flat();

const sourceBitmap = () =>
  ownedBitmapFrom({ data: new Uint8ClampedArray(RGBA), width: 3, height: 2, colorSpace: 'srgb' } as ImageData);

beforeEach(() => stubPixelOffscreenCanvas());
afterEach(() => vi.unstubAllGlobals());

describe('cloneBitmapToCanvas keeps semi-transparent pixels', () => {
  it('hands back the same bytes at the same size', () => {
    const copy = readPixelSource(cloneBitmapToCanvas(sourceBitmap()));

    expect(copy && [copy.width, copy.height]).toEqual([3, 2]);
    expect(Array.from(copy!.data)).toEqual(RGBA);
  });

  it('leaves the source bitmap as it was', () => {
    const source = sourceBitmap();

    cloneBitmapToCanvas(source);

    expect([source.width, source.height]).toEqual([3, 2]);
    expect(Array.from(readPixelSource(source)!.data)).toEqual(RGBA);
  });
});
