import { describe, expect, it } from 'vitest';

import { TRIMAP_BACKGROUND, TRIMAP_FOREGROUND, TRIMAP_UNKNOWN, solveMatting } from '../matting-laplacian.ts';
import { buildTrimap, paintTrimap, signedDistanceField, smartRadiusMap } from '../trimap.ts';

const seeded = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
};

/** Brute-force reference: O(N^2), straight from the definition. */
const bruteForceSdf = (mask: Float32Array, width: number, height: number, threshold = 0.5): Float64Array => {
  const out = new Float64Array(width * height);
  const inside = (i: number): boolean => mask[i] >= threshold;
  for (let p = 0; p < width * height; p++) {
    let best = Infinity;
    for (let q = 0; q < width * height; q++) {
      if (inside(q) === inside(p)) continue;
      const dx = (p % width) - (q % width);
      const dy = Math.floor(p / width) - Math.floor(q / width);
      best = Math.min(best, Math.hypot(dx, dy));
    }
    out[p] = inside(p) ? -(best - 0.5) : best - 0.5;
  }
  return out;
};

describe('signedDistanceField', () => {
  it('matches the brute-force exact Euclidean distance on random masks', () => {
    const random = seeded(3);
    for (const [width, height] of [
      [9, 7],
      [13, 5],
      [6, 11],
    ] as const) {
      const mask = new Float32Array(width * height).map(() => (random() < 0.4 ? 1 : 0));
      mask[0] = 1;
      mask[width * height - 1] = 0;
      const sdf = signedDistanceField(mask, width, height);
      const reference = bruteForceSdf(mask, width, height);
      for (let i = 0; i < sdf.length; i++) expect(sdf[i]).toBeCloseTo(reference[i], 5);
    }
  });

  it('a straight edge reads -0.5 / +0.5 beside the contour and grows by one per pixel', () => {
    const width = 12;
    const height = 3;
    const mask = new Float32Array(width * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < 6; x++) mask[y * width + x] = 1;
    const sdf = signedDistanceField(mask, width, height);
    expect(sdf[5]).toBeCloseTo(-0.5, 6);
    expect(sdf[6]).toBeCloseTo(0.5, 6);
    expect(sdf[0]).toBeCloseTo(-5.5, 6);
    expect(sdf[11]).toBeCloseTo(5.5, 6);
  });

  it('treats a value equal to the threshold as inside and honours a custom threshold', () => {
    const mask = Float32Array.from([0.5, 0.5, 0.2, 0.2]);
    expect(signedDistanceField(mask, 4, 1)[0]).toBeLessThan(0);
    expect(signedDistanceField(mask, 4, 1)[3]).toBeGreaterThan(0);
    const strict = signedDistanceField(mask, 4, 1, 0.6);
    expect(Array.from(strict).every((v) => v > 0)).toBe(true);
  });

  it('is exactly the negated field of the inverted mask up to the half-pixel convention', () => {
    const random = seeded(8);
    const width = 10;
    const height = 8;
    const mask = new Float32Array(width * height).map(() => (random() < 0.5 ? 1 : 0));
    const inverted = mask.map((v) => 1 - v);
    const a = signedDistanceField(mask, width, height);
    const b = signedDistanceField(inverted, width, height);
    for (let i = 0; i < a.length; i++) expect(a[i]).toBeCloseTo(-b[i], 6);
  });

  it('a mask with no boundary has no contour and reads far away with the right sign', () => {
    expect(Array.from(signedDistanceField(new Float32Array(20).fill(1), 5, 4)).every((v) => v === -9)).toBe(true);
    expect(Array.from(signedDistanceField(new Float32Array(20), 5, 4)).every((v) => v === 9)).toBe(true);
  });

  it('handles empty and 1-pixel-wide images and rejects bad sizes', () => {
    expect(signedDistanceField(new Float32Array(0), 0, 0).length).toBe(0);
    const column = signedDistanceField(Float32Array.from([1, 1, 0, 0, 0]), 1, 5);
    expect(column[1]).toBeCloseTo(-0.5, 6);
    expect(column[4]).toBeCloseTo(2.5, 6);
    expect(() => signedDistanceField(new Float32Array(5), 2, 2)).toThrow(RangeError);
  });
});

