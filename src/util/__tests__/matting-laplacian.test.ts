import { describe, expect, it } from 'vitest';

import {
  TRIMAP_BACKGROUND,
  TRIMAP_FOREGROUND,
  TRIMAP_UNKNOWN,
  buildWindowStats,
  conjugateGradient,
  createMattingOperator,
  denseMattingLaplacian,
  solveMatting,
} from '../matting-laplacian.ts';

const seeded = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
};

const randomRgb = (width: number, height: number, seed: number): Float32Array => {
  const random = seeded(seed);
  const rgb = new Float32Array(width * height * 3);
  for (let i = 0; i < rgb.length; i++) rgb[i] = random();
  return rgb;
};

/** Gaussian elimination with partial pivoting; matrices here are tiny and well conditioned. */
const solveDense = (matrix: number[][], rhs: number[]): number[] => {
  const n = rhs.length;
  const a = matrix.map((row, i) => [...row, rhs[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    for (let row = col + 1; row < n; row++) {
      const factor = a[row][col] / a[col][col];
      for (let k = col; k <= n; k++) a[row][k] -= factor * a[col][k];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let row = n - 1; row >= 0; row--) {
    let sum = a[row][n];
    for (let k = row + 1; k < n; k++) sum -= a[row][k] * x[k];
    x[row] = sum / a[row][row];
  }
  return x;
};

const unknownOf = (trimap: Uint8Array): Int32Array => {
  const list: number[] = [];
  trimap.forEach((label, i) => {
    if (label !== TRIMAP_BACKGROUND && label !== TRIMAP_FOREGROUND) list.push(i);
  });
  return Int32Array.from(list);
};

/** Left FG, right BG, unknown band between them. */
const bandTrimap = (width: number, height: number, left: number, right: number): Uint8Array => {
  const trimap = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      trimap[y * width + x] = x < left ? TRIMAP_FOREGROUND : x >= right ? TRIMAP_BACKGROUND : TRIMAP_UNKNOWN;
    }
  }
  return trimap;
};

describe('window statistics', () => {
  it('precision is the inverse of the centred covariance plus epsilon/9', () => {
    const width = 5;
    const height = 5;
    const rgb = randomRgb(width, height, 3);
    const epsilon = 1e-3;
    const stats = buildWindowStats(rgb, width, height, epsilon);
    expect(stats.centres.length).toBe(9);
    const w = stats.ordinal[2 * width + 2];
    // Independent reference: build Sigma + epsilon/9 I from the definition, multiply by P.
    const mean = [0, 0, 0];
    const members: number[] = [];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) members.push((2 + dy) * width + 2 + dx);
    for (const i of members) for (let c = 0; c < 3; c++) mean[c] += rgb[i * 3 + c] / 9;
    const sigma = [0, 1, 2].map(() => [0, 0, 0]);
    for (const i of members) {
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) sigma[r][c] += ((rgb[i * 3 + r] - mean[r]) * (rgb[i * 3 + c] - mean[c])) / 9;
      }
    }
    for (let c = 0; c < 3; c++) sigma[c][c] += epsilon / 9;
    const q = stats.precision;
    const o = w * 6;
    const p = [
      [q[o], q[o + 1], q[o + 2]],
      [q[o + 1], q[o + 3], q[o + 4]],
      [q[o + 2], q[o + 4], q[o + 5]],
    ];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let k = 0; k < 3; k++) sum += p[r][k] * sigma[k][c];
        expect(sum).toBeCloseTo(r === c ? 1 : 0, 8);
      }
      expect(stats.mean[w * 3 + r]).toBeCloseTo(mean[r], 12);
    }
  });

  it('builds only windows that overlap the active pixels', () => {
    const rgb = randomRgb(9, 9, 4);
    const active = new Uint8Array(81);
    active[4 * 9 + 4] = 1;
    const stats = buildWindowStats(rgb, 9, 9, 1e-5, active);
    expect(stats.centres.length).toBe(9);
    expect(stats.ordinal[0]).toBe(-1);
  });

  it('rejects a non-positive epsilon', () => {
    expect(() => buildWindowStats(randomRgb(4, 4, 1), 4, 4, 0)).toThrow(RangeError);
  });
});

