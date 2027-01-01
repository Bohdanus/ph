import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eraser, ERASER_HARDNESS_DEFAULT, type EraserToolArgs } from '../eraser.ts';
import { createPixelCanvasContext } from '../../test/setup.ts';
import {
  BRUSH_HARDNESS_DEFAULT,
  BRUSH_HARDNESS_MAX,
  BRUSH_HARDNESS_MIN,
  BRUSH_OPACITY_DEFAULT,
  BRUSH_SIZE_DEFAULT,
  BRUSH_SPACING_DEFAULT,
  tipAlphaAt,
} from '../../util/brush-engine.ts';
import { defaultSettings } from '../settings.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import type { Point } from '../../contexts/general-types.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';

/**
 * The Brush eraser is a question about PIXELS, not about state.
 *
 * Every assertion in this file reads the committed raster's alpha channel and asks what the
 * boundary between erased and untouched looks like. A mode flag, a `disabled` attribute or a
 * `hardness` field in the args all pass while the stroke comes out a one-pixel stair-step, which
 * is the defect: Photoshop's Brush eraser "erases pixels with adjustable softness and opacity
 * settings", so the softness has to be in the buffer the processor returns.
 *
 * The recorder is the pixel-capable `OffscreenCanvas` from `smudge.test.ts`. The global stub in
 * `src/test/setup.ts` has no handle on its instances and a `getImageData` that always answers
 * with a zeroed buffer, so against it every assertion here would be asserting nothing.
 */
class RecordingOffscreenCanvas {
  static instances: RecordingOffscreenCanvas[] = [];

  width: number;
  height: number;
  readonly pixels: Uint8ClampedArray;
  readonly ctx: CanvasRenderingContext2D;

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.ceil(width));
    this.height = Math.max(1, Math.ceil(height));
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);

    const ctx = createPixelCanvasContext(this);
    vi.mocked(ctx.drawImage).mockImplementation(((source: unknown) => {
      const drawn = source as { pixels: Uint8ClampedArray };
      this.pixels.set(drawn.pixels.subarray(0, this.pixels.length));
    }) as unknown as CanvasRenderingContext2D['drawImage']);
    // A COPY of the rectangle asked for, because a real `getImageData` copies.
    vi.mocked(ctx.getImageData).mockImplementation(((x: number, y: number, columns: number, rows: number) => {
      const data = new Uint8ClampedArray(columns * rows * 4);
      for (let row = 0; row < rows; row++) {
        const from = ((y + row) * this.width + x) * 4;
        data.set(this.pixels.subarray(from, from + columns * 4), row * columns * 4);
      }
      return { data, width: columns, height: rows, colorSpace: 'srgb' } as ImageData;
    }) as unknown as CanvasRenderingContext2D['getImageData']);
    vi.mocked(ctx.putImageData).mockImplementation(((image: ImageData, x: number, y: number) => {
      for (let row = 0; row < image.height; row++) {
        const from = row * image.width * 4;
        const to = (y + row) * this.width * 4 + x * 4;
        this.pixels.set(image.data.subarray(from, from + image.width * 4), to);
      }
    }) as unknown as CanvasRenderingContext2D['putImageData']);

    this.ctx = ctx;
    RecordingOffscreenCanvas.instances.push(this);
  }

  getContext(): CanvasRenderingContext2D {
    return this.ctx;
  }
}

/** A red source raster, optionally translucent, the way a raster commit hands the processor the layer. */
const sourceRaster = (width: number, height: number, alpha = 255): OffscreenCanvas => {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 255;
    pixels[i + 1] = 0;
    pixels[i + 2] = 0;
    pixels[i + 3] = alpha;
  }
  // Typed as an `OffscreenCanvas` because that is the union arm the recorder's `drawImage`
  // implementation reads its `pixels` from; the object carries exactly the one field it uses.
  return { pixels } as unknown as OffscreenCanvas;
};

const SIZE = { width: 41, height: 41 };
const CENTRE = 20;

const eraserArgs = (overrides: Partial<EraserToolArgs> = {}): ToolArgs =>
  ({
    ...defaultSettings.eraser,
    // Keep these existing pixel tests pinned to the pre-Flow renderer. New strokes and the
    // Flow-aware cases below opt in explicitly; an absent field is the durable-history contract.
    flow: undefined,
    toolName: 'eraser',
    points: [{ x: CENTRE, y: CENTRE }],
    ...overrides,
  }) as unknown as ToolArgs;

/** Run one stroke and return the committed RGBA raster. */
const erasedPixels = (args: ToolArgs, source = sourceRaster(SIZE.width, SIZE.height)): Uint8ClampedArray => {
  RecordingOffscreenCanvas.instances = [];
  eraser({ size: SIZE, bitmap: source })(args);
  // A selection snapshot rasterizes through a second canvas; the processor's returned canvas is
  // always the first allocation in this harness.
  return new Uint8ClampedArray(RecordingOffscreenCanvas.instances[0]!.pixels);
};

/** Run one stroke and return the ALPHA channel of the committed raster. */
const erasedAlpha = (args: ToolArgs): Uint8ClampedArray => {
  const pixels = erasedPixels(args);
  const alpha = new Uint8ClampedArray(SIZE.width * SIZE.height);
  for (let i = 0, a = 3; a < pixels.length; i++, a += 4) alpha[i] = pixels[a];
  return alpha;
};

const alphaAt = (alpha: Uint8ClampedArray, x: number, y: number) => alpha[y * SIZE.width + x];

