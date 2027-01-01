import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  sharpen,
  sharpenStrokeParams,
  SHARPEN_AMOUNT_MAX,
  SHARPEN_RADIUS_MAX,
  type SharpenToolArgs,
} from '../sharpen.ts';
import { smudge } from '../smudge.ts';
import { unsharpMask } from '../../filters/unsharp-mask.ts';
import { BRUSH_SIZE_DEFAULT } from '../../util/brush-engine.ts';
import { blendThroughCoverage, focusStrokeCoverage } from '../../util/focus-stroke.ts';
import { createPixelCanvasContext } from '../../test/setup.ts';
import type { Point, Size } from '../../contexts/general-types.ts';
import type { Rgba } from '../../util/pixels.ts';
import type { SelectionProcessorSnapshot } from '../../util/selection.ts';

// Wrapped, not replaced: the stroke tests read the arguments the processor hands the kernel (the
// strength mapping and the size of the region it filters), and the real arithmetic still runs.
vi.mock('../../filters/unsharp-mask.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/unsharp-mask.ts')>();
  return { ...actual, unsharpMask: vi.fn(actual.unsharpMask) };
});

const documentSize: Size = { width: 9, height: 9 };

/**
 * The global `OffscreenCanvas` stub in `src/test/setup.ts` exposes no handle on the
 * instances it makes and its `getImageData` always answers with a ZERO buffer, so
 * `expect(canvas).toBeTruthy()` is the only assertion available against a real filter and
 * every assertion about WHERE the filter put its result would be asserting nothing.
 *
 * This recorder is the pixel-capable replacement: it is still constructed with `new`, so
 * `vi.stubGlobal` can install it, but it keeps the instance list (so a test can prove which
 * canvas the processor returned) and the canvas's OWN pixels (so a test can read the result
 * the way a browser would, including "the source draw is still there" for the no-op paths).
 *
 * `createPixelCanvasContext` is the documented opt-in from `src/test/setup.ts`; the
 * two read-back methods are then replaced because the stock ones always answer with a zeroed
 * buffer, which is right for a test that needs *some* pixels and wrong for one that needs
 * the fixture. Everything else about the context is the stock mock.
 */
type MockCtx = CanvasRenderingContext2D;

class RecordingOffscreenCanvas {
  static instances: RecordingOffscreenCanvas[] = [];

  width: number;
  height: number;
  /** The canvas's own pixels, so a test can read back what a browser would display. */
  readonly pixels: Uint8ClampedArray;
  readonly ctx: MockCtx;

  constructor(width: number, height: number) {
    // Match production: rasterSize floors to 0, but OffscreenCanvas requires at least 1x1
    this.width = Math.max(1, Math.ceil(width));
    this.height = Math.max(1, Math.ceil(height));
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);

    const ctx = createPixelCanvasContext(this);
    // `drawImage` is the only entry point a raster processor has into its output canvas, so
    // the source reaches the pixels here exactly the way it reaches them in a browser.
    vi.mocked(ctx.drawImage).mockImplementation(((source: unknown) => {
      const drawn = source as { pixels: Uint8ClampedArray };
      this.pixels.set(drawn.pixels.subarray(0, this.pixels.length));
    }) as unknown as MockCtx['drawImage']);
    // A COPY, because a real `getImageData` copies: the filter reads this buffer while it
    // writes its own, and an aliasing stub would have the two fight over the same bytes.
    vi.mocked(ctx.getImageData).mockImplementation(
      () =>
        ({
          data: new Uint8ClampedArray(this.pixels),
          width: this.width,
          height: this.height,
          colorSpace: 'srgb',
        }) as ImageData
    );
    vi.mocked(ctx.putImageData).mockImplementation(((image: ImageData, x: number, y: number) => {
      for (let row = 0; row < image.height; row++) {
        const from = row * image.width * 4;
        const to = (y + row) * this.width * 4 + x * 4;
        this.pixels.set(image.data.subarray(from, from + image.width * 4), to);
      }
    }) as unknown as MockCtx['putImageData']);

    this.ctx = ctx;
    RecordingOffscreenCanvas.instances.push(this);
  }

  getContext(): MockCtx {
    return this.ctx;
  }
}

const OPAQUE: Rgba = { r: 40, g: 40, b: 40, a: 255 };
const BRIGHT: Rgba = { r: 240, g: 240, b: 240, a: 255 };
const TRANSPARENT: Rgba = { r: 0, g: 0, b: 0, a: 0 };
const OPAQUE_RED: Rgba = { r: 255, g: 0, b: 0, a: 255 };
/** Opaque mid grey, the field the premultiply proof is derived against. */
const GREY: Rgba = { r: 100, g: 100, b: 100, a: 255 };

/** A `Size`-sized `Uint8ClampedArray` in the row-major RGBA order `getImageData` uses. */
const fixture = (size: Size, fill: (x: number, y: number) => Rgba): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(size.width * size.height * 4);
  for (let y = 0; y < size.height; y++) {
    for (let x = 0; x < size.width; x++) {
      const rgba = fill(x, y);
      const offset = (y * size.width + x) * 4;
      data[offset] = rgba.r;
      data[offset + 1] = rgba.g;
      data[offset + 2] = rgba.b;
      data[offset + 3] = rgba.a;
    }
  }
  return data;
};

/** The flat `documentSize` field, and the field with a single bright dot at the centre. */
const flatField = fixture(documentSize, () => OPAQUE);
const dottedField = fixture(documentSize, (x, y) => (x === 4 && y === 4 ? BRIGHT : OPAQUE));

/** The source `ImageBitmap`, carrying the pixels this recorder's `drawImage` copies in. */
const sourceBitmap = (pixels: Uint8ClampedArray, size: Size) =>
  ({ width: size.width, height: size.height, pixels, close: vi.fn() }) as unknown as ImageBitmap;

const sharpenWith = (pixels: Uint8ClampedArray, args: Partial<SharpenToolArgs>, size = documentSize) => {
  const bitmap = sourceBitmap(pixels, size);
  const [canvas] = sharpen({ size, bitmap })({ amount: 50, radius: 2, toolName: 'sharpen', ...args });

  // Structural, not truthy: the processor must return the document-sized canvas it just
  // allocated, not the source bitmap and not some other truthy value.
  expect(canvas).toBe(RecordingOffscreenCanvas.instances.at(-1));
  expect((canvas as unknown as RecordingOffscreenCanvas).width).toBe(size.width);
  expect((canvas as unknown as RecordingOffscreenCanvas).height).toBe(size.height);

  return canvas as unknown as RecordingOffscreenCanvas;
};

const at = (data: Uint8ClampedArray, size: Size, x: number, y: number): Rgba => {
  const offset = (y * size.width + x) * 4;
  return { r: data[offset], g: data[offset + 1], b: data[offset + 2], a: data[offset + 3] };
};

beforeEach(() => {
  RecordingOffscreenCanvas.instances = [];
  vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sharpen structure', () => {
  it('is a distinct export from smudge, because two tool names sharing a processor is only legitimate for the lasso pair and the shape family', () => {
    expect(sharpen).not.toBe(smudge);
    expect(typeof sharpen).toBe('function');
  });

  it('is a two-stage curried processor that reads its params and its args', () => {
    const bitmap = sourceBitmap(flatField, documentSize);
    const inner = sharpen({ size: documentSize, bitmap });

    expect(sharpen.length).toBe(1);
    expect(inner.length).toBe(1);
  });

  it('allocates exactly one full-document canvas and draws the source bitmap into it', () => {
    const bitmap = sourceBitmap(flatField, documentSize);
    const [canvas] = sharpen({ size: documentSize, bitmap })({ amount: 50, radius: 2, toolName: 'sharpen' });

    expect(RecordingOffscreenCanvas.instances).toHaveLength(1);
    expect(canvas).toBe(RecordingOffscreenCanvas.instances[0]);
    expect(canvas).not.toBe(bitmap);
    expect(vi.mocked(RecordingOffscreenCanvas.instances[0].ctx.drawImage).mock.calls[0][0]).toBe(bitmap);
  });
});

