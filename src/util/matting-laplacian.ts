/**
 * Matrix-free closed-form matting (Levin, Lischinski and Weiss 2008) over a trimap's unknown band,
 * solved with preconditioned conjugate gradients. Section 4.2 of the "Browser-Native Select & Mask,
 * Refine Hair Matting & Color Decontamination" spec; acceptance gate 2 (flat-sky stability) and the
 * solver half of gate 1. New util, CPU reference, no callers, no GPU.
 *
 * MODEL. Every 3x3 window k (centred on an interior pixel) is fitted by alpha_i ~ a_k . I_i + b_k.
 * With the window regulariser epsilon the closed form is
 *     a_k = P_k s_k,  P_k = (Sigma_k + epsilon/9 I)^-1,  s_k = (1/9) sum_j (I_j - mu_k) alpha_j,
 *     (L alpha)_i = sum_{k containing i} ( alpha_i - alphaBar_k - (I_i - mu_k) . a_k ),
 * which is exactly the action of Levin's matting Laplacian (the gradient of the minimised, regularised
 * window energy, so the regulariser does not appear in the residual). The dense matrix is never
 * built: Pass 1 fits every window, Pass 2 gathers the nine residuals per pixel. The tests compare the
 * action element by element against `denseMattingLaplacian`.
 *
 * CONSTRAINTS. Known pixels (trimap 0 / 255) are fixed, so the system actually solved is
 *     L_UU x = -L_UK alpha_K
 * over the unknown set U. The right-hand side is one more application of the same operator to the
 * known values (the spec does not say how the constraints enter; this is the missing step).
 *
 * UNCONSTRAINED COMPONENTS. L has a null space (every affine function of the colours inside a flat
 * component). A connected unknown component with no known pixel within reach (Chebyshev distance 2,
 * the reach of one window) is therefore underdetermined. Policy: such pixels get a weak anchor
 * `anchorWeight * (x - prior)` (prior defaults to 0.5), counted in `unconstrainedCount`. Pixels with
 * a known neighbour are never anchored, so the anchor cannot bias a well-posed region. Be aware what
 * the default 1e-3 does: it fixes the LEVEL (the mean of the prior) and keeps the system positive
 * definite, but L smooths the rest away (measured: a 0.2..0.8 ramp prior comes back nearly flat).
 * Raise `anchorWeight` (0.1 to 1) if the prior itself should survive.
 * In practice a component is unconstrained only when the trimap has no definite pixel at all: any other
 * component touches a known pixel. A region bordered only by ONE class is not unconstrained, it is
 * pulled to that class (alpha = 1 for sky enclosed by hair); `softAnchors` is the remedy for that.
 *
 * SOFT ANCHORS (optional, `MattingOptions.softAnchors`). Per unknown pixel a stiffness `weight[u]` and a
 * `target[u]`: the energy sum weight (alpha - target)^2 is added, i.e. `diag(weight)` on the operator,
 * the preconditioner diagonal and `weight * target` on the right-hand side. It stays symmetric positive
 * semidefinite, so CG is unchanged. Interaction with the weak anchor above: a flagged pixel whose soft
 * weight is positive and at least `anchorWeight` loses its weak anchor (the soft one fixes its level and
 * the prior does not bias it); a softer one keeps both. `unconstrainedCount` is unaffected. Producing the
 * arrays (non-local KNN bridging over the Oklab-and-position feature) is `matting-knn.ts`. Without the
 * option nothing in the solve changes.
 *
 * SOLVER. Diagonal-preconditioned CG with a relative and an absolute residual criterion, an
 * iteration cap and an explicit breakdown status. A non-positive or non-finite p.Ap is reported as
 * `breakdown`, NOT repaired with `max(pAp, 1e-20)` (spec section 6.2): clamping hides an indefinite
 * or corrupted operator and then divides by a made-up number. Cancelled and breakdown runs return no
 * alpha, so a caller cannot publish a half-solved matte.
 *
 * SPEC DEVIATIONS (all tested):
 *  1. The spec states the window regulariser as `+ epsilon I` in section 1 and as `+ epsilon/9 I` in
 *     section 4.2. They differ by 9x. This file uses Levin's `epsilon/9` (section 4.2) and exposes
 *     `epsilon`.
 *  2. No iteration count is promised: the matting Laplacian is ill-conditioned and the number of
 *     iterations depends on band width and image. `iterations` and `relativeResidual` are reported.
 *  3. Input RGB must be straight (un-premultiplied) linear light; premultiplied RGB reads alpha fall-
 *     off as dark pigment (spec section 6.3, caller's job).
 *
 * Memory: 9 doubles per window overlapping the unknown band (3 mean + 6 precision), plus O(N)
 * index arrays. Windows touching only known pixels are never built.
 */

