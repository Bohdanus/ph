import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SmudgeToolArgs } from '../smudge.ts';
import { SMUDGE_ALGORITHM_PICKUP, smudgeTool } from '../smudgeV2.ts';
import { DocumentSampleMissingError, requiresDocumentSample } from '../documentSample.ts';
import { smudgeDabs } from '../../util/smudge-engine.ts';

/** An `OffscreenCanvas` stand-in that honours integer `drawImage` offsets and get/put rectangles. */
class PixelCanvas {
  readonly pixels: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = Math.floor(width);
    this.height = Math.floor(height);
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);
  }

  getContext() {
    return {
      imageSmoothingEnabled: true,
      drawImage: (source: PixelCanvas, dx = 0, dy = 0) => {
        for (let y = 0; y < source.height; y++) {
          const ty = y + dy;
          if (ty < 0 || ty >= this.height) continue;
          for (let x = 0; x < source.width; x++) {
            const tx = x + dx;
            if (tx < 0 || tx >= this.width) continue;
            const from = (y * source.width + x) * 4;
            this.pixels.set(source.pixels.subarray(from, from + 4), (ty * this.width + tx) * 4);
          }
        }
      },
      getImageData: (x: number, y: number, w: number, h: number) => {
        const data = new Uint8ClampedArray(w * h * 4);
        for (let row = 0; row < h; row++) {
          for (let column = 0; column < w; column++) {
            const sx = x + column;
            const sy = y + row;
            if (sx < 0 || sy < 0 || sx >= this.width || sy >= this.height) continue;
            const from = (sy * this.width + sx) * 4;
            data.set(this.pixels.subarray(from, from + 4), (row * w + column) * 4);
          }
        }
        return { data, width: w, height: h };
      },
      putImageData: (image: { data: Uint8ClampedArray; width: number; height: number }, x: number, y: number) => {
        for (let row = 0; row < image.height; row++) {
          for (let column = 0; column < image.width; column++) {
            const tx = x + column;
            const ty = y + row;
            if (tx < 0 || ty < 0 || tx >= this.width || ty >= this.height) continue;
            const from = (row * image.width + column) * 4;
            this.pixels.set(image.data.subarray(from, from + 4), (ty * this.width + tx) * 4);
          }
        }
      },
    };
  }

  rgba(x: number, y: number): number[] {
    const i = (y * this.width + x) * 4;
    return Array.from(this.pixels.subarray(i, i + 4));
  }
}

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', PixelCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const filled = (width: number, height: number, colour: (x: number, y: number) => number[]): PixelCanvas => {
  const canvas = new PixelCanvas(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) canvas.pixels.set(colour(x, y), (y * width + x) * 4);
  }
  return canvas;
};

const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const CLEAR = [0, 0, 0, 0];

/** A 60x20 layer whose document origin is (100, 50), stroked left to right through its middle. */
const LAYER_BOUNDS = { x: 100, y: 50, width: 60, height: 20 };
const stroke = (overrides: Partial<SmudgeToolArgs> = {}): SmudgeToolArgs => ({
  toolName: 'smudge',
  size: 10,
  hardness: 100,
  strength: 90,
  points: [
    { x: 8, y: 10 },
    { x: 50, y: 10 },
  ],
  algorithm: SMUDGE_ALGORITHM_PICKUP,
  layerBounds: { ...LAYER_BOUNDS },
  documentBounds: { x: 90, y: 40, width: 100, height: 60 },
  sampleAllLayers: true,
  ...overrides,
});

/**
 * The composite covers document (90, 40)-(190, 100). It is RED over document x < 115 and GREEN
 * elsewhere, so the stroke (which starts at layer x 8 = document x 108) picks up red only if the
 * layer is placed in the composite at its recorded document position.
 */
const composite = () => filled(100, 60, (x) => (x + 90 < 115 ? RED : GREEN));

const run = (layer: PixelCanvas, args: SmudgeToolArgs, sample?: PixelCanvas) => {
  const [canvas] = smudgeTool({
    bitmap: layer as unknown as ImageBitmap,
    size: layer,
    ...(sample ? { documentSample: { bitmap: sample as unknown as ImageBitmap, x: 90, y: 40 } } : {}),
  })(args);
  return canvas as unknown as PixelCanvas;
};

