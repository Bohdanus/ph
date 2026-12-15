import { describe, expect, it } from 'vitest';

import {
  analyzeAnchoring,
  applyOperator,
  assembleRhs,
  diagonal,
  uniformDomain,
  type WeightedDomain,
} from '../operator.ts';
import { DEFAULT_MAX_PIXELS, solveWeighted } from '../solve.ts';
import { solvePoissonCorrection } from '../../../../util/poisson-blend.ts';

/** Deterministic pseudo-random numbers, so a failing fixture can be reproduced. */
const rng = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};

const maskOf = (width: number, height: number, inside: (x: number, y: number) => boolean): Uint8Array => {
  const mask = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) mask[y * width + x] = inside(x, y) ? 1 : 0;
  return mask;
};

/** The dense reference: A and b assembled straight from the definition, over the unknown pixels only. */
function dense(domain: WeightedDomain, boundary: ArrayLike<number>, anchor: number | ArrayLike<number> = 0) {
  const ids: number[] = [];
  const slot = new Map<number, number>();
  for (let i = 0; i < domain.unknown.length; i++) {
    if (domain.unknown[i]) {
      slot.set(i, ids.length);
      ids.push(i);
    }
  }
  const n = ids.length;
  const A = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const b = new Array<number>(n).fill(0);
  const floor = domain.minConductance ?? 1e-12;
  const lam = (i: number) => {
    const v = typeof domain.lambda === 'number' ? domain.lambda : (domain.lambda?.[i] ?? 0);
    return v > 0 ? v : 0;
  };
  ids.forEach((index, row) => {
    const x = index % domain.width;
    const y = (index - x) / domain.width;
    A[row]![row]! += lam(index);
    b[row]! += lam(index) * (typeof anchor === 'number' ? anchor : anchor[index]!);
    for (const [dx, dy] of [
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
    ] as const) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= domain.width || ny >= domain.height) continue;
      const source = dx === 1 || dy === 1 ? index : ny * domain.width + nx;
      const c = (dx !== 0 ? domain.conductanceX : domain.conductanceY)[source]!;
      if (!(c > floor)) continue;
      const other = ny * domain.width + nx;
      A[row]![row]! += c;
      if (domain.unknown[other]) A[row]![slot.get(other)!]! -= c;
      else b[row]! += c * boundary[other]!;
    }
  });
  return { ids, A, b };
}

/** Gaussian elimination with partial pivoting; the oracle's solve. */
function gauss(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < n; c++) {
    let pivot = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[pivot]![c]!)) pivot = r;
    [M[c], M[pivot]] = [M[pivot]!, M[c]!];
    for (let r = c + 1; r < n; r++) {
      const f = M[r]![c]! / M[c]![c]!;
      for (let k = c; k <= n; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r]![n]!;
    for (let k = r + 1; k < n; k++) s -= M[r]![k]! * x[k]!;
    x[r] = s / M[r]![r]!;
  }
  return x;
}

/** Cholesky pivots; all positive iff A is symmetric positive definite (for symmetric input). */
function choleskyPivots(A: number[][]): number[] {
  const n = A.length;
  const L = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const pivots: number[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i]![j]!;
      for (let k = 0; k < j; k++) s -= L[i]![k]! * L[j]![k]!;
      if (i === j) {
        pivots.push(s);
        L[i]![i] = Math.sqrt(Math.max(s, 0));
      } else L[i]![j] = s / L[j]![j]!;
    }
  }
  return pivots;
}

const randomConductances = (width: number, height: number, next: () => number): [Float64Array, Float64Array] => {
  const cx = new Float64Array(width * height);
  const cy = new Float64Array(width * height);
  for (let i = 0; i < cx.length; i++) {
    cx[i] = 0.1 + next() * 3;
    cy[i] = 0.1 + next() * 3;
  }
  return [cx, cy];
};

