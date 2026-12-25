// Goes in: src/tools/__tests__/redEye.search-region.oracle.test.ts (new file under src/, no registration needed).
import { describe, expect, it } from 'vitest';

import { correctRedEyePixels, redEyeSearchRegion } from '../redEye.ts';

/**
 * The preflight reads only the search square and must decide exactly as the whole raster does, with the search
 * radius the pre-square code used. The oracle below shares no code with `redEye.ts`: its radius formula is spelled
 * out, its region growth uses a visited bitmap, and it works on the whole raster with no cache or crop.
 */

type Pt = { x: number; y: number };

let state = 1;
const seed = (value: number) => void (state = value);
const next = () => (state = (state * 48271) % 2147483647);
const below = (limit: number) => next() % limit;

const percent = (value: number) => (Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0);
const isRed = (data: Uint8ClampedArray, offset: number) =>
  data[offset + 3]! > 0 && data[offset]! >= 40 && data[offset]! - Math.max(data[offset + 1]!, data[offset + 2]!) >= 24;

/** The search radius as the whole-raster code computed it: from the raster's short side. */
const oracleRadius = (width: number, height: number, pupilSize: number) =>
  Math.max(2, Math.round(Math.min(width, height) * (0.005 + (percent(pupilSize) / 100) * 0.025)));

function oracle(
  width: number,
  height: number,
  source: Uint8ClampedArray,
  point: Pt,
  pupilSize: number,
  darken: number
) {
  const data = source.slice();
  const none = { status: 'unchanged' as const, changed: 0, data };
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return none;
  if (point.x < 0 || point.y < 0 || point.x >= width || point.y >= height) return none;
  const radius = oracleRadius(width, height, pupilSize);
  const cx = Math.round(point.x);
  const cy = Math.round(point.y);
  const seedRadius = Math.min(3, radius);
  let best = -1;
  let seedX = -1;
  let seedY = -1;
  for (let y = cy - seedRadius; y <= cy + seedRadius; y++) {
    for (let x = cx - seedRadius; x <= cx + seedRadius; x++) {
      if (x < 0 || y < 0 || x >= width || y >= height) continue;
      if ((x - cx) ** 2 + (y - cy) ** 2 > seedRadius ** 2) continue;
      const offset = (y * width + x) * 4;
      if (!isRed(data, offset)) continue;
      const lead = data[offset]! - Math.max(data[offset + 1]!, data[offset + 2]!);
      if (lead > best) {
        best = lead;
        seedX = x;
        seedY = y;
      }
    }
  }
  if (seedX < 0) return none;

  const seen = new Uint8Array(width * height);
  const stack = [seedY * width + seedX];
  seen[stack[0]!] = 1;
  const component: number[] = [];
  while (stack.length) {
    const pixel = stack.pop()!;
    component.push(pixel);
    const px = pixel % width;
    const py = (pixel - px) / width;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = px + dx;
        const ny = py + dy;
        if ((!dx && !dy) || nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        if ((nx - cx) ** 2 + (ny - cy) ** 2 > radius ** 2) continue;
        const neighbour = ny * width + nx;
        if (seen[neighbour] || !isRed(data, neighbour * 4)) continue;
        seen[neighbour] = 1;
        stack.push(neighbour);
      }
    }
  }
  if (component.length > 50_000) return { status: 'too-large' as const, changed: 0, data: source.slice() };

  const amount = percent(darken) / 100;
  let changed = 0;
  for (const pixel of component) {
    const o = pixel * 4;
    const [r, g, b] = [data[o]!, data[o + 1]!, data[o + 2]!];
    const neutral = Math.max(g, b);
    const corrected = [Math.round(neutral * (1 - amount)), Math.round(g * (1 - amount)), Math.round(b * (1 - amount))];
    if (r === corrected[0] && g === corrected[1] && b === corrected[2]) continue;
    data.set(corrected, o);
    changed++;
  }
  return { status: changed ? ('changed' as const) : ('unchanged' as const), changed, data };
}

/** Rasters whose pixels sit on every threshold of the red test, with translucency and diagonal-only chains. */
function raster(width: number, height: number, kind: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const x = i % width;
    const y = (i - x) / width;
    let pixel: number[];
    switch (kind) {
      case 0:
        pixel = [200 + below(55), below(60), below(60), 255];
        break;
      case 1: {
        // Red 38..42 with a lead of 22..26 over green/blue, alpha 0 / 1 / 255: on both sides of each threshold.
        const red = 38 + below(5);
        const other = Math.max(0, red - 22 - below(5));
        pixel = [red, other, below(2) ? other : Math.max(0, other - 1), [0, 1, 255][below(3)]!];
        break;
      }
      case 2:
        pixel = [below(256), below(256), below(256), below(4) === 0 ? 0 : 255];
        break;
      case 3:
        pixel = [30, 30, 30, 255];
        break;
      case 4: {
        const red = below(3) !== 0;
        pixel = [red ? 180 + below(70) : below(60), below(90), below(90), below(11) === 0 ? 0 : 255];
        break;
      }
      case 5:
        pixel = (x + y) % 2 ? [240, 20, 20, 255] : [20, 20, 20, 255];
        break;
      default: {
        const red = below(10) < 8;
        pixel = red
          ? [150 + below(100), below(50), below(50), 128 + below(128)]
          : [below(256), below(256), below(256), 255];
      }
    }
    data.set(pixel, i * 4);
  }
  return data;
}

