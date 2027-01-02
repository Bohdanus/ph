import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  applyColorReplacementPlan,
  colorReplacement,
  COLOR_REPLACEMENT_MAX_STAGING_PIXELS,
  createColorReplacementPlan,
  type ColorReplacementToolArgs,
} from '../colorReplacement.ts';
import type { ProcessorToolParams } from '../toolProcessors.ts';
import { OwnedRasterScratchRetirementError } from '../../contexts/owned-raster-scratch.ts';
import { PixelContext } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  installTrackedCanvas,
  setCanvasFaults,
  releasedAfterLastUse,
  TrackedCanvas,
  usesAfterRelease,
  zeroings,
  type CanvasFaults,
} from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * The processor reads the layer first, gives the readback surface back, and only then makes the canvas it returns.
 *
 * The model is stated from outside. The pixels it returns are what a plain 2d context makes of the same draw with the
 * pure plan applied to them. The readback surface is the first one made and is zeroed once, after the read, before the
 * output exists; the output is the second, and is live when returned and zeroed once, after its last use, when filling
 * it fails, with the failure reported as the same object. The layer's own bitmap and a creator's fresh canvas are
 * never reset. The surface discards its pixels when it is resized, as a browser's does, so a read after a release
 * returns a blank picture and a draw from a released one is written down as a use after release.
 */

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Bitmap = ImageBitmap & { pixels: Uint8ClampedArray };

const blocks = (width: number, height: number): Bitmap => {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const left = x < width / 2;
      pixels.set(left ? [200, 40, 40, 255] : [30, 60, 190, 255], (y * width + x) * 4);
    }
  }
  return { width, height, pixels } as unknown as Bitmap;
};

const ARGS = {
  toolName: 'color-replacement',
  alpha: 1,
  color: '#00ff00',
  lineWidth: 40,
  mode: 'color',
  tolerance: 30,
  limits: 'discontinuous',
  sampling: 'current-layer',
  smoothness: 0,
  sampleColor: { r: 200, g: 40, b: 40, a: 255 },
  points: [{ x: 1, y: 1 }],
} as unknown as ColorReplacementToolArgs;

const SIZE = { width: 8, height: 6 };
const params = (bitmap: unknown, size = SIZE) => ({ size, bitmap }) as unknown as ProcessorToolParams;

/** The same draw on a context nobody tracks, then the pure plan applied: what the output must hold. */
const expected = (bitmap: Bitmap, size: { width: number; height: number }, args: ColorReplacementToolArgs) => {
  const context = new PixelContext(size.width, size.height);
  context.drawImage(bitmap as unknown as CanvasImageSource, 0, 0, size.width, size.height);
  const image = context.getImageData(0, 0, size.width, size.height);
  const plan = createColorReplacementPlan(image, args);
  if (plan) applyColorReplacementPlan(image, plan, args);
  return Array.from(image.data);
};

/** The nth surface made (0-based) records what the first one looked like at the moment it was constructed. */
const watchOrder = (made: readonly TrackedCanvas[]) => {
  const seen: { atOutput?: { readback: string; readbackReleased: boolean } } = {};
  class Watched extends TrackedCanvas {
    constructor(width: number, height: number) {
      if (made.length === 1) seen.atOutput = { readback: zeroings(made[0]!), readbackReleased: made[0]!.released };
      super(width, height);
    }
  }
  vi.stubGlobal('OffscreenCanvas', Watched as unknown as typeof OffscreenCanvas);
  return seen;
};

const thrownBy = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
};