describe('weighted operator: the dependency-free 2x2 and 3x3 fixtures', () => {
  it.each([
    [2, 2],
    [3, 3],
  ])('%ix%i: A is symmetric positive definite and the constant solution has zero residual', (w, h) => {
    const next = rng(w * 100 + h);
    const [cx, cy] = randomConductances(w, h, next);
    // Every pixel unknown, one screening anchor makes the all-Neumann system definite.
    const domain: WeightedDomain = {
      width: w,
      height: h,
      unknown: new Uint8Array(w * h).fill(1),
      conductanceX: cx,
      conductanceY: cy,
      lambda: 0.5,
    };
    const constant = 7.25;
    const { A, b } = dense(domain, new Float64Array(w * h), constant);

    for (let i = 0; i < A.length; i++) for (let j = 0; j < A.length; j++) expect(A[i]![j]).toBeCloseTo(A[j]![i]!, 14);
    for (const pivot of choleskyPivots(A)) expect(pivot).toBeGreaterThan(0);

    // A * (c * 1) = b to float64 roundoff when the screening anchor is c.
    const row = A.map((r) => r.reduce((s, v) => s + v * constant, 0));
    row.forEach((value, i) => expect(Math.abs(value - b[i]!)).toBeLessThan(1e-12));
  });

  it('matches applyOperator and assembleRhs against the dense assembly on an irregular domain', () => {
    const next = rng(5);
    const w = 7;
    const h = 6;
    const [cx, cy] = randomConductances(w, h, next);
    const unknown = maskOf(w, h, (x, y) => (x + 2 * y) % 5 !== 0 && !(x === 3 && y === 2));
    const domain: WeightedDomain = { width: w, height: h, unknown, conductanceX: cx, conductanceY: cy, lambda: 0.2 };
    const boundary = Float64Array.from({ length: w * h }, () => next() * 10);
    const anchor = Float64Array.from({ length: w * h }, () => next() * 4);
    const { ids, A, b } = dense(domain, boundary, anchor);

    const rhs = assembleRhs(domain, boundary, anchor);
    ids.forEach((index, row) => expect(rhs[index]).toBeCloseTo(b[row]!, 12));

    const vector = Float64Array.from({ length: w * h }, () => next() * 3 - 1);
    const out = new Float64Array(w * h);
    applyOperator(domain, vector, out);
    ids.forEach((index, row) => {
      const expected = A[row]!.reduce((s, v, col) => s + v * vector[ids[col]!]!, 0);
      expect(out[index]).toBeCloseTo(expected, 11);
    });
    ids.forEach((index, row) => expect(diagonal(domain)[index]).toBeCloseTo(A[row]![row]!, 12));
  });
});

describe('weighted operator: tiled application equals the monolithic one', () => {
  it('agrees bit for bit across the seams, with holes and a document edge', () => {
    const next = rng(11);
    const w = 13;
    const h = 9;
    const [cx, cy] = randomConductances(w, h, next);
    const unknown = maskOf(w, h, (x, y) => !(x === 6 && y > 1 && y < 7) && (x * 3 + y) % 7 !== 0);
    const domain: WeightedDomain = { width: w, height: h, unknown, conductanceX: cx, conductanceY: cy, lambda: 0.1 };
    const vector = Float64Array.from({ length: w * h }, () => next() * 5);

    const whole = new Float64Array(w * h);
    applyOperator(domain, vector, whole);

    const tiled = new Float64Array(w * h);
    const cut = 5;
    const rowCut = 4;
    for (const rect of [
      { left: 0, top: 0, right: cut, bottom: rowCut },
      { left: cut, top: 0, right: w, bottom: rowCut },
      { left: 0, top: rowCut, right: cut, bottom: h },
      { left: cut, top: rowCut, right: w, bottom: h },
    ]) {
      applyOperator(domain, vector, tiled, rect);
    }
    expect(Array.from(tiled)).toEqual(Array.from(whole));
  });
});

