// Imported from Drive candidate PEWORK-52 v6 (Drive id 1mXXlXzfrOL0SW5lSls7ZD3pd4UvAtWFr). v6 differs from v5 only by this file's
// added image-level semantics tests; sources are identical to v5. Lattice vs pixel-centre convention differs from liquify-field.ts.
import { describe, expect, it, vi } from 'vitest';

import type { Point } from '../../contexts/general-types.ts';
import {
  LIQUIFY_JACOBIAN_EPSILON,
  LIQUIFY_MAX_PUSH_STRENGTH,
  LIQUIFY_MAX_PUSH_SUBSTEPS,
  LIQUIFY_MAX_PUSH_WORK_PIXELS,
  LIQUIFY_MAX_RADIAL_RATE,
  LIQUIFY_PUSH_CFL,
  LIQUIFY_MAX_RADIUS,
  LiquifyPushBudgetError,
  applyLiquifyDab,
  jacobianDeterminant,
  liquifyWeight,
  type LiquifyDab,
  minJacobianDeterminant,
  planLiquifyPush,
} from '../liquify-brush.ts';
import { FreezeMask, SparseDisplacementField } from '../liquify-tiled-field.ts';

function read(field: SparseDisplacementField, ix: number, iy: number): [number, number] {
  const out: [number, number] = [0, 0];
  field.getInto(ix, iy, out);
  return out;
}

function sameTiles(a: SparseDisplacementField, b: SparseDisplacementField): boolean {
  const left = a.exportTiles();
  const right = b.exportTiles();
  if (left.size !== right.size) return false;
  for (const [key, tile] of left) {
    const other = right.get(key);
    if (!other || tile.some((value, index) => value !== other[index])) return false;
  }
  return true;
}

