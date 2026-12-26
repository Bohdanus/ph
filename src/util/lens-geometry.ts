/**
 * Fused lens geometry for the Develop graph: Brown-Conrady distortion, lateral chromatic aberration,
 * vignette gain, an aspect-locked inscribed auto-crop solver, and a CPU reference of the single-pass
 * resample (spec §4). No host dependencies; not wired into any tool.
 *
 * Conventions:
 * - Pixel (i, j) has its centre at (i + 0.5, j + 0.5).
 * - Normalised coordinates are u = (x - cx) / f with f the half diagonal of the sensor in pixels, so the
 *   sensor corner sits at radius 1 and the Brown-Conrady coefficients are dimensionless.
 * - The model maps an ideal (undistorted) point u to the distorted sensor point u_d. Correcting an image
 *   therefore walks the OUTPUT grid and samples the source at u_d.
 * - Transverse chromatic aberration scales u_d about the optical centre: red by tcaRedScale, blue by
 *   tcaBlueScale, green by 1.
 *
 * Findings that differ from the spec text, each covered by a test:
 * - The spec's cheaper resample (green at 16 taps plus bilinear R-G and B-G difference planes) forms the
 *   difference in uncorrected source space. With any lateral shift that difference is a pulse the width of
 *   the shift, so the "corrected" red and blue come out with an opposite-signed fringe instead of none.
 *   `difference-aligned` takes the difference between samples that are already aligned to the same scene
 *   point and restores the correction on neutral edges. On an edge in green alone it still leaks the
 *   cubic-minus-bilinear residue of green into red and blue with the opposite sign (about -0.028 for a unit
 *   step). Neither approximation is a default: `per-channel` is, and the others run only when named.
 * - 16 + 4 + 4 taps against 48 is 50 percent fewer fetches, not the 58 percent the spec states.
 * - The spec's interface carries vignetteAmount and vignetteMidpoint but the vignette formula needs
 *   coefficients v1, v2, v3. The mapping between them is not specified, so only the coefficient form is
 *   implemented here.
 */

import { mat3Inverse, type Mat3, type Vec2 } from './develop-color.ts';

export type LensRgbImage = Readonly<{ width: number; height: number; data: Float32Array }>;

export type LensGeometry = Readonly<{
  /** Sensor size in pixels. The corrected output has the same size. */
  width: number;
  height: number;
  k1: number;
  k2: number;
  k3: number;
  p1: number;
  p2: number;
  /** Differential lateral dispersion of red and blue against green, for example 1.0004 and 0.9997. */
  tcaRedScale: number;
  tcaBlueScale: number;
  /** Principal point in pixels. Defaults to the sensor centre. */
  principal?: Vec2;
  /** Homography taking pre-warp pixel coordinates to output pixel coordinates (Upright, keystone). */
  upright?: Mat3 | null;
}>;

export type VignetteCoefficients = Readonly<{ v1: number; v2: number; v3: number }>;

export type LensInputErrorCode =
  'invalid-geometry' | 'invalid-method' | 'invalid-option' | 'invalid-source' | 'over-budget';

/** Every refusal of this module. It is thrown before any image buffer is allocated. */
export class LensInputError extends RangeError {
  readonly code: LensInputErrorCode;

  constructor(code: LensInputErrorCode, message: string) {
    super(message);
    this.name = 'LensInputError';
    this.code = code;
  }
}

export type LensLimits = Readonly<{
  /** Outline points per sensor side accepted by the auto-crop; each costs a Newton solve per channel. */
  maxSamplesPerSide: number;
  /** Source, output, coverage and difference planes together. Bounds the pixels resampled as well. */
  maxWorkingBytes: number;
}>;

/** 1 GiB is about 38 megapixels for a whole frame (28 bytes per pixel); a larger source needs a region. */
export const DEFAULT_LENS_LIMITS: LensLimits = { maxSamplesPerSide: 4096, maxWorkingBytes: 2 ** 30 };

/** A caller can lower a limit, never raise it; NaN refuses everything. */
const lensLimit = (limits: Partial<LensLimits> | undefined, key: keyof LensLimits): number =>
  Math.min(limits?.[key] ?? DEFAULT_LENS_LIMITS[key], DEFAULT_LENS_LIMITS[key]);

const VIGNETTE_MIN_DENOMINATOR = 0.15;
const NEWTON_MAX_ITERATIONS = 60;
const NEWTON_TOLERANCE = 1e-13;

function assertGeometry(g: LensGeometry): void {
  if (!(g.width > 0) || !(g.height > 0) || !Number.isFinite(g.width) || !Number.isFinite(g.height)) {
    throw new LensInputError('invalid-geometry', 'Lens geometry needs a positive sensor size');
  }
  for (const value of [g.k1, g.k2, g.k3, g.p1, g.p2]) {
    if (!Number.isFinite(value)) {
      throw new LensInputError('invalid-geometry', 'Lens distortion coefficients must be finite');
    }
  }
  if (!(g.tcaRedScale > 0) || !(g.tcaBlueScale > 0) || !Number.isFinite(g.tcaRedScale + g.tcaBlueScale)) {
    throw new LensInputError('invalid-geometry', 'Chromatic aberration scales must be positive and finite');
  }
  if (g.principal && !(Number.isFinite(g.principal[0]) && Number.isFinite(g.principal[1]))) {
    throw new LensInputError('invalid-geometry', 'The principal point must be finite');
  }
}

function invertUpright(upright: Mat3): Mat3 {
  if (upright.length !== 9 || !upright.every(Number.isFinite)) {
    throw new LensInputError('invalid-geometry', 'The Upright homography must be nine finite numbers');
  }
  let inverse: Mat3;
  try {
    inverse = mat3Inverse(upright);
  } catch {
    throw new LensInputError('invalid-geometry', 'The Upright homography is singular');
  }
  if (!inverse.every(Number.isFinite)) {
    throw new LensInputError('invalid-geometry', 'The Upright homography has no finite inverse');
  }
  return inverse;
}

