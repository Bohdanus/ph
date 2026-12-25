/**
 * Adaptive Wide Angle reference PROTOTYPE (PEWORK-190, PH-33-S03). Not Photoshop's algorithm (which is not
 * published) and not Carroll, Agrawala and Agarwala's content-preserving mesh optimisation; it is the
 * smallest constraint-based thing that has the same inputs and the same invariant: the user marks lines that
 * should be straight, horizontal or vertical, and the correction is fitted so they are. Not wired into any
 * tool. Behaviour, failure modes and the corpus plan are in docs/PERSPECTIVE-WARP.md.
 *
 * Model (two parameters):
 * - `k1`: first-order radial distortion, applied with the existing Brown-Conrady code in `lens-geometry.ts`
 *   (`distortNormalized` / `undistortNormalized`; nothing is re-implemented here).
 * - `blend` in [0, 1]: how stereographic the lens projection is. With focal length `fn` (in units of the
 *   sensor half-diagonal) and scene-plane radius rho = tan(theta), the lens images a ray at
 *   r = fn * ((1 - blend) * rho + blend * 2 * tan(theta / 2)): 0 is a rectilinear lens, 1 a stereographic
 *   fisheye.
 * Correction undistorts with k1, then maps the radius back to rho, giving a rectilinear image in which
 * every straight scene line is straight. Rendering walks the output grid and samples the source through the
 * forward model (rho -> lens radius -> distort), one bilinear sample per output pixel.
 *
 * Known weakness, by construction: k1 and blend are two radial profiles that agree to leading order
 * (blend ~ -4 * k1 * fn^2 for small radius), so straight-line constraints identify the COMBINED radial
 * profile, not the two parameters separately. `jacobianCondition` reports it. A small ridge picks the
 * smallest-norm pair along the valley. Output is rectilinear only (no output-projection blend, no scaling
 * or crop; content can leave the frame), and rays at or beyond 90 degrees cannot be represented.
 *
 * Coordinates: pixel centres at (i + 0.5, j + 0.5); normalised u = (x - cx) / f with f the half diagonal,
 * as in `lens-geometry.ts`; y points down.
 */

import type { Point } from '../contexts/general-types.ts';
import { distortNormalized, undistortNormalized } from './lens-geometry.ts';

export type LineConstraintKind = 'straight' | 'horizontal' | 'vertical';

export type LineConstraint = Readonly<{
  kind: LineConstraintKind;
  /**
   * Points in SOURCE image pixels along the line the user marked, at least two (the fit ignores a shorter
   * line and counts it). Every coordinate must be finite; `solveWideAngleCorrection` throws `RangeError`.
   */
  points: readonly Point[];
  /**
   * Relative weight, default 1: it scales the squared residuals, so a weight of 4 counts like four identical
   * constraints. A finite number >= 0; `solveWideAngleCorrection` throws `RangeError` for anything else.
   */
  weight?: number;
}>;

export type WideAngleGeometry = Readonly<{
  /** Image size: positive integers. */
  width: number;
  height: number;
  /** Principal point in pixels, default the image centre. */
  principal?: Point;
  /** Focal length in units of the half diagonal. Default 1 (about a 90 degree diagonal field of view). */
  focal?: number;
}>;

export type WideAngleParams = Readonly<{ k1: number; blend: number }>;

export const IDENTITY_WIDE_ANGLE: WideAngleParams = Object.freeze({ k1: 0, blend: 0 });

export const K1_RANGE = Object.freeze({ min: -0.6, max: 0.6 });
export const BLEND_RANGE = Object.freeze({ min: 0, max: 1 });

const PARAM_SNAP = 1e-9;
const DEFAULT_FOCAL = 1;
/** Largest cosine between the residuals and a parameter's derivative that still counts as a minimum. */
const STATIONARY_COSINE = 1e-3;
/** A residual norm, in pixels, that is zero for the purpose of judging convergence. */
const ZERO_RESIDUAL = 1e-6;
/** Smallest ratio of the two singular values of the data Jacobian at which both parameters are determined. */
const RANK_RATIO = 1e-6;
/** Data sensitivity, per half diagonal and unit root weight, below which it is rounding noise. */
const SENSITIVITY_NOISE = 1e-7;

