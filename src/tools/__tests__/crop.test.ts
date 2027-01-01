import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crop } from '../crop.ts';
import type { ProcessorToolParams } from '../toolProcessors.ts';
import type { BitmapSource, RectXYSorted, Size } from '../../contexts/general-types.ts';

/** Records the initial output geometry separately from its final size and draw calls. */
class RecordingOffscreenCanvas {
  static instances: RecordingOffscreenCanvas[] = [];

  readonly constructedWidth: number;
  readonly constructedHeight: number;
  width: number;
  height: number;
  readonly drawImageCalls: unknown[][] = [];

  private readonly context: {
    drawImage: ReturnType<typeof vi.fn>;
    rotate: ReturnType<typeof vi.fn>;
    save: ReturnType<typeof vi.fn>;
    restore: ReturnType<typeof vi.fn>;
    translate: ReturnType<typeof vi.fn>;
    transform: ReturnType<typeof vi.fn>;
    setTransform: ReturnType<typeof vi.fn>;
  };

  constructor(width: number, height: number) {
    this.constructedWidth = Math.max(1, Math.ceil(width));
    this.constructedHeight = Math.max(1, Math.ceil(height));
    this.width = this.constructedWidth;
    this.height = this.constructedHeight;

    this.context = {
      drawImage: vi.fn((...args: unknown[]) => {
        this.drawImageCalls.push(args);
      }),
      rotate: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      transform: vi.fn(),
      setTransform: vi.fn(),
    };

    RecordingOffscreenCanvas.instances.push(this);
  }

  getContext(): {
    drawImage: ReturnType<typeof vi.fn>;
    rotate: ReturnType<typeof vi.fn>;
    save: ReturnType<typeof vi.fn>;
    restore: ReturnType<typeof vi.fn>;
    translate: ReturnType<typeof vi.fn>;
    transform: ReturnType<typeof vi.fn>;
    setTransform: ReturnType<typeof vi.fn>;
  } {
    return this.context;
  }
}

/** A stand-in for the layer bitmap `drawImage` paints from. */
function makeBitmap(width: number, height: number): BitmapSource {
  return { width, height, close: vi.fn() } as unknown as ImageBitmap;
}

const DOCUMENT_SIZE: Size = { width: 800, height: 600 };
const BITMAP = makeBitmap(DOCUMENT_SIZE.width, DOCUMENT_SIZE.height);

/**
 * The crop processor's signature: a curried call. `crop({ bitmap, size })`
 * returns `(args: CropToolArgs) => [canvas, size]`.
 */
const runCrop = (rect: RectXYSorted | null | undefined, overrides: Partial<ProcessorToolParams> = {}) => {
  RecordingOffscreenCanvas.instances = [];
  const processor = crop({ bitmap: BITMAP, size: DOCUMENT_SIZE, ...overrides });
  const canvas = processor({ rect, toolName: 'crop' })[0] as unknown as RecordingOffscreenCanvas;

  return canvas;
};

const runCropWithResult = (rect: RectXYSorted | null | undefined, overrides: Partial<ProcessorToolParams> = {}) => {
  RecordingOffscreenCanvas.instances = [];
  const processor = crop({ bitmap: BITMAP, size: DOCUMENT_SIZE, ...overrides });
  return processor({ rect, toolName: 'crop' });
};