describe('sharpen unsharp mask', () => {
  it('leaves a perfectly flat field bit-identical, so the filter cannot ring or drift on a constant', () => {
    // The invariant the unsharp mask is built around: `source - blurred` is exactly zero on
    // a constant, so `source + amount * 0` is the source. Any nonzero amount and radius
    // satisfy it, which is why this asserts the arithmetic rather than one slider setting.
    for (const amount of [10, 50, 100, 500]) {
      for (const radius of [1, 2, 7]) {
        const canvas = sharpenWith(flatField, { amount, radius });

        expect(Array.from(canvas.pixels), `amount ${amount} radius ${radius}`).toEqual(Array.from(flatField));
      }
    }
  });

  it('does not read the source buffer it convolves, so a flat field is a real fixed point rather than a copy', () => {
    const before = new Uint8ClampedArray(flatField);
    sharpenWith(flatField, { amount: 100, radius: 3 });

    expect(Array.from(flatField)).toEqual(Array.from(before));
  });

  /**
   * THE HALO IS THE DEFECT THIS TOOL EXISTS TO AVOID, so both halves of the unsharp
   * overshoot are pinned here with hand-derived numbers.
   *
   * Fixture: 40 everywhere, 240 at the centre of a 9x9 field. `radius: 2` is a 5x5 kernel,
   * 25 taps. Any pixel whose 5x5 window contains the dot — that is, every pixel within
   * Chebyshev distance 2 of it — has a blurred value of `(24 * 40 + 240) / 25 = 48`. Any
   * pixel further away has a window of 25 field pixels, so its blurred value is 40 and it
   * does not move at all. `amount: 50` is a multiplier of 0.5, and the difference term at the
   * dot is `0.5 * (240 - 48) = 96`, at a ring pixel `0.5 * (40 - 48) = -4`.
   */
  it('darkens the field around a bright dot and brightens the dot itself, which is the overshoot signature', () => {
    const canvas = sharpenWith(dottedField, { amount: 50, radius: 2 });

    // The dot: 240 + 96 = 336, clipped to the top of the range. Clipping HERE rather than
    // letting a negative overshoot through is the same clamp the ring's numbers come from.
    expect(at(canvas.pixels, documentSize, 4, 4)).toEqual({ r: 255, g: 255, b: 255, a: 255 });

    // The ring: every pixel the dot's 5x5 window reaches lands on 36, darker than the 40 it
    // started at. A blit-like filter that added a blurred copy instead of subtracting one
    // would leave these at 40, and a filter that did not clamp would push them below 0 and
    // show as a black band.
    let darkened = 0;
    for (let y = 0; y < documentSize.height; y++) {
      for (let x = 0; x < documentSize.width; x++) {
        if (x === 4 && y === 4) continue;
        const withinWindow = Math.abs(x - 4) <= 2 && Math.abs(y - 4) <= 2;
        expect(at(canvas.pixels, documentSize, x, y), `(${x}, ${y})`).toEqual(
          withinWindow ? { r: 36, g: 36, b: 36, a: 255 } : OPAQUE
        );
        if (withinWindow) darkened++;
      }
    }

    // 5x5 window minus the dot itself. Counting it keeps the assertion above from passing
    // because the window covered nothing.
    expect(darkened).toBe(24);
  });

  it('is an exact no-op at amount 0, leaving the drawn source untouched', () => {
    const canvas = sharpenWith(dottedField, { amount: 0, radius: 2 });

    expect(Array.from(canvas.pixels)).toEqual(Array.from(dottedField));
    // The whole convolution is skipped rather than computed to a fixed point, so there is
    // no read-back and no write-back at all.
    expect(vi.mocked(canvas.ctx.getImageData)).not.toHaveBeenCalled();
    expect(vi.mocked(canvas.ctx.putImageData)).not.toHaveBeenCalled();
  });

  it('is an exact no-op at radius 0, leaving the drawn source untouched', () => {
    const canvas = sharpenWith(dottedField, { amount: 100, radius: 0 });

    expect(Array.from(canvas.pixels)).toEqual(Array.from(dottedField));
    expect(vi.mocked(canvas.ctx.getImageData)).not.toHaveBeenCalled();
    expect(vi.mocked(canvas.ctx.putImageData)).not.toHaveBeenCalled();
  });

  it('rounds a fractional radius into a whole-texel kernel, and a radius below half a texel to the identity', () => {
    // `radius: 0.4` is the same kernel as `radius: 0`: a box is `2 * radius + 1` WHOLE
    // texels wide, and rounding is what stops Photoshop's fractional steps from silently
    // becoming a box narrower than the slider reads.
    expect(Array.from(sharpenWith(dottedField, { radius: 0.4 }).pixels)).toEqual(Array.from(dottedField));
    // `radius: 1.4` rounds to the same 3-tap kernel as `radius: 1`, so the two must agree.
    expect(Array.from(sharpenWith(dottedField, { amount: 100, radius: 1.4 }).pixels)).toEqual(
      Array.from(sharpenWith(dottedField, { amount: 100, radius: 1 }).pixels)
    );
  });

  it('rounds radius exactly 0.5 up to a 3-tap kernel, which is the clamp boundary', () => {
    // `radius: 0.5` rounds to 1 (Math.round(0.5) === 1 in JS's banker's rounding? No —
    // Math.round(0.5) === 1, so the boundary is at 0.5 exactly: anything >= 0.5 becomes
    // a 3-tap kernel, anything < 0.5 becomes the identity. This pins the boundary so a
    // change to floor/ceil would be caught.
    expect(Array.from(sharpenWith(dottedField, { amount: 100, radius: 0.5 }).pixels)).toEqual(
      Array.from(sharpenWith(dottedField, { amount: 100, radius: 1 }).pixels)
    );
    // Just below the boundary: 0.49 rounds to 0, identity.
    expect(Array.from(sharpenWith(dottedField, { amount: 100, radius: 0.49 }).pixels)).toEqual(Array.from(dottedField));
  });
});