describe('solveWeighted against the dense float64 oracle', () => {
  const compare = (
    domain: WeightedDomain,
    boundary: ArrayLike<number>,
    anchor?: number | ArrayLike<number>,
    tol = 1e-7
  ) => {
    const { ids, A, b } = dense(domain, boundary, anchor);
    const expected = gauss(A, b);
    const result = solveWeighted(domain, { boundary, anchor, relativeTolerance: 1e-12 });
    expect(result.receipt.status).toBe('converged');
    expect(result.receipt.admitted).toBe(true);
    ids.forEach((index, row) => expect(Math.abs(result.field![index]! - expected[row]!)).toBeLessThan(tol));
    return result;
  };

  it('a constant boundary offset gives that constant everywhere (Neumann edges included)', () => {
    const w = 12;
    const h = 10;
    const unknown = maskOf(w, h, (x, y) => x >= 3 && x <= 8 && y >= 2 && y <= 7);
    const boundary = new Float64Array(w * h).fill(42);
    const result = compare(uniformDomain(w, h, unknown), boundary);
    for (let i = 0; i < w * h; i++) if (unknown[i]) expect(result.field![i]).toBeCloseTo(42, 6);
  });

  it('a linear ramp boundary is reproduced exactly inside (harmonic), uniform conductance', () => {
    const w = 14;
    const h = 11;
    const unknown = maskOf(w, h, (x, y) => x >= 3 && x <= 10 && y >= 3 && y <= 7);
    const boundary = Float64Array.from({ length: w * h }, (_, i) => 2 * (i % w) + 3 * Math.floor(i / w));
    const result = compare(uniformDomain(w, h, unknown), boundary);
    for (let i = 0; i < w * h; i++) {
      if (unknown[i]) expect(Math.abs(result.field![i]! - (2 * (i % w) + 3 * Math.floor(i / w)))).toBeLessThan(1e-5);
    }
  });

  it('random conductances, a hole, and screening', () => {
    const next = rng(21);
    const w = 11;
    const h = 9;
    const [cx, cy] = randomConductances(w, h, next);
    const unknown = maskOf(w, h, (x, y) => !(x === 5 && y === 4) && x > 0 && x < w - 1 && y > 0 && y < h - 1);
    const boundary = Float64Array.from({ length: w * h }, () => next() * 255);
    compare({ width: w, height: h, unknown, conductanceX: cx, conductanceY: cy, lambda: 0.05 }, boundary, 100);
  });

  it('disconnected regions are solved independently', () => {
    const w = 16;
    const h = 6;
    const unknown = maskOf(w, h, (x, y) => y > 0 && y < h - 1 && ((x > 0 && x < 5) || (x > 9 && x < w - 1)));
    const boundary = Float64Array.from({ length: w * h }, (_, i) => (i % w < 8 ? 10 : 200));
    const result = compare(uniformDomain(w, h, unknown), boundary);
    expect(analyzeAnchoring(uniformDomain(w, h, unknown)).componentCount).toBe(2);
    expect(result.field![1 * w + 2]).toBeCloseTo(10, 5);
    expect(result.field![1 * w + 12]).toBeCloseTo(200, 5);
  });

  it('a near-zero conductance is an insulating barrier, not just a weaker boundary term', () => {
    const w = 9;
    const h = 5;
    const unknown = maskOf(w, h, (x, y) => y > 0 && y < h - 1 && x > 0 && x < w - 1);
    const boundaryWith = (right: number) =>
      Float64Array.from({ length: w * h }, (_, i) => (i % w === 0 ? 0 : i % w === w - 1 ? right : 50));
    const open = uniformDomain(w, h, unknown);
    const walled = uniformDomain(w, h, unknown);
    const cx = walled.conductanceX as Float64Array;
    for (let y = 0; y < h; y++) cx[y * w + 4] = 1e-14; // the edge between columns 4 and 5
    const left = (field: Float64Array) => [1, 2, 3, 4].map((x) => field[2 * w + x]!);
    const moved = (domain: WeightedDomain) => {
      const a = left(solveWeighted(domain, { boundary: boundaryWith(100) }).field!);
      const b = left(solveWeighted(domain, { boundary: boundaryWith(1000) }).field!);
      return Math.max(...a.map((value, k) => Math.abs(value - b[k]!)));
    };
    // Raising the far boundary tenfold moves an open domain's left half a lot, and the walled one not at all.
    expect(moved(open)).toBeGreaterThan(5);
    expect(moved(walled)).toBeLessThan(1e-9);
    // And the walled system still matches the dense oracle (the barrier is in A, not only in b).
    compare(walled, boundaryWith(100));
  });
});