export const TRIMAP_BACKGROUND = 0;
export const TRIMAP_UNKNOWN = 128;
export const TRIMAP_FOREGROUND = 255;

export const MATTING_DEFAULT_EPSILON = 1e-5;

export interface MattingInput {
  readonly width: number;
  readonly height: number;
  /** Straight linear RGB, three values per pixel. */
  readonly rgb: ArrayLike<number>;
  /** 0 = definite background, 255 = definite foreground, anything else = unknown. */
  readonly trimap: Uint8Array;
}

export interface MattingOptions {
  /** Window regulariser (Levin's epsilon). Default 1e-5. */
  epsilon?: number;
  /** Iteration cap. Default 500. */
  maxIterations?: number;
  /** Relative residual target ||r|| / ||b||. Default 1e-6. */
  tolerance?: number;
  /** Absolute residual floor. Default 1e-12. */
  absoluteTolerance?: number;
  /** Initial guess for the unknown pixels, and the anchor value of unconstrained ones. */
  prior?: ArrayLike<number>;
  /** Weight of the anchor on unconstrained components. Default 1e-3. */
  anchorWeight?: number;
  /**
   * Per-unknown-pixel soft anchors (for example from `buildKnnSoftAnchors`). Default none: the code path
   * and the result are then exactly those of a solve without the option.
   */
  softAnchors?: MattingSoftAnchors;
  signal?: AbortSignal;
}

/**
 * The energy `sum_u weight[u] * (alpha_u - target[u])^2` added to the matting energy. Both arrays have one
 * entry per UNKNOWN pixel, in ascending pixel-index order (the order of `MattingOperator.unknown`); the
 * length is checked against the trimap. `weight` is finite and >= 0, `target` finite (an alpha, so
 * normally in [0, 1]). It adds `diag(weight)` to the operator and `weight * target` to the right-hand
 * side, which keeps the system symmetric positive semidefinite for conjugate gradients.
 */
export interface MattingSoftAnchors {
  readonly weight: ArrayLike<number>;
  readonly target: ArrayLike<number>;
}

export type MattingStatus = 'converged' | 'max-iterations' | 'breakdown' | 'cancelled' | 'trivial';

export interface MattingResult {
  /** Final matte in [0, 1], known pixels exactly 0 or 1. `null` on `breakdown` and `cancelled`. */
  readonly alpha: Float32Array | null;
  readonly status: MattingStatus;
  readonly iterations: number;
  readonly relativeResidual: number;
  readonly unknownCount: number;
  readonly unconstrainedCount: number;
}

const assertInput = (input: MattingInput): void => {
  const { width, height, rgb, trimap } = input;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError('matting: width and height must be non-negative integers');
  }
  if (rgb.length !== width * height * 3) throw new RangeError('matting: rgb length must be width * height * 3');
  if (trimap.length !== width * height) throw new RangeError('matting: trimap length must be width * height');
};

/** Per-window statistics, indexed by window centre pixel. Only `active` windows are filled. */
export interface WindowStats {
  readonly width: number;
  readonly height: number;
  /** Window centre pixel indices, in ascending order. */
  readonly centres: Int32Array;
  /** Centre pixel index -> ordinal in `centres`, or -1. */
  readonly ordinal: Int32Array;
  /** 3 values per ordinal. */
  readonly mean: Float64Array;
  /** 6 values per ordinal: xx, xy, xz, yy, yz, zz of (Sigma + epsilon/9 I)^-1. */
  readonly precision: Float64Array;
}

const isInteriorCentre = (x: number, y: number, width: number, height: number): boolean =>
  x >= 1 && y >= 1 && x <= width - 2 && y <= height - 2;

