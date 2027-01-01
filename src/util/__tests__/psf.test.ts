import { describe, expect, it } from 'vitest';

import {
  PSF_MAX_DIMENSION,
  PsfError,
  assertPsf,
  discPsf,
  flipPsf,
  gaussianPsf,
  identityPsf,
  motionPsf,
  normalizePsf,
  psfCentroid,
  psfOrigin,
  psfSum,
  validatePsf,
  type Psf,
} from '../psf.ts';

const tap = (p: Psf, dx: number, dy: number): number => {
  const ox = psfOrigin(p.width);
  const oy = psfOrigin(p.height);
  return p.data[(oy + dy) * p.width + (ox + dx)];
};

/** Second moment along the unit direction (ux, uy) about the origin. */
const moment2 = (p: Psf, ux: number, uy: number): number => {
  const ox = psfOrigin(p.width);
  const oy = psfOrigin(p.height);
  let s = 0;
  for (let j = 0; j < p.height; j++) {
    for (let i = 0; i < p.width; i++) {
      const t = (i - ox) * ux + (j - oy) * uy;
      s += p.data[j * p.width + i] * t * t;
    }
  }
  return s;
};

const expectPointSymmetric = (p: Psf, tol = 1e-6): void => {
  expect(p.width % 2).toBe(1);
  expect(p.height % 2).toBe(1);
  for (let j = 0; j < p.height; j++) {
    for (let i = 0; i < p.width; i++) {
      const a = p.data[j * p.width + i];
      const b = p.data[(p.height - 1 - j) * p.width + (p.width - 1 - i)];
      expect(Math.abs(a - b)).toBeLessThanOrEqual(tol);
    }
  }
};

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof PsfError ? e.code : `other:${String(e)}`;
  }
  return undefined;
};

describe('psfOrigin', () => {
  it('is floor(size / 2)', () => {
    expect([1, 2, 3, 4, 5, 6].map(psfOrigin)).toEqual([0, 1, 1, 2, 2, 3]);
  });
});

describe('gaussianPsf', () => {
  it('is odd, normalised, symmetric and peaked at the origin', () => {
    const p = gaussianPsf(1.5);
    expect(p.width).toBe(2 * Math.ceil(4 * 1.5) + 1);
    expect(p.height).toBe(p.width);
    expect(Math.abs(psfSum(p) - 1)).toBeLessThan(1e-6);
    expectPointSymmetric(p);
    const peak = tap(p, 0, 0);
    for (const v of p.data) expect(v).toBeLessThanOrEqual(peak);
    expect(validatePsf(p, { tolerance: 1e-6, requireOdd: true }).ok).toBe(true);
  });

  it('has second moment close to sigma^2 per axis (units are source pixels)', () => {
    for (const sigma of [0.8, 1.5, 3]) {
      const p = gaussianPsf(sigma);
      expect(moment2(p, 1, 0)).toBeCloseTo(sigma * sigma, 1);
      expect(moment2(p, 0, 1)).toBeCloseTo(sigma * sigma, 1);
    }
  });

  it('is separable and isotropic', () => {
    const p = gaussianPsf(1.2);
    expect(tap(p, 2, 1)).toBeCloseTo(tap(p, 1, 2), 8);
    expect(tap(p, 2, 1) * tap(p, 0, 0)).toBeCloseTo(tap(p, 2, 0) * tap(p, 0, 1), 8);
  });

  it('honours truncate and rejects bad parameters', () => {
    expect(gaussianPsf(1, { truncate: 2 }).width).toBe(5);
    const atLimit = gaussianPsf(32, { truncate: 16 });
    expect(atLimit.width).toBe(PSF_MAX_DIMENSION);
    expect(validatePsf(atLimit).ok).toBe(true);
    expect(code(() => gaussianPsf(64, { truncate: 16 }))).toBe('invalid-parameter');
    for (const bad of [0, 0.05, -1, NaN, Infinity, 65]) expect(code(() => gaussianPsf(bad))).toBe('invalid-parameter');
    expect(code(() => gaussianPsf(1, { truncate: 0 }))).toBe('invalid-parameter');
  });

  it('is deterministic', () => {
    expect(Array.from(gaussianPsf(2).data)).toEqual(Array.from(gaussianPsf(2).data));
  });
});

