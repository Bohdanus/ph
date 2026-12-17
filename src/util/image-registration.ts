/**
 * Sub-pixel image registration by the enhanced correlation coefficient (ECC), for Auto-Align
 * Layers (PEWORK-193 / PH-33-S06). Reference implementation, no callers: nothing here is wired
 * into a tool, store or worker.
 *
 * REFERENCE. Evangelidis and Psarakis 2008, "Parametric Image Alignment Using Enhanced Correlation
 * Coefficient Maximization", IEEE TPAMI 30(10). The forward-additive Gauss-Newton update of the
 * paper (lambda form) is implemented from the paper's equations; no third-party code was copied.
 * The criterion is the zero-mean normalised correlation of the reference and the warped moving
 * image, so it is invariant to a per-image gain and bias (verified by a test, not just claimed).
 *
 * CONVENTIONS.
 *  - Pixel centres sit at integer coordinates (pixel (3, 5) is the point (3, 5)). Bilinear sampling.
 *  - The result `transform` maps REFERENCE coordinates to MOVING coordinates: reference(x) is
 *    predicted by moving(transform(x)). `warpFloatImage` therefore resamples the moving image into
 *    the reference frame. To use `resampleThroughHomography` (texel centres at +0.5, destination to
 *    source), pass `toResampleInverse(transform)`.
 *  - Models: 'translation' (2 parameters), 'affine' (6; covers rotation, scale, shear, so also the
 *    similarity case such as focus breathing), 'homography' (8, using the `Homography` matrix type
 *    of ./homography.ts).
 *
 * PYRAMID. Grayscale (Rec. 709 luma) Gaussian pyramids of both images, coarse to fine; each level
 * is ECC-refined and its parameters are handed to the next level (translation x2, projective terms
 * /2). A step that lowers the correlation is halved up to three times before iteration stops.
 *
 * FAILURE POLICY. `registerImages` never returns a transform it does not trust: every outcome is
 * either `{ ok: true }` with the achieved correlation and overlap, or `{ ok: false, reason }`.
 * A result is refused when the final correlation is below `minCorrelation`, the overlap is below
 * `minOverlap`, the transform is implausible (scale beyond `maxScaleChange`, perspective divisor
 * near zero), a linear system is singular, an image is flat or tiny, or anything is not finite.
 * Callers must check `ok`.
 *
 * LIMITS (see docs/AUTO-ALIGN-BLEND.md). ECC is a local optimiser: it needs the images to be
 * within the capture range of the coarsest pyramid level (roughly a few pixels there) and has no
 * feature-based initialiser. It is not robust to large moving content (the correlation simply
 * drops, which can trip the refusal). Alpha is ignored. Cost is O(pixels x iterations x levels).
 */

import { isInvertibleHomography, type Homography } from './homography.ts';
import { lumaPlane, reducePlane, type FloatImage, type Plane } from './pyramid-fusion.ts';

export type RegistrationModel = 'translation' | 'affine' | 'homography';

export type RegistrationFailureReason =
  | 'image-too-small'
  | 'flat-image'
  | 'insufficient-overlap'
  | 'singular-system'
  | 'negative-correlation'
  | 'low-correlation'
  | 'implausible-transform'
  | 'non-finite';

export interface RegistrationOptions {
  /** Default 'affine'. */
  readonly model?: RegistrationModel;
  /** Upper bound on pyramid levels. Default 6. */
  readonly maxLevels?: number;
  /** The coarsest level keeps at least this many pixels on its short side. Default 16. */
  readonly minLevelSize?: number;
  /** Gauss-Newton iterations per level. Default 50. */
  readonly iterationsPerLevel?: number;
  /** Stop a level when the largest corner displacement of an update is below this many pixels. Default 1e-3. */
  readonly epsilon?: number;
  /**
   * Starting transform, reference to moving, default identity. Its projective terms are held
   * fixed unless the model is 'homography'.
   */
  readonly initial?: Homography;
  /** Refuse below this final zero-mean correlation. Default 0.8. */
  readonly minCorrelation?: number;
  /** Refuse when fewer than this fraction of reference pixels land inside the moving image. Default 0.5. */
  readonly minOverlap?: number;
  /** Refuse when the linear part scales by more than this factor (or its inverse). Default 1.5. */
  readonly maxScaleChange?: number;
}

