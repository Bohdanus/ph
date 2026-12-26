import { afterEach, describe, expect, it, vi } from 'vitest';
import { readLayerImageData } from '../colorReplacement.ts';

/** A canvas that records its draws and the size it was left at. */
function stubCanvas(fault?: 'context' | 'draw' | 'read' | 'release') {
  const surfaces: Array<{ width: number; height: number }> = [];
  const draws: unknown[][] = [];
  const pixels = { width: 3, height: 2, data: new Uint8ClampedArray(24).fill(7) };
  class StubCanvas {
    #width: number;
    height: number;

    constructor(width: number, height: number) {
      this.#width = width;
      this.height = height;
      surfaces.push(this);
    }

    get width() {
      return this.#width;
    }

    set width(value: number) {
      if (fault === 'release') throw new Error('cannot resize');
      this.#width = value;
    }

    getContext() {
      if (fault === 'context') return null;
      return {
        drawImage: (...args: unknown[]) => {
          if (fault === 'draw') throw new Error('draw refused');
          draws.push(args);
        },
        getImageData: () => {
          if (fault === 'read') throw new Error('read refused');
          return pixels;
        },
      };
    }
  }
  vi.stubGlobal('OffscreenCanvas', StubCanvas);
  return { surfaces, draws, pixels };
}

const bitmap = { width: 6, height: 4 } as ImageBitmap;
const sizes = (surfaces: Array<{ width: number; height: number }>) => surfaces.map((s) => [s.width, s.height]);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('readLayerImageData scratch canvas', () => {
  it('gives the canvas back after a full read and after a region read, leaving the pixels and the source', () => {
    const { surfaces, draws, pixels } = stubCanvas();

    expect(readLayerImageData(bitmap, { width: 6, height: 4 })).toBe(pixels);
    expect(readLayerImageData(bitmap, { width: 6, height: 4 }, { x: 2, y: 1, width: 3, height: 2 })).toBe(pixels);

    expect(draws).toEqual([
      [bitmap, 0, 0, 6, 4],
      [bitmap, -2, -1, 6, 4],
    ]);
    expect(sizes(surfaces)).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect([bitmap.width, bitmap.height]).toEqual([6, 4]);
    expect([pixels.width, pixels.height, pixels.data[0]]).toEqual([3, 2, 7]);
  });

  it.each(['context', 'draw', 'read'] as const)('answers null and still gives it back when the %s fails', (fault) => {
    const { surfaces } = stubCanvas(fault);

    expect(readLayerImageData(bitmap, { width: 6, height: 4 })).toBeNull();
    expect(sizes(surfaces)).toEqual([[0, 0]]);
  });

  it('keeps the pixels it read when the canvas cannot be resized', () => {
    const { pixels } = stubCanvas('release');

    expect(readLayerImageData(bitmap, { width: 6, height: 4 })).toBe(pixels);
  });
});