describe('the matrix-free operator equals the dense matting Laplacian', () => {
  const width = 8;
  const height = 7;
  const rgb = randomRgb(width, height, 11);
  const dense = denseMattingLaplacian(rgb, width, height);
  const n = width * height;

  it('the dense reference is symmetric, positive semidefinite, and annihilates constants', () => {
    let asymmetry = 0;
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n; j++) asymmetry = Math.max(asymmetry, Math.abs(dense[i * n + j] - dense[j * n + i]));
    expect(asymmetry).toBeLessThan(1e-12);
    for (let i = 0; i < n; i++) {
      let rowSum = 0;
      for (let j = 0; j < n; j++) rowSum += dense[i * n + j];
      expect(Math.abs(rowSum)).toBeLessThan(1e-10);
    }
    const random = seeded(5);
    for (let trial = 0; trial < 20; trial++) {
      const v = Array.from({ length: n }, () => random() - 0.5);
      let quad = 0;
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) quad += v[i] * dense[i * n + j] * v[j];
      expect(quad).toBeGreaterThan(-1e-9);
    }
  });

  it('matches L_UU x on a random unknown set that touches the image border', () => {
    const random = seeded(7);
    const trimap = new Uint8Array(n);
    for (let i = 0; i < n; i++)
      trimap[i] = random() < 0.45 ? TRIMAP_UNKNOWN : random() < 0.5 ? TRIMAP_FOREGROUND : TRIMAP_BACKGROUND;
    trimap[0] = TRIMAP_UNKNOWN;
    trimap[n - 1] = TRIMAP_UNKNOWN;
    const unknown = unknownOf(trimap);
    const operator = createMattingOperator(rgb, width, height, unknown);
    const x = Float64Array.from({ length: unknown.length }, () => random());
    const out = new Float64Array(unknown.length);
    operator.apply(x, out);
    for (let u = 0; u < unknown.length; u++) {
      let expected = 0;
      for (let v = 0; v < unknown.length; v++) expected += dense[unknown[u] * n + unknown[v]] * x[v];
      expect(out[u]).toBeCloseTo(expected, 10);
    }
  });

  it('matches L_UU x + L_UK alpha_K when known values are supplied', () => {
    const random = seeded(8);
    const trimap = new Uint8Array(n);
    for (let i = 0; i < n; i++)
      trimap[i] = random() < 0.4 ? TRIMAP_UNKNOWN : random() < 0.5 ? TRIMAP_FOREGROUND : TRIMAP_BACKGROUND;
    const unknown = unknownOf(trimap);
    const known = new Float64Array(n);
    for (let i = 0; i < n; i++) if (trimap[i] === TRIMAP_FOREGROUND) known[i] = 1;
    const operator = createMattingOperator(rgb, width, height, unknown);
    const x = Float64Array.from({ length: unknown.length }, () => random());
    const out = new Float64Array(unknown.length);
    operator.apply(x, out, known);
    for (let u = 0; u < unknown.length; u++) {
      let expected = 0;
      for (let j = 0; j < n; j++) {
        const value = trimap[j] === TRIMAP_UNKNOWN ? x[unknown.indexOf(j)] : known[j];
        expected += dense[unknown[u] * n + j] * value;
      }
      expect(out[u]).toBeCloseTo(expected, 10);
    }
  });

  it('the diagonal equals the dense diagonal restricted to U', () => {
    const trimap = bandTrimap(width, height, 2, 6);
    const unknown = unknownOf(trimap);
    const operator = createMattingOperator(rgb, width, height, unknown);
    const diag = operator.diagonal();
    for (let u = 0; u < unknown.length; u++) expect(diag[u]).toBeCloseTo(dense[unknown[u] * n + unknown[u]], 12);
  });
});

