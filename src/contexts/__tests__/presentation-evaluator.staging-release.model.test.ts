import { afterEach, describe, expect, it, vi } from 'vitest';

import { renderRasterBacking, evaluatePresentation, stageProcessorInput } from '../presentation-evaluator.ts';
import type { Layer } from '../layer-types.ts';
import { PixelContext } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  installTrackedCanvas,
  releasedAfterLastUse,
  TrackedCanvas,
  usesAfterRelease,
  zeroings,
  type CanvasFaults,
} from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * Staging gives back every surface it made that it does not hand over, and only those.
 *
 * The model is one rule, written without looking at how the code is organised: when a staging call throws, every
 * surface it made is zeroed exactly once, after its last use; when it returns, the surfaces in the answer (the staged
 * raster and a kept backing) are live and the others are zeroed exactly once, after their last use. The layer's own
 * bitmap is never touched, and the error that comes out is the very object that was thrown, also when a release itself
 * throws. The surface here discards its pixels when it is resized, as a browser's does, so a read made after a release
 * returns a blank picture and shows up as a use after release.
 */

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Bitmap = ImageBitmap & { pixels: Uint8ClampedArray };

const bitmapOf = (width: number, height: number): Bitmap => {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index++) {
    pixels[index * 4] = (index * 7 + 13) % 251;
    pixels[index * 4 + 1] = (index * 11 + 5) % 241;
    pixels[index * 4 + 2] = (index * 3 + 1) % 239;
    pixels[index * 4 + 3] = 255;
  }
  return { width, height, pixels } as unknown as Bitmap;
};

type Affine = { a: number; b: number; c: number; d: number; e: number; f: number };
const IDENTITY: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

const layerOf = (width: number, height: number, transform?: Affine): Layer =>
  ({
    id: 'layer',
    pos: { x: 0, y: 0, width, height },
    tmpCanvas: null,
    bitmap: null,
    presentationBounds: null,
    operations: transform ? [{ kind: 'affine-transform', enabled: true, transform }] : [],
  }) as unknown as Layer;

const drawn = (canvas: TrackedCanvas) => Array.from(canvas.ctx.pixels).some((byte) => byte !== 0);

/** A surface whose nth construction (0-based, counted from the first the call makes) throws. */
const failingConstruction = (made: readonly TrackedCanvas[], nth: number) => {
  class Failing extends TrackedCanvas {
    constructor(width: number, height: number) {
      if (made.length === nth) throw new RangeError('The canvas is too large');
      super(width, height);
    }
  }
  vi.stubGlobal('OffscreenCanvas', Failing as unknown as typeof OffscreenCanvas);
};

const failAt = (target: 'save' | 'restore' | 'drawImage' | 'setTransform' | 'getImageData', nth: number) => {
  const error = new Error(`${target} #${nth} failed`);
  const original = PixelContext.prototype[target] as (...args: unknown[]) => unknown;
  let calls = 0;
  let fired = false;
  vi.spyOn(PixelContext.prototype, target).mockImplementation(function (this: PixelContext, ...args: unknown[]) {
    calls += 1;
    if (calls === nth) {
      fired = true;
      throw error;
    }
    return original.apply(this, args);
  } as never);
  return Object.assign(error, { fired: () => fired });
};

/** What a call that returned leaves live, and everything else it made zeroed once. */
const expectOwnership = (made: readonly TrackedCanvas[], kept: readonly unknown[]) => {
  for (const canvas of made) {
    if (kept.includes(canvas)) {
      expect(zeroings(canvas), `#${canvas.index} is kept`).toBe('0w/0h');
      expect(canvas.released).toBe(false);
    } else {
      expect(zeroings(canvas), `#${canvas.index} is given back`).toBe('1w/1h');
      expect(releasedAfterLastUse(canvas), `#${canvas.index} after its last use`).toBe(true);
    }
  }
  expect(usesAfterRelease(made)).toEqual([]);
};

const thrownBy = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
};

/** A 20x10 layer over a 40x20 bitmap: a logical raster and, with a backing wanted, a denser physical one. */
const dense = () => ({ layer: layerOf(20, 10), bitmap: bitmapOf(40, 20) });
const stageDense = (options: { maxPixelCount?: number } = {}) => {
  const { layer, bitmap } = dense();
  return stageProcessorInput(layer, bitmap, { preserveBacking: true, ...options });
};