type Frame = Readonly<{ cx: number; cy: number; focal: number; inverseUpright: Mat3 | null }>;

function frameOf(g: LensGeometry): Frame {
  assertGeometry(g);
  return {
    cx: g.principal?.[0] ?? g.width / 2,
    cy: g.principal?.[1] ?? g.height / 2,
    focal: Math.hypot(g.width, g.height) / 2,
    inverseUpright: g.upright ? invertUpright(g.upright) : null,
  };
}

function applyHomography(m: Mat3, x: number, y: number): Vec2 {
  const w = m[6] * x + m[7] * y + m[8];
  return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w];
}

// ---------------------------------------------------------------------------------------------------
// Brown-Conrady
// ---------------------------------------------------------------------------------------------------

/** Ideal normalised point to distorted normalised point. */
export function distortNormalized(u: Vec2, g: Pick<LensGeometry, 'k1' | 'k2' | 'k3' | 'p1' | 'p2'>): Vec2 {
  const [x, y] = u;
  const r2 = x * x + y * y;
  const radial = 1 + g.k1 * r2 + g.k2 * r2 * r2 + g.k3 * r2 * r2 * r2;
  return [
    radial * x + 2 * g.p1 * x * y + g.p2 * (r2 + 2 * x * x),
    radial * y + g.p1 * (r2 + 2 * y * y) + 2 * g.p2 * x * y,
  ];
}

/** Jacobian of distortNormalized, row-major [dxd/dx, dxd/dy, dyd/dx, dyd/dy]. */
export function distortionJacobian(
  u: Vec2,
  g: Pick<LensGeometry, 'k1' | 'k2' | 'k3' | 'p1' | 'p2'>
): [number, number, number, number] {
  const [x, y] = u;
  const r2 = x * x + y * y;
  const radial = 1 + g.k1 * r2 + g.k2 * r2 * r2 + g.k3 * r2 * r2 * r2;
  const slope = g.k1 + 2 * g.k2 * r2 + 3 * g.k3 * r2 * r2;
  const cross = 2 * slope * x * y + 2 * g.p1 * x + 2 * g.p2 * y;
  return [
    radial + 2 * slope * x * x + 2 * g.p1 * y + 6 * g.p2 * x,
    cross,
    cross,
    radial + 2 * slope * y * y + 6 * g.p1 * y + 2 * g.p2 * x,
  ];
}

/**
 * Distorted normalised point back to the ideal point by damped Newton iteration in float64. Returns null
 * when the iteration does not converge, which happens beyond the radius where the model folds over.
 */
export function undistortNormalized(
  distorted: Vec2,
  g: Pick<LensGeometry, 'k1' | 'k2' | 'k3' | 'p1' | 'p2'>
): Vec2 | null {
  // Newton straight from the input point usually lands on the real inverse. When it lands on a spurious
  // root instead, retry by walking the target out from the centre along the ray, so each solve starts
  // from the previous, monotone-branch solution.
  const direct = newtonInverse(distorted, distorted, g);
  if (direct !== null && onMonotoneBranch(direct, distorted, g)) {
    return direct;
  }
  let guess: Vec2 = [0, 0];
  for (let step = 1; step <= CONTINUATION_STEPS; step += 1) {
    const t = step / CONTINUATION_STEPS;
    const target: Vec2 = [distorted[0] * t, distorted[1] * t];
    const next = newtonInverse(target, guess, g);
    if (next === null || !onMonotoneBranch(next, target, g)) {
      return null;
    }
    guess = next;
  }
  return guess;
}

const CONTINUATION_STEPS = 16;

/**
 * True when `root` lies on the branch of the model connected to the centre. A barrel model folds back
 * past its maximum radius and, with k2 > 0, can rise again further out, so the residual has spurious
 * roots. The radial map r * (1 + k1 r^2 + k2 r^4 + k3 r^6) must be increasing all the way from the
 * centre to the root (its derivative 1 + 3 k1 s + 5 k2 s^2 + 7 k3 s^3, s = r^2, stays positive on
 * [0, |root|^2]). The Jacobian determinant must also be positive there, which covers the tangential
 * terms, and the root may not be mirrored through the centre.
 */
function onMonotoneBranch(root: Vec2, target: Vec2, g: Pick<LensGeometry, 'k1' | 'k2' | 'k3' | 'p1' | 'p2'>): boolean {
  const [ja, jb, jc, jd] = distortionJacobian(root, g);
  if (!(ja * jd - jb * jc > 0) || root[0] * target[0] + root[1] * target[1] < 0) {
    return false;
  }
  const limit = root[0] * root[0] + root[1] * root[1];
  return radialSlopeMinimum(g, 0, limit) > 0;
}

type Distortion = Pick<LensGeometry, 'k1' | 'k2' | 'k3' | 'p1' | 'p2'>;

/** Exact minimum of 1 + c1 s + c2 s^2 + c3 s^3 on [from, to]: at an end or at a root of the derivative. */
function cubicMinimum(c1: number, c2: number, c3: number, from: number, to: number): number {
  const value = (s: number) => 1 + s * (c1 + s * (c2 + s * c3));
  let lowest = Math.min(value(from), value(to));
  const discriminant = 4 * c2 * c2 - 12 * c3 * c1;
  if (discriminant >= 0) {
    // The form without cancellation; it also covers c3 = 0. A root that does not exist comes out non-finite.
    const q = -(c2 + (c2 < 0 ? -1 : 1) * (Math.sqrt(discriminant) / 2));
    for (const s of [q / (3 * c3), c1 / q]) {
      if (s > from && s < to) lowest = Math.min(lowest, value(s));
    }
  }
  return lowest;
}