describe('smartRadiusMap', () => {
  const width = 48;
  const height = 48;

  it('keeps a clean straight edge at the tight radius and the contour band tight', () => {
    const plane = new Float32Array(width * height);
    for (let y = 0; y < height; y++) for (let x = 24; x < width; x++) plane[y * width + x] = 0.8;
    const radius = smartRadiusMap(plane, width, height, { maxRadius: 20 });
    for (let y = 8; y < height - 8; y++)
      for (let x = 20; x < 28; x++) expect(radius[y * width + x]).toBeCloseTo(1.5, 3);
  });

  it('expands isotropic texture towards the maximum radius', () => {
    const random = seeded(2);
    const plane = new Float32Array(width * height).map(() => random());
    const radius = smartRadiusMap(plane, width, height, { maxRadius: 20 });
    let sum = 0;
    for (let y = 8; y < height - 8; y++) for (let x = 8; x < width - 8; x++) sum += radius[y * width + x];
    expect(sum / ((width - 16) * (height - 16))).toBeGreaterThan(14);
  });

  it('keeps a flat region at the tight radius', () => {
    const radius = smartRadiusMap(new Float32Array(width * height).fill(0.4), width, height, { maxRadius: 30 });
    expect(Math.max(...radius)).toBeCloseTo(1.5, 6);
  });

  it('does not expand on noise that is too faint to matter (energy gate)', () => {
    const random = seeded(6);
    const faint = new Float32Array(width * height).map(() => 0.5 + (random() - 0.5) * 0.002);
    const radius = smartRadiusMap(faint, width, height, { maxRadius: 20 });
    expect(Math.max(...radius.slice(width * 8))).toBeLessThan(3);
  });

  it('stays inside [min(minRadius, maxRadius), maxRadius]', () => {
    const random = seeded(4);
    const plane = new Float32Array(width * height).map(() => random());
    for (const maxRadius of [0, 1, 1.5, 7, 100]) {
      const radius = smartRadiusMap(plane, width, height, { maxRadius });
      const low = Math.min(1.5, maxRadius);
      for (const value of radius) {
        expect(value).toBeGreaterThanOrEqual(low - 1e-6);
        expect(value).toBeLessThanOrEqual(maxRadius + 1e-6);
      }
    }
  });

  it('a curved boundary is less coherent than a straight one, so it gets a wider band', () => {
    const disc = new Float32Array(width * height);
    const straight = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        disc[y * width + x] = Math.hypot(x - 24, y - 24) < 4 ? 0.8 : 0;
        straight[y * width + x] = x >= 24 ? 0.8 : 0;
      }
    }
    const a = smartRadiusMap(disc, width, height, { maxRadius: 20 });
    const b = smartRadiusMap(straight, width, height, { maxRadius: 20 });
    expect(a[24 * width + 28]).toBeGreaterThan(b[24 * width + 24] + 1);
  });
});

describe('buildTrimap', () => {
  it('labels FG inside, BG outside and Unknown within the radius of the contour', () => {
    const width = 20;
    const height = 4;
    const selection = new Float32Array(width * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < 10; x++) selection[y * width + x] = 1;
    const phi = signedDistanceField(selection, width, height);
    const trimap = buildTrimap(phi, width, height, 2);
    // phi = -0.5, -1.5, -2.5 ... on the inside: columns 9 and 8 are within 2, column 7 (phi -2.5) is not.
    expect(trimap[7]).toBe(TRIMAP_FOREGROUND);
    expect(trimap[8]).toBe(TRIMAP_UNKNOWN);
    expect(trimap[9]).toBe(TRIMAP_UNKNOWN);
    expect(trimap[10]).toBe(TRIMAP_UNKNOWN);
    expect(trimap[11]).toBe(TRIMAP_UNKNOWN);
    expect(trimap[12]).toBe(TRIMAP_BACKGROUND);
  });

  it('accepts a per-pixel radius map and validates its length', () => {
    const phi = Float32Array.from([-3, -3, 3, 3]);
    const trimap = buildTrimap(phi, 4, 1, Float32Array.from([1, 5, 1, 5]));
    expect(Array.from(trimap)).toEqual([TRIMAP_FOREGROUND, TRIMAP_UNKNOWN, TRIMAP_BACKGROUND, TRIMAP_UNKNOWN]);
    expect(() => buildTrimap(phi, 4, 1, new Float32Array(3))).toThrow(RangeError);
  });
});

