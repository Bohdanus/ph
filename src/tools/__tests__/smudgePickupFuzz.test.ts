import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { smudgeDabs, type FloatRaster, type SmudgeBlendMode } from '../../util/smudge-engine.ts';
import { decodeSrgb8ToLinearPremul } from '../../util/smudge-linear-color.ts';
import { emitStrokeDabs } from '../../util/smudge-spline.ts';
import { smudgePickup, smudgePickupRgba8InPlace, type SmudgePickupToolArgs } from '../smudgePickup.ts';

/** Seeded generator (mulberry32): every failure reproduces from its case index. */
const rng = (seed: number) => {
  let state = seed >>> 0;

  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

type Random = ReturnType<typeof rng>;

const between = (random: Random, min: number, max: number): number => min + random() * (max - min);
const integer = (random: Random, min: number, max: number): number => Math.floor(between(random, min, max + 1));
const pick = <T>(random: Random, values: readonly T[]): T => values[integer(random, 0, values.length - 1)];

const MODES: readonly SmudgeBlendMode[] = ['normal', 'darken', 'lighten', 'luminosity', 'color'];

/** Alphas biased to the corners that matter: 0, 1/255 (which fades below half a byte), 255. */
const alphaByte = (random: Random): number => {
  const roll = random();
  if (roll < 0.2) return 0;
  if (roll < 0.4) return 1;
  if (roll < 0.5) return integer(random, 2, 4);
  if (roll < 0.7) return 255;

  return integer(random, 0, 255);
};

const randomCanvas = (random: Random, width: number, height: number): Uint8ClampedArray => {
  const pixels = new Uint8ClampedArray(width * height * 4);
  const flat = random() < 0.3;
  const base = [integer(random, 0, 255), integer(random, 0, 255), integer(random, 0, 255)];
  for (let pixel = 0; pixel < width * height; pixel++) {
    const alpha = alphaByte(random);
    pixels[pixel * 4] = flat ? base[0] : integer(random, 0, 255);
    pixels[pixel * 4 + 1] = flat ? base[1] : integer(random, 0, 255);
    pixels[pixel * 4 + 2] = flat ? base[2] : integer(random, 0, 255);
    pixels[pixel * 4 + 3] = alpha;
  }

  return pixels;
};

type Case = { width: number; height: number; pixels: Uint8ClampedArray; args: SmudgePickupToolArgs };

const randomCase = (random: Random, options: { preserveAlpha?: boolean } = {}): Case => {
  const width = integer(random, 12, 56);
  const height = integer(random, 12, 56);
  const pointCount = integer(random, 1, 6);
  const wander = (limit: number): number => {
    const roll = random();
    if (roll < 0.1) return between(random, -2 * limit, -1);
    if (roll < 0.2) return between(random, limit, 3 * limit);

    return between(random, 0, limit);
  };
  const points = Array.from({ length: pointCount }, () => ({ x: wander(width), y: wander(height) }));
  if (random() < 0.05) points[integer(random, 0, pointCount - 1)] = { x: Number.NaN, y: 3 };

  const preserveTexture = random() < 0.3;
  const args: SmudgePickupToolArgs = {
    toolName: 'smudge',
    size: between(random, 1, 40),
    hardness: between(random, 0, 100),
    strength: between(random, 0, 100),
    points,
    flow: between(random, 0, 100),
    mode: pick(random, MODES),
    fingerPainting: random() < 0.4,
    color: pick(random, ['#ff0000', '#00f', '#808080', '#ffffff', 'junk']),
    infiniteCarry: random() < 0.2,
    preserveAlpha: options.preserveAlpha ?? random() < 0.3,
    preserveTexture,
    textureScale: between(random, 1, 8),
    textureAmount: between(random, 0, 100),
  };
  // The texture add-back moves alpha too (the high band is clamped and scaled by textureAmount), so
  // the alpha-preservation properties below are only claimed for plain strokes.
  if (args.preserveAlpha) args.preserveTexture = false;

  return { width, height, pixels: randomCanvas(random, width, height), args };
};

const CASES = 60;

describe('Smudge pickup property fuzz (seeded)', () => {
  it('keeps every invariant of the byte path over random strokes, canvases and settings', () => {
    for (let index = 0; index < CASES; index++) {
      const { width, height, pixels, args } = randomCase(rng(1000 + index));
      const before = pixels.slice();
      const work = pixels.slice();
      const label = `case ${index}`;

      const dirty = smudgePickupRgba8InPlace(work, width, height, args);

      expect(work.length, label).toBe(before.length);
      if (!dirty) {
        expect(Array.from(work), label).toEqual(Array.from(before));
        continue;
      }
      expect(dirty.left, label).toBeGreaterThanOrEqual(0);
      expect(dirty.top, label).toBeGreaterThanOrEqual(0);
      expect(dirty.right, label).toBeLessThan(width);
      expect(dirty.bottom, label).toBeLessThan(height);
      expect(dirty.left, label).toBeLessThanOrEqual(dirty.right);
      expect(dirty.top, label).toBeLessThanOrEqual(dirty.bottom);

      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const at = (y * width + x) * 4;
          const changed = [0, 1, 2, 3].some((channel) => work[at + channel] !== before[at + channel]);
          const inside = x >= dirty.left && x <= dirty.right && y >= dirty.top && y <= dirty.bottom;
          // Untouched pixels untouched: nothing outside the reported dirty rectangle moves.
          if (!inside) expect(changed, `${label} (${x},${y}) outside dirty`).toBe(false);
          // No colour under a zero alpha byte in anything the stroke wrote.
          if (changed && work[at + 3] === 0) {
            expect([work[at], work[at + 1], work[at + 2]], `${label} (${x},${y}) colour under zero alpha`).toEqual([
              0, 0, 0,
            ]);
          }
        }
      }
    }
  });

  it('is deterministic: the same stroke on the same bytes gives bit-identical output', () => {
    for (let index = 0; index < CASES / 2; index++) {
      const { width, height, pixels, args } = randomCase(rng(5000 + index));
      const first = pixels.slice();
      const second = pixels.slice();
      const firstDirty = smudgePickupRgba8InPlace(first, width, height, args);
      const secondDirty = smudgePickupRgba8InPlace(second, width, height, structuredClone(args));

      expect(Array.from(second), `case ${index}`).toEqual(Array.from(first));
      expect(secondDirty, `case ${index}`).toEqual(firstDirty);
    }
  });

  it('preserveAlpha never changes an alpha byte', () => {
    for (let index = 0; index < CASES; index++) {
      const { width, height, pixels, args } = randomCase(rng(9000 + index), { preserveAlpha: true });
      const work = pixels.slice();
      smudgePickupRgba8InPlace(work, width, height, args);

      for (let pixel = 0; pixel < width * height; pixel++) {
        expect(work[pixel * 4 + 3], `case ${index} pixel ${pixel}`).toBe(pixels[pixel * 4 + 3]);
      }
    }
  });

  it('a pixel with alpha 0 in is only ever rewritten to a clean transparent pixel', () => {
    for (let index = 0; index < CASES; index++) {
      const { width, height, pixels, args } = randomCase(rng(13000 + index), { preserveAlpha: true });
      const work = pixels.slice();
      smudgePickupRgba8InPlace(work, width, height, args);

      for (let pixel = 0; pixel < width * height; pixel++) {
        if (pixels[pixel * 4 + 3] !== 0) continue;
        const written = [0, 1, 2].some((channel) => work[pixel * 4 + channel] !== pixels[pixel * 4 + channel]);
        if (written) expect(Array.from(work.subarray(pixel * 4, pixel * 4 + 4))).toEqual([0, 0, 0, 0]);
      }
    }
  });
});