describe('sharpen alpha handling', () => {
  it('keeps a hard alpha edge sharp instead of ringing it into a band', () => {
    // Left of `x = 3` is transparent black, right of it is opaque red, with a 5x5 kernel
    // so the boundary pixels really do straddle the edge.
    //
    // At `x = 3` the window is 15 opaque and 10 transparent texels, so the blurred alpha and
    // the blurred premultiplied red are both `15 * 255 / 25 = 153`. The unsharp adds
    // `0.5 * (255 - 153) = 51` to each, both clip at their ceiling, and dividing the clipped
    // 255 back out by the clipped 255 returns the original pure red.
    //
    // At `x = 2` the window is 10 opaque and 15 transparent, so the blurred alpha and red are
    // both 102, and the unsharp produces `0.5 * (0 - 102) = -51` for each. Alpha clamps to 0
    // and the PREMULTIPLIED red clamps to 0 with it — a premultiplied channel below zero has
    // no colour to describe, so a negative one is not a dark pixel but a broken one. There is
    // no bright band on the transparent side and no dark band on the opaque side, which is
    // the whole point of doing the blur in premultiplied space.
    const size: Size = { width: 7, height: 7 };
    const stepEdge = fixture(size, (x) => (x < 3 ? TRANSPARENT : OPAQUE_RED));

    const canvas = sharpenWith(stepEdge, { amount: 50, radius: 2 }, size);

    for (let y = 0; y < size.height; y++) {
      for (let x = 0; x < size.width; x++) {
        const pixel = at(canvas.pixels, size, x, y);
        const label = `(${x}, ${y})`;
        if (x < 3) {
          expect(pixel, label).toEqual(TRANSPARENT);
        } else {
          expect(pixel, label).toEqual(OPAQUE_RED);
        }
      }
    }
  });

  /**
   * THE PREMULTIPLY, PROVEN RATHER THAN ASSERTED.
   *
   * Three pixels in a row with a one-texel kernel, so the centre's window is all three:
   * opaque grey 100, a FULLY TRANSPARENT pixel that still carries 200 of stored colour, and
   * opaque grey 100 again.
   *
   * Premultiplied, the middle texel contributes `200 * 0 / 255 = 0` to the blur, so the mean
   * is `(100 + 0 + 100) / 3 = 66.67`; the unsharp at 100% adds `(100 - 66.67)` to 100 and
   * lands on 133.33, which quantises to 133. Blending the STRAIGHT channels instead would
   * pull the hidden 200 into the mean, giving `(100 + 200 + 100) / 3 = 133.33` and an output
   * of 67 — the transparent texel's colour would have leaked a visible ring into opaque
   * pixels on both sides of a hole, which is a halo in every sense the word covers.
   */
  it("keeps a transparent texel's hidden colour out of the blur, which is what premultiplying buys", () => {
    const size: Size = { width: 3, height: 1 };
    const hidden = fixture(size, (x) => (x === 1 ? { r: 200, g: 200, b: 200, a: 0 } : GREY));

    const canvas = sharpenWith(hidden, { amount: 100, radius: 1 }, size);

    expect(at(canvas.pixels, size, 0, 0)).toEqual({ r: 133, g: 133, b: 133, a: 255 });
    expect(at(canvas.pixels, size, 2, 0)).toEqual({ r: 133, g: 133, b: 133, a: 255 });
    // The hole itself: both its alpha and its premultiplied colour overshoot negative and
    // clamp to 0, so it is still a hole rather than a 255-alpha pixel.
    expect(at(canvas.pixels, size, 1, 0)).toEqual(TRANSPARENT);
  });
});

describe('sharpen argument clamping', () => {
  const clampedRuns: readonly [string, number, number][] = [
    ['NaN amount', Number.NaN, 2],
    ['infinite amount', Number.POSITIVE_INFINITY, 2],
    ['negative amount', -40, 2],
    ['NaN radius', 50, Number.NaN],
    ['infinite radius', 50, Number.POSITIVE_INFINITY],
    ['negative radius', 50, -12],
    ['an over-range radius', 50, 5000],
  ];

  it.each(clampedRuns)('clamps %s instead of throwing', (_label, amount, radius) => {
    // `Math.max` propagates `NaN`, and a `NaN` here would make the tap count `NaN` and every
    // divisor with it: a loop that silently emits transparent black rather than an error. The
    // near end is 0 for both sliders and 0 is the identity filter, so the safe failure is a
    // layer nobody touched.
    expect(() => sharpenWith(dottedField, { amount, radius })).not.toThrow();
  });

  it('settles a non-finite slider on the identity rather than on a hang', () => {
    for (const [label, amount, radius] of clampedRuns) {
      if (label.includes('over-range') || label.includes('negative amount') || label.includes('negative radius')) {
        continue;
      }
      const canvas = sharpenWith(dottedField, { amount, radius });
      expect(Array.from(canvas.pixels), label).toEqual(Array.from(dottedField));
    }
  });

  it('clamps an over-range radius to the same kernel the ceiling produces', () => {
    expect(Array.from(sharpenWith(dottedField, { amount: 100, radius: 5000 }).pixels)).toEqual(
      Array.from(sharpenWith(dottedField, { amount: 100, radius: SHARPEN_RADIUS_MAX }).pixels)
    );
  });

  it('clamps an over-range amount to the same kernel the ceiling produces', () => {
    expect(Array.from(sharpenWith(dottedField, { amount: 1e9, radius: 2 }).pixels)).toEqual(
      Array.from(sharpenWith(dottedField, { amount: SHARPEN_AMOUNT_MAX, radius: 2 }).pixels)
    );
  });
});

