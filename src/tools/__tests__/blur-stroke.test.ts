import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { blur, blurStrokeRadius, isBlurStrokeArgs, type BlurToolArgs } from '../blur.ts';
import { commitKindForArgs, toolProcessors, type ToolProcessorDefinition } from '../toolProcessors.ts';
import { gaussianBlurRgba8 } from '../../filters/gaussian.ts';
import { BRUSH_SIZE_DEFAULT } from '../../util/brush-engine.ts';
import { CanvasFilterUnsupportedError, overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';
import {
  blendThroughCoverage,
  blendThroughCoveragePremultiplied,
  focusStrokeCoverage,
} from '../../util/focus-stroke.ts';
import { createPixelCanvasContext } from '../../test/setup.ts';
import type { Point, Size } from '../../contexts/general-types.ts';
import type { ToolArgs, ToolName } from '../../contexts/tool-types.ts';
import type { SelectionProcessorSnapshot } from '../../util/selection.ts';

// Wrapped, not replaced: the stroke tests read the arguments the processor hands the kernel (the
// strength mapping and the size of the region it filters), and the real arithmetic still runs.
vi.mock('../../filters/gaussian.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/gaussian.ts')>();
  return { ...actual, gaussianBlurRgba8: vi.fn(actual.gaussianBlurRgba8) };
});

// The oracle's kernel is the real one, taken from outside the mock so that running it does not add to
// the calls the tests inspect.
const actualGaussian = await vi.importActual<typeof import('../../filters/gaussian.ts')>('../../filters/gaussian.ts');

type MockCtx = CanvasRenderingContext2D;

/**
 * The pixel-capable replacement for the global `OffscreenCanvas` stub (see `blur.test.ts` and
 * `sharpen.test.ts`, whose recorders this follows): it keeps the instance list, the canvas's own
 * pixels, and the `ctx.filter` value at the moment of each `drawImage`, so a test can prove which
 * canvas the processor returned, read the result the way a browser would, and see that the stroke
 * path never set a canvas filter.
 */
class RecordingOffscreenCanvas {
  static instances: RecordingOffscreenCanvas[] = [];

  width: number;
  height: number;
  readonly pixels: Uint8ClampedArray;
  readonly filterValuesAtDraw: string[] = [];
  readonly ctx: MockCtx;

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.ceil(width));
    this.height = Math.max(1, Math.ceil(height));
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);

    const ctx = createPixelCanvasContext(this);
    vi.mocked(ctx.drawImage).mockImplementation(((source: unknown) => {
      const drawn = source as { pixels: Uint8ClampedArray };
      this.pixels.set(drawn.pixels.subarray(0, this.pixels.length));
      this.filterValuesAtDraw.push(ctx.filter);
    }) as unknown as MockCtx['drawImage']);
    // A COPY of the requested rectangle, because a real `getImageData` copies and reads only the
    // rectangle it is asked for.
    vi.mocked(ctx.getImageData).mockImplementation(((x = 0, y = 0, w = this.width, h = this.height) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let row = 0; row < h; row++) {
        const from = ((y + row) * this.width + x) * 4;
        data.set(this.pixels.subarray(from, from + w * 4), row * w * 4);
      }
      return { data, width: w, height: h, colorSpace: 'srgb' } as ImageData;
    }) as unknown as MockCtx['getImageData']);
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

