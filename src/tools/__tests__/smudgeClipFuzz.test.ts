import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Pos } from '../../contexts/general-types.ts';
import type { SmudgeToolArgs } from '../smudge.ts';
import { SMUDGE_ALGORITHM_PICKUP, smudgeTool } from '../smudgeV2.ts';

/** An `OffscreenCanvas` stand-in that honours integer `drawImage` offsets and get/put rectangles. */
class PixelCanvas {
  readonly pixels: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = Math.floor(width);
    this.height = Math.floor(height);
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);
  }

  getContext() {
    return {
      imageSmoothingEnabled: true,
      clearRect: (x: number, y: number, w: number, h: number) => {
        for (let row = Math.max(0, y); row < Math.min(this.height, y + h); row++) {
          for (let column = Math.max(0, x); column < Math.min(this.width, x + w); column++) {
            this.pixels.fill(0, (row * this.width + column) * 4, (row * this.width + column) * 4 + 4);
          }
        }
      },
      drawImage: (source: PixelCanvas, dx = 0, dy = 0) => {
        for (let y = 0; y < source.height; y++) {
          const ty = y + dy;
          if (ty < 0 || ty >= this.height) continue;
          for (let x = 0; x < source.width; x++) {
            const tx = x + dx;
            if (tx < 0 || tx >= this.width) continue;
            const from = (y * source.width + x) * 4;
            this.pixels.set(source.pixels.subarray(from, from + 4), (ty * this.width + tx) * 4);
          }
        }
      },
      getImageData: (x: number, y: number, w: number, h: number) => {
        const data = new Uint8ClampedArray(w * h * 4);
        for (let row = 0; row < h; row++) {
          for (let column = 0; column < w; column++) {
            const sx = x + column;
            const sy = y + row;
            if (sx < 0 || sy < 0 || sx >= this.width || sy >= this.height) continue;
            const from = (sy * this.width + sx) * 4;
            data.set(this.pixels.subarray(from, from + 4), (row * w + column) * 4);
          }
        }
        return { data, width: w, height: h };
      },
      putImageData: (image: { data: Uint8ClampedArray; width: number; height: number }, x: number, y: number) => {
        for (let row = 0; row < image.height; row++) {
          for (let column = 0; column < image.width; column++) {
            const tx = x + column;
            const ty = y + row;
            if (tx < 0 || ty < 0 || tx >= this.width || ty >= this.height) continue;
            const from = (row * image.width + column) * 4;
            this.pixels.set(image.data.subarray(from, from + 4), (ty * this.width + tx) * 4);
          }
        }
      },
    };
  }

  rgba(x: number, y: number): number[] {
    const i = (y * this.width + x) * 4;
    return Array.from(this.pixels.subarray(i, i + 4));
  }
}

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', PixelCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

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

/** Opaque and half-transparent texels mixed, so growth and fringes both have something to act on. */
const randomLayer = (random: Random, width: number, height: number): PixelCanvas => {
  const canvas = new PixelCanvas(width, height);
  for (let pixel = 0; pixel < width * height; pixel++) {
    const alpha = random() < 0.25 ? 0 : random() < 0.5 ? 255 : integer(random, 1, 254);
    canvas.pixels.set([integer(random, 0, 255), integer(random, 0, 255), integer(random, 0, 255), alpha], pixel * 4);
  }
  return canvas;
};

type Case = { layer: PixelCanvas; args: SmudgeToolArgs };

const randomCase = (random: Random): Case => {
  const width = integer(random, 8, 56);
  const height = integer(random, 8, 56);
  // Half of the layers sit on a fractional origin, as a transformed layer can.
  const fraction = random() < 0.5 ? 0.5 : 0;
  const layerBounds = {
    x: integer(random, -30, 40) + fraction,
    y: integer(random, -30, 40) + fraction,
    width,
    height,
  };
  const documentBounds = {
    x: integer(random, 0, 12),
    y: integer(random, 0, 12),
    width: integer(random, 16, 56),
    height: integer(random, 16, 56),
  };
  const pointCount = integer(random, 1, 5);
  const points = Array.from({ length: pointCount }, () => ({
    x: between(random, -20, width + 20),
    y: between(random, -20, height + 20),
  }));
  return {
    layer: randomLayer(random, width, height),
    args: {
      toolName: 'smudge',
      size: integer(random, 3, 24),
      hardness: integer(random, 0, 100),
      strength: integer(random, 1, 100),
      points,
      algorithm: SMUDGE_ALGORITHM_PICKUP,
      layerBounds,
      documentBounds,
      clipToDocument: true,
    },
  };
};

const run = ({ layer, args }: Case) => {
  const [canvas, patch] = smudgeTool({ bitmap: layer as unknown as ImageBitmap, size: layer })(args);
  return { canvas: canvas as unknown as PixelCanvas, patch: patch as Pos | undefined };
};

/** Does raster pixel span `[origin + index, origin + index + 1)` intersect `[start, start + length)`? */
const intersects = (origin: number, index: number, start: number, length: number): boolean =>
  origin + index < start + length && origin + index + 1 > start;

const visible = (args: SmudgeToolArgs, x: number, y: number, originX: number, originY: number): boolean => {
  const frame = args.documentBounds!;
  return intersects(originX, x, frame.x, frame.width) && intersects(originY, y, frame.y, frame.height);
};

