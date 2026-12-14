/**
 * Non-local KNN anchor bridging for the closed-form matting solver (`matting-laplacian.ts`). New util,
 * CPU reference, no callers (wiring is PEWORK-107), no GPU.
 *
 * PROBLEM. The matting Laplacian only couples pixels that share a 3x3 window. An unknown region that is
 * bordered ONLY by one class has nothing else to say about its level: constants (and any affine function
 * of the colours) have zero energy, so the unique minimiser is the level of the border. A hair loop that
 * encloses an island of sky is the standard case: the island is bordered by foreground hair only, and
 * the solver returns alpha = 1 for the sky (measured, see the tests), not the prior 0.5 and not 0. The
 * weak prior anchor of `solveMatting` never fires there: it applies only to a component with no known
 * pixel within reach, which in practice means a trimap with no definite pixel at all.
 *
 * MODEL (KNN matting, Chen, Li and Tang 2013, restricted to links between an unknown pixel and KNOWN
 * pixels). Every unknown pixel u is linked to its K nearest boundary anchors k in a 5-D feature space
 *     f = ( L, a, b,  positionWeight * x / diagonal,  positionWeight * y / diagonal )
 * (Oklab of the straight linear RGB, position normalised by the image diagonal sqrt(w^2 + h^2), so a
 * far-away sky pixel of the same colour is still near in feature space). A link carries the clipped
 * linear kernel
 *     w_k = max(0, 1 - d_k / kernelRadius),   d_k = |f_u - f_k|.
 * Because the neighbours are known pixels with alpha_k in {0, 1}, the term
 *     gamma * sum_k (w_k / K') (alpha_u - alpha_k)^2,       K' = min(K, anchorCount)
 * is a per-pixel quadratic: it collapses to a diagonal stiffness W_u = gamma * sum_k w_k / K' and a
 * right-hand side W_u * T_u, with T_u = sum_k w_k alpha_k / sum_k w_k (the kernel-weighted mean target).
 * That is symmetric positive semidefinite by construction (a non-negative diagonal added to L_UU), so
 * conjugate gradients stays valid and nothing is symmetrised. W_u is at most `gamma`; a pixel with no
 * anchor within `kernelRadius` gets W_u = 0 and is exactly as before. There are NO KNN links between two
 * unknown pixels (that would need the full KNN Laplacian); the term here only bridges to known pixels.
 *
 * OUTPUT. `softAnchors = { weight, target }`, one Float32 per UNKNOWN pixel in ascending pixel-index
 * order: exactly the order of `solveMatting`'s unknown set (trimap byte other than 0 and 255), so
 * `weight[u]` belongs to the u-th unknown pixel. Pass it as `MattingOptions.softAnchors`.
 *
 * ANCHORS. Definite pixels (trimap 0 or 255) that have an unknown pixel within Chebyshev distance
 * `boundaryReach` (default 1, the 8-neighbourhood). They carry the colours the unknown band actually
 * borders. More than `maxAnchors` are subsampled per class by a JITTERED STRIDE: the class list in scan
 * order is cut into groups of `s = ceil(count / budget)` and each group keeps the member chosen by a
 * fixed integer hash of the group number. No Math.random, no sort: O(count), spatially stratified in
 * scan order, aliasing-free. The budget is split by class (foreground gets floor(maxAnchors / 2) plus
 * whatever background leaves unused, and the other way round), so a small class is never starved by a
 * big one. Because the stride is a whole number the count kept per class lies between half its budget
 * and its budget (measured: 31112 anchors for 280000 boundary pixels at the default 32768).
 *
 * SEARCH. A static KD-tree over the anchors (median split on the widest dimension, quickselect with the
 * total order (coordinate, anchor id)); a query is a bounded-radius K-nearest search whose result order
 * and tie-breaking are the total order (squared distance, anchor id) and are therefore independent of the
 * tree shape. The radius bound `kernelRadius` prunes everything that would get weight 0.
 *
 * DETERMINISM. The same input gives the same bytes: no random numbers, no sort with an unstable
 * comparator, every tie broken by pixel index, every sum taken in a fixed order, and the Oklab
 * conversion is `linearToOklab` of `defringe.ts`, which uses the deterministic cube root (no Math.cbrt).
 *
 * COST. Time O(N) for the boundary scan, O(A log A) to build the tree and O(U (log A + K)) for U
 * unknown pixels, A <= maxAnchors. Memory: no per-image-pixel array at all. Per unknown pixel 8 bytes
 * (Float32 weight and target); per boundary pixel 4 bytes (growable index list, up to 8 with slack);
 * per anchor about 50 bytes (40 feature, 4 tree order, 1 split, 4 pixel, 1 class). A 4 MP image with a
 * 10 % band is about 3.2 MB of output.
 *
 * LIMITS. The unknown pixel's colour is a mixture, so its nearest anchors are those of similar mixture
 * or pure colour; a pixel that is genuinely half way between the foreground and background colours is
 * pulled gently towards the nearer class, which is why `gamma` is small. If foreground and background
 * have the same colour in a region, the kernel gives both classes and the target is their mean: no
 * information, no harm. Anchors far away in position but equal in colour are used on purpose; a
 * background of one colour behind two disconnected foreground parts is the use case.
 */