/** Small deterministic generator so the stress test is reproducible. */
function lcg(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('liquifyWeight', () => {
  it('is 1 at the center, 0 at and beyond the rim, and higher density reaches further out', () => {
    expect(liquifyWeight(0)).toBe(1);
    expect(liquifyWeight(1)).toBe(0);
    expect(liquifyWeight(1.5)).toBe(0);
    expect(liquifyWeight(0.5, 1)).toBeCloseTo(0.75 ** 3, 12);
    expect(liquifyWeight(0.5, 0)).toBeCloseTo(0.75 ** 4, 12);
    expect(liquifyWeight(0.5)).toBe(liquifyWeight(0.5, 1));
    // Photoshop: raising Brush Density makes the effect reach further toward the edge.
    expect(liquifyWeight(0.7, 0.8)).toBeGreaterThan(liquifyWeight(0.7, 0.2));
  });

  it('has vanishing value, slope and curvature at the rim (C2)', () => {
    const h = 1e-3;
    const w = (xi: number): number => liquifyWeight(xi, 0.3);
    const value = w(1 - h);
    const slope = (w(1 - h) - w(1 - 2 * h)) / h;
    const curvature = (w(1 - h) - 2 * w(1 - 2 * h) + w(1 - 3 * h)) / (h * h);
    expect(value).toBeLessThan(1e-8);
    expect(Math.abs(slope)).toBeLessThan(1e-4);
    expect(Math.abs(curvature)).toBeLessThan(1e-1);
  });
});

describe('applyLiquifyDab validation and footprint', () => {
  it('rejects non-positive radii and non-finite centers', () => {
    const field = new SparseDisplacementField();
    const base = { center: { x: 0, y: 0 }, previousCenter: { x: 0, y: 0 }, strength: 1 };
    expect(() => applyLiquifyDab(field, { mode: 'push', radius: 0, ...base })).toThrow(RangeError);
    expect(() => applyLiquifyDab(field, { mode: 'push', radius: 10, ...base, center: { x: NaN, y: 0 } })).toThrow(
      RangeError
    );
  });

  it('rejects non-finite per-mode values, oversized radii and invalid bounds', () => {
    const field = new SparseDisplacementField();
    const center = { x: 50, y: 50 };
    expect(() =>
      applyLiquifyDab(field, { mode: 'push', center, previousCenter: { x: 0, y: 0 }, radius: 20, strength: NaN })
    ).toThrow(RangeError);
    expect(() =>
      applyLiquifyDab(field, { mode: 'push', center, previousCenter: { x: Infinity, y: 0 }, radius: 20, strength: 1 })
    ).toThrow(RangeError);
    expect(() => applyLiquifyDab(field, { mode: 'twirl_cw', center, radius: 20, radians: NaN })).toThrow(RangeError);
    expect(() => applyLiquifyDab(field, { mode: 'bloat', center, radius: 20, rate: Infinity })).toThrow(RangeError);
    expect(() => applyLiquifyDab(field, { mode: 'reconstruct', center, radius: 20, rate: NaN })).toThrow(RangeError);
    expect(() =>
      applyLiquifyDab(field, { mode: 'freeze', center, radius: 20, strength: NaN }, { freeze: new FreezeMask() })
    ).toThrow(RangeError);
    expect(() => applyLiquifyDab(field, { mode: 'smooth', center, radius: 20, rate: 1, density: NaN })).toThrow(
      RangeError
    );
    expect(() => applyLiquifyDab(field, { mode: 'smooth', center, radius: LIQUIFY_MAX_RADIUS + 1, rate: 1 })).toThrow(
      RangeError
    );
    expect(() =>
      applyLiquifyDab(field, { mode: 'smooth', center, radius: 20, rate: 1 }, { bounds: { width: -1, height: 10 } })
    ).toThrow(RangeError);
    expect(field.tileCount).toBe(0);
  });

  it('never writes outside its disk and honors document bounds', () => {
    const field = new SparseDisplacementField();
    applyLiquifyDab(
      field,
      { mode: 'twirl_cw', center: { x: 10, y: 10 }, radius: 30, radians: 0.5 },
      { bounds: { width: 20, height: 20 } }
    );
    for (let y = -40; y < 60; y++) {
      for (let x = -40; x < 60; x++) {
        const [ux, uy] = read(field, x, y);
        const outsideDisk = Math.hypot(x - 10, y - 10) >= 30;
        const outsideBounds = x < 0 || y < 0 || x >= 20 || y >= 20;
        if (outsideDisk || outsideBounds) expect([ux, uy]).toEqual([0, 0]);
      }
    }
    expect(field.maxMagnitude()).toBeGreaterThan(0);
  });
});

describe('document bounds', () => {
  it('gives the same result inside the document as an unbounded dab, even when lookups cross the edge', () => {
    const bounds = { width: 60, height: 60 };
    const dabs: LiquifyDab[] = [
      { mode: 'twirl_cw', center: { x: 5, y: 30 }, radius: 40, radians: 0.4 },
      { mode: 'pucker', center: { x: 55, y: 5 }, radius: 40, rate: 0.3 },
      { mode: 'bloat', center: { x: 2, y: 2 }, radius: 30, rate: 0.3 },
      { mode: 'push', center: { x: 20, y: 30 }, previousCenter: { x: 0, y: 30 }, radius: 40, strength: 0.5 },
    ];
    for (const dab of dabs) {
      const bounded = new SparseDisplacementField();
      const unbounded = new SparseDisplacementField();
      // A smooth non-zero field everywhere, including outside the document: a window that is
      // clamped at the document edge would read the wrong values for lookups that cross it.
      for (let y = -90; y < 150; y++) {
        for (let x = -90; x < 150; x++) {
          const ux = 2 * Math.sin(x / 17);
          const uy = 1.5 * Math.cos(y / 13);
          bounded.set(x, y, ux, uy);
          unbounded.set(x, y, ux, uy);
        }
      }
      applyLiquifyDab(bounded, dab, { bounds });
      applyLiquifyDab(unbounded, dab);
      for (let y = 0; y < bounds.height; y++) {
        for (let x = 0; x < bounds.width; x++) {
          const a = read(bounded, x, y);
          const b = read(unbounded, x, y);
          expect(a[0]).toBe(b[0]);
          expect(a[1]).toBe(b[1]);
        }
      }
    }
  });
});

describe('lookups beyond the brush disk', () => {
  it('keeps every kernel lookup inside the brush disk for all densities (the window margin relies on it)', () => {
    // One assertion per kernel on the running maximum: 840,000 expect() calls used to take
    // several seconds and could hit the test timeout on a loaded machine.
    let largestPushReach = 0;
    let largestRadialReach = 0;
    for (let density = 0; density <= 1.0001; density += 0.05) {
      for (let i = 0; i < 20000; i++) {
        const xi = i / 20000;
        const w = liquifyWeight(xi, density);
        largestPushReach = Math.max(largestPushReach, xi + LIQUIFY_PUSH_CFL * w);
        largestRadialReach = Math.max(largestRadialReach, xi * (1 + LIQUIFY_MAX_RADIAL_RATE * w));
      }
    }
    expect(largestPushReach).toBeLessThan(1);
    expect(largestRadialReach).toBeLessThan(1);
  });

  it('push and pucker read the real field where x_mid lands outside the disk (brute-force reference)', () => {
    const prefill = (): SparseDisplacementField => {
      const field = new SparseDisplacementField();
      for (let y = 0; y < 220; y++) {
        for (let x = 0; x < 220; x++) field.set(x, y, 2 * Math.sin(x / 17), 1.5 * Math.cos(y / 13));
      }
      return field;
    };
    const center = { x: 110, y: 110 };
    const cases: Array<{ dab: LiquifyDab; beta: (dx: number, dy: number, w: number) => [number, number] }> = [
      {
        dab: { mode: 'push', center, previousCenter: { x: 90, y: 110 }, radius: 60, strength: 0.5 },
        beta: (_dx, _dy, w) => [-w * 10, 0],
      },
      {
        dab: { mode: 'pucker', center, radius: 60, rate: 0.3 },
        beta: (dx, dy, w) => [0.3 * w * dx, 0.3 * w * dy],
      },
    ];
    for (const { dab, beta } of cases) {
      const reference = prefill();
      const field = prefill();
      applyLiquifyDab(field, dab);
      let checked = 0;
      for (let y = 50; y <= 170; y++) {
        for (let x = 50; x <= 170; x++) {
          const dx = x - center.x;
          const dy = y - center.y;
          const xi = Math.hypot(dx, dy) / 60;
          if (xi >= 1) continue;
          const [bx, by] = beta(dx, dy, liquifyWeight(xi));
          const expected: [number, number] = [0, 0];
          reference.sampleBicubic(x + bx, y + by, expected);
          const [ux, uy] = read(field, x, y);
          expect(ux).toBeCloseTo(bx + expected[0], 4);
          expect(uy).toBeCloseTo(by + expected[1], 4);
          checked++;
        }
      }
      expect(checked).toBeGreaterThan(10000);
    }
  });
});

describe('rendered semantics (image level)', () => {
  // A tiny reference renderer: out(x) = bilinear sample of the source at x + U(x), edges clamped.
  // These tests check what the field does to actual pixels, independent of the formulas in the
  // kernels, so a reversed sign cannot pass by being consistently reversed everywhere.
  const SIZE = 200;
  const blob = (cx: number, cy: number, sigma: number): Float32Array => {
    const image = new Float32Array(SIZE * SIZE);
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        image[y * SIZE + x] = Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * sigma * sigma));
      }
    }
    return image;
  };
  const sampleBilinear = (image: Float32Array, px: number, py: number): number => {
    const x = Math.min(SIZE - 1, Math.max(0, px));
    const y = Math.min(SIZE - 1, Math.max(0, py));
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const x1 = Math.min(SIZE - 1, x0 + 1);
    const y1 = Math.min(SIZE - 1, y0 + 1);
    const fx = x - x0;
    const fy = y - y0;
    return (
      (image[y0 * SIZE + x0] * (1 - fx) + image[y0 * SIZE + x1] * fx) * (1 - fy) +
      (image[y1 * SIZE + x0] * (1 - fx) + image[y1 * SIZE + x1] * fx) * fy
    );
  };
  const render = (image: Float32Array, field: SparseDisplacementField): Float32Array => {
    const out = new Float32Array(SIZE * SIZE);
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const [ux, uy] = read(field, x, y);
        out[y * SIZE + x] = sampleBilinear(image, x + ux, y + uy);
      }
    }
    return out;
  };
  const measure = (image: Float32Array): { x: number; y: number; peak: number } => {
    let mass = 0;
    let sumX = 0;
    let sumY = 0;
    let peak = 0;
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const value = image[y * SIZE + x];
        mass += value;
        sumX += value * x;
        sumY += value * y;
        peak = Math.max(peak, value);
      }
    }
    return { x: sumX / mass, y: sumY / mass, peak };
  };

  it('an empty field renders the source bit-identically', () => {
    const source = blob(100, 100, 7);
    const out = render(source, new SparseDisplacementField());
    expect(out.every((value, index) => value === source[index])).toBe(true);
  });

  it('push drags content in the direction of the stroke and does not drift sideways', () => {
    const field = new SparseDisplacementField();
    for (let k = 1; k <= 20; k++) {
      applyLiquifyDab(field, {
        mode: 'push',
        center: { x: 50 + k * 2, y: 100 },
        previousCenter: { x: 50 + (k - 1) * 2, y: 100 },
        radius: 40,
        strength: 1,
      });
    }
    const moved = measure(render(blob(60, 100, 5), field));
    expect(moved.x).toBeGreaterThan(80); // measured 89.6; a reversed push would land near 30
    expect(moved.x).toBeLessThan(100);
    expect(Math.abs(moved.y - 100)).toBeLessThan(0.5);
    expect(moved.peak).toBeGreaterThan(0.9);
  });

  it("twirl_cw rotates content clockwise on screen (3 o'clock toward 6 o'clock) and ccw the opposite way", () => {
    for (const mode of ['twirl_cw', 'twirl_ccw'] as const) {
      const field = new SparseDisplacementField();
      for (let k = 0; k < 16; k++) {
        applyLiquifyDab(field, { mode, center: { x: 100, y: 100 }, radius: 60, radians: 0.05 });
      }
      const moved = measure(render(blob(130, 100, 4), field));
      // Screen y grows downward, so clockwise from 3 o'clock means y increases (measured 109.5).
      if (mode === 'twirl_cw') expect(moved.y).toBeGreaterThan(105);
      else expect(moved.y).toBeLessThan(95);
      expect(moved.x).toBeLessThan(130);
      expect(Math.abs(Math.hypot(moved.x - 100, moved.y - 100) - 30)).toBeLessThan(1);
    }
  });

  it('pucker pulls content toward the brush center and bloat pushes it away', () => {
    for (const mode of ['pucker', 'bloat'] as const) {
      const field = new SparseDisplacementField();
      for (let k = 0; k < 10; k++) {
        applyLiquifyDab(field, { mode, center: { x: 100, y: 100 }, radius: 60, rate: 0.1 });
      }
      const moved = measure(render(blob(130, 100, 4), field));
      if (mode === 'pucker')
        expect(moved.x).toBeLessThan(125); // measured 118.5
      else expect(moved.x).toBeGreaterThan(133); // measured 138.9
      expect(Math.abs(moved.y - 100)).toBeLessThan(0.5);
    }
  });

  it('one resample of the source keeps detail that resampling per dab destroys (no generational blur)', () => {
    const source = blob(60, 100, 3);
    const field = new SparseDisplacementField();
    let generational = source;
    for (let k = 1; k <= 30; k++) {
      const dab = {
        mode: 'push',
        center: { x: 50 + k * 1.3, y: 100 },
        previousCenter: { x: 50 + (k - 1) * 1.3, y: 100 },
        radius: 40,
        strength: 1,
      } as const;
      applyLiquifyDab(field, dab);
      const single = new SparseDisplacementField();
      applyLiquifyDab(single, dab);
      generational = render(generational, single);
    }
    const once = measure(render(source, field));
    const repeated = measure(generational);
    // Measured peaks: 0.950 single-pass, 0.768 generational (source peak is 1). Same destination.
    // PEWORK-295: this assertion failed ONCE in a mirror gate with `0.7681950330734253`, which is bit-for-bit
    // the generational peak, not a perturbed single pass (0.9503...). It never reproduced (20 runs under load
    // average 31, 80 in-process repeats, the v5 source). The messages carry both peaks so a recurrence says
    // whether the single pass really collapsed to the generational image (a state leak) or not.
    const peaks = `single-pass peak ${once.peak}, generational peak ${repeated.peak}`;
    expect(once.peak, peaks).toBeGreaterThan(0.9);
    expect(repeated.peak, peaks).toBeLessThan(0.85);
    expect(Math.abs(once.x - repeated.x), peaks).toBeLessThan(2);
  });

  it('is deterministic: the same stroke twice in one process gives bit-identical displacement fields and images', () => {
    const stroke = () => {
      const field = new SparseDisplacementField();
      for (let k = 1; k <= 30; k++) {
        applyLiquifyDab(field, {
          mode: 'push',
          center: { x: 50 + k * 1.3, y: 100 },
          previousCenter: { x: 50 + (k - 1) * 1.3, y: 100 },
          radius: 40,
          strength: 1,
        });
      }
      return { field, image: render(blob(60, 100, 3), field) };
    };
    const first = stroke();
    const second = stroke();
    expect(sameTiles(first.field, second.field)).toBe(true);
    expect(first.field.tileCount).toBeGreaterThan(0);
    expect(second.image.every((value, index) => Object.is(value, first.image[index]))).toBe(true);
    // And the other order of work gives the same answer: a stroke after unrelated dabs on another field.
    const other = new SparseDisplacementField();
    applyLiquifyDab(other, { mode: 'twirl_cw', center: { x: 100, y: 100 }, radius: 60, radians: 0.05 });
    const third = stroke();
    expect(sameTiles(first.field, third.field)).toBe(true);
  });

  it('push then reconstruct to an empty field renders the source bit-identically', () => {
    const source = blob(100, 100, 7);
    const field = new SparseDisplacementField();
    for (let k = 1; k <= 30; k++) {
      applyLiquifyDab(field, {
        mode: 'push',
        center: { x: 80 + k * 1.5, y: 100 },
        previousCenter: { x: 80 + (k - 1) * 1.5, y: 100 },
        radius: 30,
        strength: 1,
      });
    }
    expect(measure(render(source, field)).x).toBeGreaterThan(110);
    let dabs = 0;
    while (field.tileCount > 0 && dabs < 100) {
      applyLiquifyDab(field, { mode: 'reconstruct', center: { x: 105, y: 100 }, radius: 90, rate: 0.5 });
      dabs++;
    }
    expect(field.tileCount).toBe(0);
    expect(render(source, field).every((value, index) => value === source[index])).toBe(true);
  });
});

