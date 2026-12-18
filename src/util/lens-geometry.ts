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
 *   point and restores the correction.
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

const VIGNETTE_MIN_DENOMINATOR = 0.15;
const NEWTON_MAX_ITERATIONS = 60;
const NEWTON_TOLERANCE = 1e-13;

function assertGeometry(g: LensGeometry): void {
  if (!(g.width > 0) || !(g.height > 0) || !Number.isFinite(g.width) || !Number.isFinite(g.height)) {
    throw new RangeError('Lens geometry needs a positive sensor size');
  }
  for (const value of [g.k1, g.k2, g.k3, g.p1, g.p2]) {
    if (!Number.isFinite(value)) {
      throw new RangeError('Lens distortion coefficients must be finite');
    }
  }
  if (!(g.tcaRedScale > 0) || !(g.tcaBlueScale > 0) || !Number.isFinite(g.tcaRedScale + g.tcaBlueScale)) {
    throw new RangeError('Chromatic aberration scales must be positive and finite');
  }
  if (g.principal && !(Number.isFinite(g.principal[0]) && Number.isFinite(g.principal[1]))) {
    throw new RangeError('The principal point must be finite');
  }
}

type Frame = Readonly<{ cx: number; cy: number; focal: number; inverseUpright: Mat3 | null }>;