describe('sharpen edge cases and guards', () => {
  it('returns early with the drawn source when getImageData is not a function', () => {
    // The production guard at line 241: if the context lacks getImageData/putImageData as
    // functions, the filter returns the canvas with the source already drawn, rather than
    // throwing or producing transparent black.
    vi.unstubAllGlobals();
    class NoReadBackOffscreenCanvas extends RecordingOffscreenCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        this.ctx.getImageData = undefined as unknown as MockCtx['getImageData'];
        this.ctx.putImageData = undefined as unknown as MockCtx['putImageData'];
      }
    }
    vi.stubGlobal('OffscreenCanvas', NoReadBackOffscreenCanvas as unknown as typeof OffscreenCanvas);

    const bitmap = sourceBitmap(dottedField, documentSize);
    const [canvas] = sharpen({ size: documentSize, bitmap })({ amount: 100, radius: 3, toolName: 'sharpen' });

    // The source should be drawn but no convolution occurs
    expect(canvas).toBeInstanceOf(NoReadBackOffscreenCanvas);
    expect(Array.from((canvas as unknown as RecordingOffscreenCanvas).pixels)).toEqual(Array.from(dottedField));

    vi.unstubAllGlobals();
    vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas as unknown as typeof OffscreenCanvas);
  });

  it('returns early with the drawn source when putImageData is not a function', () => {
    vi.unstubAllGlobals();
    class NoPutImageDataOffscreenCanvas extends RecordingOffscreenCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        this.ctx.putImageData = undefined as unknown as MockCtx['putImageData'];
      }
    }
    vi.stubGlobal('OffscreenCanvas', NoPutImageDataOffscreenCanvas as unknown as typeof OffscreenCanvas);

    const bitmap = sourceBitmap(dottedField, documentSize);
    const [canvas] = sharpen({ size: documentSize, bitmap })({ amount: 100, radius: 3, toolName: 'sharpen' });

    expect(Array.from((canvas as unknown as RecordingOffscreenCanvas).pixels)).toEqual(Array.from(dottedField));

    vi.unstubAllGlobals();
    vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas as unknown as typeof OffscreenCanvas);
  });

  it('returns early with the drawn source for zero-width documents (rasterSize guard)', () => {
    const size: Size = { width: 0, height: 9 };
    const pixels = fixture(size, () => OPAQUE);
    const bitmap = sourceBitmap(pixels, size);

    const [canvas] = sharpen({ size, bitmap })({ amount: 100, radius: 3, toolName: 'sharpen' });
    const recCanvas = canvas as unknown as RecordingOffscreenCanvas;

    // rasterSize floors width to 0, but OffscreenCanvas constructor uses Math.max(1, ...)
    // so the canvas will be 1x9, not 0x9
    expect(recCanvas.width).toBe(1);
    expect(recCanvas.height).toBe(9);
    expect(vi.mocked(recCanvas.ctx.getImageData)).not.toHaveBeenCalled();
  });

  it('returns early with the drawn source for zero-height documents (rasterSize guard)', () => {
    const size: Size = { width: 9, height: 0 };
    const pixels = fixture(size, () => OPAQUE);
    const bitmap = sourceBitmap(pixels, size);

    const [canvas] = sharpen({ size, bitmap })({ amount: 100, radius: 3, toolName: 'sharpen' });
    const recCanvas = canvas as unknown as RecordingOffscreenCanvas;

    expect(recCanvas.width).toBe(9);
    expect(recCanvas.height).toBe(1);
    expect(vi.mocked(recCanvas.ctx.getImageData)).not.toHaveBeenCalled();
  });

  it('floors sub-pixel widths to zero and takes the zero-width early return', () => {
    const size: Size = { width: 0.9, height: 9 };
    const pixels = fixture({ width: 1, height: 9 }, () => OPAQUE); // bitmap is 1px but size says 0.9
    const bitmap = sourceBitmap(pixels, size);

    const [canvas] = sharpen({ size, bitmap })({ amount: 100, radius: 3, toolName: 'sharpen' });
    const recCanvas = canvas as unknown as RecordingOffscreenCanvas;

    // rasterSize floors 0.9 to 0, so the early return triggers
    // OffscreenCanvas constructor uses Math.max(1, Math.ceil(0.9)) = 1
    expect(recCanvas.width).toBe(1);
    expect(vi.mocked(recCanvas.ctx.getImageData)).not.toHaveBeenCalled();
  });

  it('floors sub-pixel heights to zero and takes the zero-height early return', () => {
    const size: Size = { width: 9, height: 0.9 };
    const pixels = fixture({ width: 9, height: 1 }, () => OPAQUE);
    const bitmap = sourceBitmap(pixels, size);

    const [canvas] = sharpen({ size, bitmap })({ amount: 100, radius: 3, toolName: 'sharpen' });
    const recCanvas = canvas as unknown as RecordingOffscreenCanvas;

    expect(recCanvas.height).toBe(1);
    expect(vi.mocked(recCanvas.ctx.getImageData)).not.toHaveBeenCalled();
  });

  it('handles NaN width/height by treating them as zero (rasterSize guard)', () => {
    const size: Size = { width: Number.NaN, height: 9 };
    const pixels = fixture({ width: 9, height: 9 }, () => OPAQUE);
    const bitmap = sourceBitmap(pixels, size);

    const [canvas] = sharpen({ size, bitmap })({ amount: 100, radius: 3, toolName: 'sharpen' });
    const recCanvas = canvas as unknown as RecordingOffscreenCanvas;

    // rasterSize treats NaN as 0, early return triggers
    // RecordingOffscreenCanvas constructor: Math.ceil(NaN) = NaN, Math.max(1, NaN) = NaN
    expect(Number.isNaN(recCanvas.width)).toBe(true);
    expect(vi.mocked(recCanvas.ctx.getImageData)).not.toHaveBeenCalled();
  });

  it('handles negative width/height by treating them as zero (rasterSize guard)', () => {
    const size: Size = { width: -5, height: 9 };
    const pixels = fixture({ width: 9, height: 9 }, () => OPAQUE);
    const bitmap = sourceBitmap(pixels, size);

    const [canvas] = sharpen({ size, bitmap })({ amount: 100, radius: 3, toolName: 'sharpen' });
    const recCanvas = canvas as unknown as RecordingOffscreenCanvas;

    expect(recCanvas.width).toBe(1);
    expect(vi.mocked(recCanvas.ctx.getImageData)).not.toHaveBeenCalled();
  });

  it('uses the provided size parameter even when bitmap dimensions differ', () => {
    // Bitmap is 16x16 but size says 9x9 — the processor uses `size` for the canvas and
    // `rasterSize(size)` for the convolution, not the bitmap's intrinsic dimensions.
    const size: Size = { width: 9, height: 9 };
    const bitmap = sourceBitmap(
      fixture({ width: 16, height: 16 }, () => BRIGHT),
      size
    );

    const [canvas] = sharpen({ size, bitmap })({ amount: 100, radius: 3, toolName: 'sharpen' });

    expect((canvas as unknown as RecordingOffscreenCanvas).width).toBe(9);
    expect((canvas as unknown as RecordingOffscreenCanvas).height).toBe(9);
    // The drawn source is the bitmap scaled to the canvas size by drawImage, so the pixels
    // reflect the 9x9 draw of the 16x16 bitmap.
  });

  it('handles non-srgb colorSpace from getImageData (production assumes srgb)', () => {
    // The recorder's getImageData returns colorSpace: 'srgb' by default. This test verifies
    // the filter does not depend on that value — it only reads .data, .width, .height.
    vi.unstubAllGlobals();
    const canvas = new RecordingOffscreenCanvas(documentSize.width, documentSize.height);
    vi.mocked(canvas.ctx.getImageData).mockImplementation(
      () =>
        ({
          data: new Uint8ClampedArray(canvas.pixels),
          width: canvas.width,
          height: canvas.height,
          colorSpace: 'display-p3',
        }) as ImageData
    );
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor() {
          return canvas;
        }
      } as unknown as typeof OffscreenCanvas
    );

    const bitmap = sourceBitmap(dottedField, documentSize);
    const [result] = sharpen({ size: documentSize, bitmap })({ amount: 50, radius: 2, toolName: 'sharpen' });

    expect(result).toBe(canvas);
    // The filter should still produce the same overshoot pattern regardless of colorSpace
    expect(at((result as unknown as RecordingOffscreenCanvas).pixels, documentSize, 4, 4)).toEqual({
      r: 255,
      g: 255,
      b: 255,
      a: 255,
    });

    vi.unstubAllGlobals();
    vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas as unknown as typeof OffscreenCanvas);
  });

  it('preserves pixels at the 12MP allocation scale', () => {
    // A 4000x3000 image exercises 12 million pixels and the 192 MB horizontal buffer.
    // The assertions cover allocation dimensions and row-major edge addressing at this size;
    // this fixture does not reach integer-overflow limits.
    const size: Size = { width: 4000, height: 3000 };
    const pixels = new Uint8ClampedArray(size.width * size.height * 4);
    const opaqueBytes = new Uint8Array([OPAQUE.r, OPAQUE.g, OPAQUE.b, OPAQUE.a]);
    const opaqueWord = new Uint32Array(opaqueBytes.buffer)[0];
    new Uint32Array(pixels.buffer).fill(opaqueWord);
    const centerOffset = (1500 * size.width + 2000) * 4;
    pixels.set([BRIGHT.r, BRIGHT.g, BRIGHT.b, BRIGHT.a], centerOffset);
    const bitmap = sourceBitmap(pixels, size);

    const [canvas] = sharpen({ size, bitmap })({ amount: 100, radius: 5, toolName: 'sharpen' });

    expect((canvas as unknown as RecordingOffscreenCanvas).width).toBe(4000);
    expect((canvas as unknown as RecordingOffscreenCanvas).height).toBe(3000);
    // Spot-check the centre got the overshoot
    const result = canvas as unknown as RecordingOffscreenCanvas;
    expect(at(result.pixels, size, 2000, 1500)).toEqual({ r: 255, g: 255, b: 255, a: 255 });
    // Pixels at both ends of the row-major buffer remain unchanged.
    expect(at(result.pixels, size, 0, 0)).toEqual(OPAQUE);
    expect(at(result.pixels, size, size.width - 1, size.height - 1)).toEqual(OPAQUE);
  }, 30_000);

  it('handles maximum radius on a large document (max kernel width 201)', () => {
    // SHARPEN_RADIUS_MAX is 100, so kernel is 201 taps. On a 100px wide image the
    // window covers the row twice over — the replication logic must handle this.
    const size: Size = { width: 100, height: 100 };
    const pixels = fixture(size, (x, y) => (x === 50 && y === 50 ? BRIGHT : OPAQUE));
    const bitmap = sourceBitmap(pixels, size);

    const [canvas] = sharpen({ size, bitmap })({ amount: 100, radius: SHARPEN_RADIUS_MAX, toolName: 'sharpen' });

    expect((canvas as unknown as RecordingOffscreenCanvas).width).toBe(100);
    expect((canvas as unknown as RecordingOffscreenCanvas).height).toBe(100);
    // The centre should still brighten (clipped)
    const result = canvas as unknown as RecordingOffscreenCanvas;
    expect(at(result.pixels, size, 50, 50)).toEqual({ r: 255, g: 255, b: 255, a: 255 });
  });

  it('each sharpen call allocates a fresh canvas, not reusing the previous one', () => {
    const bitmap = sourceBitmap(dottedField, documentSize);

    const [canvas1] = sharpen({ size: documentSize, bitmap })({ amount: 50, radius: 2, toolName: 'sharpen' });
    const [canvas2] = sharpen({ size: documentSize, bitmap })({ amount: 100, radius: 3, toolName: 'sharpen' });

    expect(canvas1).not.toBe(canvas2);
    expect(RecordingOffscreenCanvas.instances).toHaveLength(2);
    expect(canvas1).toBe(RecordingOffscreenCanvas.instances[0]);
    expect(canvas2).toBe(RecordingOffscreenCanvas.instances[1]);
  });
});

