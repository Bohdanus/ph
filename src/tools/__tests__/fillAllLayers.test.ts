import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAllLayersFillMask, magicEraser, paintBucket, type FillToolArgs } from '../fill.ts';
import { DocumentSampleMissingError, requiresDocumentSample, type DocumentSample } from '../documentSample.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../../util/selection-mask.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import { bitmapFrom, readPixelSource, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];
const CLEAR = [0, 0, 0, 0];

const raster = (width: number, height: number, colour: (x: number, y: number) => number[]) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(colour(x, y), (y * width + x) * 4);
  }
  return bitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
};

/** A 6x4 composite whose document origin is (10, 20): blue from document x = 13 on, clear before it. */
const sample = (): DocumentSample => ({
  bitmap: raster(6, 4, (x) => (x >= 3 ? BLUE : CLEAR)),
  x: 10,
  y: 20,
});

const args = (overrides: Partial<FillToolArgs> = {}): FillToolArgs => ({
  toolName: 'paint-bucket',
  tolerance: 0,
  contiguous: true,
  alpha: 1,
  color: '#ff0000',
  pos: { x: 0, y: 0 },
  sampleAllLayers: true,
  layerBounds: { x: 10, y: 20, width: 6, height: 4 },
  ...overrides,
});

const size = { width: 6, height: 4 };

const fill = (fillArgs: FillToolArgs, documentSample?: DocumentSample, tool = paintBucket) => {
  const [canvas] = tool({
    bitmap: raster(size.width, size.height, () => CLEAR),
    size,
    ...(documentSample ? { documentSample } : {}),
  })(fillArgs as unknown as ToolArgs);
  return Array.from(readPixelSource(canvas)!.data);
};

const expected = (filled: (x: number, y: number) => boolean) => {
  const out: number[] = [];
  for (let y = 0; y < size.height; y++) {
    for (let x = 0; x < size.width; x++) out.push(...(filled(x, y) ? RED : CLEAR));
  }
  return out;
};

beforeEach(() => {
  stubPixelOffscreenCanvas();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('paint bucket All Layers processor', () => {
  it('matches the composite, not the layer it paints', () => {
    // The layer alone is uniformly clear and would fill entirely.
    expect(fill(args(), sample())).toEqual(expected((x) => x < 3));
  });

  it('refuses to fill without the composite or the recorded bounds, rather than match the layer', () => {
    expect(() => fill(args())).toThrow(DocumentSampleMissingError);
    expect(() => fill(args({ layerBounds: undefined }), sample())).toThrow(DocumentSampleMissingError);
  });

  it('refuses a composite over the fill budget instead of calling it a miss', () => {
    const huge = {
      bitmap: { width: MAX_RASTER_SELECTION_PIXELS + 1, height: 1 } as ImageBitmap,
      x: 0,
      y: 0,
    };
    expect(() => fill(args(), huge)).toThrow(RangeError);
  });

  it('leaves the option-off fill and the Magic Eraser exactly as they were', () => {
    const off = args({ sampleAllLayers: undefined, layerBounds: undefined });
    expect(fill(off, sample())).toEqual(fill(off));
    expect(fill(off)).toEqual(expected(() => true));
    const erase = args({ toolName: 'magic-eraser' });
    expect(fill(erase, undefined, magicEraser)).toEqual(expected(() => false));
  });

  it('matches no raster pixel that lies outside the document', () => {
    // The raster starts two pixels left of the composite; the seed is at document (10, 20).
    const layerBounds = { x: 8, y: 20, width: 6, height: 4 };
    expect(fill(args({ layerBounds, pos: { x: 2, y: 0 } }), sample())).toEqual(expected((x) => x >= 2 && x < 5));
  });

  it('gives a raster pixel the verdict of the document pixel under its centre', () => {
    // Fractional bounds: pixel centres sit at document 11.9, 12.9, 13.9 and on.
    const match = createAllLayersFillMask(sample(), { x: 11.4, y: 20, width: 6, height: 4 }, size, {
      pos: { x: 0, y: 0 },
      tolerance: 0,
      contiguous: true,
    });
    expect(Array.from(match!.mask.subarray(0, 6))).toEqual([1, 1, 0, 0, 0, 0]);
    expect(match!.bounds).toEqual({ left: 0, top: 0, right: 1, bottom: 3 });
  });

  // The record says the raster was 12 wide at the click, double what this replay staged: columns 0 to 2 lie before
  // the blue only when the 6 pixels are projected over the staged extent (PEWORK-1742).
  it('projects the raster over the staged extent, and over the recorded one without a usable staged extent', () => {
    const recorded = args({ layerBounds: { x: 10, y: 20, width: 12, height: 4 } });
    const run = (layerExtent?: { width: number; height: number }) => {
      const [canvas] = paintBucket({
        bitmap: raster(size.width, size.height, () => CLEAR),
        size,
        documentSample: sample(),
        ...(layerExtent ? { layerExtent } : {}),
      })(recorded as unknown as ToolArgs);
      return Array.from(readPixelSource(canvas)!.data);
    };
    const over = (columns: number) => expected((x) => x < columns);

    expect(run({ width: 6, height: 4 })).toEqual(over(3));
    // Fractional: pixel centres sit at 10.375, 11.125, 11.875, 12.625, 13.375 and 14.125.
    expect(run({ width: 4.5, height: 4 })).toEqual(over(4));
    expect(run()).toEqual(over(1));
    for (const width of [0, -6, Number.NaN, Number.POSITIVE_INFINITY])
      expect(run({ width, height: 4 })).toEqual(over(1));
  });

  // The same projection down the rows. This composite is clear above document y = 22 and blue from there, and the record
  // says the raster was 8 tall at the click, double what this replay staged.
  it('projects the raster over the staged height, and over the recorded one without a usable staged height', () => {
    const recorded = args({ layerBounds: { x: 10, y: 20, width: 6, height: 8 } });
    const run = (layerExtent?: { width: number; height: number }) => {
      const [canvas] = paintBucket({
        bitmap: raster(size.width, size.height, () => CLEAR),
        size,
        documentSample: { bitmap: raster(6, 4, (_x, y) => (y >= 2 ? BLUE : CLEAR)), x: 10, y: 20 },
        ...(layerExtent ? { layerExtent } : {}),
      })(recorded as unknown as ToolArgs);
      return Array.from(readPixelSource(canvas)!.data);
    };
    const over = (rows: number) => expected((_x, y) => y < rows);

    expect(run({ width: 6, height: 4 })).toEqual(over(2));
    // Fractional: pixel centres sit at 20.375, 21.125, 21.875 and 22.625.
    expect(run({ width: 6, height: 3 })).toEqual(over(3));
    expect(run()).toEqual(over(1));
    for (const height of [0, -4, Number.NaN, Number.POSITIVE_INFINITY])
      expect(run({ width: 6, height })).toEqual(over(1));
  });

  it('asks for a composite only for a bucket or version 2 Smudge record that turned it on', () => {
    expect(requiresDocumentSample({ toolName: 'paint-bucket', sampleAllLayers: true })).toBe(true);
    expect(requiresDocumentSample({ toolName: 'paint-bucket', sampleAllLayers: false })).toBe(false);
    expect(requiresDocumentSample({ toolName: 'paint-bucket' })).toBe(false);
    expect(requiresDocumentSample({ toolName: 'magic-eraser', sampleAllLayers: true })).toBe(false);
    expect(requiresDocumentSample({ toolName: 'smudge', sampleAllLayers: true })).toBe(false);
  });
});
