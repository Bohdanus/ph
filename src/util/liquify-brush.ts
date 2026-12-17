// Imported from the reviewed-not-approved Drive candidate PEWORK-52 v5 (Drive id 1nkTFSZxtURNcW3rukKPKPRc_vLVV5SkF);
// not yet independently reviewed; coordinate convention differs from liquify-field.ts (lattice vs pixel-centre).
/**
 * Liquify brush kernels over a backward displacement field (CPU reference).
 *
 * Each dab composes one small backward step `beta` with the accumulated field, never touching
 * image pixels:
 *   x_mid = x + (1 - F(x)) * beta(x)
 *   U'(x) = (x_mid - x) + U(x_mid)        (U sampled bicubically)
 * so the final image is one resample of the source. A Jacobian guard then scales back any update
 * that would push `det(I + grad U)` below `LIQUIFY_JACOBIAN_EPSILON`.
 *
 * Pixel `(ix, iy)` sits at integer lattice coordinates; the weight `w` is non-zero only for
 * `|x - center| < radius`, so a dab never writes outside its disk.
 */

import type { Point } from '../contexts/general-types.ts';
import { FreezeMask, LIQUIFY_SNAP_EPSILON, SparseDisplacementField } from './liquify-tiled-field.ts';

/** Floor for the lattice Jacobian determinant that a dab is allowed to create. */
export const LIQUIFY_JACOBIAN_EPSILON = 0.08;
/** Largest push substep, as a fraction of the brush radius. */
export const LIQUIFY_PUSH_CFL = 0.38;
/** Per-dab ceiling for the pucker and bloat rate. */
export const LIQUIFY_MAX_RADIAL_RATE = 0.35;
/**
 * Ceiling on push strength. Content at the brush center lags the brush by `1 - strength`, so the
 * backward Jacobian bottoms out at `1 - strength` there and compression piles up without bound as
 * strength reaches 1. Capping at 0.9 keeps that floor (0.1) above `LIQUIFY_JACOBIAN_EPSILON`, so
 * the guard stays a backstop instead of stalling the stroke.
 */
export const LIQUIFY_MAX_PUSH_STRENGTH = 0.9;
/**
 * Largest accepted brush radius. The CPU reference reads, copies and guards a window several
 * radii wide, so memory grows with the square of the radius; the real engine is not bound by this.
 */
export const LIQUIFY_MAX_RADIUS = 1024;
const LIQUIFY_GUARD_ITERATIONS = 14;
/**
 * Most substeps one push dab may plan. The stability rule (`LIQUIFY_PUSH_CFL`) fixes the substep
 * length at `0.38 * radius`, so the count grows with the step and shrinks with the radius. At
 * radius 1 and the maximum strength this admits about 1730 px of brush travel in one dab, far
 * beyond a pointer-event step, and any step across the largest document (4096 px a side, a
 * diagonal under 5800 px) is accepted from radius 3.4 px up. The fixed per-substep cost
 * (allocations, the guard set-up) is what this bounds for small brushes.
 */
export const LIQUIFY_MAX_PUSH_SUBSTEPS = 4096;
/**
 * Most window pixels one push dab may plan, summed over its substeps (`2^27`). Every per-substep
 * buffer (field window, candidate, trial, guard stencil) is sized by the window, so this bounds the
 * count of pixels allocated and iterated for large brushes. A step across the largest document's
 * diagonal at `LIQUIFY_MAX_RADIUS` and the maximum strength plans 14 substeps of at most 4.24 Mpx
 * each (about 59 Mpx), under half of the budget.
 *
 * The value is a pixel count, not a time or memory budget, and it was not calibrated against either.
 * Without `options.bounds` the field is written wherever the windows land, and a dab accepted near
 * the limit still runs synchronously for tens of seconds and grows the field by hundreds of MiB:
 * measured on a developer Mac, radius 300 with 280 substeps (a plan of about 104 Mpx) wrote 79 M
 * pixels in about 15 s, and an independent review measured 30 to 50 s at the limit for radius 100,
 * 300 and 1024. With `bounds` the cost is capped by the document geometry instead. A caller that
 * needs a responsive thread must pass `bounds` and split a long step into several dabs.
 */