describe('discPsf', () => {
  it('is odd, normalised and point symmetric with anti-aliased (fractional) edges', () => {
    const p = discPsf(3.3);
    expect(p.width).toBe(2 * 4 + 1);
    expect(Math.abs(psfSum(p) - 1)).toBeLessThan(1e-6);
    expectPointSymmetric(p, 1e-7);
    // Mirror symmetry in x and y and the diagonal transpose (the supersample grid is symmetric).
    expect(tap(p, 3, 1)).toBeCloseTo(tap(p, 1, 3), 9);
    expect(tap(p, -3, 1)).toBeCloseTo(tap(p, 3, 1), 9);
    const interior = tap(p, 0, 0);
    const distinct = new Set(Array.from(p.data).filter((v) => v > 0));
    expect(distinct.size).toBeGreaterThan(3);
    const edge = Array.from(p.data).filter((v) => v > 0 && v < interior * 0.99);
    expect(edge.length).toBeGreaterThan(4);
  });

  it('has second moment radius^2 / 4 per axis (uniform disc) and grows smoothly with radius', () => {
    let prev = 0;
    for (const r of [2, 3.5, 5, 6.25]) {
      const m = moment2(discPsf(r), 1, 0);
      expect(m).toBeCloseTo((r * r) / 4, 0);
      expect(m).toBeGreaterThan(prev);
      prev = m;
    }
  });

  it('flat interior: pixels fully inside the disc carry equal weight', () => {
    const p = discPsf(4);
    expect(tap(p, 0, 0)).toBeCloseTo(tap(p, 1, 1), 9);
    expect(tap(p, 0, 0)).toBeCloseTo(tap(p, 2, 0), 9);
  });

  it('collapses to a near-delta at the smallest radius and validates input', () => {
    const p = discPsf(0.25);
    expect(p.width).toBe(3);
    expect(tap(p, 0, 0)).toBeGreaterThan(0.99);
    for (const bad of [0, 0.2, -3, NaN, 129]) expect(code(() => discPsf(bad))).toBe('invalid-parameter');
    expect(code(() => discPsf(2, { supersample: 0 }))).toBe('invalid-parameter');
    expect(code(() => discPsf(2, { supersample: 1.5 }))).toBe('invalid-parameter');
    expect(Math.abs(psfSum(discPsf(2, { supersample: 1 })) - 1)).toBeLessThan(1e-6);
  });
});

describe('motionPsf', () => {
  it('length 0 is the identity', () => {
    const p = motionPsf(0, 33);
    expect(p).toEqual(identityPsf());
  });

  it('angle 0 blurs along x only, angle 90 along y only (raster axes, y down)', () => {
    const h = motionPsf(7, 0);
    const v = motionPsf(7, 90);
    for (let j = 0; j < h.height; j++) {
      for (let i = 0; i < h.width; i++) {
        const hv = h.data[j * h.width + i];
        const vv = v.data[j * v.width + i];
        if (j !== psfOrigin(h.height)) expect(hv).toBeLessThan(1e-6);
        if (i !== psfOrigin(v.width)) expect(vv).toBeLessThan(1e-6);
      }
    }
    expect(tap(h, 3, 0)).toBeGreaterThan(0.05);
    expect(tap(v, 0, -3)).toBeGreaterThan(0.05);
  });

  it('is normalised and point-symmetric at any angle, so convolution equals correlation', () => {
    for (const [len, ang] of [
      [1, 0],
      [4.5, 30],
      [9, 45],
      [6.3, -120],
      [12, 200],
    ] as const) {
      const p = motionPsf(len, ang);
      expect(Math.abs(psfSum(p) - 1)).toBeLessThan(1e-6);
      expectPointSymmetric(p, 1e-6);
      const c = psfCentroid(p);
      expect(Math.abs(c.x)).toBeLessThan(1e-6);
      expect(Math.abs(c.y)).toBeLessThan(1e-6);
    }
  });

  it('45 degrees is symmetric under x/y transpose and 135 degrees under anti-transpose', () => {
    const p = motionPsf(8, 45);
    for (let j = 0; j < p.height; j++) {
      for (let i = 0; i < p.width; i++) expect(p.data[j * p.width + i]).toBeCloseTo(p.data[i * p.width + j], 6);
    }
    const q = motionPsf(8, 135);
    // 135 degrees direction is (-0.707, 0.707): mirror image of 45 degrees in x.
    for (let j = 0; j < p.height; j++) {
      for (let i = 0; i < p.width; i++) {
        expect(q.data[j * q.width + (q.width - 1 - i)]).toBeCloseTo(p.data[j * p.width + i], 6);
      }
    }
  });

  it('second moment along the motion direction is length^2 / 12 (uniform segment)', () => {
    for (const [len, ang] of [
      [6, 0],
      [9, 90],
      [7.5, 40],
    ] as const) {
      const a = (ang * Math.PI) / 180;
      const p = motionPsf(len, ang);
      // Bilinear splatting adds roughly 1/6 of variance per axis-aligned fractional tap: allow 0.25.
      expect(Math.abs(moment2(p, Math.cos(a), Math.sin(a)) - (len * len) / 12)).toBeLessThan(0.3);
    }
  });

  it('is anti-aliased: a fractional length changes the weights smoothly', () => {
    const a = motionPsf(4, 0);
    const b = motionPsf(4.5, 0);
    expect(a.width).toBe(5);
    expect(b.width).toBe(7);
    expect(tap(b, 3, 0)).toBeGreaterThan(0);
    expect(tap(b, 3, 0)).toBeLessThan(tap(b, 0, 0));
    expect(tap(b, 2, 0)).toBeGreaterThan(tap(b, 3, 0));
  });

  it('validates parameters', () => {
    for (const bad of [-1, NaN, Infinity, 5000]) expect(code(() => motionPsf(bad, 0))).toBe('invalid-parameter');
    expect(code(() => motionPsf(3, NaN))).toBe('invalid-parameter');
    const atLimit = motionPsf(PSF_MAX_DIMENSION - 1, 0);
    expect(atLimit.width).toBe(PSF_MAX_DIMENSION);
    expect(validatePsf(atLimit).ok).toBe(true);
    expect(code(() => motionPsf(PSF_MAX_DIMENSION, 0))).toBe('invalid-parameter');
  });
});