describe('a staging call that returns', () => {
  it('hands over the logical raster alone and makes nothing else', () => {
    const made = installTrackedCanvas();
    const { layer, bitmap } = dense();

    const staged = stageProcessorInput(layer, bitmap);

    expect(made).toHaveLength(1);
    expect(staged.bitmap).toBe(made[0]);
    expect(staged.backing).toBeUndefined();
    expectOwnership(made, [staged.bitmap]);
    expect(drawn(made[0])).toBe(true);
  });

  it('hands over the logical raster and the physical backing, both live, with the baseline of the raster', () => {
    const made = installTrackedCanvas();

    const staged = stageDense();

    expect(made).toHaveLength(2);
    expect([staged.bitmap, staged.backing?.canvas]).toEqual([made[0], made[1]]);
    expect(Array.from(made[1].constructedAs)).toEqual([40, 20]);
    expect(Array.from(staged.backing!.baseline.data)).toEqual(Array.from(made[0].ctx.pixels));
    expectOwnership(made, [made[0], made[1]]);
    expect(drawn(made[0])).toBe(true);
    expect(drawn(made[1])).toBe(true);
  });

  it('gives back a physical raster that is no larger than the logical one, once, after its last use', () => {
    const made = installTrackedCanvas();

    // Scaled to a tenth, the logical raster is 10x10 and the physical one the same: nothing is kept.
    const staged = stageProcessorInput(layerOf(100, 100, { ...IDENTITY, a: 0.1, d: 0.1 }), bitmapOf(101, 100), {
      preserveBacking: true,
    });

    expect(staged.backing).toBeUndefined();
    expect(made).toHaveLength(2);
    expectOwnership(made, [staged.bitmap]);
  });

  it('never makes or resets anything when the layer’s own bitmap serves', () => {
    const made = installTrackedCanvas();
    const own = bitmapOf(20, 10);

    const staged = stageProcessorInput(layerOf(20, 10), own, { preserveBacking: true });

    expect(staged.bitmap).toBe(own);
    expect(made).toHaveLength(0);
    expect([own.width, own.height]).toEqual([20, 10]);
    expect(drawn({ ctx: { pixels: own.pixels } } as unknown as TrackedCanvas)).toBe(true);
  });

  it('does not reset the layer’s bitmap when a staged raster is made from it', () => {
    installTrackedCanvas();
    const { layer, bitmap } = dense();
    const before = Array.from(bitmap.pixels);

    stageProcessorInput(layer, bitmap, { preserveBacking: true });

    expect([bitmap.width, bitmap.height]).toEqual([40, 20]);
    expect(Array.from(bitmap.pixels)).toEqual(before);
  });
});