/**
 * Centred two-pass covariance (never E[II^T] - mu mu^T) and the analytic 3x3 inverse of the
 * regularised covariance. `active` (optional, one byte per pixel) selects the pixels whose windows are
 * needed: a window is built iff one of its nine pixels is active.
 */
export const buildWindowStats = (
  rgb: ArrayLike<number>,
  width: number,
  height: number,
  epsilon: number = MATTING_DEFAULT_EPSILON,
  active?: Uint8Array
): WindowStats => {
  if (!(epsilon > 0) || !Number.isFinite(epsilon)) throw new RangeError('matting: epsilon must be positive and finite');
  const count = width * height;
  if (active && active.length !== count) throw new RangeError('matting: active mask length must equal width * height');
  const ordinal = new Int32Array(count).fill(-1);
  const list: number[] = [];
  for (let y = 1; y <= height - 2; y++) {
    for (let x = 1; x <= width - 2; x++) {
      const centre = y * width + x;
      if (active) {
        let touches = false;
        for (let dy = -1; dy <= 1 && !touches; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (active[centre + dy * width + dx]) {
              touches = true;
              break;
            }
          }
        }
        if (!touches) continue;
      }
      ordinal[centre] = list.length;
      list.push(centre);
    }
  }
  const centres = Int32Array.from(list);
  const mean = new Float64Array(centres.length * 3);
  const precision = new Float64Array(centres.length * 6);
  const ridge = epsilon / 9;
  for (let w = 0; w < centres.length; w++) {
    const centre = centres[w];
    let mr = 0;
    let mg = 0;
    let mb = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const p = (centre + dy * width + dx) * 3;
        mr += rgb[p];
        mg += rgb[p + 1];
        mb += rgb[p + 2];
      }
    }
    mr /= 9;
    mg /= 9;
    mb /= 9;
    let xx = 0;
    let xy = 0;
    let xz = 0;
    let yy = 0;
    let yz = 0;
    let zz = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const p = (centre + dy * width + dx) * 3;
        const r = rgb[p] - mr;
        const g = rgb[p + 1] - mg;
        const b = rgb[p + 2] - mb;
        xx += r * r;
        xy += r * g;
        xz += r * b;
        yy += g * g;
        yz += g * b;
        zz += b * b;
      }
    }
    xx = xx / 9 + ridge;
    xy /= 9;
    xz /= 9;
    yy = yy / 9 + ridge;
    yz /= 9;
    zz = zz / 9 + ridge;
    // Cofactor inverse of the symmetric matrix [[xx xy xz] [xy yy yz] [xz yz zz]].
    const c00 = yy * zz - yz * yz;
    const c01 = xz * yz - xy * zz;
    const c02 = xy * yz - xz * yy;
    const c11 = xx * zz - xz * xz;
    const c12 = xy * xz - xx * yz;
    const c22 = xx * yy - xy * xy;
    const det = xx * c00 + xy * c01 + xz * c02;
    const inv = 1 / det;
    mean[w * 3] = mr;
    mean[w * 3 + 1] = mg;
    mean[w * 3 + 2] = mb;
    precision[w * 6] = c00 * inv;
    precision[w * 6 + 1] = c01 * inv;
    precision[w * 6 + 2] = c02 * inv;
    precision[w * 6 + 3] = c11 * inv;
    precision[w * 6 + 4] = c12 * inv;
    precision[w * 6 + 5] = c22 * inv;
  }
  return { width, height, centres, ordinal, mean, precision };
};

/**
 * The dense N x N matting Laplacian, for tests and tiny images only (N <= 4096). Row-major
 * `Float64Array(N * N)`. Uses the textbook pair-weight form, independent of the matrix-free code.
 */
