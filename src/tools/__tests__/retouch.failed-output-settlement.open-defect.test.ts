import { afterEach, describe, expect, it, vi } from 'vitest';

import { createPixelCanvasContext } from '../../test/setup.ts';
import { healingBrush } from '../healingBrush.ts';
import { patch } from '../patch.ts';
import { spotHealing } from '../spotHealing.ts';
import { toolProcessors } from '../toolProcessors.ts';

const size = { width: 4, height: 3 };

/** A private output whose platform silently ignores the processor's zero-size retirement request. */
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

const runProcessor = (name: 'patch' | 'healing-brush' | 'spot-healing') => {
  const bitmap = sourceBitmap();
  if (name === 'patch') {
    return patch({ size, bitmap })({
      sourceRect: { x: 0, y: 0, width: 2, height: 2 },
      donorPoint: { x: 2, y: 1 },
      diffusion: 0,
      toolName: 'patch',
    });
  }
  if (name === 'healing-brush') {
    return healingBrush({ size, bitmap })({
      size: 2,
      hardness: 100,
      opacity: 1,
      source: { x: 0, y: 0 },
      aligned: true,
      points: [{ x: 2, y: 1 }],
      toolName: 'healing-brush',
    });
  }
  return spotHealing({ size, bitmap })({
    size: 2,
    hardness: 100,
    opacity: 1,
    points: [{ x: 2, y: 1 }],
    toolName: 'spot-healing',
  });
};

afterEach(() => {
  IgnoredResetCanvas.instances = [];
  IgnoredResetCanvas.drawFailure = null;
  vi.unstubAllGlobals();
});

describe('retouch processors with failed private-output settlement', () => {
  it('covers the registered Patch, Healing Brush, and Spot Healing processors', () => {
    expect(toolProcessors.patch.imageProcessor).toBe(patch);
    expect(toolProcessors['healing-brush'].imageProcessor).toBe(healingBrush);
    expect(toolProcessors['spot-healing'].imageProcessor).toBe(spotHealing);
  });

  it.each(['patch', 'healing-brush', 'spot-healing'] as const)(
    '%s preserves its primary failure but leaves its ignored-reset output backing live',
    (name) => {
      const primary = new Error(`${name} draw failed`);
      IgnoredResetCanvas.drawFailure = primary;
      vi.stubGlobal('OffscreenCanvas', IgnoredResetCanvas as unknown as typeof OffscreenCanvas);

      let thrown: unknown;
      try {
        runProcessor(name);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBe(primary);
      expect(IgnoredResetCanvas.instances).toHaveLength(1);
      expect(IgnoredResetCanvas.instances[0]).toMatchObject({ width: size.width, height: size.height });
    }
  );
});