/** The alpha across the horizontal diameter of the stroke, centre outwards. */
const diameter = (alpha: Uint8ClampedArray) =>
  Array.from({ length: SIZE.width - CENTRE }, (_, i) => alphaAt(alpha, CENTRE + i, CENTRE));

/** Strictly between fully erased and fully untouched — the soft edge, by definition. */
const partial = (values: number[]) => values.filter((value) => value > 0 && value < 255);

beforeEach(() => {
  RecordingOffscreenCanvas.instances = [];
  vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the Brush eraser tip', () => {
  it('leaves a soft edge, with intermediate alpha between the erased core and the untouched rim', () => {
    const alpha = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, hardness: 50, alpha: 1 }));
    const ramp = diameter(alpha);

    // The core is erased and the far rim is untouched...
    expect(alphaAt(alpha, CENTRE, CENTRE)).toBe(0);
    expect(alphaAt(alpha, SIZE.width - 1, CENTRE)).toBe(255);

    // ...and something between them is neither, which is the whole claim. A hard edge has no
    // such pixel: `ctx.stroke()` writes 0 and 255 and nothing in between, at any opacity.
    expect(partial(ramp).length).toBeGreaterThan(2);
  });

  it('ramps monotonically outward, so the softness is falloff and not noise', () => {
    const ramp = diameter(erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, hardness: 50, alpha: 1 })));

    // The endpoints first: without them a stroke that erased nothing at all is "monotone", which
    // is the failure this whole file exists to catch rather than a pass.
    expect(ramp[0]).toBe(0);
    expect(ramp[ramp.length - 1]).toBe(255);
    for (let i = 1; i < ramp.length; i++) {
      expect(ramp[i]).toBeGreaterThanOrEqual(ramp[i - 1]);
    }
  });

  it('reads as hard at Hardness 100, which is what makes the control a control', () => {
    const ramp = diameter(
      erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, hardness: BRUSH_HARDNESS_MAX, alpha: 1 }))
    );

    // Still not a `ctx.stroke()`: a stamped disc is a disc, so the row through its centre is
    // erased out to the tip radius either way. What Hardness 100 removes is the ramp.
    expect(partial(ramp).length).toBeLessThanOrEqual(1);
    expect(alphaAt(erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, hardness: 100 })), CENTRE + 4, CENTRE)).toBe(
      0
    );
  });

  it('agrees with the shared falloff, so the tip is the engine tip and not a second curve', () => {
    const tip = 21;
    const alpha = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: tip, hardness: 50, alpha: 1 }));

    for (let offset = 0; offset <= Math.floor(tip / 2); offset++) {
      const expected = 255 * (1 - tipAlphaAt(offset, tip / 2, 50));
      expect(alphaAt(alpha, CENTRE + offset, CENTRE)).toBeCloseTo(expected, 0);
    }
  });

  it('erases a click, which a zero-length `ctx.stroke()` cannot do', () => {
    // One point, no travel. The tip engine emits a dab for it; the legacy path draws nothing.
    const alpha = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, points: [{ x: CENTRE, y: CENTRE }] }));

    expect(alphaAt(alpha, CENTRE, CENTRE)).toBe(0);
  });

  it('clips the erase to the selection snapshot carried by the stroke', () => {
    const originalGetContext = RecordingOffscreenCanvas.prototype.getContext;
    const getContextSpy = vi.spyOn(RecordingOffscreenCanvas.prototype, 'getContext').mockImplementation(function (
      this: RecordingOffscreenCanvas
    ) {
      if (RecordingOffscreenCanvas.instances.length > 1) return null as unknown as CanvasRenderingContext2D;
      return originalGetContext.call(this);
    });

    let alpha: ReturnType<typeof erasedAlpha>;
    try {
      alpha = erasedAlpha(
        eraserArgs({
          mode: 'brush',
          lineWidth: 21,
          hardness: BRUSH_HARDNESS_MAX,
          selection: {
            points: [
              { x: 12, y: 12 },
              { x: 28, y: 12 },
              { x: 28, y: 28 },
              { x: 12, y: 28 },
            ],
            featherRadius: 0,
            antiAlias: false,
          },
        })
      );
    } finally {
      getContextSpy.mockRestore();
    }

    expect(alphaAt(alpha, CENTRE, CENTRE)).toBe(0);
    expect(alphaAt(alpha, 6, CENTRE)).toBe(255);
  });

  it('clips the erase through a positioned packed-mask selection', () => {
    const originalGetContext = RecordingOffscreenCanvas.prototype.getContext;
    const getContextSpy = vi.spyOn(RecordingOffscreenCanvas.prototype, 'getContext').mockImplementation(function (
      this: RecordingOffscreenCanvas
    ) {
      if (RecordingOffscreenCanvas.instances.length > 1) return null as unknown as CanvasRenderingContext2D;
      return originalGetContext.call(this);
    });
    const rasterMask = encodeRasterSelectionMask(new Uint8Array(16 * 16).fill(1), 16, 16, {
      x: 0,
      y: 0,
      width: 16,
      height: 16,
    })!;

    let alpha: ReturnType<typeof erasedAlpha>;
    try {
      alpha = erasedAlpha(
        eraserArgs({
          mode: 'brush',
          lineWidth: 21,
          hardness: BRUSH_HARDNESS_MAX,
          selection: {
            points: [],
            rasterMask: { ...rasterMask, x: 12, y: 12 },
            featherRadius: 0,
            antiAlias: false,
          },
        })
      );
    } finally {
      getContextSpy.mockRestore();
    }

    expect(alphaAt(alpha, CENTRE, CENTRE)).toBe(0);
    expect(alphaAt(alpha, 6, CENTRE)).toBe(255);
  });

  it('softens a whole stroke, not just its first dab', () => {
    const points: Point[] = [
      { x: 4, y: CENTRE },
      { x: 20, y: CENTRE },
      { x: 36, y: CENTRE },
    ];
    const alpha = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, hardness: 50, points }));

    // Across the path the dabs overlap until the core saturates, which is what a stroke is. The
    // edge has to be soft on the OTHER axis, and it has to be soft at the midpoint — a position
    // `brushDabCenters` never emitted, since spacing 25% of a 21px tip is 5.25px and 20 is not a
    // multiple of it away from either end. Sampled across the falloff band, not the core: a hard
    // core is what both modes have, and reading it would prove nothing.
    const acrossMidStroke = Array.from({ length: 6 }, (_, i) => alphaAt(alpha, 20, 9 + i));
    expect(partial(acrossMidStroke).length).toBeGreaterThan(1);
    expect(alphaAt(alpha, 20, CENTRE)).toBe(0);
    expect(alphaAt(alpha, 20, 0)).toBe(255);
  });

  it('scales the erase with Opacity, and leaves the layer alone at 0', () => {
    const full = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, hardness: 50, alpha: 1 }));
    const half = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, hardness: 50, alpha: 0.5 }));
    const none = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, hardness: 50, alpha: 0 }));

    expect(alphaAt(half, CENTRE + 8, CENTRE)).toBeGreaterThan(alphaAt(full, CENTRE + 8, CENTRE));
    expect(alphaAt(none, CENTRE, CENTRE)).toBe(255);
  });
});

