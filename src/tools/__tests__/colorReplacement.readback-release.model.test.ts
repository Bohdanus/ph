import { afterEach, describe, expect, it, vi } from 'vitest';
import { colorReplacement, readLayerImageData, type ColorReplacementToolArgs } from '../colorReplacement.ts';
import { PixelContext } from '../../__tests__/fixtures/pixelCanvas.ts';
import { pageView } from '../../contexts/open-physical-scope.ts';
import { OwnedRasterScratchRetirementError } from '../../contexts/owned-raster-scratch.ts';
import {
  installTrackedCanvas,
  setCanvasFaults,
  releasedAfterLastUse,
  TrackedCanvas,
  usesAfterRelease,
  zeroings,
} from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * `readLayerImageData` gives its scratch canvas back after each read. The surface here discards its pixels when it is
 * resized, as a real one does, so a read that came after the release would answer a blank picture; and the answer is
 * compared with what a plain 2d context makes of the same draw, not with a stub that hands back one fixed object.
 */

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Bitmap = ImageBitmap & { pixels: Uint8ClampedArray };

const bitmapOf = (width: number, height: number): Bitmap => {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index++) {
    pixels[index * 4] = (index * 7 + 13) % 251;
    pixels[index * 4 + 1] = (index * 11 + 5) % 241;
    pixels[index * 4 + 2] = (index * 3 + 1) % 239;
    pixels[index * 4 + 3] = 255 - (index % 5);
  }
  return { width, height, pixels } as unknown as Bitmap;
};

type Rect = { x: number; y: number; width: number; height: number };

/** The same draw on a context nobody tracks. */
const reference = (bitmap: Bitmap, size: { width: number; height: number }, region: Rect) => {
  const context = new PixelContext(region.width, region.height);
  context.drawImage(bitmap as unknown as CanvasImageSource, 0 - region.x, 0 - region.y, size.width, size.height);
  return Array.from(context.getImageData(0, 0, region.width, region.height).data);
};

const SIZE = { width: 12, height: 8 };
const FULL: Rect = { x: 0, y: 0, ...SIZE };
const REGION: Rect = { x: 3, y: 2, width: 5, height: 4 };

describe('readLayerImageData gives its scratch canvas back', () => {
  it.each([
    ['the whole layer', FULL],
    ['a rectangle inside it', REGION],
    ['a rectangle at its corner, partly beyond the source', { x: 9, y: 6, width: 3, height: 2 }],
  ])(
    'after a read of %s: once, after the pixels were read, with the same pixels as a plain context',
    (_name, region) => {
      const canvases = installTrackedCanvas();
      const bitmap = bitmapOf(6, 4);

      const image = readLayerImageData(bitmap, SIZE, region);

      expect(Array.from(image!.data)).toEqual(reference(bitmap, SIZE, region));
      expect([image!.width, image!.height]).toEqual([region.width, region.height]);
      expect(canvases).toHaveLength(1);
      expect(Array.from(canvases[0].constructedAs)).toEqual([region.width, region.height]);
      expect(zeroings(canvases[0])).toBe('1w/1h');
      expect(releasedAfterLastUse(canvases[0])).toBe(true);
      expect(usesAfterRelease(canvases)).toEqual([]);
    }
  );

  it.each([
    ['a context that is not there', { nullContextAt: 0 }],
    ['a context without a read', { withoutGetImageData: true }],
  ])('answers null and still gives it back for %s', (_name, faults) => {
    const canvases = installTrackedCanvas(faults);

    expect(readLayerImageData(bitmapOf(6, 4), SIZE)).toBeNull();

    expect(canvases.map(zeroings)).toEqual(['1w/1h']);
    expect(usesAfterRelease(canvases)).toEqual([]);
  });

  it('answers null and still gives it back when the draw throws', () => {
    const canvases = installTrackedCanvas();
    vi.spyOn(PixelContext.prototype, 'drawImage').mockImplementation(() => {
      throw new Error('draw refused');
    });

    expect(readLayerImageData(bitmapOf(6, 4), SIZE)).toBeNull();

    expect(canvases.map(zeroings)).toEqual(['1w/1h']);
  });

  it('answers null and still gives it back when the read throws', () => {
    const canvases = installTrackedCanvas();
    vi.spyOn(PixelContext.prototype, 'getImageData').mockImplementation(() => {
      throw new Error('read refused');
    });

    expect(readLayerImageData(bitmapOf(6, 4), SIZE)).toBeNull();

    expect(canvases.map(zeroings)).toEqual(['1w/1h']);
    expect(releasedAfterLastUse(canvases[0])).toBe(true);
  });

  it('answers null when the surface cannot be made, and has nothing to give back', () => {
    const canvases = installTrackedCanvas({ throwOnConstruct: true });

    expect(readLayerImageData(bitmapOf(6, 4), SIZE)).toBeNull();

    expect(canvases).toHaveLength(0);
  });

  it.each([
    [{ width: 0, height: 8 }],
    [{ width: 12, height: 0 }],
    [{ width: -1, height: 8 }],
    [{ width: 12, height: -3 }],
  ])('makes no canvas for a layer of %o', (size) => {
    const canvases = installTrackedCanvas();

    expect(readLayerImageData(bitmapOf(6, 4), size)).toBeNull();

    expect(canvases).toHaveLength(0);
  });

  it.each([
    ['no columns', { x: 0, y: 0, width: 0, height: 4 }],
    ['no rows', { x: 0, y: 0, width: 5, height: 0 }],
  ])('answers null for a rectangle of %s, and gives its canvas back', (_name, region) => {
    const canvases = installTrackedCanvas();
    vi.spyOn(PixelContext.prototype, 'getImageData').mockImplementation(() => {
      throw new DOMException('The source width is 0', 'IndexSizeError');
    });

    expect(readLayerImageData(bitmapOf(6, 4), SIZE, region)).toBeNull();

    expect(canvases.map(zeroings)).toEqual(['1w/1h']);
  });

  it('keeps the pixels it read when the canvas cannot be resized', () => {
    const canvases = installTrackedCanvas({ throwOnResize: true });
    const bitmap = bitmapOf(6, 4);

    const image = readLayerImageData(bitmap, SIZE);

    expect(Array.from(image!.data)).toEqual(reference(bitmap, SIZE, FULL));
    expect(canvases).toHaveLength(1);
  });

  it('reads a borrowed canvas without ever giving it back, and gives back only its own, once each', () => {
    const canvases = installTrackedCanvas();
    const source = new TrackedCanvas(6, 4);
    source.ctx.pixels.set(bitmapOf(6, 4).pixels);

    const whole = readLayerImageData(source as unknown as ImageBitmap, SIZE);
    const part = readLayerImageData(source as unknown as ImageBitmap, SIZE, REGION);

    expect([source.width, source.height]).toEqual([6, 4]);
    expect(source.events.filter(({ kind }) => kind.startsWith('set-'))).toEqual([]);
    expect(canvases.slice(1).map(zeroings)).toEqual(['1w/1h', '1w/1h']);
    expect(usesAfterRelease(canvases)).toEqual([]);
    const borrowed = { width: 6, height: 4, pixels: source.ctx.pixels } as unknown as Bitmap;
    expect(Array.from(whole!.data)).toEqual(reference(borrowed, SIZE, FULL));
    expect(Array.from(part!.data)).toEqual(reference(borrowed, SIZE, REGION));
  });

  it('gives back each canvas of repeated full and rectangle reads, none left over', () => {
    const canvases = installTrackedCanvas();
    const bitmap = bitmapOf(6, 4);

    for (let round = 0; round < 3; round++) {
      readLayerImageData(bitmap, SIZE);
      readLayerImageData(bitmap, SIZE, REGION);
    }

    expect(canvases).toHaveLength(6);
    expect(canvases.map(zeroings)).toEqual(Array(6).fill('1w/1h'));
  });
});

