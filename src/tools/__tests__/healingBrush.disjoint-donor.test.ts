/**
 * PEWORK-2082: the Healing Brush reads its donor from the working buffer only when no stroke can write what it reads.
 * The oracle is the processor's own stroke loop over a full private copy of the donor, compared byte for byte.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  healingBrush,
  healStrokes,
  HEALING_BRUSH_SPACING_PERCENT,
  type HealingBrushToolArgs,
} from '../healingBrush.ts';
import { createPixelCanvasContext } from '../../test/setup.ts';
import { brushDabCenters, clampBrushTipSettings } from '../../util/brush-engine.ts';
import type { Point, Size } from '../../contexts/general-types.ts';

/** Enough of a canvas for a raster processor: `getImageData` copies, as a real one does. */
class PixelCanvas {
  static made: PixelCanvas[] = [];
  readonly pixels: Uint8ClampedArray;
  private readonly ctx: CanvasRenderingContext2D;
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(width * height * 4);
    const ctx = createPixelCanvasContext(this);
    vi.mocked(ctx.drawImage).mockImplementation(((source: { pixels: Uint8ClampedArray }) => {
      this.pixels.set(source.pixels);
    }) as unknown as CanvasRenderingContext2D['drawImage']);
    vi.mocked(ctx.getImageData).mockImplementation(
      () => ({ data: new Uint8ClampedArray(this.pixels), width, height, colorSpace: 'srgb' }) as ImageData
    );
    vi.mocked(ctx.putImageData).mockImplementation(((image: ImageData) => {
      this.pixels.set(image.data);
    }) as unknown as CanvasRenderingContext2D['putImageData']);
    this.ctx = ctx;
    PixelCanvas.made.push(this);
  }

  getContext(): CanvasRenderingContext2D {
    return this.ctx;
  }
}

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Texture in every channel, with transparent and partly transparent pixels. */
const textured = (size: Size, random: () => number): Uint8ClampedArray => {
  const pixels = new Uint8ClampedArray(size.width * size.height * 4);
  for (let at = 0; at < pixels.length; at += 4) {
    pixels[at] = random() * 256;
    pixels[at + 1] = random() * 256;
    pixels[at + 2] = random() * 256;
    const kind = random();
    pixels[at + 3] = kind < 0.05 ? 0 : kind < 0.2 ? random() * 256 : 255;
  }
  return pixels;
};

const args = (overrides: Partial<HealingBrushToolArgs>): HealingBrushToolArgs => ({
  size: 5,
  hardness: 100,
  opacity: 1,
  aligned: true,
  source: { x: 0, y: 0 },
  toolName: 'healing-brush',
  points: [],
  ...overrides,
});

/** The processor's answer over a private copy of the donor, whatever the strokes could reach. */
const healOverACopy = (pixels: Uint8ClampedArray, size: Size, stroke: HealingBrushToolArgs): Uint8ClampedArray => {
  const settings = clampBrushTipSettings({ ...stroke, spacing: HEALING_BRUSH_SPACING_PERCENT });
  const centers = brushDabCenters(stroke.points, settings.size, settings.spacing);
  const anchor = stroke.aligned ? centers[0] : centers[centers.length - 1];
  const offset = stroke.samplingOffset ?? { x: stroke.source!.x - anchor.x, y: stroke.source!.y - anchor.y };
  const out = new Uint8ClampedArray(pixels);
  healStrokes(new Uint8ClampedArray(pixels), out, size, centers, offset, settings);
  return out;
};

/** Runs the processor, counting the whole-raster byte buffers made while it did. One of them is the read-back. */
const heal = (pixels: Uint8ClampedArray, size: Size, stroke: HealingBrushToolArgs) => {
  PixelCanvas.made = [];
  vi.stubGlobal('OffscreenCanvas', PixelCanvas);
  let wholeRasters = 0;
  const bytes = size.width * size.height * 4;
  vi.stubGlobal(
    'Uint8ClampedArray',
    new Proxy(Uint8ClampedArray, {
      construct(target, argumentsList, newTarget) {
        const made = Reflect.construct(target, argumentsList, newTarget) as Uint8ClampedArray;
        // The canvas's own store is sized by number; the read-back and any clone are copies of a buffer.
        if (typeof argumentsList[0] !== 'number' && made.length === bytes) wholeRasters += 1;
        return made;
      },
    })
  );
  try {
    const bitmap = { ...size, pixels, close: vi.fn() } as unknown as ImageBitmap;
    healingBrush({ bitmap, size })(stroke);
    return { pixels: PixelCanvas.made[0].pixels, donorClones: wholeRasters - 1 };
  } finally {
    vi.unstubAllGlobals();
  }
};

/** The first byte at which two rasters differ, or -1: a whole-raster assertion spends minutes printing its diff. */
const firstDifferingByte = (actual: Uint8ClampedArray, expected: Uint8ClampedArray) =>
  actual.length === expected.length ? actual.findIndex((byte, index) => byte !== expected[index]) : 0;

