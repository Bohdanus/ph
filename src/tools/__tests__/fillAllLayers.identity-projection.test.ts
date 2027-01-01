/**
 * PEWORK-2121: when the raster lies exactly on the composite, projecting the flood mask onto it changes nothing, so the
 * flood mask itself is the answer and no second raster-sized mask is built. Every other placement is still projected.
 * The oracle is the projection loop, written out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAllLayersFillMask } from '../fill.ts';
import * as floodFill from '../../util/floodFill.ts';
import type { DocumentSample } from '../documentSample.ts';
import type { Pos, Size } from '../../contexts/general-types.ts';
import { bitmapFrom, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

beforeEach(() => {
  stubPixelOffscreenCanvas();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const seeded = (seed: number) => {
  let state = seed;
  return (low: number, high: number) => {
    state = (state * 48271) % 2147483647;
    return low + (state % (high - low));
  };
};

const COLOURS = [
  [255, 255, 255, 255],
  [250, 250, 250, 255],
  [0, 0, 0, 255],
  [255, 0, 0, 128],
  [0, 0, 0, 0],
];

const composite = (between: ReturnType<typeof seeded>, { width, height }: Size) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(COLOURS[between(0, COLOURS.length)]!, i * 4);
  return bitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
};

/** The projection as it was: every raster pixel takes the verdict of the composite pixel under its centre. */
const project = (flood: floodFill.FloodFillResult, sample: DocumentSample, layer: Pos, size: Size) => {
  const { width, height } = sample.bitmap;
  const mask = new Uint8Array(size.width * size.height);
  const bounds = { left: size.width, top: size.height, right: -1, bottom: -1 };
  for (let y = 0; y < size.height; y++) {
    const row = Math.floor(layer.y - sample.y + (y + 0.5) * (layer.height / size.height));
    for (let x = 0; x < size.width; x++) {
      const column = Math.floor(layer.x - sample.x + (x + 0.5) * (layer.width / size.width));
      if (row < 0 || row >= height || column < 0 || column >= width || !flood.mask[row * width + column]) continue;
      mask[y * size.width + x] = 1;
      bounds.left = Math.min(bounds.left, x);
      bounds.top = Math.min(bounds.top, y);
      bounds.right = Math.max(bounds.right, x);
      bounds.bottom = Math.max(bounds.bottom, y);
    }
  }
  return bounds.right < 0 ? null : { mask, bounds };
};

type Variant = [name: string, change: (layer: Pos, size: Size) => { layer: Pos; size: Size }];

const OTHER_PLACEMENTS: Variant[] = [
  ['an eighth of a pixel across', (layer, size) => ({ layer: { ...layer, x: layer.x + 0.125 }, size })],
  ['one pixel across', (layer, size) => ({ layer: { ...layer, x: layer.x + 1 }, size })],
  ['one pixel down', (layer, size) => ({ layer: { ...layer, y: layer.y + 1 }, size })],
  ['stretched wider', (layer, size) => ({ layer: { ...layer, width: layer.width + 1 }, size })],
  ['stretched taller', (layer, size) => ({ layer: { ...layer, height: layer.height + 1 }, size })],
  ['a raster one pixel narrower', (layer, size) => ({ layer, size: { ...size, width: size.width - 1 } })],
  ['a raster one pixel taller', (layer, size) => ({ layer, size: { ...size, height: size.height + 1 } })],
  [
    'raster and extent larger together',
    (layer, size) => ({
      layer: { ...layer, width: layer.width + 2, height: layer.height + 2 },
      size: { width: size.width + 2, height: size.height + 2 },
    }),
  ],
];

const ask = (sample: DocumentSample, layer: Pos, size: Size, args: Parameters<typeof createAllLayersFillMask>[3]) => {
  const flood = vi.spyOn(floodFill, 'createFloodFillMask');
  const match = createAllLayersFillMask(sample, layer, size, args);
  const region = flood.mock.results[0]!.value as floodFill.FloodFillResult | null;
  flood.mockRestore();
  return { match, region };
};

describe('PEWORK-2121 the All Layers fill mask on a raster that lies on the composite', () => {
  it('is the flood mask itself, with the bounds the projection found', () => {
    const between = seeded(2121);
    let regions = 0;
    for (let index = 0; index < 200; index++) {
      const size = { width: between(1, 13), height: between(1, 13) };
      const origin = [0, -3, 2.5, -0.125, 7.75][between(0, 5)]!;
      const sample = { bitmap: composite(between, size), x: origin, y: -origin } as DocumentSample;
      const layer = { x: sample.x, y: sample.y, ...size };
      const args = {
        pos: { x: between(0, size.width), y: between(0, size.height) },
        tolerance: [0, 8, 200][between(0, 3)]!,
        contiguous: between(0, 2) === 1,
      };
      const { match, region } = ask(sample, layer, size, args);
      if (!region) {
        expect(match).toBeNull();
        continue;
      }
      regions++;
      expect(match!.mask).toBe(region.mask);
      expect(match).toEqual(project(region, sample, layer, size));
    }
    expect(regions).toBeGreaterThan(100);
  });

  it.each(OTHER_PLACEMENTS)('is still projected for %s', (_name, change) => {
    const between = seeded(2122);
    let regions = 0;
    for (let index = 0; index < 60; index++) {
      const size = { width: between(2, 13), height: between(2, 13) };
      const sample = { bitmap: composite(between, size), x: 2.5, y: -3 } as DocumentSample;
      const changed = change({ x: sample.x, y: sample.y, ...size }, size);
      // The click stays on composite pixel (px, py) whatever the raster's place is.
      const pixel = { x: between(0, size.width), y: between(0, size.height) };
      const args = {
        pos: { x: sample.x + pixel.x - changed.layer.x, y: sample.y + pixel.y - changed.layer.y },
        tolerance: 8,
        contiguous: between(0, 2) === 1,
      };
      const { match, region } = ask(sample, changed.layer, changed.size, args);
      const expected = project(region!, sample, changed.layer, changed.size);
      expect(match).toEqual(expected);
      if (!match) continue;
      regions++;
      expect(match.mask).not.toBe(region!.mask);
    }
    expect(regions).toBeGreaterThan(20);
  });

  it('answers null for a composite placed nowhere, as the projection did', () => {
    const size = { width: 4, height: 4 };
    const sample = { bitmap: composite(seeded(3), size), x: Number.POSITIVE_INFINITY, y: 0 } as DocumentSample;
    const layer = { x: Number.POSITIVE_INFINITY, y: 0, ...size };
    expect(
      createAllLayersFillMask(sample, layer, size, { pos: { x: 1, y: 1 }, tolerance: 8, contiguous: true })
    ).toBeNull();
  });
});