import { linearToOklab } from './defringe.ts';
import { TRIMAP_BACKGROUND, TRIMAP_FOREGROUND } from './matting-laplacian.ts';
import type { MattingInput } from './matting-laplacian.ts';

export interface MattingKnnOptions {
  /** Nearest anchors per unknown pixel, integer 1..256. Default 8. */
  k?: number;
  /** Largest stiffness of the soft anchor of one pixel (the Laplacian's own is O(1)). Default 0.002. */
  gamma?: number;
  /** Feature distance at which the kernel reaches 0 (Oklab L is in 0..1, position is 0..1). Default 0.1. */
  kernelRadius?: number;
  /** Scale of the position features (x / diagonal, y / diagonal) relative to Oklab. 0 ignores position. Default 0.25. */
  positionWeight?: number;
  /** Upper bound on the anchors kept (subsampled per class beyond it). Default 32768. */
  maxAnchors?: number;
  /** Chebyshev distance within which a definite pixel counts as touching the band, 1..4. Default 1. */
  boundaryReach?: number;
  signal?: AbortSignal;
}

export const MATTING_KNN_DEFAULTS = {
  k: 8,
  gamma: 0.002,
  kernelRadius: 0.1,
  positionWeight: 0.25,
  maxAnchors: 32768,
  boundaryReach: 1,
} as const;

export interface MattingKnnSoftAnchors {
  /** Per unknown pixel (ascending pixel index): stiffness in [0, gamma]. */
  readonly weight: Float32Array;
  /** Per unknown pixel: kernel-weighted mean of the anchors' alpha, in [0, 1]; 0 where weight is 0. */
  readonly target: Float32Array;
}

export interface MattingKnnResult {
  readonly status: 'ready' | 'cancelled';
  /** The `MattingOptions.softAnchors` value. `null` when cancelled. */
  readonly softAnchors: MattingKnnSoftAnchors | null;
  readonly unknownCount: number;
  /** Definite pixels touching the band, before subsampling. */
  readonly boundaryCount: number;
  /** Anchors in the tree (after subsampling). */
  readonly anchorCount: number;
  /** Unknown pixels whose weight is greater than 0. */
  readonly anchoredCount: number;
}

export const FEATURE_DIMENSIONS = 5;

const MAX_K = 256;
const MAX_BOUNDARY_REACH = 4;
/** How many queries or rows pass between two looks at the abort signal. */
const SIGNAL_INTERVAL = 2048;

// ---------------------------------------------------------------------------------------------------
// Feature
// ---------------------------------------------------------------------------------------------------

/**
 * Writes the 5-D feature of one pixel to `out[offset..offset + 4]`: Oklab L, a, b of the straight linear
 * RGB, then `x * positionScale` and `y * positionScale`. Throws RangeError on a non-finite colour.
 */
export const writeKnnFeature = (
  out: Float64Array,
  offset: number,
  r: number,
  g: number,
  b: number,
  x: number,
  y: number,
  positionScale: number
): void => {
  const lab = linearToOklab(r, g, b);
  if (!Number.isFinite(lab.L + lab.a + lab.b)) throw new RangeError('matting-knn: rgb must be finite');
  out[offset] = lab.L;
  out[offset + 1] = lab.a;
  out[offset + 2] = lab.b;
  out[offset + 3] = x * positionScale;
  out[offset + 4] = y * positionScale;
};