describe('solveMatting against the dense solution', () => {
  const width = 12;
  const height = 10;
  const random = seeded(21);
  // Colour-line scene: constant foreground and background, a smooth alpha ramp between them.
  const truth = new Float32Array(width * height);
  const rgb = new Float32Array(width * height * 3);
  const F = [0.8, 0.7, 0.2];
  const B = [0.1, 0.5, 0.9];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const t = Math.min(1, Math.max(0, (7 - x) / 5));
      truth[y * width + x] = t;
      for (let c = 0; c < 3; c++) rgb[(y * width + x) * 3 + c] = t * F[c] + (1 - t) * B[c] + (random() - 0.5) * 1e-3;
    }
  }
  const trimap = bandTrimap(width, height, 2, 8);

  it('reproduces the dense Cholesky-free solve of L_UU x = -L_UK alpha_K', () => {
    const n = width * height;
    const dense = denseMattingLaplacian(rgb, width, height);
    const unknown = unknownOf(trimap);
    const matrix = Array.from(unknown, (i) => Array.from(unknown, (j) => dense[i * n + j]));
    const rhs = Array.from(unknown, (i) => {
      let sum = 0;
      for (let j = 0; j < n; j++) if (trimap[j] === TRIMAP_FOREGROUND) sum += dense[i * n + j];
      return -sum;
    });
    const reference = solveDense(matrix, rhs);
    const result = solveMatting({ width, height, rgb, trimap }, { tolerance: 1e-12, maxIterations: 2000 });
    expect(result.status).toBe('converged');
    expect(result.alpha).not.toBeNull();
    unknown.forEach((i, u) => expect(result.alpha![i]).toBeCloseTo(Math.min(1, Math.max(0, reference[u])), 5));
  });

  it('keeps known pixels exactly 0 or 1', () => {
    const result = solveMatting({ width, height, rgb, trimap });
    for (let i = 0; i < trimap.length; i++) {
      if (trimap[i] === TRIMAP_FOREGROUND) expect(result.alpha![i]).toBe(1);
      if (trimap[i] === TRIMAP_BACKGROUND) expect(result.alpha![i]).toBe(0);
    }
  });

  it('recovers a colour-line ramp to well under the spec gate MSE', () => {
    const result = solveMatting({ width, height, rgb, trimap }, { tolerance: 1e-9, maxIterations: 2000 });
    let sum = 0;
    let count = 0;
    for (let i = 0; i < trimap.length; i++) {
      if (trimap[i] !== TRIMAP_UNKNOWN) continue;
      sum += (result.alpha![i] - truth[i]) ** 2;
      count++;
    }
    expect(sum / count).toBeLessThan(0.0025);
  });

  it('a warm start from the solution needs far fewer iterations than a cold start', () => {
    const cold = solveMatting({ width, height, rgb, trimap }, { tolerance: 1e-12, maxIterations: 2000 });
    // The solution is stored as float32, so a warm start can only be as exact as that.
    const warm = solveMatting(
      { width, height, rgb, trimap },
      { tolerance: 1e-5, maxIterations: 2000, prior: cold.alpha as Float32Array }
    );
    const coldSame = solveMatting({ width, height, rgb, trimap }, { tolerance: 1e-5, maxIterations: 2000 });
    expect(coldSame.iterations).toBeGreaterThan(5);
    expect(warm.iterations).toBeLessThan(coldSame.iterations / 2);
    expect(cold.status).toBe('converged');
  });

  it('reports max-iterations instead of claiming convergence', () => {
    const result = solveMatting({ width, height, rgb, trimap }, { maxIterations: 1, tolerance: 1e-14 });
    expect(result.status).toBe('max-iterations');
    expect(result.iterations).toBe(1);
    expect(result.relativeResidual).toBeGreaterThan(1e-14);
    expect(result.alpha).not.toBeNull();
  });

  it('returns no alpha when cancelled', () => {
    const controller = new AbortController();
    controller.abort();
    const result = solveMatting({ width, height, rgb, trimap }, { signal: controller.signal });
    expect(result.status).toBe('cancelled');
    expect(result.alpha).toBeNull();
  });

  it('a trimap without unknown pixels is trivial and returns the labels', () => {
    const labels = new Uint8Array(width * height).fill(TRIMAP_FOREGROUND);
    labels[0] = TRIMAP_BACKGROUND;
    const result = solveMatting({ width, height, rgb, trimap: labels });
    expect(result.status).toBe('trivial');
    expect(result.alpha![0]).toBe(0);
    expect(result.alpha![1]).toBe(1);
  });

  it('rejects mismatched buffers', () => {
    expect(() => solveMatting({ width, height, rgb: new Float32Array(5), trimap })).toThrow(RangeError);
    expect(() => solveMatting({ width, height, rgb, trimap: new Uint8Array(3) })).toThrow(RangeError);
    expect(() => solveMatting({ width, height, rgb, trimap }, { prior: new Float32Array(3) })).toThrow(RangeError);
  });
});