const floatRaster = (random: Random, width: number, height: number, hdr: boolean): FloatRaster => {
  const bytes = randomCanvas(random, width, height);
  const data = new Float32Array(width * height * 4);
  decodeSrgb8ToLinearPremul(bytes, data, width * height);
  if (hdr) {
    // Scene-referred values: premultiplied colour well above alpha.
    for (let pixel = 0; pixel < width * height; pixel++) {
      const gain = between(random, 1, 6);
      for (let channel = 0; channel < 3; channel++) data[pixel * 4 + channel] *= gain;
    }
  }

  return { width, height, data };
};

const enginePath = (random: Random, width: number, height: number) =>
  emitStrokeDabs(
    Array.from({ length: integer(random, 1, 5) }, () => ({
      x: between(random, -0.5 * width, 1.5 * width),
      y: between(random, -0.5 * height, 1.5 * height),
    })),
    { diameter: between(random, 2, 30), spacing: 0.1 }
  );

describe('Smudge pickup engine fuzz (seeded): selection and HDR', () => {
  it('writes nothing where the selection is 0, and only blends between old and new where it is fractional', () => {
    for (let index = 0; index < CASES; index++) {
      const random = rng(20000 + index);
      const width = integer(random, 12, 48);
      const height = integer(random, 12, 48);
      const raster = floatRaster(random, width, height, false);
      const original = raster.data.slice();

      const selection = new Float32Array(width * height);
      for (let pixel = 0; pixel < selection.length; pixel++) {
        const roll = random();
        selection[pixel] = roll < 0.4 ? 0 : roll < 0.7 ? 1 : random();
      }

      const touched = new Uint8Array(width * height);
      const diameter = between(random, 2, 30);
      const common = {
        diameter,
        hardness: between(random, 0, 100),
        strength: between(random, 0.3, 1),
        mode: pick(random, MODES),
        preserveAlpha: random() < 0.3,
      };
      const dabs = enginePath(random, width, height);

      const reference = { ...raster, data: raster.data.slice() };
      smudgeDabs(reference, dabs, common);
      smudgeDabs(raster, dabs, { ...common, selection, touched });

      for (let pixel = 0; pixel < width * height; pixel++) {
        for (let channel = 0; channel < 4; channel++) {
          const at = pixel * 4 + channel;
          const label = `case ${index} pixel ${pixel} channel ${channel}`;
          if (selection[pixel] === 0) expect(raster.data[at], label).toBe(original[at]);
          else if (selection[pixel] === 1) expect(raster.data[at], label).toBeCloseTo(reference.data[at], 5);
          else {
            // A fractional selection is a linear mix of the old and the unmasked result.
            const low = Math.min(original[at], reference.data[at]) - 1e-5;
            const high = Math.max(original[at], reference.data[at]) + 1e-5;
            expect(raster.data[at], label).toBeGreaterThanOrEqual(low);
            expect(raster.data[at], label).toBeLessThanOrEqual(high);
          }
        }
        if (selection[pixel] === 0) expect(touched[pixel]).toBe(0);
      }
    }
  });

  it('stays finite and non-negative in scene-referred (HDR) mode and does not clamp values above 1', () => {
    let sawAboveOne = false;
    for (let index = 0; index < CASES; index++) {
      const random = rng(30000 + index);
      const width = integer(random, 12, 48);
      const height = integer(random, 12, 48);
      const raster = floatRaster(random, width, height, true);
      smudgeDabs(raster, enginePath(random, width, height), {
        diameter: between(random, 2, 30),
        hardness: between(random, 0, 100),
        strength: between(random, 0.3, 1),
        mode: pick(random, MODES),
        preserveAlpha: random() < 0.3,
        sceneReferred: true,
        infiniteCarry: random() < 0.2,
      });

      for (let at = 0; at < raster.data.length; at++) {
        expect(Number.isFinite(raster.data[at]), `case ${index} float ${at}`).toBe(true);
        expect(raster.data[at], `case ${index} float ${at}`).toBeGreaterThanOrEqual(0);
        if (at % 4 === 3) expect(raster.data[at], `case ${index} alpha ${at}`).toBeLessThanOrEqual(1);
        if (raster.data[at] > 1) sawAboveOne = true;
      }
    }
    expect(sawAboveOne).toBe(true);
  });

  it('keeps SDR output inside 0 <= colour <= alpha <= 1', () => {
    for (let index = 0; index < CASES; index++) {
      const random = rng(40000 + index);
      const width = integer(random, 12, 48);
      const height = integer(random, 12, 48);
      const raster = floatRaster(random, width, height, false);
      smudgeDabs(raster, enginePath(random, width, height), {
        diameter: between(random, 2, 30),
        hardness: between(random, 0, 100),
        strength: between(random, 0.3, 1),
        mode: pick(random, MODES),
      });

      for (let pixel = 0; pixel < width * height; pixel++) {
        const alpha = raster.data[pixel * 4 + 3];
        expect(alpha, `case ${index}`).toBeGreaterThanOrEqual(0);
        expect(alpha, `case ${index}`).toBeLessThanOrEqual(1);
        for (let channel = 0; channel < 3; channel++) {
          const value = raster.data[pixel * 4 + channel];
          expect(value, `case ${index}`).toBeGreaterThanOrEqual(0);
          expect(value, `case ${index}`).toBeLessThanOrEqual(alpha + 1e-6);
        }
      }
    }
  });
});