describe('anchoring and the failure contract', () => {
  it('a pure-Neumann component with no screening is reported, set to the fallback, and never admitted', () => {
    const w = 6;
    const h = 5;
    const domain = uniformDomain(w, h, new Uint8Array(w * h).fill(1));
    const anchoring = analyzeAnchoring(domain);
    expect(anchoring.unanchored).toHaveLength(1);
    const result = solveWeighted(domain, { boundary: new Float64Array(w * h), fallback: 9 });
    expect(result.receipt.status).toBe('unanchored');
    expect(result.receipt.admitted).toBe(false);
    expect(result.receipt.unanchoredPixels).toBe(w * h);
    expect(Array.from(result.field!)).toEqual(new Array(w * h).fill(9));
  });

  it('a screening term anchors the same component and the answer is the anchor', () => {
    const w = 6;
    const h = 5;
    const domain = uniformDomain(w, h, new Uint8Array(w * h).fill(1), 1, 0.25);
    const result = solveWeighted(domain, { boundary: new Float64Array(w * h), anchor: 33 });
    expect(result.receipt.status).toBe('converged');
    for (const value of result.field!) expect(value).toBeCloseTo(33, 6);
  });

  it('an anchored and an unanchored component in one domain: only the unanchored one is set aside', () => {
    const w = 12;
    const h = 5;
    // One known pixel at (0, 0), and an insulating cut between columns 5 and 6: the left part is anchored
    // through the known pixel, the right part has no known neighbour and no screening.
    const unknown = new Uint8Array(w * h).fill(1);
    unknown[0] = 0;
    const domain = uniformDomain(w, h, unknown);
    for (let y = 0; y < h; y++) (domain.conductanceX as Float64Array)[y * w + 5] = 0;
    const boundary = new Float64Array(w * h).fill(20);
    const result = solveWeighted(domain, { boundary, fallback: -1 });
    expect(result.receipt.status).toBe('unanchored');
    expect(result.receipt.admitted).toBe(false);
    expect(result.receipt.unanchoredComponents).toBe(1);
    expect(result.receipt.unanchoredPixels).toBe(6 * h);
    expect(result.field![2 * w + 2]).toBeCloseTo(20, 5);
    expect(result.field![2 * w + 9]).toBe(-1);
  });

  it('refuses an oversized problem before doing any work, and returns no field', () => {
    const w = 40;
    const h = 40;
    const domain = uniformDomain(
      w,
      h,
      maskOf(w, h, (x, y) => x > 0 && y > 0 && x < w - 1 && y < h - 1)
    );
    const result = solveWeighted(domain, { boundary: new Float64Array(w * h), maxUnknowns: 100 });
    expect(result.field).toBeNull();
    expect(result.receipt).toMatchObject({ status: 'refused', admitted: false, iterations: 0 });
  });

  it('cancellation returns no field at all, so there is nothing partial to commit', () => {
    const w = 60;
    const h = 60;
    const domain = uniformDomain(
      w,
      h,
      maskOf(w, h, (x, y) => x > 0 && y > 0 && x < w - 1 && y < h - 1)
    );
    let polls = 0;
    const result = solveWeighted(domain, {
      boundary: new Float64Array(w * h).fill(5),
      initial: new Float64Array(w * h),
      shouldCancel: () => ++polls > 2,
      cancelCheckInterval: 1,
    });
    expect(result.field).toBeNull();
    expect(result.receipt.status).toBe('cancelled');
    expect(result.receipt.admitted).toBe(false);
  });

  it('a nonconvergent solve returns its iterate but is never admitted', () => {
    const w = 50;
    const h = 50;
    const domain = uniformDomain(
      w,
      h,
      maskOf(w, h, (x, y) => x > 0 && y > 0 && x < w - 1 && y < h - 1)
    );
    const boundary = Float64Array.from({ length: w * h }, (_, i) => (i % w) * 5);
    const result = solveWeighted(domain, { boundary, maxIterations: 3 });
    expect(result.receipt.status).toBe('nonconverged');
    expect(result.receipt.admitted).toBe(false);
    expect(result.receipt.iterations).toBe(3);
    expect(result.field).not.toBeNull();
    expect(result.receipt.relativeResidual).toBeGreaterThan(1e-9);
  });

  it('the work budget (unknowns x iterations) caps the iterations, and the smaller of it and maxIterations wins', () => {
    const w = 50;
    const h = 50;
    const unknowns = (w - 2) * (h - 2);
    const domain = uniformDomain(
      w,
      h,
      maskOf(w, h, (x, y) => x > 0 && y > 0 && x < w - 1 && y < h - 1)
    );
    const boundary = Float64Array.from({ length: w * h }, (_, i) => (i % w) * 5);
    const budget = solveWeighted(domain, { boundary, workBudget: unknowns * 3 });
    expect(budget.receipt.iterations).toBe(3);
    expect(budget.receipt.status).toBe('nonconverged');
    const both = solveWeighted(domain, { boundary, workBudget: unknowns * 5, maxIterations: 2 });
    expect(both.receipt.iterations).toBe(2);
    // A budget below one iteration still allows one, so the solve always makes progress or says why not.
    expect(solveWeighted(domain, { boundary, workBudget: 1 }).receipt.iterations).toBe(1);
  });

  it('the receipt residual is the true residual of the returned field', () => {
    const w = 30;
    const h = 30;
    const domain = uniformDomain(
      w,
      h,
      maskOf(w, h, (x, y) => x > 0 && y > 0 && x < w - 1 && y < h - 1)
    );
    const boundary = Float64Array.from({ length: w * h }, (_, i) => Math.sin(i) * 20);
    const { field, receipt } = solveWeighted(domain, { boundary, maxIterations: 7 });
    const rhs = assembleRhs(domain, boundary);
    const ax = new Float64Array(w * h);
    applyOperator(domain, field!, ax);
    let sum = 0;
    for (let i = 0; i < w * h; i++) if (domain.unknown[i]) sum += (rhs[i]! - ax[i]!) ** 2;
    expect(receipt.residualNorm).toBeCloseTo(Math.sqrt(sum), 12);
  });

  it('a warm start from the answer needs no iterations', () => {
    const w = 20;
    const h = 20;
    const domain = uniformDomain(
      w,
      h,
      maskOf(w, h, (x, y) => x > 0 && y > 0 && x < w - 1 && y < h - 1)
    );
    const boundary = Float64Array.from({ length: w * h }, (_, i) => (i % w) * 3 + 1);
    const cold = solveWeighted(domain, { boundary });
    const warm = solveWeighted(domain, { boundary, initial: cold.field! });
    expect(cold.receipt.iterations).toBeGreaterThan(0);
    expect(warm.receipt.iterations).toBe(0);
    expect(warm.receipt.status).toBe('converged');
  });

  it('treats non-finite and negative conductances as absent edges, never as NaN', () => {
    const w = 8;
    const h = 5;
    const domain = uniformDomain(
      w,
      h,
      maskOf(w, h, (x, y) => x > 0 && y > 0 && x < w - 1 && y < h - 1)
    );
    (domain.conductanceX as Float64Array)[2 * w + 3] = NaN;
    (domain.conductanceY as Float64Array)[1 * w + 4] = -5;
    const { field, receipt } = solveWeighted(domain, { boundary: new Float64Array(w * h).fill(11) });
    expect(receipt.status).toBe('converged');
    for (const value of field!) expect(Number.isFinite(value)).toBe(true);
  });
});

