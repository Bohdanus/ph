import { describe, expect, it } from 'vitest';

import {
  TRIMAP_BACKGROUND,
  TRIMAP_FOREGROUND,
  TRIMAP_UNKNOWN,
  createMattingOperator,
  denseMattingLaplacian,
  solveMatting,
} from '../matting-laplacian.ts';
import type { MattingInput } from '../matting-laplacian.ts';
import {
  FEATURE_DIMENSIONS,
  MATTING_KNN_DEFAULTS,
  buildKdTree,
  buildKnnSoftAnchors,
  createKdSearch,
  writeKnnFeature,
} from '../matting-knn.ts';
import type { MattingKnnSoftAnchors } from '../matting-knn.ts';

// Recorded values, see the tests that use them. PINNED_PLAIN comes from the solver as it was BEFORE the
// softAnchors option existed (the commit this slice branches from); PINNED_KNN from this module with its
// documented defaults. Both are on the hair-loop scene below. Re-record only on a deliberate change.
const PINNED_PLAIN = { iterations: 53, alpha: '0b2854cb' };
const PINNED_KNN = {
  full: '93971fc1',
  subsampled: '7c09c113',
  subsampledOdd: '8f23b529',
  counts: { anchors: 316, boundary: 316, anchored: 299 },
};

const seeded = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
};

type Colour = readonly [number, number, number];

const HAIR: Colour = [0.05, 0.04, 0.03];
const SKY: Colour = [0.8, 0.85, 0.95];
/** Oklab midpoint of HAIR and SKY: about 0.3 Oklab distance from each. */
const MID: Colour = [0.2731239573161126, 0.2683550934627922, 0.27198186758668963];

/** FNV-1a over the bytes of typed arrays: a cheap pin for "the same bytes". */
const fnv = (...arrays: ArrayBufferView[]): string => {
  let h = 0x811c9dc5;
  for (const array of arrays) {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
};

const unknownOf = (trimap: Uint8Array): Int32Array => {
  const list: number[] = [];
  trimap.forEach((label, i) => {
    if (label !== TRIMAP_BACKGROUND && label !== TRIMAP_FOREGROUND) list.push(i);
  });
  return Int32Array.from(list);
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

/** Smallest Cholesky pivot of a symmetric matrix; a value <= 0 means it is not positive definite. */
const choleskyMinPivot = (matrix: number[][]): number => {
  const n = matrix.length;
  const l = matrix.map((row) => row.slice());
  let min = Infinity;
  for (let j = 0; j < n; j++) {
    let d = l[j][j];
    for (let k = 0; k < j; k++) d -= l[j][k] * l[j][k];
    min = Math.min(min, d);
    if (!(d > 0)) return d;
    const root = Math.sqrt(d);
    l[j][j] = root;
    for (let i = j + 1; i < n; i++) {
      let v = l[i][j];
      for (let k = 0; k < j; k++) v -= l[i][k] * l[j][k];
      l[i][j] = v / root;
    }
  }
  return min;
};

/** Random small image with a random trimap that has both classes and a few unknown pixels. */
const smallProblem = (width: number, height: number, seed: number, unknownShare = 0.4) => {
  const random = seeded(seed);
  const rgb = new Float32Array(width * height * 3);
  for (let i = 0; i < rgb.length; i++) rgb[i] = random();
  const trimap = new Uint8Array(width * height);
  for (let i = 0; i < trimap.length; i++) {
    trimap[i] = random() < unknownShare ? TRIMAP_UNKNOWN : random() < 0.5 ? TRIMAP_FOREGROUND : TRIMAP_BACKGROUND;
  }
  trimap[0] = TRIMAP_FOREGROUND;
  trimap[trimap.length - 1] = TRIMAP_BACKGROUND;
  return { width, height, rgb, trimap, random };
};

/** The unclamped solution of (L_UU + diag(W)) x = -L_UK alpha_K + W t, by dense elimination. */
const denseSolution = (
  problem: { width: number; height: number; rgb: Float32Array; trimap: Uint8Array },
  soft: { weight: ArrayLike<number>; target: ArrayLike<number> }
): number[] => {
  const { width, height, rgb, trimap } = problem;
  const n = width * height;
  const dense = denseMattingLaplacian(rgb, width, height);
  const unknown = unknownOf(trimap);
  const matrix = Array.from(unknown, (i, a) =>
    Array.from(unknown, (j, b) => dense[i * n + j] + (a === b ? soft.weight[a] : 0))
  );
  const rhs = Array.from(unknown, (i, a) => {
    let sum = 0;
    for (let j = 0; j < n; j++) if (trimap[j] === TRIMAP_FOREGROUND) sum += dense[i * n + j];
    return -sum + soft.weight[a] * soft.target[a];
  });
  return solveDense(matrix, rhs);
};

// ---------------------------------------------------------------------------------------------------
// The hair-loop scene
// ---------------------------------------------------------------------------------------------------

const REGION_BACKGROUND = 0;
const REGION_RING = 1;
const REGION_OUTER_EDGE = 2;
const REGION_INNER_EDGE = 3;
const REGION_ISLAND = 4;

interface RingScene extends MattingInput {
  rgb: Float32Array;
  trimap: Uint8Array;
  truth: Float32Array;
  region: Uint8Array;
}

// SCENE-BEGIN
/**
 * A hair loop. A 3 px definite-foreground ring (radius 10 to 13 px at 64 px) encloses an island of
 * `islandColour`. Inside the ring the matte falls from 1 to `islandAlpha` over 3 px of unknown edge
 * pixels (the loop's anti-aliased inner rim), then the island interior is unknown. Outside the ring there
 * is a 3 px unknown rim and then definite background of sky colour, far from the island. No definite
 * pixel lies within Chebyshev distance 2 of the island interior (asserted below). Distances use sqrt of
 * an exact integer, so the scene is the same on every engine.
 */
const ringScene = (islandColour: Colour, islandAlpha: number, size = 64): RingScene => {
  const random = seeded(77);
  const scale = size / 64;
  const centre = (size - 1) / 2;
  const innerEdgeStart = 7 * scale;
  const ringStart = 10 * scale;
  const ringEnd = 13 * scale;
  const backgroundStart = 16 * scale;
  const count = size * size;
  const rgb = new Float32Array(count * 3);
  const trimap = new Uint8Array(count);
  const truth = new Float32Array(count);
  const region = new Uint8Array(count);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const r = Math.sqrt((x - centre) * (x - centre) + (y - centre) * (y - centre));
      let alpha: number;
      let behind: Colour = SKY;
      if (r >= backgroundStart) {
        alpha = 0;
        trimap[i] = TRIMAP_BACKGROUND;
        region[i] = REGION_BACKGROUND;
      } else if (r >= ringEnd) {
        alpha = Math.min(1, (backgroundStart - r) / (3 * scale));
        trimap[i] = TRIMAP_UNKNOWN;
        region[i] = REGION_OUTER_EDGE;
      } else if (r >= ringStart) {
        alpha = 1;
        trimap[i] = TRIMAP_FOREGROUND;
        region[i] = REGION_RING;
      } else if (r >= innerEdgeStart) {
        behind = islandColour;
        alpha = islandAlpha + (1 - islandAlpha) * Math.min(1, Math.max(0, (r - innerEdgeStart) / (3 * scale)));
        trimap[i] = TRIMAP_UNKNOWN;
        region[i] = REGION_INNER_EDGE;
      } else {
        behind = islandColour;
        alpha = islandAlpha;
        trimap[i] = TRIMAP_UNKNOWN;
        region[i] = REGION_ISLAND;
      }
      truth[i] = alpha;
      for (let c = 0; c < 3; c++) {
        // Hair composited over whatever is behind it: sky outside the ring, the island colour inside.
        // The interior is the island colour itself (an island that is hair colour is just hair).
        const base =
          region[i] === REGION_ISLAND && islandAlpha === 1
            ? HAIR[c]
            : region[i] === REGION_ISLAND
              ? behind[c]
              : alpha * HAIR[c] + (1 - alpha) * behind[c];
        rgb[i * 3 + c] = base + (random() - 0.5) * 1e-3;
      }
    }
  }
  return { width: size, height: size, rgb, trimap, truth, region };
};
// SCENE-END