describe('the output is made after the readback is given back', () => {
  it('reads the layer into the first surface, gives it back, then makes the output with the replaced pixels', () => {
    const made = installTrackedCanvas();
    const seen = watchOrder(made);
    const bitmap = blocks(SIZE.width, SIZE.height);

    const [output] = colorReplacement(params(bitmap))(ARGS as never) as unknown as [TrackedCanvas];

    expect(made).toHaveLength(2);
    expect(output).toBe(made[1]);
    // When the output was made, the readback surface had already been zeroed on both sides.
    expect(seen.atOutput).toEqual({ readback: '1w/1h', readbackReleased: true });
    expect(zeroings(made[0]!)).toBe('1w/1h');
    expect(releasedAfterLastUse(made[0]!)).toBe(true);
    expect(zeroings(output)).toBe('0w/0h');
    expect(output.released).toBe(false);
    expect([output.width, output.height]).toEqual([SIZE.width, SIZE.height]);
    expect(usesAfterRelease(made)).toEqual([]);
    // The pixels come from the layer, never from the output being filled, and are the replaced ones.
    expect(output.events.some(({ kind }) => kind === 'draw-from')).toBe(false);
    expect(Array.from(output.ctx.pixels)).toEqual(expected(bitmap, SIZE, ARGS));
    expect(Array.from(output.ctx.pixels)).not.toEqual(Array.from(bitmap.pixels));
  });

  it('answers a refused readback with a live copy of the layer, after the readback surface is gone', () => {
    const made = installTrackedCanvas({ withoutGetImageData: true });
    const seen = watchOrder(made);
    const bitmap = blocks(SIZE.width, SIZE.height);

    const [output] = colorReplacement(params(bitmap))(ARGS as never) as unknown as [TrackedCanvas];

    expect(made).toHaveLength(2);
    expect(seen.atOutput).toEqual({ readback: '1w/1h', readbackReleased: true });
    expect(output).toBe(made[1]);
    expect(zeroings(output)).toBe('0w/0h');
    expect(Array.from(output.ctx.pixels)).toEqual(Array.from(bitmap.pixels));
  });

  it('makes one surface for a stroke that matches nothing, and returns the layer’s own pixels in it', () => {
    const made = installTrackedCanvas();
    const bitmap = blocks(SIZE.width, SIZE.height);
    const none = { ...ARGS, sampleColor: { r: 1, g: 250, b: 1, a: 255 }, tolerance: 0 } as ColorReplacementToolArgs;

    const [output] = colorReplacement(params(bitmap))(none as never) as unknown as [TrackedCanvas];

    expect(made).toHaveLength(2);
    expect(Array.from(output.ctx.pixels)).toEqual(Array.from(bitmap.pixels));
    expect(zeroings(output)).toBe('0w/0h');
  });

  it('never resets the layer’s own bitmap or a borrowed canvas given as the layer', () => {
    const made = installTrackedCanvas();
    const own = new TrackedCanvas(SIZE.width, SIZE.height);
    const bitmap = blocks(SIZE.width, SIZE.height);
    own.ctx.pixels.set(bitmap.pixels);

    const [output] = colorReplacement(params(own))(ARGS as never) as unknown as [TrackedCanvas];

    expect(output).not.toBe(own);
    expect(zeroings(own)).toBe('0w/0h');
    expect(own.released).toBe(false);
    expect(Array.from(own.ctx.pixels)).toEqual(Array.from(bitmap.pixels));
    // Own, readback, output; the first and the last stay live.
    expect(made.map(zeroings)).toEqual(['0w/0h', '1w/1h', '0w/0h']);
    expect(usesAfterRelease(made)).toEqual([]);
  });

  it('returns the borrowed bitmap itself, and makes nothing, at zero opacity', () => {
    const made = installTrackedCanvas();
    const bitmap = blocks(SIZE.width, SIZE.height);

    const result = colorReplacement(params(bitmap))({ ...ARGS, alpha: 0 } as never);

    expect(result).toEqual([bitmap]);
    expect(result[0]).toBe(bitmap);
    expect(made).toHaveLength(0);
  });

  it('makes one empty canvas of the right size for a new layer, and keeps it', () => {
    const made = installTrackedCanvas();

    const [canvas] = colorReplacement({ size: SIZE } as unknown as ProcessorToolParams)(ARGS as never) as unknown as [
      TrackedCanvas,
    ];

    expect(made).toHaveLength(1);
    expect(canvas).toBe(made[0]);
    expect([canvas.width, canvas.height]).toEqual([SIZE.width, SIZE.height]);
    expect(zeroings(canvas)).toBe('0w/0h');
  });

  it('makes no readback surface for a layer of no area: the output is the only surface', () => {
    const made = installTrackedCanvas();

    const result = colorReplacement(params(blocks(1, 1), { width: 0, height: 5 }))(
      ARGS as never
    ) as unknown as TrackedCanvas[];

    expect(made).toHaveLength(1);
    expect(result).toEqual([made[0]]);
    expect(zeroings(made[0]!)).toBe('0w/0h');
  });

  it('refuses a layer over the staging cap before it makes any surface', () => {
    const made = installTrackedCanvas();
    const side = Math.ceil(Math.sqrt(COLOR_REPLACEMENT_MAX_STAGING_PIXELS)) + 1;

    expect(() =>
      colorReplacement(params({ width: 1, height: 1 }, { width: side, height: side }))(ARGS as never)
    ).toThrow(RangeError);

    expect(made).toHaveLength(0);
  });
});