export const LIQUIFY_MAX_PUSH_WORK_PIXELS = 134_217_728;

/**
 * `det(I + grad U)` by central differences at interleaved index `center` of a window whose row
 * stride is `stride2` floats. The pixel must not touch the window border.
 */
function determinantAt(window: Float32Array, center: number, stride2: number): number {
  const right = center + 2;
  const left = center - 2;
  const down = center + stride2;
  const up = center - stride2;
  const dUxDx = (window[right] - window[left]) / 2;
  const dUyDx = (window[right + 1] - window[left + 1]) / 2;
  const dUxDy = (window[down] - window[up]) / 2;
  const dUyDy = (window[down + 1] - window[up + 1]) / 2;
  return (1 + dUxDx) * (1 + dUyDy) - dUxDy * dUyDx;
}

export type LiquifyBrushMode =
  'push' | 'reconstruct' | 'smooth' | 'twirl_cw' | 'twirl_ccw' | 'pucker' | 'bloat' | 'freeze' | 'thaw';

type DabBase = {
  /** Brush center in pixel-index space. */
  center: Point;
  /** Brush radius in pixels; must be positive. */
  radius: number;
  /**
   * `0..1`, like Photoshop's Brush Density: higher reaches further toward the rim (`1` is
   * `(1 - xi^2)^3`), lower is more feathered (`0` is `(1 - xi^2)^4`). Default 1.
   */
  density?: number;
};

export type LiquifyDab =
  | (DabBase & {
      mode: 'push';
      /** Brush center of the previous dab; the stroke step is `center - previousCenter`. */
      previousCenter: Point;
      /** `0..1` fraction of the stroke step applied to the content. */
      strength: number;
    })
  | (DabBase & {
      mode: 'twirl_cw' | 'twirl_ccw';
      /** Rotation at the brush center for this dab in radians, `>= 0`; falloff scales it. */
      radians: number;
    })
  | (DabBase & { mode: 'pucker' | 'bloat'; rate: number })
  | (DabBase & { mode: 'reconstruct' | 'smooth'; rate: number })
  | (DabBase & { mode: 'freeze' | 'thaw'; strength: number });

export type LiquifyDabOptions = {
  freeze?: FreezeMask;
  /** Document size; pixels outside `[0, width) x [0, height)` are never written. */
  bounds?: { width: number; height: number };
  /**
   * Field interpolation used when tracing `x_mid`. `bicubic` (Catmull-Rom, the default) is needed
   * for twirl accuracy: bilinear drifts the source radius by about 1 px over a full turn at
   * radius 100. `bilinear` is cheaper and cannot ring; the Jacobian guard covers bicubic overshoot.
   */
  interpolation?: 'bilinear' | 'bicubic';
};

export type LiquifyDabResult = {
  pixelsWritten: number;
  /**
   * Fraction of the candidate update the Jacobian guard allowed, `1` when it did not intervene.
   * For a push this is the smallest value over its substeps.
   */
  damping: number;
};

/**
 * `C2` radial falloff `(1 - xi^2)^3 * (d + (1 - d) * (1 - xi^2))`, zero for `xi >= 1`. Adobe documents
 * Brush Density as how much the brush feathers at its edge, with the effect strongest at the
 * center, and tutorials describe raising it as reaching further toward the edge, so `d = 1` is the
 * widest profile. (The source spec's `1 - d + d * (1 - xi^2)` runs the other way.)
 */
export function liquifyWeight(xi: number, density = 1): number {
  if (xi >= 1) return 0;
  const inner = 1 - xi * xi;
  return inner * inner * inner * (density + (1 - density) * inner);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function assertFinitePoint(point: Point, name: string): void {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new RangeError(`Liquify dab ${name} must be finite`);
  }
}

function assertFiniteNumber(value: number, name: string): void {
  if (!Number.isFinite(value)) throw new RangeError(`Liquify dab ${name} must be finite`);
}

