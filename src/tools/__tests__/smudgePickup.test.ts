import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { smudge, type SmudgeToolArgs } from '../smudge.ts';
import {
  SMUDGE_SLOW_STROKE_TEXELS,
  applySmudgePickupToRegion,
  estimateSmudgePickupWork,
  estimateSmudgeSeconds,
  planSmudgePickup,
  smudgeStrokeIsSlow,
  smudgePickup,
  smudgePickupRgba8InPlace,
  type SmudgePickupToolArgs,
} from '../smudgePickup.ts';

/**
 * A tiny `OffscreenCanvas` that HONOURS the rectangle passed to `getImageData` and
 * `putImageData`, which the shared recorder in the older tool tests does not need to.
 */
class RectCanvas {
  static instances: RectCanvas[] = [];

  readonly pixels: Uint8ClampedArray;
  readonly reads: Array<[number, number, number, number]> = [];
  readonly writes: Array<[number, number, number, number]> = [];
  readonly ctx: Record<string, unknown>;

  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(width * height * 4);
    this.ctx = {
      drawImage: (source: RectCanvas) => this.pixels.set(source.pixels.subarray(0, this.pixels.length)),
      getImageData: (x: number, y: number, w: number, h: number) => {
        this.reads.push([x, y, w, h]);
        const data = new Uint8ClampedArray(w * h * 4);
        for (let row = 0; row < h; row += 1) {
          data.set(
            this.pixels.subarray(((y + row) * this.width + x) * 4, ((y + row) * this.width + x + w) * 4),
            row * w * 4
          );
        }

        return { data, width: w, height: h };
      },
      putImageData: (image: { data: Uint8ClampedArray; width: number; height: number }, x: number, y: number) => {
        this.writes.push([x, y, image.width, image.height]);
        for (let row = 0; row < image.height; row += 1) {
          this.pixels.set(
            image.data.subarray(row * image.width * 4, (row + 1) * image.width * 4),
            ((y + row) * this.width + x) * 4
          );
        }
      },
    };
    RectCanvas.instances.push(this);
  }

  getContext() {
    return this.ctx;
  }
}