const regionStats = (scene: RingScene, alpha: Float32Array, region: number, reference?: Float32Array) => {
  let sum = 0;
  let count = 0;
  let min = Infinity;
  let max = -Infinity;
  let worstTruth = 0;
  let worstReference = 0;
  for (let i = 0; i < alpha.length; i++) {
    if (scene.region[i] !== region) continue;
    sum += alpha[i];
    count++;
    min = Math.min(min, alpha[i]);
    max = Math.max(max, alpha[i]);
    worstTruth = Math.max(worstTruth, Math.abs(alpha[i] - scene.truth[i]));
    if (reference) worstReference = Math.max(worstReference, Math.abs(alpha[i] - reference[i]));
  }
  return { mean: sum / count, min, max, count, worstTruth, worstReference };
};

const chebyshevToDefinite = (scene: RingScene, i: number): number => {
  const x = i % scene.width;
  const y = (i - x) / scene.width;
  let best = Infinity;
  for (let ny = 0; ny < scene.height; ny++) {
    for (let nx = 0; nx < scene.width; nx++) {
      const label = scene.trimap[ny * scene.width + nx];
      if (label === TRIMAP_BACKGROUND || label === TRIMAP_FOREGROUND) {
        best = Math.min(best, Math.max(Math.abs(nx - x), Math.abs(ny - y)));
      }
    }
  }
  return best;
};

const softOf = (result: { softAnchors: MattingKnnSoftAnchors | null }): MattingKnnSoftAnchors => {
  if (!result.softAnchors) throw new Error('expected soft anchors');
  return result.softAnchors;
};

describe('KEY: an island enclosed by a hair loop (spec section 4.2 item 3)', () => {
  const sky = ringScene(SKY, 0);
  const skyPlain = solveMatting(sky);
  const skyKnn = buildKnnSoftAnchors(sky);
  const skyAnchored = solveMatting(sky, { softAnchors: softOf(skyKnn) });

  it('the island interior really has no definite pixel within Chebyshev distance 2', () => {
    let interior = 0;
    for (let i = 0; i < sky.region.length; i++) {
      if (sky.region[i] !== REGION_ISLAND) continue;
      interior++;
      expect(chebyshevToDefinite(sky, i)).toBeGreaterThan(2);
    }
    expect(interior).toBeGreaterThan(100);
  });

  it('WITHOUT soft anchors the enclosed sky is filled in as opaque hair (alpha 1), and the weak anchor never fires', () => {
    expect(skyPlain.status).toBe('converged');
    // The component is bordered by foreground only, so the unique minimiser of the matting energy is
    // alpha = 1 everywhere inside (constants are in the null space of L). It is NOT the 0.5 prior:
    // the weak prior anchor applies only to a component with no known pixel within reach.
    expect(skyPlain.unconstrainedCount).toBe(0);
    const island = regionStats(sky, skyPlain.alpha as Float32Array, REGION_ISLAND);
    expect(island.min).toBeGreaterThan(0.99);
    const inner = regionStats(sky, skyPlain.alpha as Float32Array, REGION_INNER_EDGE);
    expect(inner.worstTruth).toBeGreaterThan(0.9);
  });

  it('WITH the KNN soft anchors the island is background and the loop rim recovers its ramp', () => {
    expect(skyKnn.status).toBe('ready');
    expect(skyAnchored.status).toBe('converged');
    expect(skyAnchored.unconstrainedCount).toBe(0);
    // Converged means the relative residual reached the default 1e-6 target; no breakdown, bounded work.
    expect(skyAnchored.relativeResidual).toBeLessThanOrEqual(1e-6);
    expect(skyAnchored.iterations).toBeLessThan(100);
    const alpha = skyAnchored.alpha as Float32Array;
    const island = regionStats(sky, alpha, REGION_ISLAND);
    expect(island.max).toBeLessThan(0.01);
    const inner = regionStats(sky, alpha, REGION_INNER_EDGE);
    expect(inner.worstTruth).toBeLessThan(0.03);
    expect(inner.count).toBeGreaterThan(100);
  });

  it('the pixels that were already well posed (the outer rim) and the known pixels are not disturbed', () => {
    const alpha = skyAnchored.alpha as Float32Array;
    const outer = regionStats(sky, alpha, REGION_OUTER_EDGE, skyPlain.alpha as Float32Array);
    expect(outer.worstReference).toBeLessThan(0.005);
    expect(outer.worstTruth).toBeLessThan(0.01);
    for (let i = 0; i < alpha.length; i++) {
      if (sky.region[i] === REGION_RING) expect(alpha[i]).toBe(1);
      if (sky.region[i] === REGION_BACKGROUND) expect(alpha[i]).toBe(0);
    }
  });

  it('an island of HAIR colour goes to foreground, with or without the anchors (no regression)', () => {
    const scene = ringScene(HAIR, 1);
    const plain = solveMatting(scene);
    const knn = buildKnnSoftAnchors(scene);
    const soft = softOf(knn);
    const anchored = solveMatting(scene, { softAnchors: soft });
    expect(anchored.status).toBe('converged');
    for (const result of [plain, anchored]) {
      const island = regionStats(scene, result.alpha as Float32Array, REGION_ISLAND);
      expect(island.min).toBeGreaterThan(0.99);
      expect(island.max).toBeLessThanOrEqual(1);
    }
    // The anchors were actually there and agreed with the border: foreground anchors, target 1.
    expect(knn.anchoredCount).toBeGreaterThan(100);
    let islandAnchors = 0;
    unknownOf(scene.trimap).forEach((pixel, u) => {
      if (scene.region[pixel] === REGION_ISLAND && soft.weight[u] > 0) {
        islandAnchors++;
        expect(soft.target[u]).toBe(1);
      }
    });
    expect(islandAnchors).toBeGreaterThan(100);
  });

  it('an island colour that is farther than the kernel radius from both classes is left as the solver had it', () => {
    const scene = ringScene(MID, 0.5);
    const plain = solveMatting(scene);
    const knn = buildKnnSoftAnchors(scene);
    const soft = softOf(knn);
    const anchored = solveMatting(scene, { softAnchors: soft });
    unknownOf(scene.trimap).forEach((pixel, u) => {
      if (scene.region[pixel] === REGION_ISLAND) expect(soft.weight[u]).toBe(0);
    });
    const island = regionStats(scene, anchored.alpha as Float32Array, REGION_ISLAND, plain.alpha as Float32Array);
    expect(island.worstReference).toBeLessThan(1e-3);
  });

  it('a mid colour with a wide kernel and no position term gets a mid-range matte, inside [0, 1]', () => {
    const scene = ringScene(MID, 0.5);
    const knn = buildKnnSoftAnchors(scene, { kernelRadius: 0.5, positionWeight: 0, k: 256 });
    const anchored = solveMatting(scene, { softAnchors: softOf(knn) });
    expect(anchored.status).toBe('converged');
    const island = regionStats(scene, anchored.alpha as Float32Array, REGION_ISLAND);
    // Two classes at about the same colour distance and K covering most anchors: the kernel-weighted
    // target is a mixture of 0 and 1. (A small K would let the noisier class win the nearest slots.)
    expect(island.mean).toBeGreaterThan(0.25);
    expect(island.mean).toBeLessThan(0.75);
    for (const value of anchored.alpha as Float32Array) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });

  it('the unclamped solutions of all three islands stay inside [0, 1] (dense reference on a 32 px scene)', () => {
    const cases: Array<[Colour, number, object]> = [
      [SKY, 0, {}],
      [HAIR, 1, {}],
      [MID, 0.5, { kernelRadius: 0.5, positionWeight: 0 }],
    ];
    for (const [colour, alpha, options] of cases) {
      const scene = ringScene(colour, alpha, 32);
      const x = denseSolution(scene, softOf(buildKnnSoftAnchors(scene, options)));
      expect(x.length).toBeGreaterThan(100);
      for (const value of x) {
        expect(value).toBeGreaterThan(-0.02);
        expect(value).toBeLessThan(1.02);
      }
    }
  });

  it('works at twice the size: position is normalised by the diagonal', () => {
    const big = ringScene(SKY, 0, 128);
    const result = solveMatting(big, { softAnchors: softOf(buildKnnSoftAnchors(big)) });
    expect(result.status).toBe('converged');
    expect(regionStats(big, result.alpha as Float32Array, REGION_ISLAND).max).toBeLessThan(0.01);
  });

  it('leaves well-posed thin strands inside the spec MSE gate (the wisps fixture of the solver tests)', () => {
    const width = 96;
    const height = 96;
    const random = seeded(9);
    const hair = [0.75, 0.6, 0.25];
    const skyAt = (x: number, y: number): number[] => [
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
        const s = skyAt(x, y);
        for (let c = 0; c < 3; c++)
          rgb[(y * width + x) * 3 + c] = a * hair[c] + (1 - a) * s[c] + (random() - 0.5) * 1e-3;
        trimap[y * width + x] = y >= 62 ? TRIMAP_FOREGROUND : y < 26 ? TRIMAP_BACKGROUND : TRIMAP_UNKNOWN;
      }
    }
    const input = { width, height, rgb, trimap };
    const knn = buildKnnSoftAnchors(input);
    expect(knn.anchoredCount).toBeGreaterThan(1000);
    const result = solveMatting(input, { tolerance: 1e-5, maxIterations: 4000, softAnchors: softOf(knn) });
    expect(result.status).toBe('converged');
    let all = 0;
    let allCount = 0;
    let wisp = 0;
    let wispCount = 0;
    for (let i = 0; i < trimap.length; i++) {
      if (trimap[i] !== TRIMAP_UNKNOWN) continue;
      const error = ((result.alpha as Float32Array)[i] - truth[i]) ** 2;
      all += error;
      allCount++;
      if (truth[i] > 0 && truth[i] < 1) {
        wisp += error;
        wispCount++;
      }
    }
    expect(all / allCount).toBeLessThan(0.0025);
    expect(wisp / wispCount).toBeLessThan(0.0025);
  });
});

