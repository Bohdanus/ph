/**
 * Liquify displacement-field contract and dependency-free reference prototype (PEWORK-188, PH-33-S01).
 *
 * Nothing in the app imports this module. It is the executable half of `docs/LIQUIFY-FIELD.md`, which
 * holds the contract, the evidence ledger and the open questions; read that first. Pure functions over
 * typed arrays: no DOM, no canvas, no randomness, no clock.
 *
 * THE FIELD. A `LiquifyField` is a BACKWARD displacement field over a `width x height` pixel grid. For
 * the destination pixel whose centre is `p = (x + 0.5, y + 0.5)`, the content shown at `p` is the
 * content of the ORIGINAL source at `M(p) = p + D(p)`. `D` is stored as interleaved Float32 `(dx, dy)`,
 * 8 bytes per pixel, so the zero field is the identity and a field never needs to be inverted just to
 * render it. The field is only defined on the canvas: outside `[0, width] x [0, height]` it reads as
 * zero, and a source position outside the canvas is transparent.
 *
 * ONE-GENERATION RESAMPLING. Every brush dab is folded INTO the field by composition,
 * `D'(p) = d(p) + D(p + d(p))` (the new dab `d` is applied after the existing field `D`), instead of
 * resampling the pixels. The pixels are sampled exactly once, from the untouched source, when the field
 * is finally applied (`warpWithField`). Resampling after every dab would blur the image a little more
 * each time (bilinear resampling is a low-pass filter); composing displacements loses nothing but the
 * bilinear interpolation of the field itself, which is smooth by construction.
 *
 * CONVENTIONS. Coordinates are continuous with pixel centres at half integers, the same convention as
 * `homography-resample.ts` and `clone-resample.ts`; the bilinear sampler here applies the same
 * rule as `homography-resample.ts` (in-range test against `[0, size]`, then clamp to texel centres), so
 * a translation field reproduces `resampleThroughHomography` exactly. Y points down, so a positive
 * twirl angle is clockwise on screen.
 *
 * MEMORY. `MAX_LIQUIFY_FIELD_PIXELS` bounds the dense field (128 MiB at the cap). A dab allocates a
 * scratch buffer of at most `min(field area, (2 * radius + 1)^2) * 16` bytes, always clipped to the
 * field. A dirty rectangle records where the field can be non-zero, so applying and composing cost
 * is proportional to the edited area, not the canvas. Sparse tiles are a recommendation in the doc,
 * not implemented here.
 *
 * COST. The sampling and arithmetic work of `composeDisplacement`, `invertDisplacement`, `analyzeFoldover`
 * and `warpWithField` is bound by the dirty area, but time and memory are not: `composeDisplacement`
 * starts with a full-canvas Float32 copy of `earlier`, `invertDisplacement` allocates a full-canvas
 * result, and `warpWithField` copies the whole source buffer. Measured for a 17 x 17 dirty area, compose
 * took about 0.7 ms at 1024 x 1024 and 13 ms at 4096 x 4096 (it grows with the canvas, not the edit).
 *
 * PRECISION. Dabs are evaluated in float64 and stored once into Float32, so each dab adds at most about
 * `6e-8 * |D|` of rounding per component (a 100 px displacement is stored to about `6e-6` px). Float32
 * has no hidden state, so the same sequence of calls on the same inputs gives the same bytes.
 */
import type { Point } from '../contexts/general-types.ts';
import { ClonePyramid, cloneFootprint, sampleCloneSource } from './clone-resample.ts';
import { applyHomography, type Homography } from './homography.ts';

/** Number of Float32 values per pixel in `LiquifyField.data`: `dx`, `dy`. */
export const LIQUIFY_FIELD_CHANNELS = 2;
/** Dense-field cap: 4096 x 4096 pixels, 128 MiB of Float32. A larger canvas needs the sparse design. */
export const MAX_LIQUIFY_FIELD_PIXELS = 4096 * 4096;
/**
 * Displacement written for pixels a homography cannot map (degenerate denominator). It points far
 * outside any supported canvas, so those pixels render transparent.
 */
export const LIQUIFY_OUTSIDE_DISPLACEMENT = 1e9;
/**
 * Default foldover floor on the local Jacobian determinant of `M = id + D`. HYPOTHESIS from the ticket
 * (PEWORK-188), not a measured or Adobe-sourced value; see the open questions in the doc.
 */
export const DEFAULT_FOLDOVER_MIN_DETERMINANT = 0.08;
/** Largest edge hardness accepted; `hardness = 1` would make the falloff a step and tear the field. */
export const MAX_LIQUIFY_HARDNESS = 0.99;
/** Largest accepted dab radius in pixels (a few times the longest canvas side the field cap allows). */
export const MAX_LIQUIFY_DAB_RADIUS = 65536;
/** Largest accepted `|delta.x|` / `|delta.y|` of one push dab, in pixels (keeps Float32 storage finite). */
export const MAX_LIQUIFY_DAB_DELTA = 65536;
/** Largest accepted twirl `|angle|` in radians (about 1600 turns). */
export const MAX_LIQUIFY_TWIRL_ANGLE = 10000;
/** Largest number of dabs one `pushStroke` may emit; longer or finer strokes throw `RangeError`. */
export const MAX_LIQUIFY_STROKE_DABS = 4096;
/**
 * Most pixels one `pushStroke` may visit, summed over the clipped rectangles of its dabs (`2^28`). A stroke with the
 * default spacing across the diagonal of a 4096 x 4096 field needs about half of it at the worst radius;
 * a fine spacing with a huge brush, which could visit `4096 * 4096 * 4096` pixels, throws `RangeError`.
 */