export const denseMattingLaplacian = (
  rgb: ArrayLike<number>,
  width: number,
  height: number,
  epsilon: number = MATTING_DEFAULT_EPSILON
): Float64Array => {
  const n = width * height;
  if (n > 4096) throw new RangeError('matting: dense reference is limited to 4096 pixels');
  const lap = new Float64Array(n * n);
  const stats = buildWindowStats(rgb, width, height, epsilon);
  for (let w = 0; w < stats.centres.length; w++) {
    const centre = stats.centres[w];
    const members: number[] = [];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) members.push(centre + dy * width + dx);
    const m = [stats.mean[w * 3], stats.mean[w * 3 + 1], stats.mean[w * 3 + 2]];
    const q = stats.precision;
    const o = w * 6;
    for (const i of members) {
      const di = [rgb[i * 3] - m[0], rgb[i * 3 + 1] - m[1], rgb[i * 3 + 2] - m[2]];
      for (const j of members) {
        const dj = [rgb[j * 3] - m[0], rgb[j * 3 + 1] - m[1], rgb[j * 3 + 2] - m[2]];
        const form =
          di[0] * (q[o] * dj[0] + q[o + 1] * dj[1] + q[o + 2] * dj[2]) +
          di[1] * (q[o + 1] * dj[0] + q[o + 3] * dj[1] + q[o + 4] * dj[2]) +
          di[2] * (q[o + 2] * dj[0] + q[o + 4] * dj[1] + q[o + 5] * dj[2]);
        lap[i * n + j] += (i === j ? 1 : 0) - (1 + form) / 9;
      }
    }
  }
  return lap;
};

export interface PcgOptions {
  maxIterations?: number;
  tolerance?: number;
  absoluteTolerance?: number;
  initial?: Float64Array;
  signal?: AbortSignal;
}

export type PcgStatus = 'converged' | 'max-iterations' | 'breakdown' | 'cancelled';

export interface PcgResult {
  readonly x: Float64Array;
  readonly status: PcgStatus;
  readonly iterations: number;
  readonly residualNorm: number;
  readonly relativeResidual: number;
}

/**
 * Preconditioned CG for a symmetric positive (semi)definite operator. `inverseDiagonal` may be null
 * (identity). Breakdown (p.Ap <= 0 or any non-finite scalar) stops the run with the best iterate so
 * far and is never patched with an epsilon.
 */
export const conjugateGradient = (
  apply: (x: Float64Array, out: Float64Array) => void,
  b: Float64Array,
  inverseDiagonal: Float64Array | null,
  options: PcgOptions = {}
): PcgResult => {
  const n = b.length;
  if (inverseDiagonal && inverseDiagonal.length !== n) {
    throw new RangeError('conjugateGradient: inverseDiagonal length must equal b length');
  }
  if (options.initial && options.initial.length !== n) {
    throw new RangeError('conjugateGradient: initial length must equal b length');
  }
  const maxIterations = Math.max(0, Math.floor(options.maxIterations ?? 500));
  const tolerance = options.tolerance ?? 1e-6;
  const absoluteTolerance = options.absoluteTolerance ?? 1e-12;
  const x = options.initial ? Float64Array.from(options.initial) : new Float64Array(n);
  const r = new Float64Array(n);
  const z = new Float64Array(n);
  const p = new Float64Array(n);
  const ap = new Float64Array(n);

  let bNorm = 0;
  for (let i = 0; i < n; i++) bNorm += b[i] * b[i];
  bNorm = Math.sqrt(bNorm);
  if (!Number.isFinite(bNorm)) {
    return { x, status: 'breakdown', iterations: 0, residualNorm: Number.NaN, relativeResidual: Number.NaN };
  }

  apply(x, ap);
  let rNorm = 0;
  for (let i = 0; i < n; i++) {
    r[i] = b[i] - ap[i];
    rNorm += r[i] * r[i];
  }
  rNorm = Math.sqrt(rNorm);
  const target = Math.max(tolerance * bNorm, absoluteTolerance);
  const relative = (value: number): number => (bNorm > 0 ? value / bNorm : value);
  if (!Number.isFinite(rNorm)) {
    return { x, status: 'breakdown', iterations: 0, residualNorm: rNorm, relativeResidual: Number.NaN };
  }
  if (rNorm <= target) {
    return { x, status: 'converged', iterations: 0, residualNorm: rNorm, relativeResidual: relative(rNorm) };
  }

  let rz = 0;
  for (let i = 0; i < n; i++) {
    z[i] = inverseDiagonal ? r[i] * inverseDiagonal[i] : r[i];
    p[i] = z[i];
    rz += r[i] * z[i];
  }

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    if (options.signal?.aborted) {
      return {
        x,
        status: 'cancelled',
        iterations: iteration - 1,
        residualNorm: rNorm,
        relativeResidual: relative(rNorm),
      };
    }
    apply(p, ap);
    let pap = 0;
    for (let i = 0; i < n; i++) pap += p[i] * ap[i];
    if (!(pap > 0) || !Number.isFinite(pap) || !Number.isFinite(rz)) {
      return {
        x,
        status: 'breakdown',
        iterations: iteration - 1,
        residualNorm: rNorm,
        relativeResidual: relative(rNorm),
      };
    }
    const step = rz / pap;
    let next = 0;
    for (let i = 0; i < n; i++) {
      x[i] += step * p[i];
      r[i] -= step * ap[i];
      next += r[i] * r[i];
    }
    rNorm = Math.sqrt(next);
    if (!Number.isFinite(rNorm)) {
      return { x, status: 'breakdown', iterations: iteration, residualNorm: rNorm, relativeResidual: Number.NaN };
    }
    if (rNorm <= target) {
      return { x, status: 'converged', iterations: iteration, residualNorm: rNorm, relativeResidual: relative(rNorm) };
    }
    let rzNext = 0;
    for (let i = 0; i < n; i++) {
      z[i] = inverseDiagonal ? r[i] * inverseDiagonal[i] : r[i];
      rzNext += r[i] * z[i];
    }
    const beta = rzNext / rz;
    rz = rzNext;
    for (let i = 0; i < n; i++) p[i] = z[i] + beta * p[i];
  }
  return {
    x,
    status: 'max-iterations',
    iterations: maxIterations,
    residualNorm: rNorm,
    relativeResidual: relative(rNorm),
  };
};