export interface RegistrationSuccess {
  readonly ok: true;
  readonly model: RegistrationModel;
  /** Reference to moving, integer pixel centres. */
  readonly transform: Homography;
  /** [a-1, d, b, e-1, c, f, g, h] of the transform (the OpenCV-style additive parameters). */
  readonly params: readonly number[];
  /** Zero-mean normalised correlation at the finest level, in (-1, 1]. */
  readonly correlation: number;
  /** Fraction of reference pixels whose warp lands inside the moving image. */
  readonly overlap: number;
  readonly iterations: number;
  readonly levels: number;
}

export interface RegistrationFailure {
  readonly ok: false;
  readonly reason: RegistrationFailureReason;
  readonly message: string;
  /** Pyramid level (0 is finest) at which the failure was detected, or null for the final checks. */
  readonly level: number | null;
  readonly correlation: number | null;
  readonly overlap: number | null;
}

export type RegistrationResult = RegistrationSuccess | RegistrationFailure;

const PARAM_COUNT = 8;
const ACTIVE_PARAMS: Readonly<Record<RegistrationModel, readonly number[]>> = {
  translation: [4, 5],
  affine: [0, 1, 2, 3, 4, 5],
  homography: [0, 1, 2, 3, 4, 5, 6, 7],
};
const MIN_IMAGE_SIDE = 8;
const MIN_DENOMINATOR = 1e-3;
const FLAT_STANDARD_DEVIATION = 1e-3;
const MIN_OVERLAP_PIXELS = 32;
const PIVOT_TOLERANCE = 1e-10;
const BACKTRACK_STEPS = 3;
const CORRELATION_DROP_TOLERANCE = 1e-6;

type Params = Float64Array;

interface Level {
  readonly template: Plane;
  readonly image: Plane;
  readonly gradX: Float32Array;
  readonly gradY: Float32Array;
}

interface Workspace {
  readonly warped: Float32Array;
  readonly gradX: Float32Array;
  readonly gradY: Float32Array;
  readonly valid: Uint8Array;
}

interface Fail {
  readonly fail: RegistrationFailureReason;
  readonly message: string;
}

const isFail = (value: unknown): value is Fail => typeof value === 'object' && value !== null && 'fail' in value;

function identityParams(): Params {
  return new Float64Array(PARAM_COUNT);
}

function paramsFromHomography(matrix: Homography): Params {
  const p = identityParams();
  const scale = 1 / matrix.i;
  p[0] = matrix.a * scale - 1;
  p[1] = matrix.d * scale;
  p[2] = matrix.b * scale;
  p[3] = matrix.e * scale - 1;
  p[4] = matrix.c * scale;
  p[5] = matrix.f * scale;
  p[6] = matrix.g * scale;
  p[7] = matrix.h * scale;
  return p;
}

function homographyFromParams(p: ArrayLike<number>): Homography {
  return Object.freeze({ a: 1 + p[0], b: p[2], c: p[4], d: p[1], e: 1 + p[3], f: p[5], g: p[6], h: p[7], i: 1 });
}

/** Parameters of the same warp expressed one pyramid level finer (coordinates doubled). */
function toFinerLevel(p: Params): void {
  p[4] *= 2;
  p[5] *= 2;
  p[6] /= 2;
  p[7] /= 2;
}

function toCoarserLevel(p: Params): void {
  p[4] /= 2;
  p[5] /= 2;
  p[6] *= 2;
  p[7] *= 2;
}

function centralGradients(plane: Plane): { gradX: Float32Array; gradY: Float32Array } {
  const { width, height, data } = plane;
  const gradX = new Float32Array(width * height);
  const gradY = new Float32Array(width * height);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      gradX[i] = (data[i + 1] - data[i - 1]) / 2;
      gradY[i] = (data[i + width] - data[i - width]) / 2;
    }
  }
  return { gradX, gradY };
}

function buildLevels(reference: Plane, moving: Plane, count: number): Level[] {
  const levels: Level[] = [];
  let template = reference;
  let image = moving;
  for (let level = 0; level < count; level++) {
    levels.push({ template, image, ...centralGradients(image) });
    if (level < count - 1) {
      template = reducePlane(template);
      image = reducePlane(image);
    }
  }
  return levels;
}

function levelCount(reference: Plane, moving: Plane, maxLevels: number, minLevelSize: number): number {
  const side = Math.min(reference.width, reference.height, moving.width, moving.height);
  let count = 1;
  while (count < maxLevels && Math.ceil(side / 2 ** count) >= minLevelSize) count++;
  return count;
}