describe('an output that cannot be filled is given back, and the failure is the one reported', () => {
  const filling = (faults: CanvasFaults, spy?: (injected: Error) => void) => {
    const made = installTrackedCanvas(faults);
    const injected = new Error('fill failed');
    spy?.(injected);
    const error = thrownBy(() => colorReplacement(params(blocks(SIZE.width, SIZE.height)))(ARGS as never));
    return { made, injected, error };
  };

  it('when the replaced pixels cannot be written: the same error object, the output zeroed once after its last use', () => {
    const { made, injected, error } = filling({}, (e) => {
      vi.spyOn(PixelContext.prototype, 'putImageData').mockImplementation(() => {
        throw e;
      });
    });

    expect(error).toBe(injected);
    expect(made).toHaveLength(2);
    expect(made.map(zeroings)).toEqual(['1w/1h', '1w/1h']);
    expect(releasedAfterLastUse(made[1]!)).toBe(true);
    expect(usesAfterRelease(made)).toEqual([]);
  });

  it('when the layer cannot be drawn into the output after a refused readback', () => {
    const made = installTrackedCanvas({ withoutGetImageData: true });
    const injected = new Error('draw failed');
    const original = PixelContext.prototype.drawImage;
    let calls = 0;
    vi.spyOn(PixelContext.prototype, 'drawImage').mockImplementation(function (this: PixelContext, ...args: unknown[]) {
      calls += 1;
      // A readback that cannot read draws nothing, so the only draw is the output's own.
      if (calls === 1) throw injected;
      return (original as (...a: unknown[]) => void).apply(this, args);
    } as never);

    const error = thrownBy(() => colorReplacement(params(blocks(SIZE.width, SIZE.height)))(ARGS as never));

    expect(error).toBe(injected);
    expect(made.map(zeroings)).toEqual(['1w/1h', '1w/1h']);
    expect(releasedAfterLastUse(made[1]!)).toBe(true);
  });

  it('when the output has no context: a TypeError, and both surfaces given back', () => {
    const { made, error } = filling({ nullContextAt: 1 });

    expect(error).toBeInstanceOf(TypeError);
    expect(made.map(zeroings)).toEqual(['1w/1h', '1w/1h']);
  });

  it('when the output cannot be made: nothing but the readback was made, and it is given back', () => {
    const made = installTrackedCanvas();
    class Failing extends TrackedCanvas {
      constructor(width: number, height: number) {
        if (made.length === 1) throw new RangeError('The canvas is too large');
        super(width, height);
      }
    }
    vi.stubGlobal('OffscreenCanvas', Failing as unknown as typeof OffscreenCanvas);

    const error = thrownBy(() => colorReplacement(params(blocks(SIZE.width, SIZE.height)))(ARGS as never));

    expect(error).toBeInstanceOf(RangeError);
    expect(made.map(zeroings)).toEqual(['1w/1h']);
  });

  it('even when a surface cannot be reset: the same error, each side tried once, nothing thrown in its place', () => {
    const { made, injected, error } = filling({}, (e) => {
      vi.spyOn(PixelContext.prototype, 'putImageData').mockImplementation(() => {
        setCanvasFaults({ throwOnResize: true });
        throw e;
      });
    });

    expect(error).toBe(injected);
    expect(made.map(zeroings)).toEqual(['1w/1h', '1w/1h']);
  });

  it('refuses before output allocation when the readback surface cannot be reset', () => {
    const made = installTrackedCanvas({ throwOnResize: true });
    const bitmap = blocks(SIZE.width, SIZE.height);

    expect(() => colorReplacement(params(bitmap))(ARGS as never)).toThrow(OwnedRasterScratchRetirementError);
    expect(made).toHaveLength(1);
    expect(made.map(zeroings)).toEqual(['1w/1h']);
  });
});