/** Minimum over s = r^2 in [from, to] of the derivative of the radial map r (1 + k1 r^2 + k2 r^4 + k3 r^6). */
function radialSlopeMinimum(g: Distortion, from: number, to: number): number {
  return cubicMinimum(3 * g.k1, 5 * g.k2, 7 * g.k3, from, to);
}

/** Damped Newton for distortNormalized(u) = target from `start`. Returns the root or null; no branch check. */
function newtonInverse(
  target: Vec2,
  start: Vec2,
  g: Pick<LensGeometry, 'k1' | 'k2' | 'k3' | 'p1' | 'p2'>
): Vec2 | null {
  let x = start[0];
  let y = start[1];
  const residual = (px: number, py: number): [number, number] => {
    const [dx, dy] = distortNormalized([px, py], g);
    return [dx - target[0], dy - target[1]];
  };
  let [rx, ry] = residual(x, y);
  for (let iteration = 0; iteration < NEWTON_MAX_ITERATIONS; iteration += 1) {
    if (Math.hypot(rx, ry) < NEWTON_TOLERANCE) {
      return [x, y];
    }
    const [a, b, c, d] = distortionJacobian([x, y], g);
    const det = a * d - b * c;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-14) {
      return null;
    }
    const stepX = (d * rx - b * ry) / det;
    const stepY = (-c * rx + a * ry) / det;
    let damping = 1;
    let accepted = false;
    for (let halving = 0; halving < 12; halving += 1) {
      const nx = x - damping * stepX;
      const ny = y - damping * stepY;
      const [nrx, nry] = residual(nx, ny);
      if (Math.hypot(nrx, nry) < Math.hypot(rx, ry)) {
        x = nx;
        y = ny;
        rx = nrx;
        ry = nry;
        accepted = true;
        break;
      }
      damping /= 2;
    }
    if (!accepted) {
      break;
    }
  }
  return Math.hypot(rx, ry) < 1e-10 ? [x, y] : null;
}

const FOLD_MAX_CELLS = 4096;

/**
 * Lower bound of det J of the distortion over a box of normalised points. With s = r^2, a = p1 y + p2 x and
 * b = p1 x - p2 y, the determinant is (slope(s) + 6 a)(radial(s) + 2 a) - 4 b^2, and s, a and b have exact
 * ranges over a box.
 */
function jacobianLowerBound(g: Distortion, x0: number, x1: number, y0: number, y1: number): number {
  const nearX = Math.max(x0, -x1, 0);
  const nearY = Math.max(y0, -y1, 0);
  const from = nearX * nearX + nearY * nearY;
  const to = Math.max(x0 * x0, x1 * x1) + Math.max(y0 * y0, y1 * y1);
  const a = Math.min(g.p1 * y0, g.p1 * y1) + Math.min(g.p2 * x0, g.p2 * x1);
  const bLow = Math.min(g.p1 * x0, g.p1 * x1) - Math.max(g.p2 * y0, g.p2 * y1);
  const bHigh = Math.max(g.p1 * x0, g.p1 * x1) - Math.min(g.p2 * y0, g.p2 * y1);
  const along = radialSlopeMinimum(g, from, to) + 6 * a;
  const across = cubicMinimum(g.k1, g.k2, g.k3, from, to) + 2 * a;
  return along > 0 && across > 0 ? along * across - 4 * Math.max(bLow * bLow, bHigh * bHigh) : -Infinity;
}

/**
 * Refuses a rectangle of output positions unless the forward map is finite and locally invertible at every
 * point of it, on the branch connected to the optical centre: the Upright denominator keeps one sign, the
 * radial map rises all the way out to the farthest point, and det J stays positive.
 */
function assertForwardBranch(g: LensGeometry, frame: Frame, rect: CropRect): void {
  const m = frame.inverseUpright;
  const normalized = (x: number, y: number): Vec2 => {
    const [px, py] = m ? applyHomography(m, x, y) : [x, y];
    return [(px - frame.cx) / frame.focal, (py - frame.cy) / frame.focal];
  };
  const cornersOf = (r: CropRect): Vec2[] => [
    [r.x, r.y],
    [r.x + r.width, r.y],
    [r.x, r.y + r.height],
    [r.x + r.width, r.y + r.height],
  ];
  const corners = cornersOf(rect);
  if (m) {
    // The denominator is affine, so its extremes over the rectangle are at the corners.
    const w = corners.map(([x, y]) => m[6] * x + m[7] * y + m[8]);
    if (!w.every((value) => value > 0) && !w.every((value) => value < 0)) {
      throw new LensInputError('invalid-geometry', 'The Upright homography has its horizon inside the output');
    }
  }
  // A projective map with one-signed denominator keeps the rectangle convex: the farthest point is a corner.
  const s = Math.max(...corners.map(([x, y]) => normalized(x, y)).map(([x, y]) => x * x + y * y));
  const tangential = Math.hypot(g.p1, g.p2);
  const reach =
    Math.sqrt(s) * (1 + s * (Math.abs(g.k1) + s * (Math.abs(g.k2) + s * Math.abs(g.k3)))) + 3 * tangential * s;
  if (!Number.isFinite(reach * frame.focal * Math.max(1, g.tcaRedScale, g.tcaBlueScale))) {
    throw new LensInputError('invalid-geometry', 'The lens model maps part of the output to infinity');
  }
  const folds = () =>
    new LensInputError('invalid-geometry', 'The lens model folds over inside the output; check the coefficients');
  const slope = radialSlopeMinimum(g, 0, s);
  if (!(slope > 0)) {
    throw folds();
  }
  // The tangential terms move the eigenvalues of J by at most 6 |p| r, which settles any ordinary lens.
  if (slope > 6 * tangential * Math.sqrt(s) || tangential === 0) {
    return;
  }
  // Near the fold, subdivide until every cell is proven positive or one centre is not.
  const pending: CropRect[] = [rect];
  for (let cells = 0; pending.length > 0; cells += 1) {
    const { x, y, width, height } = pending.pop()!;
    const [a, b, c, d] = distortionJacobian(normalized(x + width / 2, y + height / 2), g);
    if (!(a * d - b * c > 0) || cells >= FOLD_MAX_CELLS) {
      throw folds();
    }
    const box = cornersOf({ x, y, width, height }).map(([px, py]) => normalized(px, py));
    const xs = box.map(([value]) => value);
    const ys = box.map(([, value]) => value);
    const isPoint = width === 0 && height === 0;
    if (isPoint || jacobianLowerBound(g, Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)) > 0) {
      continue;
    }
    const w = width / 2;
    const h = height / 2;
    pending.push({ x, y, width: w, height: h }, { x: x + w, y, width: w, height: h });
    pending.push({ x, y: y + h, width: w, height: h }, { x: x + w, y: y + h, width: w, height: h });
  }
}

