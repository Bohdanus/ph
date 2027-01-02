import { afterEach, describe, expect, it, vi } from 'vitest';
import { sharpen } from '../sharpen.ts';

/**
 * PEWORK-2258: the whole-layer form keeps only the horizontal rows the vertical window is reading. The bytes must be
 * the ones the full-plane form produced, so that form is kept here, as it was, to compare against.
 */

type Raster = { width: number; height: number; data: Uint8ClampedArray };

const add = (data: Uint8ClampedArray, offset: number, sums: Float64Array, sign: number) => {
  const alpha = data[offset + 3]!;
  const factor = alpha / 255;
  sums[0] += sign * data[offset]! * factor;
  sums[1] += sign * data[offset + 1]! * factor;
  sums[2] += sign * data[offset + 2]! * factor;
  sums[3] += sign * alpha;
};

const clamp = (value: number) => (Number.isFinite(value) ? Math.min(255, Math.max(0, value)) : 0);

const fullPlaneSharpen = ({ width, height, data }: Raster, amount: number, radius: number): Uint8ClampedArray => {
  const factor = amount / 100;
  const span = Math.round(radius);
  const out = new Uint8ClampedArray(data);
  if (factor === 0 || span === 0) return out;
  const taps = span * 2 + 1;
  const horizontal = new Float32Array(width * height * 4);
  const row64 = new Float64Array(4);
  for (let y = 0; y < height; y++) {
    const start = y * width * 4;
    row64.fill(0);
    for (let repeat = 0; repeat <= span; repeat++) add(data, start, row64, 1);
    for (let x = 1; x <= span; x++) add(data, start + Math.min(x, width - 1) * 4, row64, 1);
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 4; c++) horizontal[start + x * 4 + c] = row64[c]! / taps;
      if (x + 1 >= width) break;
      add(data, start + Math.max(0, x - span) * 4, row64, -1);
      add(data, start + Math.min(width - 1, x + span + 1) * 4, row64, 1);
    }
  }
  const sums = new Float32Array(width * 4);
  const addRow = (row: number, sign: number) => {
    for (let i = 0; i < width * 4; i++) sums[i] += sign * horizontal[row * width * 4 + i]!;
  };
  for (let repeat = 0; repeat <= span; repeat++) addRow(0, 1);
  for (let y = 1; y <= span; y++) addRow(Math.min(y, height - 1), 1);
  const strip = new Uint8ClampedArray(width * 4);
  for (let row = 0; row < height; row++) {
    for (let x = 0; x < width; x++) {
      const source = (row * width + x) * 4;
      const offset = x * 4;
      const sourceAlpha = data[source + 3]!;
      const alpha = clamp(sourceAlpha + factor * (sourceAlpha - sums[offset + 3]! / taps));
      const premultiply = sourceAlpha / 255;
      for (let c = 0; c < 3; c++) {
        const straight = data[source + c]! * premultiply;
        const premultiplied = clamp(straight + factor * (straight - sums[offset + c]! / taps));
        strip[offset + c] = alpha > 0 ? premultiplied * (255 / alpha) : 0;
      }
      strip[offset + 3] = alpha;
    }
    out.set(strip, row * width * 4);
    if (row + 1 >= height) break;
    addRow(Math.max(0, row - span), -1);
    addRow(Math.min(height - 1, row + span + 1), 1);
  }
  return out;
};

const stubCanvas = (source: Raster) => {
  const pixels = new Uint8ClampedArray(source.data.length);
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext() {
        return {
          drawImage: () => pixels.set(source.data),
          getImageData: () => ({ data: new Uint8ClampedArray(pixels), width: source.width, height: source.height }),
          createImageData: (width: number, height: number) => ({
            data: new Uint8ClampedArray(width * height * 4),
            width,
            height,
          }),
          putImageData: (image: ImageData, _x: number, y: number) => pixels.set(image.data, y * source.width * 4),
        };
      }
    }
  );
  return pixels;
};

const run = (source: Raster, amount: number, radius: number) => {
  const pixels = stubCanvas(source);
  sharpen({ bitmap: {} as ImageBitmap, size: { width: source.width, height: source.height } })({
    toolName: 'sharpen',
    amount,
    radius,
  });
  return pixels;
};

/** Seeded noise over every channel, so hidden colour under low and zero alpha is part of every case. */
const noise = (width: number, height: number, seed: number, alpha: 'any' | 'opaque' | 'edge'): Raster => {
  let state = seed;
  const next = () => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) >>> 24;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = next();
    data[i + 1] = next();
    data[i + 2] = next();
    const raw = next();
    data[i + 3] = alpha === 'opaque' ? 255 : alpha === 'edge' ? (raw < 96 ? 0 : raw < 160 ? raw : 255) : raw;
  }
  return { width, height, data };
};

const SIZES = [
  [1, 1],
  [1, 9],
  [9, 1],
  [2, 2],
  [5, 3],
  [9, 13],
  [33, 47],
  [7, 203],
  [3, 420],
] as const;

describe('Sharpen keeps a ring of horizontal rows', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(SIZES)('produces the full-plane bytes at %i x %i', (width, height) => {
    for (const alpha of ['any', 'opaque', 'edge'] as const) {
      const source = noise(width, height, width * 1009 + height, alpha);
      for (const radius of [0, 0.49, 0.5, 1, 2, 7, 100]) {
        for (const amount of [0, 1, 50, 500]) {
          const expected = fullPlaneSharpen(source, amount, radius);
          const actual = run(source, amount, radius);
          const first = actual.findIndex((value, index) => value !== expected[index]);
          expect(first, `${alpha} radius ${radius} amount ${amount}: first differing byte`).toBe(-1);
        }
      }
    }
  });

  it.each([
    ['a tall layer holds only the window', 16, 1000, 100, 201],
    ['a short layer holds each row once', 16, 40, 100, 40],
    ['a small radius holds three rows', 16, 1000, 1, 3],
  ])('%s', (_name, width, height, radius, rows) => {
    const source = noise(width, height, 7, 'any');
    const lengths: number[] = [];
    const Real = Float32Array;
    vi.stubGlobal(
      'Float32Array',
      class extends Real {
        // Every argument is passed on: `subarray` builds its view through this constructor too, and allocates nothing.
        constructor(...args: unknown[]) {
          super(...(args as [number]));
          if (typeof args[0] === 'number') lengths.push(args[0]);
        }
      }
    );

    run(source, 100, radius);

    expect(Math.max(...lengths)).toBe(rows * width * 4);
  });
});
