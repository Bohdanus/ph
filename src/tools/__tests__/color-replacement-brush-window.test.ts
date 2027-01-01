/**
 * PEWORK-2085: a Discontinuous stroke plans over the brush and its Smoothness halo, not over the whole raster. The
 * oracle is the whole-raster plan, compared as final pixels and changed-pixel count.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  applyColorReplacementPlan,
  colorReplacement,
  COLOR_REPLACEMENT_MAX_STAGING_PIXELS,
  createBoundedColorReplacementPlan,
  createColorReplacementPlan,
  type ColorReplacementToolArgs,
} from '../colorReplacement.ts';
import { createPixelCanvasContext } from '../../test/setup.ts';
import type { Size } from '../../contexts/general-types.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const SAMPLE = { r: 200, g: 40, b: 40, a: 255 };

/** Mostly near the sampled colour, with other colours and partial alpha mixed in. */
const speckled = ({ width, height }: Size, random: () => number): Uint8ClampedArray => {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let at = 0; at < pixels.length; at += 4) {
    const near = random() < 0.75;
    pixels[at] = near ? SAMPLE.r + random() * 30 - 15 : random() * 256;
    pixels[at + 1] = near ? SAMPLE.g + random() * 30 - 15 : random() * 256;
    pixels[at + 2] = near ? SAMPLE.b + random() * 30 - 15 : random() * 256;
    pixels[at + 3] = random() < 0.2 ? random() * 256 : 255;
  }
  return pixels;
};

const imageOf = (pixels: Uint8ClampedArray, { width, height }: Size) =>
  ({ data: new Uint8ClampedArray(pixels), width, height, colorSpace: 'srgb' }) as ImageData;

const args = (overrides: Partial<ColorReplacementToolArgs> = {}): ColorReplacementToolArgs => ({
  alpha: 1,
  color: '#2060c0',
  lineWidth: 4,
  mode: 'color',
  tolerance: 30,
  limits: 'discontinuous',
  sampling: 'current-layer',
  smoothness: 10,
  sampleColor: SAMPLE,
  points: [{ x: 10, y: 10 }],
  toolName: 'color-replacement',
  ...overrides,
});

const firstDifferingByte = (actual: Uint8ClampedArray, expected: Uint8ClampedArray) =>
  actual.length === expected.length ? actual.findIndex((byte, index) => byte !== expected[index]) : 0;

/** Plans both ways, applies both, and reports whether the bounded plan used a window. */
const expectSameAsWholePlan = (
  pixels: Uint8ClampedArray,
  size: Size,
  stroke: ColorReplacementToolArgs,
  label: string
): { windowed: boolean; painted: boolean } => {
  const whole = imageOf(pixels, size);
  const wholePlan = createColorReplacementPlan(whole, stroke);
  const bounded = imageOf(pixels, size);
  const boundedPlan = createBoundedColorReplacementPlan(bounded, stroke);

  expect(boundedPlan?.changedPixelCount ?? 0, `${label}: changed pixels`).toBe(wholePlan?.changedPixelCount ?? 0);
  if (wholePlan) applyColorReplacementPlan(whole, wholePlan, stroke);
  if (boundedPlan) applyColorReplacementPlan(bounded, boundedPlan, stroke);
  expect(firstDifferingByte(bounded.data, whole.data), `${label}: first differing byte`).toBe(-1);
  return { windowed: Boolean(boundedPlan?.window), painted: Boolean(wholePlan) };
};

afterEach(() => vi.unstubAllGlobals());

/** Enough of a canvas for the processor: `getImageData` copies, as a real one does. */
class PixelCanvas {
  width: number;
  height: number;
  readonly pixels: Uint8ClampedArray;
  private readonly ctx: CanvasRenderingContext2D;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(width * height * 4);
    const size = { width, height };
    this.ctx = createPixelCanvasContext(this);
    vi.mocked(this.ctx.drawImage).mockImplementation(((source: { pixels: Uint8ClampedArray }) => {
      this.pixels.set(source.pixels);
    }) as unknown as CanvasRenderingContext2D['drawImage']);
    vi.mocked(this.ctx.getImageData).mockImplementation(() => imageOf(this.pixels, size));
    vi.mocked(this.ctx.putImageData).mockImplementation(((image: ImageData) => {
      this.pixels.set(image.data);
    }) as unknown as CanvasRenderingContext2D['putImageData']);
  }

  getContext() {
    return this.ctx;
  }
}

