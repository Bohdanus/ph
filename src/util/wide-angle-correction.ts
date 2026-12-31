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
import { throwIfAborted } from './fft2d.ts';
import { distortNormalized, undistortNormalized } from './lens-geometry.ts';
import { MAX_RASTER_FILTER_PIXELS } from './raster-filter-limit.ts';
import { MAX_PSD_SIDE } from './raster-limits.ts';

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
   * constraints and a weight of 0 ignores the line: it is neither fitted nor measured. A finite number >= 0;
   * `solveWideAngleCorrection` throws `RangeError` for anything else.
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

// Work limits of the solver and the renderer, inclusive; anything above one throws `RangeError`.

/** Longest image side: the longest a PSD document or layer can have here. */
export const MAX_WIDE_ANGLE_SIDE = MAX_PSD_SIDE;
/** Rendered area: the whole-layer filter budget, so a 12 or 24 megapixel photo fits. The solve's work does not grow with it. */
export const MAX_WIDE_ANGLE_PIXELS = MAX_RASTER_FILTER_PIXELS;
/** Constraints in one solve: lines are marked by hand, so real use is a few dozen. */
export const MAX_WIDE_ANGLE_CONSTRAINTS = 256;
/** Points on one constraint: a line traced pixel by pixel across a 24 megapixel frame is about 7,200. */
export const MAX_WIDE_ANGLE_POINTS_PER_CONSTRAINT = 8192;
/** Points over all constraints, which solve time grows with: a few seconds for a typical fit at this size. */
export const MAX_WIDE_ANGLE_TOTAL_POINTS = 32_768;
/** Solver iterations a caller may ask for; the default is 60. */
export const MAX_WIDE_ANGLE_ITERATIONS = 500;

const CONSTRAINT_KINDS: readonly LineConstraintKind[] = ['straight', 'horizontal', 'vertical'];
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

function assertWorkableSides(width: number, height: number): void {
  if (width > MAX_WIDE_ANGLE_SIDE || height > MAX_WIDE_ANGLE_SIDE) {
    throw new RangeError(`Wide angle image side ${Math.max(width, height)} exceeds ${MAX_WIDE_ANGLE_SIDE}`);
  }
}