/** An `OffscreenCanvas` stand-in that honours `getImageData` / `putImageData` rectangles. */
class Canvas {
  readonly pixels: Uint8ClampedArray;
  readonly ctx: Record<string, unknown>;
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(width * height * 4);
    this.ctx = {
      drawImage: (from: Canvas) => this.pixels.set(from.pixels.subarray(0, this.pixels.length)),
      getImageData: (x: number, y: number, w: number, h: number) => {
        const data = new Uint8ClampedArray(w * h * 4);
        for (let row = 0; row < h; row++) {
          data.set(
            this.pixels.subarray(((y + row) * this.width + x) * 4, ((y + row) * this.width + x + w) * 4),
            row * w * 4
          );
        }

        return { data, width: w, height: h };
      },
      putImageData: (image: { data: Uint8ClampedArray; width: number; height: number }, x: number, y: number) => {
        for (let row = 0; row < image.height; row++) {
          this.pixels.set(
            image.data.subarray(row * image.width * 4, (row + 1) * image.width * 4),
            ((y + row) * this.width + x) * 4
          );
        }
      },
    };
  }

  getContext() {
    return this.ctx;
  }
}

const gradientCanvas = (): Canvas => {
  const canvas = new Canvas(200, 100);
  for (let y = 0; y < 100; y++) {
    for (let x = 0; x < 200; x++) {
      canvas.pixels.set([(x * 5) % 256, (y * 9) % 256, (x + y) % 256, 255], (y * 200 + x) * 4);
    }
  }

  return canvas;
};