type Frame = Readonly<{ cx: number; cy: number; f: number; fn: number }>;

function frameOf(g: WideAngleGeometry): Frame {
  if (!Number.isInteger(g.width) || !Number.isInteger(g.height) || !(g.width > 0) || !(g.height > 0)) {
    throw new RangeError('Wide angle correction needs a positive integer image size');
  }
  const fn = g.focal ?? DEFAULT_FOCAL;
  if (!(fn > 0) || !Number.isFinite(fn)) throw new RangeError('Wide angle focal length must be positive');
  const cx = g.principal?.x ?? g.width / 2;
  const cy = g.principal?.y ?? g.height / 2;
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) {
    throw new RangeError('Wide angle principal point must be finite');
  }
  return {
    cx,
    cy,
    f: Math.hypot(g.width, g.height) / 2,
    fn,
  };
}

// ---------------------------------------------------------------------------------------------------
// Projection profile
// ---------------------------------------------------------------------------------------------------

/** Lens image radius per unit focal length for scene-plane radius rho = tan(theta). Monotone in rho. */
export function lensRadius(rho: number, blend: number): number {
  return (1 - blend) * rho + (blend * 2 * rho) / (1 + Math.sqrt(1 + rho * rho));
}

/**
 * Inverse of `lensRadius` by bisection; null when `radius` is beyond the 90 degree limit (>= 2 for blend 1).
 *
 * Also null when the inputs are outside the model: a radius that is not a finite number >= 0 (a radius is a
 * distance; NaN and negative values used to come back as a made-up small number or as themselves), or a blend
 * that is not a finite number in BLEND_RANGE (the fit clamps to it, so only a direct caller can pass others).
 * A zero radius is 0 for any valid blend, and an invalid blend is refused even then.
 */
export function sceneRadius(radius: number, blend: number): number | null {
  if (!Number.isFinite(blend) || blend < BLEND_RANGE.min || blend > BLEND_RANGE.max) return null;
  if (!Number.isFinite(radius) || radius < 0) return null;
  if (radius === 0) return 0;
  if (blend === 0) return radius;
  let hi = 1;
  while (lensRadius(hi, blend) < radius) {
    hi *= 2;
    if (hi > 1e8) return null;
  }
  let lo = 0;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (lensRadius(mid, blend) < radius) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

// ---------------------------------------------------------------------------------------------------
// Point maps
// ---------------------------------------------------------------------------------------------------

function brown(k1: number) {
  return { k1, k2: 0, k3: 0, p1: 0, p2: 0 };
}

/** Source pixel to corrected (rectilinear) output pixel. Null when the model cannot represent the point. */
export function correctPoint(params: WideAngleParams, geometry: WideAngleGeometry, point: Point): Point | null {
  const frame = frameOf(geometry);
  return correctWithFrame(params, frame, point);
}

function correctWithFrame(params: WideAngleParams, frame: Frame, point: Point): Point | null {
  if (params.k1 === 0 && params.blend === 0) return { x: point.x, y: point.y };
  let ux = (point.x - frame.cx) / frame.f;
  let uy = (point.y - frame.cy) / frame.f;
  if (params.k1 !== 0) {
    const undistorted = undistortNormalized([ux, uy], brown(params.k1));
    if (!undistorted) return null;
    [ux, uy] = undistorted;
  }
  const radius = Math.hypot(ux, uy);
  if (params.blend !== 0 && radius > 0) {
    const rho = sceneRadius(radius / frame.fn, params.blend);
    if (rho === null) return null;
    const scale = (rho * frame.fn) / radius;
    ux *= scale;
    uy *= scale;
  }
  return { x: ux * frame.f + frame.cx, y: uy * frame.f + frame.cy };
}

/** Corrected output pixel to the source pixel to sample (the forward lens model). */
export function sourcePointForOutput(params: WideAngleParams, geometry: WideAngleGeometry, point: Point): Point {
  const frame = frameOf(geometry);
  return sourceWithFrame(params, frame, point);
}

function sourceWithFrame(params: WideAngleParams, frame: Frame, point: Point): Point {
  if (params.k1 === 0 && params.blend === 0) return { x: point.x, y: point.y };
  let ux = (point.x - frame.cx) / frame.f;
  let uy = (point.y - frame.cy) / frame.f;
  const radius = Math.hypot(ux, uy);
  if (params.blend !== 0 && radius > 0) {
    const scale = (frame.fn * lensRadius(radius / frame.fn, params.blend)) / radius;
    ux *= scale;
    uy *= scale;
  }
  if (params.k1 !== 0) [ux, uy] = distortNormalized([ux, uy], brown(params.k1));
  return { x: ux * frame.f + frame.cx, y: uy * frame.f + frame.cy };
}

// ---------------------------------------------------------------------------------------------------
// Constraint residuals
// ---------------------------------------------------------------------------------------------------

/**
 * Residuals in output pixels for one constraint, from points already corrected. `straight`: signed distance
 * of each point from the orthogonal-regression line through them. `horizontal`: deviation of y from the
 * mean. `vertical`: deviation of x from the mean.
 *
 * The sign of a `straight` residual follows the direction of travel from the first to the last point: it is
 * positive on the side that `(-dy, dx)` points to, `d` being that direction. The principal axis alone only
 * fixes the line up to sign, and `atan2` jumps by pi where `sxy` changes sign near a vertical line; taking the
 * normal from it would flip every residual between two nearby evaluations, and the solver's finite-difference
 * Jacobian would subtract residuals of opposite sign.
 */
export function constraintResiduals(kind: LineConstraintKind, corrected: readonly Point[]): number[] {
  const n = corrected.length;
  let mx = 0;
  let my = 0;
  for (const p of corrected) {
    mx += p.x;
    my += p.y;
  }
  mx /= n;
  my /= n;
  if (kind === 'horizontal') return corrected.map((p) => p.y - my);
  if (kind === 'vertical') return corrected.map((p) => p.x - mx);
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const p of corrected) {
    sxx += (p.x - mx) ** 2;
    sxy += (p.x - mx) * (p.y - my);
    syy += (p.y - my) ** 2;
  }
  const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  let ax = Math.cos(angle);
  let ay = Math.sin(angle);
  const first = corrected[0];
  const last = corrected[n - 1];
  if (ax * (last.x - first.x) + ay * (last.y - first.y) < 0) {
    ax = -ax;
    ay = -ay;
  }
  const nx = -ay;
  const ny = ax;
  return corrected.map((p) => nx * (p.x - mx) + ny * (p.y - my));
}

