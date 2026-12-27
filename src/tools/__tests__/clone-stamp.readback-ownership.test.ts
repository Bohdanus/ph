import { afterEach, describe, expect, it, vi } from 'vitest';

import { bitmapFrom, PixelOffscreenCanvas, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { cloneStamp } from '../cloneStamp.ts';
import type { DocumentSampleReadback } from '../documentSample.ts';

const primary = new Error('injected readback fault');
const resetError = new Error('injected width reset fault');
const pixelBytes = [8, 24, 40, 255, 64, 128, 192, 128, 0, 0, 0, 0, 4, 8, 16, 255, 12, 24, 48, 255, 20, 40, 80, 255];
const image = () => ({ data: new Uint8ClampedArray(pixelBytes), width: 3, height: 2, colorSpace: 'srgb' }) as ImageData;

function trackScratch(fault?: 'context' | 'draw' | 'read', refuseWidth = false) {
  const allocations: PixelOffscreenCanvas[] = [];
  const resets: string[] = [];
  class TrackedCanvas extends PixelOffscreenCanvas {
    constructor(width: number, height: number) {
      super(width, height);
      if (width !== 3 || height !== 2) return;
      allocations.push(this);
      if (fault === 'context')
        vi.spyOn<PixelOffscreenCanvas, 'getContext'>(this, 'getContext').mockImplementation(() => {
          throw primary;
        });
      if (fault === 'draw')
        vi.spyOn(this.ctx, 'drawImage').mockImplementation(() => {
          throw primary;
        });
      if (fault === 'read')
        vi.spyOn(this.ctx, 'getImageData').mockImplementation(() => {
          throw primary;
        });
      Object.defineProperties(this, {
        width: {
          get: () => width,
          set: (value: number) => {
            resets.push('width');
            if (refuseWidth) throw resetError;
            width = value;
          },
        },
        height: {
          get: () => height,
          set: (value: number) => {
            resets.push('height');
            height = value;
          },
        },
      });
    }
  }
  vi.stubGlobal('OffscreenCanvas', TrackedCanvas);
  return { allocations, resets };
}

function stroke(sample: OffscreenCanvas | ImageBitmap, readback: DocumentSampleReadback) {
  const [canvas] = cloneStamp({
    bitmap: bitmapFrom({ data: new Uint8ClampedArray(4), width: 1, height: 1, colorSpace: 'srgb' }),
    size: { width: 1, height: 1 },
    documentSample: { bitmap: sample, x: 7, y: 9 },
    documentReadback: readback,
  })({
    size: 1,
    hardness: 100,
    alpha: 1,
    source: { x: 0, y: 0 },
    aligned: false,
    samplingOffset: { x: 0, y: 0 },
    points: [{ x: 0, y: 0 }],
    toolName: 'clone-stamp',
    sample: 'all-layers',
    layerBounds: { x: 8, y: 9, width: 1, height: 1 },
  });
  return readPixelSource(canvas)?.data;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Clone Stamp composite readback canvas custody', () => {
  it.each(['canvas', 'bitmap'] as const)(
    'retires its copy and caches independent pixels from a borrowed %s',
    (kind) => {
      const source = new PixelOffscreenCanvas(3, 2);
      source.ctx.putImageData(image(), 0, 0);
      const sample = kind === 'canvas' ? (source as unknown as OffscreenCanvas) : source.transferToImageBitmap();
      const readback: DocumentSampleReadback = {};
      const { allocations, resets } = trackScratch();

      expect(Array.from(stroke(sample, readback)!)).toEqual([64, 128, 192, 128]);
      expect(readback.pixels?.data).toEqual(image().data);
      expect(allocations.map(({ width, height }) => [width, height])).toEqual([[0, 0]]);
      expect(resets).toEqual(['width', 'height']);
      expect([sample.width, sample.height]).toEqual([3, 2]);
      expect(readPixelSource(sample)?.data).toEqual(image().data);
      expect(stroke(sample, readback)).toEqual(new Uint8ClampedArray([64, 128, 192, 128]));
      expect(allocations).toHaveLength(1);
    }
  );

  it.each(['context', 'draw', 'read'] as const)(
    'retires its copy after a %s fault and preserves the primary error',
    (fault) => {
      const sample = bitmapFrom(image());
      const readback: DocumentSampleReadback = {};
      const { allocations, resets } = trackScratch(fault, true);

      let thrown: unknown;
      try {
        stroke(sample, readback);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBe(primary);
      expect(allocations.map(({ width, height }) => [width, height])).toEqual([[3, 0]]);
      expect(resets).toEqual(['width', 'height']);
      expect(readback.pixels).toBeUndefined();
      expect(readPixelSource(sample)?.data).toEqual(image().data);
    }
  );
});