describe('the Brush eraser live preview (PEWORK-234)', () => {
  const points: Point[] = [
    { x: 4, y: CENTRE },
    { x: 13, y: CENTRE + 3 },
    { x: 22, y: CENTRE - 2 },
    { x: 34, y: CENTRE + 1 },
  ];
  const strokeArgs = (count: number) =>
    eraserArgs({ mode: 'brush', lineWidth: 15, hardness: 30, alpha: 0.7, points: points.slice(0, count) });

  it('ignores a previous preview canvas: every render starts from the committed raster', () => {
    // A fully erased "previous preview" must not leak into the output.
    const previousCanvas = sourceRaster(SIZE.width, SIZE.height, 0);
    RecordingOffscreenCanvas.instances = [];
    // The field no longer exists on ProcessorToolParams (PEWORK-236); a stale caller passing it anyway
    // must still get the committed raster.
    const stale = { size: SIZE, bitmap: sourceRaster(SIZE.width, SIZE.height), previousCanvas } as Parameters<
      typeof eraser
    >[0];
    eraser(stale)(strokeArgs(points.length));
    const withPrevious = new Uint8ClampedArray(RecordingOffscreenCanvas.instances[0]!.pixels);
    expect(Array.from(withPrevious)).toEqual(Array.from(erasedPixels(strokeArgs(points.length))));
  });

  it('documents why the preview may not extend itself: the old segment-by-segment extension differs from the commit', () => {
    const committed = erasedPixels(strokeArgs(points.length));
    // What the old incremental path built: each move erased only the appended segment (from the
    // shared endpoint) over the previous preview. Soft tip + Opacity 0.7 makes the re-stamped
    // endpoint and the restarted spacing visible, so this control must differ from the commit.
    let extended = erasedPixels(strokeArgs(2));
    for (let count = 3; count <= points.length; count += 1) {
      const previous = { pixels: extended } as unknown as OffscreenCanvas;
      extended = erasedPixels(
        eraserArgs({ mode: 'brush', lineWidth: 15, hardness: 30, alpha: 0.7, points: points.slice(count - 2, count) }),
        previous
      );
    }
    expect(Array.from(extended)).not.toEqual(Array.from(committed));
    // The preview now re-renders the whole point list from the committed raster at every move, so
    // its last frame is the commit itself; the routing test in useLayer.lifecycle pins that call.
  });
});