/** All weighted residuals for a parameter pair, or null when any constrained point cannot be corrected. */
function residualVector(
  params: WideAngleParams,
  frame: Frame,
  constraints: readonly LineConstraint[],
  ridge: number
): number[] | null {
  const out: number[] = [];
  for (const constraint of constraints) {
    const corrected: Point[] = [];
    for (const p of constraint.points) {
      const c = correctWithFrame(params, frame, p);
      if (!c) return null;
      corrected.push(c);
    }
    const w = Math.sqrt(constraint.weight ?? 1);
    for (const r of constraintResiduals(constraint.kind, corrected)) out.push(w * r);
  }
  const s = Math.sqrt(ridge) * frame.f;
  out.push(s * params.k1, s * params.blend);
  return out;
}

const sumSquares = (values: readonly number[]) => values.reduce((total, v) => total + v * v, 0);

/** RMS constraint residual in output pixels (no ridge term, unweighted); Infinity when uncorrectable. */
export function constraintRms(
  params: WideAngleParams,
  geometry: WideAngleGeometry,
  constraints: readonly LineConstraint[]
): number {
  const frame = frameOf(geometry);
  let total = 0;
  let count = 0;
  for (const constraint of constraints) {
    const corrected: Point[] = [];
    for (const p of constraint.points) {
      const c = correctWithFrame(params, frame, p);
      if (!c) return Infinity;
      corrected.push(c);
    }
    for (const r of constraintResiduals(constraint.kind, corrected)) {
      total += r * r;
      count++;
    }
  }
  return count === 0 ? 0 : Math.sqrt(total / count);
}

// ---------------------------------------------------------------------------------------------------
// Solver
// ---------------------------------------------------------------------------------------------------

export type SolveOptions = Readonly<{
  /** Tikhonov weight on both parameters, relative to residuals in pixels. Default 1e-6. */
  ridge?: number;
  maxIterations?: number;
}>;