describe('hair wisps (spec acceptance gate 1, synthetic ground truth)', () => {
  it('thin 1 px and 2 px strands over a textured sky solve below the spec MSE without any FG anchor in the band', () => {
    const width = 96;
    const height = 96;
    const random = seeded(9);
    const hair = [0.75, 0.6, 0.25];
    const sky = (x: number, y: number): number[] => [
      0.25 + 0.05 * Math.sin(x * 0.3) * Math.cos(y * 0.2),
      0.5 + 0.05 * Math.sin(x * 0.25 + y * 0.1),
      0.9 + 0.04 * Math.cos(x * 0.2 - y * 0.3),
    ];
    const strands: ReadonlyArray<readonly [number, number, number]> = [
      [12, 1, 0.5],
      [24, 2, 0.8],
      [37, 1, 0.9],
      [50, 2, 0.3],
      [63, 1, 0.2],
      [76, 2, 0.6],
      [88, 1, 0.1],
    ];
    const truth = new Float32Array(width * height);
    const rgb = new Float32Array(width * height * 3);
    const trimap = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let a = y >= 60 ? 1 : 0;
        if (y < 60 && y >= 32) for (const [sx, w, alpha] of strands) if (x >= sx && x < sx + w) a = Math.max(a, alpha);
        truth[y * width + x] = a;
        const s = sky(x, y);
        for (let c = 0; c < 3; c++)
          rgb[(y * width + x) * 3 + c] = a * hair[c] + (1 - a) * s[c] + (random() - 0.5) * 1e-3;
        trimap[y * width + x] = y >= 62 ? TRIMAP_FOREGROUND : y < 26 ? TRIMAP_BACKGROUND : TRIMAP_UNKNOWN;
      }
    }
    const result = solveMatting({ width, height, rgb, trimap }, { tolerance: 1e-5, maxIterations: 4000 });
    expect(result.status).toBe('converged');
    let all = 0;
    let allCount = 0;
    let wisp = 0;
    let wispCount = 0;
    for (let i = 0; i < trimap.length; i++) {
      if (trimap[i] !== TRIMAP_UNKNOWN) continue;
      const error = (result.alpha![i] - truth[i]) ** 2;
      all += error;
      allCount++;
      if (truth[i] > 0 && truth[i] < 1) {
        wisp += error;
        wispCount++;
      }
    }
    expect(wispCount).toBeGreaterThan(30);
    expect(all / allCount).toBeLessThan(0.0025);
    expect(wisp / wispCount).toBeLessThan(0.0025);
  });
});

describe('unconstrained components', () => {
  it('anchors an island with no known pixel within reach to the prior and counts it', () => {
    const width = 16;
    const height = 16;
    const rgb = randomRgb(width, height, 31);
    const trimap = new Uint8Array(width * height).fill(TRIMAP_UNKNOWN);
    const result = solveMatting({ width, height, rgb, trimap }, { prior: new Float32Array(width * height).fill(0.8) });
    expect(result.unconstrainedCount).toBe(width * height);
    expect(result.alpha).not.toBeNull();
    for (const value of result.alpha!) expect(value).toBeCloseTo(0.8, 5);
  });

  it('the anchor weight trades smoothness for fidelity to the prior; the unanchored matte is just the null-space level', () => {
    const width = 16;
    const height = 16;
    const rgb = randomRgb(width, height, 34);
    const trimap = new Uint8Array(width * height).fill(TRIMAP_UNKNOWN);
    const prior = new Float32Array(width * height);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) prior[y * width + x] = 0.2 + (0.6 * y) / (height - 1);
    const distance = (anchorWeight: number): number => {
      const result = solveMatting(
        { width, height, rgb, trimap },
        { prior, anchorWeight, maxIterations: 2000, tolerance: 1e-9 }
      );
      expect(result.status).toBe('converged');
      let sum = 0;
      for (let i = 0; i < prior.length; i++) sum += ((result.alpha as Float32Array)[i] - prior[i]) ** 2;
      return Math.sqrt(sum / prior.length);
    };
    const free = distance(0);
    const held = distance(0.1);
    const tight = distance(1);
    expect(held).toBeLessThan(free * 0.7);
    expect(tight).toBeLessThan(held * 0.6);
  });

  it('does not anchor a band that touches known pixels', () => {
    const width = 12;
    const height = 10;
    const result = solveMatting({
      width,
      height,
      rgb: randomRgb(width, height, 32),
      trimap: bandTrimap(width, height, 2, 8),
    });
    expect(result.unconstrainedCount).toBe(0);
  });

  it('judges a component as a whole: a large unknown block bordered by known pixels is not anchored', () => {
    const width = 24;
    const height = 24;
    const trimap = new Uint8Array(width * height).fill(TRIMAP_BACKGROUND);
    for (let y = 4; y < 20; y++) for (let x = 4; x < 20; x++) trimap[y * width + x] = TRIMAP_UNKNOWN;
    const result = solveMatting({ width, height, rgb: randomRgb(width, height, 33), trimap });
    expect(result.unknownCount).toBe(16 * 16);
    expect(result.unconstrainedCount).toBe(0);
    expect(result.status === 'converged' || result.status === 'max-iterations').toBe(true);
  });
});