function createWorkspace(level: Level): Workspace {
  const size = level.template.width * level.template.height;
  return {
    warped: new Float32Array(size),
    gradX: new Float32Array(size),
    gradY: new Float32Array(size),
    valid: new Uint8Array(size),
  };
}

/**
 * Sample the moving image (and optionally its gradient) at W(x; p) for every reference pixel,
 * leaving `valid` at 1 where the sample and its gradient stencil are inside the image.
 */
function warpLevel(level: Level, p: Params, ws: Workspace, withGradient: boolean): number {
  const { width, height } = level.template;
  const image = level.image;
  const maxU = image.width - 2;
  const maxV = image.height - 2;
  let count = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const denominator = 1 + p[6] * x + p[7] * y;
      ws.valid[i] = 0;
      if (!(denominator > MIN_DENOMINATOR)) continue;
      const u = ((1 + p[0]) * x + p[2] * y + p[4]) / denominator;
      const v = (p[1] * x + (1 + p[3]) * y + p[5]) / denominator;
      if (!(u >= 1 && v >= 1 && u <= maxU && v <= maxV)) continue;
      const x0 = Math.floor(u);
      const y0 = Math.floor(v);
      const fx = u - x0;
      const fy = v - y0;
      const o = y0 * image.width + x0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      ws.warped[i] =
        image.data[o] * w00 +
        image.data[o + 1] * w10 +
        image.data[o + image.width] * w01 +
        image.data[o + image.width + 1] * w11;
      if (withGradient) {
        ws.gradX[i] =
          level.gradX[o] * w00 +
          level.gradX[o + 1] * w10 +
          level.gradX[o + image.width] * w01 +
          level.gradX[o + image.width + 1] * w11;
        ws.gradY[i] =
          level.gradY[o] * w00 +
          level.gradY[o + 1] * w10 +
          level.gradY[o + image.width] * w01 +
          level.gradY[o + image.width + 1] * w11;
      }
      ws.valid[i] = 1;
      count++;
    }
  }
  return count;
}

interface Moments {
  readonly meanTemplate: number;
  readonly meanImage: number;
  readonly templateEnergy: number;
  readonly imageEnergy: number;
  readonly cross: number;
  readonly correlation: number;
}

/** Zero-mean moments of the template and the warped image over the valid pixels. */
function moments(level: Level, ws: Workspace, count: number): Moments {
  const template = level.template.data;
  let sumT = 0;
  let sumI = 0;
  for (let i = 0; i < template.length; i++) {
    if (ws.valid[i] === 0) continue;
    sumT += template[i];
    sumI += ws.warped[i];
  }
  const meanTemplate = sumT / count;
  const meanImage = sumI / count;
  let templateEnergy = 0;
  let imageEnergy = 0;
  let cross = 0;
  for (let i = 0; i < template.length; i++) {
    if (ws.valid[i] === 0) continue;
    const t = template[i] - meanTemplate;
    const w = ws.warped[i] - meanImage;
    templateEnergy += t * t;
    imageEnergy += w * w;
    cross += t * w;
  }
  return {
    meanTemplate,
    meanImage,
    templateEnergy,
    imageEnergy,
    cross,
    correlation: cross / Math.sqrt(templateEnergy * imageEnergy),
  };
}

const isFlat = (m: Moments, count: number): boolean =>
  Math.sqrt(m.templateEnergy / count) < FLAT_STANDARD_DEVIATION ||
  Math.sqrt(m.imageEnergy / count) < FLAT_STANDARD_DEVIATION;

interface Evaluation {
  readonly correlation: number;
  readonly count: number;
}

/** Correlation (no gradients) at `p`, or a failure when the overlap is unusable. */
function evaluate(level: Level, p: Params, ws: Workspace): Evaluation | Fail {
  const count = warpLevel(level, p, ws, false);
  if (count < MIN_OVERLAP_PIXELS)
    return { fail: 'insufficient-overlap', message: 'the warped image barely overlaps the reference' };
  const m = moments(level, ws, count);
  if (isFlat(m, count)) return { fail: 'flat-image', message: 'an image has no usable contrast in the overlap' };
  if (!Number.isFinite(m.correlation)) return { fail: 'non-finite', message: 'the correlation is not finite' };
  return { correlation: m.correlation, count };
}