function validateDab(dab: LiquifyDab): void {
  assertFinitePoint(dab.center, 'center');
  if (!Number.isFinite(dab.radius) || dab.radius <= 0 || dab.radius > LIQUIFY_MAX_RADIUS) {
    throw new RangeError(`Liquify dab radius must be in (0, ${LIQUIFY_MAX_RADIUS}]`);
  }
  if (dab.density !== undefined) assertFiniteNumber(dab.density, 'density');
  switch (dab.mode) {
    case 'push':
      assertFinitePoint(dab.previousCenter, 'previousCenter');
      assertFiniteNumber(dab.strength, 'strength');
      break;
    case 'twirl_cw':
    case 'twirl_ccw':
      assertFiniteNumber(dab.radians, 'radians');
      break;
    case 'freeze':
    case 'thaw':
      assertFiniteNumber(dab.strength, 'strength');
      break;
    default:
      assertFiniteNumber(dab.rate, 'rate');
  }
}

function validateBounds(bounds: LiquifyDabOptions['bounds']): void {
  if (!bounds) return;
  if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height) || bounds.width < 0 || bounds.height < 0) {
    throw new RangeError('Liquify bounds must be finite and non-negative');
  }
}

const CR_WEIGHTS_X = new Float64Array(4);
const CR_WEIGHTS_Y = new Float64Array(4);

function catmullRom(t: number, out: Float64Array): void {
  const t2 = t * t;
  const t3 = t2 * t;
  out[0] = -0.5 * t3 + t2 - 0.5 * t;
  out[1] = 1.5 * t3 - 2.5 * t2 + 1;
  out[2] = -1.5 * t3 + 2 * t2 + 0.5 * t;
  out[3] = 0.5 * t3 - 0.5 * t2;
}

type Kernel =
  | { kind: 'shift'; stepX: number; stepY: number }
  | { kind: 'twirl'; radians: number }
  | { kind: 'radial'; rate: number }
  | { kind: 'reconstruct'; rate: number }
  | { kind: 'smooth'; rate: number };

/**
 * Pixels read beyond the unclipped brush disk: 2 for the bicubic footprint, 1 for the Jacobian
 * stencil, 1 spare. Every kernel's lookup `x_mid` stays inside the disk (a twirl preserves the
 * radius; for push `xi + 0.38 * w < 1` and for pucker and bloat `xi * (1 + 0.35 * w) < 1` for
 * every `xi < 1`), so no extra reach is needed. A test pins this against the constants.
 */
const LIQUIFY_WINDOW_MARGIN = 4;

/**
 * Largest window side `runDab` can allocate for a radius, whatever the center's fraction:
 * `ceil(cx + r) - floor(cx - r) <= ceil(2r) + 1`, plus the margin on both sides and the inclusive
 * end. Depending only on the radius keeps the planned work independent of where the dab lands.
 */
function maxWindowSide(radius: number): number {
  return Math.ceil(2 * radius) + 2 * LIQUIFY_WINDOW_MARGIN + 2;
}

export type LiquifyPushPlan = {
  /** Substeps the push would run; `0` for a zero-length or zero-strength step. */
  substeps: number;
  /** Upper bound on window pixels read and written over all substeps. */
  workPixels: number;
};

/**
 * Planned work of a push dab, computed before any field access. The planned work ignores
 * `options.bounds`: substeps that miss the document skip their window, but the count is still
 * charged, so an off-canvas drag is bounded by the same rule as an on-canvas one.
 */
export function planLiquifyPush(dab: LiquifyDab & { mode: 'push' }): LiquifyPushPlan {
  const strength = clamp(dab.strength, 0, LIQUIFY_MAX_PUSH_STRENGTH);
  const length = Math.hypot(dab.center.x - dab.previousCenter.x, dab.center.y - dab.previousCenter.y) * strength;
  if (length === 0) return { substeps: 0, workPixels: 0 };
  const substeps = Math.max(1, Math.ceil(length / (LIQUIFY_PUSH_CFL * dab.radius)));
  const side = maxWindowSide(dab.radius);
  return { substeps, workPixels: substeps * side * side };
}

/**
 * Thrown by `applyLiquifyDab` when a push plans more than `LIQUIFY_MAX_PUSH_SUBSTEPS` substeps or
 * `LIQUIFY_MAX_PUSH_WORK_PIXELS` window pixels. Nothing is written: the check runs before the
 * first substep. Callers that accept such steps should split the segment into several dabs.
 */