describe('interpolation option', () => {
  it('bilinear matches a bilinear brute-force reference and differs from the bicubic default', () => {
    const prefill = (): SparseDisplacementField => {
      const field = new SparseDisplacementField();
      for (let y = 0; y < 220; y++) {
        for (let x = 0; x < 220; x++) field.set(x, y, 2 * Math.sin(x / 17), 1.5 * Math.cos(y / 13));
      }
      return field;
    };
    const dab: LiquifyDab = { mode: 'pucker', center: { x: 110, y: 110 }, radius: 60, rate: 0.3 };
    const reference = prefill();
    const bilinear = prefill();
    const bicubic = prefill();
    applyLiquifyDab(bilinear, dab, { interpolation: 'bilinear' });
    applyLiquifyDab(bicubic, dab);
    let largestDifference = 0;
    for (let y = 50; y <= 170; y++) {
      for (let x = 50; x <= 170; x++) {
        const dx = x - 110;
        const dy = y - 110;
        const xi = Math.hypot(dx, dy) / 60;
        if (xi >= 1) continue;
        const w = liquifyWeight(xi);
        const expected: [number, number] = [0, 0];
        reference.sampleBilinear(x + 0.3 * w * dx, y + 0.3 * w * dy, expected);
        const [ux, uy] = read(bilinear, x, y);
        expect(ux).toBeCloseTo(0.3 * w * dx + expected[0], 4);
        expect(uy).toBeCloseTo(0.3 * w * dy + expected[1], 4);
        largestDifference = Math.max(largestDifference, Math.abs(ux - read(bicubic, x, y)[0]));
      }
    }
    expect(largestDifference).toBeGreaterThan(1e-5);
  });
});