export type ChannelPositions = Readonly<{ red: Vec2; green: Vec2; blue: Vec2 }>;

/**
 * Source sensor positions, in pixels, that feed output pixel position (x, y) for each colour channel. Throws
 * when the map is singular at that point or the point lies past the fold of the lens model.
 */
export function sensorPositionsForOutput(g: LensGeometry, x: number, y: number): ChannelPositions {
  const frame = frameOf(g);
  assertForwardBranch(g, frame, { x, y, width: 0, height: 0 });
  return channelPositions(g, frame, x, y);
}

function channelPositions(g: LensGeometry, frame: Frame, x: number, y: number): ChannelPositions {
  const [px, py] = frame.inverseUpright ? applyHomography(frame.inverseUpright, x, y) : [x, y];
  const [dx, dy] = distortNormalized([(px - frame.cx) / frame.focal, (py - frame.cy) / frame.focal], g);
  const at = (scale: number): Vec2 => [frame.cx + frame.focal * scale * dx, frame.cy + frame.focal * scale * dy];
  return { red: at(g.tcaRedScale), green: at(1), blue: at(g.tcaBlueScale) };
}

/** Optical vignette compensation gain at normalised sensor radius rs. */
export function vignetteGain(rs: number, coefficients: VignetteCoefficients): number {
  const r2 = rs * rs;
  return (
    1 /
    Math.max(
      VIGNETTE_MIN_DENOMINATOR,
      1 + coefficients.v1 * r2 + coefficients.v2 * r2 * r2 + coefficients.v3 * r2 * r2 * r2
    )
  );
}

// ---------------------------------------------------------------------------------------------------
// Aspect-locked inscribed auto-crop
// ---------------------------------------------------------------------------------------------------

export type CropRect = Readonly<{ x: number; y: number; width: number; height: number }>;

export type AutoCrop = Readonly<{
  /** Largest scale in (0, 1] of the output frame, about its centre, that holds only sensor content. */
  scale: number;
  rect: CropRect;
  /** The sensor perimeter mapped into output pixels. */
  polygon: ReadonlyArray<Vec2>;
}>;

/** Point of the sensor perimeter at `t` in [0, 4 samplesPerSide), measured in samples from the origin corner. */
function perimeterPoint(width: number, height: number, samplesPerSide: number, t: number): Vec2 {
  const side = Math.floor(t / samplesPerSide);
  const i = t - side * samplesPerSide;
  if (side === 0) return [(width * i) / samplesPerSide, 0];
  if (side === 1) return [width, (height * i) / samplesPerSide];
  if (side === 2) return [width - (width * i) / samplesPerSide, height];
  return [0, height - (height * i) / samplesPerSide];
}