// ---------------------------------------------------------------------------------------------------
// The solver hook
// ---------------------------------------------------------------------------------------------------

describe('solveMatting softAnchors hook', () => {
  const problem = smallProblem(9, 8, 5);
  const unknown = unknownOf(problem.trimap);
  const weightRandom = seeded(99);
  const weight = Float64Array.from(unknown, () => weightRandom() * 0.8);
  const target = Float64Array.from(unknown, () => weightRandom());

  it('the converged solution is the dense solve of (L_UU + diag W) x = -L_UK alpha_K + W t', () => {
    const reference = denseSolution(problem, { weight, target });
    const result = solveMatting(problem, {
      softAnchors: { weight, target },
      tolerance: 1e-12,
      maxIterations: 2000,
    });
    expect(result.status).toBe('converged');
    unknown.forEach((pixel, u) => expect(result.alpha![pixel]).toBeCloseTo(Math.min(1, Math.max(0, reference[u])), 5));
    // And it differs from the solve without them, so the comparison above is not vacuous.
    const plain = solveMatting(problem, { tolerance: 1e-12, maxIterations: 2000 });
    let difference = 0;
    unknown.forEach((pixel) => {
      difference = Math.max(difference, Math.abs(plain.alpha![pixel] - result.alpha![pixel]));
    });
    expect(difference).toBeGreaterThan(0.05);
  });

  it('one preconditioned CG step equals the hand-computed step: operator, diagonal and right-hand side all carry W', () => {
    const { width, height, rgb, trimap } = problem;
    const n = width * height;
    const dense = denseMattingLaplacian(rgb, width, height);
    const m = unknown.length;
    const a = Array.from(unknown, (i, r) =>
      Array.from(unknown, (j, c) => dense[i * n + j] + (r === c ? weight[r] : 0))
    );
    const b = Array.from(unknown, (i, r) => {
      let sum = 0;
      for (let j = 0; j < n; j++) if (trimap[j] === TRIMAP_FOREGROUND) sum += dense[i * n + j];
      return -sum + weight[r] * target[r];
    });
    const x0 = new Array<number>(m).fill(0.5);
    const r0 = b.map((value, r) => value - a[r].reduce((s, v, c) => s + v * x0[c], 0));
    const z0 = r0.map((value, r) => value / a[r][r]);
    const rz = r0.reduce((s, value, r) => s + value * z0[r], 0);
    const ap = a.map((row) => row.reduce((s, v, c) => s + v * z0[c], 0));
    const pap = z0.reduce((s, value, r) => s + value * ap[r], 0);
    const step = rz / pap;
    const x1 = x0.map((value, r) => value + step * z0[r]);
    const result = solveMatting(problem, {
      softAnchors: { weight, target },
      maxIterations: 1,
      tolerance: 1e-14,
    });
    expect(result.status).toBe('max-iterations');
    expect(result.iterations).toBe(1);
    unknown.forEach((pixel, u) => expect(result.alpha![pixel]).toBeCloseTo(Math.min(1, Math.max(0, x1[u])), 6));
  });

  it('weights of zero reproduce the solve without the option bit for bit, whatever the targets are', () => {
    const scenes: Array<[string, MattingInput, object]> = [
      ['hair loop', ringScene(SKY, 0), {}],
      ['random band', problem, { tolerance: 1e-10, maxIterations: 1000 }],
      [
        'all unknown with a prior (weak anchor active)',
        {
          width: 8,
          height: 8,
          rgb: smallProblem(8, 8, 3).rgb,
          trimap: new Uint8Array(64).fill(TRIMAP_UNKNOWN),
        },
        { prior: new Float32Array(64).fill(0.8) },
      ],
      [
        'all unknown, weak anchor weight not positive (a zero soft weight must not touch it)',
        {
          width: 8,
          height: 8,
          rgb: smallProblem(8, 8, 3).rgb,
          trimap: new Uint8Array(64).fill(TRIMAP_UNKNOWN),
        },
        { prior: new Float32Array(64).fill(0.8), anchorWeight: -1e-3, maxIterations: 40 },
      ],
    ];
    for (const [name, input, options] of scenes) {
      const count = unknownOf(input.trimap).length;
      const plain = solveMatting(input, options);
      const zero = solveMatting(input, {
        ...options,
        softAnchors: { weight: new Float32Array(count), target: new Float32Array(count).fill(0.3) },
      });
      const omitted = solveMatting(input, { ...options, softAnchors: undefined });
      expect(fnv(zero.alpha as Float32Array), name).toBe(fnv(plain.alpha as Float32Array));
      expect(fnv(omitted.alpha as Float32Array), name).toBe(fnv(plain.alpha as Float32Array));
      expect({ ...zero, alpha: null }, name).toEqual({ ...plain, alpha: null });
      expect(zero.relativeResidual, name).toBe(plain.relativeResidual);
    }
  });

  it('solving without the option reproduces the bytes the solver produced before the option existed', () => {
    const plain = solveMatting(ringScene(SKY, 0));
    expect(plain.iterations).toBe(PINNED_PLAIN.iterations);
    expect(fnv(plain.alpha as Float32Array)).toBe(PINNED_PLAIN.alpha);
  });

  it('the soft-anchored operator is symmetric and positive definite where L_UU alone is singular', () => {
    const width = 6;
    const height = 6;
    const rgb = smallProblem(width, height, 8).rgb;
    const n = width * height;
    const dense = denseMattingLaplacian(rgb, width, height);
    const matrix = (diagonal: number): number[][] =>
      Array.from({ length: n }, (_row, i) =>
        Array.from({ length: n }, (_col, j) => dense[i * n + j] + (i === j ? diagonal : 0))
      );
    // Every pixel unknown: L has the constant vector in its null space, so it is only semidefinite.
    expect(choleskyMinPivot(matrix(0))).toBeLessThan(1e-9);
    const withW = matrix(1e-3);
    let asymmetry = 0;
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n; j++) asymmetry = Math.max(asymmetry, Math.abs(withW[i][j] - withW[j][i]));
    expect(asymmetry).toBeLessThan(1e-12);
    // L is PSD, so every Cholesky pivot of L + 1e-3 I is at least 1e-3.
    expect(choleskyMinPivot(withW)).toBeGreaterThan(1e-3 * 0.99);
  });

  it('createMattingOperator.apply plus the soft diagonal equals (L_UU + diag W) x element by element', () => {
    const { width, height, rgb } = problem;
    const n = width * height;
    const dense = denseMattingLaplacian(rgb, width, height);
    const operator = createMattingOperator(rgb, width, height, unknown);
    const random = seeded(21);
    const x = Float64Array.from(unknown, () => random() - 0.5);
    const out = new Float64Array(unknown.length);
    operator.apply(x, out);
    unknown.forEach((i, a) => {
      let expected = weight[a] * x[a];
      unknown.forEach((j, b) => {
        expected += dense[i * n + j] * x[b];
      });
      expect(out[a] + weight[a] * x[a]).toBeCloseTo(expected, 10);
    });
    // xAx > 0 for random non-zero x (positive definite on the unknown set of this problem).
    for (let trial = 0; trial < 20; trial++) {
      const v = Float64Array.from(unknown, () => random() - 0.5);
      operator.apply(v, out);
      let quad = 0;
      unknown.forEach((_, a) => {
        quad += v[a] * (out[a] + weight[a] * v[a]);
      });
      expect(quad).toBeGreaterThan(0);
    }
  });

  it('CG never reports breakdown with random non-negative soft anchors', () => {
    for (let seedValue = 1; seedValue <= 12; seedValue++) {
      const p = smallProblem(10, 9, 100 + seedValue, 0.7);
      const count = unknownOf(p.trimap).length;
      const w = Float32Array.from({ length: count }, () => (p.random() < 0.5 ? 0 : p.random() * 3));
      const t = Float32Array.from({ length: count }, () => p.random());
      const result = solveMatting(p, { softAnchors: { weight: w, target: t }, maxIterations: 1500 });
      expect(result.status).not.toBe('breakdown');
      expect(result.alpha).not.toBeNull();
    }
  });

  it('validates lengths, finiteness and sign, and does so even when the unknown set is empty', () => {
    const count = unknown.length;
    const ok = { weight: new Float32Array(count), target: new Float32Array(count) };
    expect(() => solveMatting(problem, { softAnchors: ok })).not.toThrow();
    expect(() =>
      solveMatting(problem, { softAnchors: { weight: new Float32Array(count - 1), target: ok.target } })
    ).toThrow(RangeError);
    expect(() =>
      solveMatting(problem, { softAnchors: { weight: ok.weight, target: new Float32Array(count + 1) } })
    ).toThrow(RangeError);
    // A longer weight with a matching target and a shorter target with a matching weight are also wrong.
    expect(() =>
      solveMatting(problem, { softAnchors: { weight: new Float32Array(count + 1), target: ok.target } })
    ).toThrow(RangeError);
    expect(() =>
      solveMatting(problem, { softAnchors: { weight: ok.weight, target: new Float32Array(count - 1) } })
    ).toThrow(RangeError);
    const bad = (mutate: (w: Float32Array, t: Float32Array) => void) => {
      const w = new Float32Array(count);
      const t = new Float32Array(count);
      mutate(w, t);
      return () => solveMatting(problem, { softAnchors: { weight: w, target: t } });
    };
    expect(bad((w) => (w[count - 1] = -1e-9))).toThrow(RangeError);
    expect(bad((w) => (w[0] = Number.NaN))).toThrow(RangeError);
    expect(bad((w) => (w[1] = Number.POSITIVE_INFINITY))).toThrow(RangeError);
    expect(bad((_, t) => (t[0] = Number.NaN))).toThrow(RangeError);
    expect(bad((_, t) => (t[count - 1] = Number.NEGATIVE_INFINITY))).toThrow(RangeError);
    const allKnown = new Uint8Array(12).fill(TRIMAP_FOREGROUND);
    const trivial = { width: 4, height: 3, rgb: new Float32Array(36), trimap: allKnown };
    expect(solveMatting(trivial, { softAnchors: { weight: [], target: [] } }).status).toBe('trivial');
    expect(() => solveMatting(trivial, { softAnchors: { weight: [1], target: [0] } })).toThrow(RangeError);
  });

  it('accepts plain arrays and typed arrays of any numeric type', () => {
    const count = unknown.length;
    const fromArray = solveMatting(problem, {
      softAnchors: {
        weight: Array.from({ length: count }, () => 0.25),
        target: Array.from({ length: count }, () => 0.75),
      },
    });
    const fromFloat64 = solveMatting(problem, {
      softAnchors: { weight: new Float64Array(count).fill(0.25), target: new Float64Array(count).fill(0.75) },
    });
    expect(fnv(fromArray.alpha as Float32Array)).toBe(fnv(fromFloat64.alpha as Float32Array));
  });

  describe('interaction with the weak anchor of an unconstrained component', () => {
    const width = 8;
    const height = 8;
    const rgb = smallProblem(width, height, 3).rgb;
    const trimap = new Uint8Array(width * height).fill(TRIMAP_UNKNOWN);
    const count = width * height;
    const prior = new Float32Array(count).fill(0.8);
    const run = (w: number, t: number, anchorWeight?: number) =>
      solveMatting(
        { width, height, rgb, trimap },
        {
          prior,
          anchorWeight,
          tolerance: 1e-12,
          maxIterations: 3000,
          softAnchors: { weight: new Float64Array(count).fill(w), target: new Float64Array(count).fill(t) },
        }
      );

    it('a soft anchor at least as stiff as the weak one takes over: the pixel lands on the soft target, not between', () => {
      const result = run(0.05, 0.2);
      expect(result.status).toBe('converged');
      // The matting energy of a constant is zero, so the level is the soft target exactly. With the weak
      // prior still active it would be (0.05 * 0.2 + 1e-3 * 0.8) / 0.051 = 0.2118.
      for (const value of result.alpha as Float32Array) expect(value).toBeCloseTo(0.2, 4);
      expect(result.unconstrainedCount).toBe(count);
    });

    it('a softer anchor keeps the weak one: the level is the stiffness-weighted mean of target and prior', () => {
      const result = run(5e-4, 0.2); // below the default weak weight 1e-3
      expect(result.status).toBe('converged');
      const expected = (5e-4 * 0.2 + 1e-3 * 0.8) / (5e-4 + 1e-3);
      for (const value of result.alpha as Float32Array) expect(value).toBeCloseTo(expected, 4);
    });

    it('the hand-over threshold is the anchor weight: equal stiffness hands over, a hair less does not', () => {
      const equal = run(2e-3, 0.2, 2e-3);
      for (const value of equal.alpha as Float32Array) expect(value).toBeCloseTo(0.2, 4);
      const less = run(1.9e-3, 0.2, 2e-3);
      const expected = (1.9e-3 * 0.2 + 2e-3 * 0.8) / (1.9e-3 + 2e-3);
      for (const value of less.alpha as Float32Array) expect(value).toBeCloseTo(expected, 4);
    });

    it('zero stiffness with a zero weak anchor does not hand over, and the count is unchanged', () => {
      const result = run(0, 0.2, 0);
      expect(result.unconstrainedCount).toBe(count);
    });
  });
});