beforeEach(() => {
  RecordingOffscreenCanvas.instances = [];
  vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('crop processor', () => {
  it('allocates the offscreen canvas directly at the trimmed crop size', () => {
    const rect = { x1: 100, y1: 50, x2: 400, y2: 300 };

    const canvas = runCrop(rect);

    expect(canvas.constructedWidth).toBe(300);
    expect(canvas.constructedHeight).toBe(250);
    expect(canvas.width).toBe(300);
    expect(canvas.height).toBe(250);
  });

  it('returns the canvas and the trimmed size as the tool result', () => {
    const rect = { x1: 100, y1: 50, x2: 400, y2: 300 };

    RecordingOffscreenCanvas.instances = [];
    const result = crop({ bitmap: BITMAP, size: DOCUMENT_SIZE })({ rect, toolName: 'crop' });

    expect(result).toHaveLength(2);
    const [returnedCanvas, size] = result;
    expect(returnedCanvas).toBe(RecordingOffscreenCanvas.instances.at(-1));
    expect(size).toEqual({ width: 300, height: 250 });
  });

  it('draws the source region into a zero-origin destination of the same size', () => {
    const rect = { x1: 100, y1: 50, x2: 400, y2: 300 };
    // trimRect returns x=100, y=50, width=300, height=250.
    const canvas = runCrop(rect);

    expect(canvas.drawImageCalls).toHaveLength(1);
    expect(canvas.drawImageCalls[0]).toEqual([
      BITMAP,
      100,
      50,
      300,
      250, // source: x, y, width, height
      0,
      0,
      300,
      250, // destination: dx, dy, width, height
    ]);
  });

  it('clamps a rect that crosses the right and bottom edges', () => {
    // 300x250 from (700, 500) would overshoot; trimRect clamps to 100x100.
    const rect = { x1: 700, y1: 500, x2: 1000, y2: 750 };

    const canvas = runCrop(rect);

    expect(canvas.width).toBe(100);
    expect(canvas.height).toBe(100);
    expect(canvas.drawImageCalls[0]).toEqual([BITMAP, 700, 500, 100, 100, 0, 0, 100, 100]);
  });

  it('clamps a rect that crosses the left and top edges', () => {
    const rect = { x1: -100, y1: -50, x2: 200, y2: 200 };

    const canvas = runCrop(rect);

    expect(canvas.width).toBe(200);
    expect(canvas.height).toBe(200);
    // The source rect is clamped to the image origin.
    expect(canvas.drawImageCalls[0]).toEqual([BITMAP, 0, 0, 200, 200, 0, 0, 200, 200]);
  });

  it('handles a rect at the exact image boundary', () => {
    // Cropping from the top-left corner to the bottom-right corner.
    const rect = { x1: 0, y1: 0, x2: 800, y2: 600 };

    const canvas = runCrop(rect);

    expect(canvas.width).toBe(800);
    expect(canvas.height).toBe(600);
    expect(canvas.drawImageCalls[0]).toEqual([BITMAP, 0, 0, 800, 600, 0, 0, 800, 600]);
  });

  it('normalises an inverted rect before trimming and drawing', () => {
    // x2 < x1 and y2 < y1 — a right-to-left, bottom-to-top drag.
    const rect = { x1: 400, y1: 300, x2: 100, y2: 50 };

    const canvas = runCrop(rect);

    // trimRect sorts first, so the result is the same as the upright rect.
    expect(canvas.width).toBe(300);
    expect(canvas.height).toBe(250);
    expect(canvas.drawImageCalls[0]).toEqual([BITMAP, 100, 50, 300, 250, 0, 0, 300, 250]);
  });

  it('collapses a rect fully outside the image to the original bitmap', () => {
    const rect = { x1: 900, y1: 700, x2: 1000, y2: 800 };

    const result = runCropWithResult(rect);

    expect(result[0]).toBe(BITMAP);
    expect(result[1]).toBeUndefined();
  });

  it('collapses a zero-area click point to the original bitmap', () => {
    const rect = { x1: 200, y1: 150, x2: 200, y2: 150 };

    const result = runCropWithResult(rect);
    expect(result[0]).toBe(BITMAP);
    expect(result[1]).toBeUndefined();
  });

  it('rounds fractional coordinates before drawing', () => {
    const rect = { x1: 100.4, y1: 50.6, x2: 400.4, y2: 300.6 };

    const canvas = runCrop(rect);

    // trimRect rounds each edge: x=100, y=51, width=300, height=250.
    expect(canvas.drawImageCalls[0]).toEqual([BITMAP, 100, 51, 300, 250, 0, 0, 300, 250]);
  });

  it('crops a rect that extends past all four edges to the full intersection', () => {
    // The rect is larger than the image in every direction.
    const rect = { x1: -50, y1: -50, x2: 850, y2: 650 };

    const canvas = runCrop(rect);

    expect(canvas.width).toBe(800);
    expect(canvas.height).toBe(600);
    expect(canvas.drawImageCalls[0]).toEqual([BITMAP, 0, 0, 800, 600, 0, 0, 800, 600]);
  });

  it('allocates only one offscreen canvas per invocation', () => {
    const before = RecordingOffscreenCanvas.instances.length;

    runCrop({ x1: 100, y1: 50, x2: 400, y2: 300 });

    expect(RecordingOffscreenCanvas.instances).toHaveLength(before + 1);
  });

  it('uses the bitmap passed in params, not a hard-coded one', () => {
    const customBitmap = makeBitmap(320, 240);
    const rect = { x1: 0, y1: 0, x2: 100, y2: 80 };

    RecordingOffscreenCanvas.instances = [];
    const [canvas] = crop({ bitmap: customBitmap, size: DOCUMENT_SIZE })({ rect, toolName: 'crop' });

    expect((canvas as unknown as RecordingOffscreenCanvas).drawImageCalls[0][0]).toBe(customBitmap);
  });

  it('returns the bitmap unchanged when context.getContext returns null', () => {
    class NullContextCanvas extends RecordingOffscreenCanvas {
      override getContext() {
        return null as unknown as ReturnType<RecordingOffscreenCanvas['getContext']>;
      }
    }
    vi.stubGlobal('OffscreenCanvas', NullContextCanvas as unknown as typeof OffscreenCanvas);

    const rect = { x1: 100, y1: 50, x2: 400, y2: 300 };
    const result = crop({ bitmap: BITMAP, size: DOCUMENT_SIZE })({ rect, toolName: 'crop' });

    expect(result[0]).toBe(BITMAP);
    expect(result[1]).toBeUndefined();
    expect(RecordingOffscreenCanvas.instances).toHaveLength(1);
    expect(RecordingOffscreenCanvas.instances[0]).toMatchObject({ width: 0, height: 0 });
  });

  it.each(['context', 'draw'] as const)('retires the private crop output after a %s fault', (stage) => {
    const fault = new Error(`Crop ${stage} fault`);
    class FaultingCanvas extends RecordingOffscreenCanvas {
      override getContext() {
        if (stage === 'context') throw fault;
        const context = super.getContext();
        context.drawImage.mockImplementation(() => {
          throw fault;
        });
        return context;
      }
    }
    vi.stubGlobal('OffscreenCanvas', FaultingCanvas as unknown as typeof OffscreenCanvas);
    const bitmap = makeBitmap(800, 600);
    let thrown: unknown;
    try {
      runCrop({ x1: 100, y1: 50, x2: 400, y2: 300 }, { bitmap });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(fault);
    expect(RecordingOffscreenCanvas.instances).toHaveLength(1);
    expect(RecordingOffscreenCanvas.instances[0]).toMatchObject({ width: 0, height: 0 });
    expect(bitmap).toMatchObject(DOCUMENT_SIZE);
  });

  /*
   * `crop.ts`'s `hasFiniteRect()` is the replay safety net for hand-edited or stale records: a
   * rect that is null/undefined, carries a non-finite coordinate, or has an undefined field
   * cannot describe a bitmap. The processor must short-circuit and return the source bitmap
   * untouched — no offscreen canvas allocated, no drawImage, no size emitted — rather than
   * clamping NaN through `trimRect` (which would still yield NaN and reach drawImage) or
   * manufacturing a 0x0 canvas.
   */
  describe('hasFiniteRect guard (non-finite, undefined and null rect)', () => {
    const BASE_RECT: RectXYSorted = { x1: 100, y1: 50, x2: 400, y2: 300 };

    it('returns the bitmap unchanged when rect is null', () => {
      const result = runCropWithResult(null);

      expect(result).toHaveLength(1);
      expect(result[0]).toBe(BITMAP);
      expect(result[1]).toBeUndefined();
      expect(RecordingOffscreenCanvas.instances).toHaveLength(0);
    });

    it('returns the bitmap unchanged when rect is undefined', () => {
      const result = runCropWithResult(undefined);

      expect(result).toHaveLength(1);
      expect(result[0]).toBe(BITMAP);
      expect(result[1]).toBeUndefined();
      expect(RecordingOffscreenCanvas.instances).toHaveLength(0);
    });

    // Each edge can go non-finite independently in a hand-edited replay record. The guard must
    // reject the whole rect the moment ANY field is not a finite number, rather than letting the
    // bad coordinate propagate.
    it.each<[string, string, number]>([
      ['x1', 'NaN', Number.NaN],
      ['y1', 'NaN', Number.NaN],
      ['x2', 'NaN', Number.NaN],
      ['y2', 'NaN', Number.NaN],
      ['x1', '+Infinity', Number.POSITIVE_INFINITY],
      ['y1', '+Infinity', Number.POSITIVE_INFINITY],
      ['x2', '+Infinity', Number.POSITIVE_INFINITY],
      ['y2', '+Infinity', Number.POSITIVE_INFINITY],
      ['x1', '-Infinity', Number.NEGATIVE_INFINITY],
      ['y1', '-Infinity', Number.NEGATIVE_INFINITY],
      ['x2', '-Infinity', Number.NEGATIVE_INFINITY],
      ['y2', '-Infinity', Number.NEGATIVE_INFINITY],
    ])('returns the bitmap unchanged when %s is %s', (field, _label, value) => {
      const rect = { ...BASE_RECT, [field]: value } as unknown as RectXYSorted;

      const result = runCropWithResult(rect);

      expect(result).toHaveLength(1);
      expect(result[0]).toBe(BITMAP);
      expect(result[1]).toBeUndefined();
      expect(RecordingOffscreenCanvas.instances).toHaveLength(0);
    });

    // A rect with the right shape but a missing field is malformed for the same reason a NaN
    // field is: `typeof undefined !== 'number'`, so the guard rejects it outright instead of
    // feeding `trimRect` a half-populated box.
    it('returns the bitmap unchanged when one rect field is undefined', () => {
      const rect = { x1: 100, y1: undefined, x2: 400, y2: 300 } as unknown as RectXYSorted;

      const result = runCropWithResult(rect);

      expect(result).toHaveLength(1);
      expect(result[0]).toBe(BITMAP);
      expect(result[1]).toBeUndefined();
      expect(RecordingOffscreenCanvas.instances).toHaveLength(0);
    });

    it('returns the bitmap unchanged when every rect field is undefined', () => {
      const rect = {
        x1: undefined,
        y1: undefined,
        x2: undefined,
        y2: undefined,
      } as unknown as RectXYSorted;

      const result = runCropWithResult(rect);

      expect(result).toHaveLength(1);
      expect(result[0]).toBe(BITMAP);
      expect(result[1]).toBeUndefined();
      expect(RecordingOffscreenCanvas.instances).toHaveLength(0);
    });
  });

  /*
   * `trimRect` clamps each edge to the document frame BEFORE deriving width/height, so a rect
   * that overshoots by an enormous margin must collapse to the visible intersection rather than
   * overflow into Infinity or hand huge values to drawImage. `hasFiniteRect` never sees these as
   * non-finite — they are valid finite numbers — so the processor must do real work with them.
   */
  describe('rect coordinates far beyond the image bounds', () => {
    it('clamps a rect whose edges overshoot every side by a billion pixels to the full intersection', () => {
      const rect = { x1: -1_000_000_000, y1: -1_000_000_000, x2: 1_000_000_000, y2: 1_000_000_000 };

      const canvas = runCrop(rect);

      expect(canvas.width).toBe(800);
      expect(canvas.height).toBe(600);
      expect(canvas.drawImageCalls[0]).toEqual([BITMAP, 0, 0, 800, 600, 0, 0, 800, 600]);
    });

    it('clamps only the overshooting far corner, leaving the in-bounds near corner in place', () => {
      // Near corner is inside the document; the far corner flies off past every edge. trimRect
      // clamps x2→800, y2→600, leaving a 700x550 crop from (100,50).
      const rect = { x1: 100, y1: 50, x2: 2_000_000_000, y2: 2_000_000_000 };

      const canvas = runCrop(rect);

      expect(canvas.width).toBe(700);
      expect(canvas.height).toBe(550);
      expect(canvas.drawImageCalls[0]).toEqual([BITMAP, 100, 50, 700, 550, 0, 0, 700, 550]);
    });
  });

  describe('trimRect zero-dimension fast path', () => {
    it('returns the bitmap when trimRect yields zero width', () => {
      // x1 == x2 after clamping -> width 0
      const rect = { x1: 100, y1: 50, x2: 100, y2: 300 };

      const result = runCropWithResult(rect);

      expect(result[0]).toBe(BITMAP);
      expect(result[1]).toBeUndefined();
      expect(RecordingOffscreenCanvas.instances).toHaveLength(0);
    });

    it('returns the bitmap when trimRect yields zero height', () => {
      // y1 == y2 after clamping -> height 0
      const rect = { x1: 100, y1: 50, x2: 400, y2: 50 };

      const result = runCropWithResult(rect);

      expect(result[0]).toBe(BITMAP);
      expect(result[1]).toBeUndefined();
      expect(RecordingOffscreenCanvas.instances).toHaveLength(0);
    });

    it('returns the bitmap when trimRect yields zero width after clamping', () => {
      // A rect clamped to zero width: x1=x2=100, y1=50, y2=300
      // After trimRect sorts and clamps, width becomes 0
      const rect = { x1: 100, y1: 50, x2: 100, y2: 300 };

      const result = runCropWithResult(rect);

      expect(result[0]).toBe(BITMAP);
      expect(result[1]).toBeUndefined();
      expect(RecordingOffscreenCanvas.instances).toHaveLength(0);
    });
  });

  /*
   * Photoshop's crop rotates the image inside a stationary box — "Place the pointer a little
   * outside the corner handles and drag to rotate the image. A grid displays inside the crop box
   * and the image rotates behind it" (docs/TOOLS.md §Crop). The committed rectangle carries an
   * `angle` field for exactly this (`src/tools/crop.ts`), yet the processor destructures only
   * `rect` and never transforms the context, so a rotated crop is silently performed unrotated.
   *
   * These tripwires stay red until rotation lands on the replay path: the moment `ctx.rotate` is
   * actually invoked they flip green, which is the signal to drop the `it.fails`. `rect` here is
   * finite so `hasFiniteRect` passes and the processor reaches the draw path — the only thing
   * missing is the rotation itself.
   */
  describe('known limitations (it.fails tripwires)', () => {
    it.fails('applies a non-zero angle as a context rotation before drawing the source region', () => {
      const rect = { x1: 100, y1: 50, x2: 400, y2: 300 };

      RecordingOffscreenCanvas.instances = [];
      const [canvas] = crop({ bitmap: BITMAP, size: DOCUMENT_SIZE })({ rect, angle: 45, toolName: 'crop' });

      const ctx = (canvas as unknown as RecordingOffscreenCanvas).getContext();
      // A 45° angle should reach `ctx.rotate` as radians.
      expect(ctx.rotate).toHaveBeenCalledTimes(1);
      expect(ctx.rotate).toHaveBeenCalledWith(expect.any(Number));
    });
  });
});