function pointInPolygon(point: Vec2, polygon: ReadonlyArray<Vec2>): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    if (yi > point[1] !== yj > point[1] && point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** True when the segment passes through the open interior of the box. */
function segmentCrossesOpenBox(p: Vec2, q: Vec2, box: CropRect): boolean {
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  let t0 = 0;
  let t1 = 1;
  const clip = (delta: number, distance: number): boolean => {
    if (delta === 0) {
      return distance >= 0;
    }
    const t = distance / delta;
    if (delta < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
    return true;
  };
  if (
    !clip(-dx, p[0] - box.x) ||
    !clip(dx, box.x + box.width - p[0]) ||
    !clip(-dy, p[1] - box.y) ||
    !clip(dy, box.y + box.height - p[1])
  ) {
    return false;
  }
  const mid = (t0 + t1) / 2;
  const mx = p[0] + mid * dx;
  const my = p[1] + mid * dy;
  const margin = 1e-9;
  return (
    mx > box.x + margin && mx < box.x + box.width - margin && my > box.y + margin && my < box.y + box.height - margin
  );
}

function centredRect(g: LensGeometry, scale: number): CropRect {
  const width = g.width * scale;
  const height = g.height * scale;
  return { x: (g.width - width) / 2, y: (g.height - height) / 2, width, height };
}

// Polynomials on [0, 1] in Bernstein form: the coefficients bound the values, and the end ones are exact.

function bernsteinProduct(a: readonly number[], b: readonly number[]): number[] {
  const m = a.length - 1;
  const n = b.length - 1;
  const choose = (size: number, k: number): number => {
    let value = 1;
    for (let i = 1; i <= k; i += 1) value = (value * (size - k + i)) / i;
    return value;
  };
  const out = new Array<number>(m + n + 1).fill(0);
  for (let i = 0; i <= m; i += 1) {
    for (let j = 0; j <= n; j += 1) {
      out[i + j] += (choose(m, i) * choose(n, j) * a[i] * b[j]) / choose(m + n, i + j);
    }
  }
  return out;
}

const BERNSTEIN_MAX_PIECES = 512;

/** True when the polynomial is proven non-negative on [0, 1]; an unsettled case within the bound is false. */
function bernsteinNonNegative(coefficients: readonly number[]): boolean {
  const pending = [coefficients];
  for (let pieces = 0; pending.length > 0; pieces += 1) {
    const piece = pending.pop()!;
    if (!(piece[0] >= 0) || !(piece[piece.length - 1] >= 0) || pieces >= BERNSTEIN_MAX_PIECES) {
      return false;
    }
    if (piece.every((value) => value >= 0)) {
      continue;
    }
    // De Casteljau split at the middle.
    const left: number[] = [];
    const right: number[] = [];
    let row = [...piece];
    while (row.length > 0) {
      left.push(row[0]);
      right.unshift(row[row.length - 1]);
      row = row.slice(1).map((value, i) => (row[i] + value) / 2);
    }
    pending.push(left, right);
  }
  return true;
}

/** Slack of the containment proof, relative to the sensor size: above float64 noise, far below a pixel. */
const CONTAINMENT_TOLERANCE = 1e-9;

/**
 * Proves, by the forward map and without sampling, that no channel reads past the sensor anywhere on the
 * rectangle's boundary. Along an edge the source position is a polynomial of degree 7 over the seventh
 * power of the Upright denominator. The sensor is convex, so with an unfolded map the interior follows.
 */
function boundaryStaysOnSensor(g: LensGeometry, frame: Frame, rect: CropRect): boolean {
  const m: Mat3 = frame.inverseUpright ?? [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const homogeneous = ([x, y]: Vec2) => {
    const w = m[6] * x + m[7] * y + m[8];
    return {
      x: (m[0] * x + m[1] * y + m[2] - frame.cx * w) / frame.focal,
      y: (m[3] * x + m[4] * y + m[5] - frame.cy * w) / frame.focal,
      w,
    };
  };
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  const ring: Vec2[] = [
    [rect.x, rect.y],
    [right, rect.y],
    [right, bottom],
    [rect.x, bottom],
  ];
  const slack = CONTAINMENT_TOLERANCE * Math.max(g.width, g.height);
  const scales = new Set([1, g.tcaRedScale, g.tcaBlueScale]);
  const times = bernsteinProduct;
  const sum = (...terms: ReadonlyArray<readonly [number, readonly number[]]>): number[] =>
    terms[0][1].map((_, i) => terms.reduce((total, [factor, poly]) => total + factor * poly[i], 0));
  return ring.every((corner, side) => {
    const p = homogeneous(corner);
    const q = homogeneous(ring[(side + 1) % 4]);
    // Dividing by the middle denominator leaves it positive exactly when it keeps one sign on the edge.
    const middle = (p.w + q.w) / 2;
    const w = [p.w / middle, q.w / middle];
    if (!(w[0] > 0) || !(w[1] > 0)) {
      return false;
    }
    const x = [p.x / middle, q.x / middle];
    const y = [p.y / middle, q.y / middle];
    const w2 = times(w, w);
    const w4 = times(w2, w2);
    const w5 = times(w4, w);
    const w7 = times(w5, w2);
    const xx = times(x, x);
    const yy = times(y, y);
    const xy = times(x, y);
    const r2 = sum([1, xx], [1, yy]);
    const r4 = times(r2, r2);
    const radial = sum([1, times(w4, w2)], [g.k1, times(r2, w4)], [g.k2, times(r4, w2)], [g.k3, times(r4, r2)]);
    const dx = sum([1, times(x, radial)], [1, times(w5, sum([2 * g.p1, xy], [3 * g.p2, xx], [g.p2, yy]))]);
    const dy = sum([1, times(y, radial)], [1, times(w5, sum([2 * g.p2, xy], [3 * g.p1, yy], [g.p1, xx]))]);
    return [...scales].every((scale) => {
      const reach = frame.focal * scale;
      return (
        bernsteinNonNegative(sum([frame.cx + slack, w7], [reach, dx])) &&
        bernsteinNonNegative(sum([g.width - frame.cx + slack, w7], [-reach, dx])) &&
        bernsteinNonNegative(sum([frame.cy + slack, w7], [reach, dy])) &&
        bernsteinNonNegative(sum([g.height - frame.cy + slack, w7], [-reach, dy]))
      );
    });
  });
}

/**
 * Refuses an Upright homography whose horizon meets the sensor outline, also between two samples. Every local
 * minimum of the denominator, taken positive at the first sample, is followed down between its neighbours, so
 * neither a crossing (a negative minimum) nor a touch on the bulge of a curved side passes unseen.
 */
function assertOutlineBeforeHorizon(upright: Mat3, ideals: ReadonlyArray<Vec2>, idealPixel: (t: number) => Vec2): void {
  const denominator = ([x, y]: Vec2): number => upright[6] * x + upright[7] * y + upright[8];
  const count = ideals.length;
  const sign = Math.sign(denominator(ideals[0]));
  const values = ideals.map((point) => sign * denominator(point));
  const check = (value: number): number => {
    if (!(value > 0)) {
      throw new LensInputError(
        'invalid-geometry',
        'The Upright homography sends part of the sensor outline to infinity'
      );
    }
    return value;
  };
  for (let i = 0; i < count; i += 1) {
    if (!(values[i] < values[(i + count - 1) % count] && values[i] <= values[(i + 1) % count])) {
      continue;
    }
    // Corners are samples, so each of the two intervals lies on one smooth side.
    for (const start of [i - 1, i]) {
      let low = start;
      let high = start + 1;
      for (let step = 0; step < 40; step += 1) {
        const third = (high - low) / 3;
        const at = (t: number): number => check(sign * denominator(idealPixel((t + count) % count)));
        if (at(low + third) < at(high - third)) high -= third;
        else low += third;
      }
    }
  }
}

/**
 * Largest centred rectangle with the output frame's aspect ratio that lies inside the warped sensor
 * outline of every colour channel. The outline is the sensor perimeter, sampled at `samplesPerSide` points
 * per side (the spec's 256 points is 64 per side), pushed through the float64 inverse distortion and the
 * Upright homography. Red and blue read the sensor at their own lateral-CA scale, so each channel has its
 * own outline: the perimeter scaled by 1 / scale about the principal point before inverting. The crop
 * must satisfy all three, otherwise red or blue would sample outside the sensor at the frame edge.
 * `polygon` reports the green outline. Its chords can run outside the true outline by their sagitta, so the
 * rectangle they give is proven against the forward map and shrunk until no channel leaves the sensor.
 * Where the chords run inside, the result is smaller than the true maximum by at most that sagitta.
 */
export function computeInscribedAutoCrop(
  g: LensGeometry,
  samplesPerSide = 64,
  limits: Partial<LensLimits> = {}
): AutoCrop {
  if (!Number.isInteger(samplesPerSide) || samplesPerSide < 2) {
    throw new LensInputError('invalid-option', 'samplesPerSide must be an integer of at least 2');
  }
  const maxSamplesPerSide = lensLimit(limits, 'maxSamplesPerSide');
  if (!(samplesPerSide <= maxSamplesPerSide)) {
    throw new LensInputError('over-budget', `samplesPerSide ${samplesPerSide} exceeds the limit ${maxSamplesPerSide}`);
  }
  const frame = frameOf(g);
  const count = 4 * samplesPerSide;
  const outline = (channelScale: number): Vec2[] => {
    const idealPixel = (t: number): Vec2 => {
      const [sx, sy] = perimeterPoint(g.width, g.height, samplesPerSide, t);
      const ideal = undistortNormalized(
        [(sx - frame.cx) / frame.focal / channelScale, (sy - frame.cy) / frame.focal / channelScale],
        g
      );
      if (!ideal) {
        throw new LensInputError(
          'invalid-geometry',
          'The lens model does not invert over the full sensor; check the distortion coefficients'
        );
      }
      return [frame.cx + frame.focal * ideal[0], frame.cy + frame.focal * ideal[1]];
    };
    const ideals = Array.from({ length: count }, (_, i) => idealPixel(i));
    if (g.upright) {
      assertOutlineBeforeHorizon(g.upright, ideals, idealPixel);
    }
    const points: Vec2[] = [];
    for (const [px, py] of ideals) {
      const warped = g.upright ? applyHomography(g.upright, px, py) : [px, py];
      if (!Number.isFinite(warped[0]) || !Number.isFinite(warped[1])) {
        throw new LensInputError(
          'invalid-geometry',
          'The Upright homography sends part of the sensor outline to infinity'
        );
      }
      points.push([warped[0], warped[1]]);
    }
    return points;
  };

  const polygon = outline(1);
  const polygons = [polygon];
  // A channel with scale s reads c + s (d - c), where d is green's sensor point and c the optical centre.
  // When c is on the sensor and s <= 1, that point lies between two points of the (convex) sensor, so it
  // can never bind, and only s > 1 needs its own outline. Building one for s < 1 would invert radii up to
  // 1/s, past the corner, where a barrel model near its fold has no inverse, and the crop would throw
  // for a lens it covers. With the centre off the sensor (a shift lens) the argument fails, so every
  // channel other than green gets an outline.
  const centreOnSensor = frame.cx >= 0 && frame.cx <= g.width && frame.cy >= 0 && frame.cy <= g.height;
  for (const channelScale of [g.tcaRedScale, g.tcaBlueScale]) {
    if (channelScale > 1 || (!centreOnSensor && channelScale !== 1)) {
      polygons.push(outline(channelScale));
    }
  }

  const contains = (scale: number): boolean => {
    const box = centredRect(g, scale);
    for (const ring of polygons) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
        if (segmentCrossesOpenBox(ring[j], ring[i], box)) {
          return false;
        }
      }
    }
    return true;
  };

  for (const ring of polygons) {
    if (!pointInPolygon([g.width / 2, g.height / 2], ring)) {
      throw new LensInputError('invalid-geometry', 'The warped sensor outline does not contain the frame centre');
    }
  }
  const largest = (limit: number, fits: (scale: number) => boolean): number => {
    if (fits(limit)) {
      return limit;
    }
    let low = 0;
    let high = limit;
    for (let i = 0; i < 60; i += 1) {
      const mid = (low + high) / 2;
      if (fits(mid)) {
        low = mid;
      } else {
        high = mid;
      }
    }
    return low;
  };
  const scale = largest(largest(1, contains), (s) => boundaryStaysOnSensor(g, frame, centredRect(g, s)));
  if (!(scale > 0)) {
    throw new LensInputError('invalid-geometry', 'No centred crop stays on the sensor');
  }
  const rect = centredRect(g, scale);
  assertForwardBranch(g, frame, rect);
  return { scale, rect, polygon };
}

// ---------------------------------------------------------------------------------------------------
// Reference resample
// ---------------------------------------------------------------------------------------------------

export type LensWarpMethod = 'per-channel' | 'difference-spec' | 'difference-aligned';

/**
 * Texture fetches per output pixel for each method. `per-channel` is the reference and the default; the
 * difference methods are approximations with known colour errors (see the top of the file).
 */
export const LENS_TAP_COUNTS: Readonly<Record<LensWarpMethod, number>> = {
  'per-channel': 48,
  'difference-spec': 24,
  'difference-aligned': 28,
};

type Plane = Readonly<{ width: number; height: number; data: Float32Array; stride: number; offset: number }>;

function texel(plane: Plane, ix: number, iy: number): number {
  const x = Math.min(plane.width - 1, Math.max(0, ix));
  const y = Math.min(plane.height - 1, Math.max(0, iy));
  return plane.data[(y * plane.width + x) * plane.stride + plane.offset];
}

function bilinear(plane: Plane, x: number, y: number): number {
  const fx = x - 0.5;
  const fy = y - 0.5;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = fx - ix;
  const ty = fy - iy;
  return (
    (1 - ty) * ((1 - tx) * texel(plane, ix, iy) + tx * texel(plane, ix + 1, iy)) +
    ty * ((1 - tx) * texel(plane, ix, iy + 1) + tx * texel(plane, ix + 1, iy + 1))
  );
}

function catmullRomWeights(t: number): [number, number, number, number] {
  const t2 = t * t;
  const t3 = t2 * t;
  return [-0.5 * t3 + t2 - 0.5 * t, 1.5 * t3 - 2.5 * t2 + 1, -1.5 * t3 + 2 * t2 + 0.5 * t, 0.5 * t3 - 0.5 * t2];
}

/** 16-tap Catmull-Rom clamped to the range of the four nearest texels, so it cannot ring past an edge. */
function catmullRomClamped(plane: Plane, x: number, y: number): number {
  const fx = x - 0.5;
  const fy = y - 0.5;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const wx = catmullRomWeights(fx - ix);
  const wy = catmullRomWeights(fy - iy);
  let sum = 0;
  let low = Infinity;
  let high = -Infinity;
  for (let j = 0; j < 4; j += 1) {
    for (let i = 0; i < 4; i += 1) {
      const value = texel(plane, ix + i - 1, iy + j - 1);
      sum += wx[i] * wy[j] * value;
      if (i === 1 || i === 2) {
        if (j === 1 || j === 2) {
          low = Math.min(low, value);
          high = Math.max(high, value);
        }
      }
    }
  }
  return Math.min(high, Math.max(low, sum));
}

export type LensWarpOptions = Readonly<{
  method?: LensWarpMethod;
  /** Output window in pixels; defaults to the whole frame. */
  region?: CropRect;
  vignette?: VignetteCoefficients | null;
  limits?: Partial<LensLimits>;
}>;

export type LensWarpResult = Readonly<{
  region: CropRect;
  image: LensRgbImage;
  /** 1 where every channel's source position lies inside the sensor, else 0. */
  coverage: Float32Array;
}>;

/** Exact element and byte totals of the buffers a warp of one region allocates. */
export type LensWarpRegionBudget = Readonly<{ pixels: number; samples: number; bytes: number }>;

function checkedLensProduct(a: number, b: number, what: string): number {
  const product = a * b;
  if (!Number.isSafeInteger(product)) {
    throw new LensInputError('over-budget', `The output region ${what} is too large to count exactly`);
  }
  return product;
}

function checkedLensSum(a: number, b: number, what: string): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new LensInputError('over-budget', `The output region ${what} is too large to count exactly`);
  }
  return sum;
}