describe('a staging call that throws gives back what it made, once each, and reports the first failure', () => {
  it.each([
    ['the logical surface has no context', { nullContextAt: 0 }, 1],
    ['the physical surface has no context', { nullContextAt: 1 }, 2],
  ] as const)('when %s', (_name, faults, count) => {
    const made = installTrackedCanvas(faults as CanvasFaults);

    const error = thrownBy(stageDense);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/2D canvas context is required/);
    expect(made).toHaveLength(count);
    expectOwnership(made, []);
  });

  it.each([
    ['save', 'save', 1, 1, false],
    ['restore', 'restore', 1, 1, false],
    ['the logical draw', 'drawImage', 1, 1, false],
    ['the physical transform', 'setTransform', 1, 2, true],
    ['the physical draw', 'drawImage', 2, 2, false],
    ['the baseline read', 'getImageData', 1, 2, false],
  ] as const)('when %s fails', (_name, target, nth, count, rotated) => {
    const made = installTrackedCanvas();
    const injected = failAt(target, nth);

    // A rotated layer draws its physical raster through a transform; an upright one draws it straight.
    const error = thrownBy(() =>
      rotated
        ? stageProcessorInput(layerOf(20, 10, { a: 0, b: 1, c: -1, d: 0, e: 0, f: 0 }), bitmapOf(40, 20), {
            preserveBacking: true,
          })
        : stageDense()
    );

    expect(error).toBe(injected);
    expect(made).toHaveLength(count);
    expectOwnership(made, []);
  });

  it('when the physical surface cannot be made', () => {
    const made = installTrackedCanvas();
    failingConstruction(made, 1);

    const error = thrownBy(stageDense);

    expect(error).toBeInstanceOf(RangeError);
    expect(made).toHaveLength(1);
    expectOwnership(made, []);
  });

  it('when the backing is over the pixel budget, before the physical surface exists', () => {
    const made = installTrackedCanvas();

    const error = thrownBy(() => stageDense({ maxPixelCount: 200 }));

    expect(error).toBeInstanceOf(RangeError);
    expect(made).toHaveLength(1);
    expectOwnership(made, []);
  });

  it('when the whole staging is over the budget, before anything is made', () => {
    const made = installTrackedCanvas();

    expect(() => stageDense({ maxPixelCount: 10 })).toThrow();

    expect(made).toHaveLength(0);
  });

  it.each([
    ['save', 'save', 1],
    ['the logical draw', 'drawImage', 1],
    ['the physical draw', 'drawImage', 2],
    ['the baseline read', 'getImageData', 1],
  ] as const)(
    'with a surface that cannot be reset, when %s fails: the same error object, each side tried once',
    (_n, target, nth) => {
      const made = installTrackedCanvas({ throwOnResize: true });
      const injected = failAt(target, nth);

      const error = thrownBy(stageDense);

      expect(error).toBe(injected);
      for (const canvas of made) expect(zeroings(canvas)).toBe('1w/1h');
    }
  );

  it('with a surface that cannot be reset, still returns when a physical raster is merely not kept', () => {
    const made = installTrackedCanvas({ throwOnResize: true });

    const staged = stageProcessorInput(layerOf(100, 100, { ...IDENTITY, a: 0.1, d: 0.1 }), bitmapOf(101, 100), {
      preserveBacking: true,
    });

    expect(staged.backing).toBeUndefined();
    expect(made.map(zeroings)).toEqual(['0w/0h', '1w/1h']);
  });
});

describe('renderRasterBacking on its own', () => {
  const evaluation = () =>
    evaluatePresentation({
      position: { x: 0, y: 0, width: 20, height: 10 },
      sourceSize: { width: 20, height: 10 },
      operations: [],
      mode: 'layer-bounds',
    });

  it('returns a live raster it made, and none when the source is not denser than the logical grid', () => {
    const made = installTrackedCanvas();

    const physical = renderRasterBacking(bitmapOf(40, 20), { width: 20, height: 10 }, evaluation());
    const none = renderRasterBacking(bitmapOf(20, 10), { width: 20, height: 10 }, evaluation());

    expect(none).toBeUndefined();
    expect(made).toHaveLength(1);
    expect(physical).toBe(made[0]);
    expectOwnership(made, [physical]);
    expect(drawn(made[0])).toBe(true);
  });

  it.each([
    ['no context', { nullContextAt: 0 }, undefined],
    ['a failed draw', {}, 'drawImage'],
  ] as const)('gives back what it made on %s, and reports it', (_name, faults, target) => {
    const made = installTrackedCanvas(faults as CanvasFaults);
    const injected = target ? failAt(target, 1) : null;

    const error = thrownBy(() => renderRasterBacking(bitmapOf(40, 20), { width: 20, height: 10 }, evaluation()));

    if (injected) expect(error).toBe(injected);
    else expect((error as Error).message).toMatch(/2D canvas context is required/);
    expect(made).toHaveLength(1);
    expectOwnership(made, []);
  });

  it('gives nothing back when the budget refuses before it makes anything', () => {
    const made = installTrackedCanvas();

    expect(() => renderRasterBacking(bitmapOf(40, 20), { width: 20, height: 10 }, evaluation(), 5)).toThrow(RangeError);

    expect(made).toHaveLength(0);
  });
});

