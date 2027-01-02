import { afterEach, describe, expect, it, vi } from 'vitest';

import { createPixelCanvasContext } from '../../test/setup.ts';
import { gradient } from '../gradient.ts';
import { toolProcessors } from '../toolProcessors.ts';

const size = { width: 4, height: 3 };

/** A private Gradient output whose platform silently ignores zero-size retirement assignments. */
class IgnoredResetCanvas {
  static instances: IgnoredResetCanvas[] = [];
  static drawFailure: Error | null = null;

  #width: number;
  #height: number;
  readonly pixels: Uint8ClampedArray;
  readonly ctx: CanvasRenderingContext2D;

  constructor(width: number, height: number) {
    this.#width = Math.max(1, Math.ceil(width));
    this.#height = Math.max(1, Math.ceil(height));
    this.pixels = new Uint8ClampedArray(this.#width * this.#height * 4);
    this.ctx = createPixelCanvasContext(this);
    vi.mocked(this.ctx.drawImage).mockImplementation(() => {
      if (IgnoredResetCanvas.drawFailure) throw IgnoredResetCanvas.drawFailure;
    });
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

const sourceBitmap = () =>
  ({ width: size.width, height: size.height, close: vi.fn() }) as unknown as ImageBitmap;

afterEach(() => {
  IgnoredResetCanvas.instances = [];
  IgnoredResetCanvas.drawFailure = null;
  vi.unstubAllGlobals();
});

describe('Gradient with failed private-output settlement', () => {
  it('covers the registered Gradient processor', () => {
    expect(toolProcessors.gradient.imageProcessor).toBe(gradient);
  });

  it('preserves a draw failure while its ignored-reset private backing remains live', () => {
    const primary = new Error('Gradient draw failed');
    IgnoredResetCanvas.drawFailure = primary;
    vi.stubGlobal('OffscreenCanvas', IgnoredResetCanvas as unknown as typeof OffscreenCanvas);

    let thrown: unknown;
    try {
      gradient({ size, bitmap: sourceBitmap() })({
        type: 'linear',
        from: { x: 0, y: 0 },
        to: { x: 3, y: 2 },
        colorA: '#000000',
        colorB: '#ffffff',
        alpha: 1,
        toolName: 'gradient',
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(primary);
    expect(IgnoredResetCanvas.instances).toHaveLength(1);
    expect(IgnoredResetCanvas.instances[0]).toMatchObject({ width: size.width, height: size.height });
  });
});
