import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  bitmapFrom,
  imageDataFrom,
  PixelOffscreenCanvas,
  readPixelSource,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { gradient, type GradientToolArgs } from '../gradient.ts';

const size = { width: 2, height: 1 };
const args: GradientToolArgs = {
  toolName: 'gradient',
  type: 'linear',
  from: { x: 0, y: 0 },
  to: { x: 1, y: 0 },
  colorA: '#102030',
  colorB: '#405060',
  alpha: 1,
};
const sourcePixels = [80, 90, 100, 255, 40, 50, 60, 255];

function fixture() {
  const bitmap = bitmapFrom(
    imageDataFrom(2, 1, [
      [0, 0, 80, 90, 100],
      [1, 0, 40, 50, 60],
    ])
  );
  const output = new PixelOffscreenCanvas(size.width, size.height);
  const allocate = vi.fn(function () {
    return output;
  });
  vi.stubGlobal('OffscreenCanvas', allocate);
  const run = gradient({ bitmap, size });
  return { bitmap, output, allocate, run };
}

function expectSourceIntact(bitmap: ImageBitmap) {
  expect(bitmap).toMatchObject(size);
  expect(Array.from(readPixelSource(bitmap)!.data)).toEqual(sourcePixels);
}

function captureFailure(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('Expected the Gradient processor to fail');
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Gradient output custody', () => {
  it.each(['context', 'drawImage', 'getImageData', 'putImageData'] as const)(
    'retires the unpublished result and preserves the %s fault',
    (phase) => {
      const { bitmap, output, allocate, run } = fixture();
      const fault = new Error(phase);
      const fail = () => {
        throw fault;
      };
      if (phase === 'context') vi.spyOn(output, 'getContext').mockImplementation(fail);
      else vi.spyOn(output.ctx, phase).mockImplementation(fail);

      expect(captureFailure(() => run(args))).toBe(fault);
      expect(allocate).toHaveBeenCalledExactlyOnceWith(2, 1);
      expect(output).toMatchObject({ width: 0, height: 0 });
      expectSourceIntact(bitmap);
    }
  );

  it('retires the result when no 2D context is available', () => {
    const { bitmap, output, run } = fixture();
    vi.spyOn(output, 'getContext').mockReturnValue(null as unknown as ReturnType<typeof output.getContext>);

    expect(captureFailure(() => run(args))).toBeInstanceOf(TypeError);
    expect(output).toMatchObject({ width: 0, height: 0 });
    expectSourceIntact(bitmap);
  });

  it('attempts the other axis even if one reset fails and keeps the original fault', () => {
    const { bitmap, output, run } = fixture();
    const fault = new Error('draw failed');
    const refuseWidth = vi.fn(() => {
      throw new Error('width reset failed');
    });
    Object.defineProperty(output, 'width', { get: () => size.width, set: refuseWidth });
    vi.spyOn(output.ctx, 'drawImage').mockImplementation(() => {
      throw fault;
    });

    expect(captureFailure(() => run(args))).toBe(fault);
    expect(refuseWidth).toHaveBeenCalledExactlyOnceWith(0);
    expect(output).toMatchObject({ width: 2, height: 0 });
    expectSourceIntact(bitmap);
  });

  it.each([
    { name: 'painted', to: args.to, pixels: [16, 32, 48, 255, 64, 80, 96, 255] },
    { name: 'zero-length', to: args.from, pixels: sourcePixels },
  ])('returns a live, independent $name result', ({ to, pixels }) => {
    const { bitmap, output, run } = fixture();
    const [result] = run({ ...args, to });

    expect(result).toBe(output);
    expect(result).not.toBe(bitmap);
    expect(result).toMatchObject(size);
    expect(Array.from(readPixelSource(result)!.data)).toEqual(pixels);
    expectSourceIntact(bitmap);
  });
});
