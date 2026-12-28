import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bitmapFrom, readPixelSource, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import { correctRedEyePixels, redEye, redEyeSearchRegion, type RedEyeToolArgs } from '../redEye.ts';

// PEWORK-1766: the registered processor reads back and writes only the square a click can read or change, whatever the size of
// the raster. The output canvas is still a full copy, and every result is byte for byte what correcting the whole frame gives.

const args = (overrides: Partial<RedEyeToolArgs> = {}): RedEyeToolArgs => ({
  toolName: 'red-eye',
  pupilSize: 50,
  darkenAmount: 50,
  algorithm: 2,
  point: { x: 0, y: 0 },
  ...overrides,
});

describe('the registered red-eye processor at a synthetic 12 megapixel raster (PEWORK-1766)', () => {
  const size = { width: 4000, height: 3000 };
  const point = { x: 2000, y: 1500 };
  /** Nothing larger than this is ever allocated for a readback: the whole frame is 12,000,000 pixels. */
  const READBACK_BUDGET = 1_000_000;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const run = (clicked = point) => {
    const canvases: Array<[number, number]> = [];
    const reads: number[][] = [];
    const writes: number[][] = [];
    class FakeCanvas {
      readonly width: number;
      readonly height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        canvases.push([width, height]);
      }
      getContext() {
        return {
          drawImage: vi.fn(),
          getImageData: (x: number, y: number, width: number, height: number) => {
            reads.push([x, y, width, height]);
            if (width * height > READBACK_BUDGET) throw new Error(`refused a readback of ${width}x${height}`);
            const data = new Uint8ClampedArray(width * height * 4);
            // A red 3x3 patch at the click, in the coordinates of whatever was read, and only where that lies.
            for (let dy = -1; dy <= 1; dy++) {
              for (let dx = -1; dx <= 1; dx++) {
                const column = clicked.x - x + dx;
                const row = clicked.y - y + dy;
                if (column < 0 || column >= width || row < 0 || row >= height) continue;
                data.set([200, 80, 40, 255], (row * width + column) * 4);
              }
            }
            return { width, height, data };
          },
          putImageData: (image: { width: number; height: number }, x: number, y: number) => {
            writes.push([image.width, image.height, x, y]);
          },
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', FakeCanvas as unknown as typeof OffscreenCanvas);
    const bitmap = { width: size.width, height: size.height } as ImageBitmap;
    const [output] = redEye({ size, bitmap })(args({ point: clicked }));
    return { output, bitmap, canvases, reads, writes };
  };

  it('reads and writes back only the square around the click, and keeps a full-size output', () => {
    const region = redEyeSearchRegion(size, point, 50)!;
    // The default Pupil Size on a 4000 x 3000 raster: 107 x 107 pixels, 45,796 RGBA bytes, not 48,000,000.
    expect(region).toEqual({ x: 1947, y: 1447, width: 107, height: 107 });

    const { output, bitmap, canvases, reads, writes } = run();

    expect(output).not.toBe(bitmap);
    expect(canvases).toEqual([[4000, 3000]]);
    expect(reads).toEqual([[region.x, region.y, region.width, region.height]]);
    expect(writes).toEqual([[region.width, region.height, region.x, region.y]]);
  });

  it('keeps the square inside the raster for a click at a corner', () => {
    const corner = { x: 3999, y: 2999 };
    const region = redEyeSearchRegion(size, corner, 50)!;
    expect(region.x + region.width).toBe(4000);
    expect(region.y + region.height).toBe(3000);

    const { reads, writes } = run(corner);

    expect(reads).toEqual([[region.x, region.y, region.width, region.height]]);
    expect(writes).toEqual([[region.width, region.height, region.x, region.y]]);
  });
});

describe('a click that cannot reach the raster (PEWORK-1766)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['left of it', { x: -1, y: 5 }],
    ['above it', { x: 5, y: -0.5 }],
    ['past its right edge', { x: 40, y: 5 }],
    ['past its bottom edge', { x: 5, y: 30 }],
    ['not a number', { x: Number.NaN, y: 5 }],
    ['infinitely far', { x: Number.POSITIVE_INFINITY, y: 5 }],
  ])('hands back the source bitmap and allocates no canvas for a point %s', (_name, point) => {
    const OffscreenCanvasSpy = vi.fn(function (this: { width: number; height: number }, width: number, height: number) {
      Object.assign(this, {
        width,
        height,
        getContext: () => ({
          drawImage: vi.fn(),
          getImageData: (_x: number, _y: number, w: number, h: number) => ({
            width: w,
            height: h,
            data: new Uint8ClampedArray(w * h * 4),
          }),
          putImageData: vi.fn(),
        }),
      });
    });
    vi.stubGlobal('OffscreenCanvas', OffscreenCanvasSpy);
    const bitmap = { width: 40, height: 30 } as ImageBitmap;

    const result = redEye({ size: { width: 40, height: 30 }, bitmap })(args({ point }));

    expect(result).toEqual([bitmap]);
    expect(result[0]).toBe(bitmap);
    expect(OffscreenCanvasSpy).not.toHaveBeenCalled();
  });
});