export class LiquifyPushBudgetError extends RangeError {
  readonly plan: LiquifyPushPlan;

  constructor(plan: LiquifyPushPlan) {
    super(
      `Liquify push plans ${plan.substeps} substeps and ${plan.workPixels} window pixels; ` +
        `the limits are ${LIQUIFY_MAX_PUSH_SUBSTEPS} and ${LIQUIFY_MAX_PUSH_WORK_PIXELS}`
    );
    this.name = 'LiquifyPushBudgetError';
    this.plan = plan;
  }
}

function runDab(
  field: SparseDisplacementField,
  kernel: Kernel,
  centerX: number,
  centerY: number,
  radius: number,
  density: number,
  options: LiquifyDabOptions
): LiquifyDabResult {
  const result: LiquifyDabResult = { pixelsWritten: 0, damping: 1 };
  let bx0 = Math.floor(centerX - radius);
  let by0 = Math.floor(centerY - radius);
  let bx1 = Math.ceil(centerX + radius);
  let by1 = Math.ceil(centerY + radius);
  if (options.bounds) {
    bx0 = Math.max(bx0, 0);
    by0 = Math.max(by0, 0);
    bx1 = Math.min(bx1, options.bounds.width - 1);
    by1 = Math.min(by1, options.bounds.height - 1);
  }
  if (bx1 < bx0 || by1 < by0) return result;

  // The window is built from the unclipped disk: pixels outside the document are never written,
  // but lookups from inside it can land there and must read the real field, not a clamped edge.
  const margin = LIQUIFY_WINDOW_MARGIN;
  const wx0 = Math.floor(centerX - radius) - margin;
  const wy0 = Math.floor(centerY - radius) - margin;
  const ww = Math.ceil(centerX + radius) + margin - wx0 + 1;
  const wh = Math.ceil(centerY + radius) + margin - wy0 + 1;
  const src = field.readWindow(wx0, wy0, ww, wh);
  const cand = src.slice();
  const freeze = options.freeze;
  const bicubic = options.interpolation !== 'bilinear';
  // Radial rates keep their sign (pucker positive, bloat negative) but are capped in magnitude.
  const rateClamped =
    kernel.kind === 'radial'
      ? Math.sign(kernel.rate) * Math.min(Math.abs(kernel.rate), LIQUIFY_MAX_RADIAL_RATE)
      : kernel.kind === 'reconstruct' || kernel.kind === 'smooth'
        ? clamp(kernel.rate, 0, 1)
        : 0;

  const at = (ix: number, iy: number): number =>
    ((clamp(iy, wy0, wy0 + wh - 1) - wy0) * ww + (clamp(ix, wx0, wx0 + ww - 1) - wx0)) * 2;

  const sampleBilinear = (x: number, y: number): [number, number] => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const fx = x - xi;
    const fy = y - yi;
    const a = at(xi, yi);
    const b = at(xi + 1, yi);
    const c = at(xi, yi + 1);
    const d = at(xi + 1, yi + 1);
    return [
      (src[a] * (1 - fx) + src[b] * fx) * (1 - fy) + (src[c] * (1 - fx) + src[d] * fx) * fy,
      (src[a + 1] * (1 - fx) + src[b + 1] * fx) * (1 - fy) + (src[c + 1] * (1 - fx) + src[d + 1] * fx) * fy,
    ];
  };

  const sampleBicubic = (x: number, y: number): [number, number] => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    catmullRom(x - xi, CR_WEIGHTS_X);
    catmullRom(y - yi, CR_WEIGHTS_Y);
    let sumX = 0;
    let sumY = 0;
    for (let j = 0; j < 4; j++) {
      for (let i = 0; i < 4; i++) {
        const index = at(xi - 1 + i, yi - 1 + j);
        const weight = CR_WEIGHTS_X[i] * CR_WEIGHTS_Y[j];
        sumX += src[index] * weight;
        sumY += src[index + 1] * weight;
      }
    }
    return [sumX, sumY];
  };

  const GAUSS = [1, 4, 6, 4, 1];
  const gaussian5 = (ix: number, iy: number): [number, number] => {
    let sumX = 0;
    let sumY = 0;
    for (let j = -2; j <= 2; j++) {
      for (let i = -2; i <= 2; i++) {
        const index = at(ix + i, iy + j);
        const weight = GAUSS[i + 2] * GAUSS[j + 2];
        sumX += src[index] * weight;
        sumY += src[index + 1] * weight;
      }
    }
    return [sumX / 256, sumY / 256];
  };

  // Typed arrays, not per-pixel objects: a radius-800 dab touches about 2 million pixels.
  const disk = new Int32Array((bx1 - bx0 + 1) * (by1 - by0 + 1));
  let diskCount = 0;

  for (let iy = by0; iy <= by1; iy++) {
    for (let ix = bx0; ix <= bx1; ix++) {
      const dx = ix - centerX;
      const dy = iy - centerY;
      const xi = Math.hypot(dx, dy) / radius;
      if (xi >= 1) continue;
      const w = liquifyWeight(xi, density);
      if (w === 0) continue;
      const index = at(ix, iy);
      const frozen = freeze ? freeze.get(ix, iy) : 0;
      const free = 1 - frozen;
      let candX: number;
      let candY: number;

      if (kernel.kind === 'reconstruct') {
        const keep = 1 - free * rateClamped * w;
        candX = src[index] * keep;
        candY = src[index + 1] * keep;
      } else if (kernel.kind === 'smooth') {
        const [barX, barY] = gaussian5(ix, iy);
        const gain = free * rateClamped * w;
        candX = src[index] + gain * (barX - src[index]);
        candY = src[index + 1] + gain * (barY - src[index + 1]);
      } else {
        let betaX: number;
        let betaY: number;
        if (kernel.kind === 'shift') {
          betaX = -w * kernel.stepX;
          betaY = -w * kernel.stepY;
        } else if (kernel.kind === 'twirl') {
          const theta = kernel.radians * w;
          const cos = Math.cos(theta);
          const sin = Math.sin(theta);
          betaX = (cos - 1) * dx + sin * dy;
          betaY = -sin * dx + (cos - 1) * dy;
        } else {
          betaX = rateClamped * w * dx;
          betaY = rateClamped * w * dy;
        }
        const shiftX = free * betaX;
        const shiftY = free * betaY;
        if (shiftX === 0 && shiftY === 0) {
          candX = src[index];
          candY = src[index + 1];
        } else {
          const [sx, sy] = bicubic ? sampleBicubic(ix + shiftX, iy + shiftY) : sampleBilinear(ix + shiftX, iy + shiftY);
          candX = shiftX + sx;
          candY = shiftY + sy;
        }
      }
      cand[index] = candX;
      cand[index + 1] = candY;
      disk[diskCount++] = index;
    }
  }

  // Jacobian guard. The Jacobian of the lattice field must not fall below `min(epsilon, what it
  // already was)` anywhere the dab can influence (the disk dilated by one pixel, which is every
  // pixel whose central-difference stencil touches a written pixel). If the full candidate
  // violates that, bisect the largest blend `alpha` of `src -> candidate` that satisfies it;
  // `alpha = 0` always does, so the loop returns a valid field by construction.
  const stride2 = ww * 2;
  const stencil = new Int32Array(ww * wh);
  const floor = new Float64Array(ww * wh);
  let stencilCount = 0;
  for (let iy = wy0 + 1; iy < wy0 + wh - 1; iy++) {
    for (let ix = wx0 + 1; ix < wx0 + ww - 1; ix++) {
      if (Math.hypot(ix - centerX, iy - centerY) >= radius + 1.5) continue;
      // Writes are clipped to the document, so a stencil that crosses its edge would see a jump
      // that is not a fold; those pixels are outside the visible image and are not guarded.
      if (
        options.bounds &&
        (ix - 1 < 0 || iy - 1 < 0 || ix + 1 >= options.bounds.width || iy + 1 >= options.bounds.height)
      ) {
        continue;
      }
      const center = at(ix, iy);
      stencil[stencilCount] = center;
      floor[stencilCount] = Math.min(LIQUIFY_JACOBIAN_EPSILON, determinantAt(src, center, stride2));
      stencilCount++;
    }
  }

  const trial = src.slice();
  const fill = (alpha: number): void => {
    for (let k = 0; k < diskCount; k++) {
      const index = disk[k];
      let valueX = src[index] + alpha * (cand[index] - src[index]);
      let valueY = src[index + 1] + alpha * (cand[index + 1] - src[index + 1]);
      // alpha = 0 must return the input exactly, so the snap-to-zero is skipped there.
      if (kernel.kind === 'reconstruct' && alpha > 0 && Math.hypot(valueX, valueY) < LIQUIFY_SNAP_EPSILON) {
        valueX = 0;
        valueY = 0;
      }
      trial[index] = valueX;
      trial[index + 1] = valueY;
    }
  };
  const holds = (): boolean => {
    for (let k = 0; k < stencilCount; k++) {
      if (determinantAt(trial, stencil[k], stride2) < floor[k]) return false;
    }
    return true;
  };

  let alpha = 1;
  fill(1);
  if (!holds()) {
    let lo = 0;
    let hi = 1;
    for (let iteration = 0; iteration < LIQUIFY_GUARD_ITERATIONS; iteration++) {
      const mid = (lo + hi) / 2;
      fill(mid);
      if (holds()) lo = mid;
      else hi = mid;
    }
    alpha = lo;
    fill(alpha);
  }
  result.damping = alpha;
  result.pixelsWritten = diskCount;

  field.writeWindow(trial, wx0, wy0, ww, bx0, by0, bx1 - bx0 + 1, by1 - by0 + 1);
  return result;
}