// ---------------------------------------------------------------------------------------------------
// The builder
// ---------------------------------------------------------------------------------------------------

describe('writeKnnFeature', () => {
  it('is Oklab of linear RGB (Ottosson reference values) followed by the scaled position', () => {
    const out = new Float64Array(10);
    writeKnnFeature(out, 5, 1, 0, 0, 3, 4, 0.5);
    expect(out[5]).toBeCloseTo(0.6279553606, 6);
    expect(out[6]).toBeCloseTo(0.2248630684, 6);
    expect(out[7]).toBeCloseTo(0.1258462985, 6);
    expect(out[8]).toBe(1.5);
    expect(out[9]).toBe(2);
    expect(Array.from(out.slice(0, 5))).toEqual([0, 0, 0, 0, 0]);
    writeKnnFeature(out, 0, 1, 1, 1, 0, 0, 1);
    expect(out[0]).toBeCloseTo(1, 6);
    expect(Math.abs(out[1])).toBeLessThan(1e-6);
    expect(Math.abs(out[2])).toBeLessThan(1e-6);
    writeKnnFeature(out, 0, 0, 0, 0, 0, 0, 1);
    expect(out[0]).toBe(0);
  });

  it('rejects a colour that is not finite', () => {
    const out = new Float64Array(5);
    expect(() => writeKnnFeature(out, 0, Number.NaN, 0, 0, 0, 0, 1)).toThrow(RangeError);
    expect(() => writeKnnFeature(out, 0, 0, Number.POSITIVE_INFINITY, 0, 0, 0, 1)).toThrow(RangeError);
    expect(() => writeKnnFeature(out, 0, 0, 0, Number.NEGATIVE_INFINITY, 0, 0, 1)).toThrow(RangeError);
  });

  it('handles HDR values above 1 and out-of-gamut negatives without producing NaN', () => {
    const out = new Float64Array(5);
    writeKnnFeature(out, 0, 8, 2, 0.5, 0, 0, 1);
    for (const value of out) expect(Number.isFinite(value)).toBe(true);
    writeKnnFeature(out, 0, -0.1, 0.2, 0.3, 0, 0, 1);
    for (const value of out) expect(Number.isFinite(value)).toBe(true);
  });
});