/** Matrix-free L_UU over the unknown set. Exported so tests can compare it with the dense matrix. */
export interface MattingOperator {
  readonly unknown: Int32Array;
  /** y = L alpha restricted to U, where alpha has `x` on U and `known` (default 0) elsewhere. */
  apply(x: Float64Array, out: Float64Array, known?: Float64Array): void;
  /** Diagonal of L_UU. */
  diagonal(): Float64Array;
  readonly stats: WindowStats;
}

export const createMattingOperator = (
  rgb: ArrayLike<number>,
  width: number,
  height: number,
  unknown: Int32Array,
  epsilon: number = MATTING_DEFAULT_EPSILON
): MattingOperator => {
  const count = width * height;
  const activeMask = new Uint8Array(count);
  for (let u = 0; u < unknown.length; u++) activeMask[unknown[u]] = 1;
  const stats = buildWindowStats(rgb, width, height, epsilon, activeMask);
  const windowCount = stats.centres.length;
  const alphaBar = new Float64Array(windowCount);
  const fit = new Float64Array(windowCount * 3);
  const full = new Float64Array(count);

  const apply = (x: Float64Array, out: Float64Array, known?: Float64Array): void => {
    if (known) full.set(known);
    else full.fill(0);
    for (let u = 0; u < unknown.length; u++) full[unknown[u]] = x[u];
    // Pass 1: optimal linear fit of every active window.
    for (let w = 0; w < windowCount; w++) {
      const centre = stats.centres[w];
      const mr = stats.mean[w * 3];
      const mg = stats.mean[w * 3 + 1];
      const mb = stats.mean[w * 3 + 2];
      let sum = 0;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const j = centre + dy * width + dx;
          const a = full[j];
          sum += a;
          sr += (rgb[j * 3] - mr) * a;
          sg += (rgb[j * 3 + 1] - mg) * a;
          sb += (rgb[j * 3 + 2] - mb) * a;
        }
      }
      sr /= 9;
      sg /= 9;
      sb /= 9;
      const o = w * 6;
      const q = stats.precision;
      alphaBar[w] = sum / 9;
      fit[w * 3] = q[o] * sr + q[o + 1] * sg + q[o + 2] * sb;
      fit[w * 3 + 1] = q[o + 1] * sr + q[o + 3] * sg + q[o + 4] * sb;
      fit[w * 3 + 2] = q[o + 2] * sr + q[o + 4] * sg + q[o + 5] * sb;
    }
    // Pass 2: gather the residual of every window that contains the pixel.
    for (let u = 0; u < unknown.length; u++) {
      const i = unknown[u];
      const px = i % width;
      const py = (i - px) / width;
      let acc = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const cx = px + dx;
          const cy = py + dy;
          if (!isInteriorCentre(cx, cy, width, height)) continue;
          const w = stats.ordinal[cy * width + cx];
          if (w < 0) continue;
          const d0 = rgb[i * 3] - stats.mean[w * 3];
          const d1 = rgb[i * 3 + 1] - stats.mean[w * 3 + 1];
          const d2 = rgb[i * 3 + 2] - stats.mean[w * 3 + 2];
          acc += full[i] - alphaBar[w] - (d0 * fit[w * 3] + d1 * fit[w * 3 + 1] + d2 * fit[w * 3 + 2]);
        }
      }
      out[u] = acc;
    }
  };

  const diagonal = (): Float64Array => {
    const out = new Float64Array(unknown.length);
    const q = stats.precision;
    for (let u = 0; u < unknown.length; u++) {
      const i = unknown[u];
      const px = i % width;
      const py = (i - px) / width;
      let acc = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const cx = px + dx;
          const cy = py + dy;
          if (!isInteriorCentre(cx, cy, width, height)) continue;
          const w = stats.ordinal[cy * width + cx];
          if (w < 0) continue;
          const d0 = rgb[i * 3] - stats.mean[w * 3];
          const d1 = rgb[i * 3 + 1] - stats.mean[w * 3 + 1];
          const d2 = rgb[i * 3 + 2] - stats.mean[w * 3 + 2];
          const o = w * 6;
          const form =
            d0 * (q[o] * d0 + q[o + 1] * d1 + q[o + 2] * d2) +
            d1 * (q[o + 1] * d0 + q[o + 3] * d1 + q[o + 4] * d2) +
            d2 * (q[o + 2] * d0 + q[o + 4] * d1 + q[o + 5] * d2);
          acc += 1 - (1 + form) / 9;
        }
      }
      out[u] = acc;
    }
    return out;
  };

  return { unknown, apply, diagonal, stats };
};