/**
 * A deterministic, high-contrast field: a fixed-seed linear congruential generator (never
 * `Math.random`) fills R, G and B, and every eleventh texel is translucent so the alpha path is
 * exercised too. Strong texture matters: on a smooth field a blur changes almost nothing and a test
 * of WHERE it changed pixels would assert nothing.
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

const sourceBitmap = (pixels: Uint8ClampedArray, size: Size) =>
  ({ width: size.width, height: size.height, pixels, close: vi.fn() }) as unknown as ImageBitmap;

const blurWith = (pixels: Uint8ClampedArray, args: Partial<BlurToolArgs>, size: Size) => {
  const [canvas] = blur({ size, bitmap: sourceBitmap(pixels, size) })({ radius: 2, toolName: 'blur', ...args });

  // Structural, not truthy: the processor must return the document-sized canvas it just allocated.
  expect(canvas).toBe(RecordingOffscreenCanvas.instances.at(-1));
  expect((canvas as unknown as RecordingOffscreenCanvas).width).toBe(size.width);
  expect((canvas as unknown as RecordingOffscreenCanvas).height).toBe(size.height);

  return canvas as unknown as RecordingOffscreenCanvas;
};

beforeEach(() => {
  RecordingOffscreenCanvas.instances = [];
  vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
  overrideCanvasFilterSupport(null);
});

describe('blur legacy whole-layer form is byte-identical to before the stroke form existed', () => {
  const size: Size = { width: 12, height: 10 };
  const field = texturedField(size);
  const strokeOnlyFields = { size: 6, hardness: 0, strength: 80, selection: undefined };

  // GOLDENS, captured from `blur.ts` BEFORE the stroke form was added. Every history entry recorded
  // without a stroke replays through this path, so these may not move. The test canvas does not
  // implement `filter`, so the observable output of the whole-layer path is the string it sets before
  // drawing, the source it draws, and which canvas calls it makes; those are what is pinned.
  const GOLDEN_SOURCE_FINGERPRINT = 1214743983;
  const GOLDEN_FILTER_AT_DRAW: ReadonlyArray<readonly [number, string]> = [
    [2, 'blur(2px)'],
    [7.5, 'blur(7.5px)'],
    [0, 'blur(0px)'],
    [-3, 'blur(0px)'],
    [250, 'blur(100px)'],
    [Number.NaN, 'blur(0px)'],
  ];

  const observe = (args: Partial<BlurToolArgs>) => {
    RecordingOffscreenCanvas.instances = [];
    const canvas = blurWith(field, args, size);
    return {
      filter: canvas.filterValuesAtDraw,
      pixels: fingerprint(canvas.pixels),
      canvases: RecordingOffscreenCanvas.instances.length,
      draws: vi.mocked(canvas.ctx.drawImage).mock.calls.length,
      reads: vi.mocked(canvas.ctx.getImageData).mock.calls.length,
      writes: vi.mocked(canvas.ctx.putImageData).mock.calls.length,
      clips: vi.mocked(canvas.ctx.clip).mock.calls.length,
    };
  };

  it('pins the filter string, the drawn source and the canvas calls for six radii', () => {
    for (const [radius, filter] of GOLDEN_FILTER_AT_DRAW) {
      expect(observe({ radius }), `radius ${radius}`).toEqual({
        filter: [filter],
        pixels: GOLDEN_SOURCE_FINGERPRINT,
        canvases: 1,
        draws: 1,
        reads: 0,
        writes: 0,
        clips: 0,
      });
    }
  });

  it('ignores every stroke-only field when there are no points', () => {
    const golden = observe({ radius: 7.5 });
    expect(observe({ radius: 7.5, ...strokeOnlyFields })).toEqual(golden);
    expect(observe({ radius: 7.5, ...strokeOnlyFields, points: [] })).toEqual(golden);
  });

  it('keeps a recorded entry that has points but no strength on the whole-layer path, as it replays today', () => {
    // The shape the removed first focus-stroke build recorded: `points` and a frame, but no
    // `strength`. HEAD ignores `points` entirely, so replaying such an entry must not start
    // painting a brush stroke now.
    const recorded = {
      radius: 7.5,
      points: [{ x: 4, y: 4 }],
      rasterBounds: { x: 0, y: 0, width: 12, height: 10 },
    };
    expect(observe(recorded as Partial<BlurToolArgs>)).toEqual(observe({ radius: 7.5 }));
    expect(observe({ radius: 7.5, points: [{ x: 4, y: 4 }], size: 6, hardness: 50 })).toEqual(observe({ radius: 7.5 }));
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['null', null],
  ])(
    'keeps a stroke with a %s strength on the whole-layer path, as its JSON round trip replays',
    (_label, strength) => {
      const args = { radius: 7.5, points: [{ x: 4, y: 4 }], size: 6, hardness: 50, strength } as Partial<BlurToolArgs>;
      expect(observe(args)).toEqual(observe({ radius: 7.5 }));
    }
  );

  it('keeps an entry with a strength but no points on the whole-layer path', () => {
    expect(observe({ radius: 7.5, strength: 80, size: 6, hardness: 50 })).toEqual(observe({ radius: 7.5 }));
  });

  it('still refuses when the engine has no canvas filter, before touching a canvas', () => {
    overrideCanvasFilterSupport(false);

    expect(() => blurWith(field, { radius: 7.5 }, size)).toThrow(CanvasFilterUnsupportedError);
    expect(RecordingOffscreenCanvas.instances).toHaveLength(0);
    expect(() => blurWith(field, { radius: 7.5, points: [{ x: 1, y: 1 }] } as Partial<BlurToolArgs>, size)).toThrow(
      CanvasFilterUnsupportedError
    );
  });

  it('still throws without a source bitmap', () => {
    expect(() => blur({ size, bitmap: undefined as unknown as ImageBitmap })({ radius: 2, toolName: 'blur' })).toThrow(
      'Blur tool requires a source bitmap'
    );
  });
});

describe('isBlurStrokeArgs', () => {
  const point = { x: 3, y: 4 };

  it('accepts non-empty points together with a numeric strength', () => {
    expect(isBlurStrokeArgs({ toolName: 'blur', radius: 2, points: [point], strength: 50 })).toBe(true);
    expect(isBlurStrokeArgs({ toolName: 'blur', points: [point, point], strength: 0 })).toBe(true);
  });

  it.each([
    ['no points', { toolName: 'blur', radius: 2, strength: 50 }],
    ['empty points', { toolName: 'blur', radius: 2, points: [], strength: 50 }],
    ['points that are not an array', { toolName: 'blur', points: point, strength: 50 }],
    ['no strength', { toolName: 'blur', radius: 2, points: [point] }],
    ['a null strength', { toolName: 'blur', points: [point], strength: null }],
    // JSON writes NaN and Infinity as null, so a stroke recorded with either replays as the `null`
    // case above. Classifying them as the legacy form NOW keeps record time and replay time equal.
    ['a NaN strength', { toolName: 'blur', points: [point], strength: Number.NaN }],
    ['an Infinity strength', { toolName: 'blur', points: [point], strength: Number.POSITIVE_INFINITY }],
    ['a -Infinity strength', { toolName: 'blur', points: [point], strength: Number.NEGATIVE_INFINITY }],
    ['a string strength', { toolName: 'blur', points: [point], strength: '50' }],
    [
      'the legacy recorded shape (points and a frame, no strength)',
      { toolName: 'blur', radius: 2, points: [point], rasterBounds: { x: 0, y: 0, width: 5, height: 5 } },
    ],
    ['another tool', { toolName: 'sharpen', points: [point], strength: 50 }],
    ['no tool name', { points: [point], strength: 50 }],
  ])('rejects %s', (_label, args) => {
    expect(isBlurStrokeArgs(args)).toBe(false);
  });

  it('rejects null, undefined and non-objects', () => {
    for (const value of [null, undefined, 0, 'blur', true]) expect(isBlurStrokeArgs(value)).toBe(false);
  });
});

describe('commitKindForArgs', () => {
  const strokeArgs = { toolName: 'blur', radius: 2, points: [{ x: 3, y: 4 }], strength: 50, size: 10, hardness: 50 };

  it('classifies a stroked blur as a raster commit and a whole-layer blur as its registered layer operation', () => {
    expect(toolProcessors.blur.commit).toBe('layer-operation');
    expect(commitKindForArgs(toolProcessors.blur, strokeArgs as unknown as ToolArgs)).toBe('raster');
    expect(commitKindForArgs(toolProcessors.blur, { toolName: 'blur', radius: 2 })).toBe('layer-operation');
  });

  it('keeps the whole-layer commit for every blur shape the stroke form does not own', () => {
    for (const args of [
      { toolName: 'blur', radius: 2, points: [{ x: 3, y: 4 }] },
      { toolName: 'blur', radius: 2, points: [], strength: 50 },
      { toolName: 'blur', radius: 2, strength: 50 },
      { toolName: 'blur', radius: 2, points: [{ x: 3, y: 4 }], rasterBounds: { x: 0, y: 0, width: 4, height: 4 } },
    ]) {
      expect(commitKindForArgs(toolProcessors.blur, args as unknown as ToolArgs), JSON.stringify(args)).toBe(
        'layer-operation'
      );
    }
  });

  it('keeps a non-finite or null strength on the whole-layer commit, exactly as the JSON round trip would', () => {
    for (const strength of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null]) {
      const args = { ...strokeArgs, strength } as unknown as ToolArgs;
      expect(commitKindForArgs(toolProcessors.blur, args), String(strength)).toBe('layer-operation');
    }
    // A JSON round trip of the same args lands on the same classification.
    const roundTripped = JSON.parse(JSON.stringify({ ...strokeArgs, strength: Number.NaN })) as ToolArgs;
    expect(commitKindForArgs(toolProcessors.blur, roundTripped)).toBe('layer-operation');
  });

  it('does not touch the registry entry, and the answer is a pure function of its arguments', () => {
    const before = { ...toolProcessors.blur };
    commitKindForArgs(toolProcessors.blur, strokeArgs as unknown as ToolArgs);
    expect(toolProcessors.blur).toEqual(before);
    expect(commitKindForArgs(toolProcessors.blur, strokeArgs as unknown as ToolArgs)).toBe('raster');
  });

  it('answers the processor commit for null and undefined args', () => {
    expect(commitKindForArgs(toolProcessors.blur, null)).toBe('layer-operation');
    expect(commitKindForArgs(toolProcessors.blur, undefined)).toBe('layer-operation');
    expect(commitKindForArgs(toolProcessors.sharpen, undefined)).toBe('raster');
  });

  it('answers every other registered tool its own commit, whatever stroke-shaped args it is given', () => {
    const strokeShaped = { points: [{ x: 3, y: 4 }], strength: 50, size: 10, hardness: 50 };
    for (const [toolName, processor] of Object.entries(toolProcessors) as [ToolName, ToolProcessorDefinition][]) {
      if (toolName === 'blur') continue;
      expect(commitKindForArgs(processor, { toolName, ...strokeShaped } as unknown as ToolArgs), toolName).toBe(
        processor.commit
      );
    }
  });

  it('leaves the other whole-layer filters on the layer operation even with stroke fields', () => {
    for (const toolName of ['color', 'levels'] as const) {
      expect(
        commitKindForArgs(toolProcessors[toolName], {
          toolName,
          points: [{ x: 3, y: 4 }],
          strength: 50,
        } as unknown as ToolArgs)
      ).toBe('layer-operation');
    }
  });
});

describe('blur stroke strength mapping (app-defined)', () => {
  // [strength, radius px]. Literal on purpose: this table IS the pinned mapping, so a retuned
  // constant or a changed rounding rule fails here and not silently in saved documents.
  const MAPPING: ReadonlyArray<readonly [number, number]> = [
    [1, 0.6],
    [10, 1.1],
    [25, 1.9],
    [30, 2.2],
    [50, 3.3],
    [75, 4.6],
    [100, 6],
  ];

  it.each(MAPPING)('strength %i runs radius %f', (strength, radius) => {
    expect(blurStrokeRadius(strength)).toBe(radius);
  });

  it('rounds the radius half up to a tenth', () => {
    // 55 * 10 / 100 = 5.5 tenths -> 6, and 55 * 30 / 100 = 16.5 -> 17. Floor or half-to-even
    // rounding would read 1.0 and 2.1 here.
    expect(blurStrokeRadius(10)).toBe(1.1);
    expect(blurStrokeRadius(30)).toBe(2.2);
  });

  it('is monotonic in strength and stays inside the Gaussian kernel range', () => {
    let previous = blurStrokeRadius(1)!;
    for (let strength = 2; strength <= 100; strength++) {
      const current = blurStrokeRadius(strength)!;
      expect(current).toBeGreaterThanOrEqual(previous);
      expect(Math.round(current * 10) / 10).toBe(current);
      expect(current).toBeGreaterThanOrEqual(0.5);
      expect(current).toBeLessThanOrEqual(6);
      previous = current;
    }
  });

  it('answers null (no work) for zero, negative and non-finite strength, and clamps a finite one above 100', () => {
    expect(blurStrokeRadius(0)).toBeNull();
    expect(blurStrokeRadius(-5)).toBeNull();
    expect(blurStrokeRadius(Number.NaN)).toBeNull();
    expect(blurStrokeRadius(Number.POSITIVE_INFINITY)).toBeNull();
    expect(blurStrokeRadius(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(blurStrokeRadius(250)).toBe(6);
  });

  it('gives a tiny positive strength a real radius rather than a rejected zero', () => {
    expect(blurStrokeRadius(0.01)).toBe(0.5);
  });
});

describe('blur stroke form', () => {
  const frame: Size = { width: 48, height: 40 };
  const field = texturedField(frame);
  const MAPPING: ReadonlyArray<readonly [number, number]> = [
    [1, 0.6],
    [10, 1.1],
    [25, 1.9],
    [50, 3.3],
    [75, 4.6],
    [100, 6],
  ];
  const sweep: Point[] = [
    { x: 12, y: 20 },
    { x: 36, y: 20 },
  ];

  const wholeFrameBlur = (data: Uint8ClampedArray, radius: number): Uint8ClampedArray =>
    actualGaussian.gaussianBlurRgba8(data, frame.width, frame.height, radius);

  type StrokeArgs = Partial<BlurToolArgs>;
  const stroke = (args: StrokeArgs, source = field, size = frame) =>
    blurWith(source, { points: sweep, size: 10, hardness: 100, strength: 100, ...args }, size);

  /**
   * The oracle: the WHOLE frame run through the deterministic Gaussian blur at the literal radius
   * from the pinned table, lerped through the coverage by `blendThroughCoveragePremultiplied`. The processor
   * filters only a padded part of the frame, and this proves it agrees with filtering all of it.
   */
  const reference = (
    args: { points: Point[]; size: number; hardness: number; strength: number; selection?: SelectionProcessorSnapshot },
    radius: number,
    source = field
  ): Uint8ClampedArray => {
    const coverage = focusStrokeCoverage(
      frame,
      args.points,
      { size: args.size, hardness: args.hardness },
      args.selection
    );
    if (!coverage) return new Uint8ClampedArray(source);
    return blendThroughCoveragePremultiplied(source, wholeFrameBlur(source, radius), coverage, args.strength);
  };

  beforeEach(() => {
    vi.mocked(gaussianBlurRgba8).mockClear();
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
   * its own, so, exactly as `sharpen.test.ts` does, only the FIRST canvas made in a run (the
   * processor's output) gets a context and every later one answers `null`, which sends the
   * rasterizer down its CPU fallback.
   */
  const strokeUnderSelection = (args: StrokeArgs): RecordingOffscreenCanvas => {
    class FirstCanvasOnly extends RecordingOffscreenCanvas {
      override getContext(): MockCtx {
        return (RecordingOffscreenCanvas.instances[0] === this ? this.ctx : null) as unknown as MockCtx;
      }
    }
    RecordingOffscreenCanvas.instances = [];
    vi.stubGlobal('OffscreenCanvas', FirstCanvasOnly as unknown as typeof OffscreenCanvas);

    const [canvas] = blur({ size: frame, bitmap: sourceBitmap(field, frame) })({
      radius: 2,
      toolName: 'blur',
      points: sweep,
      size: 10,
      hardness: 100,
      strength: 100,
      ...args,
    });
    expect(canvas).toBe(RecordingOffscreenCanvas.instances[0]);
    return canvas as unknown as RecordingOffscreenCanvas;
  };

  it.each(MAPPING)('at strength %i equals the whole-frame blur blended through the coverage', (strength, radius) => {
    for (const hardness of [0, 50, 100]) {
      const args = { points: sweep, size: 10, hardness, strength };
      expect(Array.from(stroke({ hardness, strength }).pixels), `hardness ${hardness}`).toEqual(
        Array.from(reference(args, radius))
      );
    }
  });

  it('hands the kernel the radius the strength mapping names, on the whole of a padded region', () => {
    stroke({ strength: 50 });

    expect(vi.mocked(gaussianBlurRgba8)).toHaveBeenCalledTimes(1);
    const [data, width, height, radius] = vi.mocked(gaussianBlurRgba8).mock.calls[0]!;
    expect(radius).toBe(3.3);
    expect(data.length).toBe(width * height * 4);
  });

  it('allocates two arrays of the region, the read-back and the blur, and no third copy to blend into', () => {
    stroke({ strength: 50 });
    const [, width, height] = vi.mocked(gaussianBlurRgba8).mock.calls[0]!;
    const regionBytes = width * height * 4;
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

    // The recorder's `getImageData` and the Gaussian's output. A blend clone is a third.
    expect(lengths.filter((length) => length === regionBytes)).toHaveLength(2);
  });

  it('is deterministic: two runs over the same source give identical bytes, and no random number is drawn', () => {
    const random = vi.spyOn(Math, 'random');
    try {
      const first = stroke({});
      const second = stroke({});

      expect(second).not.toBe(first);
      expect(Array.from(second.pixels)).toEqual(Array.from(first.pixels));
      expect(fingerprint(second.pixels)).toBe(fingerprint(first.pixels));
      expect(random).not.toHaveBeenCalled();
    } finally {
      random.mockRestore();
    }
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
    expect(changedInside).toBeGreaterThan(100);
  });

  it('does not read the legacy radius once there are points and a strength', () => {
    const base = Array.from(stroke({}).pixels);

    expect(Array.from(stroke({ radius: 100 }).pixels)).toEqual(base);
    expect(Array.from(stroke({ radius: 0 }).pixels)).toEqual(base);
    expect(Array.from(stroke({ radius: Number.NaN }).pixels)).toEqual(base);
    // And it is not the whole-layer form: that draws once through `ctx.filter` and reads nothing back.
    expect(RecordingOffscreenCanvas.instances.at(-1)!.filterValuesAtDraw).toEqual(['']);
  });

  it('filters only the stroke bounds padded by the kernel reach, yet matches filtering the whole frame', () => {
    // One dab of size 10 at (24, 20): the half-open disc covers x 20..28 and y 16..24. Strength 50 is
    // radius 3.3, so the kernel reach is ceil(3 * 3.3) = 10 and the region is x 10..38, y 6..34.
    const click = { points: [{ x: 24, y: 20 }], size: 10, hardness: 100, strength: 50 };
    const out = stroke(click).pixels;

    const [, width, height] = vi.mocked(gaussianBlurRgba8).mock.calls[0]!;
    expect({ width, height }).toEqual({ width: 29, height: 29 });
    expect(Array.from(out)).toEqual(Array.from(reference(click, 3.3)));
  });

  it('clamps the padded region to the frame, so edge and corner strokes still match the whole frame', () => {
    const placements: Point[][] = [
      [{ x: 2, y: 2 }],
      [{ x: 46, y: 38 }],
      [{ x: 0, y: 20 }],
      [{ x: 47, y: 0 }],
      [
        { x: 3, y: 36 },
        { x: 44, y: 3 },
      ],
    ];
    for (const points of placements) {
      const args = { points, size: 10, hardness: 50, strength: 50 };
      expect(Array.from(stroke(args).pixels), JSON.stringify(points)).toEqual(Array.from(reference(args, 3.3)));
    }

    // The corner click: x and y 0..6 covered, padded by 10 and clamped to the frame at 0.
    vi.mocked(gaussianBlurRgba8).mockClear();
    stroke({ points: [{ x: 2, y: 2 }], strength: 50 });
    const [, width, height] = vi.mocked(gaussianBlurRgba8).mock.calls[0]!;
    expect({ width, height }).toEqual({ width: 17, height: 17 });
  });

  it('leaves a soft edge at hardness 0 and a pure two-valued edge at hardness 100', () => {
    const whole = wholeFrameBlur(field, 6);
    const classify = (hardness: number) => {
      const out = stroke({ hardness }).pixels;
      let intermediate = 0;
      for (let i = 0; i < out.length; i++) {
        if (out[i] !== field[i] && out[i] !== whole[i]) intermediate++;
      }
      return intermediate;
    };

    expect(classify(100)).toBe(0);
    expect(classify(0)).toBeGreaterThan(50);
  });

  it('blends alpha straight and colour premultiplied, with the rounding rule restated here', () => {
    // An oracle that restates the arithmetic rather than calling the blend, so the rule is pinned at
    // the tool as well as in its own module: a replayed stroke must land on the bytes the drag showed.
    const args = { points: sweep, size: 12, hardness: 30, strength: 60 };
    const out = stroke(args).pixels;
    const coverage = focusStrokeCoverage(frame, sweep, { size: 12, hardness: 30 })!;
    const whole = wholeFrameBlur(field, blurStrokeRadius(60)!);

    let fractional = 0;
    let translucentBlended = 0;
    for (let pixel = 0; pixel < coverage.length; pixel++) {
      const weight = coverage[pixel] * (args.strength / 100);
      const base = pixel * 4;
      if (!(weight > 0)) {
        for (let channel = 0; channel < 4; channel++) expect(out[base + channel]).toBe(field[base + channel]);
        continue;
      }
      if (weight < 1) fractional++;
      const alpha = field[base + 3] + (whole[base + 3] - field[base + 3]) * weight;
      if (alpha < 255) translucentBlended++;
      expect(out[base + 3], `pixel ${pixel} alpha`).toBe(Math.round(alpha));
      for (let channel = 0; channel < 3; channel++) {
        const from = field[base + channel] * field[base + 3];
        const to = whole[base + channel] * whole[base + 3];
        expect(out[base + channel], `pixel ${pixel} channel ${channel}`).toBe(
          Math.round((from + (to - from) * weight) / alpha)
        );
      }
    }
    // Most of a soft stroke is partial coverage, and the field has translucent texels, so both the
    // rounding and the alpha weighting are exercised and not vacuous.
    expect(fractional).toBeGreaterThan(100);
    expect(translucentBlended).toBeGreaterThan(5);
  });

  it('is not the straight-alpha blend: at partial weight on a translucent field the two disagree', () => {
    // At full weight both blends return the filtered pixel, so the difference lives in the soft edge
    // and at partial strength, where the field's translucent texels carry a different alpha than their
    // blurred neighbours.
    const out = stroke({ points: sweep, hardness: 30, strength: 60 }).pixels;
    const coverage = focusStrokeCoverage(frame, sweep, { size: 10, hardness: 30 })!;
    const straight = blendThroughCoverage(field, wholeFrameBlur(field, blurStrokeRadius(60)!), coverage, 60);

    let differing = 0;
    for (let i = 0; i < out.length; i++) if (out[i] !== straight[i]) differing++;
    expect(differing).toBeGreaterThan(20);
  });

  it('writes the full filtered pixel at the centre of a hardness 0 dab at strength 100', () => {
    const whole = wholeFrameBlur(field, 6);
    const out = stroke({ points: [{ x: 24, y: 20 }], hardness: 0 }).pixels;
    const centre = (20 * frame.width + 24) * 4;

    expect(Array.from(out.subarray(centre, centre + 4))).toEqual(Array.from(whole.subarray(centre, centre + 4)));
  });

  it('is the identity at strength 0 and below it, and does no filtering', () => {
    for (const strength of [0, -20]) {
      expect(Array.from(stroke({ strength }).pixels), `strength ${strength}`).toEqual(Array.from(field));
    }
    expect(vi.mocked(gaussianBlurRgba8)).not.toHaveBeenCalled();
  });

  it('treats a strength above 100 as 100', () => {
    expect(Array.from(stroke({ strength: 400 }).pixels)).toEqual(Array.from(stroke({ strength: 100 }).pixels));
  });

  it('scales the effect with strength: half strength runs a smaller radius and a lighter blend', () => {
    const click = { points: [{ x: 24, y: 20 }], size: 10, hardness: 100, strength: 50 };
    const half = stroke(click).pixels;

    expect(Array.from(half)).toEqual(Array.from(reference(click, 3.3)));
    expect(Array.from(half)).not.toEqual(Array.from(stroke({ points: [{ x: 24, y: 20 }] }).pixels));
  });

  it('distinguishes stationary samples in one stroke from two successive strokes', () => {
    const centre = { x: 24, y: 20 };
    const dab = { points: [centre], hardness: 50, strength: 50 };
    const once = stroke(dab).pixels;

    vi.mocked(gaussianBlurRgba8).mockClear();
    const held = stroke({ ...dab, points: [centre, centre, centre, centre] }).pixels;
    expect(gaussianBlurRgba8).toHaveBeenCalledTimes(1);
    expect(held).toEqual(once);

    const twice = stroke(dab, once).pixels;
    const at = (centre.y * frame.width + centre.x) * 4;
    expect(twice.subarray(at, at + 4)).not.toEqual(once.subarray(at, at + 4));
    expect(twice.subarray(0, 4)).toEqual(field.subarray(0, 4));
  });

  it('clips the stroke to the selection it started under', () => {
    const selection = rect(0, 0, 24, 40);
    const args = { points: sweep, size: 10, hardness: 100, strength: 100, selection };
    const unclipped = stroke({}).pixels;
    const out = strokeUnderSelection({ selection }).pixels;

    let changedInside = 0;
    for (let y = 0; y < frame.height; y++) {
      for (let x = 0; x < frame.width; x++) {
        const offset = (y * frame.width + x) * 4;
        const same = [0, 1, 2, 3].every((channel) => out[offset + channel] === field[offset + channel]);
        if (x >= 24) expect(same, `(${x}, ${y}) is outside the selection`).toBe(true);
        else if (!same) changedInside++;
      }
    }
    expect(changedInside).toBeGreaterThan(50);
    expect(Array.from(out)).toEqual(Array.from(reference(args, 6)));
    // And the unclipped stroke does reach the excluded half, so the assertion above is not vacuous.
    expect(Array.from(unclipped)).not.toEqual(Array.from(out));
  });

  it('returns the source untouched, and filters nothing, when the selection excludes the whole stroke', () => {
    const out = strokeUnderSelection({ selection: rect(0, 30, 48, 10) }).pixels;

    expect(Array.from(out)).toEqual(Array.from(field));
    expect(vi.mocked(gaussianBlurRgba8)).not.toHaveBeenCalled();
  });

  it('is the identity for points entirely outside the frame, and does not throw', () => {
    for (const points of [[{ x: -50, y: -50 }], [{ x: 1000, y: 5 }], [{ x: 5, y: -300 }]]) {
      expect(Array.from(stroke({ points }).pixels), JSON.stringify(points)).toEqual(Array.from(field));
    }
    expect(vi.mocked(gaussianBlurRgba8)).not.toHaveBeenCalled();
  });

  it('paints the part of a stroke that overlaps the frame when its centre is outside it', () => {
    const args = { points: [{ x: -2, y: 20 }], size: 14, hardness: 100, strength: 100 };
    const out = stroke(args).pixels;

    expect(Array.from(out)).toEqual(Array.from(reference(args, 6)));
    expect(Array.from(out)).not.toEqual(Array.from(field));
  });

  it('falls back to the engine default tip when size or hardness is not a number, rather than hanging', () => {
    const base = { points: [{ x: 24, y: 20 }], strength: 100 };
    const defaults = stroke({ ...base, size: BRUSH_SIZE_DEFAULT, hardness: 100 }).pixels;

    for (const tip of [
      { size: Number.NaN, hardness: Number.NaN },
      { size: undefined, hardness: undefined },
    ]) {
      expect(Array.from(stroke({ ...base, ...tip }).pixels), JSON.stringify(tip)).toEqual(Array.from(defaults));
    }
    expect(Array.from(defaults)).not.toEqual(Array.from(field));
  });

  it('draws a single point as a dab, and a long fast drag as an unbroken line', () => {
    const click = stroke({ points: [{ x: 24, y: 20 }] }).pixels;
    expect(Array.from(click)).not.toEqual(Array.from(field));

    const line = [
      { x: 4, y: 20 },
      { x: 44, y: 20 },
    ];
    const drag = stroke({ points: line, size: 6 }).pixels;
    const coverage = focusStrokeCoverage(frame, line, { size: 6, hardness: 100 })!;
    const whole = wholeFrameBlur(field, 6);
    for (let x = 4; x <= 44; x++) {
      const pixel = 20 * frame.width + x;
      expect(coverage[pixel]).toBeGreaterThan(0);
      expect(Array.from(drag.subarray(pixel * 4, pixel * 4 + 4)), `x ${x}`).toEqual(
        Array.from(whole.subarray(pixel * 4, pixel * 4 + 4))
      );
    }
  });

  it('spills alpha into a transparent neighbour inside the footprint and not outside it', () => {
    // Left half opaque texture, right half fully transparent with a hidden red colour. A blur
    // through a stroke over the seam must fade alpha into the transparent side, and the hidden colour
    // must not bleed in (the kernel works on premultiplied colour).
    const seam = new Uint8ClampedArray(field);
    for (let y = 0; y < frame.height; y++) {
      for (let x = 0; x < frame.width; x++) {
        const offset = (y * frame.width + x) * 4;
        if (x >= 24) seam.set([255, 0, 0, 0], offset);
        else seam[offset + 3] = 255;
      }
    }
    const args = { points: [{ x: 24, y: 20 }], size: 12, hardness: 100, strength: 100 };
    const out = stroke(args, seam).pixels;
    const coverage = focusStrokeCoverage(frame, args.points, { size: 12, hardness: 100 })!;

    let spilled = 0;
    for (let y = 0; y < frame.height; y++) {
      for (let x = 24; x < frame.width; x++) {
        const pixel = y * frame.width + x;
        const alpha = out[pixel * 4 + 3];
        if (coverage[pixel] > 0 && alpha > 0) spilled++;
        if (coverage[pixel] === 0) expect(alpha, `(${x}, ${y}) is outside the footprint`).toBe(0);
      }
    }
    expect(spilled).toBeGreaterThan(10);
    expect(Array.from(out)).toEqual(Array.from(reference(args, 6, seam)));
  });

  it('does not erode the alpha of an opaque layer at its own edge, so the frame needs no widening', () => {
    // The old canvas filter sampled the transparent surround at the layer edge and faded the alpha
    // there; the deterministic kernel clamps to the edge pixel instead. A corner stroke over a fully
    // opaque layer must leave every alpha byte opaque.
    const opaque = new Uint8ClampedArray(field);
    for (let pixel = 0; pixel < frame.width * frame.height; pixel++) opaque[pixel * 4 + 3] = 255;

    for (const corner of [
      { x: 0, y: 0 },
      { x: 47, y: 0 },
      { x: 0, y: 39 },
      { x: 47, y: 39 },
    ]) {
      const out = stroke({ points: [corner], size: 16 }, opaque).pixels;
      for (let pixel = 0; pixel < frame.width * frame.height; pixel++) {
        expect(out[pixel * 4 + 3], `corner ${JSON.stringify(corner)} pixel ${pixel}`).toBe(255);
      }
      expect(Array.from(out)).not.toEqual(Array.from(opaque));
    }
  });

  it('leaves a flat field untouched, so the blur cannot tint or drift a constant', () => {
    const flat = new Uint8ClampedArray(frame.width * frame.height * 4);
    for (let pixel = 0; pixel < frame.width * frame.height; pixel++) flat.set([90, 140, 200, 255], pixel * 4);

    expect(Array.from(stroke({}, flat).pixels)).toEqual(Array.from(flat));
  });

  it('uses no canvas filter and allocates no scratch surface', () => {
    const canvas = stroke({});

    expect(RecordingOffscreenCanvas.instances).toHaveLength(1);
    expect(canvas.filterValuesAtDraw).toEqual(['']);
    expect((canvas.ctx as unknown as { filter: string }).filter).toBe('');
    expect(canvas.ctx.clip).not.toHaveBeenCalled();
  });

  it('does not need the canvas filter the whole-layer form is refused without', () => {
    overrideCanvasFilterSupport(false);

    expect(() => stroke({})).not.toThrow();
    expect(Array.from(stroke({}).pixels)).not.toEqual(Array.from(field));
  });

  it('reads and writes back only the stroke box padded by the kernel reach, once each', () => {
    // The same click as the bounds test: the region is x 10..38, y 6..34, 29 by 29.
    const canvas = stroke({ points: [{ x: 24, y: 20 }], size: 10, hardness: 100, strength: 50 });

    expect(vi.mocked(canvas.ctx.getImageData).mock.calls).toEqual([[10, 6, 29, 29]]);
    const writes = vi.mocked(canvas.ctx.putImageData).mock.calls;
    expect(writes).toHaveLength(1);
    expect(writes[0]!.slice(1)).toEqual([10, 6]);
    expect({ width: writes[0]![0].width, height: writes[0]![0].height }).toEqual({ width: 29, height: 29 });
  });

  it('does not read or write anything when there is nothing to blur', () => {
    for (const args of [{ strength: 0 }, { points: [{ x: -90, y: -90 }] }]) {
      const canvas = stroke(args);
      expect(vi.mocked(canvas.ctx.getImageData), JSON.stringify(args)).not.toHaveBeenCalled();
      expect(vi.mocked(canvas.ctx.putImageData), JSON.stringify(args)).not.toHaveBeenCalled();
    }
  });

  it('does not modify its source or its args', () => {
    const before = new Uint8ClampedArray(field);
    const points: Point[] = [
      { x: 12, y: 20 },
      { x: 36, y: 20 },
    ];
    const selection = rect(0, 0, 24, 40);
    const selectionBefore = JSON.stringify(selection);
    strokeUnderSelection({ points, selection });

    expect(Array.from(field)).toEqual(Array.from(before));
    expect(points).toEqual([
      { x: 12, y: 20 },
      { x: 36, y: 20 },
    ]);
    expect(JSON.stringify(selection)).toBe(selectionBefore);
  });

  it('returns the drawn source when the canvas cannot read back, as the whole-layer form would', () => {
    vi.unstubAllGlobals();
    class NoReadBackOffscreenCanvas extends RecordingOffscreenCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        this.ctx.getImageData = undefined as unknown as MockCtx['getImageData'];
        this.ctx.putImageData = undefined as unknown as MockCtx['putImageData'];
      }
    }
    vi.stubGlobal('OffscreenCanvas', NoReadBackOffscreenCanvas as unknown as typeof OffscreenCanvas);

    const [canvas] = blur({ size: frame, bitmap: sourceBitmap(field, frame) })({
      radius: 2,
      toolName: 'blur',
      points: sweep,
      size: 10,
      hardness: 100,
      strength: 100,
    });

    expect(canvas).toBeInstanceOf(NoReadBackOffscreenCanvas);
    expect(Array.from((canvas as unknown as RecordingOffscreenCanvas).pixels)).toEqual(Array.from(field));
    expect(vi.mocked(gaussianBlurRgba8)).not.toHaveBeenCalled();
  });
});