function paintFreeze(dab: LiquifyDab & { mode: 'freeze' | 'thaw' }, options: LiquifyDabOptions) {
  const mask = options.freeze;
  if (!mask) throw new Error('A FreezeMask is required for freeze and thaw dabs');
  const density = dab.density ?? 1;
  const strength = clamp(dab.strength, 0, 1);
  const sign = dab.mode === 'freeze' ? 1 : -1;
  const x0 = Math.floor(dab.center.x - dab.radius);
  const x1 = Math.ceil(dab.center.x + dab.radius);
  const y0 = Math.floor(dab.center.y - dab.radius);
  const y1 = Math.ceil(dab.center.y + dab.radius);
  let written = 0;
  for (let iy = y0; iy <= y1; iy++) {
    for (let ix = x0; ix <= x1; ix++) {
      if (options.bounds && (ix < 0 || iy < 0 || ix >= options.bounds.width || iy >= options.bounds.height)) {
        continue;
      }
      const w = liquifyWeight(Math.hypot(ix - dab.center.x, iy - dab.center.y) / dab.radius, density);
      if (w === 0) continue;
      mask.adjust(ix, iy, sign * strength * w);
      written++;
    }
  }
  return written;
}

/**
 * Applies one dab. Push splits into `ceil(|step| * strength / (0.38 * radius))` substeps whose
 * centers walk from the previous center to the current one, so a long flick drags content along
 * with the brush instead of saturating near the rim; for a single substep this is exactly the
 * current center. A push whose plan (`planLiquifyPush`) exceeds `LIQUIFY_MAX_PUSH_SUBSTEPS` or
 * `LIQUIFY_MAX_PUSH_WORK_PIXELS` throws `LiquifyPushBudgetError` before touching the field; the
 * substep length is never enlarged to fit the budget.
 */