/**
 * Solve H x1 = b1 and H x2 = b2 for a symmetric positive semi-definite H (n x n, row-major) by
 * Gauss-Jordan on the diagonally scaled system. Returns null when a pivot is negligible.
 */
function solvePair(
  hessian: Float64Array,
  n: number,
  b1: Float64Array,
  b2: Float64Array
): { x1: Float64Array; x2: Float64Array } | null {
  const scale = new Float64Array(n);
  for (let a = 0; a < n; a++) {
    const diagonal = hessian[a * n + a];
    if (!(diagonal > 0)) return null;
    scale[a] = Math.sqrt(diagonal);
  }
  const width = n + 2;
  const m = new Float64Array(n * width);
  for (let a = 0; a < n; a++) {
    for (let b = 0; b < n; b++) m[a * width + b] = hessian[a * n + b] / (scale[a] * scale[b]);
    m[a * width + n] = b1[a] / scale[a];
    m[a * width + n + 1] = b2[a] / scale[a];
  }
  for (let column = 0; column < n; column++) {
    let pivot = column;
    for (let row = column + 1; row < n; row++) {
      if (Math.abs(m[row * width + column]) > Math.abs(m[pivot * width + column])) pivot = row;
    }
    if (!(Math.abs(m[pivot * width + column]) > PIVOT_TOLERANCE)) return null;
    if (pivot !== column) {
      for (let k = 0; k < width; k++) {
        const swap = m[column * width + k];
        m[column * width + k] = m[pivot * width + k];
        m[pivot * width + k] = swap;
      }
    }
    const head = m[column * width + column];
    for (let k = column; k < width; k++) m[column * width + k] /= head;
    for (let row = 0; row < n; row++) {
      if (row === column) continue;
      const factor = m[row * width + column];
      if (factor === 0) continue;
      for (let k = column; k < width; k++) m[row * width + k] -= factor * m[column * width + k];
    }
  }
  const x1 = new Float64Array(n);
  const x2 = new Float64Array(n);
  for (let a = 0; a < n; a++) {
    x1[a] = m[a * width + n] / scale[a];
    x2[a] = m[a * width + n + 1] / scale[a];
  }
  if (!x1.every(Number.isFinite) || !x2.every(Number.isFinite)) return null;
  return { x1, x2 };
}

interface Step {
  readonly delta: Float64Array;
  readonly correlation: number;
}

/** One ECC Gauss-Newton step at `p`: the update that the paper's lambda form prescribes. */
function eccStep(level: Level, p: Params, active: readonly number[], ws: Workspace): Step | Fail {
  const count = warpLevel(level, p, ws, true);
  if (count < Math.max(MIN_OVERLAP_PIXELS, 4 * active.length)) {
    return { fail: 'insufficient-overlap', message: 'the warped image barely overlaps the reference' };
  }
  const m = moments(level, ws, count);
  if (isFlat(m, count)) return { fail: 'flat-image', message: 'an image has no usable contrast in the overlap' };
  if (!Number.isFinite(m.correlation)) return { fail: 'non-finite', message: 'the correlation is not finite' };

  const n = active.length;
  const hessian = new Float64Array(n * n);
  const b1 = new Float64Array(n);
  const b2 = new Float64Array(n);
  const jacobian = new Float64Array(PARAM_COUNT);
  const { width, height } = level.template;
  const template = level.template.data;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (ws.valid[i] === 0) continue;
      const inverseDenominator = 1 / (1 + p[6] * x + p[7] * y);
      const u = ((1 + p[0]) * x + p[2] * y + p[4]) * inverseDenominator;
      const v = (p[1] * x + (1 + p[3]) * y + p[5]) * inverseDenominator;
      const gx = ws.gradX[i];
      const gy = ws.gradY[i];
      const projective = -(gx * u + gy * v) * inverseDenominator;
      jacobian[0] = gx * x * inverseDenominator;
      jacobian[1] = gy * x * inverseDenominator;
      jacobian[2] = gx * y * inverseDenominator;
      jacobian[3] = gy * y * inverseDenominator;
      jacobian[4] = gx * inverseDenominator;
      jacobian[5] = gy * inverseDenominator;
      jacobian[6] = projective * x;
      jacobian[7] = projective * y;
      const t = template[i] - m.meanTemplate;
      const w = ws.warped[i] - m.meanImage;
      for (let a = 0; a < n; a++) {
        const ja = jacobian[active[a]];
        b1[a] += ja * w;
        b2[a] += ja * t;
        for (let b = a; b < n; b++) hessian[a * n + b] += ja * jacobian[active[b]];
      }
    }
  }
  for (let a = 0; a < n; a++) for (let b = 0; b < a; b++) hessian[a * n + b] = hessian[b * n + a];

  const solved = solvePair(hessian, n, b1, b2);
  if (!solved)
    return {
      fail: 'singular-system',
      message: 'the ECC normal equations are singular (too little texture for this model)',
    };
  let projectedImage = 0;
  let projectedTemplate = 0;
  for (let a = 0; a < n; a++) {
    projectedImage += b1[a] * solved.x1[a];
    projectedTemplate += b2[a] * solved.x1[a];
  }
  const lambdaNumerator = m.imageEnergy - projectedImage;
  const lambdaDenominator = m.cross - projectedTemplate;
  if (!(lambdaDenominator > 0)) {
    return {
      fail: 'negative-correlation',
      message: 'the images are uncorrelated or the start is outside the capture range',
    };
  }
  const lambda = lambdaNumerator / lambdaDenominator;
  const delta = new Float64Array(PARAM_COUNT);
  for (let a = 0; a < n; a++) delta[active[a]] = lambda * solved.x2[a] - solved.x1[a];
  if (!delta.every(Number.isFinite)) return { fail: 'non-finite', message: 'the update is not finite' };
  return { delta, correlation: m.correlation };
}