describe('guard that blocks the whole dab', () => {
  it('returns the field bit-identical when damping is 0, including tiny values that reconstruct would snap', () => {
    // A field that already folds (det = 1 - 1.6 < 0), so any dab touching it is held to "no worse".
    const field = new SparseDisplacementField();
    for (let y = 40; y <= 60; y++) for (let x = 40; x <= 60; x++) field.set(x, y, -1.6 * (x - 50), 0);
    field.set(52, 70, 0.0015, 0); // below the snap epsilon
    const before = field.exportTiles();
    const result = applyLiquifyDab(field, { mode: 'reconstruct', center: { x: 52, y: 62 }, radius: 20, rate: 0.5 });
    expect(result.damping).toBe(0);
    expect(read(field, 52, 70)[0]).toBeCloseTo(0.0015, 6);
    const after = field.exportTiles();
    expect(after.size).toBe(before.size);
    // `===`, not toEqual: the test field contains -0, and -0 === 0 is the right notion of unchanged.
    for (const [key, tile] of before) {
      const other = after.get(key)!;
      expect(tile.every((value, index) => value === other[index])).toBe(true);
    }
  });
});

describe('push', () => {
  it('moves content with the stroke: a single dab leaves U = -strength * step at the center', () => {
    const field = new SparseDisplacementField();
    applyLiquifyDab(field, {
      mode: 'push',
      center: { x: 110, y: 100 },
      previousCenter: { x: 100, y: 100 },
      radius: 100,
      strength: 0.5,
    });
    const [ux, uy] = read(field, 110, 100);
    expect(ux).toBeCloseTo(-5, 5);
    expect(uy).toBeCloseTo(0, 5);
  });

  it('caps strength so that strength 1 and the cap produce identical fields', () => {
    const run = (strength: number): SparseDisplacementField => {
      const field = new SparseDisplacementField();
      applyLiquifyDab(field, {
        mode: 'push',
        center: { x: 150, y: 80 },
        previousCenter: { x: 100, y: 80 },
        radius: 60,
        strength,
      });
      return field;
    };
    expect(sameTiles(run(1), run(LIQUIFY_MAX_PUSH_STRENGTH))).toBe(true);
    expect(sameTiles(run(5), run(LIQUIFY_MAX_PUSH_STRENGTH))).toBe(true);
  });

  it('composes backward: a second stroke advects the first stroke instead of subtracting from it', () => {
    const field = new SparseDisplacementField();
    // Move the content under (150, 100) away by 40 px to the right, then push the region at
    // (190, 100) downward. The pixel at (190, 100) now shows content that started near x = 150, and
    // the second stroke must carry that displacement along (U_x stays about -40, not -40 + 0).
    applyLiquifyDab(field, {
      mode: 'push',
      center: { x: 190, y: 100 },
      previousCenter: { x: 150, y: 100 },
      radius: 80,
      strength: 0.9,
    });
    const before = read(field, 190, 100);
    applyLiquifyDab(field, {
      mode: 'push',
      center: { x: 190, y: 110 },
      previousCenter: { x: 190, y: 100 },
      radius: 80,
      strength: 0.9,
    });
    const after = read(field, 190, 110);
    expect(after[1]).toBeCloseTo(-9, 0);
    expect(after[0]).toBeCloseTo(before[0], 0);
  });
});