const runProcessor = (canvas: Canvas, args: SmudgePickupToolArgs): Uint8ClampedArray => {
  const [result] = smudgePickup({
    bitmap: canvas as unknown as ImageBitmap,
    size: { width: canvas.width, height: canvas.height },
  })(args) as unknown as Canvas[];

  return result.pixels;
};

describe('smudgePickup is stateless between strokes', () => {
  beforeEach(() => {
    vi.stubGlobal('OffscreenCanvas', Canvas);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const probe: SmudgePickupToolArgs = {
    toolName: 'smudge',
    size: 24,
    hardness: 70,
    strength: 90,
    points: [
      { x: 20, y: 30 },
      { x: 120, y: 50 },
      { x: 180, y: 20 },
    ],
    mode: 'luminosity',
    preserveTexture: true,
  };

  it('gives the same bytes for a stroke whether or not other strokes ran before it', () => {
    const alone = runProcessor(gradientCanvas(), probe).slice();

    // Strokes that would leave a carried pickup behind in a stateful engine: finger painting,
    // infinite carry, a different mode, a path that leaves the canvas, and a cancelled prefix.
    const earlier: SmudgePickupToolArgs[] = [
      {
        ...probe,
        fingerPainting: true,
        color: '#ff00ff',
        infiniteCarry: true,
        strength: 100,
        mode: 'normal',
        preserveTexture: false,
        points: [
          { x: -50, y: -50 },
          { x: 190, y: 90 },
        ],
      },
      { ...probe, mode: 'color', preserveAlpha: true, points: probe.points.slice(0, 2) },
      { ...probe, size: 60, points: [{ x: 100, y: 50 }] },
    ];
    for (const stroke of earlier) runProcessor(gradientCanvas(), stroke);

    expect(Array.from(runProcessor(gradientCanvas(), probe))).toEqual(Array.from(alone));
  });

  it('does not mutate its source canvas or its arguments, so a cancelled stroke leaves nothing behind', () => {
    const canvas = gradientCanvas();
    const before = canvas.pixels.slice();
    const args = structuredClone(probe);

    const result = runProcessor(canvas, probe);

    expect(result).not.toBe(canvas.pixels);
    expect(Array.from(canvas.pixels)).toEqual(Array.from(before));
    expect(probe).toEqual(args);
    // A "cancelled" stroke is simply one whose result was never kept: the next one starts clean.
    const next = runProcessor(canvas, { ...probe, points: probe.points.slice(0, 2) });
    expect(Array.from(runProcessor(gradientCanvas(), { ...probe, points: probe.points.slice(0, 2) }))).toEqual(
      Array.from(next)
    );
  });

  it('is unaffected by an earlier stroke on the byte path as well', () => {
    const run = (): Uint8ClampedArray => {
      const canvas = gradientCanvas();
      smudgePickupRgba8InPlace(canvas.pixels, canvas.width, canvas.height, probe);

      return canvas.pixels;
    };
    const first = run().slice();
    const other = gradientCanvas();
    smudgePickupRgba8InPlace(other.pixels, other.width, other.height, {
      ...probe,
      fingerPainting: true,
      infiniteCarry: true,
      mode: 'color',
    });

    expect(Array.from(run())).toEqual(Array.from(first));
  });
});
