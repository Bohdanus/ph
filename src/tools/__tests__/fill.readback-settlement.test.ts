/**
 * PEWORK-2388: a Fill surface that will not reset stays owed to the page, and nothing more is allocated beside it.
 *
 * Fails if: the fill goes on to another readback or returns a canvas after a readback stayed allocated; the failure of a
 * read is replaced; or an output that is given back is forgotten when its reset does not take.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { magicEraseIfChanged, magicEraser, paintBucket, type FillToolArgs } from '../fill.ts';
import { faults, RefusingPixelCanvas, resetFaults } from '../../__tests__/fixtures/refusingPixelCanvas.ts';
import { PixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import { pageView } from '../../contexts/open-physical-scope.ts';
import { OwnedRasterScratchRetirementError } from '../../contexts/owned-raster-scratch.ts';

const SIZE = { width: 4, height: 3 };
const RESULT = 0;
const FIRST_READ = 1;
const SECOND_READ = 2;

type Side = 'width' | 'height';

/** Canvases, by the order they are made in, whose `side` silently keeps its size when asked for zero. */
let ignored: Set<string>;

class StubbornCanvas extends RefusingPixelCanvas {
  constructor(width: number, height: number) {
    super(width, height);
    for (const side of ['width', 'height'] as const) {
      const real = Object.getOwnPropertyDescriptor(this, side)!;
      Object.defineProperty(this, side, {
        configurable: true,
        get: real.get,
        set: (value: number) => {
          if (value === 0 && ignored.has(`${this.index}:${side}`)) return;
          real.set!.call(this, value);
        },
      });
    }
  }
}

const pixels = () => {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  data.set([255, 0, 0, 255], 0);
  return data;
};

const source = () => ({ ...SIZE, pixels: pixels() }) as unknown as ImageBitmap;

const args = (overrides: Partial<FillToolArgs> = {}): FillToolArgs => ({
  toolName: 'paint-bucket',
  color: '#00ff00',
  tolerance: 32,
  contiguous: true,
  alpha: 1,
  pos: { x: 0, y: 0 },
  ...overrides,
});

const documentSample = () => {
  const bitmap = new PixelOffscreenCanvas(SIZE.width, SIZE.height);
  bitmap.ctx.pixels.set(pixels());
  return { bitmap: bitmap as unknown as OffscreenCanvas, x: 0, y: 0 };
};

type Fault = 'ignored' | 'thrown';
const refuse = (index: number, side: Side, fault: Fault) => {
  if (fault === 'ignored') ignored.add(`${index}:${side}`);
  else faults[side === 'width' ? 'widthResetRefused' : 'heightResetRefused'].add(index);
};
/** Lets every canvas reset again and gives back what is owed. */
const settle = () => {
  resetFaults();
  ignored.clear();
  return !pageView().retryUnsettledMemory();
};
const sizeOf = (canvas: RefusingPixelCanvas) => [canvas.width, canvas.height];

beforeEach(() => {
  ignored = new Set();
  resetFaults();
  vi.stubGlobal('OffscreenCanvas', StubbornCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  // Owed memory outlives a test unless it is given back.
  expect(settle()).toBe(true);
  vi.unstubAllGlobals();
});

const CASES = (['width', 'height'] as const).flatMap((side) =>
  (['ignored', 'thrown'] as const).map((fault) => [side, fault] as const)
);

const processors = [
  ['paint bucket', paintBucket, args()],
  ['magic eraser', magicEraser, args({ toolName: 'magic-eraser' })],
] as const;

describe.each(processors)('%s with a readback that will not reset (PEWORK-2388)', (_name, processor, fill) => {
  it.each(CASES)('refuses when the %s reset is %s, and owes only that surface', (side, fault) => {
    refuse(FIRST_READ, side, fault);
    const bitmap = source();

    expect(() => processor({ size: SIZE, bitmap })(fill)).toThrow(OwnedRasterScratchRetirementError);

    const [result, read] = RefusingPixelCanvas.made;
    expect(RefusingPixelCanvas.made).toHaveLength(2);
    expect(sizeOf(result)).toEqual([0, 0]);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(pageView().holdHeavy('next')).toBeNull();
    expect([bitmap.width, bitmap.height]).toEqual([SIZE.width, SIZE.height]);

    expect(settle()).toBe(true);
    expect(sizeOf(read)).toEqual([0, 0]);
    expect(() => processor({ size: SIZE, bitmap })(fill)).not.toThrow();
  });

  it('keeps the failure of the read when the surface it failed on will not reset', () => {
    const primary = new Error('readback draw failed');
    faults.drawRefused.set(FIRST_READ, primary);
    refuse(FIRST_READ, 'width', 'thrown');

    expect(() => processor({ size: SIZE, bitmap: source() })(fill)).toThrow(primary);
    expect(pageView().hasUnsettledMemory()).toBe(true);
  });

  it.each(CASES)('owes the output of a failed fill when its %s reset is %s', (side, fault) => {
    const primary = new Error('readback draw failed');
    faults.drawRefused.set(FIRST_READ, primary);
    refuse(RESULT, side, fault);

    expect(() => processor({ size: SIZE, bitmap: source() })(fill)).toThrow(primary);

    const [result] = RefusingPixelCanvas.made;
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(settle()).toBe(true);
    expect(sizeOf(result)).toEqual([0, 0]);
  });
});

describe('All Layers with a readback that will not reset (PEWORK-2388)', () => {
  const run = () =>
    paintBucket({ size: SIZE, bitmap: source(), documentSample: documentSample() })(
      args({ sampleAllLayers: true, layerBounds: { x: 0, y: 0, ...SIZE } })
    );

  it.each(CASES)('starts no layer readback when the composite one has its %s reset %s', (side, fault) => {
    refuse(FIRST_READ, side, fault);

    expect(run).toThrow(OwnedRasterScratchRetirementError);

    expect(RefusingPixelCanvas.made).toHaveLength(2);
  });

  it.each(CASES)('paints nothing when the layer readback has its %s reset %s', (side, fault) => {
    refuse(SECOND_READ, side, fault);

    expect(run).toThrow(OwnedRasterScratchRetirementError);

    expect(RefusingPixelCanvas.made).toHaveLength(3);
    expect(sizeOf(RefusingPixelCanvas.made[RESULT])).toEqual([0, 0]);
  });
});

it.each(CASES)('owes the unchanged Background copy when its %s reset is %s', (side, fault) => {
  refuse(RESULT, side, fault);

  expect(magicEraseIfChanged({ size: SIZE, bitmap: source() }, args({ pos: { x: 99, y: 99 } }))).toBeNull();

  expect(pageView().hasUnsettledMemory()).toBe(true);
});