beforeEach(() => {
  RectCanvas.instances = [];
  vi.stubGlobal('OffscreenCanvas', RectCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const source = (
  width: number,
  height: number,
  fill: (x: number, y: number) => [number, number, number, number]
): RectCanvas => {
  const canvas = new RectCanvas(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) canvas.pixels.set(fill(x, y), (y * width + x) * 4);
  }
  RectCanvas.instances = [];

  return canvas;
};

const run = (canvas: RectCanvas, args: SmudgePickupToolArgs | SmudgeToolArgs, processor = smudgePickup) => {
  const [result] = processor({
    bitmap: canvas as unknown as ImageBitmap,
    size: { width: canvas.width, height: canvas.height },
  })(args as SmudgePickupToolArgs);

  return result as unknown as RectCanvas;
};

const px = (canvas: RectCanvas, x: number, y: number, channel = 0): number =>
  canvas.pixels[(y * canvas.width + x) * 4 + channel];

const base = (overrides: Partial<SmudgePickupToolArgs> = {}): SmudgePickupToolArgs => ({
  toolName: 'smudge',
  size: 30,
  hardness: 100,
  strength: 98,
  points: [
    { x: 50, y: 60 },
    { x: 250, y: 60 },
  ],
  ...overrides,
});

const redBlue = () => source(320, 120, (x) => (x < 100 ? [255, 0, 0, 255] : [0, 0, 255, 255]));

describe('planSmudgePickup', () => {
  const canvas = { width: 400, height: 300 };

  it('is the identity (null) for no points, 0% strength, an empty canvas or a path of junk', () => {
    expect(planSmudgePickup(base({ points: [] }), canvas)).toBeNull();
    expect(planSmudgePickup(base({ strength: 0 }), canvas)).toBeNull();
    expect(planSmudgePickup(base(), { width: 0, height: 10 })).toBeNull();
    expect(planSmudgePickup(base({ points: [{ x: Number.NaN, y: 1 }] }), canvas)).toBeNull();
  });

  it('plans a region that covers every dab plus the tip and the sampling reach, clamped to the canvas', () => {
    const plan = planSmudgePickup(
      base({
        size: 40,
        points: [
          { x: 100, y: 100 },
          { x: 200, y: 140 },
        ],
      }),
      canvas
    )!;
    expect(plan.region.x).toBeLessThanOrEqual(100 - 20 - 4);
    expect(plan.region.x + plan.region.width - 1).toBeGreaterThanOrEqual(200 + 20 + 4);
    expect(plan.region.y + plan.region.height).toBeLessThanOrEqual(300);

    const corner = planSmudgePickup(
      base({
        points: [
          { x: 2, y: 2 },
          { x: 30, y: 10 },
        ],
      }),
      canvas
    )!;
    expect(corner.region.x).toBe(0);
    expect(corner.region.y).toBe(0);
    const edge = planSmudgePickup(
      base({
        points: [
          { x: 390, y: 290 },
          { x: 399, y: 299 },
        ],
      }),
      canvas
    )!;
    expect(edge.region.x + edge.region.width).toBe(400);
    expect(edge.region.y + edge.region.height).toBe(300);
  });

  it('widens the region by the guided-filter apron when texture is preserved', () => {
    const path = [
      { x: 150, y: 150 },
      { x: 250, y: 150 },
    ];
    const plain = planSmudgePickup(base({ points: path }), canvas)!;
    const textured = planSmudgePickup(base({ points: path, preserveTexture: true, textureScale: 4 }), canvas)!;
    expect(textured.region.width).toBeGreaterThan(plain.region.width + 2 * (2 * 8 + 1) - 2);
  });

  it('clamps hostile settings instead of propagating them', () => {
    const plan = planSmudgePickup(base({ size: 1e9, hardness: -4, strength: 250, flow: Number.NaN }), canvas)!;
    expect(plan.diameter).toBeLessThan(1e9);
    expect(plan.hardness).toBeGreaterThanOrEqual(0);
    expect(plan.strength).toBe(1);
    expect(plan.flow).toBe(1);
  });
});

describe('applySmudgePickupToRegion', () => {
  it('works in linear light: 50% white finger-painted on black is sRGB ~188, not 128', () => {
    const width = 60;
    const height = 60;
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let index = 0; index < pixels.length; index += 4) pixels.set([0, 0, 0, 255], index);
    const args = base({ size: 30, strength: 50, fingerPainting: true, color: '#ffffff', points: [{ x: 30, y: 30 }] });
    expect(smudgePickupRgba8InPlace(pixels, width, height, args)).not.toBeNull();
    const center = (30 * width + 30) * 4;
    expect(Math.abs(pixels[center] - 188)).toBeLessThanOrEqual(1);
    expect(pixels[center + 3]).toBe(255);
    // Far from the tip nothing moved.
    expect(Array.from(pixels.slice(0, 4))).toEqual([0, 0, 0, 255]);
  });

  it('leaves every byte a dab did not write exactly as it was, including transparent pixels', () => {
    const width = 200;
    const height = 80;
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const x = pixel % width;
      pixels.set(x < 60 ? [200, 30, 20, 255] : x < 120 ? [12, 34, 56, 0] : [10, 90, 200, 255], pixel * 4);
    }
    const before = pixels.slice();
    const args = base({
      size: 24,
      points: [
        { x: 40, y: 40 },
        { x: 150, y: 40 },
      ],
    });
    smudgePickupRgba8InPlace(pixels, width, height, args);

    let changed = 0;
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const x = pixel % width;
      const y = Math.floor(pixel / width);
      const same = [0, 1, 2, 3].every((offset) => pixels[pixel * 4 + offset] === before[pixel * 4 + offset]);
      if (!same) {
        changed += 1;
        expect(y).toBeGreaterThanOrEqual(40 - 13);
        expect(y).toBeLessThanOrEqual(40 + 13);
        expect(x).toBeGreaterThanOrEqual(40 - 13);
        expect(x).toBeLessThanOrEqual(150 + 13);
      }
    }
    expect(changed).toBeGreaterThan(300);
  });

  it('is deterministic, so a recorded stroke replays to identical bytes', () => {
    const make = () => {
      const pixels = new Uint8ClampedArray(160 * 60 * 4);
      for (let pixel = 0; pixel < 160 * 60; pixel += 1)
        pixels.set(pixel % 160 < 70 ? [250, 20, 20, 255] : [20, 20, 250, 255], pixel * 4);
      const args = base({
        size: 22,
        strength: 90,
        mode: 'color',
        points: [
          { x: 30, y: 30 },
          { x: 120, y: 38 },
        ],
      });
      smudgePickupRgba8InPlace(pixels, 160, 60, args);

      return Array.from(pixels);
    };
    expect(make()).toEqual(make());
  });

  it('refuses a buffer too small for its region instead of reading past the end', () => {
    const args = base();
    const plan = planSmudgePickup(args, { width: 320, height: 120 })!;
    expect(applySmudgePickupToRegion(new Uint8ClampedArray(16), plan, args)).toBeNull();
  });
});

