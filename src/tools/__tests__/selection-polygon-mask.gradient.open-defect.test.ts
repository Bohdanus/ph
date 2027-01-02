import { afterEach, describe, expect, it, vi } from 'vitest';

import { gradient } from '../gradient.ts';
import { toolProcessors } from '../toolProcessors.ts';
import { type SelectionProcessorSnapshot } from '../../util/selection.ts';

const size = { width: 8, height: 8 };

type PixelContext = {
  drawImage: (source: { pixels: Uint8ClampedArray }) => void;
  getImageData: () => ImageData;
  putImageData: (image: ImageData) => void;
};

/** The output is pixel-capable; polygon-mask surfaces receive no context to exercise CPU fallback. */
class IgnoredResetSelectionCanvas {
  static instances: IgnoredResetSelectionCanvas[] = [];

  #width: number;
  #height: number;
  readonly pixels: Uint8ClampedArray;
  readonly ctx: PixelContext | null;

  constructor(width: number, height: number) {
    this.#width = Math.max(1, Math.ceil(width));
    this.#height = Math.max(1, Math.ceil(height));
    this.pixels = new Uint8ClampedArray(this.#width * this.#height * 4);
    this.ctx =
      IgnoredResetSelectionCanvas.instances.length === 0
        ? {
            drawImage: (source) => this.pixels.set(source.pixels.subarray(0, this.pixels.length)),
            getImageData: () =>
              ({
                data: this.pixels.slice(),
                width: this.width,
                height: this.height,
                colorSpace: 'srgb',
              }) as ImageData,
            putImageData: (image) => this.pixels.set(image.data.subarray(0, this.pixels.length)),
          }
        : null;
    IgnoredResetSelectionCanvas.instances.push(this);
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

const selection: SelectionProcessorSnapshot = {
  points: [
    [
      { x: 2, y: 2 },
      { x: 6, y: 2 },
      { x: 6, y: 6 },
      { x: 2, y: 6 },
    ],
  ],
  featherRadius: 0,
  antiAlias: false,
};

const source = () => {
  const pixels = new Uint8ClampedArray(size.width * size.height * 4);
  for (let index = 0; index < pixels.length; index += 4) pixels.set([30, 50, 70, 255], index);
  return { width: size.width, height: size.height, pixels, close: vi.fn() } as unknown as ImageBitmap;
};

afterEach(() => {
  IgnoredResetSelectionCanvas.instances = [];
  vi.unstubAllGlobals();
});

describe('Gradient polygon-mask CPU fallback with failed surface settlement', () => {
  it('covers the registered Gradient processor', () => {
    expect(toolProcessors.gradient.imageProcessor).toBe(gradient);
  });

  it('finishes a selected gradient after the private mask surface reset is ignored', () => {
    vi.stubGlobal(
      'OffscreenCanvas',
      IgnoredResetSelectionCanvas as unknown as typeof OffscreenCanvas
    );

    const [output] = gradient({ bitmap: source(), size })({
      type: 'linear',
      from: { x: 0, y: 0 },
      to: { x: 7, y: 7 },
      colorA: '#ff0000',
      colorB: '#0000ff',
      alpha: 1,
      selection,
      toolName: 'gradient',
    });

    expect(output).toBe(IgnoredResetSelectionCanvas.instances[0]);
    expect(IgnoredResetSelectionCanvas.instances).toHaveLength(2);
    expect(IgnoredResetSelectionCanvas.instances[1].getContext('2d')).toBeNull();
    expect(IgnoredResetSelectionCanvas.instances[1].width).toBeGreaterThan(0);
    expect(IgnoredResetSelectionCanvas.instances[1].height).toBeGreaterThan(0);
  });
});