describe('sharpen amount and radius boundary interactions', () => {
  it('amount at SHARPEN_AMOUNT_MAX (500) produces the maximum overshoot without throwing', () => {
    const canvas = sharpenWith(dottedField, { amount: SHARPEN_AMOUNT_MAX, radius: 2 });

    // The dot overshoots: 240 + 5.0 * (240 - 48) = 240 + 960 = 1200, clipped to 255
    expect(at(canvas.pixels, documentSize, 4, 4)).toEqual({ r: 255, g: 255, b: 255, a: 255 });
    // The ring: 40 + 5.0 * (40 - 48) = 40 - 40 = 0
    expect(at(canvas.pixels, documentSize, 4, 3)).toEqual({ r: 0, g: 0, b: 0, a: 255 });
  });

  it('radius at SHARPEN_RADIUS_MAX (100) produces a 201-tap kernel without hanging', () => {
    const size: Size = { width: 20, height: 20 };
    const pixels = fixture(size, (x, y) => (x === 10 && y === 10 ? BRIGHT : OPAQUE));
    const bitmap = sourceBitmap(pixels, size);

    const [canvas] = sharpen({ size, bitmap })({ amount: 50, radius: SHARPEN_RADIUS_MAX, toolName: 'sharpen' });

    expect((canvas as unknown as RecordingOffscreenCanvas).width).toBe(20);
    expect((canvas as unknown as RecordingOffscreenCanvas).height).toBe(20);
    // With radius 100 on a 20px image, the window covers the whole image many times.
    // The blurred value is the global mean, so the whole image gets a uniform shift.
    // The centre still gets the maximum overshoot direction.
    const result = canvas as unknown as RecordingOffscreenCanvas;
    expect(at(result.pixels, size, 10, 10).r).toBeGreaterThan(40);
  });

  it('amount=0 and radius>0 is a no-op (early return)', () => {
    const canvas = sharpenWith(dottedField, { amount: 0, radius: 10 });

    expect(Array.from(canvas.pixels)).toEqual(Array.from(dottedField));
    expect(vi.mocked(canvas.ctx.getImageData)).not.toHaveBeenCalled();
  });

  it('amount>0 and radius=0 is a no-op (early return)', () => {
    const canvas = sharpenWith(dottedField, { amount: 100, radius: 0 });

    expect(Array.from(canvas.pixels)).toEqual(Array.from(dottedField));
    expect(vi.mocked(canvas.ctx.getImageData)).not.toHaveBeenCalled();
  });

  it('clamps amount to 0 when NaN, making it a no-op', () => {
    const canvas = sharpenWith(dottedField, { amount: Number.NaN, radius: 2 });

    expect(Array.from(canvas.pixels)).toEqual(Array.from(dottedField));
    expect(vi.mocked(canvas.ctx.getImageData)).not.toHaveBeenCalled();
  });

  it('clamps radius to 0 when NaN, making it a no-op', () => {
    const canvas = sharpenWith(dottedField, { amount: 100, radius: Number.NaN });

    expect(Array.from(canvas.pixels)).toEqual(Array.from(dottedField));
    expect(vi.mocked(canvas.ctx.getImageData)).not.toHaveBeenCalled();
  });
});

/**
 * A deterministic, high-contrast field for the tests below: a fixed-seed linear congruential
 * generator (never `Math.random`) fills R, G and B, and every eleventh texel is translucent so the
 * alpha path is exercised too. Strong texture matters: on a smooth field an unsharp mask changes
 * almost nothing and a test of WHERE it changed pixels would assert nothing.
 */
const texturedField = (size: Size): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(size.width * size.height * 4);
  let state = 12345;
  const next = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 24;
  };
  for (let pixel = 0; pixel < size.width * size.height; pixel++) {
    data[pixel * 4] = next();
    data[pixel * 4 + 1] = next();
    data[pixel * 4 + 2] = next();
    data[pixel * 4 + 3] = pixel % 11 === 0 ? 96 : 255;
  }
  return data;
};

/** FNV-1a over the bytes: a compact, order-sensitive fingerprint for a pinned golden output. */
const fingerprint = (data: Uint8ClampedArray): number => {
  let hash = 0x811c9dc5;
  for (const byte of data) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return hash;
};