/** Largest displacement, in level pixels, that changing p to q causes at the corners and centre. */
function maxPointShift(p: Params, q: Params, width: number, height: number): number {
  const points: readonly (readonly [number, number])[] = [
    [0, 0],
    [width - 1, 0],
    [0, height - 1],
    [width - 1, height - 1],
    [(width - 1) / 2, (height - 1) / 2],
  ];
  let largest = 0;
  for (const [x, y] of points) {
    const dp = 1 + p[6] * x + p[7] * y;
    const dq = 1 + q[6] * x + q[7] * y;
    const pu = ((1 + p[0]) * x + p[2] * y + p[4]) / dp;
    const pv = (p[1] * x + (1 + p[3]) * y + p[5]) / dp;
    const qu = ((1 + q[0]) * x + q[2] * y + q[4]) / dq;
    const qv = (q[1] * x + (1 + q[3]) * y + q[5]) / dq;
    largest = Math.max(largest, Math.hypot(qu - pu, qv - pv));
  }
  return largest;
}

interface LevelOutcome {
  readonly iterations: number;
  readonly correlation: number;
}

function refineLevel(
  level: Level,
  p: Params,
  active: readonly number[],
  iterationsPerLevel: number,
  epsilon: number,
  ws: Workspace
): LevelOutcome | Fail {
  const { width, height } = level.template;
  let iterations = 0;
  let correlation = Number.NaN;
  for (let iteration = 0; iteration < iterationsPerLevel; iteration++) {
    const step = eccStep(level, p, active, ws);
    if (isFail(step)) return step;
    iterations++;
    correlation = step.correlation;

    let accepted: Params | null = null;
    let scale = 1;
    for (let attempt = 0; attempt <= BACKTRACK_STEPS; attempt++, scale /= 2) {
      const candidate = new Float64Array(p);
      for (let k = 0; k < PARAM_COUNT; k++) candidate[k] += scale * step.delta[k];
      const evaluation = evaluate(level, candidate, ws);
      if (isFail(evaluation)) continue;
      if (evaluation.correlation >= step.correlation - CORRELATION_DROP_TOLERANCE) {
        accepted = candidate;
        correlation = evaluation.correlation;
        break;
      }
    }
    if (!accepted) break;
    const shift = maxPointShift(p, accepted, width, height);
    p.set(accepted);
    if (shift < epsilon) break;
  }
  return { iterations, correlation };
}

function singularValues(p: ArrayLike<number>): readonly [number, number] {
  const a = 1 + p[0];
  const b = p[2];
  const c = p[1];
  const d = 1 + p[3];
  const e = (a + d) / 2;
  const f = (a - d) / 2;
  const g = (c + b) / 2;
  const h = (c - b) / 2;
  const q = Math.hypot(e, h);
  const r = Math.hypot(f, g);
  return [q + r, Math.abs(q - r)];
}