describe('paintTrimap (Refine Hair brush)', () => {
  const width = 24;
  const height = 24;
  const selection = new Float32Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < 12; x++) selection[y * width + x] = 1;
  const phi = signedDistanceField(selection, width, height);
  const base = buildTrimap(phi, width, height, 1.5);

  it('marks a disc Unknown and reports the exact changed bounding box', () => {
    const trimap = Uint8Array.from(base);
    const dirty = paintTrimap(trimap, phi, width, height, 6, 12, 3, 'unknown');
    expect(dirty).not.toBeNull();
    let minX = width;
    let maxX = -1;
    for (let i = 0; i < trimap.length; i++) {
      if (trimap[i] === base[i]) continue;
      minX = Math.min(minX, i % width);
      maxX = Math.max(maxX, i % width);
      expect(trimap[i]).toBe(TRIMAP_UNKNOWN);
    }
    expect(dirty!.x0).toBe(minX);
    expect(dirty!.x1).toBe(maxX + 1);
    // Pixels outside the disc are untouched.
    expect(trimap[12 * width + 0]).toBe(base[12 * width + 0]);
  });

  it('Alt restores definite labels by the side of the original contour', () => {
    const trimap = Uint8Array.from(base);
    paintTrimap(trimap, phi, width, height, 12, 12, 8, 'unknown');
    paintTrimap(trimap, phi, width, height, 12, 12, 8, 'restore');
    for (let y = 8; y < 16; y++) {
      expect(trimap[y * width + 8]).toBe(TRIMAP_FOREGROUND);
      expect(trimap[y * width + 15]).toBe(TRIMAP_BACKGROUND);
    }
  });

  it('returns null when nothing changes, for a zero radius and for a dab off the image', () => {
    const trimap = Uint8Array.from(base);
    expect(paintTrimap(trimap, phi, width, height, 12, 12, 0, 'unknown')).toBeNull();
    expect(paintTrimap(trimap, phi, width, height, -50, -50, 3, 'unknown')).toBeNull();
    expect(paintTrimap(trimap, phi, width, height, 3, 12, 2, 'restore')).toBeNull(); // already definite foreground
    expect(Array.from(trimap)).toEqual(Array.from(base));
  });

  it('clips at the image border without writing outside', () => {
    const trimap = Uint8Array.from(base);
    const dirty = paintTrimap(trimap, phi, width, height, 0, 0, 5, 'unknown');
    expect(dirty).toEqual({ x0: 0, y0: 0, x1: 5, y1: 5 });
  });
});

