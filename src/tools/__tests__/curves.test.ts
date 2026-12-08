import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { curves, type CurvesToolArgs } from '../curves.ts';
import { IDENTITY_CURVES, buildCurvesLuts, type CurvesAdjustment } from '../../util/curves-adjust.ts';
import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import type { BitmapSource } from '../../contexts/general-types.ts';

const pixels = (...rgba: number[]) => new Uint8ClampedArray(rgba);

/** Same read-back canvas as `invert.test.ts`: only the first canvas, the output, gets a context. */
class PixelOffscreenCanvas {
  static seed = new Uint8ClampedArray();
  static instances: PixelOffscreenCanvas[] = [];

  buffer: Uint8ClampedArray;
  readonly ctx = {
    drawImage: vi.fn(),
    getImageData: vi.fn(() => ({ data: this.buffer.slice(), width: this.width, height: this.height })),
    putImageData: vi.fn((imageData: { data: Uint8ClampedArray }) => this.buffer.set(imageData.data)),
  };
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.buffer = PixelOffscreenCanvas.seed.slice();
    PixelOffscreenCanvas.instances.push(this);
  }

  getContext() {
    return PixelOffscreenCanvas.instances[0] === this ? this.ctx : null;
  }
}

const brighten: CurvesAdjustment = {
  ...IDENTITY_CURVES,
  rgb: [
    [0, 0],
    [0.5, 0.75],
    [1, 1],
  ],
};

describe('curves processor', () => {
  const size = { width: 2, height: 1 };
  const bitmap = createMockImageBitmap(size.width, size.height) as unknown as BitmapSource;
  const bufferOf = (result: unknown) => [...(result as PixelOffscreenCanvas).buffer];

  beforeEach(() => {
    PixelOffscreenCanvas.seed = pixels(10, 100, 200, 255, 128, 128, 128, 77);
    PixelOffscreenCanvas.instances = [];
    vi.stubGlobal('OffscreenCanvas', PixelOffscreenCanvas as unknown as typeof OffscreenCanvas);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps the whole layer through the baked tables and leaves alpha alone', () => {
    const [result] = curves({ size, bitmap })({ toolName: 'curves', curves: brighten } satisfies CurvesToolArgs);

    const luts = buildCurvesLuts(brighten);
    expect(bufferOf(result)).toEqual([
      luts.red[10],
      luts.green[100],
      luts.blue[200],
      255,
      luts.red[128],
      luts.green[128],
      luts.blue[128],
      77,
    ]);
    expect(luts.red[128]).toBeGreaterThan(128);
  });

  it('returns the unchanged layer and never reads pixels for identity curves', () => {
    const [result] = curves({ size, bitmap })({ toolName: 'curves', curves: IDENTITY_CURVES });

    expect(bufferOf(result)).toEqual([10, 100, 200, 255, 128, 128, 128, 77]);
    expect(PixelOffscreenCanvas.instances[0]!.ctx.getImageData).not.toHaveBeenCalled();
  });

  it('treats corrupt stored curves as the identity instead of throwing', () => {
    const corrupt = {
      toolName: 'curves',
      curves: { rgb: 'x', red: [[0, 'a']], green: null },
    } as unknown as CurvesToolArgs;

    const [result] = curves({ size, bitmap })(corrupt);

    expect(bufferOf(result)).toEqual([10, 100, 200, 255, 128, 128, 128, 77]);
  });

  it('clips the adjustment to the stored selection, read from the args alone', () => {
    const args: CurvesToolArgs = {
      toolName: 'curves',
      curves: brighten,
      selection: {
        points: [
          [
            { x: 0, y: 0 },
            { x: 1, y: 0 },
            { x: 1, y: 1 },
            { x: 0, y: 1 },
          ],
        ],
        featherRadius: 0,
        antiAlias: false,
      },
    };

    const [result] = curves({ size, bitmap })(args);

    const luts = buildCurvesLuts(brighten);
    expect(bufferOf(result)).toEqual([luts.red[10], luts.green[100], luts.blue[200], 255, 128, 128, 128, 77]);
  });

  it('returns an empty canvas when there is no source bitmap', () => {
    const [result] = curves({ size })({ toolName: 'curves', curves: brighten });

    expect(result).toBe(PixelOffscreenCanvas.instances[0]);
    expect(PixelOffscreenCanvas.instances[0]!.ctx.getImageData).not.toHaveBeenCalled();
  });
});