describe('agreement with the shared PEWORK-43 Poisson solver', () => {
  it('uniform conductance and no screening give the same correction as solvePoissonCorrection', () => {
    const w = 24;
    const h = 20;
    const left = 6;
    const right = 17;
    const top = 5;
    const bottom = 13;
    const destination = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const x = i % w;
      const y = (i - x) / w;
      destination.set([Math.min(255, 40 + 6 * x + 2 * y), 120, 200 - 3 * y, 255], i * 4);
    }
    const v1 = solvePoissonCorrection({
      width: w,
      height: h,
      span: { left, top, right, bottom },
      isInside: () => true,
      destination,
      guidance: (_x, _y, out) => {
        out[0] = 0;
        out[1] = 0;
        out[2] = 0;
      },
    })!;

    const unknown = maskOf(w, h, (x, y) => x >= left && x < right && y >= top && y < bottom);
    const boundary = Float64Array.from({ length: w * h }, (_, i) => destination[i * 4]!);
    const v2 = solveWeighted(uniformDomain(w, h, unknown), { boundary, relativeTolerance: 1e-12 });
    expect(v2.receipt.status).toBe('converged');

    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) {
        const boxIndex = (y - v1.box.top) * v1.boxWidth + (x - v1.box.left);
        expect(Math.abs(v1.data[boxIndex * 3]! - v2.field![y * w + x]!)).toBeLessThan(0.05);
      }
    }
  });

  // PEWORK-325 (review of PEWORK-99): the reviewer's probe. One unknown, finite boundary 1e160: the squared norm
  // overflowed, the tolerance became Infinity, and the first convergence check admitted a NaN residual with the field at 0.
  it.each([
    ['NaN width', NaN, 3],
    ['NaN height', 3, NaN],
    ['negative width', -3, 3],
    ['negative width and height (a positive product)', -3, -3],
    ['negative height', 3, -3],
    ['fractional width', 2.5, 2],
    ['fractional height', 3, 2.5],
    ['infinite width', Infinity, 3],
    ['unsafe width even with zero height', Number.MAX_SAFE_INTEGER + 1, 0],
    ['unsafe pixel count', Number.MAX_SAFE_INTEGER, 2],
  ])('refuses a %s raster instead of admitting an empty field (paid review of PEWORK-99)', (_name, width, height) => {
    const domain = {
      ...uniformDomain(
        3,
        3,
        maskOf(3, 3, (x, y) => x === 1 && y === 1)
      ),
      width,
      height,
    };
    const result = solveWeighted(domain, { boundary: new Float64Array(9) });
    expect(result.receipt.status).toBe('refused');
    expect(result.receipt.admitted).toBe(false);
    expect(result.field).toBeNull();
    expect(result.receipt.reason).toMatch(/not an admissible raster size/);
  });

  it.each([
    [0, 0],
    [0, Number.MAX_SAFE_INTEGER],
    [Number.MAX_SAFE_INTEGER, 0],
  ])('returns an empty solution without reading the mask for %sx%s', (width, height) => {
    const domain = {
      ...uniformDomain(1, 1, new Uint8Array(1)),
      width,
      height,
      get unknown(): Uint8Array {
        throw new Error('an empty raster must not read its mask');
      },
    };
    const result = solveWeighted(domain, { boundary: new Float64Array(0) });
    expect(result.receipt.status).toBe('converged');
    expect(result.receipt.admitted).toBe(true);
    expect(result.field).toEqual(new Float64Array(0));
  });

  describe('extreme finite input is refused, never admitted with a NaN residual', () => {
    const oneUnknown = (value: number) => {
      const unknown = maskOf(3, 3, (x, y) => x === 1 && y === 1);
      const boundary = new Float64Array(9).fill(value);
      return { domain: uniformDomain(3, 3, unknown), boundary };
    };

    it.each([1e160, 1e200, -1e160, 1.7e308])('boundary %s', (value) => {
      const { domain, boundary } = oneUnknown(value);
      const result = solveWeighted(domain, { boundary });
      expect(result.receipt.admitted).toBe(false);
      expect(result.receipt.status).toBe('refused');
      expect(result.receipt.reason).toMatch(/not finite/);
      expect(result.field).toBeNull();
      expect(Number.isNaN(result.receipt.residualNorm)).toBe(false);
    });

    it('a boundary near the edge of what squares safely still solves, to the right answer', () => {
      const { domain, boundary } = oneUnknown(1e100);
      const result = solveWeighted(domain, { boundary, relativeTolerance: 1e-12 });
      expect(result.receipt.status).toBe('converged');
      expect(result.field![4]! / 1e100).toBeCloseTo(1, 6);
    });

    it('an anchor of extreme size is refused the same way', () => {
      const unknown = maskOf(3, 3, (x, y) => x === 1 && y === 1);
      const result = solveWeighted(uniformDomain(3, 3, unknown, 1, 1), {
        boundary: new Float64Array(9),
        anchor: 1e200,
      });
      expect(result.receipt.admitted).toBe(false);
      expect(result.receipt.status).toBe('refused');
    });
  });

  // PEWORK-325: the unknown-count limit was checked only after analyzeAnchoring had allocated for the whole raster, so
  // one unknown on a huge raster was not bounded by anything. The raster size is now checked first.
  it('refuses a raster over maxPixels before looking at the anchoring, however few unknowns it has', () => {
    const w = 64;
    const h = 64;
    const unknown = maskOf(w, h, (x, y) => x === 10 && y === 10);
    const result = solveWeighted(uniformDomain(w, h, unknown), { boundary: new Float64Array(w * h), maxPixels: 1000 });
    expect(result.receipt).toMatchObject({ status: 'refused', admitted: false, iterations: 0 });
    expect(result.receipt.reason).toMatch(/4096 pixels exceed the limit of 1000/);
    expect(result.field).toBeNull();
    expect(DEFAULT_MAX_PIXELS).toBe(25_000_000);
  });

  it('checks the raster size BEFORE it reads the unknown mask, and a raster exactly at the limit is not refused', () => {
    const trap = new Proxy(new Uint8Array(4), {
      get() {
        throw new Error('the unknown mask was read before the size limit');
      },
    });
    const refused = solveWeighted(
      {
        ...uniformDomain(
          2,
          2,
          maskOf(2, 2, () => false)
        ),
        unknown: trap,
      } as never,
      {
        boundary: new Float64Array(4),
        maxPixels: 3,
      }
    );
    expect(refused.receipt.status).toBe('refused');
    // total === maxPixels is allowed (a `>=` mutant refuses it).
    const w = 4;
    const unknown = maskOf(w, w, (x, y) => x === 1 && y === 1);
    const atLimit = solveWeighted(uniformDomain(w, w, unknown), {
      boundary: new Float64Array(w * w),
      maxPixels: w * w,
    });
    expect(atLimit.receipt.reason ?? '').not.toMatch(/exceed the limit of/);
  });

  it('never returns a NaN field: an overflow inside the iteration is a refusal, not a nonconverged result', () => {
    const w = 3;
    const unknown = maskOf(w, w, (x, y) => x === 1 && y === 1);
    const boundary = new Float64Array(w * w).fill(1e160);
    const result = solveWeighted(uniformDomain(w, w, unknown, 1e-9), { boundary });
    if (result.field) expect(Array.from(result.field).every((value) => Number.isFinite(value))).toBe(true);
    expect(Number.isFinite(result.receipt.residualNorm)).toBe(true);
    expect(result.receipt.admitted).toBe(false);
  });
});