export const MAX_LIQUIFY_STROKE_PIXELS = 2 ** 28;

/** Half-open pixel rectangle: `x0 <= x < x1`, `y0 <= y < y1`. */
export type LiquifyRect = { x0: number; y0: number; x1: number; y1: number };

export type LiquifyField = {
  readonly width: number;
  readonly height: number;
  /** Interleaved `dx, dy` at `(y * width + x) * 2`. Pixel `(x, y)` is centred at `(x + 0.5, y + 0.5)`. */
  readonly data: Float32Array;
  /**
   * Bounding rectangle of every entry that may be non-zero, or null when the field is the identity.
   * Every function here maintains it. Code that writes `data` directly must call `markFieldDirty`.
   */
  dirty: LiquifyRect | null;
};

/** Anything shaped like `ImageData`: straight-alpha RGBA, 8 bits per channel. */
export type RasterLike = { readonly data: Uint8ClampedArray; readonly width: number; readonly height: number };

export type LiquifyFalloffKind = 'smooth' | 'linear';

export type LiquifyFalloffOptions = {
  /** `smooth` (default) is a smoothstep of the normalised distance to the edge; `linear` is a cone. */
  falloff?: LiquifyFalloffKind;
  /** `0..MAX_LIQUIFY_HARDNESS` (default 0). Fraction of the radius that keeps full weight. */
  hardness?: number;
};

export type LiquifyDabOptions = LiquifyFalloffOptions & {
  /** Brush centre in continuous canvas coordinates (a pixel centre is `x + 0.5`). */
  center: Point;
  /** Brush radius in pixels, finite and greater than zero. */
  radius: number;
  /** `0..1` (default 1; clamped). Scales the dab; see each operation. */
  strength?: number;
  /**
   * Freeze mask, one byte per pixel (`width * height`), 0 = thawed, 255 = fully frozen. A frozen pixel
   * keeps its previous displacement. This is a design choice of the prototype, see the doc.
   */
  freeze?: Uint8Array;
};

function assertHardness(hardness: number | undefined): void {
  if (hardness !== undefined && Number.isNaN(hardness)) throw new RangeError('liquify: dab hardness is NaN');
}

function assertDimension(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1)
    throw new RangeError(`liquify: ${name} ${value} is not a positive integer`);
}

/** Bytes of Float32 displacement storage for a dense `width x height` field. */
export function liquifyFieldBytes(width: number, height: number): number {
  return width * height * LIQUIFY_FIELD_CHANNELS * Float32Array.BYTES_PER_ELEMENT;
}

/**
 * A zero (identity) field. Throws `RangeError` for non-integer, non-positive or over-cap sizes. `maxPixels` can only
 * lower the `MAX_LIQUIFY_FIELD_PIXELS` cap.
 */
export function createLiquifyField(
  width: number,
  height: number,
  maxPixels: number = MAX_LIQUIFY_FIELD_PIXELS
): LiquifyField {
  assertDimension('width', width);
  assertDimension('height', height);
  const cap = Math.min(MAX_LIQUIFY_FIELD_PIXELS, maxPixels);
  if (!(width * height <= cap)) {
    throw new RangeError(`liquify: ${width}x${height} exceeds the ${cap} pixel field cap`);
  }
  return { width, height, data: new Float32Array(width * height * LIQUIFY_FIELD_CHANNELS), dirty: null };
}

export function cloneLiquifyField(field: LiquifyField): LiquifyField {
  return {
    width: field.width,
    height: field.height,
    data: new Float32Array(field.data),
    dirty: field.dirty ? { ...field.dirty } : null,
  };
}