describe('preserveTexture', () => {
  // Mid-grey grain on the left, a flat contrasting tone on the right, smudged across the join.
  const grain = (x: number, y: number): number => {
    let h = (x * 374761393 + y * 668265263) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);

    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  };
  const make = () => {
    const width = 220;
    const height = 70;
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const x = pixel % width;
      const y = Math.floor(pixel / width);
      const v = x < 100 ? Math.round(110 + 40 * (grain(x, y) - 0.5)) : 60;
      pixels.set([v, v, v, 255], pixel * 4);
    }

    return { width, height, pixels };
  };
  // Local detail: mean absolute deviation from the 5x5 neighbourhood mean.
  const detail = (
    pixels: Uint8ClampedArray,
    width: number,
    left: number,
    right: number,
    y0: number,
    y1: number
  ): number => {
    let sum = 0;
    let count = 0;
    for (let y = y0; y <= y1; y += 1) {
      for (let x = left; x <= right; x += 1) {
        let mean = 0;
        for (let dy = -2; dy <= 2; dy += 1)
          for (let dx = -2; dx <= 2; dx += 1) mean += pixels[((y + dy) * width + x + dx) * 4];
        sum += Math.abs(pixels[(y * width + x) * 4] - mean / 25);
        count += 1;
      }
    }

    return sum / count;
  };

  it('keeps the grain of the area it smudges, where a plain smudge flattens it', () => {
    const run2 = (extra: Partial<SmudgePickupToolArgs>) => {
      const { width, height, pixels } = make();
      const args = base({
        size: 30,
        strength: 80,
        points: [
          { x: 20, y: 35 },
          { x: 90, y: 35 },
        ],
        ...extra,
      });
      smudgePickupRgba8InPlace(pixels, width, height, args);

      return detail(pixels, width, 30, 80, 30, 40);
    };
    const original = (() => {
      const { width, pixels } = make();

      return detail(pixels, width, 30, 80, 30, 40);
    })();
    const plain = run2({});
    const textured = run2({ preserveTexture: true, textureScale: 3 });

    expect(plain).toBeLessThan(original * 0.7);
    // The spec filter (eps 0.004) leaves eps/(var+eps) of this grain in the low band, about 25%, so
    // roughly 75% of the grain comes back; "100% of pores" only holds for much finer detail.
    expect(textured).toBeGreaterThan(original * 0.7);
    expect(textured).toBeGreaterThan(plain * 1.4);
  });

  it('texture amount 0 removes the added-back grain', () => {
    const { width, height, pixels } = make();
    const args = base({
      size: 30,
      strength: 80,
      points: [
        { x: 20, y: 35 },
        { x: 90, y: 35 },
      ],
      preserveTexture: true,
      textureAmount: 0,
    });
    smudgePickupRgba8InPlace(pixels, width, height, args);
    const flat = detail(pixels, width, 30, 80, 30, 40);
    const { pixels: untouched } = make();
    expect(flat).toBeLessThan(detail(untouched, width, 30, 80, 30, 40) * 0.7);
  });
});