function implausibility(p: Params, width: number, height: number, maxScale: number): string | null {
  const [large, small] = singularValues(p);
  if (!(large <= maxScale && small >= 1 / maxScale))
    return `the linear part scales by ${small.toFixed(3)}..${large.toFixed(3)}`;
  for (const [x, y] of [
    [0, 0],
    [width - 1, 0],
    [0, height - 1],
    [width - 1, height - 1],
  ]) {
    const denominator = 1 + p[6] * x + p[7] * y;
    if (!(denominator > 0.5 && denominator < 2)) return 'the perspective divisor is degenerate inside the frame';
  }
  return null;
}

const failure = (
  reason: RegistrationFailureReason,
  message: string,
  extra: { level?: number | null; correlation?: number | null; overlap?: number | null } = {}
): RegistrationFailure => ({
  ok: false,
  reason,
  message,
  level: extra.level ?? null,
  correlation: extra.correlation ?? null,
  overlap: extra.overlap ?? null,
});

/** Register `moving` to `reference` (both grayscale planes). See the file header for the contract. */
export function registerPlanes(reference: Plane, moving: Plane, options: RegistrationOptions = {}): RegistrationResult {
  const model = options.model ?? 'affine';
  const active = ACTIVE_PARAMS[model];
  const maxLevels = Math.max(1, Math.floor(options.maxLevels ?? 6));
  const minLevelSize = Math.max(8, Math.floor(options.minLevelSize ?? 16));
  const iterationsPerLevel = Math.max(1, Math.floor(options.iterationsPerLevel ?? 50));
  const epsilon = options.epsilon !== undefined && options.epsilon > 0 ? options.epsilon : 1e-3;
  const minCorrelation = options.minCorrelation ?? 0.8;
  const minOverlap = options.minOverlap ?? 0.5;
  const maxScale = Math.max(1, options.maxScaleChange ?? 1.5);

  // Malformed input is a caller bug and always throws, so check it before the size refusal.
  if (
    reference.data.length !== reference.width * reference.height ||
    moving.data.length !== moving.width * moving.height
  ) {
    throw new RangeError('registerPlanes: data length must be width * height');
  }
  if (Math.min(reference.width, reference.height, moving.width, moving.height) < MIN_IMAGE_SIDE) {
    return failure('image-too-small', `both images need at least ${MIN_IMAGE_SIDE} pixels per side`);
  }
  if (options.initial && !isInvertibleHomography(options.initial)) {
    throw new RangeError('registerPlanes: the initial transform must be invertible');
  }

  const count = levelCount(reference, moving, maxLevels, minLevelSize);
  const levels = buildLevels(reference, moving, count);
  const p = options.initial ? paramsFromHomography(options.initial) : identityParams();
  for (let level = 0; level < count - 1; level++) toCoarserLevel(p);

  let totalIterations = 0;
  let lastCorrelation: number | null = null;
  for (let index = count - 1; index >= 0; index--) {
    const level = levels[index];
    const outcome = refineLevel(level, p, active, iterationsPerLevel, epsilon, createWorkspace(level));
    if (isFail(outcome)) {
      return failure(outcome.fail, outcome.message, { level: index, correlation: lastCorrelation });
    }
    totalIterations += outcome.iterations;
    lastCorrelation = outcome.correlation;
    if (index > 0) toFinerLevel(p);
  }

  const finest = levels[0];
  const final = evaluate(finest, p, createWorkspace(finest));
  if (isFail(final)) return failure(final.fail, final.message, { level: 0, correlation: lastCorrelation });
  const overlap = final.count / (finest.template.width * finest.template.height);
  const checks = { correlation: final.correlation, overlap };
  // Defensive: a non-finite parameter leaves no valid pixel, so `evaluate` above already refused it.
  if (!p.every(Number.isFinite)) return failure('non-finite', 'the transform is not finite', checks);
  if (final.correlation < minCorrelation) {
    return failure(
      'low-correlation',
      `correlation ${final.correlation.toFixed(3)} is below the minimum ${minCorrelation}; the images do not register`,
      checks
    );
  }
  if (overlap < minOverlap) {
    return failure('insufficient-overlap', `overlap ${overlap.toFixed(3)} is below the minimum ${minOverlap}`, checks);
  }
  const implausible = implausibility(p, finest.template.width, finest.template.height, maxScale);
  if (implausible) return failure('implausible-transform', implausible, checks);

  return {
    ok: true,
    model,
    transform: homographyFromParams(p),
    params: Array.from(p),
    correlation: final.correlation,
    overlap,
    iterations: totalIterations,
    levels: count,
  };
}