// ---------------------------------------------------------------------------------------------------
// KD-tree
// ---------------------------------------------------------------------------------------------------

export interface KdTree {
  readonly dims: number;
  readonly size: number;
  /** `size * dims` coordinates in anchor-id order. */
  readonly points: Float64Array;
  /** Implicit tree: the node of range [lo, hi) is `order[(lo + hi) >> 1]`. */
  readonly order: Int32Array;
  /** Split dimension of the node stored at each position of `order` (unused for single-node ranges). */
  readonly splitDim: Uint8Array;
}

/**
 * Balanced KD-tree. Each range is split at its median along its widest dimension (lowest dimension on a
 * tie) under the strict total order (coordinate, id), so equal coordinates never make the build
 * ambiguous. Anchor ids are the row numbers of `points`. Throws RangeError for a bad `dims`, a length that is not a
 * multiple of it, or a coordinate that is not finite.
 */
export const buildKdTree = (points: Float64Array, dims: number): KdTree => {
  if (!Number.isInteger(dims) || dims < 1 || dims > 255) throw new RangeError('matting-knn: dims must be 1..255');
  if (points.length % dims !== 0) throw new RangeError('matting-knn: points length must be a multiple of dims');
  // A NaN is neither before nor after anything, which breaks the strict (coordinate, id) order the build relies on,
  // and an infinity gives infinite or NaN distances; refuse before anything is built.
  for (let i = 0; i < points.length; i++) {
    if (!Number.isFinite(points[i])) throw new RangeError(`matting-knn: points[${i}] must be finite`);
  }
  const size = points.length / dims;
  const order = new Int32Array(size);
  for (let i = 0; i < size; i++) order[i] = i;
  const splitDim = new Uint8Array(size);

  const before = (a: number, b: number, dim: number): boolean => {
    const va = points[a * dims + dim];
    const vb = points[b * dims + dim];
    return va < vb || (va === vb && a < b);
  };
  const swap = (i: number, j: number): void => {
    const t = order[i];
    order[i] = order[j];
    order[j] = t;
  };
  /** Rearranges order[lo..hi] (inclusive) so that order[k] is the element of rank k - lo. */
  const select = (lo: number, hi: number, k: number, dim: number): void => {
    let l = lo;
    let r = hi;
    while (r > l) {
      const m = (l + r) >> 1;
      if (before(order[m], order[l], dim)) swap(l, m);
      if (before(order[r], order[l], dim)) swap(l, r);
      if (before(order[r], order[m], dim)) swap(m, r);
      const pivot = order[m];
      swap(m, r);
      let store = l;
      for (let i = l; i < r; i++) {
        if (before(order[i], pivot, dim)) {
          swap(store, i);
          store++;
        }
      }
      swap(store, r);
      if (store === k) return;
      if (store < k) l = store + 1;
      else r = store - 1;
    }
  };
  const build = (lo: number, hi: number): void => {
    if (hi - lo <= 1) return;
    let widest = 0;
    let widestSpread = -1;
    for (let d = 0; d < dims; d++) {
      let min = Infinity;
      let max = -Infinity;
      for (let i = lo; i < hi; i++) {
        const v = points[order[i] * dims + d];
        if (v < min) min = v;
        if (v > max) max = v;
      }
      if (max - min > widestSpread) {
        widestSpread = max - min;
        widest = d;
      }
    }
    const mid = (lo + hi) >> 1;
    select(lo, hi - 1, mid, widest);
    splitDim[mid] = widest;
    build(lo, mid);
    build(mid + 1, hi);
  };
  build(0, size);
  return { dims, size, points, order, splitDim };
};

export interface KdSearch {
  /** Anchor ids of the last query, ascending by (squared distance, id). Valid up to the returned count. */
  readonly ids: Int32Array;
  /** Squared distances of the last query, same order. */
  readonly distSq: Float64Array;
  /** Runs one query and returns how many neighbours were found (at most k). */
  nearest(query: Float64Array): number;
}

