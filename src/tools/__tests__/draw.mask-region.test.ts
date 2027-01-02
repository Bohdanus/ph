import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSelectionMaskCanvas, rebasePaintSelectionSnapshot, type PaintSelectionSnapshot } from '../draw.ts';
import { createSelectionAlphaMask } from '../../util/selection.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import * as coverage from '../../util/selection-coverage.ts';

class MaskCanvas {
  width: number;
  height: number;
  image: { data: Uint8ClampedArray } | undefined;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  getContext() {
    return {
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
      putImageData: (image: { data: Uint8ClampedArray }) => {
        this.image = image;
      },
    };
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function wholeAlpha(selection: PaintSelectionSnapshot, size: { width: number; height: number }) {
  const feather = Number.isFinite(selection.featherRadius) ? Math.max(0, selection.featherRadius) : 0;
  const padding = Math.max(selection.antiAlias ? 1 : 0, Math.ceil(feather));
  const expandedSize = { width: size.width + 2 * padding, height: size.height + 2 * padding };
  const expanded = rebasePaintSelectionSnapshot(selection, { x: -padding, y: -padding });
  const old = createSelectionAlphaMask(expanded, expandedSize, expanded);
  return Array.from({ length: size.width * size.height }, (_, i) => {
    const x = i % size.width;
    const y = Math.floor(i / size.width);
    return old[(y + padding) * expandedSize.width + x + padding];
  });
}

describe('PEWORK-2125 padded packed-selection coverage', () => {
  it('matches every original core alpha byte across offsets, feather, antialias and history versions', () => {
    vi.stubGlobal('OffscreenCanvas', MaskCanvas);
    let seed = 2125;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const bitData = new Uint8Array([1, 0, 1, 0, 1, 0, 0, 1, 1]);
    const packed = encodeRasterSelectionMask(bitData, 3, 3, { x: 0, y: 0, width: 3, height: 3 })!;
    for (let i = 0; i < 180; i++) {
      const size = { width: 1 + Math.floor(random() * 18), height: 1 + Math.floor(random() * 18) };
      const selection: PaintSelectionSnapshot = {
        points: [],
        rasterMask: {
          ...packed,
          x: Math.floor(random() * 25) - 8 + (i % 3) * 0.25,
          y: Math.floor(random() * 25) - 8 + (i % 2) * 0.5,
        },
        featherRadius: [0, 0.5, 1, 3, 8][i % 5]!,
        antiAlias: i % 2 === 0,
        ...(i % 2 ? { maskAlgorithmVersion: 2 as const } : {}),
      };
      const expected = wholeAlpha(selection, size);
      const canvas = createSelectionMaskCanvas(selection, size) as unknown as MaskCanvas;
      const data = canvas.image!.data;
      expect(Array.from({ length: size.width * size.height }, (_, p) => data[p * 4 + 3])).toEqual(expected);
      for (let p = 0; p < data.length; p += 4) expect(Array.from(data.slice(p, p + 3))).toEqual([255, 255, 255]);
    }
  });

  it('uses only the reachable region and includes a seed outside the core that feathers inward', () => {
    vi.stubGlobal('OffscreenCanvas', MaskCanvas);
    const spy = vi.spyOn(coverage, 'regionalSelectionMask');
    const packed = encodeRasterSelectionMask(new Uint8Array([1]), 1, 1, { x: 0, y: 0, width: 1, height: 1 })!;
    const selection: PaintSelectionSnapshot = {
      points: [],
      rasterMask: { ...packed, x: -1, y: 12 },
      featherRadius: 4,
      antiAlias: false,
    };
    const size = { width: 100, height: 100 };
    const expected = wholeAlpha(selection, size);
    const canvas = createSelectionMaskCanvas(selection, size) as unknown as MaskCanvas;
    const region = spy.mock.results[0]?.value;
    expect(region).toBeTruthy();
    expect(region!.bounds.width * region!.bounds.height).toBeLessThan(400);
    expect(canvas.image!.data[12 * size.width * 4 + 3]).toBeGreaterThan(0);
    expect(Array.from({ length: size.width * size.height }, (_, p) => canvas.image!.data[p * 4 + 3])).toEqual(expected);
  });

  it('treats a region with no reach as transparent and preserves a large feather', () => {
    vi.stubGlobal('OffscreenCanvas', MaskCanvas);
    const spy = vi.spyOn(coverage, 'regionalSelectionMask');
    const packed = encodeRasterSelectionMask(new Uint8Array([1]), 1, 1, { x: 0, y: 0, width: 1, height: 1 })!;
    const outside: PaintSelectionSnapshot = {
      points: [],
      rasterMask: { ...packed, x: -300, y: 0 },
      featherRadius: 2,
      antiAlias: false,
    };
    const size = { width: 10, height: 10 };
    const empty = createSelectionMaskCanvas(outside, size) as unknown as MaskCanvas;
    expect(spy.mock.results[0]?.value).toBeNull();
    expect(Array.from({ length: 100 }, (_, p) => empty.image!.data[p * 4 + 3])).toEqual(Array(100).fill(0));

    const feathered = { ...outside, rasterMask: { ...packed, x: -1, y: 5 }, featherRadius: 250 };
    const expected = wholeAlpha(feathered, size);
    const canvas = createSelectionMaskCanvas(feathered, size) as unknown as MaskCanvas;
    expect(Array.from({ length: 100 }, (_, p) => canvas.image!.data[p * 4 + 3])).toEqual(expected);
  });
});