function unionRect(a: LiquifyRect | null, b: LiquifyRect | null): LiquifyRect | null {
  if (!a) return b ? { ...b } : null;
  if (!b) return { ...a };
  return { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
}

function clipRect(field: LiquifyField, rect: LiquifyRect): LiquifyRect | null {
  const x0 = Math.max(0, Math.floor(rect.x0));
  const y0 = Math.max(0, Math.floor(rect.y0));
  const x1 = Math.min(field.width, Math.ceil(rect.x1));
  const y1 = Math.min(field.height, Math.ceil(rect.y1));
  return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
}

/** Extend the dirty rectangle over `rect` (clipped to the field). Call after writing `data` directly. */
export function markFieldDirty(field: LiquifyField, rect?: LiquifyRect): void {
  const clipped = clipRect(field, rect ?? { x0: 0, y0: 0, x1: field.width, y1: field.height });
  if (clipped) field.dirty = unionRect(field.dirty, clipped);
}

/** True when every entry is exactly zero (a full scan; does not trust `dirty`). */
export function isIdentityField(field: LiquifyField): boolean {
  const { data } = field;
  for (let i = 0; i < data.length; i++) if (data[i] !== 0) return false;
  return true;
}

function clampToTexelCenters(coordinate: number, extent: number): number {
  return Math.min(Math.max(coordinate, 0.5), extent - 0.5);
}

/**
 * Bilinear read of the displacement at continuous position `(x, y)` into `out[0..1]`. Returns true
 * when the position is inside the canvas; outside it `out` is zero and the result is false.
 */
export function sampleDisplacement(field: LiquifyField, x: number, y: number, out: Float64Array | number[]): boolean {
  const { width, height, data } = field;
  if (!(x >= 0 && x <= width && y >= 0 && y <= height)) {
    out[0] = 0;
    out[1] = 0;
    return false;
  }
  const u = clampToTexelCenters(x, width);
  const v = clampToTexelCenters(y, height);
  const left = Math.min(Math.floor(u - 0.5), width - 1);
  const top = Math.min(Math.floor(v - 0.5), height - 1);
  const right = Math.min(left + 1, width - 1);
  const bottom = Math.min(top + 1, height - 1);
  const wr = u - 0.5 - left;
  const wb = v - 0.5 - top;
  const wl = 1 - wr;
  const wt = 1 - wb;
  const tl = (top * width + left) * 2;
  const tr = (top * width + right) * 2;
  const bl = (bottom * width + left) * 2;
  const br = (bottom * width + right) * 2;
  out[0] = data[tl]! * wl * wt + data[tr]! * wr * wt + data[bl]! * wl * wb + data[br]! * wr * wb;
  out[1] = data[tl + 1]! * wl * wt + data[tr + 1]! * wr * wt + data[bl + 1]! * wl * wb + data[br + 1]! * wr * wb;
  return true;
}

/** Build a field from `fn(x, y, out)`, called with pixel-centre coordinates and writing `out[0..1]`. */
export function liquifyFieldFromFunction(
  width: number,
  height: number,
  fn: (x: number, y: number, out: Float64Array) => void
): LiquifyField {
  const field = createLiquifyField(width, height);
  const out = new Float64Array(2);
  let x0 = width;
  let y0 = height;
  let x1 = 0;
  let y1 = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      out[0] = 0;
      out[1] = 0;
      fn(x + 0.5, y + 0.5, out);
      const i = (y * width + x) * 2;
      field.data[i] = out[0]!;
      field.data[i + 1] = out[1]!;
      if (field.data[i] !== 0 || field.data[i + 1] !== 0) {
        if (x < x0) x0 = x;
        if (x >= x1) x1 = x + 1;
        if (y < y0) y0 = y;
        if (y >= y1) y1 = y + 1;
      }
    }
  }
  field.dirty = x1 > x0 ? { x0, y0, x1, y1 } : null;
  return field;
}

/**
 * The field of a destination-to-source homography (the `inverse` argument of
 * `resampleThroughHomography`): `D(p) = H(p) - p`. Pixels the homography cannot map get
 * `LIQUIFY_OUTSIDE_DISPLACEMENT`. This is how a layer transform joins the same composition algebra.
 */
export function fieldFromHomography(width: number, height: number, inverse: Homography): LiquifyField {
  return liquifyFieldFromFunction(width, height, (x, y, out) => {
    const mapped = applyHomography(inverse, { x, y });
    if (!mapped) {
      out[0] = LIQUIFY_OUTSIDE_DISPLACEMENT;
      out[1] = LIQUIFY_OUTSIDE_DISPLACEMENT;
      return;
    }
    out[0] = mapped.x - x;
    out[1] = mapped.y - y;
  });
}

/**
 * Brush weight for normalised distance `t = r / radius`: 1 at the centre, 0 at and beyond the edge
 * (and for NaN `t`). Non-increasing in `t`. A NaN `hardness` throws `RangeError` (it would make every
 * weight NaN); any other `hardness` is clamped to `0..MAX_LIQUIFY_HARDNESS`.
 */
export function falloffWeight(t: number, options: LiquifyFalloffOptions = {}): number {
  assertHardness(options.hardness);
  if (!(t < 1)) return 0;
  const distance = Math.max(0, t);
  const hardness = Math.min(MAX_LIQUIFY_HARDNESS, Math.max(0, options.hardness ?? 0));
  const u = Math.min(1, (1 - distance) / (1 - hardness));
  return options.falloff === 'linear' ? u : u * u * (3 - 2 * u);
}

type PreparedDab = {
  cx: number;
  cy: number;
  radius: number;
  strength: number;
  rect: LiquifyRect;
  falloff: LiquifyFalloffOptions;
  freeze: Uint8Array | undefined;
};

