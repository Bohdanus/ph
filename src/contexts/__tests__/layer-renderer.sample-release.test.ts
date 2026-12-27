import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeDocumentSample } from '../layer-renderer.ts';
import type { Layer } from '../layer-types.ts';
import { PixelContext } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  installTrackedCanvas,
  releasedAfterLastUse,
  usesAfterRelease,
  zeroings,
} from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * `composeDocumentSample` hands its canvas to the caller on success and keeps it from nobody on failure, so the
 * failure path has to give it back itself: once, with the error that ended the composite, and only for an error that
 * ends it (a layer the presentation skips leaves the composite as it is).
 */

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const FRAME = { x: 0, y: 0, width: 4, height: 3 };

const layerOf = (id: string, colour: number[], overrides: Partial<Layer> = {}): Layer => {
  const pixels = new Uint8ClampedArray(4 * 3 * 4);
  for (let index = 0; index < 12; index++) pixels.set(colour, index * 4);
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: { width: 4, height: 3, pixels } as unknown as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width: 4, height: 3 },
    presentationBounds: null,
    operations: [],
    ...overrides,
  };
};

const unrenderableFilter: Layer['operations'] = [
  { id: 'filter', kind: 'filter', args: { toolName: 'blur', radius: 'not a number' }, enabled: true } as never,
];

describe('composeDocumentSample gives its canvas back when it fails', () => {
  it('after a layer draw throws: once, after its last use, and the thrown error is the one that ended it', () => {
    const canvases = installTrackedCanvas();
    vi.spyOn(PixelContext.prototype, 'drawImage').mockImplementation(() => {
      throw new Error('draw refused');
    });

    expect(() => composeDocumentSample([layerOf('a', [10, 20, 30, 255])], FRAME)).toThrow('draw refused');

    expect(canvases).toHaveLength(1);
    expect(canvases.map(zeroings)).toEqual(['1w/1h']);
    expect(releasedAfterLastUse(canvases[0])).toBe(true);
    expect(usesAfterRelease(canvases)).toEqual([]);
  });

  it('keeps the composite, and the layers drawn on either side of it, when a layer is unrenderable', () => {
    const canvases = installTrackedCanvas();
    const layers = [
      layerOf('below', [10, 20, 30, 255]),
      layerOf('skipped', [200, 0, 0, 255], { operations: unrenderableFilter }),
      layerOf('above', [40, 50, 60, 255], { pos: { x: 0, y: 0, width: 2, height: 3 } }),
    ];

    const sample = composeDocumentSample(layers, FRAME);

    expect(sample).not.toBeNull();
    expect(canvases.map(zeroings)).toEqual(['0w/0h']);
    expect([sample!.bitmap.width, sample!.bitmap.height]).toEqual([4, 3]);
    const pixels = Array.from(canvases[0].ctx.pixels);
    expect(pixels.slice(0, 4)).toEqual([40, 50, 60, 255]);
    expect(pixels.slice(12, 16)).toEqual([10, 20, 30, 255]);
    expect(usesAfterRelease(canvases)).toEqual([]);
  });

  it('hands the composite of a successful sample to its caller still holding its picture', () => {
    const canvases = installTrackedCanvas();

    const sample = composeDocumentSample([layerOf('a', [10, 20, 30, 255])], FRAME);

    expect(sample!.bitmap).toBe(canvases[0]);
    expect(canvases.map(zeroings)).toEqual(['0w/0h']);
    expect(canvases[0].released).toBe(false);
    expect(Array.from(canvases[0].ctx.pixels.slice(0, 4))).toEqual([10, 20, 30, 255]);
  });
});