/**
 * K-nearest search with an exclusive squared-distance bound. The result is the first `k` entries of the
 * anchors with `distSq < maxDistSq` sorted by (squared distance, id); it does not depend on the tree
 * shape. Not reentrant: one searcher is one scratch buffer. Throws RangeError for a `k` that is not a positive
 * integer and for a `maxDistSq` that is not a number >= 0; `nearest` throws RangeError for a query that does not have
 * exactly `dims` finite coordinates, before it changes anything.
 */
export const createKdSearch = (tree: KdTree, k: number, maxDistSq: number): KdSearch => {
  if (!Number.isInteger(k) || k < 1) throw new RangeError('matting-knn: k must be a positive integer');
  // `maxDistSq` is exclusive: 0 finds nothing, Infinity is unbounded. A NaN made every comparison false and silently
  // rejected every point; `typeof` because `null >= 0` is true.
  if (typeof maxDistSq !== 'number' || !(maxDistSq >= 0)) {
    throw new RangeError('matting-knn: maxDistSq must be a number >= 0 (Infinity is unbounded)');
  }
  const { dims, points, order, splitDim } = tree;
  const ids = new Int32Array(k);
  const distSq = new Float64Array(k);
  let count = 0;
  let query: Float64Array = new Float64Array(dims);

  const consider = (id: number, d2: number): void => {
    if (!(d2 < maxDistSq)) return;
    let pos: number;
    if (count < k) {
      pos = count++;
    } else {
      const worst = distSq[k - 1];
      if (d2 > worst || (d2 === worst && id > ids[k - 1])) return;
      pos = k - 1;
    }
    while (pos > 0 && (distSq[pos - 1] > d2 || (distSq[pos - 1] === d2 && ids[pos - 1] > id))) {
      distSq[pos] = distSq[pos - 1];
      ids[pos] = ids[pos - 1];
      pos--;
    }
    distSq[pos] = d2;
    ids[pos] = id;
  };

  const visit = (lo: number, hi: number): void => {
    if (lo >= hi) return;
    const mid = (lo + hi) >> 1;
    const id = order[mid];
    let d2 = 0;
    for (let d = 0; d < dims; d++) {
      const diff = query[d] - points[id * dims + d];
      d2 += diff * diff;
    }
    consider(id, d2);
    if (hi - lo === 1) return;
    const dim = splitDim[mid];
    const diff = query[dim] - points[id * dims + dim];
    const plane = diff * diff;
    if (diff < 0) visit(lo, mid);
    else visit(mid + 1, hi);
    // `<=` on a full list: an equal-distance point on the far side may still win the id tie-break.
    if (plane < maxDistSq && (count < k || plane <= distSq[k - 1])) {
      if (diff < 0) visit(mid + 1, hi);
      else visit(lo, mid);
    }
  };

  return {
    ids,
    distSq,
    nearest(q: Float64Array): number {
      // Refused before the scratch is touched, so the result of the last good query stays readable. A short query
      // made a NaN distance and silently found nothing; a long one had its extra coordinates silently ignored.
      if (q.length !== dims) throw new RangeError(`matting-knn: the query must have ${dims} coordinates`);
      for (let d = 0; d < dims; d++) {
        if (!Number.isFinite(q[d])) throw new RangeError('matting-knn: query coordinates must be finite');
      }
      query = q;
      count = 0;
      visit(0, tree.size);
      return count;
    },
  };
};

// ---------------------------------------------------------------------------------------------------
// Anchor selection
// ---------------------------------------------------------------------------------------------------