function prepareDab(field: LiquifyField, options: LiquifyDabOptions): PreparedDab | null {
  const { center, radius } = options;
  if (!Number.isFinite(center.x) || !Number.isFinite(center.y))
    throw new RangeError('liquify: dab centre is not finite');
  if (!Number.isFinite(radius) || !(radius > 0)) throw new RangeError(`liquify: dab radius ${radius} must be > 0`);
  if (radius > MAX_LIQUIFY_DAB_RADIUS) {
    throw new RangeError(`liquify: dab radius ${radius} exceeds ${MAX_LIQUIFY_DAB_RADIUS}`);
  }
  const requested = options.strength ?? 1;
  if (Number.isNaN(requested)) throw new RangeError('liquify: dab strength is NaN');
  assertHardness(options.hardness);
  if (options.freeze && options.freeze.length !== field.width * field.height) {
    throw new RangeError(
      `liquify: freeze mask has ${options.freeze.length} bytes, expected ${field.width * field.height}`
    );
  }
  // Pixel centres x + 0.5 within [cx - r, cx + r].
  const x0 = Math.max(0, Math.ceil(center.x - radius - 0.5));
  const x1 = Math.min(field.width, Math.floor(center.x + radius - 0.5) + 1);
  const y0 = Math.max(0, Math.ceil(center.y - radius - 0.5));
  const y1 = Math.min(field.height, Math.floor(center.y + radius - 0.5) + 1);
  if (x1 <= x0 || y1 <= y0) return null;
  return {
    cx: center.x,
    cy: center.y,
    radius,
    strength: Math.min(1, Math.max(0, requested)),
    rect: { x0, y0, x1, y1 },
    falloff: { falloff: options.falloff, hardness: options.hardness },
    freeze: options.freeze,
  };
}

/** Writes the dab's backward displacement `d` at offset `(vx, vy)` from the centre, with brush weight `weight`. */
type DabKernel = (vx: number, vy: number, weight: number, out: Float64Array) => void;

/** Fold a dab into the field by composition: `D'(p) = d(p) + D(p + d(p))`, reading the pre-dab field. */
function composeDab(field: LiquifyField, options: LiquifyDabOptions, kernel: DabKernel): void {
  const dab = prepareDab(field, options);
  if (!dab) return;
  const { width, data } = field;
  const { x0, y0, x1, y1 } = dab.rect;
  const rectWidth = x1 - x0;
  const scratch = new Float64Array(rectWidth * (y1 - y0) * 2);
  const d = new Float64Array(2);
  const previous = new Float64Array(2);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const fieldIndex = (y * width + x) * 2;
      const s = ((y - y0) * rectWidth + (x - x0)) * 2;
      const px = x + 0.5;
      const py = y + 0.5;
      const vx = px - dab.cx;
      const vy = py - dab.cy;
      const weight = falloffWeight(Math.hypot(vx, vy) / dab.radius, dab.falloff);
      let nextX = data[fieldIndex]!;
      let nextY = data[fieldIndex + 1]!;
      if (weight > 0) {
        d[0] = 0;
        d[1] = 0;
        kernel(vx, vy, weight, d);
        if (d[0] !== 0 || d[1] !== 0) {
          sampleDisplacement(field, px + d[0]!, py + d[1]!, previous);
          const frozen = dab.freeze ? dab.freeze[y * width + x]! / 255 : 0;
          const composedX = d[0]! + previous[0]!;
          const composedY = d[1]! + previous[1]!;
          nextX = nextX + (composedX - nextX) * (1 - frozen);
          nextY = nextY + (composedY - nextY) * (1 - frozen);
        }
      }
      scratch[s] = nextX;
      scratch[s + 1] = nextY;
    }
  }
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const s = ((y - y0) * rectWidth + (x - x0)) * 2;
      const i = (y * width + x) * 2;
      data[i] = scratch[s]!;
      data[i + 1] = scratch[s + 1]!;
    }
  }
  field.dirty = unionRect(field.dirty, dab.rect);
}

export type PushDabOptions = LiquifyDabOptions & {
  /** Drag vector of this step in pixels; content under the brush moves along it. */
  delta: Point;
};

/**
 * Push / Forward Warp. Content under the brush moves by `delta * strength * weight`. Backward form:
 * `d(p) = -delta * strength * weight(|p - center| / radius)`, with the brush in destination space.
 * At the centre the content that was `delta * strength` behind it arrives exactly. This is the usual
 * small-step approximation of the exact inverse of a forward push; feed it small steps (`pushStroke`).
 */
export function pushDab(field: LiquifyField, options: PushDabOptions): void {
  const { delta } = options;
  if (!Number.isFinite(delta.x) || !Number.isFinite(delta.y)) throw new RangeError('liquify: push delta is not finite');
  if (Math.abs(delta.x) > MAX_LIQUIFY_DAB_DELTA || Math.abs(delta.y) > MAX_LIQUIFY_DAB_DELTA) {
    throw new RangeError(`liquify: push delta (${delta.x}, ${delta.y}) exceeds ${MAX_LIQUIFY_DAB_DELTA} pixels`);
  }
  const strength = Math.min(1, Math.max(0, options.strength ?? 1));
  composeDab(field, options, (_vx, _vy, weight, out) => {
    out[0] = -delta.x * strength * weight;
    out[1] = -delta.y * strength * weight;
  });
}

export type PushStrokeOptions = LiquifyFalloffOptions &
  Pick<LiquifyDabOptions, 'radius' | 'strength' | 'freeze'> & {
    /** Dab spacing as a fraction of the radius, clamped to `0.01..1` (default 0.25). */
    spacing?: number;
    /** Lowers the `MAX_LIQUIFY_STROKE_PIXELS` limit; it cannot raise it. */
    maxWorkPixels?: number;
  };