describe('sharpen legacy whole-layer form is byte-identical to before the stroke form existed', () => {
  const size: Size = { width: 12, height: 10 };
  const field = texturedField(size);
  const strokeOnlyFields = { size: 6, hardness: 0, strength: 80, selection: undefined };

  // GOLDENS, captured from `sharpen.ts` BEFORE the stroke form was added. Every history entry
  // recorded without `points` replays through this path, so these bytes may not move.
  const GOLDEN_AMOUNT_120_RADIUS_2 = 2812142608;
  const GOLDEN_AMOUNT_500_RADIUS_1 = 4030818164;

  it('pins the box unsharp mask output for two whole-layer settings', () => {
    expect(fingerprint(sharpenWith(field, { amount: 120, radius: 2 }, size).pixels)).toBe(GOLDEN_AMOUNT_120_RADIUS_2);
    expect(fingerprint(sharpenWith(field, { amount: 500, radius: 1 }, size).pixels)).toBe(GOLDEN_AMOUNT_500_RADIUS_1);
  });

  it('ignores every stroke-only field when there are no points', () => {
    expect(fingerprint(sharpenWith(field, { amount: 120, radius: 2, ...strokeOnlyFields }, size).pixels)).toBe(
      GOLDEN_AMOUNT_120_RADIUS_2
    );
    expect(
      fingerprint(sharpenWith(field, { amount: 120, radius: 2, ...strokeOnlyFields, points: [] }, size).pixels)
    ).toBe(GOLDEN_AMOUNT_120_RADIUS_2);
  });

  it('keeps a recorded entry that has points but no strength on the whole-layer path, as it replays today', () => {
    // The shape the removed first focus-stroke build recorded: `points` and a frame, but no
    // `strength`. HEAD ignores `points` entirely, so replaying such an entry must not start
    // painting a brush stroke now.
    const recorded = {
      amount: 120,
      radius: 2,
      points: [{ x: 4, y: 4 }],
      rasterBounds: { x: 0, y: 0, width: 12, height: 10 },
    };
    expect(fingerprint(sharpenWith(field, recorded as Partial<SharpenToolArgs>, size).pixels)).toBe(
      GOLDEN_AMOUNT_120_RADIUS_2
    );
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['null', null],
  ])(
    'keeps a stroke with a %s strength on the whole-layer path, as its JSON round trip replays',
    (_label, strength) => {
      // JSON writes NaN and Infinity as null, and a recorded null strength has always replayed
      // whole-layer, so a stroke that carried one must classify the same way when it is made.
      const args = { amount: 120, radius: 2, points: [{ x: 4, y: 4 }], size: 6, hardness: 50, strength };
      expect(fingerprint(sharpenWith(field, args as unknown as Partial<SharpenToolArgs>, size).pixels)).toBe(
        GOLDEN_AMOUNT_120_RADIUS_2
      );
    }
  );

  it('reads and writes the whole frame exactly once, as before', () => {
    const canvas = sharpenWith(field, { amount: 120, radius: 2 }, size);
    expect(RecordingOffscreenCanvas.instances).toHaveLength(1);
    expect(vi.mocked(canvas.ctx.getImageData)).toHaveBeenCalledTimes(1);
    // One `putImageData` per output row, which is the row-streaming contract.
    expect(vi.mocked(canvas.ctx.putImageData)).toHaveBeenCalledTimes(size.height);
  });
});