export function applyLiquifyDab(
  field: SparseDisplacementField,
  dab: LiquifyDab,
  options: LiquifyDabOptions = {}
): LiquifyDabResult {
  validateDab(dab);
  validateBounds(options.bounds);
  const density = clamp(dab.density ?? 1, 0, 1);
  const { x: cx, y: cy } = dab.center;

  switch (dab.mode) {
    case 'freeze':
    case 'thaw':
      return { pixelsWritten: paintFreeze(dab, options), damping: 1 };
    case 'push': {
      const plan = planLiquifyPush(dab);
      if (plan.substeps === 0) return { pixelsWritten: 0, damping: 1 };
      // `!(x <= max)` also rejects an infinite plan (a step whose length overflows).
      if (!(plan.substeps <= LIQUIFY_MAX_PUSH_SUBSTEPS) || !(plan.workPixels <= LIQUIFY_MAX_PUSH_WORK_PIXELS)) {
        throw new LiquifyPushBudgetError(plan);
      }
      const strength = clamp(dab.strength, 0, LIQUIFY_MAX_PUSH_STRENGTH);
      const stepX = cx - dab.previousCenter.x;
      const stepY = cy - dab.previousCenter.y;
      const { substeps } = plan;
      const total: LiquifyDabResult = { pixelsWritten: 0, damping: 1 };
      for (let j = 0; j < substeps; j++) {
        const t = (j + 1) / substeps;
        const part = runDab(
          field,
          { kind: 'shift', stepX: (strength * stepX) / substeps, stepY: (strength * stepY) / substeps },
          dab.previousCenter.x + stepX * t,
          dab.previousCenter.y + stepY * t,
          dab.radius,
          density,
          options
        );
        total.pixelsWritten += part.pixelsWritten;
        total.damping = Math.min(total.damping, part.damping);
      }
      return total;
    }
    case 'twirl_cw':
    case 'twirl_ccw': {
      const radians = Math.abs(dab.radians) * (dab.mode === 'twirl_cw' ? 1 : -1);
      return runDab(field, { kind: 'twirl', radians }, cx, cy, dab.radius, density, options);
    }
    case 'pucker':
      // Pulls content inward, so the backward lookup reaches outward: beta = +eta * w * r.
      return runDab(field, { kind: 'radial', rate: Math.abs(dab.rate) }, cx, cy, dab.radius, density, options);
    case 'bloat':
      // Pushes content outward, so the backward lookup reaches inward: beta = -eta * w * r.
      return runDab(field, { kind: 'radial', rate: -Math.abs(dab.rate) }, cx, cy, dab.radius, density, options);
    case 'reconstruct':
      return runDab(field, { kind: 'reconstruct', rate: dab.rate }, cx, cy, dab.radius, density, options);
    case 'smooth':
      return runDab(field, { kind: 'smooth', rate: dab.rate }, cx, cy, dab.radius, density, options);
  }
}