describe('validatePsf / assertPsf', () => {
  const good = (): Psf => ({ width: 3, height: 3, data: new Float32Array([0, 0.1, 0, 0.2, 0.4, 0.2, 0, 0.1, 0]) });

  it('accepts a normalised odd kernel and reports the sum', () => {
    const r = validatePsf(good());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.sum).toBeCloseTo(1, 6);
    expect(() => assertPsf(good())).not.toThrow();
  });

  it('rejects wrong sums, honouring the tolerance', () => {
    const p = good();
    p.data[4] = 0.5;
    const r = validatePsf(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('sum-mismatch');
    expect(validatePsf(p, { tolerance: 0.2 }).ok).toBe(true);
    const near = good();
    near.data[4] += 5e-5;
    expect(validatePsf(near).ok).toBe(true);
    near.data[4] += 5e-4;
    expect(validatePsf(near).ok).toBe(false);
    expect(code(() => assertPsf(good(), { tolerance: -1 }))).toBe('invalid-parameter');
  });

  it('rejects non-finite and negative taps', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      const p = good();
      p.data[0] = bad;
      expect(code(() => assertPsf(p))).toBe('non-finite');
    }
    const n = good();
    n.data[0] = -0.1;
    n.data[4] = 0.5;
    expect(code(() => assertPsf(n))).toBe('negative');
  });

  it('rejects bad sizes and length mismatches', () => {
    expect(code(() => assertPsf({ width: 0, height: 3, data: new Float32Array(0) }))).toBe('invalid-size');
    expect(code(() => assertPsf({ width: 2.5, height: 2, data: new Float32Array(5) }))).toBe('invalid-size');
    expect(code(() => assertPsf({ width: 3, height: 3, data: new Float32Array(8) }))).toBe('size-mismatch');
    expect(
      code(() => assertPsf({ width: PSF_MAX_DIMENSION + 1, height: 1, data: new Float32Array(PSF_MAX_DIMENSION + 1) }))
    ).toBe('invalid-size');
    expect(validatePsf({ width: 5, height: 1, data: new Float32Array(5).fill(0.2) }, { maxDimension: 4 }).ok).toBe(
      false
    );
    expect(code(() => assertPsf({ width: 1, height: 1, data: [1] as unknown as Float32Array }))).toBe('size-mismatch');
  });

  it('handles even sizes explicitly: accepted with the documented origin, or rejected on request', () => {
    const even: Psf = { width: 2, height: 2, data: new Float32Array([0.25, 0.25, 0.25, 0.25]) };
    expect(validatePsf(even).ok).toBe(true);
    expect(psfOrigin(even.width)).toBe(1);
    const r = validatePsf(even, { requireOdd: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('even-size');
    expect(validatePsf({ width: 3, height: 2, data: new Float32Array(6).fill(1 / 6) }, { requireOdd: true }).ok).toBe(
      false
    );
  });
});