function assertFloatImage(image: FloatImage, label: string): void {
  if (image.data.length !== image.width * image.height * image.channels) {
    throw new RangeError(`${label}: data length must be width * height * channels`);
  }
}

/** Register `moving` to `reference` using their luma. Throws RangeError when a data length does not match its size. */
export function registerImages(
  reference: FloatImage,
  moving: FloatImage,
  options: RegistrationOptions = {}
): RegistrationResult {
  assertFloatImage(reference, 'registerImages: reference');
  assertFloatImage(moving, 'registerImages: moving');
  return registerPlanes(lumaPlane(reference), lumaPlane(moving), options);
}

/** Convert RGBA bytes (or any 0..255 RGBA-like data) to a 3-channel float image in [0, 1]; alpha is dropped. */
export function rgbaToFloatImage(source: {
  readonly width: number;
  readonly height: number;
  readonly data: ArrayLike<number>;
}): FloatImage {
  const count = source.width * source.height;
  if (source.data.length !== count * 4)
    throw new RangeError('rgbaToFloatImage: data length must be width * height * 4');
  const data = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    data[i * 3] = source.data[i * 4] / 255;
    data[i * 3 + 1] = source.data[i * 4 + 1] / 255;
    data[i * 3 + 2] = source.data[i * 4 + 2] / 255;
  }
  return { width: source.width, height: source.height, channels: 3, data };
}

/**
 * Resample `moving` into the reference frame: output(x) = moving(transform(x)), bilinear, with
 * `valid` 0 (and the pixel left at 0) wherever the sample falls outside the moving image. The
 * result feeds `fuseLayers` directly.
 */
export function warpFloatImage(
  moving: FloatImage,
  transform: Homography,
  width: number,
  height: number
): FloatImage & { readonly valid: Uint8Array } {
  const channels = moving.channels;
  const data = new Float32Array(width * height * channels);
  const valid = new Uint8Array(width * height);
  const lastX = moving.width - 1;
  const lastY = moving.height - 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const denominator = transform.g * x + transform.h * y + transform.i;
      if (!(Math.abs(denominator) > 1e-9)) continue;
      const u = (transform.a * x + transform.b * y + transform.c) / denominator;
      const v = (transform.d * x + transform.e * y + transform.f) / denominator;
      if (!(u >= 0 && v >= 0 && u <= lastX && v <= lastY)) continue;
      const x0 = Math.min(Math.floor(u), Math.max(0, lastX - 1));
      const y0 = Math.min(Math.floor(v), Math.max(0, lastY - 1));
      const x1 = Math.min(x0 + 1, lastX);
      const y1 = Math.min(y0 + 1, lastY);
      const fx = u - x0;
      const fy = v - y0;
      const out = (y * width + x) * channels;
      for (let c = 0; c < channels; c++) {
        const top =
          moving.data[(y0 * moving.width + x0) * channels + c] * (1 - fx) +
          moving.data[(y0 * moving.width + x1) * channels + c] * fx;
        const bottom =
          moving.data[(y1 * moving.width + x0) * channels + c] * (1 - fx) +
          moving.data[(y1 * moving.width + x1) * channels + c] * fx;
        data[out + c] = top * (1 - fy) + bottom * fy;
      }
      valid[y * width + x] = 1;
    }
  }
  return { width, height, channels, data, valid };
}

/**
 * The same transform in the texel-centre convention of `resampleThroughHomography`: destination
 * texel coordinates (x + 0.5, y + 0.5) to source texel coordinates. Conjugation by a half-pixel shift.
 */
export function toResampleInverse(transform: Homography): Homography {
  const { a, b, d, e, g, h } = transform;
  const c = transform.c - 0.5 * a - 0.5 * b;
  const f = transform.f - 0.5 * d - 0.5 * e;
  const i = transform.i - 0.5 * g - 0.5 * h;
  return Object.freeze({
    a: a + 0.5 * g,
    b: b + 0.5 * h,
    c: c + 0.5 * i,
    d: d + 0.5 * g,
    e: e + 0.5 * h,
    f: f + 0.5 * i,
    g,
    h,
    i,
  });
}