describe('KD-tree', () => {
  const bruteForce = (points: Float64Array, dims: number, query: Float64Array, k: number, maxDistSq: number) => {
    const rows: Array<[number, number]> = [];
    for (let id = 0; id < points.length / dims; id++) {
      let d2 = 0;
      for (let d = 0; d < dims; d++) d2 += (query[d] - points[id * dims + d]) ** 2;
      if (d2 < maxDistSq) rows.push([d2, id]);
    }
    rows.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return rows.slice(0, k);
  };

  it('matches brute force on random 5-D data, including duplicates and a radius bound', () => {
    const random = seeded(4);
    const count = 700;
    const points = new Float64Array(count * 5);
    for (let i = 0; i < points.length; i++) points[i] = Math.round(random() * 12) / 12; // many exact ties
    const tree = buildKdTree(points, 5);
    for (const [k, maxDistSq] of [
      [1, Infinity],
      [8, Infinity],
      [8, 0.15],
      [50, 0.5],
      [1000, Infinity],
    ] as const) {
      const search = createKdSearch(tree, k, maxDistSq);
      for (let q = 0; q < 60; q++) {
        const query = Float64Array.from(
          { length: 5 },
          () => Math.round(random() * 12) / 12 + (q % 3 === 0 ? 0 : 0.013)
        );
        const found = search.nearest(query);
        const expected = bruteForce(points, 5, query, k, maxDistSq);
        expect(found).toBe(expected.length);
        for (let n = 0; n < found; n++) {
          expect(search.ids[n]).toBe(expected[n][1]);
          expect(search.distSq[n]).toBe(expected[n][0]);
        }
      }
    }
  });

  it('breaks exact ties by anchor id, whatever the tree shape', () => {
    const points = new Float64Array(40 * 2).fill(0.5); // 40 identical points
    const tree = buildKdTree(points, 2);
    const search = createKdSearch(tree, 5, Infinity);
    expect(search.nearest(Float64Array.from([0.5, 0.5]))).toBe(5);
    expect(Array.from(search.ids)).toEqual([0, 1, 2, 3, 4]);
    // Values 0, 2, 1, 3 for ids 0..3: a query at 1.5 is 0.5 from id 1 (value 2) and id 2 (value 1).
    const line = Float64Array.from([0, 2, 1, 3]);
    const lineSearch = createKdSearch(buildKdTree(line, 1), 1, Infinity);
    expect(lineSearch.nearest(Float64Array.from([1.5]))).toBe(1);
    expect(lineSearch.ids[0]).toBe(1);
  });

  it('an empty tree, a radius that excludes everything and a point exactly on the radius find nothing', () => {
    const empty = buildKdTree(new Float64Array(0), 3);
    expect(empty.size).toBe(0);
    expect(createKdSearch(empty, 4, Infinity).nearest(new Float64Array(3))).toBe(0);
    const tree = buildKdTree(Float64Array.from([0, 0, 3, 4]), 2);
    expect(createKdSearch(tree, 4, 1).nearest(Float64Array.from([10, 10]))).toBe(0);
    // Exclusive bound: the point at squared distance 25 is outside a bound of 25.
    expect(createKdSearch(tree, 4, 25).nearest(Float64Array.from([0, 0]))).toBe(1);
    expect(createKdSearch(tree, 4, 25.0001).nearest(Float64Array.from([0, 0]))).toBe(2);
  });

  it('a search can be repeated and each query is independent of the previous one', () => {
    const points = Float64Array.from({ length: 200 }, (_, i) => ((i * 37) % 101) / 101);
    const tree = buildKdTree(points, 2);
    const search = createKdSearch(tree, 3, Infinity);
    const a = Float64Array.from([0.1, 0.9]);
    const b = Float64Array.from([0.8, 0.2]);
    search.nearest(a);
    const first = Array.from(search.ids);
    search.nearest(b);
    search.nearest(a);
    expect(Array.from(search.ids)).toEqual(first);
  });

  it('validates its arguments and survives sorted and all-equal input of a few thousand points', () => {
    expect(() => buildKdTree(new Float64Array(5), 2)).toThrow(RangeError);
    expect(() => buildKdTree(new Float64Array(6), 0)).toThrow(RangeError);
    expect(() => buildKdTree(new Float64Array(6), 1.5)).toThrow(RangeError);
    expect(() => buildKdTree(new Float64Array(256), 256)).toThrow(RangeError);
    const tiny = buildKdTree(Float64Array.from([0, 1, 2]), 1);
    for (const badK of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createKdSearch(tiny, badK, 1), String(badK)).toThrow(RangeError);
    }
    expect(buildKdTree(new Float64Array(255), 255).size).toBe(1);
    const sorted = Float64Array.from({ length: 6000 }, (_, i) => i);
    const equal = new Float64Array(6000);
    for (const points of [sorted, equal]) {
      const tree = buildKdTree(points, 1);
      const search = createKdSearch(tree, 2, Infinity);
      expect(search.nearest(Float64Array.from([2999.4]))).toBe(2);
      if (points === sorted) expect(Array.from(search.ids)).toEqual([2999, 3000]);
      else expect(Array.from(search.ids)).toEqual([0, 1]);
    }
  });
});

/** One row of pixels with grey values, for hand-computed expectations. */
const strip = (labels: number[], greys: number[]): MattingInput => ({
  width: labels.length,
  height: 1,
  rgb: Float32Array.from(greys.flatMap((g) => [g, g, g])),
  trimap: Uint8Array.from(labels),
});

const F = TRIMAP_FOREGROUND;
const B = TRIMAP_BACKGROUND;
const U = TRIMAP_UNKNOWN;