/** Validated Float64 copies of `MattingOptions.softAnchors`, one entry per unknown pixel. */
const readSoftAnchors = (
  soft: MattingSoftAnchors,
  unknownCount: number
): { readonly weight: Float64Array; readonly target: Float64Array } => {
  if (soft.weight.length !== unknownCount || soft.target.length !== unknownCount) {
    throw new RangeError('matting: softAnchors weight and target length must equal the unknown pixel count');
  }
  const weight = new Float64Array(unknownCount);
  const target = new Float64Array(unknownCount);
  for (let u = 0; u < unknownCount; u++) {
    const w = soft.weight[u];
    const t = soft.target[u];
    if (!(w >= 0) || !Number.isFinite(w)) throw new RangeError('matting: softAnchors weight must be finite and >= 0');
    if (!Number.isFinite(t)) throw new RangeError('matting: softAnchors target must be finite');
    weight[u] = w;
    target[u] = t;
  }
  return { weight, target };
};

/** Unknown pixels whose connected unknown component (reach 2) has no known pixel within reach 2. */
const findUnconstrained = (trimap: Uint8Array, width: number, height: number): Uint8Array => {
  const count = width * height;
  const isUnknown = (i: number): boolean => trimap[i] !== TRIMAP_BACKGROUND && trimap[i] !== TRIMAP_FOREGROUND;
  const flagged = new Uint8Array(count);
  const seen = new Uint8Array(count);
  const stack: number[] = [];
  for (let seed = 0; seed < count; seed++) {
    if (seen[seed] || !isUnknown(seed)) continue;
    const members: number[] = [];
    let constrained = false;
    seen[seed] = 1;
    stack.push(seed);
    while (stack.length > 0) {
      const i = stack.pop() as number;
      members.push(i);
      const px = i % width;
      const py = (i - px) / width;
      for (let dy = -2; dy <= 2; dy++) {
        const ny = py + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const nx = px + dx;
          if (nx < 0 || nx >= width || (dx === 0 && dy === 0)) continue;
          const j = ny * width + nx;
          if (!isUnknown(j)) {
            constrained = true;
          } else if (!seen[j]) {
            seen[j] = 1;
            stack.push(j);
          }
        }
      }
    }
    if (!constrained) for (const i of members) flagged[i] = 1;
  }
  return flagged;
};