function clicks(width: number, height: number): Pt[] {
  const xs = [
    0,
    0.4999,
    0.5,
    1.5,
    width / 2,
    width - 1,
    width - 0.75,
    width - 0.5,
    width - 0.01,
    width,
    width + 0.5,
    -0.5,
    Number.NaN,
  ];
  const ys = [0, 0.5, height / 2, height - 1, height - 0.5, height - 0.01, height, -0.1, Number.POSITIVE_INFINITY];
  return xs.flatMap((x) => ys.map((y) => ({ x, y })));
}

/** The decision and the written bytes from the search square alone: the production path of the preflight. */
function throughSquare(
  width: number,
  height: number,
  data: Uint8ClampedArray,
  point: Pt,
  pupilSize: number,
  darken: number
) {
  const out = data.slice();
  const region = redEyeSearchRegion({ width, height }, point, pupilSize);
  if (!region) return { status: 'unchanged' as const, changed: 0, data: out, region };
  const part = new Uint8ClampedArray(region.width * region.height * 4);
  for (let row = 0; row < region.height; row++) {
    const start = ((region.y + row) * width + region.x) * 4;
    part.set(data.subarray(start, start + region.width * 4), row * region.width * 4);
  }
  const result = correctRedEyePixels(
    { width: region.width, height: region.height, data: part },
    { x: point.x - region.x, y: point.y - region.y },
    pupilSize,
    darken,
    2,
    { width, height }
  );
  for (let row = 0; row < region.height; row++) {
    out.set(
      part.subarray(row * region.width * 4, (row + 1) * region.width * 4),
      ((region.y + row) * width + region.x) * 4
    );
  }
  return { status: result.status, changed: result.pixelsChanged, data: out, region };
}

function firstDifference(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  if (a.length !== b.length) return 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return i;
  return -1;
}