describe('preserveAlpha with preserveTexture (PEWORK-447)', () => {
  const alphaOf = (pixels: Uint8ClampedArray): number[] => Array.from(pixels.filter((_, index) => index % 4 === 3));
  const smudged = (
    alphaAt: (x: number, y: number) => number,
    extra: Partial<SmudgePickupToolArgs>
  ): { before: number[]; after: number[]; colourChanged: boolean } => {
    const width = 12;
    const height = 8;
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const x = pixel % width;
      const y = Math.floor(pixel / width);
      pixels.set([x < 6 ? 200 : 20, x < 6 ? 40 : 20, 20, alphaAt(x, y)], pixel * 4);
    }
    const before = alphaOf(pixels);
    const colourBefore = Array.from(pixels.filter((_, index) => index % 4 !== 3));
    smudgePickupRgba8InPlace(
      pixels,
      width,
      height,
      base({
        size: 5,
        hardness: 100,
        strength: 90,
        textureScale: 1,
        points: [
          { x: 3, y: 4 },
          { x: 9, y: 4 },
        ],
        preserveAlpha: true,
        preserveTexture: true,
        ...extra,
      })
    );

    return {
      before,
      after: alphaOf(pixels),
      colourChanged: Array.from(pixels.filter((_, index) => index % 4 !== 3)).some(
        (value, index) => value !== colourBefore[index]
      ),
    };
  };

  it.each([undefined, 0, 25, 50, 100])('keeps every alpha byte at texture amount %s', (textureAmount) => {
    const { before, after, colourChanged } = smudged((x) => (x < 6 ? 255 : 0), { textureAmount });

    expect(colourChanged).toBe(true);
    expect(after).toEqual(before);
  });

  it('keeps semi-transparent alpha exactly while the colour still moves', () => {
    const { before, after, colourChanged } = smudged((x, y) => 90 + ((x * 7 + y * 13) % 120), {
      textureAmount: 50,
    });

    expect(colourChanged).toBe(true);
    expect(after).toEqual(before);
  });

  it('still lets alpha move when preserveAlpha is off', () => {
    const { before, after } = smudged((x) => (x < 6 ? 255 : 0), { preserveAlpha: false, textureAmount: 50 });

    expect(after).not.toEqual(before);
  });
});

describe('smudgePickup processor', () => {
  it('carries colour far past the boundary where the shipped smudge stops within about one dab step', () => {
    const args = base();
    const shipped = run(redBlue(), args, smudge as unknown as typeof smudgePickup);
    const carried = run(redBlue(), args);

    // Boundary at x=100; look 70 px beyond it, well past any single dab step of a 30 px tip.
    expect(px(shipped, 170, 60, 0)).toBeLessThan(5);
    expect(px(carried, 170, 60, 0)).toBeGreaterThan(40);
    // Blue stays valid and the red it dragged is not magic: it fades with distance.
    expect(px(carried, 120, 60, 0)).toBeGreaterThan(px(carried, 170, 60, 0));
  });

  it('always returns a fresh full-size canvas, never the source object', () => {
    const canvas = redBlue();
    for (const args of [base({ points: [] }), base({ strength: 0 }), base()]) {
      const result = run(canvas, args);
      expect(result).not.toBe(canvas);
      expect(result.width).toBe(canvas.width);
      expect(result.height).toBe(canvas.height);
    }
  });

  it('is the identity for 0% strength and for an empty path', () => {
    const canvas = redBlue();
    const before = canvas.pixels.slice();
    expect(Array.from(run(canvas, base({ strength: 0 })).pixels)).toEqual(Array.from(before));
    expect(Array.from(run(canvas, base({ points: [] })).pixels)).toEqual(Array.from(before));
  });

  it('reads and writes back only the stroke region, not the whole canvas', () => {
    const canvas = source(2000, 1500, () => [30, 60, 90, 255]);
    const result = run(
      canvas,
      base({
        size: 20,
        points: [
          { x: 100, y: 100 },
          { x: 180, y: 110 },
        ],
      })
    );
    const output = RectCanvas.instances.find((instance) => instance === result)!;
    expect(output.reads).toHaveLength(1);
    expect(output.writes).toHaveLength(1);
    const [, , width, height] = output.reads[0];
    expect(width * height).toBeLessThan(2000 * 1500 * 0.02);
    expect(output.writes[0]).toEqual(output.reads[0]);
  });

  it('falls back to the plain source when the context cannot read pixels back', () => {
    const canvas = redBlue();
    const before = canvas.pixels.slice();
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends RectCanvas {
        constructor(w: number, h: number) {
          super(w, h);
          delete this.ctx.getImageData;
        }
      }
    );
    expect(Array.from(run(canvas, base()).pixels)).toEqual(Array.from(before));
  });

  it('does not write a result back when the read-back ignored the requested rectangle', () => {
    const canvas = redBlue();
    const before = canvas.pixels.slice();
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends RectCanvas {
        constructor(w: number, h: number) {
          super(w, h);
          this.ctx.getImageData = () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 });
        }
      }
    );
    expect(Array.from(run(canvas, base()).pixels)).toEqual(Array.from(before));
  });

  it('accepts a recorded legacy smudge entry unchanged (same fields, extras all optional)', () => {
    const legacy: SmudgeToolArgs = {
      toolName: 'smudge',
      size: 24,
      hardness: 60,
      strength: 80,
      points: [
        { x: 40, y: 60 },
        { x: 140, y: 60 },
      ],
    };
    const result = run(redBlue(), legacy);
    expect(px(result, 110, 60, 0)).toBeGreaterThan(0);
  });

  it('survives strokes that leave the canvas and points that are not numbers', () => {
    const canvas = redBlue();
    const result = run(
      canvas,
      base({
        size: 60,
        points: [
          { x: -80, y: 60 },
          { x: Number.NaN, y: 10 },
          { x: 400, y: 70 },
          { x: 150, y: 400 },
        ],
      })
    );
    expect(result.pixels.length).toBe(320 * 120 * 4);
    expect(result.pixels.every((value) => Number.isInteger(value))).toBe(true);
  });
});