/** Push along the segment `from -> to` as equal steps of at most `spacing * radius`, each centred at its end. */
export function pushStroke(field: LiquifyField, from: Point, to: Point, options: PushStrokeOptions): void {
  const requestedSpacing = options.spacing ?? 0.25;
  if (Number.isNaN(requestedSpacing)) throw new RangeError('liquify: stroke spacing is NaN');
  const spacing = Math.min(1, Math.max(0.01, requestedSpacing));
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  if (!Number.isFinite(length)) throw new RangeError('liquify: stroke endpoints are not finite');
  if (!Number.isFinite(options.radius) || !(options.radius > 0)) {
    throw new RangeError(`liquify: dab radius ${options.radius} must be > 0`);
  }
  const rawSteps = Math.max(1, Math.ceil(length / (spacing * options.radius)));
  if (!(rawSteps <= MAX_LIQUIFY_STROKE_DABS)) {
    throw new RangeError(`liquify: stroke needs ${rawSteps} dabs, more than ${MAX_LIQUIFY_STROKE_DABS}`);
  }
  const steps = rawSteps;
  const stepX = (to.x - from.x) / steps;
  const stepY = (to.y - from.y) / steps;
  const centerAt = (i: number): Point => ({ x: from.x + stepX * i, y: from.y + stepY * i });
  const maxPixels = Math.min(MAX_LIQUIFY_STROKE_PIXELS, options.maxWorkPixels ?? MAX_LIQUIFY_STROKE_PIXELS);
  let pixels = 0;
  for (let i = 1; i <= steps; i++) {
    const rect = prepareDab(field, { ...options, center: centerAt(i) })?.rect;
    if (rect) pixels += (rect.x1 - rect.x0) * (rect.y1 - rect.y0);
    if (!(pixels <= maxPixels)) {
      throw new RangeError(`liquify: stroke visits more than ${maxPixels} pixels`);
    }
  }
  for (let i = 1; i <= steps; i++) {
    pushDab(field, {
      ...options,
      center: centerAt(i),
      delta: { x: stepX, y: stepY },
    });
  }
}

export type TwirlDabOptions = LiquifyDabOptions & {
  /** Content rotation at the centre in radians; positive is clockwise on screen (y down). */
  angle: number;
};

/**
 * Twirl. Content at distance `r` rotates about the centre by `angle * strength * weight(r / radius)`.
 * Backward form: `M(p) = center + Rot(-theta(r)) (p - center)`. Rotation keeps `r`, so the radius of
 * every point is preserved exactly (up to Float32 storage) and the exact inverse is the same dab with
 * `-angle`.
 */
export function twirlDab(field: LiquifyField, options: TwirlDabOptions): void {
  if (!Number.isFinite(options.angle)) throw new RangeError('liquify: twirl angle is not finite');
  if (Math.abs(options.angle) > MAX_LIQUIFY_TWIRL_ANGLE) {
    throw new RangeError(`liquify: twirl angle ${options.angle} exceeds ${MAX_LIQUIFY_TWIRL_ANGLE} radians`);
  }
  const strength = Math.min(1, Math.max(0, options.strength ?? 1));
  composeDab(field, options, (vx, vy, weight, out) => {
    const theta = options.angle * strength * weight;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    out[0] = cos * vx + sin * vy - vx;
    out[1] = -sin * vx + cos * vy - vy;
  });
}

/**
 * Bloat. Content moves away from the centre: backward `M(p) = center + (1 - k) (p - center)` with
 * `k = strength * weight`, a magnification of `1 / (1 - k)` at the centre. `strength < 1` keeps the
 * radial derivative positive for both falloff kinds at hardness 0, so a single dab never reverses
 * orientation. At strength 1 the radial derivative is 0 at the centre, and the default foldover floor
 * (`DEFAULT_FOLDOVER_MIN_DETERMINANT`) already flags cells from about strength 0.9 up (radius 24 on a
 * 64 x 64 field: strength 0.6 is clean, 0.9 flags 80 cells with smooth falloff, 1 flags 120).
 */
export function bloatDab(field: LiquifyField, options: LiquifyDabOptions): void {
  const strength = Math.min(1, Math.max(0, options.strength ?? 1));
  composeDab(field, options, (vx, vy, weight, out) => {
    const k = Math.min(strength * weight, 1);
    out[0] = -k * vx;
    out[1] = -k * vy;
  });
}

/**
 * Pucker. Content moves toward the centre: backward `M(p) = center + (1 + k) (p - center)` with
 * `k = strength * weight`, a minification of `1 / (1 + k)` at the centre.
 */
export function puckerDab(field: LiquifyField, options: LiquifyDabOptions): void {
  const strength = Math.min(1, Math.max(0, options.strength ?? 1));
  composeDab(field, options, (vx, vy, weight, out) => {
    const k = strength * weight;
    out[0] = k * vx;
    out[1] = k * vy;
  });
}

/**
 * Reconstruct (revert flavour). Pulls the stored displacement toward zero: `D' = D * (1 - strength *
 * weight)`. Not a composition, since there is no new geometry to apply. Other Adobe reconstruct modes
 * (Rigid, Stiff, Smooth, Loose) are not modelled; see the open questions.
 */