/** Growable list of non-negative int32 values. */
class IntList {
  data = new Int32Array(256);
  length = 0;
  push(value: number): void {
    if (this.length === this.data.length) {
      const next = new Int32Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = value;
  }
}

/** murmur3 32-bit finaliser: a fixed, platform-independent integer hash. */
const hash32 = (value: number): number => {
  let h = value >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
};

/**
 * Keeps at most `budget` of the first `count` entries of `list`, ascending, by a jittered stride: groups
 * of `s = ceil(count / budget)` consecutive entries each contribute the member at hash(group, salt) % size.
 * A budget of 0 (the foreground's half of `maxAnchors: 1`) gives stride Infinity and zero groups: empty.
 */
const jitteredStride = (list: Int32Array, count: number, budget: number, salt: number): Int32Array => {
  if (count <= budget) return list.slice(0, count);
  const stride = Math.ceil(count / budget);
  const groups = Math.ceil(count / stride);
  const kept = new Int32Array(groups);
  for (let g = 0; g < groups; g++) {
    const start = g * stride;
    const size = Math.min(stride, count - start);
    kept[g] = list[start + (hash32((g ^ Math.imul(salt, 0x9e3779b1)) >>> 0) % size)];
  }
  return kept;
};

/** Foreground gets half the budget plus what background leaves unused, and the other way round. */
const splitBudget = (foreground: number, background: number, max: number): [number, number] => {
  let fg = Math.min(foreground, Math.floor(max / 2));
  const bg = Math.min(background, max - fg);
  fg = Math.min(foreground, max - bg);
  return [fg, bg];
};

// ---------------------------------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------------------------------

const assertInput = (input: MattingInput): void => {
  const { width, height, rgb, trimap } = input;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError('matting-knn: width and height must be non-negative integers');
  }
  if (rgb.length !== width * height * 3) throw new RangeError('matting-knn: rgb length must be width * height * 3');
  if (trimap.length !== width * height) throw new RangeError('matting-knn: trimap length must be width * height');
};

const integerOption = (value: number, name: string, min: number, max: number): number => {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`matting-knn: ${name} must be an integer in ${min}..${max}`);
  }
  return value;
};

const isDefinite = (label: number): boolean => label === TRIMAP_BACKGROUND || label === TRIMAP_FOREGROUND;

const float32Scratch = new Float32Array(1);
const float32Bits = new Uint32Array(float32Scratch.buffer);

/**
 * The largest Float32 that is not above `value` (finite, >= 0). A plain store rounds to nearest, which can land
 * just over the documented bound: Math.fround(0.002) is 0.0020000000949949026. Used as the cap of the stored
 * stiffness, it keeps every weight in [0, gamma] as the type says, and leaves every weight below the cap exactly as
 * it was (the pinned output bytes do not move).
 */
const float32AtMost = (value: number): number => {
  float32Scratch[0] = value;
  if (float32Scratch[0] > value) float32Bits[0] -= 1;
  return float32Scratch[0];
};

/**
 * Per-unknown-pixel soft anchors for `solveMatting` from the definite pixels that border the unknown
 * band. See the file header for the model. Returns `status: 'cancelled'` and no anchors if `signal`
 * aborts. Throws RangeError on mismatched buffers, invalid options or a non-finite colour of any pixel
 * that is used (an anchor or an unknown pixel).
 */