describe('Flow-aware Brush and Pencil strokes', () => {
  const revisitedCentre: Point[] = [
    { x: CENTRE, y: CENTRE },
    { x: CENTRE + 24, y: CENTRE },
    { x: CENTRE, y: CENTRE },
  ];

  it('builds coverage with repeated low-Flow dabs while staying under the per-stroke Opacity ceiling', () => {
    const oneDab = erasedAlpha(
      eraserArgs({
        mode: 'brush',
        lineWidth: 21,
        hardness: BRUSH_HARDNESS_MAX,
        spacing: 100,
        alpha: 1,
        flow: 25,
        points: [{ x: CENTRE, y: CENTRE }],
      })
    );
    const builtUp = erasedAlpha(
      eraserArgs({
        mode: 'brush',
        lineWidth: 21,
        hardness: BRUSH_HARDNESS_MAX,
        spacing: 100,
        alpha: 1,
        flow: 25,
        points: revisitedCentre,
      })
    );

    expect(alphaAt(oneDab, CENTRE, CENTRE)).toBeCloseTo(191, 0);
    expect(alphaAt(builtUp, CENTRE, CENTRE)).toBeLessThan(alphaAt(oneDab, CENTRE, CENTRE));
    expect(alphaAt(builtUp, CENTRE, CENTRE)).toBeGreaterThan(0);
  });

  it('does not let repeated Flow 100 dabs erase beyond Opacity', () => {
    const alpha = erasedAlpha(
      eraserArgs({
        mode: 'brush',
        lineWidth: 21,
        hardness: BRUSH_HARDNESS_MAX,
        spacing: 100,
        alpha: 0.4,
        flow: 100,
        points: revisitedCentre,
      })
    );

    expect(alphaAt(alpha, CENTRE, CENTRE)).toBe(153);
  });

  it('lets Flow deposit directly toward Opacity when both controls are below 100%', () => {
    for (const mode of ['brush', 'pencil'] as const) {
      const alpha = erasedAlpha(
        eraserArgs({
          mode,
          lineWidth: 21,
          hardness: BRUSH_HARDNESS_MAX,
          spacing: 100,
          alpha: 0.5,
          flow: 50,
          points: [{ x: CENTRE, y: CENTRE }],
        })
      );

      expect(alphaAt(alpha, CENTRE, CENTRE), `${mode} with Flow 50 and Opacity 50 deposits 50%`).toBe(128);
    }
  });

  it('uses a hard Pencil tip and applies Flow under the Pencil Opacity ceiling', () => {
    const alpha = erasedAlpha(
      eraserArgs({
        mode: 'pencil',
        lineWidth: 21,
        spacing: 100,
        alpha: 0.4,
        flow: 100,
        points: [{ x: CENTRE, y: CENTRE }],
      })
    );

    expect(alphaAt(alpha, CENTRE, CENTRE)).toBe(153);
    expect(alphaAt(alpha, CENTRE + 10, CENTRE)).toBe(153);
    expect(alphaAt(alpha, CENTRE + 11, CENTRE)).toBe(255);
  });

  it('applies a selection mask once to the completed Flow-aware coverage', () => {
    const originalGetContext = RecordingOffscreenCanvas.prototype.getContext;
    const getContextSpy = vi.spyOn(RecordingOffscreenCanvas.prototype, 'getContext').mockImplementation(function (
      this: RecordingOffscreenCanvas
    ) {
      if (RecordingOffscreenCanvas.instances.length > 1) return null as unknown as CanvasRenderingContext2D;
      return originalGetContext.call(this);
    });

    let alpha: ReturnType<typeof erasedAlpha>;
    try {
      alpha = erasedAlpha(
        eraserArgs({
          mode: 'brush',
          lineWidth: 21,
          hardness: BRUSH_HARDNESS_MAX,
          alpha: 0.5,
          flow: 50,
          selection: {
            points: [
              { x: 16, y: 16 },
              { x: 24, y: 16 },
              { x: 24, y: 24 },
              { x: 16, y: 24 },
            ],
            featherRadius: 0,
            antiAlias: false,
          },
        })
      );
    } finally {
      getContextSpy.mockRestore();
    }

    expect(alphaAt(alpha, CENTRE, CENTRE)).toBe(128);
    expect(alphaAt(alpha, 6, CENTRE)).toBe(255);
  });

  it('changes only alpha, including when the source pixel already has partial alpha', () => {
    const pixels = erasedPixels(
      eraserArgs({
        mode: 'brush',
        lineWidth: 21,
        hardness: BRUSH_HARDNESS_MAX,
        alpha: 0.5,
        flow: 100,
        points: [{ x: CENTRE, y: CENTRE }],
      }),
      sourceRaster(SIZE.width, SIZE.height, 128)
    );
    const offset = (CENTRE * SIZE.width + CENTRE) * 4;

    expect(Array.from(pixels.subarray(offset, offset + 4))).toEqual([255, 0, 0, 64]);
  });

  it('sanitizes an out-of-range Flow and a non-finite Flow', () => {
    const reference = erasedAlpha(eraserArgs({ mode: 'brush', flow: 100 }));
    const aboveRange = erasedAlpha(eraserArgs({ mode: 'brush', flow: 500 }));
    const nonFinite = erasedAlpha(eraserArgs({ mode: 'brush', flow: Number.NaN }));

    expect(Array.from(aboveRange)).toEqual(Array.from(reference));
    expect(Array.from(nonFinite)).toEqual(Array.from(reference));
  });

  it('keeps the lower Flow bound at 1 percent, so persisted zero behaves like the slider minimum', () => {
    const minimum = erasedAlpha(eraserArgs({ mode: 'brush', flow: 1 }));
    const belowRange = erasedAlpha(eraserArgs({ mode: 'brush', flow: 0 }));

    expect(Array.from(belowRange)).toEqual(Array.from(minimum));
  });
});

describe('the modes the eraser already had', () => {
  /**
   * The contrast with Pencil cannot be a PIXEL assertion here, and the reason is worth writing
   * down: the harness's `stroke()` is a `vi.fn()` that paints nothing, so a legacy stroke leaves
   * the source raster untouched and a "no partial alpha" assertion passes for the wrong reason.
   * What IS observable is the route — the legacy path issues one `ctx.stroke()` and never reads
   * or writes a pixel buffer, and the Brush tip does the exact opposite. The soft edge itself is
   * pinned on pixels above, against the engine's own falloff.
   */
  it('leaves Pencil on the single-path stroke, which cannot carry a falloff', () => {
    const alpha = erasedAlpha(eraserArgs({ mode: 'pencil', lineWidth: 21, alpha: 1 }));
    const ctx = RecordingOffscreenCanvas.instances.at(-1)!.ctx;

    expect(ctx.stroke).toHaveBeenCalledTimes(1);
    expect(ctx.getImageData).not.toHaveBeenCalled();
    expect(partial(diameter(alpha))).toEqual([]);
  });

  it('leaves Block on its hard square stamps, unaffected by the soft tip', () => {
    const alpha = erasedAlpha(eraserArgs({ mode: 'block', lineWidth: 21, alpha: 1 }));
    const ctx = RecordingOffscreenCanvas.instances.at(-1)!.ctx;

    expect(ctx.fillRect).toHaveBeenCalled();
    expect(ctx.stroke).not.toHaveBeenCalled();
    expect(ctx.getImageData).not.toHaveBeenCalled();
    expect(alphaAt(alpha, 0, 0)).toBe(255);
  });

  it('routes only Brush mode through the tip, so the legacy modes are untouched', () => {
    erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, hardness: 50 }));
    expect(RecordingOffscreenCanvas.instances.at(-1)!.ctx.getImageData).toHaveBeenCalled();
  });
});