describe('the red-eye search square against an independent whole-raster oracle', () => {
  it('decides and writes exactly like the whole raster, for every kind of raster, click and pupil size', () => {
    seed(20261225);
    const pupils = [0, 1, 25, 50, 99, 100, -5, 250, Number.NaN, 33.3];
    let compared = 0;
    let changed = 0;
    let outside = 0;
    const failures: string[] = [];
    // Includes the 1x1 raster, one-pixel-wide and one-pixel-high strips, and sizes where the radius first exceeds 2.
    for (const [width, height] of [
      [1, 1],
      [2, 9],
      [5, 5],
      [13, 7],
      [24, 24],
      [3, 130],
      [130, 3],
      [120, 110],
    ] as const) {
      for (let kind = 0; kind <= 6; kind++) {
        const data = raster(width, height, kind);
        const darken = [0, 50, 100, 33, 140][below(5)]!;
        const pupilSizes = width * height > 5000 ? [0, 50, 100, 250] : pupils;
        const points = [...clicks(width, height)];
        for (let n = 0; n < (width * height > 5000 ? 40 : 10); n++)
          points.push({ x: (below(10_000) / 10_000) * width, y: (below(10_000) / 10_000) * height });
        for (const point of points) {
          const pupil = pupilSizes[below(pupilSizes.length)]!;
          const expected = oracle(width, height, data, point, pupil, darken);
          const actual = throughSquare(width, height, data, point, pupil, darken);
          // The whole-raster call, with the raster size left to default to the image's own.
          const whole = correctRedEyePixels({ width, height, data: data.slice() }, point, pupil, darken, 2);
          compared++;
          if (expected.status === 'changed') changed++;
          if (!actual.region) outside++;
          const at = `${width}x${height} kind ${kind} pupil ${pupil} at ${point.x},${point.y}`;
          if (whole.status !== expected.status || whole.pixelsChanged !== expected.changed) {
            failures.push(
              `${at}: whole raster ${whole.status}/${whole.pixelsChanged} vs ${expected.status}/${expected.changed}`
            );
          } else if (actual.status !== expected.status || actual.changed !== expected.changed) {
            failures.push(`${at}: ${actual.status}/${actual.changed} vs ${expected.status}/${expected.changed}`);
          } else if (firstDifference(actual.data, expected.data) !== -1) {
            failures.push(`${at}: byte ${firstDifference(actual.data, expected.data)}`);
          }
        }
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
    // Guard against a vacuous sweep: plenty of corrections and plenty of clicks with no square at all.
    expect(compared).toBeGreaterThan(5000);
    expect(changed).toBeGreaterThan(1000);
    expect(outside).toBeGreaterThan(500);
  });

  it('sizes the search radius from the raster short side as the whole-raster code did', () => {
    // An interior click on a very large raster gets an unclipped (2r + 1) square, so its width reads the radius.
    const pupils = [0, 0.5, 10, 12.5, 33.333, 50, 66.67, 99.5, 100, -1, 101, 1e9, Number.NaN, Number.POSITIVE_INFINITY];
    for (const side of [1, 2, 3, 40, 83, 100, 116, 117, 199, 200, 333, 1000, 3000, 4096, 12_000]) {
      for (const pupil of pupils) {
        for (const [width, height] of [
          [side, side * 3],
          [side * 3, side],
          [side, side],
        ] as const) {
          const radius = oracleRadius(width, height, pupil);
          const region = redEyeSearchRegion({ width, height }, { x: width / 2, y: height / 2 }, pupil)!;
          const cx = Math.round(width / 2);
          const cy = Math.round(height / 2);
          const x0 = Math.max(0, cx - radius);
          const y0 = Math.max(0, cy - radius);
          const expected = {
            x: x0,
            y: y0,
            width: Math.min(width - 1, cx + radius) - x0 + 1,
            height: Math.min(height - 1, cy + radius) - y0 + 1,
          };
          expect(region, `${width}x${height} pupil ${pupil}`).toEqual(expected);
        }
      }
    }
  });

  it('floors a fractional short side before sizing the radius, as the canvas that reads it does', () => {
    // 116.9 * 0.03 would round to 4, but the canvas is 116 wide: 116 * 0.03 = 3.48, which rounds to 3.
    expect(oracleRadius(116, 5000, 100)).toBe(3);
    const region = redEyeSearchRegion({ width: 116.9, height: 5000 }, { x: 50, y: 50 }, 100)!;
    expect(region).toEqual({ x: 47, y: 47, width: 7, height: 7 });
    // The same canvas has no column 40 or row 30 of a 40.9 x 30.2 raster, so a click there has nothing to read.
    expect(redEyeSearchRegion({ width: 40.9, height: 30.2 }, { x: 40.5, y: 5 }, 50)).toBeNull();
    expect(redEyeSearchRegion({ width: 40.9, height: 30.2 }, { x: 5, y: 30.1 }, 50)).toBeNull();
  });

  it('holds the whole search circle for every click of every pixel of rasters at the edges and corners', () => {
    const escaped: string[] = [];
    for (const [width, height] of [
      [1, 1],
      [2, 9],
      [7, 3],
      [13, 13],
      [40, 30],
      [101, 99],
    ] as const) {
      for (const pupil of [0, 50, 100, 250]) {
        const radius = oracleRadius(width, height, pupil);
        for (let tx = -2; tx <= 2 * width + 1; tx++) {
          for (let ty = -2; ty <= 2 * height + 1; ty++) {
            const point = { x: tx / 2, y: ty / 2 };
            const region = redEyeSearchRegion({ width, height }, point, pupil);
            const inside = point.x >= 0 && point.y >= 0 && point.x < width && point.y < height;
            if (!inside) {
              if (region !== null) escaped.push(`${width}x${height} outside ${point.x},${point.y} has a square`);
              continue;
            }
            const cx = Math.round(point.x);
            const cy = Math.round(point.y);
            for (let y = Math.max(0, cy - radius); y <= Math.min(height - 1, cy + radius); y++) {
              for (let x = Math.max(0, cx - radius); x <= Math.min(width - 1, cx + radius); x++) {
                if ((x - cx) ** 2 + (y - cy) ** 2 > radius ** 2) continue;
                const held =
                  region !== null &&
                  x >= region.x &&
                  y >= region.y &&
                  x < region.x + region.width &&
                  y < region.y + region.height;
                if (!held)
                  escaped.push(
                    `${width}x${height} pupil ${pupil}: pixel ${x},${y} of the circle at ${point.x},${point.y}`
                  );
              }
            }
            // And the square never leaves the raster.
            if (
              !region ||
              region.x < 0 ||
              region.y < 0 ||
              region.x + region.width > width ||
              region.y + region.height > height
            ) {
              escaped.push(`${width}x${height} pupil ${pupil}: the square at ${point.x},${point.y} leaves the raster`);
            }
          }
        }
      }
    }
    expect(escaped.slice(0, 5)).toEqual([]);
  });
});