const expectSameAsOverACopy = (
  pixels: Uint8ClampedArray,
  size: Size,
  stroke: HealingBrushToolArgs,
  label: string
): number => {
  const healed = heal(pixels, size, stroke);
  expect(firstDifferingByte(healed.pixels, healOverACopy(pixels, size, stroke)), `${label}: first differing byte`).toBe(
    -1
  );
  return healed.donorClones;
};

afterEach(() => vi.unstubAllGlobals());

describe('Healing Brush donor custody', () => {
  const size = { width: 96, height: 40 };
  const pixels = textured(size, seeded(2082));
  /** Five-pixel tip: the dab spans cover x 38..54 and y 18..22, 17 by 5. */
  const points: Point[] = [
    { x: 40, y: 20 },
    { x: 52, y: 20 },
  ];

  it.each<[string, Point, number]>([
    ['one clear pixel to the left', { x: -18, y: 0 }, 0],
    ['only the solver ring reaching the stroke from the left', { x: -17, y: 0 }, 1],
    ['one clear pixel to the right', { x: 18, y: 0 }, 0],
    ['only the solver ring reaching the stroke from the right', { x: 17, y: 0 }, 1],
    ['one clear pixel above', { x: 0, y: -6 }, 0],
    ['only the solver ring reaching the stroke from above', { x: 0, y: -5 }, 1],
    ['one clear pixel below', { x: 0, y: 6 }, 0],
    ['only the solver ring reaching the stroke from below', { x: 0, y: 5 }, 1],
    ['a donor the later dabs read after earlier ones wrote it', { x: -3, y: 1 }, 1],
    ['a donor clamped onto the far edge', { x: 500, y: 0 }, 0],
    ['a donor clamped onto a corner', { x: -500, y: -500 }, 0],
    ['a fractional offset rounding clear', { x: -17.6, y: 0 }, 0],
    ['a fractional offset rounding onto the ring', { x: -17.4, y: 0 }, 1],
  ])('with %s, makes the expected donor clones and the same bytes', (label, samplingOffset, clones) => {
    expect(expectSameAsOverACopy(pixels, size, args({ points, samplingOffset }), label)).toBe(clones);
  });

  it('keeps the copy when clamping at the edge moves the donor into the stroke', () => {
    const stroke = args({ points: [{ x: 93, y: 20 }], samplingOffset: { x: 500, y: 0 } });

    expect(expectSameAsOverACopy(pixels, size, stroke, 'clamped into the stroke')).toBe(1);
  });

  it.each<[string, Point[]]>([
    ['drawn right to left', [...points].reverse()],
    [
      'that turns back',
      [
        { x: 52, y: 20 },
        { x: 40, y: 20 },
        { x: 46, y: 20 },
      ],
    ],
  ])('bounds every dab of a stroke %s', (label, stroke) => {
    for (const x of [-17, 17]) {
      const ring = args({ points: stroke, samplingOffset: { x, y: 0 } });

      expect(expectSameAsOverACopy(pixels, size, ring, `${label} at ${x}`)).toBe(1);
    }
  });

  it('judges the tip by the size the brush paints with, not the recorded one', () => {
    const stroke = args({ size: -3, points, samplingOffset: { x: -18, y: 0 } });

    expect(expectSameAsOverACopy(pixels, size, stroke, 'an out-of-range tip')).toBe(0);
  });

  it('keeps the private copy when the legacy offset is not a number', () => {
    const stroke = args({ points, source: { x: Number.NaN, y: 0 } });

    expect(heal(pixels, size, stroke).donorClones).toBe(1);
  });

  it('matches the private copy for seeded strokes, offsets, tips and both offset forms', () => {
    const random = seeded(1_082);
    const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)];
    const within = (low: number, high: number) => low + random() * (high - low);
    const coordinate = (extent: number) => pick([Math.round(within(-6, extent + 6)), within(-6, extent + 6)]);
    const clones = [0, 0];

    for (let run = 0; run < 400; run += 1) {
      const raster = { width: pick([1, 12, 31, 48]), height: pick([1, 9, 24, 40]) };
      const stroke = args({
        size: pick([1, 2, 5, 9, 14]),
        hardness: pick([0, 50, 100]),
        opacity: pick([1, 0.5, 0.15]),
        aligned: pick([true, false]),
        points: Array.from({ length: pick([1, 2, 4]) }, () => ({
          x: coordinate(raster.width),
          y: coordinate(raster.height),
        })),
        source: { x: coordinate(raster.width), y: coordinate(raster.height) },
      });
      if (random() < 0.6) {
        stroke.samplingOffset = { x: pick([0, within(-40, 40)]), y: pick([0, within(-30, 30)]) };
      }

      clones[expectSameAsOverACopy(textured(raster, random), raster, stroke, `run ${run}`)] += 1;
    }

    // Both routes have to be common for the comparison to say anything about either.
    expect(clones[0]).toBeGreaterThan(80);
    expect(clones[1]).toBeGreaterThan(80);
  });
});