const runProcessor = (pixels: Uint8ClampedArray, size: Size, stroke: ColorReplacementToolArgs) => {
  const bitmap = { ...size, pixels, close: vi.fn() } as unknown as ImageBitmap;
  const [output] = colorReplacement({ bitmap, size })(stroke as unknown as ToolArgs);
  return (output as unknown as PixelCanvas).pixels;
};

describe('Color Replacement, Discontinuous, planned over the brush', () => {
  it('matches the whole-raster plan for seeded strokes, sizes, smoothness and modes', () => {
    const random = seeded(2085);
    const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)];
    const within = (low: number, high: number) => low + random() * (high - low);
    let windowed = 0;
    let whole = 0;

    for (let run = 0; run < 900; run += 1) {
      const size = { width: pick([1, 9, 40, 64]), height: pick([1, 7, 33, 48]) };
      const coordinate = (extent: number) => pick([Math.round(within(-8, extent + 8)), within(-8, extent + 8)]);
      const stroke = args({
        lineWidth: pick([0, 1, 1.5, 3, 6.25]),
        smoothness: pick([0, 3, 10, 27, 50]),
        tolerance: pick([0, 12, 60, 100]),
        alpha: pick([1, 0.5, 0.004]),
        mode: pick(['hue', 'saturation', 'color', 'luminosity', undefined] as const),
        points: Array.from({ length: pick([1, 2, 3]) }, () => ({
          x: coordinate(size.width),
          y: coordinate(size.height),
        })),
      });

      const result = expectSameAsWholePlan(speckled(size, random), size, stroke, `run ${run}`);
      if (result.painted) {
        if (result.windowed) windowed += 1;
        else whole += 1;
      }
    }

    expect(windowed).toBeGreaterThan(100);
    expect(whole).toBeGreaterThan(100);
  });

  it.each<[string, Partial<ColorReplacementToolArgs>]>([
    ['on the left and top edges', { points: [{ x: 0, y: 0 }], smoothness: 50 }],
    ['on the right and bottom edges', { points: [{ x: 119.5, y: 89.5 }], smoothness: 50 }],
    [
      'overlapping itself away from the origin',
      {
        points: [
          { x: 60.25, y: 40.75 },
          { x: 75, y: 44 },
          { x: 62, y: 41 },
        ],
        lineWidth: 7,
      },
    ],
    ['with no smoothness', { points: [{ x: 70, y: 50 }], smoothness: 0 }],
    ['wholly outside the raster', { points: [{ x: 400, y: -300 }] }],
    ['with a brush size that is not a number', { lineWidth: Number.NaN }],
    ['with an endless brush size', { lineWidth: Number.POSITIVE_INFINITY }],
    [
      'with a point whose y is not a number',
      {
        points: [
          { x: 10, y: 10 },
          { x: 12, y: Number.NaN },
        ],
      },
    ],
    ['with a missing first point', { points: [null, { x: 5, y: 5 }] as unknown as ColorReplacementToolArgs['points'] }],
    ['with a hole before its point', { points: Object.assign(new Array(2), { 1: { x: 5, y: 5 } }) }],
  ])('matches the whole-raster plan %s', (label, overrides) => {
    const size = { width: 120, height: 90 };

    expectSameAsWholePlan(speckled(size, seeded(7)), size, args(overrides), label);
  });

  it('keeps the whole raster for a point that is not a number, and for a brush that covers most of it', () => {
    const size = { width: 40, height: 30 };
    const pixels = speckled(size, seeded(3));
    const odd = args({
      points: [
        { x: 5, y: 5 },
        { x: Number.NaN, y: 8 },
      ],
    });
    const wide = args({ points: [{ x: 20, y: 15 }], lineWidth: 40 });

    expect(expectSameAsWholePlan(pixels, size, odd, 'not a number').windowed).toBe(false);
    expect(expectSameAsWholePlan(pixels, size, wide, 'wide brush').windowed).toBe(false);
  });

  it('takes a window of up to half the raster', () => {
    const size = { width: 40, height: 30 };
    const pixels = speckled(size, seeded(13));
    const spanning = (x: number) =>
      args({
        lineWidth: 2,
        smoothness: 0,
        points: [
          { x: 5, y: 4 },
          { x, y: 24 },
        ],
      });

    // 24 x 25 is exactly half of the 1200 pixels, and 25 x 25 is more.
    expect(expectSameAsWholePlan(pixels, size, spanning(24), 'half').windowed).toBe(true);
    expect(expectSameAsWholePlan(pixels, size, spanning(25), 'over half').windowed).toBe(false);
  });

  it('plans Contiguous over the whole raster', () => {
    const size = { width: 60, height: 40 };

    const result = expectSameAsWholePlan(
      speckled(size, seeded(11)),
      size,
      args({ limits: 'contiguous' }),
      'contiguous'
    );

    expect(result.windowed).toBe(false);
  });

  /** The length of every typed array made while `work` runs. */
  const allocatedDuring = (
    work: () => void,
    kinds: Array<'Uint8Array' | 'Float32Array' | 'Int32Array'> = ['Uint8Array', 'Float32Array', 'Int32Array']
  ): number[] => {
    const lengths: number[] = [];
    const counted = <T extends Uint8ArrayConstructor | Float32ArrayConstructor | Int32ArrayConstructor>(real: T): T =>
      new Proxy(real, {
        construct(target, argumentsList, newTarget) {
          const made = Reflect.construct(target, argumentsList, newTarget) as { length: number };
          lengths.push(made.length);
          return made;
        },
      });
    for (const kind of kinds) vi.stubGlobal(kind, counted(globalThis[kind]));
    try {
      work();
    } finally {
      vi.unstubAllGlobals();
    }
    return lengths;
  };

  it('makes no raster-sized field for a small stroke on a raster at the cap', () => {
    const size = { width: 4096, height: COLOR_REPLACEMENT_MAX_STAGING_PIXELS / 4096 };
    const image = imageOf(new Uint8ClampedArray(size.width * size.height * 4).fill(128), size);
    const stroke = args({
      points: [{ x: 2000, y: 1000 }],
      lineWidth: 20,
      sampleColor: { r: 128, g: 128, b: 128, a: 128 },
    });
    let changed = 0;

    const lengths = allocatedDuring(() => {
      changed = createBoundedColorReplacementPlan(image, stroke)?.changedPixelCount ?? 0;
    });

    expect(changed).toBeGreaterThan(0);
    // The brush is 41 px across, plus 2 px of Smoothness on each side.
    expect(Math.max(...lengths)).toBe(45 * 45);
  });

  it('gives the processor the same pixels as the whole-raster plan', () => {
    const size = { width: 80, height: 60 };
    const pixels = speckled(size, seeded(5));
    const stroke = args({
      points: [
        { x: 30, y: 20 },
        { x: 44, y: 26 },
      ],
      lineWidth: 5,
    });
    vi.stubGlobal('OffscreenCanvas', PixelCanvas);

    const output = runProcessor(pixels, size, stroke);

    const expected = imageOf(pixels, size);
    applyColorReplacementPlan(expected, createColorReplacementPlan(expected, stroke)!, stroke);
    expect(firstDifferingByte(output, expected.data)).toBe(-1);
    expect(firstDifferingByte(expected.data, pixels)).not.toBe(-1);
  });

  it('has the processor make no raster-sized strength field for a small stroke', () => {
    const size = { width: 400, height: 300 };
    const pixels = speckled(size, seeded(9));
    const stroke = args({ points: [{ x: 200, y: 150 }], lineWidth: 6 });
    vi.stubGlobal('OffscreenCanvas', PixelCanvas);
    let output: Uint8ClampedArray | null = null;

    const lengths = allocatedDuring(() => {
      output = runProcessor(pixels, size, stroke);
    }, ['Float32Array']);

    expect(firstDifferingByte(output!, pixels)).not.toBe(-1);
    expect(Math.max(...lengths)).toBe(17 * 17);
  });
});