describe('the processor gives what correcting the whole frame gives (PEWORK-1766)', () => {
  beforeEach(() => {
    stubPixelOffscreenCanvas();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A small deterministic generator, so a failure names a case that can be run again. */
  const generator = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  /** Grey noise with a few red ellipses in it, none of them symmetric about the raster. */
  const asymmetricRaster = (width: number, height: number, next: () => number) => {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      // A transparent pixel holds no colour on a canvas, so it is stored as 0, 0, 0, 0.
      if (next() < 0.03) continue;
      // Grey with a little colour noise: no channel leads by the 24 a red-eye pixel needs, so only the blobs are red.
      const grey = 20 + next() * 120;
      data.set([grey + next() * 10, grey + next() * 10, grey + next() * 10, 255], i * 4);
    }
    const blobs = Array.from({ length: 4 }, () => ({
      x: next() * width,
      y: next() * height,
      rx: 1 + next() * 5,
      ry: 1 + next() * 4,
    }));
    for (const blob of blobs) {
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          if (((x - blob.x) / blob.rx) ** 2 + ((y - blob.y) / blob.ry) ** 2 <= 1) {
            data.set([180 + next() * 70, next() * 90, next() * 90, 255], (y * width + x) * 4);
          }
        }
      }
    }
    return { data, blobs };
  };

  it('is identical to correcting the whole frame, for clipped edges, fractional points and both arithmetics', () => {
    const next = generator(1766);
    let changed = 0;
    let unchanged = 0;
    for (let round = 0; round < 120; round++) {
      const width = 20 + Math.floor(next() * 50);
      const height = 15 + Math.floor(next() * 40);
      const { data, blobs } = asymmetricRaster(width, height, next);
      const source = new Uint8ClampedArray(data);
      const blob = blobs[round % blobs.length]!;
      const inside = (x: number, y: number) => ({
        x: Math.min(width - 0.01, Math.max(0, x)),
        y: Math.min(height - 0.01, Math.max(0, y)),
      });
      const points = [
        inside(blob.x, blob.y),
        inside(blob.x + 0.5, blob.y),
        inside(blob.x - 0.49999, blob.y + 0.49999),
        inside(blob.x + 1.5, blob.y - 1.5),
        // Edges: a blob dragged to each side of the raster, so the search square is clipped there.
        { x: 0, y: blob.y },
        { x: blob.x, y: height - 1 },
        { x: width - 1, y: height - 1 },
        { x: width - 0.4, y: 0 },
        { x: next() * width, y: next() * height },
      ];
      const point = points[round % points.length]!;
      const pupilSize = [0, 50, 100][round % 3]!;
      const darkenAmount = [0, 50, 100][(round >> 1) % 3]!;
      const algorithm = round % 2 ? 2 : undefined;
      const label = `round ${round}: ${width}x${height} at (${point.x}, ${point.y}), pupil ${pupilSize}, darken ${darkenAmount}, algorithm ${algorithm}`;

      const whole = { width, height, data: new Uint8ClampedArray(source) };
      const expected = correctRedEyePixels(whole, point, pupilSize, darkenAmount, algorithm);

      const bitmap = bitmapFrom({ data: source, width, height, colorSpace: 'srgb' } as unknown as ImageData);
      const [output] = redEye({ size: { width, height }, bitmap })(args({ point, pupilSize, darkenAmount, algorithm }));

      if (expected.status === 'unchanged') {
        unchanged++;
        expect(output, label).toBe(bitmap);
      } else {
        changed++;
        expect(expected.status, label).toBe('changed');
        expect(output, label).not.toBe(bitmap);
        const painted = readPixelSource(output)!;
        expect([painted.width, painted.height], label).toEqual([width, height]);
        expect(Array.from(painted.data), label).toEqual(Array.from(whole.data));
      }
    }
    // The cases above must exercise both outcomes, or they say nothing about either.
    expect(changed).toBeGreaterThan(20);
    expect(unchanged).toBeGreaterThan(20);
  });

  it('changes nothing outside the search square, and the same pixels inside it as correcting the whole frame', () => {
    const size = 400;
    const source = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < size * size; i++) source.set([200, 80, 40, 255], i * 4);
    const point = { x: 200, y: 200 };
    const region = redEyeSearchRegion({ width: size, height: size }, point, 100)!;
    const whole = { width: size, height: size, data: new Uint8ClampedArray(source) };
    const expected = correctRedEyePixels(whole, point, 100, 100, 2);
    expect(expected.status).toBe('changed');

    const bitmap = bitmapFrom({ data: source, width: size, height: size, colorSpace: 'srgb' } as unknown as ImageData);
    const [output] = redEye({ size: { width: size, height: size }, bitmap })(
      args({ point, pupilSize: 100, darkenAmount: 100 })
    );
    const painted = readPixelSource(output)!;

    let changedOutside = 0;
    let changedInside = 0;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const offset = (y * size + x) * 4;
        const differs =
          painted.data[offset] !== 200 || painted.data[offset + 1] !== 80 || painted.data[offset + 2] !== 40;
        const inside = x >= region.x && x < region.x + region.width && y >= region.y && y < region.y + region.height;
        if (differs) {
          if (inside) changedInside++;
          else changedOutside++;
        }
      }
    }
    expect(changedOutside).toBe(0);
    expect(changedInside).toBe(expected.pixelsChanged);
    expect(Array.from(painted.data)).toEqual(Array.from(whole.data));
  });
});