/**
 * Admits the output region of `warpLensCorrected` from its fields alone, allocating nothing. Origin and size
 * must be safe integers (a negative origin is legal: the output may pad past the sensor and read virtual
 * samples), the far corner must be a safe integer, and the pixel, RGB sample and byte totals of the output,
 * the coverage plane and, for `difference-spec`, the two sensor-sized difference planes must each be exact
 * safe integers; for `difference-spec` the sensor size must be positive safe integers. An unknown method is
 * refused. The memory cap is applied by `admitLensWarp`, which also knows the source.
 */
export function admitLensWarpRegion(
  region: CropRect,
  sensor: Readonly<{ width: number; height: number }>,
  method: LensWarpMethod
): LensWarpRegionBudget {
  if (!Object.prototype.hasOwnProperty.call(LENS_TAP_COUNTS, method)) {
    throw new LensInputError('invalid-method', `Unknown lens warp method: ${String(method)}`);
  }
  const { x, y, width, height } = region;
  if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(width) || !Number.isInteger(height)) {
    throw new LensInputError('invalid-option', 'The output region must use integer pixels');
  }
  if (width < 1 || height < 1) {
    throw new LensInputError('invalid-option', 'The output region must be at least one pixel wide and high');
  }
  if (
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    !Number.isSafeInteger(x + width) ||
    !Number.isSafeInteger(y + height)
  ) {
    throw new LensInputError('invalid-option', 'The output region origin and size must be safe integers');
  }
  const pixels = checkedLensProduct(width, height, 'pixel count');
  const samples = checkedLensProduct(pixels, 3, 'RGB sample count');
  let bytes = checkedLensSum(
    checkedLensProduct(samples, Float32Array.BYTES_PER_ELEMENT, 'byte total'),
    checkedLensProduct(pixels, Float32Array.BYTES_PER_ELEMENT, 'byte total'),
    'byte total'
  );
  if (method === 'difference-spec') {
    if (
      !Number.isSafeInteger(sensor.width) ||
      !Number.isSafeInteger(sensor.height) ||
      sensor.width < 1 ||
      sensor.height < 1
    ) {
      throw new LensInputError('invalid-geometry', 'The sensor size must be positive safe integers');
    }
    const planes = checkedLensProduct(
      checkedLensProduct(sensor.width, sensor.height, 'difference plane'),
      2 * Float32Array.BYTES_PER_ELEMENT,
      'difference plane'
    );
    bytes = checkedLensSum(bytes, planes, 'byte total');
  }
  return { pixels, samples, bytes };
}

