import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAllLayersFillMask, magicEraseIfChanged, magicEraser, paintBucket, type FillToolArgs } from '../fill.ts';
import { faults, RefusingPixelCanvas, resetFaults } from '../../__tests__/fixtures/refusingPixelCanvas.ts';
import { PixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

/**
 * PEWORK-1542: the Fill and Magic Eraser read the layer back through a scratch canvas and give it back when they are
 * done. A browser may refuse that release; it must never replace the pixels the tool is returning, nor the failure it
 * is reporting, and it must never reach a canvas somebody else still holds (the returned layer canvas, a sample the
 * caller owns). The canvases are numbered in the order the code makes them: the processor's own result first, then the
 * readback scratch.
 */

const SIZE = { width: 4, height: 4 };
const RESULT = 0;
const READBACK = 1;

const pixels = () => {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  for (const [x, y] of [
    [0, 0],
    [1, 0],
    [0, 1],
    [3, 3],
  ]) {
    data.set([255, 0, 0, 255], (y * SIZE.width + x) * 4);
  }
  return data;
};

const sourceBitmap = () => ({ width: SIZE.width, height: SIZE.height, pixels: pixels() }) as unknown as ImageBitmap;

const args = (overrides: Partial<FillToolArgs> = {}): FillToolArgs => ({
  toolName: 'paint-bucket',
  color: '#00ff00',
  tolerance: 32,
  contiguous: true,
  alpha: 1,
  pos: { x: 0, y: 0 },
  ...overrides,
});

const resultBytes = (processor: typeof paintBucket | typeof magicEraser, fill: FillToolArgs) => {
  const [canvas] = processor({ size: SIZE, bitmap: sourceBitmap() })(fill) as unknown as [RefusingPixelCanvas];
  return Array.from(canvas.ctx.pixels);
};

beforeEach(() => {
  resetFaults();
  vi.stubGlobal('OffscreenCanvas', RefusingPixelCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
  ['paint bucket', paintBucket, args()],
  ['magic eraser', magicEraser, args({ toolName: 'magic-eraser' })],
] as const)('%s readback scratch (PEWORK-1542)', (_name, processor, fill) => {
  it('control: the readback canvas is given back and the layer canvas it returns is not', () => {
    const [canvas] = processor({ size: SIZE, bitmap: sourceBitmap() })(fill) as unknown as [RefusingPixelCanvas];

    expect(RefusingPixelCanvas.made).toHaveLength(2);
    expect(RefusingPixelCanvas.made[READBACK].widthWrites).toEqual([0]);
    expect(RefusingPixelCanvas.made[READBACK].heightWrites).toEqual([0]);
    expect(canvas).toBe(RefusingPixelCanvas.made[RESULT]);
    expect(canvas.wasReset).toBe(false);
  });

  it('a refused width reset leaves the returned pixels exactly as without the refusal, and still tries the height', () => {
    const expected = resultBytes(processor, fill);
    resetFaults();
    faults.widthResetRefused.add(READBACK);

    const actual = resultBytes(processor, fill);

    expect(actual).toEqual(expected);
    expect(RefusingPixelCanvas.made[READBACK].widthWrites).toEqual([0]);
    expect(RefusingPixelCanvas.made[READBACK].heightWrites).toEqual([0]);
  });

  it('a refused height reset leaves the returned pixels exactly as without the refusal', () => {
    const expected = resultBytes(processor, fill);
    resetFaults();
    faults.heightResetRefused.add(READBACK);

    expect(resultBytes(processor, fill)).toEqual(expected);
    expect(RefusingPixelCanvas.made[READBACK].widthWrites).toEqual([0]);
    expect(RefusingPixelCanvas.made[READBACK].heightWrites).toEqual([0]);
  });

  it('both resets refused: the fill still returns, and the layer canvas it returns is untouched', () => {
    const expected = resultBytes(processor, fill);
    resetFaults();
    faults.refuseEveryReset = true;

    expect(resultBytes(processor, fill)).toEqual(expected);
    expect(RefusingPixelCanvas.made[RESULT].wasReset).toBe(false);
  });

  it('a draw that fails reports its own error even when both resets are refused, and the readback is still released', () => {
    const primary = new Error('readback draw failed');
    faults.drawRefused.set(READBACK, primary);
    faults.refuseEveryReset = true;

    let thrown: unknown;
    try {
      processor({ size: SIZE, bitmap: sourceBitmap() })(fill);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(primary);
    expect(RefusingPixelCanvas.made[READBACK].widthWrites).toEqual([0]);
    expect(RefusingPixelCanvas.made[READBACK].heightWrites).toEqual([0]);
  });

  it('a missing 2D context on the readback reports its own failure and still releases the scratch', () => {
    faults.noContext.add(READBACK);
    faults.refuseEveryReset = true;

    expect(() => processor({ size: SIZE, bitmap: sourceBitmap() })(fill)).toThrow(TypeError);
    expect(RefusingPixelCanvas.made[READBACK].widthWrites).toEqual([0]);
    expect(RefusingPixelCanvas.made[READBACK].heightWrites).toEqual([0]);
  });
});

describe('All Layers sample (PEWORK-1542)', () => {
  const sample = () => {
    const bitmap = new PixelOffscreenCanvas(SIZE.width, SIZE.height);
    bitmap.ctx.pixels.set(pixels());
    return { bitmap: bitmap as unknown as OffscreenCanvas, x: 0, y: 0 };
  };

  it('reads the borrowed sample without ever resetting it, and gives back only its own scratch', () => {
    const borrowed = sample();
    const writes: string[] = [];
    Object.defineProperty(borrowed.bitmap, 'width', {
      configurable: true,
      get: () => SIZE.width,
      set: () => writes.push('width'),
    });
    Object.defineProperty(borrowed.bitmap, 'height', {
      configurable: true,
      get: () => SIZE.height,
      set: () => writes.push('height'),
    });

    const match = createAllLayersFillMask(borrowed, { x: 0, y: 0, ...SIZE }, SIZE, {
      pos: { x: 0, y: 0 },
      tolerance: 32,
      contiguous: true,
    });

    expect(match).not.toBeNull();
    expect(writes).toEqual([]);
    expect(RefusingPixelCanvas.made).toHaveLength(1);
    expect(RefusingPixelCanvas.made[0].widthWrites).toEqual([0]);
    expect(RefusingPixelCanvas.made[0].heightWrites).toEqual([0]);
  });

  it('answers the same match when the scratch release is refused', () => {
    const options = { pos: { x: 0, y: 0 }, tolerance: 32, contiguous: true };
    const expected = createAllLayersFillMask(sample(), { x: 0, y: 0, ...SIZE }, SIZE, options);
    resetFaults();
    faults.refuseEveryReset = true;

    const actual = createAllLayersFillMask(sample(), { x: 0, y: 0, ...SIZE }, SIZE, options);

    expect(expected).not.toBeNull();
    expect(actual).toEqual(expected);
  });
});

// PEWORK-1742 (PEMSG-8173): the layer-sized result belongs to the processor until it is returned.
describe.each([
  ['paint bucket', paintBucket, args()],
  ['magic eraser', magicEraser, args({ toolName: 'magic-eraser' })],
  [
    'magic eraser on a Background',
    (params: Parameters<typeof magicEraseIfChanged>[0]) => (fill: FillToolArgs) => [magicEraseIfChanged(params, fill)],
    args({ toolName: 'magic-eraser' }),
  ],
] as const)('%s result canvas when the fill fails', (_name, processor, fill) => {
  const run = (overrides: Partial<FillToolArgs> = {}, extra: object = {}) => {
    const source = sourceBitmap();
    let thrown: unknown;
    try {
      processor({ size: SIZE, bitmap: source, ...extra })({ ...fill, ...overrides });
    } catch (error) {
      thrown = error;
    }
    expect([source.width, source.height]).toEqual([SIZE.width, SIZE.height]);
    return thrown;
  };
  const released = () => {
    const result = RefusingPixelCanvas.made[RESULT];
    return [result.width, result.height];
  };

  it('is given back when reading the layer fails, with the failure unchanged', () => {
    const primary = new Error('readback draw failed');
    faults.drawRefused.set(READBACK, primary);

    expect(run()).toBe(primary);
    expect(released()).toEqual([0, 0]);
  });

  it('is given back when writing the pixels fails, even if the release of another side is refused', () => {
    const primary = new Error('the write failed');
    class RefusingWrite extends RefusingPixelCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        if (this.index === RESULT) {
          this.ctx.putImageData = () => {
            throw primary;
          };
        }
      }
    }
    vi.stubGlobal('OffscreenCanvas', RefusingWrite as unknown as typeof OffscreenCanvas);
    faults.widthResetRefused.add(RESULT);

    expect(run()).toBe(primary);
    expect(RefusingPixelCanvas.made[RESULT].heightWrites).toEqual([0]);
  });

  it('is given back when drawing the unmatched layer back fails', () => {
    const primary = new Error('the draw failed');
    faults.drawRefused.set(RESULT, primary);

    // A seed outside the layer matches nothing, so the layer is drawn back as it was.
    expect(run({ pos: { x: 99, y: 99 } })).toBe(primary);
    expect(released()).toEqual([0, 0]);
  });

  it('is given back, and says why, when it has no 2D context', () => {
    faults.noContext.add(RESULT);

    expect(run()).toEqual(new Error('fill: no 2D context for the output'));
    expect(released()).toEqual([0, 0]);
  });
});

describe('an All Layers bucket that is refused', () => {
  const allLayers = () => args({ sampleAllLayers: true, layerBounds: { x: 0, y: 0, ...SIZE } });

  it.each([
    ['there is no sample', undefined, Error],
    ['the sample is too large to match', { bitmap: { width: 5000, height: 4000 }, x: 0, y: 0 }, RangeError],
  ])('gives its result canvas back when %s', (_why, documentSample, kind) => {
    const params = { size: SIZE, bitmap: sourceBitmap(), documentSample } as Parameters<typeof paintBucket>[0];

    expect(() => paintBucket(params)(allLayers())).toThrow(kind);
    expect([RefusingPixelCanvas.made[RESULT].width, RefusingPixelCanvas.made[RESULT].height]).toEqual([0, 0]);
  });
});

describe('a new layer from the fill tools', () => {
  it('is still an empty canvas of the right size', () => {
    const [canvas] = paintBucket({ size: SIZE })(args()) as unknown as [RefusingPixelCanvas];

    expect([canvas.width, canvas.height]).toEqual([SIZE.width, SIZE.height]);
    expect(canvas.wasReset).toBe(false);
  });
});