/**
 * Solve the matte over the trimap's unknown band. Known pixels are returned exactly; unknown pixels
 * are the CG solution clamped to [0, 1] (a matte outside [0, 1] is a model violation, and the
 * clamp is applied to the output only, never inside the solve).
 */
export const solveMatting = (input: MattingInput, options: MattingOptions = {}): MattingResult => {
  assertInput(input);
  const { width, height, rgb, trimap } = input;
  const count = width * height;
  const epsilon = options.epsilon ?? MATTING_DEFAULT_EPSILON;
  const anchorWeight = options.anchorWeight ?? 1e-3;
  if (options.prior && options.prior.length !== count)
    throw new RangeError('matting: prior length must be width * height');

  const alpha = new Float32Array(count);
  const unknownList: number[] = [];
  const known = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    if (trimap[i] === TRIMAP_FOREGROUND) {
      alpha[i] = 1;
      known[i] = 1;
    } else if (trimap[i] === TRIMAP_BACKGROUND) {
      alpha[i] = 0;
    } else {
      unknownList.push(i);
    }
  }
  const unknown = Int32Array.from(unknownList);
  const soft = options.softAnchors ? readSoftAnchors(options.softAnchors, unknown.length) : null;
  if (unknown.length === 0) {
    return { alpha, status: 'trivial', iterations: 0, relativeResidual: 0, unknownCount: 0, unconstrainedCount: 0 };
  }

  const unconstrainedFlags = findUnconstrained(trimap, width, height);
  let unconstrainedCount = 0;
  const anchor = new Float64Array(unknown.length);
  const priorValue = new Float64Array(unknown.length);
  for (let u = 0; u < unknown.length; u++) {
    const raw = options.prior ? options.prior[unknown[u]] : 0.5;
    priorValue[u] = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
    if (unconstrainedFlags[unknown[u]]) {
      // A soft anchor at least as stiff as the weak one takes over the level of that pixel, so the weak
      // pull towards the prior does not bias it. The pixel is still counted: the count describes the
      // trimap, not the anchors.
      if (!soft || !(soft.weight[u] > 0 && soft.weight[u] >= anchorWeight)) anchor[u] = anchorWeight;
      unconstrainedCount++;
    }
  }
  // Total diagonal stiffness per unknown pixel: the weak anchor plus the soft anchor. Without soft
  // anchors this IS the `anchor` array, so every operation below is the one that was always there.
  let pointwise = anchor;
  if (soft) {
    pointwise = new Float64Array(unknown.length);
    for (let u = 0; u < unknown.length; u++) pointwise[u] = anchor[u] + soft.weight[u];
  }

  const operator = createMattingOperator(rgb, width, height, unknown, epsilon);
  const rhs = new Float64Array(unknown.length);
  operator.apply(new Float64Array(unknown.length), rhs, known);
  for (let u = 0; u < unknown.length; u++) rhs[u] = -rhs[u] + anchor[u] * priorValue[u];
  if (soft) for (let u = 0; u < unknown.length; u++) rhs[u] += soft.weight[u] * soft.target[u];

  const diag = operator.diagonal();
  const inverseDiagonal = new Float64Array(unknown.length);
  for (let u = 0; u < unknown.length; u++) {
    const d = diag[u] + pointwise[u];
    inverseDiagonal[u] = d > 0 && Number.isFinite(d) ? 1 / d : 1;
  }

  const apply = (x: Float64Array, out: Float64Array): void => {
    operator.apply(x, out);
    for (let u = 0; u < unknown.length; u++) out[u] += pointwise[u] * x[u];
  };

  const result = conjugateGradient(apply, rhs, inverseDiagonal, {
    maxIterations: options.maxIterations ?? 500,
    tolerance: options.tolerance ?? 1e-6,
    absoluteTolerance: options.absoluteTolerance ?? 1e-12,
    initial: priorValue,
    signal: options.signal,
  });

  const base = {
    iterations: result.iterations,
    relativeResidual: result.relativeResidual,
    unknownCount: unknown.length,
    unconstrainedCount,
  };
  if (result.status === 'breakdown' || result.status === 'cancelled') {
    return { alpha: null, status: result.status, ...base };
  }
  for (let u = 0; u < unknown.length; u++) alpha[unknown[u]] = Math.min(1, Math.max(0, result.x[u]));
  return { alpha, status: result.status, ...base };
};