describe('Smudge Sample All Layers', () => {
  it('smears the composite onto an EMPTY layer, where the layer alone has nothing to carry', () => {
    const empty = () => filled(60, 20, () => CLEAR);

    // Negative control: the same stroke reading only the (transparent) layer writes nothing.
    const layerOnly = run(empty(), stroke({ sampleAllLayers: false }));
    expect(Array.from(layerOnly.pixels).every((value) => value === 0)).toBe(true);

    const sampled = run(empty(), stroke(), composite());
    // Well past the red band (document x 130 = layer x 30) the stroke has carried red.
    const carried = sampled.rgba(30, 10);
    expect(carried[3]).toBeGreaterThan(64);
    expect(carried[0]).toBeGreaterThan(carried[1]);
    // Outside the stroke the layer stays empty: the composite is read, never copied.
    expect(sampled.rgba(30, 0)).toEqual(CLEAR);
    expect(sampled.rgba(58, 10)).toEqual(CLEAR);
  });

  it('places the layer in the composite at its recorded document position', () => {
    // Shift the recorded bounds 20 px right: the stroke now starts over GREEN (document x 128),
    // so the carried colour flips. A sampler that ignored layerBounds would not change.
    const shifted = run(
      filled(60, 20, () => CLEAR),
      stroke({ layerBounds: { ...LAYER_BOUNDS, x: 120 } }),
      composite()
    );
    const carried = shifted.rgba(30, 10);
    expect(carried[1]).toBeGreaterThan(carried[0]);
  });

  it('writes the active layer only and leaves the composite untouched', () => {
    const sample = composite();
    const before = Array.from(sample.pixels);
    run(
      filled(60, 20, () => CLEAR),
      stroke(),
      sample
    );
    expect(Array.from(sample.pixels)).toEqual(before);
  });

  it('is deterministic for the same layer, stroke and composite', () => {
    const first = run(
      filled(60, 20, () => CLEAR),
      stroke(),
      composite()
    );
    const second = run(
      filled(60, 20, () => CLEAR),
      stroke(),
      composite()
    );
    expect(Array.from(second.pixels)).toEqual(Array.from(first.pixels));
  });

  it('refuses a Sample All Layers stroke given no composite instead of sampling one layer', () => {
    expect(() =>
      run(
        filled(60, 20, () => CLEAR),
        stroke()
      )
    ).toThrow(DocumentSampleMissingError);
    expect(() =>
      run(
        filled(60, 20, () => CLEAR),
        { ...stroke(), layerBounds: undefined },
        composite()
      )
    ).toThrow(DocumentSampleMissingError);
  });

  it('applies only to version-2 strokes that recorded the option', () => {
    expect(requiresDocumentSample(stroke() as unknown as Record<string, unknown>)).toBe(true);
    expect(requiresDocumentSample(stroke({ sampleAllLayers: false }) as unknown as Record<string, unknown>)).toBe(
      false
    );
    expect(requiresDocumentSample({ ...stroke(), algorithm: 1 } as unknown as Record<string, unknown>)).toBe(false);
    expect(requiresDocumentSample({ ...stroke(), toolName: 'blur' } as unknown as Record<string, unknown>)).toBe(false);
    expect(requiresDocumentSample(null)).toBe(false);
    // A version-1 record never needs a composite, so replaying one without it does not throw.
    expect(() =>
      run(
        filled(60, 20, () => RED),
        { ...stroke(), algorithm: 1 }
      )
    ).not.toThrow();
  });
});

describe('smudge engine external pickup raster', () => {
  const raster = (width: number, height: number, value: readonly number[]) => {
    const data = new Float32Array(width * height * 4);
    for (let i = 0; i < width * height; i++) data.set(value, i * 4);
    return { width, height, data };
  };

  it('carries the pickup raster colour into the written raster', () => {
    const target = raster(30, 10, [0, 0, 0, 0]);
    const pickup = raster(30, 10, [1, 0, 0, 1]).data;
    smudgeDabs(
      target,
      [
        { x: 5, y: 5, step: 0 },
        { x: 10, y: 5, step: 5 },
        { x: 15, y: 5, step: 5 },
      ],
      { diameter: 6, hardness: 100, strength: 0.9, pickupRaster: pickup }
    );
    const pixel = 15 * 4 + 5 * 30 * 4;
    expect(target.data[pixel + 3]).toBeGreaterThan(0.5);
    expect(target.data[pixel]).toBeGreaterThan(target.data[pixel + 1]);
    // The pickup raster is read, never written.
    expect(Array.from(pickup.slice(0, 4))).toEqual([1, 0, 0, 1]);
  });

  it('rejects a pickup raster of another size', () => {
    expect(() =>
      smudgeDabs(raster(4, 4, [0, 0, 0, 0]), [{ x: 1, y: 1, step: 0 }], {
        diameter: 2,
        hardness: 100,
        strength: 0.5,
        pickupRaster: new Float32Array(8),
      })
    ).toThrow(RangeError);
  });

  it('feathers a partial selection back toward the LAYER, not toward the pickup raster', () => {
    const width = 30;
    const height = 10;
    const target = raster(width, height, [0, 0, 1, 1]);
    const pickup = raster(width, height, [1, 0, 0, 1]).data;
    const selection = new Float32Array(width * height).fill(0.5);
    smudgeDabs(
      target,
      [
        { x: 5, y: 5, step: 0 },
        { x: 10, y: 5, step: 5 },
        { x: 15, y: 5, step: 5 },
      ],
      { diameter: 6, hardness: 100, strength: 0.9, pickupRaster: pickup, selection }
    );
    const pixel = (5 * width + 15) * 4;
    // Half of the stroke over the layer's own blue: blue survives. Feathering toward the pickup
    // raster would have left no blue at all.
    expect(target.data[pixel + 2]).toBeGreaterThan(0.3);
  });
});
