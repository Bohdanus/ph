import { afterEach, expect, it, vi } from 'vitest';

import { installTrackedCanvas, TrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';
import { blur } from '../blur.ts';
import { sharpen } from '../sharpen.ts';
import type { ProcessorToolParams } from '../toolProcessors.ts';

const size = { width: 9, height: 9 };
const stroke = { points: [{ x: 4, y: 4 }], size: 6, hardness: 100, strength: 100 };
const cases = [
  {
    label: 'legacy Blur',
    operation: 'filter',
    run: (params: ProcessorToolParams) => blur(params)({ toolName: 'blur', radius: 2 }),
  },
  {
    label: 'brush Blur',
    operation: 'getImageData',
    run: (params: ProcessorToolParams) => blur(params)({ toolName: 'blur', radius: 2, ...stroke }),
  },
  {
    label: 'legacy Sharpen',
    operation: 'putImageData',
    run: (params: ProcessorToolParams) => sharpen(params)({ toolName: 'sharpen', radius: 2, amount: 50 }),
  },
  {
    label: 'brush Sharpen',
    operation: 'getImageData',
    run: (params: ProcessorToolParams) => sharpen(params)({ toolName: 'sharpen', radius: 2, amount: 50, ...stroke }),
  },
] as const;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  overrideCanvasFilterSupport(null);
});

it.each(cases)('retires only the $label private output after $operation throws', ({ operation, run }) => {
  const canvases = installTrackedCanvas();
  overrideCanvasFilterSupport(true);
  const bitmap = new OffscreenCanvas(size.width, size.height);
  bitmap.getContext('2d')!.fillRect(0, 0, size.width, size.height);
  const original = canvases[0]!.ctx.pixels.slice();

  const primary = Symbol('forced output failure');
  const fail = () => {
    throw primary;
  };
  vi.spyOn(TrackedCanvas.prototype, 'getContext').mockImplementationOnce(function (this: TrackedCanvas) {
    if (operation === 'filter') {
      Object.defineProperty(this.ctx, 'filter', { set: fail });
    } else {
      vi.spyOn(this.ctx, operation).mockImplementationOnce(fail);
    }
    return this.ctx;
  });

  let thrown: unknown;
  try {
    run({ size, bitmap });
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBe(primary);
  expect(zeroings(canvases[1]!)).toBe('1w/1h');
  expect(bitmap).toMatchObject(size);
  expect(canvases[0]!.ctx.pixels).toEqual(original);

  const [result] = run({ size, bitmap });
  expect(result).toBe(canvases[2]);
  expect(result).toMatchObject(size);
  expect(zeroings(canvases[2]!)).toBe('0w/0h');
  expect(canvases[2]!.ctx.pixels[3]).toBe(255);
});