describe('twirl, pucker, bloat', () => {
  it('twirl_cw looks up above-right of a pixel to its right (screen y down) and ccw mirrors it', () => {
    const cw = new SparseDisplacementField();
    const ccw = new SparseDisplacementField();
    for (const [field, mode] of [
      [cw, 'twirl_cw'],
      [ccw, 'twirl_ccw'],
    ] as const) {
      applyLiquifyDab(field, { mode, center: { x: 100, y: 100 }, radius: 60, radians: 0.2 });
    }
    expect(read(cw, 130, 100)[1]).toBeLessThan(0);
    expect(read(ccw, 130, 100)[1]).toBeGreaterThan(0);
    expect(read(cw, 130, 100)[1]).toBeCloseTo(-read(ccw, 130, 100)[1], 5);
  });

  it('keeps the source radius to rounding error for one twirl dab (exact SO(2))', () => {
    const field = new SparseDisplacementField();
    applyLiquifyDab(field, { mode: 'twirl_cw', center: { x: 100, y: 100 }, radius: 80, radians: 1.2 });
    for (let y = 30; y <= 170; y += 7) {
      for (let x = 30; x <= 170; x += 7) {
        const radius = Math.hypot(x - 100, y - 100);
        if (radius >= 80) continue;
        const [ux, uy] = read(field, x, y);
        expect(Math.hypot(x + ux - 100, y + uy - 100)).toBeCloseTo(radius, 3);
      }
    }
  });

  it('pucker looks outward and bloat looks inward, and both cap the per-dab rate', () => {
    const pucker = new SparseDisplacementField();
    const bloat = new SparseDisplacementField();
    applyLiquifyDab(pucker, { mode: 'pucker', center: { x: 100, y: 100 }, radius: 60, rate: 0.3 });
    applyLiquifyDab(bloat, { mode: 'bloat', center: { x: 100, y: 100 }, radius: 60, rate: 0.3 });
    expect(read(pucker, 120, 100)[0]).toBeGreaterThan(0);
    expect(read(bloat, 120, 100)[0]).toBeLessThan(0);

    const capped = new SparseDisplacementField();
    const huge = new SparseDisplacementField();
    applyLiquifyDab(capped, { mode: 'bloat', center: { x: 100, y: 100 }, radius: 60, rate: 0.35 });
    applyLiquifyDab(huge, { mode: 'bloat', center: { x: 100, y: 100 }, radius: 60, rate: 9 });
    expect(sameTiles(capped, huge)).toBe(true);
  });
});

describe('freeze mask', () => {
  it('freeze and thaw dabs never touch pixels outside the document bounds', () => {
    const freeze = new FreezeMask();
    const field = new SparseDisplacementField();
    const bounds = { width: 20, height: 20 };
    for (let k = 0; k < 6; k++) {
      applyLiquifyDab(field, { mode: 'freeze', center: { x: 5, y: 5 }, radius: 30, strength: 1 }, { freeze, bounds });
    }
    expect(freeze.get(5, 5)).toBe(1);
    for (let y = -40; y < 60; y++) {
      for (let x = -40; x < 60; x++) {
        if (x < 0 || y < 0 || x >= 20 || y >= 20) expect(freeze.get(x, y)).toBe(0);
      }
    }
    for (let k = 0; k < 6; k++) {
      applyLiquifyDab(field, { mode: 'thaw', center: { x: 5, y: 5 }, radius: 30, strength: 1 }, { freeze, bounds });
    }
    expect(freeze.get(5, 5)).toBe(0);
  });

  it('requires a mask for freeze and thaw dabs', () => {
    const field = new SparseDisplacementField();
    expect(() => applyLiquifyDab(field, { mode: 'freeze', center: { x: 5, y: 5 }, radius: 10, strength: 1 })).toThrow(
      /FreezeMask/
    );
  });

  it('locks U bit-exactly where F = 1 and unfreezes after a thaw', () => {
    const field = new SparseDisplacementField();
    const freeze = new FreezeMask();
    const push = {
      mode: 'push',
      center: { x: 110, y: 100 },
      previousCenter: { x: 100, y: 100 },
      radius: 60,
      strength: 0.9,
    } as const;
    for (let y = 20; y < 180; y++) for (let x = 20; x < 200; x++) freeze.adjust(x, y, 1);
    expect(freeze.get(100, 100)).toBe(1);
    applyLiquifyDab(field, push, { freeze });
    expect(field.tileCount).toBe(0);

    for (let y = 20; y < 180; y++) for (let x = 20; x < 200; x++) freeze.adjust(x, y, -1);
    expect(freeze.get(100, 100)).toBe(0);
    applyLiquifyDab(field, push, { freeze });
    expect(read(field, 110, 100)[0]).toBeCloseTo(-9, 4);
  });

  it('scales the displacement by (1 - F) for a partial freeze', () => {
    const field = new SparseDisplacementField();
    const freeze = new FreezeMask();
    for (let y = 20; y < 180; y++) for (let x = 20; x < 200; x++) freeze.adjust(x, y, 0.5);
    const locked = freeze.get(110, 100);
    applyLiquifyDab(
      field,
      {
        mode: 'push',
        center: { x: 110, y: 100 },
        previousCenter: { x: 100, y: 100 },
        radius: 60,
        strength: 0.5,
      },
      { freeze }
    );
    expect(read(field, 110, 100)[0]).toBeCloseTo(-5 * (1 - locked), 4);
  });
});