describe('the seeded eraser defaults', () => {
  it('open in Brush mode, because a hard first stroke is the defect this closes', () => {
    expect(defaultSettings.eraser.mode).toBe('brush');
    expect(defaultSettings.eraser.flow).toBe(100);
  });

  it('seed a soft tip, so the very first stroke already has an adjustable edge', () => {
    const seeded = defaultSettings.eraser;
    const alpha = erasedAlpha({ ...seeded, toolName: 'eraser', points: [{ x: CENTRE, y: CENTRE }] } as ToolArgs);

    expect(seeded.hardness).toBe(ERASER_HARDNESS_DEFAULT);
    expect(ERASER_HARDNESS_DEFAULT).toBeLessThan(100);
    expect(partial(diameter(alpha)).length).toBeGreaterThan(2);
  });
});

describe('the Brush eraser tip across the Hardness range', () => {
  // `diameter` reads the horizontal slice through the click's centre: the first sample is the dead
  // centre and the last is past the tip radius, so every hardness below shares one probe row.

  it('erases the centre and leaves the far rim untouched at every Hardness 0–100', () => {
    // The eraser multiplies straight-alpha, so at Opacity 1 the centre always reaches 0 and the
    // half-open disc always stops before the buffer edge. The file pinned this only at 50 and 100;
    // sampling the whole range pins it as a property of the falloff, not of two lucky numbers.
    for (let hardness = BRUSH_HARDNESS_MIN; hardness <= BRUSH_HARDNESS_MAX; hardness += 5) {
      const alpha = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, hardness, alpha: 1 }));
      expect(alphaAt(alpha, CENTRE, CENTRE)).toBe(0);
      expect(alphaAt(alpha, CENTRE + Math.ceil(21 / 2), CENTRE)).toBe(255);
    }
  });

  it('shrinks the partial-alpha rim monotonically as Hardness rises 0 → 100, never growing it', () => {
    // The gap this closes: the file only asserted softness at 50 and 100. Sampling the whole range
    // proves the soft band is `tipAlphaAt` and not noise — more hardness means fewer partial pixels,
    // and the count can only step down as the hard core steals them from the falloff band.
    const counts: number[] = [];
    for (let hardness = BRUSH_HARDNESS_MIN; hardness <= BRUSH_HARDNESS_MAX; hardness += 5) {
      const alpha = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, hardness, alpha: 1 }));
      counts.push(partial(diameter(alpha)).length);
    }

    expect(counts[0]).toBeGreaterThan(0);
    expect(counts[counts.length - 1]).toBe(0);
    for (let i = 1; i < counts.length; i++) {
      expect(counts[i]).toBeLessThanOrEqual(counts[i - 1]);
    }
  });

  it('reads fully soft at Hardness 0 and fully hard at Hardness 100, the controls a control', () => {
    const soft = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, hardness: BRUSH_HARDNESS_MIN, alpha: 1 }));
    const hard = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, hardness: BRUSH_HARDNESS_MAX, alpha: 1 }));

    // 0% hardness has no hard core: every covered pixel is falloff except the dead centre.
    expect(alphaAt(soft, CENTRE, CENTRE)).toBe(0);
    expect(partial(diameter(soft)).length).toBeGreaterThan(0);

    // 100% hardness is the control: the disc is solid, so no pixel on the diameter is in-between.
    expect(partial(diameter(hard)).length).toBe(0);
  });

  it('agrees with the shared falloff at Hardness 0 and 100, not only at 50', () => {
    const tip = 21;
    const radius = tip / 2;
    for (const hardness of [BRUSH_HARDNESS_MIN, BRUSH_HARDNESS_MAX]) {
      const alpha = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: tip, hardness, alpha: 1 }));

      for (let offset = 0; offset <= Math.floor(tip / 2); offset++) {
        const expected = 255 * (1 - tipAlphaAt(offset, radius, hardness));
        expect(alphaAt(alpha, CENTRE + offset, CENTRE)).toBeCloseTo(expected, 0);
      }
    }
  });
});

