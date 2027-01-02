import { afterEach, describe, expect, it, vi } from 'vitest';

import { createPixelCanvasContext } from '../../test/setup.ts';
import { cloneStamp } from '../cloneStamp.ts';
import { toolProcessors } from '../toolProcessors.ts';

const size = { width: 4, height: 3 };

type MockCtx = CanvasRenderingContext2D;

class IgnoredResetCanvas {
  static instances: IgnoredResetCanvas[] = [];
  static drawFailure: { index: number; error: Error } | null = null;

  readonly index: number;
  #width: number;
  #height: number;
  readonly pixels: Uint8ClampedArray;
  readonly ctx: MockCtx;

  constructor(width: number, height: number) {
    this.index = IgnoredResetCanvas.instances.length;
    this.#width = Math.max(1, Math.ceil(width));
    this.#height = Math.max(1, Math.ceil(height));
    this.pixels = new Uint8ClampedArray(this.#width * this.#height * 4);
    this.ctx = createPixelCanvasContext(this);
    vi.mocked(this.ctx.drawImage).mockImplementation(((source: unknown) => {
      const failure = IgnoredResetCanvas.drawFailure;
      if (failure?.index === this.index) throw failure.error;
      const drawn = source as { pixels?: Uint8ClampedArray };
      if (drawn?.pixels) this.pixels.set(drawn.pixels.subarray(0, this.pixels.length));
    }) as unknown as MockCtx['drawImage']);
    vi.mocked(this.ctx.getImageData).mockImplementation(
      () =>
        ({
          data: this.pixels.slice(),
          width: this.width,
          height: this.height,
          colorSpace: 'srgb',
        }) as ImageData
    );
    vi.mocked(this.ctx.putImageData).mockImplementation(((image: ImageData, x: number, y: number) => {
      for (let row = 0; row < image.height; row += 1) {
        const from = row * image.width * 4;
        const to = (y + row) * this.width * 4 + x * 4;
        this.pixels.set(image.data.subarray(from, from + image.width * 4), to);
      }
    }) as unknown as MockCtx['putImageData']);
    IgnoredResetCanvas.instances.push(this);
  }

  get width() {
    return this.#width;
  }

  set width(value: number) {
    if (value !== 0) this.#width = value;
  }

  get height() {
    return this.#height;
  }

  set height(value: number) {
    if (value !== 0) this.#height = value;
  }

  getContext() {
    return this.ctx;
  }
}

const bitmap = (colour: [number, number, number, number]) => {
  const pixels = new Uint8ClampedArray(size.width * size.height * 4);
  for (let index = 0; index < pixels.length; index += 4) pixels.set(colour, index);
  return { width: size.width, height: size.height, pixels, close: vi.fn() } as unknown as ImageBitmap;
};

const args = {
  size: 2,
  hardness: 100,
  alpha: 100,
  source: { x: 0, y: 0 },
  aligned: true,
  flow: 100,
  points: [{ x: 2, y: 1 }],
  toolName: 'clone-stamp' as const,
  sample: 'all-layers' as const,
  layerBounds: { x: 0, y: 0, width: size.width, height: size.height },
};

const run = (readback: { pixels?: ImageData } = {}) => {
  const sample = { bitmap: bitmap([240, 20, 10, 255]), x: 0, y: 0 };
  return cloneStamp({
    bitmap: bitmap([10, 20, 30, 255]),
    size,
    documentSample: sample,
    documentReadback: readback,
  })(args);
};

afterEach(() => {
  IgnoredResetCanvas.instances = [];
  IgnoredResetCanvas.drawFailure = null;
  vi.unstubAllGlobals();
});

describe('Clone Stamp composite readback with failed settlement', () => {
  it('covers the registered Clone Stamp processor', () => {
    expect(toolProcessors['clone-stamp'].imageProcessor).toBe(cloneStamp);
  });

  it('returns a flow stroke after composite readback reset is ignored', () => {
    vi.stubGlobal('OffscreenCanvas', IgnoredResetCanvas as unknown as typeof OffscreenCanvas);
    const readback: { pixels?: ImageData } = {};

    const [output] = run(readback);

    expect(output).toBe(IgnoredResetCanvas.instances[0]);
    expect(readback.pixels?.data).toHaveLength(size.width * size.height * 4);
    expect(IgnoredResetCanvas.instances).toHaveLength(2);
    expect(IgnoredResetCanvas.instances.map((canvas) => [canvas.width, canvas.height])).toEqual([
      [size.width, size.height],
      [size.width, size.height],
    ]);
  });

  it('keeps the original composite draw error while both failed surfaces remain live', () => {
    vi.stubGlobal('OffscreenCanvas', IgnoredResetCanvas as unknown as typeof OffscreenCanvas);
    const primary = new Error('Clone Stamp composite draw failed');
    IgnoredResetCanvas.drawFailure = { index: 1, error: primary };

    let thrown: unknown;
    try {
      run();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(primary);
    expect(IgnoredResetCanvas.instances).toHaveLength(2);
    expect(IgnoredResetCanvas.instances.map((canvas) => [canvas.width, canvas.height])).toEqual([
      [size.width, size.height],
      [size.width, size.height],
    ]);
  });
});