describe('normalizePsf', () => {
  it('rescales to sum 1 without mutating the input', () => {
    const taps = [1, 2, 3, 4];
    const p = normalizePsf(2, 2, taps);
    expect(taps).toEqual([1, 2, 3, 4]);
    expect(psfSum(p)).toBeCloseTo(1, 6);
    expect(p.data[3] / p.data[0]).toBeCloseTo(4, 6);
    expect(validatePsf(p).ok).toBe(true);
  });

  it('rejects invalid dimensions before accessing taps', () => {
    let tapAccesses = 0;
    const taps = new Proxy({ length: PSF_MAX_DIMENSION + 1 } as ArrayLike<number>, {
      get(target, property, receiver) {
        if (property === 'length' || (typeof property === 'string' && /^\d+$/.test(property))) tapAccesses++;
        return Reflect.get(target, property, receiver);
      },
    });

    expect(code(() => normalizePsf(PSF_MAX_DIMENSION + 1, 1, taps))).toBe('invalid-size');
    expect(code(() => normalizePsf(1, PSF_MAX_DIMENSION + 1, taps))).toBe('invalid-size');
    expect(code(() => normalizePsf(-1, 1, taps))).toBe('invalid-size');
    expect(code(() => normalizePsf(1.5, 1, taps))).toBe('invalid-size');
    expect(code(() => normalizePsf(Number.MAX_SAFE_INTEGER, 1, taps))).toBe('invalid-size');
    expect(tapAccesses).toBe(0);
  });

  it('accepts the dimension limit and valid even rectangular kernels', () => {
    const atLimit = normalizePsf(PSF_MAX_DIMENSION, 1, new Float64Array(PSF_MAX_DIMENSION).fill(1));
    expect(atLimit.width).toBe(PSF_MAX_DIMENSION);
    expect(atLimit.height).toBe(1);
    expect(validatePsf(atLimit).ok).toBe(true);

    const evenRectangular = normalizePsf(2, 4, new Float64Array(8).fill(1));
    expect(evenRectangular.width).toBe(2);
    expect(evenRectangular.height).toBe(4);
    expect(validatePsf(evenRectangular).ok).toBe(true);
    expect(psfOrigin(evenRectangular.width)).toBe(1);
    expect(psfOrigin(evenRectangular.height)).toBe(2);
  });

  it('refuses to guess on bad input', () => {
    expect(code(() => normalizePsf(2, 1, [0, 0]))).toBe('zero-sum');
    expect(code(() => normalizePsf(2, 1, [1, -1]))).toBe('negative');
    expect(code(() => normalizePsf(2, 1, [1, NaN]))).toBe('non-finite');
    expect(code(() => normalizePsf(2, 1, [1]))).toBe('size-mismatch');
    expect(code(() => normalizePsf(0, 1, []))).toBe('invalid-size');
    expect(code(() => normalizePsf(2, 1, [Number.MAX_VALUE, Number.MAX_VALUE]))).toBe('zero-sum');
  });
});

describe('flipPsf and orientation', () => {
  it('flips an asymmetric odd kernel through its origin and is an involution', () => {
    const p: Psf = { width: 3, height: 3, data: new Float32Array([0.5, 0, 0, 0, 0.3, 0.2, 0, 0, 0]) };
    const f = flipPsf(p);
    expect(f.width).toBe(3);
    expect(tap(p, -1, -1)).toBeCloseTo(0.5, 6);
    expect(tap(f, 1, 1)).toBeCloseTo(0.5, 6);
    expect(tap(p, 1, 0)).toBeCloseTo(0.2, 6);
    expect(tap(f, -1, 0)).toBeCloseTo(0.2, 6);
    expect(Array.from(flipPsf(f).data)).toEqual(Array.from(p.data));
  });

  it('negates the centroid and keeps the sum', () => {
    const p: Psf = { width: 3, height: 1, data: new Float32Array([0.6, 0.3, 0.1]) };
    const c = psfCentroid(p);
    const cf = psfCentroid(flipPsf(p));
    expect(c.x).toBeCloseTo(-0.5, 6);
    expect(cf.x).toBeCloseTo(0.5, 6);
    expect(psfSum(flipPsf(p))).toBeCloseTo(1, 6);
  });

  it('grows an even side by one so the flipped support fits (documented)', () => {
    // Even width 2: origin 1, offsets {-1, 0}. Flipped offsets {0, +1} need origin 1 in width 3.
    const p: Psf = { width: 2, height: 1, data: new Float32Array([0.75, 0.25]) };
    const f = flipPsf(p);
    expect(f.width).toBe(3);
    expect(f.height).toBe(1);
    expect(tap(f, 0, 0)).toBeCloseTo(0.25, 6);
    expect(tap(f, 1, 0)).toBeCloseTo(0.75, 6);
    expect(tap(f, -1, 0)).toBe(0);
    expect(psfCentroid(f).x).toBeCloseTo(-psfCentroid(p).x, 6);
  });

  it('leaves symmetric generated kernels unchanged', () => {
    const g = gaussianPsf(1.3);
    expect(Array.from(flipPsf(g).data)).toEqual(Array.from(g.data));
  });
});