function assertWorkableSize(width: number, height: number): void {
  assertWorkableSides(width, height);
  if (width * height > MAX_WIDE_ANGLE_PIXELS) {
    throw new RangeError(`Wide angle image of ${width * height} pixels exceeds ${MAX_WIDE_ANGLE_PIXELS} pixels`);
  }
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
  ridge: number,
  signal: AbortSignal | undefined
): number[] | null {
  const out: number[] = [];
  for (const constraint of constraints) {
    throwIfAborted(signal);
    // Not even correctability: a line with no weight must not rule out any pair.
    if (constraint.weight === 0) continue;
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

/**
 * RMS constraint residual in output pixels (no ridge term, unweighted); Infinity when uncorrectable, 0 when
 * there is nothing to measure. A line with fewer than two points or with weight 0 is left out, as the fit
 * leaves it out.
 */
export function constraintRms(
  params: WideAngleParams,
  geometry: WideAngleGeometry,
  constraints: readonly LineConstraint[]
): number {
  const frame = frameOf(geometry);
  let total = 0;
  let count = 0;
  for (const constraint of constraints) {
    if (constraint.points.length < 2 || constraint.weight === 0) continue;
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
  /** Polled before each constraint of each evaluation; once aborted the solve throws `OperationAbortedError`. */
  signal?: AbortSignal;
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
       * sqrt(largest / smallest eigenvalue) of J^T J at `params`; large means k1 and blend trade off. J
       * includes the ridge rows, so a finite value does not show that the data determine the parameters.
       * Infinity when J is singular or cannot be taken there (a point at the fold of the radial model).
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

/** sqrt(largest / smallest eigenvalue) of J^T J for the columns k1, blend; Infinity when it is singular. */
function conditionOf(k1Column: readonly number[], blendColumn: readonly number[]): number {
  const h00 = sumSquares(k1Column);
  const h11 = sumSquares(blendColumn);
  const h01 = k1Column.reduce((t, v, i) => t + v * blendColumn[i], 0);
  const mean = (h00 + h11) / 2;
  const disc = Math.sqrt(Math.max(0, ((h00 - h11) / 2) ** 2 + h01 * h01));
  const lowest = mean - disc;
  return lowest > 0 ? Math.sqrt((mean + disc) / lowest) : Infinity;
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
 * ignored and counted in `ignoredConstraints`; those with weight 0 are ignored too, in the fit, both RMS
 * figures and `residualCount`. Parameters closer than 1e-9 to zero are snapped to exactly zero.
 *
 * Throws `RangeError` for invalid geometry, an unknown constraint kind, a non-finite point coordinate, a weight or
 * `ridge` that is not a finite number >= 0, a `maxIterations` that is not an integer >= 0, or anything above a `MAX_WIDE_ANGLE_*`
 * limit. Throws `OperationAbortedError` (name `AbortError`), with no result, when `options.signal` is aborted.
 * The solve is synchronous, so it sees an abort raised before the call or from code it calls, not one that
 * needs the event loop to turn.
 */
export function solveWideAngleCorrection(
  geometry: WideAngleGeometry,
  constraints: readonly LineConstraint[],
  options: SolveOptions = {}
): WideAngleSolution {
  const frame = frameOf(geometry);
  assertWorkableSides(geometry.width, geometry.height);
  const { signal } = options;
  const ridge = options.ridge ?? 1e-6;
  if (!(Number.isFinite(ridge) && ridge >= 0)) {
    throw new RangeError(`Wide angle ridge ${ridge} must be a finite number >= 0`);
  }
  const maxIterations = options.maxIterations ?? 60;
  if (!(Number.isInteger(maxIterations) && maxIterations >= 0 && maxIterations <= MAX_WIDE_ANGLE_ITERATIONS)) {
    throw new RangeError(
      `Wide angle maxIterations ${maxIterations} must be an integer from 0 to ${MAX_WIDE_ANGLE_ITERATIONS}`
    );
  }
  if (constraints.length > MAX_WIDE_ANGLE_CONSTRAINTS) {
    throw new RangeError(`Wide angle got ${constraints.length} constraints, more than ${MAX_WIDE_ANGLE_CONSTRAINTS}`);
  }
  let totalPoints = 0;
  for (const constraint of constraints) {
    // An unknown kind would be fitted as `straight`.
    if (!CONSTRAINT_KINDS.includes(constraint.kind)) {
      throw new RangeError(`Wide angle does not know the constraint kind ${constraint.kind}`);
    }
    // Both counts are checked before the points are walked.
    const { length } = constraint.points;
    if (length > MAX_WIDE_ANGLE_POINTS_PER_CONSTRAINT) {
      throw new RangeError(
        `Wide angle got ${length} points on one constraint, more than ${MAX_WIDE_ANGLE_POINTS_PER_CONSTRAINT}`
      );
    }
    totalPoints += length;
    if (totalPoints > MAX_WIDE_ANGLE_TOTAL_POINTS) {
      throw new RangeError(`Wide angle got more than ${MAX_WIDE_ANGLE_TOTAL_POINTS} constraint points in all`);
    }
    const weight = constraint.weight;
    if (weight !== undefined && !(Number.isFinite(weight) && weight >= 0)) {
      throw new RangeError(`Wide angle constraint weight ${weight} must be a finite number >= 0`);
    }
    // Array.from visits the holes of a sparse array, which `every` skips.
    if (!Array.from(constraint.points).every((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y))) {
      throw new RangeError('Wide angle constraint points must have finite coordinates');
    }
  }
  throwIfAborted(signal);
  const usable = constraints.filter((c) => c.points.length >= 2);
  if (usable.length === 0) return { ok: false, reason: 'no-constraints' };

  const cost = (p: WideAngleParams) => {
    const r = residualVector(p, frame, usable, ridge, signal);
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
    const r = residualVector(p, frame, usable, ridge, signal);
    if (!r) return null;
    const columns: number[][] = [];
    for (const axis of ['k1', 'blend'] as const) {
      const hi = clampParams(p.k1 + (axis === 'k1' ? step : 0), p.blend + (axis === 'blend' ? step : 0));
      const lo = clampParams(p.k1 - (axis === 'k1' ? step : 0), p.blend - (axis === 'blend' ? step : 0));
      const rh = residualVector(hi, frame, usable, ridge, signal);
      const rl = residualVector(lo, frame, usable, ridge, signal);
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
  for (; iterations < maxIterations; iterations++) {
    const lin = jacobianAt(params);
    if (!lin) break;
    const [c0, c1] = lin.j;
    const h00 = sumSquares(c0);
    const h11 = sumSquares(c1);
    const h01 = c0.reduce((t, v, i) => t + v * c1[i], 0);
    const g0 = c0.reduce((t, v, i) => t + v * lin.r[i], 0);
    const g1 = c1.reduce((t, v, i) => t + v * lin.r[i], 0);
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
  const atParams = jacobianAt(snapped);
  const atSolution = atParams ?? jacobianAt(IDENTITY_WIDE_ANGLE);
  const largestWeight = usable.reduce((largest, c) => Math.max(largest, c.weight ?? 1), 0);
  const identifiable =
    atSolution !== null &&
    determinesBoth(
      atSolution.j[0].slice(0, -2),
      atSolution.j[1].slice(0, -2),
      SENSITIVITY_NOISE * frame.f * Math.sqrt(largestWeight)
    );
  const solution: WideAngleSolution = {
    ok: true,
    params: Object.freeze(snapped),
    rmsBefore: constraintRms(IDENTITY_WIDE_ANGLE, geometry, usable),
    rmsAfter: constraintRms(snapped, geometry, usable),
    iterations,
    converged,
    identifiable,
    jacobianCondition: atParams ? conditionOf(atParams.j[0], atParams.j[1]) : Infinity,
    residualCount: usable.reduce((total, c) => total + (c.weight === 0 ? 0 : c.points.length), 0),
    ignoredConstraints: constraints.length - usable.length,
  };
  throwIfAborted(signal);
  return solution;
}

// ---------------------------------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------------------------------

export type WideAngleRender = ImageData &
  Readonly<{
    /**
     * Output pixels whose inverse mapping is not valid, 0 to width * height. Either the model maps the pixel
     * outside the source (or to no finite point) and it is transparent, or it lies past the fold of a barrel
     * model (`k1` < 0): that one is still painted, with content repeated from inside the fold.
     */
    invalidPixels: number;
  }>;

function makeImageData(width: number, height: number): ImageData {
  return { data: new Uint8ClampedArray(width * height * 4), width, height, colorSpace: 'srgb' } as ImageData;
}

/**
 * Distance from the principal point in output pixels at which a barrel model folds back, the point where
 * `correctPoint` stops having an answer; Infinity when no output radius reaches the fold.
 */
function foldDistance(params: WideAngleParams, frame: Frame): number {
  if (!(params.k1 < 0)) return Infinity;
  // r (1 + k1 r^2) stops rising at r^2 = -1 / (3 k1); r is the lens radius, so map it back to the output.
  const cubic = -3 * params.k1;
  // The product overflows below about -6e307, which would put the fold at the principal point itself.
  const turn = Number.isFinite(cubic) ? 1 / Math.sqrt(cubic) : 1 / (Math.sqrt(3) * Math.sqrt(-params.k1));
  const rho = sceneRadius(turn / frame.fn, params.blend);
  return rho === null ? Infinity : rho * frame.fn * frame.f;
}

/**
 * Single-pass correction: walk the output grid, map each pixel centre to the source through the forward
 * lens model and take one alpha-weighted bilinear sample (texel-centre clamped, the same convention as
 * `homography-resample.ts`). Samples outside the source are transparent. With identity parameters the
 * source is copied byte for byte. `geometry` must be the principal point and focal length the fit was made
 * with (the defaults are the image centre and 1, like the other functions here); the image size is the
 * source's. The result counts the pixels with no valid inverse mapping in `invalidPixels`.
 *
 * Throws `RangeError` for invalid geometry, a `k1` that is not finite, a `blend` outside `BLEND_RANGE`, or an image
 * above `MAX_WIDE_ANGLE_SIDE` or `MAX_WIDE_ANGLE_PIXELS`, and `OperationAbortedError`, with no image, when `options.signal` is aborted
 * (polled before every row; synchronous, like the solve).
 */
export function renderWideAngleCorrected(
  source: ImageData,
  params: WideAngleParams,
  geometry: Pick<WideAngleGeometry, 'principal' | 'focal'> = {},
  options: Readonly<{ signal?: AbortSignal }> = {}
): WideAngleRender {
  const { width, height } = source;
  // The source's size last: a whole solve geometry, passed here for a preview, must not replace it.
  const frame = frameOf({ ...geometry, width, height });
  assertWorkableSize(width, height);
  const { k1, blend } = params;
  if (!(Number.isFinite(k1) && blend >= BLEND_RANGE.min && blend <= BLEND_RANGE.max)) {
    throw new RangeError(`Wide angle cannot render k1 ${k1} with blend ${blend}`);
  }
  const { signal } = options;
  throwIfAborted(signal);
  const output = makeImageData(width, height);
  if (params.k1 === 0 && params.blend === 0) {
    output.data.set(source.data);
    return Object.assign(output, { invalidPixels: 0 });
  }
  const src = source.data;
  const fold = foldDistance(params, frame);
  let invalidPixels = 0;
  for (let y = 0; y < height; y++) {
    throwIfAborted(signal);
    for (let x = 0; x < width; x++) {
      const p = sourceWithFrame(params, frame, { x: x + 0.5, y: y + 0.5 });
      const outside = !(p.x >= 0 && p.x <= width && p.y >= 0 && p.y <= height);
      if (outside || (x + 0.5 - frame.cx) ** 2 + (y + 0.5 - frame.cy) ** 2 >= fold ** 2) invalidPixels++;
      if (outside) continue;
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
  throwIfAborted(signal);
  return Object.assign(output, { invalidPixels });
}