describe('sharpen stroke strength mapping (app-defined)', () => {
  // [strength, radius px, amount %]. Literal on purpose: this table IS the pinned mapping, so a
  // retuned constant or a changed rounding rule fails here and not silently in saved documents.
  const MAPPING: ReadonlyArray<readonly [number, number, number]> = [
    [1, 0.5, 3],
    [10, 0.7, 30],
    [25, 0.9, 75],
    [50, 1.3, 150],
    [75, 1.6, 225],
    [100, 2, 300],
  ];

  it.each(MAPPING)('strength %i runs radius %f and amount %i', (strength, radius, amount) => {
    expect(sharpenStrokeParams(strength)).toEqual({ radius, amount });
  });

  it('rounds the radius half up to a tenth, and the amount to a whole percent', () => {
    // 15 * 10 / 100 = 1.5 tenths -> 2, not 1; 15 * 30 / 100 = 4.5 -> 5. Half-down or floor
    // rounding would read 0.6 and 0.9 here.
    expect(sharpenStrokeParams(10)!.radius).toBe(0.7);
    expect(sharpenStrokeParams(30)!.radius).toBe(1);
    // 3 * 0.5 = 1.5 -> 2.
    expect(sharpenStrokeParams(0.5)!.amount).toBe(2);
  });

  it('is monotonic in strength and stays inside the unsharp mask range', () => {
    let previous = sharpenStrokeParams(1)!;
    for (let strength = 2; strength <= 100; strength++) {
      const current = sharpenStrokeParams(strength)!;
      expect(current.radius).toBeGreaterThanOrEqual(previous.radius);
      expect(current.amount).toBeGreaterThanOrEqual(previous.amount);
      expect(Number.isInteger(current.amount)).toBe(true);
      expect(current.radius).toBeGreaterThanOrEqual(0.1);
      expect(current.amount).toBeLessThanOrEqual(500);
      previous = current;
    }
  });

  it('answers null (no work) for zero, negative and non-finite strength, and clamps a finite one above 100', () => {
    expect(sharpenStrokeParams(0)).toBeNull();
    expect(sharpenStrokeParams(-5)).toBeNull();
    expect(sharpenStrokeParams(Number.NaN)).toBeNull();
    expect(sharpenStrokeParams(Number.POSITIVE_INFINITY)).toBeNull();
    expect(sharpenStrokeParams(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(sharpenStrokeParams(250)).toEqual({ radius: 2, amount: 300 });
  });

  it('gives a tiny positive strength a legal amount rather than a rejected zero', () => {
    expect(sharpenStrokeParams(0.01)).toEqual({ radius: 0.5, amount: 1 });
  });
});

describe('sharpen stroke form', () => {
  const frame: Size = { width: 32, height: 24 };
  const field = texturedField(frame);
  const MAPPING: ReadonlyArray<readonly [number, number, number]> = [
    [1, 0.5, 3],
    [10, 0.7, 30],
    [25, 0.9, 75],
    [50, 1.3, 150],
    [75, 1.6, 225],
    [100, 2, 300],
  ];
  const sweep: Point[] = [
    { x: 8, y: 12 },
    { x: 24, y: 12 },
  ];

  type StrokeArgs = Partial<SharpenToolArgs>;
  const stroke = (args: StrokeArgs, source = field, size = frame) =>
    sharpenWith(source, { points: sweep, size: 10, hardness: 100, strength: 100, ...args }, size);

  /**
   * The oracle: the WHOLE frame run through the deterministic unsharp mask with the literal
   * radius and amount from the pinned table, lerped through the coverage by `blendThroughCoverage`.
   * The processor filters only a padded part of the frame, and this proves it agrees with
   * filtering all of it.
   */
  const reference = (
    args: { points: Point[]; size: number; hardness: number; strength: number; selection?: SelectionProcessorSnapshot },
    radius: number,
    amount: number
  ): Uint8ClampedArray => {
    const coverage = focusStrokeCoverage(
      frame,
      args.points,
      { size: args.size, hardness: args.hardness },
      args.selection
    );
    if (!coverage) return new Uint8ClampedArray(field);
    const whole = unsharpMask({ width: frame.width, height: frame.height, data: field }, amount, radius, 0).data;
    return blendThroughCoverage(field, whole, coverage, args.strength);
  };

  beforeEach(() => {
    vi.mocked(unsharpMask).mockClear();
  });

  const rect = (x: number, y: number, width: number, height: number) =>
    ({
      points: [
        [
          { x, y },
          { x: x + width, y },
          { x: x + width, y: y + height },
          { x, y: y + height },
        ],
      ],
      featherRadius: 0,
      antiAlias: false,
    }) as unknown as SelectionProcessorSnapshot;

  /**
   * A stroke under a selection. The selection rasterizer draws its polygon on a scratch canvas of
   * its own, so, exactly as `selection-clip.tonal-gradient.test.ts` does, only the FIRST canvas
   * made in a run (the processor's output) gets a context and every later one answers `null`, which
   * sends the rasterizer down its CPU fallback. Run this before computing any reference mask.
   */
  const strokeUnderSelection = (args: StrokeArgs): RecordingOffscreenCanvas => {
    class FirstCanvasOnly extends RecordingOffscreenCanvas {
      override getContext(): MockCtx {
        return (RecordingOffscreenCanvas.instances[0] === this ? this.ctx : null) as unknown as MockCtx;
      }
    }
    RecordingOffscreenCanvas.instances = [];
    vi.stubGlobal('OffscreenCanvas', FirstCanvasOnly as unknown as typeof OffscreenCanvas);

    const [canvas] = sharpen({ size: frame, bitmap: sourceBitmap(field, frame) })({
      amount: 50,
      radius: 2,
      toolName: 'sharpen',
      points: sweep,
      size: 10,
      hardness: 100,
      strength: 100,
      ...args,
    });
    expect(canvas).toBe(RecordingOffscreenCanvas.instances[0]);
    return canvas as unknown as RecordingOffscreenCanvas;
  };

  it.each(MAPPING)(
    'at strength %i equals the whole-frame filter blended through the coverage',
    (strength, radius, amount) => {
      for (const hardness of [0, 50, 100]) {
        const args = { points: sweep, size: 10, hardness, strength };
        expect(Array.from(stroke({ hardness, strength }).pixels), `hardness ${hardness}`).toEqual(
          Array.from(reference(args, radius, amount))
        );
      }
    }
  );

  it('hands the kernel the amount and radius the strength mapping names, with no threshold', () => {
    stroke({ strength: 50 });

    expect(vi.mocked(unsharpMask)).toHaveBeenCalledTimes(1);
    const [, amount, radius, threshold] = vi.mocked(unsharpMask).mock.calls[0]!;
    expect({ amount, radius, threshold }).toEqual({ amount: 150, radius: 1.3, threshold: 0 });
  });

  it('allocates two arrays of the region, the copy and the blur the mask is combined into, and no third to blend into', () => {
    stroke({ strength: 50 });
    const image = vi.mocked(unsharpMask).mock.calls[0]![0];
    const regionBytes = image.width * image.height * 4;
    // The frame is larger than the region, so the canvas's own arrays are not counted.
    expect(regionBytes).toBeLessThan(frame.width * frame.height * 4);

    const lengths: number[] = [];
    class Counted extends Uint8ClampedArray {
      constructor(...args: ConstructorParameters<typeof Uint8ClampedArray>) {
        super(...args);
        lengths.push(this.length);
      }
    }
    vi.stubGlobal('Uint8ClampedArray', Counted);
    stroke({ strength: 50 });

    // The region copy and the Gaussian's output, which the unsharp mask writes into. A blend clone is a third.
    expect(lengths.filter((length) => length === regionBytes)).toHaveLength(2);
  });

  it('is deterministic: two runs over the same source give identical bytes', () => {
    const first = stroke({});
    const second = stroke({});

    expect(second).not.toBe(first);
    expect(Array.from(second.pixels)).toEqual(Array.from(first.pixels));
    expect(fingerprint(second.pixels)).toBe(fingerprint(first.pixels));
  });

  it('changes pixels inside the footprint and leaves every pixel outside it bit-identical', () => {
    const coverage = focusStrokeCoverage(frame, sweep, { size: 10, hardness: 100 })!;
    const out = stroke({}).pixels;

    let changedInside = 0;
    for (let pixel = 0; pixel < frame.width * frame.height; pixel++) {
      const same = [0, 1, 2, 3].every((channel) => out[pixel * 4 + channel] === field[pixel * 4 + channel]);
      if (coverage[pixel] > 0) {
        if (!same) changedInside++;
      } else {
        expect(same, `pixel ${pixel} is outside the footprint`).toBe(true);
      }
    }
    expect(changedInside).toBeGreaterThan(50);
  });

  it('does not read the legacy amount and radius once there are points', () => {
    const base = Array.from(stroke({}).pixels);

    expect(Array.from(stroke({ amount: 500, radius: 40 }).pixels)).toEqual(base);
    expect(Array.from(stroke({ amount: 0, radius: 0 }).pixels)).toEqual(base);
    // And it is not the whole-layer filter: that would move texels far outside the brush.
    const wholeLayer = sharpenWith(field, { amount: 120, radius: 2 }, frame).pixels;
    expect(Array.from(wholeLayer)).not.toEqual(base);
  });

  it('filters only the stroke bounds padded by the kernel reach, yet matches filtering the whole frame', () => {
    // One dab of size 10 at (16, 12): the half-open disc covers x 12..20 and y 8..16. Strength 100
    // is radius 2, so the kernel reach is ceil(3 * 2) = 6 and the region is x 6..26, y 2..22.
    const click = { points: [{ x: 16, y: 12 }], size: 10, hardness: 100, strength: 100 };
    const out = stroke(click).pixels;

    const image = vi.mocked(unsharpMask).mock.calls[0]![0];
    expect({ width: image.width, height: image.height }).toEqual({ width: 21, height: 21 });
    expect(Array.from(out)).toEqual(Array.from(reference(click, 2, 300)));
  });

  it('clamps the padded region to the frame, so edge and corner strokes still match the whole frame', () => {
    const placements: Point[][] = [
      [{ x: 2, y: 2 }],
      [{ x: 30, y: 22 }],
      [{ x: 0, y: 12 }],
      [{ x: 31, y: 0 }],
      [
        { x: 3, y: 20 },
        { x: 28, y: 3 },
      ],
    ];
    for (const points of placements) {
      const args = { points, size: 10, hardness: 50, strength: 100 };
      expect(Array.from(stroke(args).pixels), JSON.stringify(points)).toEqual(Array.from(reference(args, 2, 300)));
    }

    // The corner click: x and y 0..6 covered, padded by 6 and clamped to the frame at 0.
    vi.mocked(unsharpMask).mockClear();
    stroke({ points: [{ x: 2, y: 2 }] });
    const image = vi.mocked(unsharpMask).mock.calls[0]![0];
    expect({ width: image.width, height: image.height }).toEqual({ width: 13, height: 13 });
  });

  it('leaves a soft edge at hardness 0 and a pure two-valued edge at hardness 100', () => {
    const whole = unsharpMask({ width: frame.width, height: frame.height, data: field }, 300, 2, 0).data;
    const classify = (hardness: number) => {
      const out = stroke({ hardness }).pixels;
      let intermediate = 0;
      for (let i = 0; i < out.length; i++) {
        if (out[i] !== field[i] && out[i] !== whole[i]) intermediate++;
      }
      return intermediate;
    };

    expect(classify(100)).toBe(0);
    expect(classify(0)).toBeGreaterThan(20);
  });

  it('blends every channel as round(source + (filtered - source) * coverage * strength / 100)', () => {
    // An oracle that restates the arithmetic rather than calling `blendThroughCoverage`, so the
    // rounding rule is pinned at the tool as well as in its own module: a replayed stroke must
    // land on the bytes the drag showed.
    const args = { points: sweep, size: 12, hardness: 30, strength: 60 };
    const out = stroke(args).pixels;
    const coverage = focusStrokeCoverage(frame, sweep, { size: 12, hardness: 30 })!;
    const params = sharpenStrokeParams(60)!;
    const whole = unsharpMask(
      { width: frame.width, height: frame.height, data: field },
      params.amount,
      params.radius,
      0
    ).data;

    let fractional = 0;
    for (let pixel = 0; pixel < coverage.length; pixel++) {
      const weight = coverage[pixel] * (args.strength / 100);
      if (weight > 0 && weight < 1) fractional++;
      for (let channel = 0; channel < 4; channel++) {
        const index = pixel * 4 + channel;
        const expected = weight > 0 ? Math.round(field[index] + (whole[index] - field[index]) * weight) : field[index];
        expect(out[index], `pixel ${pixel} channel ${channel}`).toBe(expected);
      }
    }
    // Most of a soft stroke is partial coverage, so the rounding is exercised and not vacuous.
    expect(fractional).toBeGreaterThan(40);
  });

  it('writes the full filtered pixel at the centre of a hardness 0 dab at strength 100', () => {
    const whole = unsharpMask({ width: frame.width, height: frame.height, data: field }, 300, 2, 0).data;
    const out = stroke({ points: [{ x: 16, y: 12 }], hardness: 0 }).pixels;
    const centre = (12 * frame.width + 16) * 4;

    expect(Array.from(out.subarray(centre, centre + 4))).toEqual(Array.from(whole.subarray(centre, centre + 4)));
  });

  it('is the identity at strength 0 and below it, and does no filtering', () => {
    for (const strength of [0, -20]) {
      expect(Array.from(stroke({ strength }).pixels), `strength ${strength}`).toEqual(Array.from(field));
    }
    expect(vi.mocked(unsharpMask)).not.toHaveBeenCalled();
  });

  it('treats a strength above 100 as 100', () => {
    expect(Array.from(stroke({ strength: 400 }).pixels)).toEqual(Array.from(stroke({ strength: 100 }).pixels));
  });

  it('scales the effect with strength: half strength moves a pixel about half as far as full strength', () => {
    const half = stroke({ points: [{ x: 16, y: 12 }], hardness: 100, strength: 50 }).pixels;
    const expected = reference({ points: [{ x: 16, y: 12 }], size: 10, hardness: 100, strength: 50 }, 1.3, 150);
    expect(Array.from(half)).toEqual(Array.from(expected));
    expect(Array.from(half)).not.toEqual(Array.from(stroke({ points: [{ x: 16, y: 12 }] }).pixels));
  });

  it('clips the stroke to the selection it started under', () => {
    const selection = rect(0, 0, 16, 24);
    const args = { points: sweep, size: 10, hardness: 100, strength: 100, selection };
    const unclipped = stroke({}).pixels;
    const out = strokeUnderSelection({ selection }).pixels;

    let changedInside = 0;
    for (let y = 0; y < frame.height; y++) {
      for (let x = 0; x < frame.width; x++) {
        const offset = (y * frame.width + x) * 4;
        const same = [0, 1, 2, 3].every((channel) => out[offset + channel] === field[offset + channel]);
        if (x >= 16) expect(same, `(${x}, ${y}) is outside the selection`).toBe(true);
        else if (!same) changedInside++;
      }
    }
    expect(changedInside).toBeGreaterThan(20);
    expect(Array.from(out)).toEqual(Array.from(reference(args, 2, 300)));
    // And the unclipped stroke does reach the excluded half, so the assertion above is not vacuous.
    expect(Array.from(unclipped)).not.toEqual(Array.from(out));
  });

  it('returns the source untouched, and filters nothing, when the selection excludes the whole stroke', () => {
    const out = strokeUnderSelection({ selection: rect(0, 20, 32, 4) }).pixels;

    expect(Array.from(out)).toEqual(Array.from(field));
    expect(vi.mocked(unsharpMask)).not.toHaveBeenCalled();
  });

  it('is the identity for points entirely outside the frame, and does not throw', () => {
    for (const points of [[{ x: -50, y: -50 }], [{ x: 1000, y: 5 }], [{ x: 5, y: -300 }]]) {
      expect(Array.from(stroke({ points }).pixels), JSON.stringify(points)).toEqual(Array.from(field));
    }
    expect(vi.mocked(unsharpMask)).not.toHaveBeenCalled();
  });

  it('paints the part of a stroke that overlaps the frame when its centre is outside it', () => {
    const args = { points: [{ x: -2, y: 12 }], size: 14, hardness: 100, strength: 100 };
    const out = stroke(args).pixels;

    expect(Array.from(out)).toEqual(Array.from(reference(args, 2, 300)));
    expect(Array.from(out)).not.toEqual(Array.from(field));
  });

  it('falls back to the engine default tip when size or hardness is not a number, rather than hanging', () => {
    const base = { points: [{ x: 16, y: 12 }], strength: 100 };
    const nonFinite = stroke({ ...base, size: Number.NaN, hardness: Number.NaN }).pixels;
    const defaults = stroke({ ...base, size: BRUSH_SIZE_DEFAULT, hardness: 100 }).pixels;

    expect(Array.from(nonFinite)).toEqual(Array.from(defaults));
    expect(Array.from(nonFinite)).not.toEqual(Array.from(field));
  });

  it('draws a single point as a dab, and a long fast drag as an unbroken line', () => {
    const click = stroke({ points: [{ x: 16, y: 12 }] }).pixels;
    expect(Array.from(click)).not.toEqual(Array.from(field));

    const drag = stroke({
      points: [
        { x: 4, y: 12 },
        { x: 28, y: 12 },
      ],
      size: 6,
    }).pixels;
    const coverage = focusStrokeCoverage(
      frame,
      [
        { x: 4, y: 12 },
        { x: 28, y: 12 },
      ],
      { size: 6, hardness: 100 }
    )!;
    const whole = unsharpMask({ width: frame.width, height: frame.height, data: field }, 300, 2, 0).data;
    for (let x = 4; x <= 28; x++) {
      const pixel = 12 * frame.width + x;
      expect(coverage[pixel]).toBeGreaterThan(0);
      expect(Array.from(drag.subarray(pixel * 4, pixel * 4 + 4)), `x ${x}`).toEqual(
        Array.from(whole.subarray(pixel * 4, pixel * 4 + 4))
      );
    }
  });

  it('uses no canvas filter and allocates no scratch surface', () => {
    const canvas = stroke({});

    expect(RecordingOffscreenCanvas.instances).toHaveLength(1);
    expect((canvas.ctx as unknown as { filter: string }).filter).toBe('');
    expect(canvas.ctx.clip).not.toHaveBeenCalled();
  });

  it('reads the frame once, writes it once, and does not modify its source or its args', () => {
    const before = new Uint8ClampedArray(field);
    const points: Point[] = [
      { x: 8, y: 12 },
      { x: 24, y: 12 },
    ];
    const selection = rect(0, 0, 16, 24);
    const selectionBefore = JSON.stringify(selection);
    const canvas = strokeUnderSelection({ points, selection });

    expect(vi.mocked(canvas.ctx.getImageData)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(canvas.ctx.putImageData)).toHaveBeenCalledTimes(1);
    expect(Array.from(field)).toEqual(Array.from(before));
    expect(points).toEqual([
      { x: 8, y: 12 },
      { x: 24, y: 12 },
    ]);
    expect(JSON.stringify(selection)).toBe(selectionBefore);
  });

  it('returns the drawn source when the canvas cannot read back, as the whole-layer form does', () => {
    vi.unstubAllGlobals();
    class NoReadBackOffscreenCanvas extends RecordingOffscreenCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        this.ctx.getImageData = undefined as unknown as MockCtx['getImageData'];
        this.ctx.putImageData = undefined as unknown as MockCtx['putImageData'];
      }
    }
    vi.stubGlobal('OffscreenCanvas', NoReadBackOffscreenCanvas as unknown as typeof OffscreenCanvas);

    const [canvas] = sharpen({ size: frame, bitmap: sourceBitmap(field, frame) })({
      amount: 50,
      radius: 2,
      toolName: 'sharpen',
      points: sweep,
      size: 10,
      hardness: 100,
      strength: 100,
    });

    expect(canvas).toBeInstanceOf(NoReadBackOffscreenCanvas);
    expect(Array.from((canvas as unknown as RecordingOffscreenCanvas).pixels)).toEqual(Array.from(field));
    expect(vi.mocked(unsharpMask)).not.toHaveBeenCalled();
  });
});