describe('non-finite slider inputs are sanitised to Photoshop defaults', () => {
  // `clampBrushTipSettings` is the engine's floor for non-finite values: NaN and Infinity collapse to
  // the Photoshop default rather than poisoning the pixel loop with `Math.max(NaN)`, which would
  // silently stamp nothing — a tool that looks broken instead of one that throws. Brush mode is the
  // contrast to the legacy paths pinned as `it.fails` below: here the sanitiser runs, so a non-finite
  // slider must produce a buffer byte-for-byte identical to its explicit fallback.

  it('sanitises a non-finite lineWidth to the engine default size', () => {
    for (const value of [Number.NaN, Infinity, -Infinity]) {
      const sanitised = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: value }));
      const fallback = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: BRUSH_SIZE_DEFAULT }));

      expect(Array.from(sanitised)).toEqual(Array.from(fallback));
      expect(alphaAt(sanitised, CENTRE, CENTRE)).toBe(0);
      expect(alphaAt(sanitised, CENTRE + Math.ceil(21 / 2), CENTRE)).toBe(255);
    }
  });

  it('sanitises a non-finite Opacity to the engine default', () => {
    for (const value of [Number.NaN, Infinity, -Infinity]) {
      const sanitised = erasedAlpha(eraserArgs({ mode: 'brush', alpha: value }));
      const fallback = erasedAlpha(eraserArgs({ mode: 'brush', alpha: BRUSH_OPACITY_DEFAULT }));

      expect(Array.from(sanitised)).toEqual(Array.from(fallback));
    }
  });

  it('sanitises a non-finite Hardness to the engine default', () => {
    for (const value of [Number.NaN, Infinity, -Infinity]) {
      const sanitised = erasedAlpha(eraserArgs({ mode: 'brush', hardness: value }));
      const fallback = erasedAlpha(eraserArgs({ mode: 'brush', hardness: BRUSH_HARDNESS_DEFAULT }));

      expect(Array.from(sanitised)).toEqual(Array.from(fallback));
    }
  });

  it('sanitises a non-finite Spacing to the engine default', () => {
    // Spacing only moves dabs along a path, so this needs a stroke long enough to hold more than one
    // dab — a lone click collapses to a single centre regardless of spacing.
    const points = [
      { x: 4, y: CENTRE },
      { x: 20, y: CENTRE },
      { x: 36, y: CENTRE },
    ];
    for (const value of [Number.NaN, Infinity, -Infinity]) {
      const sanitised = erasedAlpha(eraserArgs({ mode: 'brush', points, spacing: value }));
      const fallback = erasedAlpha(eraserArgs({ mode: 'brush', points, spacing: BRUSH_SPACING_DEFAULT }));

      expect(Array.from(sanitised)).toEqual(Array.from(fallback));
    }
  });
});

describe('zero-opacity and zero-size brush tips', () => {
  it('is a no-op at Opacity 0 and short-circuits before reading the raster', () => {
    const alpha = erasedAlpha(eraserArgs({ mode: 'brush', alpha: 0, lineWidth: 21, hardness: 50 }));

    // `!(opacity > 0)` bails out before `getImageData`, so the layer is left exactly as it came in —
    // a real no-op on the alpha channel, not a zero-coverage stamp that still touches the buffer.
    expect(alphaAt(alpha, CENTRE, CENTRE)).toBe(255);
    expect(alphaAt(alpha, CENTRE + Math.ceil(21 / 2), CENTRE)).toBe(255);
    expect(RecordingOffscreenCanvas.instances.at(-1)!.ctx.getImageData).not.toHaveBeenCalled();
  });

  it('floors a zero lineWidth to a one-pixel tip rather than vanishing', () => {
    const alpha = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 0, hardness: 50, alpha: 1 }));

    // `clampBrushTipSettings` floors size at BRUSH_SIZE_MIN (1), so a zero tip still stamps exactly one
    // pixel at its centre and covers no neighbour — the disc collapses to a point, not to nothing.
    expect(alphaAt(alpha, CENTRE, CENTRE)).toBe(0);
    expect(alphaAt(alpha, CENTRE + 1, CENTRE)).toBe(255);
  });
});

describe('a single-point stroke (click behaviour)', () => {
  it('lays down one bounded dab, not a canvas-filling zero-length stroke', () => {
    const alpha = erasedAlpha(eraserArgs({ mode: 'brush', lineWidth: 21, hardness: 50, alpha: 1 }));

    // `brushDabCenters` emits one centre for one point, so a click is a single 21px stamp: the tip
    // covers the centre and the opposite corners of the document are untouched — the legacy
    // `ctx.stroke()` could draw both or neither, never exactly the disc.
    expect(alphaAt(alpha, CENTRE, CENTRE)).toBe(0);
    expect(alphaAt(alpha, 0, 0)).toBe(255);
    expect(alphaAt(alpha, SIZE.width - 1, SIZE.height - 1)).toBe(255);
  });

  it('matches a degenerate two-point drag whose points never travel', () => {
    // A click and a drag whose start equals its end collapse to the same single centre through
    // `brushDabCenters`, which skips duplicate points — two samples of input, one pixel of erase.
    const click = erasedAlpha(
      eraserArgs({ mode: 'brush', lineWidth: 21, hardness: 50, alpha: 1, points: [{ x: CENTRE, y: CENTRE }] })
    );
    const stalled = erasedAlpha(
      eraserArgs({
        mode: 'brush',
        lineWidth: 21,
        hardness: 50,
        alpha: 1,
        points: [
          { x: CENTRE, y: CENTRE },
          { x: CENTRE, y: CENTRE },
        ],
      })
    );

    expect(Array.from(click)).toEqual(Array.from(stalled));
  });
});