export type LensWarpAdmission = LensWarpRegionBudget &
  Readonly<{
    method: LensWarpMethod;
    region: CropRect;
    /** `bytes` plus the source samples the caller holds during the warp. */
    workingBytes: number;
  }>;

/**
 * Everything `warpLensCorrected` checks before it allocates, from sizes alone: source shape, geometry, method,
 * region, the memory limit, and that the forward map is finite and unfolded at every output pixel centre.
 */
export function admitLensWarp(
  source: Readonly<{ width: number; height: number; data: Readonly<{ length: number; byteLength: number }> }>,
  g: LensGeometry,
  options: LensWarpOptions = {}
): LensWarpAdmission {
  const frame = frameOf(g);
  if (
    !Number.isSafeInteger(g.width) ||
    !Number.isSafeInteger(g.height) ||
    !Number.isSafeInteger(g.width * g.height * 3)
  ) {
    throw new LensInputError('invalid-geometry', 'The sensor size must be whole pixels to resample');
  }
  const { length, byteLength } = source.data;
  if (
    source.width !== g.width ||
    source.height !== g.height ||
    length !== g.width * g.height * 3 ||
    !(Number.isSafeInteger(byteLength) && byteLength >= length)
  ) {
    throw new LensInputError('invalid-source', 'The source image must be RGB and match the lens geometry sensor size');
  }
  if (options.vignette) {
    for (const value of [options.vignette.v1, options.vignette.v2, options.vignette.v3]) {
      if (!Number.isFinite(value)) {
        throw new LensInputError('invalid-option', 'Vignette coefficients must be finite');
      }
    }
  }
  const method = options.method ?? 'per-channel';
  const region = options.region ?? { x: 0, y: 0, width: g.width, height: g.height };
  const budget = admitLensWarpRegion(region, g, method);
  const workingBytes = budget.bytes + byteLength;
  const maxWorkingBytes = lensLimit(options.limits, 'maxWorkingBytes');
  if (!(workingBytes <= maxWorkingBytes)) {
    throw new LensInputError(
      'over-budget',
      `The lens warp needs ${workingBytes} bytes; the limit is ${maxWorkingBytes}. Render a smaller region`
    );
  }
  assertForwardBranch(g, frame, {
    x: region.x + 0.5,
    y: region.y + 0.5,
    width: region.width - 1,
    height: region.height - 1,
  });
  return { ...budget, method, region, workingBytes };
}