const rng = (seed: number) => () => {
  seed = (Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x6d2b79f5) | 0;
  return ((seed >>> 0) % 1_000_003) / 1_000_003;
};
const pick = <T>(random: () => number, items: readonly T[]): T => items[Math.floor(random() * items.length)]!;

describe('over seeded layers, strokes and faults the output is the plan applied to the layer, and the surfaces are accounted for', () => {
  const SEEDS = Number(process.env.COLOR_REPLACEMENT_OUTPUT_SEEDS ?? 80);

  it(`holds for ${SEEDS} seeds`, () => {
    let compared = 0;
    let changed = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const random = rng(seed);
      const width = 3 + Math.floor(random() * 10);
      const height = 3 + Math.floor(random() * 10);
      const density = pick(random, [1, 1, 2]);
      const bitmap = blocks(width * density, height * density);
      const args = {
        ...ARGS,
        mode: pick(random, ['hue', 'saturation', 'color', 'luminosity', undefined] as const),
        tolerance: pick(random, [0, 20, 60, 100]),
        limits: pick(random, ['contiguous', 'discontinuous'] as const),
        smoothness: pick(random, [0, 25]),
        alpha: pick(random, [1, 1, 0.5]),
        lineWidth: 1 + Math.floor(random() * 12),
        sampleColor: pick(random, [ARGS.sampleColor, { r: 30, g: 60, b: 190, a: 255 }]),
        points: [{ x: Math.floor(random() * width), y: Math.floor(random() * height) }],
      } as ColorReplacementToolArgs;
      const refuse = random() < 0.15;
      const made = installTrackedCanvas(refuse ? { withoutGetImageData: true } : {});
      const seen = watchOrder(made);

      const [output] = colorReplacement(params(bitmap, { width, height }))(args as never) as unknown as [TrackedCanvas];

      const untouched = (() => {
        const context = new PixelContext(width, height);
        context.drawImage(bitmap as unknown as CanvasImageSource, 0, 0, width, height);
        return Array.from(context.getImageData(0, 0, width, height).data);
      })();
      const reference = refuse ? untouched : expected(bitmap, { width, height }, args);
      expect(Array.from(output.ctx.pixels), `seed ${seed}`).toEqual(reference);
      expect(made.map(zeroings), `seed ${seed}`).toEqual(['1w/1h', '0w/0h']);
      expect(seen.atOutput, `seed ${seed}`).toEqual({ readback: '1w/1h', readbackReleased: true });
      expect(usesAfterRelease(made), `seed ${seed}`).toEqual([]);
      compared += 1;
      if (!refuse && Array.from(output.ctx.pixels).some((byte, i) => byte !== untouched[i])) changed += 1;
    }
    expect(compared).toBe(SEEDS);
    // The sweep has strokes that replace something, so equality with the plan is not equality of two untouched layers.
    expect(changed).toBeGreaterThan(SEEDS / 5);
  });
});