export function reconstructDab(field: LiquifyField, options: LiquifyDabOptions): void {
  const dab = prepareDab(field, options);
  if (!dab) return;
  const { width, data } = field;
  for (let y = dab.rect.y0; y < dab.rect.y1; y++) {
    for (let x = dab.rect.x0; x < dab.rect.x1; x++) {
      const weight = falloffWeight(Math.hypot(x + 0.5 - dab.cx, y + 0.5 - dab.cy) / dab.radius, dab.falloff);
      if (!(weight > 0)) continue;
      const frozen = dab.freeze ? dab.freeze[y * width + x]! / 255 : 0;
      const keep = 1 - dab.strength * weight * (1 - frozen);
      const i = (y * width + x) * 2;
      data[i] = data[i]! * keep;
      data[i + 1] = data[i + 1]! * keep;
    }
  }
  // The dirty rectangle only ever grows: shrinking it would need a rescan.
}

/**
 * Compose two fields into one: `result(p) = later(p) + earlier(p + later(p))`. Applying `result` to
 * the source equals applying `earlier`, then `later` to that output, except that the intermediate
 * image is never rasterised (the source is sampled once). Where `p + later(p)` leaves the canvas the
 * earlier field reads as zero and the source position is outside the canvas (transparent) either way.
 * Both fields must have the same size. The sampling work is proportional to the dirty area of `later`,
 * but the result starts as a full-canvas copy of `earlier`, so time and memory still grow with the canvas.
 */
export function composeDisplacement(earlier: LiquifyField, later: LiquifyField): LiquifyField {
  if (earlier.width !== later.width || earlier.height !== later.height) {
    throw new RangeError(
      `liquify: cannot compose ${earlier.width}x${earlier.height} with ${later.width}x${later.height}`
    );
  }
  const result = cloneLiquifyField(earlier);
  if (!later.dirty) return result;
  const rect = clipRect(later, later.dirty);
  if (!rect) return result;
  const previous = new Float64Array(2);
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      const i = (y * later.width + x) * 2;
      const dx = later.data[i]!;
      const dy = later.data[i + 1]!;
      if (dx === 0 && dy === 0) continue;
      sampleDisplacement(earlier, x + 0.5 + dx, y + 0.5 + dy, previous);
      result.data[i] = dx + previous[0]!;
      result.data[i + 1] = dy + previous[1]!;
    }
  }
  result.dirty = unionRect(earlier.dirty, later.dirty);
  return result;
}

export type InvertDisplacementOptions = {
  /** Fixed-point iterations per pixel, at least 1 (default 48). */
  maxIterations?: number;
  /** Stop a pixel when the update is below this many pixels (default 1e-5). */
  tolerance?: number;
};

export type InvertDisplacementResult = {
  field: LiquifyField;
  /** Largest iteration count any pixel used. */
  iterations: number;
  /** Largest `|F(p) + D(p + F(p))|` over the processed area, in pixels. */
  maxResidual: number;
  /** True when every pixel met `tolerance` before `maxIterations`. */
  converged: boolean;
};

/**
 * Numerical inverse of the backward map `M = id + D`: finds `F` with `M(p + F(p)) = p`, by the per
 * pixel fixed point `F <- -D(p + F)`. It converges where the Lipschitz constant of `D` is below 1
 * (the same condition that rules out foldover); otherwise `converged` is false and the residual says by
 * how much. `compose(D, F)` is then the zero field up to the reported residual. The inverse only
 * exists where `p + F(p)` stays on the canvas.
 */
export function invertDisplacement(
  field: LiquifyField,
  options: InvertDisplacementOptions = {}
): InvertDisplacementResult {
  const maxIterations = Math.max(1, Math.floor(options.maxIterations ?? 48));
  const tolerance = options.tolerance ?? 1e-5;
  const result = createLiquifyField(field.width, field.height);
  if (!field.dirty) return { field: result, iterations: 0, maxResidual: 0, converged: true };

  let reach = 0;
  const source = clipRect(field, field.dirty);
  if (!source) return { field: result, iterations: 0, maxResidual: 0, converged: true };
  for (let y = source.y0; y < source.y1; y++) {
    for (let x = source.x0; x < source.x1; x++) {
      const i = (y * field.width + x) * 2;
      if (!Number.isFinite(field.data[i]!) || !Number.isFinite(field.data[i + 1]!)) {
        throw new RangeError(`liquify: cannot invert a field with a non-finite displacement at (${x}, ${y})`);
      }
      reach = Math.max(reach, Math.abs(field.data[i]!), Math.abs(field.data[i + 1]!));
    }
  }
  // The inverse is non-zero only where p + F(p) lands in the dirty area, and |F| <= reach.
  const margin = Math.ceil(reach) + 1;
  const rect = clipRect(field, {
    x0: source.x0 - margin,
    y0: source.y0 - margin,
    x1: source.x1 + margin,
    y1: source.y1 + margin,
  });
  if (!rect) return { field: result, iterations: 0, maxResidual: 0, converged: true };

  const sample = new Float64Array(2);
  let iterations = 0;
  let maxResidual = 0;
  let converged = true;
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      let fx = 0;
      let fy = 0;
      let used = 0;
      let settled = false;
      while (used < maxIterations) {
        used++;
        sampleDisplacement(field, px + fx, py + fy, sample);
        const nx = -sample[0]!;
        const ny = -sample[1]!;
        const step = Math.hypot(nx - fx, ny - fy);
        fx = nx;
        fy = ny;
        if (step <= tolerance) {
          settled = true;
          break;
        }
      }
      if (!settled) converged = false;
      iterations = Math.max(iterations, used);
      const i = (y * field.width + x) * 2;
      result.data[i] = fx;
      result.data[i + 1] = fy;
      sampleDisplacement(field, px + result.data[i]!, py + result.data[i + 1]!, sample);
      maxResidual = Math.max(maxResidual, Math.hypot(result.data[i]! + sample[0]!, result.data[i + 1]! + sample[1]!));
    }
  }
  result.dirty = rect;
  return { field: result, iterations, maxResidual, converged };
}