describe('reconstruct and smooth', () => {
  it('decays displacement toward zero without touching frozen pixels', () => {
    const field = new SparseDisplacementField();
    const freeze = new FreezeMask();
    field.set(50, 50, 8, 0);
    field.set(52, 50, 8, 0);
    freeze.adjust(52, 50, 1);
    applyLiquifyDab(field, { mode: 'reconstruct', center: { x: 50, y: 50 }, radius: 20, rate: 0.5 }, { freeze });
    expect(read(field, 50, 50)[0]).toBeCloseTo(4, 4);
    expect(read(field, 52, 50)[0]).toBe(8);
  });

  it('keeps the Jacobian floor when reconstruct scales a large field by a position-dependent factor', () => {
    // Without the guard this sequence drives det(I + grad U) to about -0.3 (measured).
    const field = new SparseDisplacementField();
    for (let k = 1; k <= 30; k++) {
      applyLiquifyDab(field, {
        mode: 'push',
        center: { x: 150 + k * 2, y: 150 },
        previousCenter: { x: 150 + (k - 1) * 2, y: 150 },
        radius: 60,
        strength: 0.9,
      });
    }
    let worst = Infinity;
    for (let k = 0; k < 12; k++) {
      applyLiquifyDab(field, { mode: 'reconstruct', center: { x: 190 + k * 3, y: 150 }, radius: 60, rate: 1 });
      worst = Math.min(worst, minJacobianDeterminant(field, 60, 60, 220, 180));
    }
    expect(worst).toBeGreaterThanOrEqual(LIQUIFY_JACOBIAN_EPSILON - 1e-6);
  });

  it('smooth relaxes a spike toward its neighborhood average', () => {
    const field = new SparseDisplacementField();
    field.set(50, 50, 10, 0);
    applyLiquifyDab(field, { mode: 'smooth', center: { x: 50, y: 50 }, radius: 20, rate: 1 });
    expect(read(field, 50, 50)[0]).toBeLessThan(10);
    expect(read(field, 51, 50)[0]).toBeGreaterThan(0);
  });
});

describe('acceptance gates', () => {
  it('gate 1 (field half): push 80 px then reconstruct returns to exactly zero and frees every tile', () => {
    const field = new SparseDisplacementField();
    for (let k = 1; k <= 50; k++) {
      applyLiquifyDab(field, {
        mode: 'push',
        center: { x: 100 + k * 1.6, y: 100 },
        previousCenter: { x: 100 + (k - 1) * 1.6, y: 100 },
        radius: 50,
        strength: 1,
      });
    }
    expect(field.maxMagnitude()).toBeGreaterThan(60);
    // The reconstruct brush must cover the whole push footprint with real weight; a brush that
    // only just reaches the rim leaves a residue that decays very slowly there.
    let dabs = 0;
    while (field.tileCount > 0 && dabs < 100) {
      applyLiquifyDab(field, { mode: 'reconstruct', center: { x: 140, y: 100 }, radius: 180, rate: 0.5 });
      dabs++;
    }
    expect(field.tileCount).toBe(0);
    expect(field.maxMagnitude()).toBe(0);
    expect(dabs).toBeLessThan(100);
  });

  it('gate 2: a 300 px strength-1 flick with a 100 px brush keeps det(I + grad U) >= 0.05 and still moves content', () => {
    const field = new SparseDisplacementField();
    const result = applyLiquifyDab(field, {
      mode: 'push',
      center: { x: 400, y: 300 },
      previousCenter: { x: 100, y: 300 },
      radius: 100,
      strength: 1,
    });
    expect(minJacobianDeterminant(field, 0, 150, 520, 300)).toBeGreaterThanOrEqual(0.05);
    expect(result.damping).toBe(1);
    // Measured -232 with the walking substep centers; a fixed-center push saturates near -74.
    expect(read(field, 400, 300)[0]).toBeLessThan(-200);
  });

  it('gate 3: a 360 degree stationary twirl (R = 100) preserves radius to < 0.15 px and area', () => {
    const field = new SparseDisplacementField();
    const dabs = 72;
    for (let k = 0; k < dabs; k++) {
      applyLiquifyDab(field, {
        mode: 'twirl_cw',
        center: { x: 300, y: 300 },
        radius: 100,
        radians: (2 * Math.PI) / dabs,
      });
    }
    let worst = 0;
    for (let y = 200; y <= 400; y++) {
      for (let x = 200; x <= 400; x++) {
        const radius = Math.hypot(x - 300, y - 300);
        if (radius >= 100) continue;
        const [ux, uy] = read(field, x, y);
        worst = Math.max(worst, Math.abs(Math.hypot(x + ux - 300, y + uy - 300) - radius));
      }
    }
    expect(worst).toBeLessThan(0.15);
    expect(Math.abs(jacobianDeterminant(field, 300, 300) - 1)).toBeLessThan(0.02);
    expect(Math.abs(minJacobianDeterminant(field, 210, 210, 180, 180) - 1)).toBeLessThan(0.05);
  });

  it('keeps the Jacobian floor under a seeded scrub of every displacement mode', () => {
    const random = lcg(20261206);
    const field = new SparseDisplacementField();
    const modes = ['push', 'twirl_cw', 'twirl_ccw', 'pucker', 'bloat', 'smooth', 'reconstruct'] as const;
    let dampedDabs = 0;
    for (let k = 0; k < 120; k++) {
      const center = { x: 60 + random() * 80, y: 60 + random() * 80 };
      const radius = 20 + random() * 20;
      const mode = modes[Math.floor(random() * modes.length)];
      if (mode === 'push') {
        const result = applyLiquifyDab(field, {
          mode,
          center,
          previousCenter: { x: center.x - 20 + random() * 40, y: center.y - 20 + random() * 40 },
          radius,
          strength: 1,
        });
        if (result.damping < 1) dampedDabs++;
      } else if (mode === 'twirl_cw' || mode === 'twirl_ccw') {
        const result = applyLiquifyDab(field, { mode, center, radius, radians: random() * 0.6 });
        if (result.damping < 1) dampedDabs++;
      } else {
        const result = applyLiquifyDab(field, { mode, center, radius, rate: random() });
        if (result.damping < 1) dampedDabs++;
      }
    }
    expect(field.tileCount).toBeGreaterThan(0);
    // The scrub must actually exercise the guard; without it this seed reaches det about 0.003.
    expect(dampedDabs).toBeGreaterThan(0);
    expect(minJacobianDeterminant(field, 10, 10, 180, 180)).toBeGreaterThanOrEqual(LIQUIFY_JACOBIAN_EPSILON - 1e-6);
  });
});