describe('legacy Pencil opacity', () => {
  // Canvas ignores invalid globalAlpha assignments, leaving the previous value in place.
  // Model that setter and the horizontal round-capped stroke used by these fixtures.
  class LegacyPencilCanvas extends RecordingOffscreenCanvas {
    constructor(width: number, height: number) {
      super(width, height);
      const ctx = this.ctx;
      let alpha = 1;
      Object.defineProperty(ctx, 'globalAlpha', {
        get: () => alpha,
        set: (value: number) => {
          if (Number.isFinite(value) && value >= 0 && value <= 1) alpha = value;
        },
        configurable: true,
      });
      let start = { x: 0, y: 0 };
      let end = start;
      vi.mocked(ctx.moveTo).mockImplementation((x, y) => {
        start = { x, y };
        end = start;
      });
      vi.mocked(ctx.lineTo).mockImplementation((x, y) => {
        end = { x, y };
      });
      vi.mocked(ctx.bezierCurveTo).mockImplementation((_a, _b, _c, _d, x, y) => {
        end = { x, y };
      });
      vi.mocked(ctx.stroke).mockImplementation(() => {
        if (ctx.globalCompositeOperation !== 'destination-out') return;
        const radius = ctx.lineWidth / 2;
        for (let y = 0; y < this.height; y++) {
          for (let x = 0; x < this.width; x++) {
            const nearestX = Math.max(Math.min(start.x, end.x), Math.min(Math.max(start.x, end.x), x));
            if (Math.hypot(x - nearestX, y - start.y) > radius) continue;
            const offset = (y * this.width + x) * 4 + 3;
            this.pixels[offset] = Math.round(this.pixels[offset] * (1 - alpha));
          }
        }
      });
    }
  }

  it('refuses invalid opacity without erasing and preserves valid replay and selection bytes', () => {
    vi.stubGlobal('OffscreenCanvas', LegacyPencilCanvas as unknown as typeof OffscreenCanvas);
    const source = sourceRaster(SIZE.width, SIZE.height);
    const pixels = (source as unknown as { pixels: Uint8ClampedArray }).pixels;
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = (i / 4) % 251;
      pixels[i + 1] = Math.floor(i / 4 / SIZE.width);
    }
    const args = (alpha: number) =>
      eraserArgs({
        mode: 'pencil',
        alpha,
        lineWidth: 7,
        points: [
          { x: 10, y: 20 },
          { x: 30, y: 20 },
        ],
      });
    for (const invalid of [NaN, Infinity, -Infinity, -0.1, 1.1]) {
      expect(erasedPixels(args(invalid), source)).toEqual(pixels);
    }
    const valid = erasedPixels(args(0.4), source);
    expect(valid).not.toEqual(pixels);
    expect(valid[(20 * SIZE.width + 20) * 4 + 3]).toBe(153);
    expect(valid[(2 * SIZE.width + 2) * 4 + 3]).toBe(255);
    expect(erasedPixels(args(0.4), source)).toEqual(valid);
    const clipped = erasedPixels(
      eraserArgs({
        mode: 'pencil',
        alpha: 0.4,
        lineWidth: 7,
        points: [
          { x: 10, y: 20 },
          { x: 30, y: 20 },
        ],
        selection: {
          points: [],
          rasterMask: {
            ...encodeRasterSelectionMask(new Uint8Array(11 * 10).fill(1), 11, 10, {
              x: 0,
              y: 0,
              width: 11,
              height: 10,
            })!,
            x: 8,
            y: 15,
          },
          featherRadius: 0,
          antiAlias: false,
        },
      }),
      source
    );
    expect(clipped[(20 * SIZE.width + 12) * 4 + 3]).toBe(153);
    expect(clipped.slice((20 * SIZE.width + 25) * 4, (20 * SIZE.width + 26) * 4)).toEqual(
      pixels.slice((20 * SIZE.width + 25) * 4, (20 * SIZE.width + 26) * 4)
    );
  });
});

describe('known limitations (it.fails tripwires)', () => {
  it('clamps a non-finite Size in Block mode to a 1px stamp', () => {
    erasedAlpha(eraserArgs({ mode: 'block', alpha: 1, lineWidth: Number.NaN }));
    const ctx = RecordingOffscreenCanvas.instances.at(-1)!.ctx as unknown as { fillRect: ReturnType<typeof vi.fn> };

    const [, , width, height] = ctx.fillRect.mock.calls[0] as [number, number, number, number];
    expect(width).toBe(1);
    expect(height).toBe(1);
  });
});