export type FoldoverOptions = {
  /** Cells whose determinant is below this count as folded (default `DEFAULT_FOLDOVER_MIN_DETERMINANT`). */
  minDeterminant?: number;
};

export type FoldoverReport = {
  /** Cells examined; a cell is the square between four neighbouring pixel centres. */
  cellCount: number;
  foldedCount: number;
  /**
   * Cells with a NaN or infinite determinant (a non-finite displacement at one of their corners). They
   * cannot be classified, so they are counted here instead of being skipped: a report is only clean when
   * `foldedCount` and `nonFiniteCells` are both zero.
   */
  nonFiniteCells: number;
  /** Smallest determinant found; 1 (the identity's) when there are no cells. */
  minDeterminant: number;
  /**
   * Largest singular value of the Jacobian over the cells (source pixels per destination pixel along the
   * worst axis; 1 for the identity). The determinant is blind to pure shear: a twirl has determinant 1
   * at any angle however violently it shears, so this is the second gate.
   */
  maxSingularValue: number;
  /** Top-left pixel of the cell with the smallest determinant, or null when there are no cells. */
  worstCell: Point | null;
  /** Bounding rectangle of the folded cells, in cells, or null. */
  bounds: LiquifyRect | null;
};

/**
 * Foldover detector. For each cell between four neighbouring pixel centres, the determinant of the
 * Jacobian of `M = id + D` at the cell centre (exact for the bilinear field). `det <= 0` means the
 * map reverses orientation there (content is mirrored over itself); a small positive `det` means one
 * source texel is stretched over many pixels. The largest singular value of the same Jacobian is reported
 * too, because the determinant cannot see shear. A fold narrower than one pixel cannot be seen on a
 * one-pixel grid. Cells outside the dirty area are the identity and are not visited.
 */
export function analyzeFoldover(field: LiquifyField, options: FoldoverOptions = {}): FoldoverReport {
  const floor = options.minDeterminant ?? DEFAULT_FOLDOVER_MIN_DETERMINANT;
  const { width, height, data } = field;
  const report: FoldoverReport = {
    cellCount: 0,
    foldedCount: 0,
    nonFiniteCells: 0,
    minDeterminant: 1,
    maxSingularValue: 1,
    worstCell: null,
    bounds: null,
  };
  if (width < 2 || height < 2) return report;
  report.cellCount = (width - 1) * (height - 1);
  if (!field.dirty) return report;
  const rect = clipRect(field, {
    x0: field.dirty.x0 - 1,
    y0: field.dirty.y0 - 1,
    x1: field.dirty.x1,
    y1: field.dirty.y1,
  });
  if (!rect) return report;
  const x1 = Math.min(rect.x1, width - 1);
  const y1 = Math.min(rect.y1, height - 1);
  let worst = Infinity;
  for (let y = rect.y0; y < y1; y++) {
    for (let x = rect.x0; x < x1; x++) {
      const a = (y * width + x) * 2;
      const b = a + 2;
      const c = a + width * 2;
      const d = c + 2;
      const mxx = 1 + (data[b]! - data[a]! + (data[d]! - data[c]!)) / 2;
      const mxy = (data[c]! - data[a]! + (data[d]! - data[b]!)) / 2;
      const myx = (data[b + 1]! - data[a + 1]! + (data[d + 1]! - data[c + 1]!)) / 2;
      const myy = 1 + (data[c + 1]! - data[a + 1]! + (data[d + 1]! - data[b + 1]!)) / 2;
      const determinant = mxx * myy - mxy * myx;
      if (!Number.isFinite(determinant)) {
        report.nonFiniteCells++;
        continue;
      }
      const footprint = cloneFootprint(mxx, mxy, myx, myy);
      if (footprint.rhoMax > report.maxSingularValue) report.maxSingularValue = footprint.rhoMax;
      if (determinant < worst) {
        worst = determinant;
        report.worstCell = { x, y };
      }
      if (determinant < floor) {
        report.foldedCount++;
        report.bounds = unionRect(report.bounds, { x0: x, y0: y, x1: x + 1, y1: y + 1 });
      }
    }
  }
  report.minDeterminant = Math.min(1, worst);
  if (!(worst < 1)) report.worstCell = null;
  return report;
}

export type WarpQuality = 'bilinear' | 'clone';

export type WarpOptions = {
  /**
   * `bilinear` (default): premultiplied bilinear, the same sampler rule as `homography-resample.ts`.
   * `clone`: `sampleCloneSource` through the local affine of the field at each pixel, which adds
   * anisotropic minification filtering where the field squeezes the image (pucker, strong push).
   */
  quality?: WarpQuality;
  /** Visit every pixel instead of trusting `field.dirty`; used to verify the dirty rectangle. */
  fullScan?: boolean;
};