function frameOf(g: LensGeometry): Frame {
  assertGeometry(g);
  return {
    cx: g.principal?.[0] ?? g.width / 2,
    cy: g.principal?.[1] ?? g.height / 2,
    focal: Math.hypot(g.width, g.height) / 2,
    inverseUpright: g.upright ? mat3Inverse(g.upright) : null,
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
  const slope = (s: number) => 1 + 3 * g.k1 * s + 5 * g.k2 * s * s + 7 * g.k3 * s * s * s;
  // The minimum of a cubic on [0, limit] is at an end or at a root of its derivative
  // 3 k1 + 10 k2 s + 21 k3 s^2.
  const candidates = [limit];
  const a = 21 * g.k3;
  const b = 10 * g.k2;
  const c = 3 * g.k1;
  if (a === 0) {
    if (b !== 0) candidates.push(-c / b);
  } else {
    const discriminant = b * b - 4 * a * c;
    if (discriminant >= 0) {
      const sq = Math.sqrt(discriminant);
      candidates.push((-b - sq) / (2 * a), (-b + sq) / (2 * a));
    }
  }
  return candidates.every((s) => !(s > 0 && s <= limit) || slope(s) > 0);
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

export type ChannelPositions = Readonly<{ red: Vec2; green: Vec2; blue: Vec2 }>;

/** Source sensor positions, in pixels, that feed output pixel position (x, y) for each colour channel. */
export function sensorPositionsForOutput(g: LensGeometry, x: number, y: number): ChannelPositions {
  return channelPositions(g, frameOf(g), x, y);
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

function sensorPerimeter(width: number, height: number, samplesPerSide: number): Vec2[] {
  const points: Vec2[] = [];
  for (let i = 0; i < samplesPerSide; i += 1) points.push([(width * i) / samplesPerSide, 0]);
  for (let i = 0; i < samplesPerSide; i += 1) points.push([width, (height * i) / samplesPerSide]);
  for (let i = 0; i < samplesPerSide; i += 1) points.push([width - (width * i) / samplesPerSide, height]);
  for (let i = 0; i < samplesPerSide; i += 1) points.push([0, height - (height * i) / samplesPerSide]);
  return points;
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

/**
 * Largest centred rectangle with the output frame's aspect ratio that lies inside the warped sensor
 * outline of every colour channel. The outline is the sensor perimeter, sampled at `samplesPerSide` points
 * per side (the spec's 256 points is 64 per side), pushed through the float64 inverse distortion and the
 * Upright homography. Red and blue read the sensor at their own lateral-CA scale, so each channel has its
 * own outline: the perimeter scaled by 1 / scale about the principal point before inverting. The crop
 * must satisfy all three, otherwise red or blue would sample outside the sensor at the frame edge.
 * `polygon` reports the green outline. Discretising the outline limits the result's accuracy to the
 * chord sagitta between samples.
 */
export function computeInscribedAutoCrop(g: LensGeometry, samplesPerSide = 64): AutoCrop {
  if (!Number.isInteger(samplesPerSide) || samplesPerSide < 2) {
    throw new RangeError('samplesPerSide must be an integer of at least 2');
  }
  const frame = frameOf(g);
  const outline = (channelScale: number): Vec2[] => {
    const points: Vec2[] = [];
    for (const [sx, sy] of sensorPerimeter(g.width, g.height, samplesPerSide)) {
      const ideal = undistortNormalized(
        [(sx - frame.cx) / frame.focal / channelScale, (sy - frame.cy) / frame.focal / channelScale],
        g
      );
      if (!ideal) {
        throw new RangeError('The lens model does not invert over the full sensor; check the distortion coefficients');
      }
      const px = frame.cx + frame.focal * ideal[0];
      const py = frame.cy + frame.focal * ideal[1];
      const warped = g.upright ? applyHomography(g.upright, px, py) : [px, py];
      if (!Number.isFinite(warped[0]) || !Number.isFinite(warped[1])) {
        throw new RangeError('The Upright homography sends part of the sensor outline to infinity');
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
      throw new RangeError('The warped sensor outline does not contain the frame centre');
    }
  }
  if (contains(1)) {
    return { scale: 1, rect: centredRect(g, 1), polygon };
  }
  let low = 0;
  let high = 1;
  for (let i = 0; i < 60; i += 1) {
    const mid = (low + high) / 2;
    if (contains(mid)) {
      low = mid;
    } else {
      high = mid;
    }
  }
  return { scale: low, rect: centredRect(g, low), polygon };
}

// ---------------------------------------------------------------------------------------------------
// Reference resample
// ---------------------------------------------------------------------------------------------------

export type LensWarpMethod = 'per-channel' | 'difference-spec' | 'difference-aligned';

/** Texture fetches per output pixel for each method. */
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
    throw new RangeError(`The output region ${what} is too large to count exactly`);
  }
  return product;
}

function checkedLensSum(a: number, b: number, what: string): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new RangeError(`The output region ${what} is too large to count exactly`);
  }
  return sum;
}

/**
 * Admits the output region of `warpLensCorrected` from its fields alone, allocating nothing. Origin and size
 * must be safe integers (a negative origin is legal: the output may pad past the sensor and read virtual
 * samples), the far corner must be a safe integer, and the pixel, RGB sample and byte totals of the output,
 * the coverage plane and, for `difference-spec`, the two sensor-sized difference planes must each be exact
 * safe integers; for `difference-spec` the sensor size must be positive safe integers. There is no caller policy for a smaller envelope, so no cap beyond exact arithmetic is set.
 */
export function admitLensWarpRegion(
  region: CropRect,
  sensor: Readonly<{ width: number; height: number }>,
  method: LensWarpMethod
): LensWarpRegionBudget {
  const { x, y, width, height } = region;
  if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(width) || !Number.isInteger(height)) {
    throw new RangeError('The output region must use integer pixels');
  }
  if (width < 1 || height < 1) {
    throw new RangeError('The output region must be at least one pixel wide and high');
  }
  if (
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    !Number.isSafeInteger(x + width) ||
    !Number.isSafeInteger(y + height)
  ) {
    throw new RangeError('The output region origin and size must be safe integers');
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
      throw new RangeError('The sensor size must be positive safe integers');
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

/** CPU reference of the single-pass lens, lateral CA and vignette resample. */
export function warpLensCorrected(
  source: LensRgbImage,
  g: LensGeometry,
  options: LensWarpOptions = {}
): LensWarpResult {
  if (source.width !== g.width || source.height !== g.height || source.data.length !== g.width * g.height * 3) {
    throw new RangeError('The source image must match the lens geometry sensor size');
  }
  const frame = frameOf(g);
  if (options.vignette) {
    for (const value of [options.vignette.v1, options.vignette.v2, options.vignette.v3]) {
      if (!Number.isFinite(value)) {
        throw new RangeError('Vignette coefficients must be finite');
      }
    }
  }
  const method = options.method ?? 'difference-aligned';
  const region = options.region ?? { x: 0, y: 0, width: g.width, height: g.height };
  // Admit the exact output geometry before the first allocation, including the difference planes below.
  admitLensWarpRegion(region, g, method);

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