describe('buildKnnSoftAnchors: kernel, normalisation and indexing', () => {
  it('weight is gamma * sum(w) / K and target the kernel-weighted mean, computed here from the feature distances', () => {
    // Anchors: pixel 0 foreground, pixel 2 background. The unknown pixel 1 has the foreground grey, so
    // d_fg = 0 and d_bg = the Oklab distance between the two greys.
    const input = strip([F, U, B], [0.125, 0.125, 0.1728]);
    const result = buildKnnSoftAnchors(input, { positionWeight: 0, kernelRadius: 0.2, gamma: 0.4, k: 2 });
    const f = new Float64Array(15);
    for (let p = 0; p < 3; p++) {
      writeKnnFeature(f, p * 5, input.rgb[p * 3], input.rgb[p * 3 + 1], input.rgb[p * 3 + 2], p, 0, 0);
    }
    const dBg = Math.hypot(f[10] - f[5], f[11] - f[6], f[12] - f[7]);
    expect(dBg).toBeGreaterThan(0.05);
    expect(dBg).toBeLessThan(0.2);
    const wFg = 1;
    const wBg = 1 - dBg / 0.2;
    const soft = softOf(result);
    expect(result.status).toBe('ready');
    expect(soft.weight.length).toBe(1);
    expect(soft.weight[0]).toBeCloseTo((0.4 * (wFg + wBg)) / 2, 6);
    expect(soft.target[0]).toBeCloseTo(wFg / (wFg + wBg), 6);
    expect(result.anchorCount).toBe(2);
    expect(result.boundaryCount).toBe(2);
    expect(result.unknownCount).toBe(1);
    expect(result.anchoredCount).toBe(1);
  });

  it('K larger than the anchor count normalises by the anchor count, not by K', () => {
    const result = buildKnnSoftAnchors(strip([F, U, U, U], [0.3, 0.3, 0.3, 0.3]), {
      k: 8,
      gamma: 0.5,
      positionWeight: 0,
    });
    const soft = softOf(result);
    expect(result.anchorCount).toBe(1);
    // Pixel 1: one anchor at distance 0, kernel 1 -> weight = gamma * 1 / 1.
    expect(soft.weight[0]).toBeCloseTo(0.5, 6);
    expect(soft.target[0]).toBe(1);
  });

  it('a neighbourhood of only one class gives target exactly 1 (foreground) or 0 (background)', () => {
    const fg = buildKnnSoftAnchors(strip([F, F, U, F, F], [0.4, 0.4, 0.4, 0.4, 0.4]), { positionWeight: 0 });
    expect(softOf(fg).target[0]).toBe(1);
    expect(softOf(fg).weight[0]).toBeGreaterThan(0);
    const bg = buildKnnSoftAnchors(strip([B, B, U, B, B], [0.4, 0.4, 0.4, 0.4, 0.4]), { positionWeight: 0 });
    expect(softOf(bg).target[0]).toBe(0);
    expect(softOf(bg).weight[0]).toBeGreaterThan(0);
    // Only the pixels touching the band are anchors: pixels 1 and 3 here, not 0 and 4.
    expect(fg.boundaryCount).toBe(2);
    expect(fg.anchorCount).toBe(2);
  });

  it('weights are in [0, gamma] and targets in [0, 1] on a busy random image', () => {
    const random = seeded(12);
    const width = 40;
    const height = 30;
    const rgb = new Float32Array(width * height * 3);
    for (let i = 0; i < rgb.length; i++) rgb[i] = 0.3 + random() * 0.02;
    const trimap = new Uint8Array(width * height);
    for (let i = 0; i < trimap.length; i++) trimap[i] = random() < 0.5 ? U : random() < 0.5 ? F : B;
    const result = buildKnnSoftAnchors({ width, height, rgb, trimap }, { gamma: 0.3, kernelRadius: 0.4 });
    const { weight, target } = softOf(result);
    expect(weight.length).toBe(unknownOf(trimap).length);
    let anchored = 0;
    for (let u = 0; u < weight.length; u++) {
      expect(weight[u]).toBeGreaterThanOrEqual(0);
      expect(weight[u]).toBeLessThanOrEqual(0.3);
      expect(target[u]).toBeGreaterThanOrEqual(0);
      expect(target[u]).toBeLessThanOrEqual(1);
      if (weight[u] > 0) anchored++;
      else expect(target[u]).toBe(0);
    }
    expect(anchored).toBe(result.anchoredCount);
    expect(anchored).toBeGreaterThan(weight.length / 2);
  });

  it('the u-th output belongs to the u-th unknown pixel in ascending pixel order (the solver order)', () => {
    // F U B U F: pixel 1 has the foreground grey, pixel 3 the background grey (far apart in Oklab).
    const input = strip([F, U, B, U, F], [0.8, 0.8, 0.02, 0.02, 0.8]);
    const result = buildKnnSoftAnchors(input, { positionWeight: 0 });
    const soft = softOf(result);
    expect(soft.weight.length).toBe(2);
    // u = 0 is pixel 1 (foreground coloured), u = 1 is pixel 3 (background coloured).
    expect(soft.target[0]).toBe(1);
    expect(soft.target[1]).toBe(0);
    // The solver agrees on the count and the order, so passing the arrays through is legal.
    const solved = solveMatting(input, { softAnchors: soft });
    expect(solved.unknownCount).toBe(2);
    expect(solved.alpha![1]).toBeGreaterThan(0.9);
    expect(solved.alpha![3]).toBeLessThan(0.1);
  });

  it('exact ties go to the lower pixel index: a pixel equidistant from a foreground and a background anchor', () => {
    const fgFirst = buildKnnSoftAnchors(strip([F, U, B], [0.3, 0.3, 0.3]), { k: 1, positionWeight: 0.1 });
    expect(softOf(fgFirst).target[0]).toBe(1);
    const bgFirst = buildKnnSoftAnchors(strip([B, U, F], [0.3, 0.3, 0.3]), { k: 1, positionWeight: 0.1 });
    expect(softOf(bgFirst).target[0]).toBe(0);
    // With K = 2 both are used and the target is the plain mean.
    const both = buildKnnSoftAnchors(strip([F, U, B], [0.3, 0.3, 0.3]), { k: 2, positionWeight: 0.1 });
    expect(softOf(both).target[0]).toBeCloseTo(0.5, 6);
  });

  it('an unknown pixel with no anchor inside the kernel radius gets weight 0 and target 0', () => {
    const result = buildKnnSoftAnchors(strip([F, U, U, U, U, B], [0.9, 0.05, 0.05, 0.05, 0.05, 0.9]), {
      positionWeight: 0,
    });
    // Pixels 1..4 are dark; the anchors (pixels 0 and 5) are bright: far beyond a radius of 0.1.
    expect(Array.from(softOf(result).weight)).toEqual([0, 0, 0, 0]);
    expect(Array.from(softOf(result).target)).toEqual([0, 0, 0, 0]);
    expect(result.anchoredCount).toBe(0);
  });

  it('boundaryReach widens what counts as touching the band', () => {
    const labels = [F, F, F, U, U, B, B, B];
    const grey = new Array<number>(8).fill(0.4);
    expect(buildKnnSoftAnchors(strip(labels, grey), { boundaryReach: 1 }).boundaryCount).toBe(2);
    expect(buildKnnSoftAnchors(strip(labels, grey), { boundaryReach: 2 }).boundaryCount).toBe(4);
    expect(buildKnnSoftAnchors(strip(labels, grey), { boundaryReach: 3 }).boundaryCount).toBe(6);
  });

  it('an unknown pixel is anchored by what touches it diagonally and vertically, not only horizontally', () => {
    const width = 5;
    const height = 5;
    const trimap = new Uint8Array(width * height).fill(F);
    trimap[2 * width + 2] = U;
    const result = buildKnnSoftAnchors({ width, height, rgb: new Float32Array(75).fill(0.3), trimap });
    // The 8 neighbours of the unknown pixel, nothing else.
    expect(result.boundaryCount).toBe(8);
    expect(softOf(result).target[0]).toBe(1);
  });
});