describe('paintTrimap refuses an invalid radius before it writes (PEWORK-367)', () => {
  // 3x3, left column definite foreground, the rest definite background: nothing is Unknown yet.
  const W = 3;
  const H = 3;
  const phi3 = Float32Array.from([-3, 3, 3, -3, 3, 3, -3, 3, 3]);
  const fresh = () => buildTrimap(phi3, W, H, 0.5);
  const allUnknown = () => new Uint8Array(W * H).fill(TRIMAP_UNKNOWN);
  const centre = 1.5;

  it('control: a one-pixel brush (radius 0.6) at the middle paints only the middle cell', () => {
    const trimap = fresh();
    const dirty = paintTrimap(trimap, phi3, W, H, centre, centre, 0.6, 'unknown');
    expect(dirty).toEqual({ x0: 1, y0: 1, x1: 2, y1: 2 });
    expect(trimap.filter((v) => v === TRIMAP_UNKNOWN)).toHaveLength(1);
    expect(trimap[1 * W + 1]).toBe(TRIMAP_UNKNOWN);
  });

  it('control: a genuinely large finite brush clips to the raster and covers it, with the exact bounds', () => {
    for (const radius of [100, 1e6, 1e200]) {
      const trimap = fresh();
      const dirty = paintTrimap(trimap, phi3, W, H, centre, centre, radius, 'unknown');
      expect(dirty, String(radius)).toEqual({ x0: 0, y0: 0, x1: W, y1: H });
      expect(Array.from(trimap), String(radius)).toEqual(new Array(W * H).fill(TRIMAP_UNKNOWN));
    }
  });

  // Refused before this change as well: kept as CONTROLS so the retained null refusal cannot regress.
  it.each([
    ['-Infinity', -Infinity],
    ['NaN', NaN],
    ['negative', -2],
    ['zero', 0],
    ['negative zero', -0],
  ])('control (refused before this change too): radius %s writes nothing in either mode', (_name, radius) => {
    for (const mode of ['unknown', 'restore'] as const) {
      const trimap = mode === 'unknown' ? fresh() : allUnknown();
      const before = Uint8Array.from(trimap);
      expect(paintTrimap(trimap, phi3, W, H, centre, centre, radius, mode), `${mode} ${_name}`).toBeNull();
      expect(Array.from(trimap), `${mode} ${_name}`).toEqual(Array.from(before)); // byte-exact
    }
  });

  // THE DEFECT: this value passed `radius > 0`, clipped the box to the raster and repainted every cell.
  it('defect: radius Infinity writes nothing in either mode and reports no bounds', () => {
    for (const mode of ['unknown', 'restore'] as const) {
      const trimap = mode === 'unknown' ? fresh() : allUnknown();
      const before = Uint8Array.from(trimap);
      const phiBefore = Float32Array.from(phi3);
      expect(paintTrimap(trimap, phi3, W, H, centre, centre, Infinity, mode), mode).toBeNull();
      expect(Array.from(trimap), mode).toEqual(Array.from(before)); // byte-exact
      expect(Array.from(phi3)).toEqual(Array.from(phiBefore));
    }
  });

  it('an infinite brush used to paint the whole raster: the card probe, pinned as refused', () => {
    const trimap = fresh();
    expect(paintTrimap(trimap, phi3, W, H, centre, centre, Infinity, 'unknown')).toBeNull();
    expect(trimap.some((v) => v === TRIMAP_UNKNOWN)).toBe(false);
  });

  // Coerced into a working radius (string, array) or thrown (bigint) before this change.
  it.each([
    ['a numeric string', '3'],
    ['an array', [3]],
    ['a bigint', 3n],
  ])('defect: a radius that is %s is not a number and is refused without a write', (_name, radius) => {
    const trimap = fresh();
    const before = Uint8Array.from(trimap);
    expect(paintTrimap(trimap, phi3, W, H, centre, centre, radius as unknown as number, 'unknown')).toBeNull();
    expect(Array.from(trimap)).toEqual(Array.from(before));
  });

  // Already refused through NaN / `> 0` before this change.
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an object', {}],
  ])('control (refused before this change too): a radius that is %s writes nothing', (_name, radius) => {
    const trimap = fresh();
    const before = Uint8Array.from(trimap);
    expect(paintTrimap(trimap, phi3, W, H, centre, centre, radius as unknown as number, 'unknown')).toBeNull();
    expect(Array.from(trimap)).toEqual(Array.from(before));
  });

  it('a refused radius does not change what a following valid dab does (no hidden state)', () => {
    const trimap = fresh();
    paintTrimap(trimap, phi3, W, H, centre, centre, Infinity, 'unknown');
    expect(paintTrimap(trimap, phi3, W, H, centre, centre, 0.6, 'unknown')).toEqual({ x0: 1, y0: 1, x1: 2, y1: 2 });
  });

  it('control: the disc is inclusive, so a cell exactly one radius from the centre is painted (a plus of five)', () => {
    const trimap = fresh();
    const dirty = paintTrimap(trimap, phi3, W, H, centre, centre, 1, 'unknown');
    expect(dirty).toEqual({ x0: 0, y0: 0, x1: W, y1: H });
    const unknown = Array.from(trimap, (v, i) => (v === TRIMAP_UNKNOWN ? i : -1)).filter((i) => i >= 0);
    expect(unknown).toEqual([1, 3, 4, 5, 7]); // the corners are sqrt(2) away and stay as they were
  });

  it('control: painting values that are already there is still a no-op with no bounds', () => {
    const trimap = allUnknown();
    expect(paintTrimap(trimap, phi3, W, H, centre, centre, 5, 'unknown')).toBeNull();
    expect(Array.from(trimap)).toEqual(Array.from(allUnknown()));
  });

  // For a NUMBER centre this guard is redundant with the loop bounds (NaN and +-Infinity give empty bounds for a finite
  // radius; a 1,024-case differential found no difference without it). For a NON-number centre it is load-bearing:
  // without it a null centre paints at x = 0 and a bigint throws. Both are pinned below.
  it('a non-finite centre is still refused (unchanged behaviour)', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      const trimap = fresh();
      expect(paintTrimap(trimap, phi3, W, H, bad, centre, 1, 'unknown')).toBeNull();
      expect(paintTrimap(trimap, phi3, W, H, centre, bad, 1, 'unknown')).toBeNull();
      expect(Array.from(trimap)).toEqual(Array.from(fresh()));
    }
  });

  it('control: a centre that is not a number is refused without a write (null used to paint at x = 0 without the guard)', () => {
    for (const bad of [null, 1n, '1.5', [1.5], {}]) {
      for (const axis of ['x', 'y'] as const) {
        const trimap = fresh();
        const cx = (axis === 'x' ? bad : centre) as unknown as number;
        const cy = (axis === 'y' ? bad : centre) as unknown as number;
        expect(paintTrimap(trimap, phi3, W, H, cx, cy, 0.6, 'unknown'), `${String(bad)} on ${axis}`).toBeNull();
        expect(Array.from(trimap), `${String(bad)} on ${axis}`).toEqual(Array.from(fresh()));
      }
    }
  });

  it('a buffer whose shape is wrong still throws before the radius is looked at (shape checks retained)', () => {
    expect(() => paintTrimap(new Uint8Array(8), phi3, W, H, centre, centre, Infinity, 'unknown')).toThrow(RangeError);
    expect(() => paintTrimap(fresh(), new Float32Array(8), W, H, centre, centre, Infinity, 'unknown')).toThrow(
      RangeError
    );
  });
});