/** CPU reference of the single-pass lens, lateral CA and vignette resample. Never writes to the source. */
export function warpLensCorrected(
  source: LensRgbImage,
  g: LensGeometry,
  options: LensWarpOptions = {}
): LensWarpResult {
  // Admit the exact output geometry before the first allocation, including the difference planes below.
  const { method, region } = admitLensWarp(source, g, options);
  const frame = frameOf(g);

  const out = new Float32Array(region.width * region.height * 3);
  const coverage = new Float32Array(region.width * region.height);
  const plane = (offset: number): Plane => ({ width: g.width, height: g.height, data: source.data, stride: 3, offset });
  const red = plane(0);
  const green = plane(1);
  const blue = plane(2);
  let differenceRed: Plane | null = null;
  let differenceBlue: Plane | null = null;
  if (method === 'difference-spec') {
    const dr = new Float32Array(g.width * g.height);
    const db = new Float32Array(g.width * g.height);
    for (let i = 0; i < dr.length; i += 1) {
      dr[i] = source.data[i * 3] - source.data[i * 3 + 1];
      db[i] = source.data[i * 3 + 2] - source.data[i * 3 + 1];
    }
    differenceRed = { width: g.width, height: g.height, data: dr, stride: 1, offset: 0 };
    differenceBlue = { width: g.width, height: g.height, data: db, stride: 1, offset: 0 };
  }

  const inside = (p: Vec2): boolean => p[0] >= 0 && p[0] <= g.width && p[1] >= 0 && p[1] <= g.height;

  for (let j = 0; j < region.height; j += 1) {
    for (let i = 0; i < region.width; i += 1) {
      const positions = channelPositions(g, frame, region.x + i + 0.5, region.y + j + 0.5);
      let r: number;
      let gr: number;
      let b: number;
      if (method === 'per-channel') {
        r = catmullRomClamped(red, positions.red[0], positions.red[1]);
        gr = catmullRomClamped(green, positions.green[0], positions.green[1]);
        b = catmullRomClamped(blue, positions.blue[0], positions.blue[1]);
      } else if (method === 'difference-spec' && differenceRed && differenceBlue) {
        gr = catmullRomClamped(green, positions.green[0], positions.green[1]);
        r = gr + bilinear(differenceRed, positions.red[0], positions.red[1]);
        b = gr + bilinear(differenceBlue, positions.blue[0], positions.blue[1]);
      } else {
        gr = catmullRomClamped(green, positions.green[0], positions.green[1]);
        const greenAligned = bilinear(green, positions.green[0], positions.green[1]);
        r = gr + bilinear(red, positions.red[0], positions.red[1]) - greenAligned;
        b = gr + bilinear(blue, positions.blue[0], positions.blue[1]) - greenAligned;
      }
      if (options.vignette) {
        const gain = vignetteGain(
          Math.hypot(positions.green[0] - frame.cx, positions.green[1] - frame.cy) / frame.focal,
          options.vignette
        );
        r *= gain;
        gr *= gain;
        b *= gain;
      }
      const index = j * region.width + i;
      out[index * 3] = r;
      out[index * 3 + 1] = gr;
      out[index * 3 + 2] = b;
      coverage[index] = inside(positions.red) && inside(positions.green) && inside(positions.blue) ? 1 : 0;
    }
  }
  return { region, image: { width: region.width, height: region.height, data: out }, coverage };
}