describe('buildKnnSoftAnchors: edge cases', () => {
  it('an empty unknown band returns empty arrays', () => {
    const trimap = new Uint8Array(16).fill(F);
    trimap[3] = B;
    const result = buildKnnSoftAnchors({ width: 4, height: 4, rgb: new Float32Array(48), trimap });
    expect(result.status).toBe('ready');
    expect(softOf(result).weight.length).toBe(0);
    expect(softOf(result).target.length).toBe(0);
    expect(result.unknownCount).toBe(0);
    expect(result.boundaryCount).toBe(0);
    expect(result.anchorCount).toBe(0);
  });

  it('an all-unknown trimap has no anchors and returns zeros', () => {
    const result = buildKnnSoftAnchors({
      width: 4,
      height: 4,
      rgb: new Float32Array(48).fill(0.3),
      trimap: new Uint8Array(16).fill(U),
    });
    expect(result.anchorCount).toBe(0);
    expect(softOf(result).weight.length).toBe(16);
    expect(Array.from(softOf(result).weight).every((w) => w === 0)).toBe(true);
  });

  it('width or height 0 is an empty image, not an error', () => {
    for (const [width, height] of [
      [0, 0],
      [0, 5],
      [5, 0],
    ]) {
      const result = buildKnnSoftAnchors({ width, height, rgb: new Float32Array(0), trimap: new Uint8Array(0) });
      expect(result.status).toBe('ready');
      expect(softOf(result).weight.length).toBe(0);
    }
  });

  it('a single pixel image works', () => {
    const result = buildKnnSoftAnchors({
      width: 1,
      height: 1,
      rgb: Float32Array.from([0.3, 0.3, 0.3]),
      trimap: Uint8Array.from([U]),
    });
    expect(result.unknownCount).toBe(1);
    expect(result.anchorCount).toBe(0);
  });

  it('rejects mismatched buffers and bad dimensions with RangeError', () => {
    const trimap = new Uint8Array(12);
    expect(() => buildKnnSoftAnchors({ width: 4, height: 3, rgb: new Float32Array(35), trimap })).toThrow(RangeError);
    expect(() =>
      buildKnnSoftAnchors({ width: 4, height: 3, rgb: new Float32Array(36), trimap: new Uint8Array(11) })
    ).toThrow(RangeError);
    expect(() => buildKnnSoftAnchors({ width: -4, height: -3, rgb: new Float32Array(36), trimap })).toThrow(RangeError);
    expect(() => buildKnnSoftAnchors({ width: 2.5, height: 4.8, rgb: new Float32Array(36), trimap })).toThrow(
      RangeError
    );
  });

  it('rejects NaN and Infinity in the colour of any unknown pixel or anchor, and ignores them elsewhere', () => {
    const base = (): MattingInput => ({
      width: 5,
      height: 1,
      rgb: new Float32Array(15).fill(0.3),
      trimap: Uint8Array.from([F, F, U, B, B]),
    });
    for (const [pixel, bad] of [
      [2, Number.NaN], // an unknown pixel
      [1, Number.POSITIVE_INFINITY], // a foreground anchor
      [3, Number.NEGATIVE_INFINITY], // a background anchor
    ] as const) {
      const input = base();
      (input.rgb as Float32Array)[pixel * 3 + 1] = bad;
      expect(() => buildKnnSoftAnchors(input)).toThrow(RangeError);
    }
    // Pixels 0 and 4 are definite but do not touch the band, so they are never read.
    const quiet = base();
    (quiet.rgb as Float32Array)[0] = Number.NaN;
    (quiet.rgb as Float32Array)[14] = Number.POSITIVE_INFINITY;
    expect(() => buildKnnSoftAnchors(quiet)).not.toThrow();
  });

  it('rejects invalid options with RangeError and accepts the boundary values', () => {
    const input = strip([F, U, B], [0.3, 0.3, 0.3]);
    const bad: Array<Record<string, number>> = [
      { k: 0 },
      { k: 1.5 },
      { k: 257 },
      { k: Number.NaN },
      { maxAnchors: 0 },
      { maxAnchors: 2.5 },
      { maxAnchors: Number.POSITIVE_INFINITY },
      { boundaryReach: 0 },
      { boundaryReach: 5 },
      { boundaryReach: 1.5 },
      { gamma: -0.1 },
      { gamma: Number.NaN },
      { gamma: Number.POSITIVE_INFINITY },
      { kernelRadius: 0 },
      { kernelRadius: -1 },
      { kernelRadius: Number.NaN },
      { kernelRadius: Number.POSITIVE_INFINITY },
      { positionWeight: -1 },
      { positionWeight: Number.NaN },
      { positionWeight: Number.POSITIVE_INFINITY },
    ];
    for (const options of bad) {
      expect(() => buildKnnSoftAnchors(input, options), JSON.stringify(options)).toThrow(RangeError);
    }
    const good = [{ k: 1 }, { k: 256 }, { gamma: 0 }, { positionWeight: 0 }, { boundaryReach: 4 }, { maxAnchors: 1 }];
    for (const options of good) {
      expect(() => buildKnnSoftAnchors(input, options), JSON.stringify(options)).not.toThrow();
    }
  });

  it('a stored weight never exceeds the documented bound gamma, even after the Float32 rounding of the store', () => {
    // PEWORK-325 (review of PEWORK-296): gamma 0.002 is not a Float32 value; the nearest one is 0.0020000000949949026,
    // which is above gamma. An unknown pixel the same colour as its only anchor has kernel weight 1, so its stiffness is
    // exactly gamma and, unclamped, was stored just over it.
    const width = 2;
    const height = 1;
    const rgb = new Float32Array([0.4, 0.5, 0.6, 0.4, 0.5, 0.6]);
    const trimap = new Uint8Array([F, U]);
    for (const gamma of [0.002, 0.1, 0.3, 1 / 3]) {
      const result = buildKnnSoftAnchors({ width, height, rgb, trimap }, { positionWeight: 0, k: 1, gamma });
      const { weight } = softOf(result);
      expect(weight.length).toBe(1);
      expect(weight[0], `gamma ${gamma}`).toBeLessThanOrEqual(gamma);
      expect(weight[0], `gamma ${gamma} must still be within one Float32 step of it`).toBeGreaterThan(
        gamma * (1 - 1e-6)
      );
    }
  });
  it('gamma 0 gives all-zero weights', () => {
    const result = buildKnnSoftAnchors(ringScene(SKY, 0), { gamma: 0 });
    expect(Array.from(softOf(result).weight).every((w) => w === 0)).toBe(true);
    expect(result.anchoredCount).toBe(0);
  });

  it('the defaults are the documented ones', () => {
    expect(MATTING_KNN_DEFAULTS).toEqual({
      k: 8,
      gamma: 0.002,
      kernelRadius: 0.1,
      positionWeight: 0.25,
      maxAnchors: 32768,
      boundaryReach: 1,
    });
    expect(FEATURE_DIMENSIONS).toBe(5);
  });
});