describe('trimap into the matting solver', () => {
  it('a soft-edged disc is recovered from its own coarse selection', () => {
    const width = 48;
    const height = 48;
    const truth = new Float32Array(width * height);
    const rgb = new Float32Array(width * height * 3);
    const fg = [0.8, 0.65, 0.2];
    const bg = [0.1, 0.45, 0.9];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const d = Math.hypot(x + 0.5 - 24, y + 0.5 - 24);
        const alpha = Math.min(1, Math.max(0, (14 - d) / 4));
        truth[y * width + x] = alpha;
        for (let c = 0; c < 3; c++) rgb[(y * width + x) * 3 + c] = alpha * fg[c] + (1 - alpha) * bg[c];
      }
    }
    const coarse = truth.map((a) => (a >= 0.5 ? 1 : 0));
    const phi = signedDistanceField(coarse, width, height);
    const trimap = buildTrimap(phi, width, height, 4);
    const result = solveMatting({ width, height, rgb, trimap }, { tolerance: 1e-7, maxIterations: 2000 });
    expect(result.status).toBe('converged');
    let sum = 0;
    let count = 0;
    for (let i = 0; i < trimap.length; i++) {
      if (trimap[i] !== TRIMAP_UNKNOWN) continue;
      sum += ((result.alpha as Float32Array)[i] - truth[i]) ** 2;
      count++;
    }
    expect(count).toBeGreaterThan(100);
    expect(sum / count).toBeLessThan(0.0025);
  });
});
