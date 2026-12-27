import { afterEach, expect, it, vi } from 'vitest';

import { installTrackedCanvas, TrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import { burn, dodge } from '../dodgeBurn.ts';
import { sponge } from '../sponge.ts';
import type { ProcessorToolParams } from '../toolProcessors.ts';

const size = { width: 9, height: 9 };
const stroke = { points: [{ x: 4, y: 4 }], size: 6, hardness: 100 };

const cases = [
  {
    name: 'Dodge',
    run: (params: ProcessorToolParams) =>
      dodge(params)({ ...stroke, toolName: 'dodge', range: 'midtones', exposure: 100 }),
    pixel: [255, 255, 255, 255],
  },
  {
    name: 'Burn',
    run: (params: ProcessorToolParams) =>
      burn(params)({ ...stroke, toolName: 'burn', range: 'midtones', exposure: 100 }),
    pixel: [0, 0, 0, 255],
  },
  {
    name: 'Sponge',
    run: (params: ProcessorToolParams) =>
      sponge(params)({ ...stroke, toolName: 'sponge', mode: 'desaturate', flow: 100, vibrance: false }),
    pixel: [128, 128, 128, 255],
  },
];

const stages = ['getContext', 'drawImage', 'getImageData', 'putImageData'] as const;

const makeSource = () => {
  const canvas = new TrackedCanvas(size.width, size.height);
  const ctx = canvas.getContext();
  ctx.fillStyle = '#5a87aa';
  ctx.fillRect(0, 0, size.width, size.height);
  return canvas;
};

const readCenter = (canvas: TrackedCanvas) => [...canvas.getContext().getImageData(4, 4, 1, 1).data];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

for (const { name, run, pixel } of cases) {
  it.each(stages)(`${name} releases its unpublished output when %s throws`, (stage) => {
    const canvases = installTrackedCanvas();
    const source = makeSource();
    const originalGetContext = TrackedCanvas.prototype.getContext;
    const failure = new Error(`${stage} failed`);
    vi.spyOn(TrackedCanvas.prototype, 'getContext').mockImplementationOnce(function (this: TrackedCanvas) {
      if (stage === 'getContext') throw failure;
      const ctx = originalGetContext.call(this);
      vi.spyOn(ctx, stage).mockImplementationOnce(() => {
        throw failure;
      });
      return ctx;
    });

    expect(() => run({ bitmap: source as unknown as OffscreenCanvas, size })).toThrow(failure);
    expect(canvases).toHaveLength(2);
    expect(zeroings(canvases[1]!)).toBe('1w/1h');
    expect(zeroings(source)).toBe('0w/0h');
    expect(readCenter(source)).toEqual([90, 135, 170, 255]);
  });

  it(`${name} preserves the returned raster and the borrowed source`, () => {
    const canvases = installTrackedCanvas();
    const source = makeSource();
    const [result] = run({ bitmap: source as unknown as OffscreenCanvas, size });
    const output = canvases[1]!;
    expect(result).toBe(output);
    expect(zeroings(output)).toBe('0w/0h');
    expect(readCenter(output)).toEqual(pixel);
    expect(readCenter(source)).toEqual([90, 135, 170, 255]);
  });
}