describe('slow-stroke estimate', () => {
  const canvas = { width: 1 << 20, height: 1 << 20 };
  const line = (size: number, endX: number): SmudgePickupToolArgs => ({
    toolName: 'smudge',
    size,
    hardness: 50,
    strength: 60,
    points: [
      { x: 20, y: 20 },
      { x: endX, y: 20 },
    ],
  });
  const workOf = (args: SmudgePickupToolArgs): number => estimateSmudgePickupWork(planSmudgePickup(args, canvas)!);

  it('counts the pickup disc (radius + 3) and the deposit disc for every dab', () => {
    const perDab = Math.round(Math.PI * 13 * 13) + Math.round(Math.PI * 10 * 10);
    expect(estimateSmudgePickupWork({ dabs: [{ x: 0, y: 0, step: 0 }], diameter: 20 })).toBe(perDab);
    const dabs = Array.from({ length: 7 }, () => ({ x: 0, y: 0, step: 1 }));
    expect(estimateSmudgePickupWork({ dabs, diameter: 20 })).toBe(perDab * 7);
    expect(estimateSmudgePickupWork({ dabs: [], diameter: 20 })).toBe(0);
  });

  it('scales with the number of dabs and with the tip diameter', () => {
    const short = workOf(line(100, 200));
    const long = workOf(line(100, 400));
    expect(long).toBeGreaterThan(short * 1.9);
    expect(workOf(line(200, 200))).toBeGreaterThan(workOf(line(100, 200)));
  });

  it('flags a stroke only once its estimate passes the threshold, and not a normal one', () => {
    expect(smudgeStrokeIsSlow(line(24, 300), canvas)).toBe(false);

    // One dab per 20 px at size 500, so sweeping the end point walks the estimate across the
    // threshold in steps of one dab; the verdict must flip exactly where the estimate does.
    let under = 0;
    let over = 0;
    let flipped = false;
    let previous: boolean | null = null;
    for (let endX = 500; endX <= 5000; endX += 20) {
      const args = line(500, endX);
      const slow = smudgeStrokeIsSlow(args, canvas);
      expect(slow).toBe(workOf(args) > SMUDGE_SLOW_STROKE_TEXELS);
      if (slow) over += 1;
      else under += 1;
      if (previous === false && slow) flipped = true;
      previous = slow;
    }
    expect(under).toBeGreaterThan(0);
    expect(over).toBeGreaterThan(0);
    expect(flipped).toBe(true);
  });

  it('is not slow when the planner calls the stroke the identity', () => {
    expect(smudgeStrokeIsSlow({ ...line(500, 4000), points: [] }, canvas)).toBe(false);
    expect(smudgeStrokeIsSlow({ ...line(500, 4000), strength: 0 }, canvas)).toBe(false);
    expect(smudgeStrokeIsSlow(line(500, 4000), { width: 0, height: 0 })).toBe(false);
  });

  it('quotes seconds at 150 ns per visit, rounded up to 5 s and never below 5', () => {
    expect(estimateSmudgeSeconds(0)).toBe(5);
    expect(estimateSmudgeSeconds(1_000)).toBe(5);
    expect(estimateSmudgeSeconds(33_333_333)).toBe(5); // 4.99999995 s
    expect(estimateSmudgeSeconds(33_333_334)).toBe(10); // just over 5 s
    expect(estimateSmudgeSeconds(SMUDGE_SLOW_STROKE_TEXELS)).toBe(10); // 9.6 s
    expect(estimateSmudgeSeconds(200_000_000)).toBe(30); // exactly 30 s stays 30
    expect(estimateSmudgeSeconds(Number.NaN)).toBe(5);
  });
});