describe('push work budget', () => {
  /** FNV-1a over the sorted tile keys and the raw Float32 bytes, so equal hashes mean equal bytes. */
  function fieldHash(field: SparseDisplacementField): string {
    let hash = 0x811c9dc5;
    const mix = (byte: number): void => {
      hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    };
    const tiles = field.exportTiles();
    const keys = [...tiles.keys()].sort();
    for (const key of keys) {
      for (let i = 0; i < key.length; i++) mix(key.charCodeAt(i));
      const tile = tiles.get(key)!;
      for (const byte of new Uint8Array(tile.buffer, tile.byteOffset, tile.byteLength)) mix(byte);
    }
    return `${keys.length}:${hash.toString(16).padStart(8, '0')}`;
  }

  const strength = 0.9;
  /** Horizontal step whose `length / (0.38 * radius)` is `ratio`, so the plan has `ceil(ratio)` substeps. */
  const stepFor = (ratio: number, radius: number): number => (ratio * LIQUIFY_PUSH_CFL * radius) / strength;
  const pushDab = (from: Point, step: number, radius: number): LiquifyDab & { mode: 'push' } => ({
    mode: 'push',
    center: { x: from.x + step, y: from.y },
    previousCenter: from,
    radius,
    strength,
  });

  function normalStroke(field: SparseDisplacementField): void {
    let previous = { x: 60, y: 80 };
    for (let k = 1; k <= 40; k++) {
      const center = { x: 60 + k * 3, y: 80 + 20 * Math.sin(k / 6) };
      applyLiquifyDab(field, {
        mode: 'push',
        center,
        previousCenter: previous,
        radius: 30,
        strength: 0.6,
        density: 0.7,
      });
      previous = center;
    }
  }

  it('keeps a normal stroke byte-identical to the output recorded before the budget existed', () => {
    const field = new SparseDisplacementField();
    normalStroke(field);
    expect(fieldHash(field)).toBe('1:91fd3091');
  });

  it('plans from the stability rule alone and charges the radius-only window bound per substep', () => {
    expect(planLiquifyPush(pushDab({ x: 0, y: 0 }, 0, 10))).toEqual({ substeps: 0, workPixels: 0 });
    // ceil(2 * 10) + 2 * 4 + 2 = 30 px a side for every center fraction.
    expect(planLiquifyPush(pushDab({ x: 0.3, y: 0 }, stepFor(2.5, 10), 10))).toEqual({ substeps: 3, workPixels: 2700 });
    // Off-canvas or not, the plan is the same.
    expect(planLiquifyPush(pushDab({ x: -1e6, y: -1e6 }, stepFor(2.5, 10), 10))).toEqual({
      substeps: 3,
      workPixels: 2700,
    });
  });

  it('charges a window side that is never smaller than the one runDab really reads, and is reached for every radius', () => {
    // The bound is `ceil(cx + r) - floor(cx - r) <= ceil(2r) + 1` plus the margin: it depends on `ceil(2r)`, so only
    // radii whose 2r is not an integer tell `ceil` from `floor` (radius 0.3 at x = 10.9 reads an 11 px window).
    for (const radius of [0.3, 0.5, 1.25, 7.7, 10, 33.3, 100.25]) {
      const step = stepFor(0.5, radius);
      let widest = 0;
      let tallest = 0;
      let side = 0;
      for (let k = 0; k < 128; k++) {
        const field = new SparseDisplacementField();
        const read = vi.spyOn(field, 'readWindow');
        const center = { x: 20 + k / 128, y: 20 + ((k * 37) % 128) / 128 };
        const dab = pushDab({ x: center.x - step, y: center.y }, step, radius);
        const plan = planLiquifyPush(dab);
        expect(plan.substeps).toBe(1);
        side = Math.sqrt(plan.workPixels);
        applyLiquifyDab(field, dab);
        expect(read).toHaveBeenCalledTimes(1);
        const [, , width, height] = read.mock.calls[0]!;
        widest = Math.max(widest, width);
        tallest = Math.max(tallest, height);
        expect(width).toBeLessThanOrEqual(side);
        expect(height).toBeLessThanOrEqual(side);
      }
      // Tight: some center in the sweep reads a window exactly as wide as the plan charges, so the plan is no looser.
      expect(widest).toBe(side);
      expect(tallest).toBe(side);
    }
  });

  it('runs a push at exactly LIQUIFY_MAX_PUSH_SUBSTEPS substeps, byte-identical to the pre-budget output', () => {
    const dab = pushDab({ x: 10.25, y: 20 }, stepFor(LIQUIFY_MAX_PUSH_SUBSTEPS - 0.5, 0.5), 0.5);
    const plan = planLiquifyPush(dab);
    expect(plan.substeps).toBe(LIQUIFY_MAX_PUSH_SUBSTEPS);
    expect(plan.workPixels).toBeLessThan(LIQUIFY_MAX_PUSH_WORK_PIXELS);
    const field = new SparseDisplacementField();
    expect(applyLiquifyDab(field, dab)).toEqual({ pixelsWritten: 4096, damping: 1 });
    expect(fieldHash(field)).toBe('4:3dd02077');
  });

  it('runs a push at the largest substep count within LIQUIFY_MAX_PUSH_WORK_PIXELS, byte-identical to the pre-budget output', () => {
    // Radius 100: 210 px windows, so the work budget binds at floor(2^27 / 210^2) = 3043 substeps.
    const dab = pushDab({ x: -60000, y: 32 }, stepFor(3042.5, 100), 100);
    const plan = planLiquifyPush(dab);
    expect(plan.substeps).toBe(3043);
    expect(plan.substeps).toBeLessThan(LIQUIFY_MAX_PUSH_SUBSTEPS);
    expect(plan.workPixels).toBeLessThanOrEqual(LIQUIFY_MAX_PUSH_WORK_PIXELS);
    expect((plan.substeps + 1) * 210 * 210).toBeGreaterThan(LIQUIFY_MAX_PUSH_WORK_PIXELS);
    const field = new SparseDisplacementField();
    // The drag crosses a 64 px document, so only the few substeps near it touch the field.
    expect(applyLiquifyDab(field, dab, { bounds: { width: 64, height: 64 } }).pixelsWritten).toBe(18626);
    expect(fieldHash(field)).toBe('1:70c9e3e2');
  });

  it('pins the work limit at exactly 2^27 and admits a plan of exactly that many window pixels', () => {
    expect(LIQUIFY_MAX_PUSH_WORK_PIXELS).toBe(2 ** 27);
    // Radius 1019: ceil(2038) + 2 * 4 + 2 = 2048 px a side, so 32 substeps plan exactly 2^27 pixels.
    const exact = pushDab({ x: -1e6, y: 0 }, stepFor(31.5, 1019), 1019);
    expect(planLiquifyPush(exact)).toEqual({ substeps: 32, workPixels: 2 ** 27 });
    // The drag is far outside the 8 px document, so every window is skipped and the call is cheap.
    const field = new SparseDisplacementField();
    expect(() => applyLiquifyDab(field, exact, { bounds: { width: 8, height: 8 } })).not.toThrow();
    // One more substep plans 2^27 + 2^22 pixels and is refused.
    const over = pushDab({ x: -1e6, y: 0 }, stepFor(32.5, 1019), 1019);
    expect(planLiquifyPush(over)).toEqual({ substeps: 33, workPixels: 2 ** 27 + 2 ** 22 });
    expect(() => applyLiquifyDab(field, over, { bounds: { width: 8, height: 8 } })).toThrow(LiquifyPushBudgetError);
  });

  it.each([
    ['one substep over LIQUIFY_MAX_PUSH_SUBSTEPS', { x: 10.25, y: 20 }, LIQUIFY_MAX_PUSH_SUBSTEPS + 0.5, 0.5],
    ['one substep over LIQUIFY_MAX_PUSH_WORK_PIXELS', { x: -60000, y: 32 }, 3043.5, 100],
  ] as const)('rejects a push %s with a typed error and no field or mask mutation', (_label, from, ratio, radius) => {
    const field = new SparseDisplacementField();
    normalStroke(field);
    const freeze = new FreezeMask();
    applyLiquifyDab(field, { mode: 'freeze', center: { x: 100, y: 80 }, radius: 20, strength: 0.5 }, { freeze });
    const before = fieldHash(field);
    const frozenBefore = [freeze.tileCount, freeze.get(100, 80), freeze.get(110, 85)];
    const dab = pushDab({ x: from.x, y: from.y }, stepFor(ratio, radius), radius);
    const plan = planLiquifyPush(dab);
    let error: unknown;
    try {
      applyLiquifyDab(field, dab, { freeze, bounds: { width: 200, height: 200 } });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(LiquifyPushBudgetError);
    expect(error).toBeInstanceOf(RangeError);
    expect((error as LiquifyPushBudgetError).plan).toEqual(plan);
    expect(plan.substeps > LIQUIFY_MAX_PUSH_SUBSTEPS || plan.workPixels > LIQUIFY_MAX_PUSH_WORK_PIXELS).toBe(true);
    expect(fieldHash(field)).toBe(before);
    expect([freeze.tileCount, freeze.get(100, 80), freeze.get(110, 85)]).toEqual(frozenBefore);
  });

  it('rejects a push whose planned substep count is NaN from an overflowed length times zero strength', () => {
    // Finite, valid inputs: the displacement overflows to Infinity and Infinity * 0 is NaN, which
    // `length === 0` does not catch. The budget check is written `!(x <= max)` so NaN fails it;
    // a `x > max` form would admit it.
    const dab: LiquifyDab & { mode: 'push' } = {
      mode: 'push',
      center: { x: 1.7e308, y: 0 },
      previousCenter: { x: -1.7e308, y: 0 },
      radius: 20,
      strength: 0,
    };
    expect(Number.isNaN(planLiquifyPush(dab).substeps)).toBe(true);
    const field = new SparseDisplacementField();
    normalStroke(field);
    const before = fieldHash(field);
    expect(() => applyLiquifyDab(field, dab, { bounds: { width: 64, height: 64 } })).toThrow(LiquifyPushBudgetError);
    expect(fieldHash(field)).toBe(before);
  });

  it('bounds an off-canvas long drag: rejected up front instead of iterating its substeps', () => {
    const field = new SparseDisplacementField();
    const bounds = { width: 64, height: 64 };
    // About 1.2e8 substeps under the old unbounded loop.
    const huge = pushDab({ x: 0, y: -10000 }, 1e9, 20);
    const started = performance.now();
    expect(() => applyLiquifyDab(field, huge, { bounds })).toThrow(LiquifyPushBudgetError);
    expect(performance.now() - started).toBeLessThan(10_000);
    // A step whose length overflows to Infinity is rejected the same way.
    const overflow = pushDab({ x: -1.7e308, y: -10000 }, 0, 20);
    overflow.center = { x: 1.7e308, y: -10000 };
    expect(() => applyLiquifyDab(field, overflow, { bounds })).toThrow(LiquifyPushBudgetError);
    // An off-canvas drag within the budget runs and writes nothing.
    expect(applyLiquifyDab(field, pushDab({ x: 0, y: -10000 }, 5000, 20), { bounds })).toEqual({
      pixelsWritten: 0,
      damping: 1,
    });
    expect(field.tileCount).toBe(0);
  });
});