/** `det(I + grad U)` at a lattice site by central differences. */
export function jacobianDeterminant(field: SparseDisplacementField, ix: number, iy: number): number {
  const window = field.readWindow(ix - 1, iy - 1, 3, 3);
  const at = (i: number, j: number): number => ((j + 1) * 3 + (i + 1)) * 2;
  const dUxDx = (window[at(1, 0)] - window[at(-1, 0)]) / 2;
  const dUyDx = (window[at(1, 0) + 1] - window[at(-1, 0) + 1]) / 2;
  const dUxDy = (window[at(0, 1)] - window[at(0, -1)]) / 2;
  const dUyDy = (window[at(0, 1) + 1] - window[at(0, -1) + 1]) / 2;
  return (1 + dUxDx) * (1 + dUyDy) - dUxDy * dUyDx;
}

/** Smallest `det(I + grad U)` over `[x0, x0 + width) x [y0, y0 + height)`. */
export function minJacobianDeterminant(
  field: SparseDisplacementField,
  x0: number,
  y0: number,
  width: number,
  height: number
): number {
  const window = field.readWindow(x0 - 1, y0 - 1, width + 2, height + 2);
  const stride = width + 2;
  let min = Infinity;
  for (let j = 1; j <= height; j++) {
    for (let i = 1; i <= width; i++) {
      const right = (j * stride + i + 1) * 2;
      const left = (j * stride + i - 1) * 2;
      const down = ((j + 1) * stride + i) * 2;
      const up = ((j - 1) * stride + i) * 2;
      const det =
        (1 + (window[right] - window[left]) / 2) * (1 + (window[down + 1] - window[up + 1]) / 2) -
        ((window[down] - window[up]) / 2) * ((window[right + 1] - window[left + 1]) / 2);
      if (det < min) min = det;
    }
  }
  return min;
}