export type WideAngleSolution =
  | Readonly<{
      ok: true;
      params: WideAngleParams;
      rmsBefore: number;
      rmsAfter: number;
      iterations: number;
      /**
       * True only when the solver stopped at a minimum within the parameter bounds. False when it ran out of
       * iterations, could not take a step, or was held where the cost still slopes (for example against the
       * fold of the radial model); `params` is then the best pair reached, not a fit.
       */
      converged: boolean;
      /**
       * False when the constraints alone, without the ridge, do not determine both parameters (all weights
       * zero, two-point `straight` lines, a single residual direction); `params` is then largely the ridge's
       * choice.
       */
      identifiable: boolean;
      /**
       * sqrt(largest / smallest eigenvalue) of J^T J at the solution; large means k1 and blend trade off. J
       * includes the ridge rows, so a finite value does not show that the data determine the parameters.
       */
      jacobianCondition: number;
      residualCount: number;
      /** Constraints left out of the fit because they have fewer than two points. */
      ignoredConstraints: number;
    }>
  | Readonly<{ ok: false; reason: 'no-constraints' | 'uncorrectable' }>;

const clampParams = (k1: number, blend: number): WideAngleParams => ({
  k1: Math.min(K1_RANGE.max, Math.max(K1_RANGE.min, k1)),
  blend: Math.min(BLEND_RANGE.max, Math.max(BLEND_RANGE.min, blend)),
});

/** Whether the cost is level along one parameter, or slopes only out of the bound it sits on. */
function isLevel(
  gradient: number,
  curvature: number,
  value: number,
  range: Readonly<{ min: number; max: number }>,
  residualNorm: number
): boolean {
  if ((value <= range.min && gradient > 0) || (value >= range.max && gradient < 0)) return true;
  return Number.isFinite(curvature) && Math.abs(gradient) <= STATIONARY_COSINE * Math.sqrt(curvature) * residualNorm;
}

/** Whether the data rows of the Jacobian (columns k1, blend) have full rank above rounding noise. */
function determinesBoth(k1Column: readonly number[], blendColumn: readonly number[], noise: number): boolean {
  const h00 = sumSquares(k1Column);
  const h11 = sumSquares(blendColumn);
  if (!(h00 > 0)) return false;
  const h01 = k1Column.reduce((t, v, i) => t + v * blendColumn[i], 0);
  const largest = (h00 + h11) / 2 + Math.hypot((h00 - h11) / 2, h01);
  // determinant / largest eigenvalue, with the determinant taken from the orthogonal part so it does not cancel
  const orthogonal = sumSquares(blendColumn.map((v, i) => v - (h01 / h00) * k1Column[i]));
  const smallest = h00 * (orthogonal / largest);
  return Math.sqrt(smallest) > Math.max(RANK_RATIO * Math.sqrt(largest), noise);
}

/**
 * Fit (k1, blend) by Levenberg-Marquardt on the line-constraint residuals, started from the best point of a
 * fixed coarse grid (identity first, so ties keep the identity). Deterministic: no randomness, fixed
 * iteration order, finite-difference Jacobian with a fixed step. Constraints with fewer than two points are
 * ignored and counted in `ignoredConstraints`. Parameters closer than 1e-9 to zero are snapped to exactly zero.
 *
 * Throws `RangeError` for invalid geometry, a non-finite point coordinate, a weight or `ridge` that is not a
 * finite number >= 0, or a `maxIterations` that is not an integer >= 0.
 */