describe('the Color Replacement processor', () => {
  it('refuses output beside unsettled readback scratch and admits a fresh run after exact retry', () => {
    const canvases = installTrackedCanvas({ ignoreZeroResize: true });
    const bitmap = bitmapOf(6, 4);
    const args: ColorReplacementToolArgs = {
      toolName: 'color-replacement',
      alpha: 1,
      color: '#ff0000',
      lineWidth: 18,
      mode: 'color',
      tolerance: 100,
      limits: 'discontinuous',
      sampling: 'current-layer',
      smoothness: 0,
      sampleColor: { r: 13, g: 5, b: 1, a: 255 },
      points: [{ x: 3, y: 2 }],
    };
    expect(() => colorReplacement({ bitmap, size: { width: 6, height: 4 } } as never)(args as never)).toThrow(
      OwnedRasterScratchRetirementError
    );
    expect(canvases).toHaveLength(1);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(pageView().holdHeavy('independent processor')).toBeNull();
    setCanvasFaults({});
    expect(pageView().retryUnsettledMemory()).toBe(false);
    const [fresh] = colorReplacement({ bitmap, size: { width: 6, height: 4 } } as never)(args as never);
    expect(fresh).toBeInstanceOf(TrackedCanvas);
    expect(canvases).toHaveLength(3);
  });

  it('gives back the canvas it reads the layer into and returns the canvas it painted, untouched', () => {
    const canvases = installTrackedCanvas();
    const bitmap = bitmapOf(6, 4);
    const args: ColorReplacementToolArgs = {
      toolName: 'color-replacement',
      alpha: 1,
      color: '#ff0000',
      lineWidth: 18,
      mode: 'color',
      tolerance: 100,
      limits: 'discontinuous',
      sampling: 'current-layer',
      smoothness: 0,
      sampleColor: { r: 13, g: 5, b: 1, a: 255 },
      points: [{ x: 3, y: 2 }],
    };

    const [result] = colorReplacement({ bitmap, size: { width: 6, height: 4 } } as never)(args as never);

    // The processor reads the layer into its first canvas and gives that back before it makes the one it returns.
    expect(canvases).toHaveLength(2);
    expect(result).toBe(canvases[1]);
    expect(zeroings(canvases[1])).toBe('0w/0h');
    expect(canvases[1].released).toBe(false);
    expect(Array.from(canvases[1].ctx.pixels)).not.toEqual(Array.from(bitmap.pixels));
    expect(zeroings(canvases[0])).toBe('1w/1h');
    expect(releasedAfterLastUse(canvases[0])).toBe(true);
    expect(usesAfterRelease(canvases)).toEqual([]);
  });
});