describe('documented contract claims (independent review of PEWORK-99)', () => {
  // `WeightedDomain.minConductance`: "Edges at or below this are treated as absent."
  describe('minConductance', () => {
    const w = 3;
    const centre = () => maskOf(w, w, (x, y) => x === 1 && y === 1);
    const surrounded = (minConductance?: number): WeightedDomain => ({
      ...uniformDomain(w, w, centre(), 0.4),
      ...(minConductance === undefined ? {} : { minConductance }),
    });

    it('treats an edge AT the floor as absent, so the pixel it joined loses its only anchor', () => {
      // Every edge of the centre pixel is 0.4. At the floor they are all absent: no neighbour, no screening.
      expect(diagonal(surrounded(0.4))[4]).toBe(0);
      expect(analyzeAnchoring(surrounded(0.4)).unanchored).toHaveLength(1);
      const result = solveWeighted(surrounded(0.4), { boundary: new Float64Array(w * w).fill(5), fallback: -2 });
      expect(result.receipt).toMatchObject({ status: 'unanchored', admitted: false, unanchoredPixels: 1 });
      expect(result.field![4]).toBe(-2);
    });

    it('keeps an edge just above the floor, and an unset floor is the default 1e-12', () => {
      for (const floor of [0.39, undefined]) {
        expect(diagonal(surrounded(floor))[4]).toBeCloseTo(1.6, 12);
        expect(analyzeAnchoring(surrounded(floor)).unanchored).toHaveLength(0);
      }
      const result = solveWeighted(surrounded(0.39), { boundary: new Float64Array(w * w).fill(5) });
      expect(result.receipt).toMatchObject({ status: 'converged', admitted: true });
      expect(result.field![4]).toBeCloseTo(5, 8);
    });

    it('agrees with the dense assembly that applies the same floor, on random conductances', () => {
      const next = rng(99);
      const [cx, cy] = randomConductances(5, 4, next);
      const domain: WeightedDomain = {
        width: 5,
        height: 4,
        unknown: maskOf(5, 4, (x, y) => x > 0 && x < 4 && y < 3),
        conductanceX: cx,
        conductanceY: cy,
        lambda: 0.25,
        minConductance: 1.5,
      };
      const boundary = Float64Array.from({ length: 20 }, () => next() * 10);
      const { ids, A, b } = dense(domain, boundary);
      // The floor must cut some edges and keep others, or this test says nothing about it.
      const kept = A.reduce((count, row) => count + row.filter((value) => value !== 0).length, 0);
      const noFloor = dense({ ...domain, minConductance: 0 }, boundary).A.reduce(
        (count, row) => count + row.filter((value) => value !== 0).length,
        0
      );
      expect(kept).toBeLessThan(noFloor);
      expect(kept).toBeGreaterThan(ids.length);
      const out = new Float64Array(20);
      const vector = Float64Array.from({ length: 20 }, () => next());
      applyOperator(domain, vector, out);
      ids.forEach((index, row) => {
        const expected = A[row]!.reduce((sum, value, column) => sum + value * vector[ids[column]!]!, 0);
        expect(out[index]).toBeCloseTo(expected, 12);
        expect(assembleRhs(domain, boundary)[index]).toBeCloseTo(b[row]!, 12);
        expect(diagonal(domain)[index]).toBeCloseTo(A[row]![row]!, 12);
      });
    });

    it.each([-1, NaN, Infinity])('a floor of %s is not usable and falls back to the default', (floor) => {
      // A negative conductance must stay absent even under a negative floor.
      const domain = surrounded(floor);
      (domain.conductanceX as Float64Array)[1 * w + 0] = -0.5;
      expect(diagonal(domain)).toEqual(diagonal({ ...domain, minConductance: undefined }));
      expect(diagonal(domain)[4]).toBeCloseTo(0.4 * 3 + 0, 12);
    });
  });

  // `WeightedDomain.lambda`: a negative or non-finite weight is treated as 0, so A stays positive definite.
  describe('a negative or non-finite lambda is treated as 0', () => {
    const w = 4;
    const h = 3;
    const next = rng(7);
    const [cx, cy] = randomConductances(w, h, next);
    const unknown = maskOf(w, h, (x, y) => x > 0 && y > 0);
    const withLambda = (lambda: WeightedDomain['lambda']): WeightedDomain => ({
      width: w,
      height: h,
      unknown,
      conductanceX: cx,
      conductanceY: cy,
      lambda,
    });
    const anchor = Float64Array.from({ length: w * h }, () => next() * 4);
    const boundary = Float64Array.from({ length: w * h }, () => next() * 4);
    const vector = Float64Array.from({ length: w * h }, () => next());
    const behaviour = (domain: WeightedDomain) => {
      const out = new Float64Array(w * h);
      applyOperator(domain, vector, out);
      return {
        diagonal: Array.from(diagonal(domain)),
        applied: Array.from(out),
        rhs: Array.from(assembleRhs(domain, boundary, anchor)),
        unanchored: analyzeAnchoring(domain).unanchored,
      };
    };

    it.each([-1, -1e-9, NaN, Infinity, -Infinity])('a scalar lambda of %s behaves as lambda 0', (lambda) => {
      expect(behaviour(withLambda(lambda))).toEqual(behaviour(withLambda(0)));
      // And a positive one is not ignored, or the comparison above would hold for any lambda.
      expect(behaviour(withLambda(2)).diagonal).not.toEqual(behaviour(withLambda(0)).diagonal);
    });

    it('treats a negative, non-finite or missing entry of a per-pixel lambda as 0, entry by entry', () => {
      const bad = new Float64Array(w * h);
      bad.set([0, 0, 0, 0, 0, -3, NaN, Infinity, 0, -Infinity, 0, 0]);
      expect(behaviour(withLambda(bad))).toEqual(behaviour(withLambda(0)));
      const short = [0, 0, 0, 0, 0, 1.5];
      const partial = behaviour(withLambda(short));
      expect(partial.diagonal[5]).toBeCloseTo(behaviour(withLambda(0)).diagonal[5]! + 1.5, 12);
      expect(partial.diagonal[6]).toBe(behaviour(withLambda(0)).diagonal[6]);
    });

    it('a negative lambda never anchors a component: the all-unknown block is still unanchored', () => {
      const all = { ...withLambda(-4), unknown: new Uint8Array(w * h).fill(1) };
      expect(analyzeAnchoring(all).unanchored).toHaveLength(1);
      const result = solveWeighted(all, { boundary: new Float64Array(w * h), fallback: 3 });
      expect(result.receipt).toMatchObject({ status: 'unanchored', admitted: false });
      expect(result.field![0]).toBe(3);
    });
  });

  describe('the unknown-count limit is inclusive', () => {
    const w = 6;
    const unknown = maskOf(w, w, (x, y) => x > 0 && y > 0 && x < w - 1 && y < w - 1);
    const unknowns = 16;
    const solveWith = (maxUnknowns: number) =>
      solveWeighted(uniformDomain(w, w, unknown), { boundary: new Float64Array(w * w).fill(1), maxUnknowns });

    it('solves a problem with exactly maxUnknowns unknowns and refuses one more', () => {
      const atLimit = solveWith(unknowns);
      expect(atLimit.receipt).toMatchObject({ status: 'converged', admitted: true, unknowns });
      expect(atLimit.field).not.toBeNull();
      const over = solveWith(unknowns - 1);
      expect(over.receipt).toMatchObject({ status: 'refused', admitted: false, unknowns });
      expect(over.receipt.reason).toMatch(/16 unknowns exceed the limit of 15/);
      expect(over.field).toBeNull();
    });
  });

  describe('a numerical breakdown', () => {
    // Boundary 1e-160 with a screening weight of 1e6: the residual norm squared is a representable denormal (about
    // 1.6e-319) but p^T A p is that divided by the 1e6 diagonal, which underflows to 0 while both tolerances are 0.
    // alpha = rz / pq would be 0 / 0 and poison the field.
    it('ends the iteration as nonconverged with a finite best iterate, never as NaN', () => {
      const w = 3;
      const unknown = maskOf(w, w, (x, y) => x === 1 && y === 1);
      const result = solveWeighted(uniformDomain(w, w, unknown, 1, 1e6), {
        boundary: new Float64Array(w * w).fill(1e-160),
        absoluteTolerance: 0,
        relativeTolerance: 0,
      });
      expect(result.receipt.status).toBe('nonconverged');
      expect(result.receipt.admitted).toBe(false);
      expect(result.receipt.iterations).toBe(0);
      expect(result.field).not.toBeNull();
      for (const value of result.field!) expect(Number.isFinite(value)).toBe(true);
    });
  });
});