describe('a Background stroke paints instead of erasing', () => {
  const size = { width: 20, height: 9 };
  const source = (pixel: [number, number, number, number]) => {
    const pixels = new Uint8ClampedArray(size.width * size.height * 4);
    for (let offset = 0; offset < pixels.length; offset += 4) pixels.set(pixel, offset);
    return { pixels, width: size.width, height: size.height } as unknown as ImageBitmap;
  };
  const paint = (pixel: [number, number, number, number], overrides: Partial<EraserToolArgs> = {}) => {
    const args: EraserToolArgs = {
      toolName: 'eraser',
      mode: 'brush',
      hardness: 100,
      lineWidth: 6,
      alpha: 1,
      spacing: 25,
      flow: 100,
      color: '#000000',
      backgroundPaint: '#3366cc',
      points: [{ x: 4, y: 4 }],
      ...overrides,
    };
    const [canvas] = eraser({ bitmap: source(pixel), size })(args as unknown as ToolArgs);
    const out = (canvas as unknown as { pixels: Uint8ClampedArray }).pixels;

    return (x: number, y: number) => Array.from(out.subarray((y * size.width + x) * 4, (y * size.width + x) * 4 + 4));
  };

  beforeEach(() => {
    // The recorder's own `fillRect` is inert; a Background stroke measures itself on an opaque white sheet.
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends RecordingOffscreenCanvas {
        constructor(width: number, height: number) {
          super(width, height);
          vi.mocked(this.ctx.fillRect).mockImplementation(() => this.pixels.fill(255));
        }
      }
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('covers an opaque pixel with the colour and leaves the rest alone', () => {
    const at = paint([200, 0, 0, 255]);

    expect(at(4, 4)).toEqual([51, 102, 204, 255]);
    expect(at(15, 4)).toEqual([200, 0, 0, 255]);
  });

  it('mixes by the stroke Opacity and stays opaque', () => {
    const at = paint([200, 0, 0, 255], { alpha: 0.5 });
    const [red, green, blue, alpha] = at(4, 4);

    expect(alpha).toBe(255);
    expect(Math.abs(red! - 126)).toBeLessThanOrEqual(1);
    expect(Math.abs(green! - 51)).toBeLessThanOrEqual(1);
    expect(Math.abs(blue! - 102)).toBeLessThanOrEqual(1);
  });

  it('never lowers alpha: a transparent pixel under the tip becomes the colour', () => {
    const at = paint([200, 0, 0, 0]);

    expect(at(4, 4)).toEqual([51, 102, 204, 255]);
    // Untouched pixels keep their bytes, the colour channels of a transparent one included.
    expect(at(15, 4)).toEqual([200, 0, 0, 0]);
  });

  it('paints only inside the selection', () => {
    const bounds = { x: 0, y: 0, width: 4, height: 9 };
    const rasterMask = { ...encodeRasterSelectionMask(new Uint8Array(4 * 9).fill(1), 4, 9, bounds)!, x: 0, y: 0 };
    const selection = { points: [], rasterMask, featherRadius: 0, antiAlias: false };
    const at = paint([200, 0, 0, 255], { selection });

    expect(at(2, 4)).toEqual([51, 102, 204, 255]);
    expect(at(5, 4)).toEqual([200, 0, 0, 255]);
  });
});

describe('the pixels a Flow stroke reads (PEWORK-2065)', () => {
  const FIELD = { width: 600, height: 400 };
  const stroke = (points: { x: number; y: number }[], mode: 'brush' | 'pencil' = 'brush', field = FIELD) => {
    const source = sourceRaster(field.width, field.height, 200);
    RecordingOffscreenCanvas.instances = [];
    eraser({ size: field, bitmap: source })(eraserArgs({ mode, flow: 40, lineWidth: 10, hardness: 100, points }));
    const canvas = RecordingOffscreenCanvas.instances[0]!;
    const reads = vi.mocked(canvas.ctx.getImageData).mock.calls;
    const writes = vi
      .mocked(canvas.ctx.putImageData)
      .mock.calls.map(([image, x, y]) => [x, y, image.width, image.height]);
    const changed: { x: number; y: number }[] = [];
    for (let y = 0; y < field.height; y++)
      for (let x = 0; x < field.width; x++)
        if (canvas.pixels[(y * field.width + x) * 4 + 3] !== 200) changed.push({ x, y });
    return { reads, writes, changed };
  };

  it.each(['brush', 'pencil'] as const)(
    'reads and writes a 256 px square around a small stroke, across a coverage tile seam: %s',
    (mode) => {
      const { reads, writes, changed } = stroke(
        [
          { x: 300, y: 200 },
          { x: 330, y: 210 },
        ],
        mode
      );

      expect(reads).toEqual([[188, 78, 256, 256]]);
      expect(writes).toEqual([[188, 78, 256, 256]]);
      // Something was erased on both sides of the tile boundary at 320, all of it close to the stroke.
      expect(changed.some((p) => p.x < 320) && changed.some((p) => p.x >= 320)).toBe(true);
      expect(changed.every((p) => p.x >= 295 && p.x <= 335 && p.y >= 195 && p.y <= 215)).toBe(true);
    }
  );

  it('keeps the square inside the raster at a corner', () => {
    expect(stroke([{ x: 1, y: 398 }]).reads).toEqual([[0, 144, 256, 256]]);
  });

  it('keeps the extent of a stroke that is already longer than the square', () => {
    expect(
      stroke([
        { x: 20, y: 200 },
        { x: 580, y: 200 },
      ]).reads
    ).toEqual([[15, 73, 571, 256]]);
  });

  it.each([
    { width: 100, height: 1000 },
    { width: 200, height: 140 },
  ])('reads a raster that cannot give the square whole: $width x $height', (field) => {
    expect(stroke([{ x: 50, y: 60 }], 'brush', field).reads).toEqual([[0, 0, field.width, field.height]]);
  });

  it.each([
    [
      'a selection',
      {
        selection: {
          points: [
            { x: 280, y: 180 },
            { x: 340, y: 180 },
            { x: 340, y: 240 },
            { x: 280, y: 240 },
          ],
          featherRadius: 0,
          antiAlias: false,
        },
      },
    ],
    ['a Background stroke', { backgroundPaint: '#3366cc' }],
  ])('reads nothing but the whole raster under %s', (_, extra) => {
    const source = sourceRaster(FIELD.width, FIELD.height, 200);
    RecordingOffscreenCanvas.instances = [];
    eraser({ size: FIELD, bitmap: source })(
      eraserArgs({ flow: 40, lineWidth: 10, points: [{ x: 300, y: 200 }], ...extra })
    );
    const reads = vi.mocked(RecordingOffscreenCanvas.instances[0]!.ctx.getImageData).mock.calls;

    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(([x, y, width, height]) => x === 0 && y === 0 && width === 600 && height === 400)).toBe(true);
  });

  it('reads nothing for a stroke that never reaches the raster', () => {
    const { reads, writes, changed } = stroke([{ x: -40, y: -40 }]);

    expect([reads, writes, changed]).toEqual([[], [], []]);
  });

  it('reads the whole raster for a stroke that spans it', () => {
    expect(
      stroke([
        { x: 0, y: 0 },
        { x: 599, y: 399 },
      ]).reads
    ).toEqual([[0, 0, 600, 400]]);
  });
});