export function solveWideAngleCorrection(
  geometry: WideAngleGeometry,
  constraints: readonly LineConstraint[],
  options: SolveOptions = {}
): WideAngleSolution {
  const frame = frameOf(geometry);
  const ridge = options.ridge ?? 1e-6;
  if (!(Number.isFinite(ridge) && ridge >= 0)) {
    throw new RangeError(`Wide angle ridge ${ridge} must be a finite number >= 0`);
  }
  const maxIterations = options.maxIterations ?? 60;
  if (!(Number.isInteger(maxIterations) && maxIterations >= 0)) {
    throw new RangeError(`Wide angle maxIterations ${maxIterations} must be an integer >= 0`);
  }
  for (const constraint of constraints) {
    const weight = constraint.weight;
    if (weight !== undefined && !(Number.isFinite(weight) && weight >= 0)) {
      throw new RangeError(`Wide angle constraint weight ${weight} must be a finite number >= 0`);
    }
    if (!constraint.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))) {
      throw new RangeError('Wide angle constraint points must have finite coordinates');
    }
  }
  const usable = constraints.filter((c) => c.points.length >= 2);
  if (usable.length === 0) return { ok: false, reason: 'no-constraints' };

  const cost = (p: WideAngleParams) => {
    const r = residualVector(p, frame, usable, ridge);
    return r ? sumSquares(r) : Infinity;
  };

  let best: WideAngleParams = IDENTITY_WIDE_ANGLE;
  let bestCost = cost(best);
  for (const blend of [0, 0.25, 0.5, 0.75, 1]) {
    for (const k1 of [0, -0.05, 0.05, -0.1, 0.1, -0.2, 0.2, -0.3, 0.3]) {
      const candidate = clampParams(k1, blend);
      const c = cost(candidate);
      if (c < bestCost) {
        best = candidate;
        bestCost = c;
      }
    }
  }
  if (!Number.isFinite(bestCost)) return { ok: false, reason: 'uncorrectable' };

  const step = 1e-6;
  const jacobianAt = (p: WideAngleParams): { j: number[][]; r: number[] } | null => {
    const r = residualVector(p, frame, usable, ridge);
    if (!r) return null;
    const columns: number[][] = [];
    for (const axis of ['k1', 'blend'] as const) {
      const hi = clampParams(p.k1 + (axis === 'k1' ? step : 0), p.blend + (axis === 'blend' ? step : 0));
      const lo = clampParams(p.k1 - (axis === 'k1' ? step : 0), p.blend - (axis === 'blend' ? step : 0));
      const rh = residualVector(hi, frame, usable, ridge);
      const rl = residualVector(lo, frame, usable, ridge);
      if (!rh || !rl) return null;
      const span = hi[axis] - lo[axis];
      columns.push(rh.map((v, i) => (v - rl[i]) / span));
    }
    return { j: columns, r };
  };

  let params = best;
  let damping = 1e-3;
  let iterations = 0;
  let converged = false;
  let stalled = false;
  let condition = 1;
  for (; iterations < maxIterations; iterations++) {
    const lin = jacobianAt(params);
    if (!lin) break;
    const [c0, c1] = lin.j;
    const h00 = sumSquares(c0);
    const h11 = sumSquares(c1);
    const h01 = c0.reduce((t, v, i) => t + v * c1[i], 0);
    const g0 = c0.reduce((t, v, i) => t + v * lin.r[i], 0);
    const g1 = c1.reduce((t, v, i) => t + v * lin.r[i], 0);
    const mean = (h00 + h11) / 2;
    const disc = Math.sqrt(Math.max(0, ((h00 - h11) / 2) ** 2 + h01 * h01));
    const lowest = mean - disc;
    condition = lowest > 0 ? Math.sqrt((mean + disc) / lowest) : Infinity;
    if (Math.hypot(g0, g1) < 1e-12 * Math.max(1, Math.sqrt(sumSquares(lin.r)))) {
      converged = true;
      break;
    }
    const currentCost = sumSquares(lin.r);
    // Judged here, before the step, for the two ways of giving up below: neither implies a minimum.
    const residualNorm = Math.sqrt(currentCost);
    const atMinimum =
      residualNorm <= ZERO_RESIDUAL ||
      (isLevel(g0, h00, params.k1, K1_RANGE, residualNorm) &&
        isLevel(g1, h11, params.blend, BLEND_RANGE, residualNorm));
    let accepted = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      const a00 = h00 + damping * (h00 + 1e-12);
      const a11 = h11 + damping * (h11 + 1e-12);
      const det = a00 * a11 - h01 * h01;
      if (!(Math.abs(det) > 0)) {
        damping *= 10;
        continue;
      }
      const d0 = -(a11 * g0 - h01 * g1) / det;
      const d1 = -(-h01 * g0 + a00 * g1) / det;
      const candidate = clampParams(params.k1 + d0, params.blend + d1);
      const c = cost(candidate);
      if (c < currentCost) {
        const move = Math.hypot(candidate.k1 - params.k1, candidate.blend - params.blend);
        params = candidate;
        damping = Math.max(damping / 10, 1e-12);
        accepted = true;
        stalled = move < 1e-13;
        break;
      }
      damping *= 10;
    }
    if (!accepted || stalled) {
      converged = atMinimum;
      break;
    }
  }

  const snapped: WideAngleParams = {
    k1: Math.abs(params.k1) < PARAM_SNAP ? 0 : params.k1,
    blend: Math.abs(params.blend) < PARAM_SNAP ? 0 : params.blend,
  };
  // Rank of the data rows alone (the last two rows are the ridge), at the identity if the solution has no
  // correctable neighbourhood to difference.
  const atSolution = jacobianAt(snapped) ?? jacobianAt(IDENTITY_WIDE_ANGLE);
  const largestWeight = usable.reduce((largest, c) => Math.max(largest, c.weight ?? 1), 0);
  const identifiable =
    atSolution !== null &&
    determinesBoth(
      atSolution.j[0].slice(0, -2),
      atSolution.j[1].slice(0, -2),
      SENSITIVITY_NOISE * frame.f * Math.sqrt(largestWeight)
    );
  return {
    ok: true,
    params: Object.freeze(snapped),
    rmsBefore: constraintRms(IDENTITY_WIDE_ANGLE, geometry, usable),
    rmsAfter: constraintRms(snapped, geometry, usable),
    iterations,
    converged,
    identifiable,
    jacobianCondition: condition,
    residualCount: usable.reduce((total, c) => total + c.points.length, 0),
    ignoredConstraints: constraints.length - usable.length,
  };
}