describe('numerical stability (spec acceptance gate 2)', () => {
  const run = (rgb: Float32Array, width: number, height: number) => {
    const trimap = bandTrimap(width, height, 8, 24);
    return solveMatting({ width, height, rgb, trimap }, { maxIterations: 400 });
  };

  it('a clipped white sky with 1e-4 sensor noise produces no NaN/Inf and alpha in [0, 1]', () => {
    const width = 32;
    const height = 24;
    const random = seeded(41);
    const rgb = new Float32Array(width * height * 3);
    for (let i = 0; i < rgb.length; i++) rgb[i] = 1 + (random() - 0.5) * 2e-4;
    const result = run(rgb, width, height);
    expect(result.status === 'converged' || result.status === 'max-iterations').toBe(true);
    expect(result.alpha).not.toBeNull();
    for (const value of result.alpha!) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });

  it('an exactly flat image (zero covariance) and an all-black image stay finite', () => {
    for (const level of [1, 0]) {
      const rgb = new Float32Array(32 * 24 * 3).fill(level);
      const result = run(rgb, 32, 24);
      expect(result.alpha).not.toBeNull();
      for (const value of result.alpha!) expect(Number.isFinite(value)).toBe(true);
    }
  });

  it('a 1e-4 noise image with a bright and a dark half solves without breakdown', () => {
    const width = 32;
    const height = 24;
    const random = seeded(42);
    const rgb = new Float32Array(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const base = x < 16 ? 0.95 : 0.04;
        for (let c = 0; c < 3; c++) rgb[(y * width + x) * 3 + c] = base + (random() - 0.5) * 2e-4;
      }
    }
    const result = run(rgb, width, height);
    expect(result.status).not.toBe('breakdown');
    expect(result.alpha).not.toBeNull();
  });
});

describe('conjugateGradient', () => {
  const diagonalOperator = (values: number[]) => (x: Float64Array, out: Float64Array) => {
    for (let i = 0; i < values.length; i++) out[i] = values[i] * x[i];
  };

  it('solves a small SPD system exactly in as many steps as distinct eigenvalues', () => {
    const result = conjugateGradient(diagonalOperator([2, 3]), Float64Array.from([2, 9]), null, { tolerance: 1e-12 });
    expect(result.status).toBe('converged');
    expect(result.iterations).toBe(2);
    expect(result.x[0]).toBeCloseTo(1, 10);
    expect(result.x[1]).toBeCloseTo(3, 10);
  });

  it('a zero right-hand side converges at iteration 0', () => {
    const result = conjugateGradient(diagonalOperator([2, 3]), new Float64Array(2), null);
    expect(result.status).toBe('converged');
    expect(result.iterations).toBe(0);
  });

  it('reports breakdown on an indefinite operator instead of clamping p.Ap', () => {
    const negative = conjugateGradient(diagonalOperator([1, -2]), Float64Array.from([1, 1]), null);
    expect(negative.status).toBe('breakdown');
    // Stopped at the first step with the untouched initial guess, not after a clamped giant step.
    expect(negative.iterations).toBe(0);
    expect(Array.from(negative.x)).toEqual([0, 0]);
    const singular = conjugateGradient(diagonalOperator([1, -1]), Float64Array.from([1, 1]), null);
    expect(singular.status).toBe('breakdown');
  });

  it('reports breakdown on a non-finite right-hand side', () => {
    const result = conjugateGradient(diagonalOperator([1, 1]), Float64Array.from([Number.NaN, 1]), null);
    expect(result.status).toBe('breakdown');
  });

  it('honours a diagonal preconditioner and an initial guess', () => {
    const a = [1, 100];
    const cold = conjugateGradient(diagonalOperator(a), Float64Array.from([1, 100]), Float64Array.from([1, 0.01]), {
      tolerance: 1e-12,
    });
    expect(cold.iterations).toBe(1); // the Jacobi preconditioner makes this operator the identity
    const warm = conjugateGradient(diagonalOperator(a), Float64Array.from([1, 100]), null, {
      initial: Float64Array.from([1, 1]),
      tolerance: 1e-12,
    });
    expect(warm.iterations).toBe(0);
  });
});

describe('input length validation', () => {
  const identity = (x: Float64Array, out: Float64Array): void => {
    out.set(x);
  };

  it('conjugateGradient rejects mismatched initial and inverseDiagonal lengths', () => {
    const b = new Float64Array(10).fill(1);
    expect(() => conjugateGradient(identity, b, null, { initial: new Float64Array(5) })).toThrow(RangeError);
    expect(() => conjugateGradient(identity, b, new Float64Array(5))).toThrow(RangeError);
  });

  it('buildWindowStats rejects an active mask of the wrong length', () => {
    expect(() => buildWindowStats(new Float32Array(5 * 5 * 3), 5, 5, undefined, new Uint8Array(3))).toThrow(RangeError);
  });
});