/** A small deterministic generator: the same seed gives the same layers. */
const rng = (seed: number) => () => {
  seed = (Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x6d2b79f5) | 0;
  return ((seed >>> 0) % 1_000_003) / 1_000_003;
};
const pick = <T>(random: () => number, items: readonly T[]): T => items[Math.floor(random() * items.length)]!;

describe('over seeded layers, bitmaps, transforms, limits and faults the ownership rule holds', () => {
  const SEEDS = Number(process.env.STAGING_RELEASE_SEEDS ?? 80);

  it(`holds for ${SEEDS} seeds`, () => {
    let thrown = 0;
    let returned = 0;
    let kept = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const random = rng(seed);
      const width = 4 + Math.floor(random() * 9);
      const height = 4 + Math.floor(random() * 9);
      const density = pick(random, [1, 1, 2, 3]);
      const bitmap = bitmapOf(width * density + pick(random, [0, 0, 1]), height * density);
      const transform = pick<Affine | undefined>(random, [
        undefined,
        { ...IDENTITY, a: 0.5, d: 0.5 },
        { ...IDENTITY, a: 2, d: 2 },
        { a: 0, b: 1, c: -1, d: 0, e: 0, f: 0 },
        { ...IDENTITY, a: -1 },
        { a: 0.8, b: 0.3, c: -0.3, d: 0.8, e: 0, f: 0 },
      ]);
      const preserveBacking = random() < 0.8;
      const limit = pick<number | undefined>(random, [undefined, undefined, 40, 150, 400, 5000]);
      const faultKind = pick(random, [
        'none',
        'none',
        'save',
        'drawImage',
        'getImageData',
        'setTransform',
        'ctx0',
        'ctx1',
      ]);

      const faults: CanvasFaults =
        faultKind === 'ctx0' ? { nullContextAt: 0 } : faultKind === 'ctx1' ? { nullContextAt: 1 } : {};
      const made = installTrackedCanvas({ ...faults, ...(random() < 0.3 ? { throwOnResize: true } : {}) });
      const injected =
        faultKind === 'save' ||
        faultKind === 'drawImage' ||
        faultKind === 'getImageData' ||
        faultKind === 'setTransform'
          ? failAt(faultKind, 1 + Math.floor(random() * 2))
          : null;
      const layer = layerOf(width, height, transform);
      const bitmapDims = [bitmap.width, bitmap.height];

      let staged: ReturnType<typeof stageProcessorInput> | null = null;
      let error: unknown = null;
      try {
        staged = stageProcessorInput(layer, bitmap, {
          preserveBacking,
          ...(limit === undefined ? {} : { maxPixelCount: limit }),
        });
      } catch (caught) {
        error = caught;
      }

      const where = `seed ${seed}`;
      if (staged) {
        returned += 1;
        const keep = ([staged.bitmap, staged.backing?.canvas] as unknown[]).filter((canvas): canvas is TrackedCanvas =>
          made.includes(canvas as TrackedCanvas)
        );
        kept += keep.length;
        for (const canvas of made) {
          if (keep.includes(canvas)) expect(zeroings(canvas), where).toBe('0w/0h');
          else {
            expect(zeroings(canvas), where).toBe('1w/1h');
            expect(releasedAfterLastUse(canvas), where).toBe(true);
          }
        }
        if (staged.bitmap === bitmap) expect(made, where).toHaveLength(0);
        // Whatever was handed over is whole: a picture where the layer has one, and a baseline that is its copy.
        if (staged.backing)
          expect(Array.from(staged.backing.baseline.data), where).toEqual(
            Array.from((staged.bitmap as unknown as TrackedCanvas).ctx.pixels)
          );
      } else {
        thrown += 1;
        if (injected?.fired()) expect(error, where).toBe(injected);
        for (const canvas of made) {
          expect(zeroings(canvas), where).toBe('1w/1h');
          expect(releasedAfterLastUse(canvas), where).toBe(true);
        }
      }
      expect(usesAfterRelease(made), where).toEqual([]);
      expect([bitmap.width, bitmap.height], where).toEqual(bitmapDims);
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
    // The sweep reaches both kinds of outcome, and keeps something on the way.
    expect(thrown).toBeGreaterThan(5);
    expect(returned).toBeGreaterThan(5);
    expect(kept).toBeGreaterThan(5);
  });
});
