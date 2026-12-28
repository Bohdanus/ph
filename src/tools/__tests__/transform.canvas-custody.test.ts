import { afterEach, expect, it, vi } from 'vitest';

import { installTrackedCanvas, TrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import { transform, type TransformToolArgs } from '../transform.ts';

const size = { width: 9, height: 7 };
const affine: TransformToolArgs = {
  toolName: 'transform',
  rotate: 0,
  mirrorH: false,
  mirrorV: false,
  skewX: 0,
  skewY: 0,
  trapezoid: 0,
  resizeX: 100,
  resizeY: 100,
};
const trapezoid = { ...affine, trapezoid: 25 };

function filledSource() {
  const bitmap = new OffscreenCanvas(size.width, size.height);
  const context = bitmap.getContext('2d')!;
  context.fillStyle = '#224466';
  context.fillRect(0, 0, size.width, size.height);
  return bitmap;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('retires the Trapezoid readback canvas before allocating the output and preserves its copied pixels', () => {
  const canvases = installTrackedCanvas();
  const bitmap = filledSource();
  const scratchAtOutputAllocation: string[] = [];
  class AllocationRecorder extends TrackedCanvas {
    constructor(width: number, height: number) {
      if (canvases.length === 2) scratchAtOutputAllocation.push(zeroings(canvases[1]!));
      super(width, height);
    }
  }
  vi.stubGlobal('OffscreenCanvas', AllocationRecorder);

  const [output] = transform({ size, bitmap })(trapezoid);

  expect(scratchAtOutputAllocation).toEqual(['1w/1h']);
  expect(zeroings(canvases[1]!)).toBe('1w/1h');
  expect(output).toBe(canvases[2]);
  expect(output).toMatchObject(size);
  expect(zeroings(canvases[2]!)).toBe('0w/0h');
  const middle = (3 * size.width + 4) * 4;
  expect(Array.from(canvases[2]!.ctx.pixels.slice(middle, middle + 4))).toEqual([34, 68, 102, 255]);
  expect(zeroings(canvases[0]!)).toBe('0w/0h');
});

it.each([
  { label: 'affine draw', args: affine, operation: 'drawImage', surface: 1 },
  { label: 'Trapezoid source read', args: trapezoid, operation: 'getImageData', surface: 1 },
  { label: 'Trapezoid output write', args: trapezoid, operation: 'putImageData', surface: 2 },
] as const)('retires only its owned surfaces after $label fails', ({ args, operation, surface }) => {
  const canvases = installTrackedCanvas();
  const bitmap = filledSource();
  const sourceBefore = canvases[0]!.ctx.pixels.slice();
  const primary = Symbol('forced transform failure');
  const getContext = TrackedCanvas.prototype.getContext;
  vi.spyOn(TrackedCanvas.prototype, 'getContext').mockImplementation(function (this: TrackedCanvas) {
    const context = getContext.call(this);
    if (this.index === surface) {
      vi.spyOn(context, operation).mockImplementationOnce(() => {
        throw primary;
      });
    }
    return context;
  });

  let thrown: unknown;
  try {
    transform({ size, bitmap })(args);
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toBe(primary);
  expect(canvases).toHaveLength(surface + 1);
  expect(canvases.slice(1).map(zeroings)).toEqual(Array<string>(surface).fill('1w/1h'));
  expect(zeroings(canvases[0]!)).toBe('0w/0h');
  expect(canvases[0]!.ctx.pixels).toEqual(sourceBefore);
});

it.each([
  { label: 'affine output', args: affine, surface: 1, message: 'A 2D canvas context is required for affine transform' },
  {
    label: 'Trapezoid source read',
    args: trapezoid,
    surface: 1,
    message: 'A 2D canvas context is required for transform readback',
  },
  {
    label: 'Trapezoid output',
    args: trapezoid,
    surface: 2,
    message: 'A 2D canvas context is required for trapezoid transform',
  },
] as const)(
  'names the missing 2D context of the $label and retires only its owned surfaces',
  ({ args, surface, message }) => {
    const canvases = installTrackedCanvas();
    const bitmap = filledSource();
    const sourceBefore = canvases[0]!.ctx.pixels.slice();
    const getContext = TrackedCanvas.prototype.getContext;
    vi.spyOn(TrackedCanvas.prototype, 'getContext').mockImplementation(function (this: TrackedCanvas) {
      return (this.index === surface ? null : getContext.call(this)) as ReturnType<typeof getContext>;
    });

    expect(() => transform({ size, bitmap })(args)).toThrow(message);

    expect(canvases).toHaveLength(surface + 1);
    expect(canvases.slice(1).map(zeroings)).toEqual(Array<string>(surface).fill('1w/1h'));
    expect(zeroings(canvases[0]!)).toBe('0w/0h');
    expect(canvases[0]!.ctx.pixels).toEqual(sourceBefore);
  }
);