// ---------------------------------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------------------------------

function makeImageData(width: number, height: number): ImageData {
  return { data: new Uint8ClampedArray(width * height * 4), width, height, colorSpace: 'srgb' } as ImageData;
}

/**
 * Single-pass correction: walk the output grid, map each pixel centre to the source through the forward
 * lens model and take one alpha-weighted bilinear sample (texel-centre clamped, the same convention as
 * `homography-resample.ts`). Samples outside the source are transparent. With identity parameters the
 * source is copied byte for byte. `geometry` must be the principal point and focal length the fit was made
 * with (the defaults are the image centre and 1, like the other functions here); the image size is the
 * source's.
 */
export function renderWideAngleCorrected(
  source: ImageData,
  params: WideAngleParams,
  geometry: Pick<WideAngleGeometry, 'principal' | 'focal'> = {}
): ImageData {
  const { width, height } = source;
  const frame = frameOf({ width, height, ...geometry });
  const output = makeImageData(width, height);
  if (params.k1 === 0 && params.blend === 0) {
    output.data.set(source.data);
    return output;
  }
  const src = source.data;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = sourceWithFrame(params, frame, { x: x + 0.5, y: y + 0.5 });
      if (!(p.x >= 0 && p.x <= width && p.y >= 0 && p.y <= height)) continue;
      const u = Math.min(Math.max(p.x, 0.5), width - 0.5);
      const v = Math.min(Math.max(p.y, 0.5), height - 0.5);
      const left = Math.min(Math.floor(u - 0.5), width - 1);
      const top = Math.min(Math.floor(v - 0.5), height - 1);
      const right = Math.min(left + 1, width - 1);
      const bottom = Math.min(top + 1, height - 1);
      const wr = u - 0.5 - left;
      const wb = v - 0.5 - top;
      const taps = [
        [(top * width + left) * 4, (1 - wr) * (1 - wb)],
        [(top * width + right) * 4, wr * (1 - wb)],
        [(bottom * width + left) * 4, (1 - wr) * wb],
        [(bottom * width + right) * 4, wr * wb],
      ];
      let alpha = 0;
      let red = 0;
      let green = 0;
      let blue = 0;
      for (const [offset, w] of taps) {
        const a = src[offset + 3] * w;
        alpha += a;
        red += src[offset] * a;
        green += src[offset + 1] * a;
        blue += src[offset + 2] * a;
      }
      if (!(alpha > 0)) continue;
      const o = (y * width + x) * 4;
      output.data[o] = red / alpha;
      output.data[o + 1] = green / alpha;
      output.data[o + 2] = blue / alpha;
      output.data[o + 3] = alpha;
    }
  }
  return output;
}