describe('Smudge canvas clipping, randomised geometry', () => {
  it('never changes a pixel the canvas does not show, and only grows into the canvas', () => {
    let changedSomething = 0;
    let grew = 0;
    for (let index = 0; index < 150; index++) {
      const random = rng(9000 + index);
      const input = randomCase(random);
      const { layer, args } = input;
      const bounds = args.layerBounds!;
      const { canvas, patch } = run(input);

      // The output's origin in document space: the patch when the layer grew, the old bounds otherwise.
      const originX = patch ? patch.x : bounds.x;
      const originY = patch ? patch.y : bounds.y;
      const shiftX = originX - bounds.x;
      const shiftY = originY - bounds.y;
      expect(Number.isInteger(shiftX) && Number.isInteger(shiftY), `case ${index}: integer shift`).toBe(true);
      if (patch) {
        expect(canvas.width, `case ${index}: patch width`).toBe(patch.width);
        expect(canvas.height, `case ${index}: patch height`).toBe(patch.height);
        grew += 1;
      }

      // Old pixels: hidden ones are byte-identical, wherever they now live.
      for (let y = 0; y < layer.height; y++) {
        for (let x = 0; x < layer.width; x++) {
          const nowX = x - shiftX;
          const nowY = y - shiftY;
          expect(nowX >= 0 && nowY >= 0 && nowX < canvas.width && nowY < canvas.height, `case ${index}: kept`).toBe(
            true
          );
          const before = layer.rgba(x, y);
          const after = canvas.rgba(nowX, nowY);
          if (before.some((value, channel) => value !== after[channel])) changedSomething += 1;
          if (!visible(args, x, y, bounds.x, bounds.y)) {
            expect(after, `case ${index}: hidden pixel (${x}, ${y}) changed`).toEqual(before);
          }
        }
      }

      // Grown pixels (outside the old raster) carry paint only where the canvas shows them.
      for (let y = 0; y < canvas.height; y++) {
        for (let x = 0; x < canvas.width; x++) {
          const oldX = x + shiftX;
          const oldY = y + shiftY;
          if (oldX >= 0 && oldY >= 0 && oldX < layer.width && oldY < layer.height) continue;
          // The grown raster is the bounding box of the old layer and what the stroke wrote, so it
          // can hold transparent filler (a gap between a layer and the canvas); only paint must be visible.
          if (canvas.rgba(x, y)[3] === 0) continue;
          expect(visible(args, x, y, originX, originY), `case ${index}: grown pixel (${x}, ${y}) off canvas`).toBe(
            true
          );
        }
      }
    }
    // Guards against a generator that never touches anything or never grows a layer.
    expect(changedSomething).toBeGreaterThan(300);
    expect(grew).toBeGreaterThan(5);
  });

  it('replays every random stroke to identical bytes and the same patch', () => {
    for (let index = 0; index < 40; index++) {
      const input = randomCase(rng(4000 + index));
      const first = run(input);
      const second = run(input);
      expect(second.patch, `case ${index}: patch`).toEqual(first.patch);
      expect(Array.from(second.canvas.pixels), `case ${index}: bytes`).toEqual(Array.from(first.canvas.pixels));
    }
  });

  it('treats strength 0 and non-finite points as the identity', () => {
    for (let index = 0; index < 20; index++) {
      const input = randomCase(rng(7000 + index));
      const zero = run({ ...input, args: { ...input.args, strength: 0 } });
      expect(zero.patch).toBeUndefined();
      expect(Array.from(zero.canvas.pixels)).toEqual(Array.from(input.layer.pixels));

      const broken = run({
        ...input,
        args: {
          ...input.args,
          points: [
            { x: Number.NaN, y: 3 },
            { x: 4, y: Number.POSITIVE_INFINITY },
          ],
        },
      });
      expect(broken.patch).toBeUndefined();
      expect(Array.from(broken.canvas.pixels)).toEqual(Array.from(input.layer.pixels));
    }
  });
});

describe('Smudge canvas clipping does not over-clip', () => {
  it('can still paint a pixel the canvas edge only partly covers', () => {
    // 60x30 layer at document (-20.5, 0), canvas from x = 0: layer column 20 spans [-0.5, 0.5), so it
    // is half visible and must stay paintable; column 19 spans [-1.5, -0.5) and must not.
    const layer = randomLayer(rng(55), 60, 30);
    for (let y = 0; y < 30; y++) for (let x = 0; x < 60; x++) layer.pixels[(y * 60 + x) * 4 + 3] = 255;
    const input: Case = {
      layer,
      args: {
        toolName: 'smudge',
        size: 14,
        hardness: 100,
        strength: 100,
        points: [
          { x: 50, y: 15 },
          { x: 8, y: 15 },
        ],
        algorithm: SMUDGE_ALGORITHM_PICKUP,
        layerBounds: { x: -20.5, y: 0, width: 60, height: 30 },
        documentBounds: { x: 0, y: 0, width: 80, height: 30 },
        clipToDocument: true,
      },
    };
    const { canvas, patch } = run(input);
    expect(patch).toBeUndefined();
    const column = (x: number) =>
      Array.from({ length: 30 }, (_, y) => y).some((y) =>
        layer.rgba(x, y).some((value, channel) => value !== canvas.rgba(x, y)[channel])
      );
    expect(column(20)).toBe(true);
    expect(column(19)).toBe(false);
  });
});