export const buildKnnSoftAnchors = (input: MattingInput, options: MattingKnnOptions = {}): MattingKnnResult => {
  assertInput(input);
  const k = integerOption(options.k ?? MATTING_KNN_DEFAULTS.k, 'k', 1, MAX_K);
  const maxAnchors = integerOption(options.maxAnchors ?? MATTING_KNN_DEFAULTS.maxAnchors, 'maxAnchors', 1, 2 ** 31 - 1);
  const reach = integerOption(
    options.boundaryReach ?? MATTING_KNN_DEFAULTS.boundaryReach,
    'boundaryReach',
    1,
    MAX_BOUNDARY_REACH
  );
  const gamma = options.gamma ?? MATTING_KNN_DEFAULTS.gamma;
  const kernelRadius = options.kernelRadius ?? MATTING_KNN_DEFAULTS.kernelRadius;
  const positionWeight = options.positionWeight ?? MATTING_KNN_DEFAULTS.positionWeight;
  if (!(gamma >= 0) || !Number.isFinite(gamma)) throw new RangeError('matting-knn: gamma must be finite and >= 0');
  if (!(kernelRadius > 0) || !Number.isFinite(kernelRadius)) {
    throw new RangeError('matting-knn: kernelRadius must be finite and > 0');
  }
  if (!(positionWeight >= 0) || !Number.isFinite(positionWeight)) {
    throw new RangeError('matting-knn: positionWeight must be finite and >= 0');
  }
  const { width, height, rgb, trimap } = input;
  const { signal } = options;
  const cancelled: MattingKnnResult = {
    status: 'cancelled',
    softAnchors: null,
    unknownCount: 0,
    boundaryCount: 0,
    anchorCount: 0,
    anchoredCount: 0,
  };

  // Pass 1: count the unknown pixels and collect the boundary anchors of each class (ascending).
  let unknownCount = 0;
  const foregroundList = new IntList();
  const backgroundList = new IntList();
  for (let y = 0; y < height; y++) {
    if (y % 64 === 0 && signal?.aborted) return cancelled;
    const y0 = Math.max(0, y - reach);
    const y1 = Math.min(height - 1, y + reach);
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const label = trimap[i];
      if (!isDefinite(label)) {
        unknownCount++;
        continue;
      }
      const x0 = Math.max(0, x - reach);
      const x1 = Math.min(width - 1, x + reach);
      let touches = false;
      for (let ny = y0; ny <= y1 && !touches; ny++) {
        for (let nx = x0; nx <= x1; nx++) {
          if (!isDefinite(trimap[ny * width + nx])) {
            touches = true;
            break;
          }
        }
      }
      if (touches) (label === TRIMAP_FOREGROUND ? foregroundList : backgroundList).push(i);
    }
  }
  const boundaryCount = foregroundList.length + backgroundList.length;

  // Subsample per class, then merge the two ascending lists so anchor ids follow pixel order.
  const [foregroundBudget, backgroundBudget] = splitBudget(foregroundList.length, backgroundList.length, maxAnchors);
  const foreground = jitteredStride(foregroundList.data, foregroundList.length, foregroundBudget, 1);
  const background = jitteredStride(backgroundList.data, backgroundList.length, backgroundBudget, 2);
  const anchorCount = foreground.length + background.length;
  const anchorTarget = new Uint8Array(anchorCount);
  const features = new Float64Array(anchorCount * FEATURE_DIMENSIONS);
  const diagonal = Math.sqrt(width * width + height * height);
  const positionScale = diagonal > 0 ? positionWeight / diagonal : 0;
  {
    let f = 0;
    let b = 0;
    for (let a = 0; a < anchorCount; a++) {
      const takeForeground = b >= background.length || (f < foreground.length && foreground[f] < background[b]);
      const i = takeForeground ? foreground[f++] : background[b++];
      anchorTarget[a] = takeForeground ? 1 : 0;
      const x = i % width;
      writeKnnFeature(
        features,
        a * FEATURE_DIMENSIONS,
        rgb[i * 3],
        rgb[i * 3 + 1],
        rgb[i * 3 + 2],
        x,
        (i - x) / width,
        positionScale
      );
    }
  }

  const weight = new Float32Array(unknownCount);
  const target = new Float32Array(unknownCount);
  // The stored stiffness is a Float32; the documented bound is gamma itself, so cap at the largest Float32 not above it.
  const weightCap = float32AtMost(gamma);
  let anchoredCount = 0;
  if (anchorCount > 0 && unknownCount > 0) {
    const effectiveK = Math.min(k, anchorCount);
    const tree = buildKdTree(features, FEATURE_DIMENSIONS);
    const search = createKdSearch(tree, effectiveK, kernelRadius * kernelRadius);
    const query = new Float64Array(FEATURE_DIMENSIONS);
    let u = 0;
    for (let i = 0; i < trimap.length; i++) {
      if (isDefinite(trimap[i])) continue;
      if (u % SIGNAL_INTERVAL === 0 && signal?.aborted) return cancelled;
      const x = i % width;
      writeKnnFeature(query, 0, rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2], x, (i - x) / width, positionScale);
      const found = search.nearest(query);
      let sum = 0;
      let sumTarget = 0;
      for (let n = 0; n < found; n++) {
        const w = 1 - Math.sqrt(search.distSq[n]) / kernelRadius;
        if (w > 0) {
          sum += w;
          sumTarget += w * anchorTarget[search.ids[n]];
        }
      }
      if (sum > 0) {
        weight[u] = Math.min(Math.fround((gamma * sum) / effectiveK), weightCap);
        target[u] = sumTarget / sum;
        if (weight[u] > 0) anchoredCount++;
      }
      u++;
    }
  }
  return { status: 'ready', softAnchors: { weight, target }, unknownCount, boundaryCount, anchorCount, anchoredCount };
};