describe('buildKnnSoftAnchors: subsampling and determinism', () => {
  /** FG left, BG right, an unknown band of `bandWidth` columns between them, grey ramp with noise. */
  const bandScene = (width: number, height: number, bandWidth: number, seed: number): MattingInput => {
    const random = seeded(seed);
    const left = (width - bandWidth) >> 1;
    const rgb = new Float32Array(width * height * 3);
    const trimap = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        trimap[i] = x < left ? F : x >= left + bandWidth ? B : U;
        const base = x < left ? 0.1 : x >= left + bandWidth ? 0.7 : 0.1 + (0.6 * (x - left)) / bandWidth;
        for (let c = 0; c < 3; c++) rgb[i * 3 + c] = base + (random() - 0.5) * 0.02;
      }
    }
    return { width, height, rgb, trimap };
  };

  it('the same input gives the same bytes, run after run and from a copy of the buffers', () => {
    const scene = bandScene(60, 50, 20, 3);
    const first = buildKnnSoftAnchors(scene);
    const second = buildKnnSoftAnchors(scene);
    const copy = buildKnnSoftAnchors({
      width: scene.width,
      height: scene.height,
      rgb: Float32Array.from(scene.rgb as Float32Array),
      trimap: Uint8Array.from(scene.trimap),
    });
    const bytes = (r: typeof first) => fnv(softOf(r).weight, softOf(r).target);
    expect(bytes(second)).toBe(bytes(first));
    expect(bytes(copy)).toBe(bytes(first));
  });

  it('keeps every anchor up to maxAnchors, and subsamples both classes above it', () => {
    const scene = bandScene(100, 100, 40, 5); // 100 foreground and 100 background boundary pixels
    const all = buildKnnSoftAnchors(scene, { maxAnchors: 200 });
    expect(all.boundaryCount).toBe(200);
    expect(all.anchorCount).toBe(200);
    const half = buildKnnSoftAnchors(scene, { maxAnchors: 51 });
    expect(half.boundaryCount).toBe(200);
    expect(half.anchorCount).toBe(50); // 25 per class: stride 4 over 100
    expect(buildKnnSoftAnchors(scene, { maxAnchors: 1 }).anchorCount).toBe(1);
    expect(buildKnnSoftAnchors(scene, { maxAnchors: 2 }).anchorCount).toBe(2);
  });

  it('a small class is not starved by a big one', () => {
    // Three foreground boundary pixels against ten thousand background ones.
    const width = 200;
    const height = 51;
    const trimap = new Uint8Array(width * height).fill(B);
    const rgb = new Float32Array(width * height * 3).fill(0.5);
    for (let x = 98; x < 101; x++) trimap[25 * width + x] = U;
    trimap[25 * width + 97] = F;
    trimap[25 * width + 101] = F;
    trimap[24 * width + 99] = F;
    const full = buildKnnSoftAnchors({ width, height, rgb, trimap });
    const small = buildKnnSoftAnchors({ width, height, rgb, trimap }, { maxAnchors: 4 });
    expect(full.anchorCount).toBe(full.boundaryCount);
    // Foreground gets floor(4 / 2) = 2 and background the other 2: both classes are present.
    expect(small.anchorCount).toBe(4);
    expect(softOf(small).target.some((target) => target > 0)).toBe(true);
    expect(softOf(small).target.some((target) => target < 1)).toBe(true);
  });

  it('the foreground reclaims what a small background leaves unused', () => {
    // Ten foreground boundary pixels against two background ones, budget 6: background keeps both, the
    // foreground gets the other 4 (not just its half share of 3).
    const width = 200;
    const height = 51;
    const trimap = new Uint8Array(width * height).fill(F);
    const rgb = new Float32Array(width * height * 3).fill(0.5);
    for (let x = 98; x < 101; x++) trimap[25 * width + x] = U;
    trimap[25 * width + 97] = B;
    trimap[25 * width + 101] = B;
    const result = buildKnnSoftAnchors({ width, height, rgb, trimap }, { maxAnchors: 6 });
    expect(result.boundaryCount).toBe(12);
    expect(result.anchorCount).toBe(6);
    expect(buildKnnSoftAnchors({ width, height, rgb, trimap }, { maxAnchors: 12 }).anchorCount).toBe(12);
    expect(buildKnnSoftAnchors({ width, height, rgb, trimap }, { maxAnchors: 3 }).anchorCount).toBe(3);
  });

  it('an anchor list that outgrows its first allocation loses no anchor', () => {
    // 300 rows, three columns F | U | B, and every row has its own grey: the anchors of row y are the only
    // ones within the (tiny) kernel radius of the unknown pixel of row y, so one lost anchor shows up as
    // an unknown pixel with weight 0. The two class lists each hold 300 entries, more than the 256 they
    // start with.
    const height = 300;
    const rgb = new Float32Array(3 * height * 3);
    const trimap = new Uint8Array(3 * height);
    for (let y = 0; y < height; y++) {
      const grey = 0.02 + (0.9 * y) / height;
      for (let x = 0; x < 3; x++) {
        trimap[y * 3 + x] = x === 0 ? F : x === 1 ? U : B;
        rgb.fill(grey, (y * 3 + x) * 3, (y * 3 + x) * 3 + 3);
      }
    }
    const result = buildKnnSoftAnchors(
      { width: 3, height, rgb, trimap },
      { kernelRadius: 5e-4, positionWeight: 0, gamma: 0.8, k: 8 }
    );
    expect(result.boundaryCount).toBe(600);
    expect(result.anchorCount).toBe(600);
    expect(result.anchoredCount).toBe(300);
    for (let u = 0; u < height; u++) {
      // Two identical-colour anchors (one per class) at distance 0: weight = gamma * 2 / 8, target 1/2.
      expect(softOf(result).weight[u]).toBeCloseTo(0.2, 6);
      expect(softOf(result).target[u]).toBeCloseTo(0.5, 6);
    }
  });

  it('a subsampled run is deterministic and its anchors still bridge the island', () => {
    const scene = ringScene(SKY, 0);
    const a = buildKnnSoftAnchors(scene, { maxAnchors: 64 });
    const b = buildKnnSoftAnchors(scene, { maxAnchors: 64 });
    expect(a.anchorCount).toBeLessThanOrEqual(64);
    expect(a.anchorCount).toBeGreaterThan(40);
    expect(fnv(softOf(a).weight, softOf(a).target)).toBe(fnv(softOf(b).weight, softOf(b).target));
    const result = solveMatting(scene, { softAnchors: softOf(a) });
    expect(regionStats(scene, result.alpha as Float32Array, REGION_ISLAND).max).toBeLessThan(0.05);
  });

  it('pins the exact output bytes (cross-engine: only + - * / sqrt and integer operations are involved)', () => {
    const scene = ringScene(SKY, 0);
    const full = buildKnnSoftAnchors(scene);
    expect(fnv(softOf(full).weight, softOf(full).target)).toBe(PINNED_KNN.full);
    const sub = buildKnnSoftAnchors(scene, { maxAnchors: 64 });
    expect(fnv(softOf(sub).weight, softOf(sub).target)).toBe(PINNED_KNN.subsampled);
    const odd = buildKnnSoftAnchors(scene, { maxAnchors: 65 });
    expect(fnv(softOf(odd).weight, softOf(odd).target)).toBe(PINNED_KNN.subsampledOdd);
    expect({ anchors: full.anchorCount, boundary: full.boundaryCount, anchored: full.anchoredCount }).toEqual(
      PINNED_KNN.counts
    );
  });
});

describe('buildKnnSoftAnchors: cancellation', () => {
  const big = (() => {
    const width = 100;
    const height = 130;
    const rgb = new Float32Array(width * height * 3).fill(0.4);
    const trimap = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) trimap[y * width + x] = x < 20 ? F : x >= 80 ? B : U;
    }
    return { width, height, rgb, trimap };
  })();

  it('an already aborted signal returns cancelled with no anchors', () => {
    const controller = new AbortController();
    controller.abort();
    const result = buildKnnSoftAnchors(big, { signal: controller.signal });
    expect(result.status).toBe('cancelled');
    expect(result.softAnchors).toBeNull();
  });

  it('looks at the signal once per 64 rows and once per 2048 unknown pixels, and stops when it fires', () => {
    let reads = 0;
    const counting = {
      get aborted() {
        reads++;
        return false;
      },
    } as AbortSignal;
    const ok = buildKnnSoftAnchors(big, { signal: counting });
    expect(ok.status).toBe('ready');
    // 130 rows -> reads at rows 0, 64 and 128; 7800 unknown pixels -> reads at 0, 2048, 4096 and 6144.
    expect(reads).toBe(3 + 4);

    for (const stopAfter of [1, 2, 3, 4, 5, 6, 7]) {
      let seen = 0;
      const signal = {
        get aborted() {
          return ++seen >= stopAfter;
        },
      } as AbortSignal;
      const result = buildKnnSoftAnchors(big, { signal });
      expect(result.status, `stop at read ${stopAfter}`).toBe('cancelled');
      expect(result.softAnchors).toBeNull();
      expect(seen).toBe(stopAfter);
    }
  });
});