function sampleBilinear(source: RasterLike, u: number, v: number, out: Float64Array): boolean {
  const { width, height, data } = source;
  if (!(u >= 0 && u <= width && v >= 0 && v <= height)) return false;
  const cu = clampToTexelCenters(u, width);
  const cv = clampToTexelCenters(v, height);
  const left = Math.min(Math.floor(cu - 0.5), width - 1);
  const top = Math.min(Math.floor(cv - 0.5), height - 1);
  const right = Math.min(left + 1, width - 1);
  const bottom = Math.min(top + 1, height - 1);
  const weightRight = cu - 0.5 - left;
  const weightBottom = cv - 0.5 - top;
  const weightLeft = 1 - weightRight;
  const weightTop = 1 - weightBottom;
  const topLeft = (top * width + left) * 4;
  const topRight = (top * width + right) * 4;
  const bottomLeft = (bottom * width + left) * 4;
  const bottomRight = (bottom * width + right) * 4;
  const pTopLeft = data[topLeft + 3]! * (weightLeft * weightTop);
  const pTopRight = data[topRight + 3]! * (weightRight * weightTop);
  const pBottomLeft = data[bottomLeft + 3]! * (weightLeft * weightBottom);
  const pBottomRight = data[bottomRight + 3]! * (weightRight * weightBottom);
  const alpha = pTopLeft + pTopRight + pBottomLeft + pBottomRight;
  if (alpha <= 0) return false;
  for (let channel = 0; channel < 3; channel++) {
    out[channel] =
      (data[topLeft + channel]! * pTopLeft +
        data[topRight + channel]! * pTopRight +
        data[bottomLeft + channel]! * pBottomLeft +
        data[bottomRight + channel]! * pBottomRight) /
      alpha;
  }
  out[3] = alpha;
  return true;
}

/**
 * Render: sample `source` once through the backward map `M = id + D`. Returns a new straight-alpha
 * RGBA buffer; the source is not modified. Pixels whose displacement is exactly zero are copied
 * verbatim (so the identity is byte-exact, including the colour of fully transparent pixels); sampled
 * pixels follow premultiplied-alpha rules, so a fully transparent source position yields `0,0,0,0`.
 * A source position outside the canvas is transparent. Non-finite displacements render transparent.
 * The field must have the same size as the source.
 */
export function warpWithField(source: RasterLike, field: LiquifyField, options: WarpOptions = {}): Uint8ClampedArray {
  const { width, height } = source;
  if (field.width !== width || field.height !== height) {
    throw new RangeError(`liquify: field ${field.width}x${field.height} does not match source ${width}x${height}`);
  }
  if (source.data.length !== width * height * 4) {
    throw new RangeError(`liquify: source has ${source.data.length} bytes, expected ${width * height * 4}`);
  }
  const output = new Uint8ClampedArray(source.data);
  const rect = options.fullScan ? { x0: 0, y0: 0, x1: width, y1: height } : field.dirty && clipRect(field, field.dirty);
  if (!rect) return output;

  const clone = options.quality === 'clone';
  const pyramid = clone ? new ClonePyramid(source as ImageData) : null;
  const rgba = new Float64Array(4);
  const fieldData = field.data;
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      const i = (y * width + x) * 2;
      const dx = fieldData[i]!;
      const dy = fieldData[i + 1]!;
      if (dx === 0 && dy === 0) continue;
      const o = (y * width + x) * 4;
      let hit = false;
      if (Number.isFinite(dx) && Number.isFinite(dy)) {
        if (pyramid) {
          // Local affine of M at this pixel from central differences of D (one-sided at the border).
          const xm = Math.max(x - 1, 0);
          const xp = Math.min(x + 1, width - 1);
          const ym = Math.max(y - 1, 0);
          const yp = Math.min(y + 1, height - 1);
          const spanX = xp - xm || 1;
          const spanY = yp - ym || 1;
          const a = 1 + (fieldData[(y * width + xp) * 2]! - fieldData[(y * width + xm) * 2]!) / spanX;
          const b = (fieldData[(yp * width + x) * 2]! - fieldData[(ym * width + x) * 2]!) / spanY;
          const d = (fieldData[(y * width + xp) * 2 + 1]! - fieldData[(y * width + xm) * 2 + 1]!) / spanX;
          const e = 1 + (fieldData[(yp * width + x) * 2 + 1]! - fieldData[(ym * width + x) * 2 + 1]!) / spanY;
          const centerX = x + 0.5;
          const centerY = y + 0.5;
          const mapping: Homography = {
            a,
            b,
            c: centerX + dx - (a * centerX + b * centerY),
            d,
            e,
            f: centerY + dy - (d * centerX + e * centerY),
            g: 0,
            h: 0,
            i: 1,
          };
          hit = sampleCloneSource(pyramid, mapping, x, y, rgba);
        } else {
          hit = sampleBilinear(source, x + 0.5 + dx, y + 0.5 + dy, rgba);
        }
      }
      if (hit) {
        output[o] = rgba[0]!;
        output[o + 1] = rgba[1]!;
        output[o + 2] = rgba[2]!;
        output[o + 3] = rgba[3]!;
      } else {
        output[o] = 0;
        output[o + 1] = 0;
        output[o + 2] = 0;
        output[o + 3] = 0;
      }
    }
  }
  return output;
}
