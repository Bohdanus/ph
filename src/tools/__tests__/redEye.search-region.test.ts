import { describe, expect, it } from 'vitest';

import { correctRedEyePixels, redEyeSearchRegion } from '../redEye.ts';

/**
 * A click decides whether it has anything to correct from the search square alone. These pin that the
 * square answers exactly as the whole raster would.
 */

type Image = Pick<ImageData, 'width' | 'height' | 'data'>;

/** Deterministic noise with many red pixels, so regions grow, touch edges and stop at the circle. */
function noise(width: number, height: number, seed: number): Image {
  let state = seed;
  const next = () => (state = (state * 48271) % 2147483647);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < data.length; offset += 4) {
    const red = next() % 3 !== 0;
    data[offset] = red ? 180 + (next() % 70) : next() % 60;
    data[offset + 1] = next() % 90;
    data[offset + 2] = next() % 90;
    data[offset + 3] = next() % 11 === 0 ? 0 : 255;
  }
  return { width, height, data };
}

function crop(image: Image, region: { x: number; y: number; width: number; height: number }): Image {
  const data = new Uint8ClampedArray(region.width * region.height * 4);
  for (let row = 0; row < region.height; row++) {
    const start = ((region.y + row) * image.width + region.x) * 4;
    data.set(image.data.subarray(start, start + region.width * 4), row * region.width * 4);
  }
  return { width: region.width, height: region.height, data };
}

/**
 * Index of the first byte where the two arrays differ, or -1. One pass with no per-byte assertion, so a
 * whole raster compares cheaply and still names the first byte that differs.
 */
function firstByteDifference(actual: Uint8ClampedArray, expected: Uint8ClampedArray): number {
  if (actual.length !== expected.length) return Math.min(actual.length, expected.length);
  for (let index = 0; index < actual.length; index++) {
    if (actual[index] !== expected[index]) return index;
  }
  return -1;
}

/** Index of the first byte outside `region` where `data` differs from `original`, or -1. */
function firstOutsideDifference(
  data: Uint8ClampedArray,
  original: Uint8ClampedArray,
  width: number,
  region: { x: number; y: number; width: number; height: number }
): number {
  for (let pixel = 0; pixel < data.length / 4; pixel++) {
    const x = pixel % width;
    const y = Math.floor(pixel / width);
    const inside = x >= region.x && x < region.x + region.width && y >= region.y && y < region.y + region.height;
    if (inside) continue;
    for (let channel = 0; channel < 4; channel++) {
      const offset = pixel * 4 + channel;
      if (data[offset] !== original[offset]) return offset;
    }
  }
  return -1;
}

describe('the red-eye search region', () => {
  it('answers like the whole raster for clicks everywhere, edges and fractional positions included', () => {
    const sizes = [
      [1, 1],
      [3, 40],
      [9, 8],
      [90, 70],
      [300, 260],
    ] as const;
    let changed = 0;
    let compared = 0;
    sizes.forEach(([width, height], sizeIndex) => {
      const original = noise(width, height, 7 + sizeIndex);
      // Duplicates on tiny rasters (for example 0.5 twice) are dropped: each coordinate is one case.
      const xs = [...new Set([0, 0.4, 0.5, 1.5, width / 2 + 0.5, width - 1, width - 0.5, width - 0.01])].filter(
        (value) => value < width
      );
      const ys = [...new Set([0, 0.5, 2.49, height / 2, height - 1.5, height - 0.5, height - 0.01])].filter(
        (value) => value >= 0 && value < height
      );
      for (const pupilSize of [0, 50, 100]) {
        for (const x of xs) {
          for (const y of ys) {
            const region = redEyeSearchRegion(original, { x, y }, pupilSize)!;
            const full = { ...original, data: original.data.slice() };
            const fullResult = correctRedEyePixels(full, { x, y }, pupilSize, 60, 2);
            const part = crop(original, region);
            const partResult = correctRedEyePixels(
              part,
              { x: x - region.x, y: y - region.y },
              pupilSize,
              60,
              2,
              original
            );

            const at = `${width}x${height} pupil ${pupilSize} at ${x},${y}`;
            expect(partResult, at).toEqual(fullResult);
            expect(firstByteDifference(part.data, crop(full, region).data), `${at}: region byte`).toBe(-1);
            // Nothing outside the square was touched by the whole-raster correction.
            expect(firstOutsideDifference(full.data, original.data, width, region), `${at}: outside byte`).toBe(-1);
            compared++;
            if (fullResult.status === 'changed') changed++;
          }
        }
      }
    });
    expect(compared).toBeGreaterThan(0);
    expect(changed).toBeGreaterThan(100);
  });

  it('is the clipped square around the rounded click, sized by the raster', () => {
    // radius = round(3000 * (0.005 + 0.5 * 0.025)) = 53
    expect(redEyeSearchRegion({ width: 4000, height: 3000 }, { x: 1000.4, y: 500.5 }, 50)).toEqual({
      x: 947,
      y: 448,
      width: 107,
      height: 107,
    });
    expect(redEyeSearchRegion({ width: 4000, height: 3000 }, { x: 3999.8, y: 0 }, 50)).toEqual({
      x: 3947,
      y: 0,
      width: 53,
      height: 54,
    });
  });

  it.each([
    [{ x: -0.1, y: 5 }],
    [{ x: 5, y: -1 }],
    [{ x: 40, y: 5 }],
    [{ x: 5, y: 30 }],
    [{ x: Number.NaN, y: 5 }],
    [{ x: 5, y: Number.POSITIVE_INFINITY }],
  ])('has nothing to read for a click at %o', (point) => {
    expect(redEyeSearchRegion({ width: 40, height: 30 }, point, 50)).toBeNull();
  });

  it('ignores a fractional raster edge, as the readback canvas does', () => {
    expect(redEyeSearchRegion({ width: 40.9, height: 30.2 }, { x: 40.5, y: 5 }, 50)).toBeNull();
    expect(redEyeSearchRegion({ width: 40.9, height: 30.2 }, { x: 39, y: 29 }, 0)).toEqual({
      x: 37,
      y: 27,
      width: 3,
      height: 3,
    });
  });

  it('searches by the whole raster radius, so an over-limit region is still refused', () => {
    const data = new Uint8ClampedArray(271 * 271 * 4);
    for (let offset = 0; offset < data.length; offset += 4) data.set([240, 20, 20, 255], offset);
    const image = { width: 271, height: 271, data };

    expect(correctRedEyePixels(image, { x: 135, y: 135 }, 100, 60, 2, { width: 5000, height: 4500 }).status).toBe(
      'too-large'
    );
  });
});
