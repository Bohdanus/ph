/**
 * Anti-aliased source resampling for a Clone Stamp whose source is rotated, scaled, flipped or
 * viewed through a perspective homography.
 *
 * WHY THIS EXISTS. `src/tools/cloneStamp.ts` copies source texels at a whole-pixel translation, so it
 * never has to interpolate. The moment the source is transformed (Photoshop's Clone Source panel:
 * W/H scale, rotation, flip), every destination pixel lands between source texels and the sampler
 * decides the quality: point or bilinear sampling aliases (moire on fabric, foliage, brick) when the
 * source is minified and goes soft when it is magnified. The transform tool's
 * `homography-resample.ts` is a box-prefiltered bilinear (at most 4x4 sub-samples); that is enough
 * for a one-off transform but not for a brush that re-samples on every dab.
 *
 * WHAT IT DOES. For each destination pixel it reads the 2x2 Jacobian J of the destination-to-source
 * map (`differentiateHomography` already provides it analytically, including for perspective),
 * takes its singular values rho_max >= rho_min (source pixels per destination pixel along the
 * footprint's major and minor axes) and picks a regime:
 *
 *  - rho_max <= 1.05 (1:1 or magnified): 16-tap Catmull-Rom on level 0, clamped per channel to the
 *    min/max of the central 2x2 texels so a specular highlight or a hard edge never rings.
 *  - rho_max > 1.05 (minified): `N = min(ceil(rho_max / max(rho_min, 1)), cap)` Gaussian-weighted
 *    trilinear taps along the footprint's major axis. Each tap is read at mip level
 *    `log2(max(rho_min, 1, rho_max / N))`, so the tap footprint is never narrower than the spacing
 *    between taps (`rho_max / N`). Taps along the major axis keep detail across the minor axis (a
 *    horizontal-only squeeze must not blur vertically), which an isotropic mip lookup at
 *    `log2(rho_max)` would.
 *
 *    SUPPORTED RANGE (review PEMSG-498, finding 2). With the default cap of 8 taps, footprints up to
 *    8:1 keep full minor-axis detail. Beyond 8:1 the tap level rises with `rho_max / 8`: the minor
 *    axis is blurred (by a factor `rho_max / 8`) rather than the major axis being under-sampled, so
 *    the output is phase-stable at any ratio and does not alias up to a ratio of `maxAnisotropy * 2^CLONE_MAX_MIP_LEVEL`. `maxAnisotropy` up to
 *    `CLONE_ANISOTROPY_LIMIT` (16) moves that boundary to 16:1.
 *  - Between rho_max 1.05 and 1.20 the two are cross-faded with a smoothstep, so a perspective ramp
 *    that crosses 1.05 does not show a sharpness seam.
 *
 * All filtering happens in PREMULTIPLIED alpha, so a transparent-black neighbour never darkens an
 * opaque edge. Level 0 is read straight from the caller's `ImageData` (no copy); coarser mip levels
 * are built lazily as premultiplied Float32 and cached on the `ClonePyramid`.
 *
 * DEVIATIONS FROM THE SPEC TEXT (browser_retouching spec, section 3.2), all deliberate:
 *  - Footprint sizes are the true singular values of J, not the column norms. They agree for pure
 *    scale/rotation/flip and differ under shear or perspective, where column norms overestimate the
 *    minor axis and over-blur. The major-axis direction needs the SVD anyway.
 *  - Mips are true AREA means: a texel on an odd-sized image covers fewer source pixels at the right
 *    and bottom edge, and the next level weights it by that coverage (the spec's plain 2x2 box average
 *    weights a one-pixel tail like a four-pixel block). Texel centres on those partial texels are the
 *    centre of the covered area, so a linear ramp stays linear through every level.
 *  - The mip pyramid goes to level 8 (256x) rather than 4 (16x), because a footprint wider than the
 *    coarsest level would otherwise be under-filtered. Levels are lazy, so unused depth costs nothing.
 *  - `rho_min` is floored at 1 when sizing the mip level and tap count. With rho_min < 1 (magnified
 *    on one axis, minified on the other) the spec's `ceil(rho_max / rho_min)` would ask for more
 *    taps than the footprint contains and `log2` would go negative.
 *  - The regime switch is a smoothstep band, as the spec's changelog says ("smoothly blend"),
 *    rather than the hard threshold its section 3.2 literally states. `blendBand: [1.05, 1.05]`
 *    restores the hard switch.
 *
 * Pure functions over typed arrays: no DOM, no canvas, no typed-array or ImageData allocation per
 * sample (only a few small short-lived objects, e.g. the footprint). `ClonePyramid` rejects an
 * ImageData whose buffer does not match its size, and non-finite options fall back to defaults, so
 * garbage in cannot become NaN out.
 */
import type { Point } from '../contexts/general-types.ts';
import { differentiateHomography, type Homography } from './homography.ts';

/**
 * Deepest coarse mip level built (levels 0..8, i.e. up to 256x minification per axis). The spec stops
 * at 4; see the deviations above. Levels are built lazily and never beyond what the image can supply.
 */
export const CLONE_MAX_MIP_LEVEL = 8;
/** Default number of taps marched along the footprint's major axis (the spec's cap). */
export const CLONE_MAX_ANISOTROPY = 8;
/** Largest `maxAnisotropy` accepted; anything above is clamped to this. */
export const CLONE_ANISOTROPY_LIMIT = 16;
/** `rho_max` at which the Catmull-Rom regime starts handing over to the anisotropic mip regime. */
export const CLONE_MINIFY_THRESHOLD = 1.05;
/** `rho_max` at which the handover is complete. */
export const CLONE_MINIFY_FULL = 1.2;

export type CloneResampleOptions = Readonly<{
  /**
   * `[start, end]` of the smoothstep cross-fade in `rho_max`. `[t, t]` is a hard switch at `t`.
   * Falls back to the default band unless both ends are finite and `start <= end` (a reversed band
   * used to become a hard switch silently, review PEMSG-559).
   */
  blendBand?: readonly [number, number];
  /**
   * Cap on taps along the major axis, floored and clamped to `1..CLONE_ANISOTROPY_LIMIT`. Defaults to
   * `CLONE_MAX_ANISOTROPY`; NaN is treated as unset. `1` gives an isotropic trilinear lookup.
   */
  maxAnisotropy?: number;
  /** Clamp Catmull-Rom to the central 2x2 texel range. Disable only to compare against raw CR. */
  monotoneClamp?: boolean;
}>;

/** Singular values and major-axis direction of a destination-to-source Jacobian. */
export type CloneFootprint = Readonly<{
  /** Source pixels per destination pixel along the major axis. */
  rhoMax: number;
  /** Source pixels per destination pixel along the minor axis. */
  rhoMin: number;
  /** Unit vector, in source space, of the footprint's major axis. */
  major: Point;
}>;

/**
 * One coarse level: premultiplied RGBA area means. `coverX[i]` / `coverY[j]` count the source columns
 * / rows texel `i` / `j` covers (the scale, except for a shorter tail on odd sizes); a texel's
 * coverage is their product.
 */
type MipLevel = {
  data: Float32Array;
  width: number;
  height: number;
  coverX: Float64Array;
  coverY: Float64Array;
};

/**
 * A source raster plus lazily built, cached, premultiplied mip levels 1..CLONE_MAX_MIP_LEVEL. Create one per stroke
 * (the source is the frozen pre-stroke copy), not per dab.
 */
export class ClonePyramid {
  readonly source: ImageData;
  readonly maxLevel: number;
  private readonly levels: Array<MipLevel | undefined> = [];

  constructor(source: ImageData, maxLevel: number = CLONE_MAX_MIP_LEVEL) {
    const { width, height, data } = source;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
      throw new RangeError(`ClonePyramid: source size ${width}x${height} is not a positive integer size`);
    }
    if (data.length !== width * height * 4) {
      throw new RangeError(`ClonePyramid: source has ${data.length} bytes, expected ${width * height * 4}`);
    }
    this.source = source;
    // No point going below 1x1.
    const limit = Math.floor(Math.log2(Math.max(width, height)));
    const requested = Number.isNaN(maxLevel) ? CLONE_MAX_MIP_LEVEL : Math.floor(maxLevel);
    this.maxLevel = Math.max(0, Math.min(requested, CLONE_MAX_MIP_LEVEL, limit));
  }

  /** Number of coarse levels built so far (level 0 is never built; it is the caller's ImageData). */
  get builtLevelCount(): number {
    return this.levels.reduce((count, level) => count + (level ? 1 : 0), 0);
  }

  /** Premultiplied Float32 RGBA of `level` (>= 1), built on first request from the level above. */
  level(level: number): MipLevel {
    const cached = this.levels[level];
    if (cached) return cached;
    const built = level === 1 ? this.downsampleFromSource() : this.downsample(this.level(level - 1));
    this.levels[level] = built;
    return built;
  }

  private downsampleFromSource(): MipLevel {
    const { width: sourceWidth, height: sourceHeight, data } = this.source;
    const width = Math.ceil(sourceWidth / 2);
    const height = Math.ceil(sourceHeight / 2);
    const next: MipLevel = {
      width,
      height,
      data: new Float32Array(width * height * 4),
      coverX: new Float64Array(width),
      coverY: new Float64Array(height),
    };
    for (let x = 0; x < width; x++) next.coverX[x] = Math.min(2, sourceWidth - 2 * x);
    for (let y = 0; y < height; y++) next.coverY[y] = Math.min(2, sourceHeight - 2 * y);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let sy = y * 2; sy < y * 2 + next.coverY[y]!; sy++) {
          for (let sx = x * 2; sx < x * 2 + next.coverX[x]!; sx++) {
            const o = (sy * sourceWidth + sx) * 4;
            const alpha = data[o + 3]! / 255;
            r += data[o]! * alpha;
            g += data[o + 1]! * alpha;
            b += data[o + 2]! * alpha;
            a += data[o + 3]!;
          }
        }
        const count = next.coverX[x]! * next.coverY[y]!;
        const out = (y * width + x) * 4;
        next.data[out] = r / count;
        next.data[out + 1] = g / count;
        next.data[out + 2] = b / count;
        next.data[out + 3] = a / count;
      }
    }
    return next;
  }

  /** Coverage-weighted 2x2 reduction, so every level is the exact mean over the source area it covers. */
  private downsample(prev: MipLevel): MipLevel {
    const width = Math.ceil(prev.width / 2);
    const height = Math.ceil(prev.height / 2);
    const next: MipLevel = {
      width,
      height,
      data: new Float32Array(width * height * 4),
      coverX: new Float64Array(width),
      coverY: new Float64Array(height),
    };
    for (let x = 0; x < width; x++) {
      next.coverX[x] = prev.coverX[2 * x]! + (2 * x + 1 < prev.width ? prev.coverX[2 * x + 1]! : 0);
    }
    for (let y = 0; y < height; y++) {
      next.coverY[y] = prev.coverY[2 * y]! + (2 * y + 1 < prev.height ? prev.coverY[2 * y + 1]! : 0);
    }
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        let weightSum = 0;
        for (let sy = y * 2; sy < Math.min(prev.height, y * 2 + 2); sy++) {
          for (let sx = x * 2; sx < Math.min(prev.width, x * 2 + 2); sx++) {
            const o = (sy * prev.width + sx) * 4;
            const weight = prev.coverX[sx]! * prev.coverY[sy]!;
            r += prev.data[o]! * weight;
            g += prev.data[o + 1]! * weight;
            b += prev.data[o + 2]! * weight;
            a += prev.data[o + 3]! * weight;
            weightSum += weight;
          }
        }
        const out = (y * width + x) * 4;
        next.data[out] = r / weightSum;
        next.data[out + 1] = g / weightSum;
        next.data[out + 2] = b / weightSum;
        next.data[out + 3] = a / weightSum;
      }
    }
    return next;
  }
}

/**
 * Destination-to-source map for a clone whose source is `anchorSrc` when the destination is
 * `anchorDst`, with per-axis `scale` (negative = flip) and `rotationRad` about the anchor:
 * `src = anchorSrc + R(theta) * diag(sx, sy) * (dst - anchorDst)`.
 */
export function cloneMapping(params: {
  anchorSrc: Point;
  anchorDst: Point;
  scaleX?: number;
  scaleY?: number;
  rotationRad?: number;
}): Homography {
  const sx = params.scaleX ?? 1;
  const sy = params.scaleY ?? 1;
  const cos = Math.cos(params.rotationRad ?? 0);
  const sin = Math.sin(params.rotationRad ?? 0);
  const a = cos * sx;
  const b = -sin * sy;
  const d = sin * sx;
  const e = cos * sy;
  return {
    a,
    b,
    c: params.anchorSrc.x - (a * params.anchorDst.x + b * params.anchorDst.y),
    d,
    e,
    f: params.anchorSrc.y - (d * params.anchorDst.x + e * params.anchorDst.y),
    g: 0,
    h: 0,
    i: 1,
  };
}

/**
 * Footprint of one destination pixel in the source, from the Jacobian
 * `[[duDx, duDy], [dvDx, dvDy]]`. Closed-form SVD of a 2x2: with `S = |J|_F^2` and `D = |det J|`,
 * `sigma_max/min = (sqrt(S + 2D) +/- sqrt(max(0, S - 2D))) / 2`, and the major axis is the
 * dominant eigenvector of `J J^T`.
 */
export function cloneFootprint(duDx: number, duDy: number, dvDx: number, dvDy: number): CloneFootprint {
  const sumSquares = duDx * duDx + duDy * duDy + dvDx * dvDx + dvDy * dvDy;
  const determinant = Math.abs(duDx * dvDy - duDy * dvDx);
  const plus = Math.sqrt(sumSquares + 2 * determinant);
  const minus = Math.sqrt(Math.max(0, sumSquares - 2 * determinant));
  const rhoMax = (plus + minus) / 2;
  const rhoMin = Math.max(0, (plus - minus) / 2);
  // Angle of the dominant eigenvector of J J^T = [[p, q], [q, r]].
  const p = duDx * duDx + duDy * duDy;
  const q = duDx * dvDx + duDy * dvDy;
  const r = dvDx * dvDx + dvDy * dvDy;
  const angle = 0.5 * Math.atan2(2 * q, p - r);
  return { rhoMax, rhoMin, major: { x: Math.cos(angle), y: Math.sin(angle) } };
}

function smoothstep(start: number, end: number, value: number): number {
  if (!(end > start)) return value >= end ? 1 : 0;
  const t = Math.min(1, Math.max(0, (value - start) / (end - start)));
  return t * t * (3 - 2 * t);
}

/** Catmull-Rom weights for the four texels around a fractional offset `t` in [0, 1). */
function catmullRomWeights(t: number, out: Float64Array): void {
  const t2 = t * t;
  const t3 = t2 * t;
  out[0] = -0.5 * t3 + t2 - 0.5 * t;
  out[1] = 1.5 * t3 - 2.5 * t2 + 1;
  out[2] = -1.5 * t3 + 2 * t2 + 0.5 * t;
  out[3] = 0.5 * t3 - 0.5 * t2;
}

const weightsX = new Float64Array(4);
const weightsY = new Float64Array(4);
const catmullRom = new Float64Array(4);
const bilinear = new Float64Array(4);
const tap = new Float64Array(4);
const anisoTap = new Float64Array(4);
const rangeLow = new Float64Array(4);
const rangeHigh = new Float64Array(4);
// Straight (un-premultiplied) colour range of the central texels that are not fully transparent.
const straightLow = new Float64Array(3);
const straightHigh = new Float64Array(3);
const lowLevel = new Float64Array(4);
const highLevel = new Float64Array(4);

/** Premultiplied RGBA (0..255 scale, alpha 0..255) of texel `(x, y)` on level 0, clamped to edge. */
function readLevel0(source: ImageData, x: number, y: number, out: Float64Array, offset: number): void {
  const cx = Math.min(Math.max(x, 0), source.width - 1);
  const cy = Math.min(Math.max(y, 0), source.height - 1);
  const o = (cy * source.width + cx) * 4;
  const alpha = source.data[o + 3]! / 255;
  out[offset] = source.data[o]! * alpha;
  out[offset + 1] = source.data[o + 1]! * alpha;
  out[offset + 2] = source.data[o + 2]! * alpha;
  out[offset + 3] = source.data[o + 3]!;
}

function readCoarse(level: MipLevel, x: number, y: number, out: Float64Array, offset: number): void {
  const cx = Math.min(Math.max(x, 0), level.width - 1);
  const cy = Math.min(Math.max(y, 0), level.height - 1);
  const o = (cy * level.width + cx) * 4;
  out[offset] = level.data[o]!;
  out[offset + 1] = level.data[o + 1]!;
  out[offset + 2] = level.data[o + 2]!;
  out[offset + 3] = level.data[o + 3]!;
}

/** Output of {@link locateAxis}: lower texel index and the blend fraction towards the next one. */
const axis = new Float64Array(2);

/**
 * Find the two texels of a level that bracket source coordinate `coord` along one axis. Texel `i`
 * covers `[i * scale, min((i + 1) * scale, size))` and sits at the centre of that area, which is
 * `i * scale + scale / 2` except for a shorter tail texel on odd sizes. Coordinates outside the
 * first/last centre clamp to the edge texel. Writes `axis[0] = index`, `axis[1] = t`.
 */
function locateAxis(coord: number, scale: number, count: number, size: number): void {
  if (count === 1) {
    axis[0] = 0;
    axis[1] = 0;
    return;
  }
  const firstCentre = scale * 0.5;
  const lastCentre = (count - 1) * scale + (size - (count - 1) * scale) * 0.5;
  const clamped = Math.min(Math.max(coord, firstCentre), lastCentre);
  const index = Math.min(Math.floor((clamped - firstCentre) / scale), count - 2);
  const left = firstCentre + index * scale;
  const right = index + 1 === count - 1 ? lastCentre : left + scale;
  axis[0] = index;
  axis[1] = (clamped - left) / (right - left);
}

/** Bilinear at source coordinates `(u, v)` on `level` (0 = the ImageData), premultiplied into `out`. */
function sampleBilinear(pyramid: ClonePyramid, level: number, u: number, v: number, out: Float64Array): void {
  const scale = 2 ** level;
  const mip = level === 0 ? null : pyramid.level(level);
  const { width: sourceWidth, height: sourceHeight } = pyramid.source;
  const width = mip ? mip.width : sourceWidth;
  const height = mip ? mip.height : sourceHeight;
  locateAxis(u, scale, width, sourceWidth);
  const x0 = axis[0]!;
  const tx = axis[1]!;
  locateAxis(v, scale, height, sourceHeight);
  const y0 = axis[0]!;
  const ty = axis[1]!;
  bilinear.fill(0);
  for (let j = 0; j < 2; j++) {
    for (let i = 0; i < 2; i++) {
      const w = (i === 0 ? 1 - tx : tx) * (j === 0 ? 1 - ty : ty);
      if (w === 0) continue;
      if (mip) readCoarse(mip, x0 + i, y0 + j, tap, 0);
      else readLevel0(pyramid.source, x0 + i, y0 + j, tap, 0);
      for (let c = 0; c < 4; c++) bilinear[c] = bilinear[c]! + w * tap[c]!;
    }
  }
  for (let c = 0; c < 4; c++) out[c] = bilinear[c]!;
}

/** Trilinear: bilinear on `floor(l)` and `ceil(l)` blended by `frac(l)`. */
function sampleTrilinear(pyramid: ClonePyramid, l: number, u: number, v: number, out: Float64Array): void {
  const lo = Math.min(Math.floor(l), pyramid.maxLevel);
  const hi = Math.min(lo + 1, pyramid.maxLevel);
  const t = lo === hi ? 0 : Math.min(1, Math.max(0, l - lo));
  sampleBilinear(pyramid, lo, u, v, lowLevel);
  if (t === 0) {
    for (let c = 0; c < 4; c++) out[c] = lowLevel[c]!;
    return;
  }
  sampleBilinear(pyramid, hi, u, v, highLevel);
  for (let c = 0; c < 4; c++) out[c] = lowLevel[c]! * (1 - t) + highLevel[c]! * t;
}

/** 16-tap Catmull-Rom on level 0, optionally clamped to the central 2x2 texel min/max. */
function sampleCatmullRom(source: ImageData, u: number, v: number, clamp: boolean, out: Float64Array): void {
  const fx = Math.min(Math.max(u, 0.5), source.width - 0.5) - 0.5;
  const fy = Math.min(Math.max(v, 0.5), source.height - 0.5) - 0.5;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  catmullRomWeights(fx - x0, weightsX);
  catmullRomWeights(fy - y0, weightsY);
  catmullRom.fill(0);
  rangeLow.fill(Infinity);
  rangeHigh.fill(-Infinity);
  straightLow.fill(Infinity);
  straightHigh.fill(-Infinity);
  for (let j = 0; j < 4; j++) {
    for (let i = 0; i < 4; i++) {
      readLevel0(source, x0 - 1 + i, y0 - 1 + j, tap, 0);
      const w = weightsX[i]! * weightsY[j]!;
      for (let c = 0; c < 4; c++) catmullRom[c] = catmullRom[c]! + w * tap[c]!;
      if (i === 1 || i === 2) {
        if (j === 1 || j === 2) {
          for (let c = 0; c < 4; c++) {
            rangeLow[c] = Math.min(rangeLow[c]!, tap[c]!);
            rangeHigh[c] = Math.max(rangeHigh[c]!, tap[c]!);
          }
          if (tap[3]! > 0) {
            for (let c = 0; c < 3; c++) {
              const straight = (tap[c]! * 255) / tap[3]!;
              straightLow[c] = Math.min(straightLow[c]!, straight);
              straightHigh[c] = Math.max(straightHigh[c]!, straight);
            }
          }
        }
      }
    }
  }
  if (!clamp) {
    for (let c = 0; c < 4; c++) out[c] = catmullRom[c]!;
    return;
  }
  // Alpha is clamped in premultiplied space, as before. Colour is clamped in STRAIGHT space to the
  // range of the central texels that have any coverage: the negative lobes act on premultiplied
  // colour and on alpha separately, so a premultiplied clamp does not bound the colour after
  // un-premultiplying (review PEMSG-559 D1: black | red 100 | transparent gave red 112.8, and
  // white | grey 128 | transparent darkened the grey to 111.8).
  const alpha = Math.min(rangeHigh[3]!, Math.max(rangeLow[3]!, catmullRom[3]!));
  if (!(alpha > 0)) {
    out[0] = out[1] = out[2] = out[3] = 0;
    return;
  }
  const rawAlpha = catmullRom[3]!;
  for (let c = 0; c < 3; c++) {
    const low = straightLow[c]!;
    const high = straightHigh[c]!;
    // The raw alpha can be <= 0 when the lobes cancel it but the clamped alpha is not; the straight
    // estimate is then meaningless, so take the middle of the allowed range.
    const straight = rawAlpha > 1e-6 ? (catmullRom[c]! * 255) / rawAlpha : (low + high) / 2;
    out[c] = (Math.min(high, Math.max(low, straight)) * alpha) / 255;
  }
  out[3] = alpha;
}

/** Gaussian taps along the major axis of `footprint`, each trilinear at `l`. */
function sampleAnisotropic(
  pyramid: ClonePyramid,
  u: number,
  v: number,
  footprint: CloneFootprint,
  maxTaps: number,
  out: Float64Array
): void {
  const { rhoMax } = footprint;
  const minor = Math.max(footprint.rhoMin, 1);
  const wanted = Math.max(1, Math.min(Math.ceil(rhoMax / minor - 1e-9), maxTaps));
  // A tap's footprint (2^level source pixels) must be at least the spacing between taps, rhoMax / N,
  // or the taps leave gaps and the result depends on where the stripes fall (phase aliasing).
  const level = Math.min(Math.max(Math.log2(Math.max(minor, rhoMax / wanted)), 0), pyramid.maxLevel);
  // If the level hit the pyramid's depth the footprint is wider than a tap; add taps (up to the cap).
  const taps = Math.max(1, Math.min(Math.ceil(rhoMax / 2 ** level - 1e-9), maxTaps));
  const spacing = rhoMax / taps;
  out.fill(0);
  let total = 0;
  for (let k = 0; k < taps; k++) {
    const offset = (k - (taps - 1) / 2) * spacing;
    // Normalised position across the footprint: +-1 at its edges. Edge weight e^-2.
    const s = (2 * offset) / footprint.rhoMax;
    const w = taps === 1 ? 1 : Math.exp(-2 * s * s);
    sampleTrilinear(pyramid, level, u + footprint.major.x * offset, v + footprint.major.y * offset, anisoTap);
    for (let c = 0; c < 4; c++) out[c] = out[c]! + w * anisoTap[c]!;
    total += w;
  }
  for (let c = 0; c < 4; c++) out[c] = out[c]! / total;
}

const DEFAULT_BAND: readonly [number, number] = [CLONE_MINIFY_THRESHOLD, CLONE_MINIFY_FULL];

function resolveBand(band: readonly [number, number] | undefined): readonly [number, number] {
  return band && Number.isFinite(band[0]) && Number.isFinite(band[1]) && band[0] <= band[1] ? band : DEFAULT_BAND;
}

function resolveMaxTaps(requested: number | undefined): number {
  if (requested === undefined || Number.isNaN(requested)) return CLONE_MAX_ANISOTROPY;
  return Math.max(1, Math.min(Math.floor(requested), CLONE_ANISOTROPY_LIMIT));
}

const scratch = new Float64Array(4);
const scratchAlt = new Float64Array(4);

/**
 * Sample the source for destination pixel `(dx, dy)` (integer pixel; the centre `+0.5` is taken
 * here) through `mapping`, a destination-to-source `Homography`. Writes straight (non-premultiplied)
 * RGBA, 0..255, into `out`. Returns false, leaving `out` zeroed, when the pixel maps outside the
 * source or the map is degenerate there.
 */
export function sampleCloneSource(
  pyramid: ClonePyramid,
  mapping: Homography,
  dx: number,
  dy: number,
  out: Float64Array | number[],
  options: CloneResampleOptions = {}
): boolean {
  out[0] = out[1] = out[2] = out[3] = 0;
  const { width, height } = pyramid.source;
  const derivatives = differentiateHomography(mapping, { x: dx + 0.5, y: dy + 0.5 });
  if (!derivatives) return false;
  const { u, v } = derivatives;
  if (!(u >= 0 && u <= width && v >= 0 && v <= height)) return false;

  const footprint = cloneFootprint(derivatives.duDx, derivatives.duDy, derivatives.dvDx, derivatives.dvDy);
  if (!Number.isFinite(footprint.rhoMax) || footprint.rhoMax <= 0) return false;

  const [bandStart, bandEnd] = resolveBand(options.blendBand);
  const minify = smoothstep(bandStart, bandEnd, footprint.rhoMax);
  const maxTaps = resolveMaxTaps(options.maxAnisotropy);

  if (minify < 1) sampleCatmullRom(pyramid.source, u, v, options.monotoneClamp !== false, scratch);
  if (minify > 0) sampleAnisotropic(pyramid, u, v, footprint, maxTaps, minify < 1 ? scratchAlt : scratch);
  if (minify > 0 && minify < 1) {
    for (let c = 0; c < 4; c++) scratch[c] = scratch[c]! * (1 - minify) + scratchAlt[c]! * minify;
  }

  const alpha = Math.min(255, Math.max(0, scratch[3]!));
  if (alpha <= 0) return true;
  const unpremultiply = 255 / alpha;
  out[0] = Math.min(255, Math.max(0, scratch[0]! * unpremultiply));
  out[1] = Math.min(255, Math.max(0, scratch[1]! * unpremultiply));
  out[2] = Math.min(255, Math.max(0, scratch[2]! * unpremultiply));
  out[3] = alpha;
  return true;
}

/**
 * Exact RGBA byte length of a `width x height` destination, or a `RangeError` naming the offending
 * extent. Each extent must be a safe integer `>= 0`, which rules out fractions, negatives (so a pair
 * of negatives cannot multiply into a positive length), NaN, the infinities and non-numbers. The
 * product `width * height * 4` is then computed in BigInt and must itself be a safe integer, so a
 * length that doubles cannot represent exactly is refused instead of being rounded into a wrong one.
 *
 * EMPTY-RASTER POLICY. A zero extent is ACCEPTED and yields a zero-length buffer, because that is
 * what the function already returned for it (the loops simply do not run) and a destination that is
 * clipped away entirely is an ordinary dab, not a caller bug. This differs on purpose from
 * `ClonePyramid`, which refuses an empty SOURCE: a source with no texels has nothing to sample, a
 * destination with no pixels has nothing to write. No other cap is applied here; whether the host can
 * back a very large (but safe) length is the allocator's RangeError, which is raised before any loop.
 */
function checkedDestinationByteLength(width: number, height: number): number {
  for (const [name, extent] of [
    ['width', width],
    ['height', height],
  ] as const) {
    if (!Number.isSafeInteger(extent) || extent < 0) {
      throw new RangeError(`resampleClone: ${name} ${String(extent)} is not a non-negative integer`);
    }
  }
  const bytes = BigInt(width) * BigInt(height) * 4n;
  if (bytes > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`resampleClone: ${width}x${height} RGBA destination is too large (${bytes} bytes)`);
  }
  return Number(bytes);
}

/**
 * Resample a whole `width x height` destination through `mapping` into new straight-alpha pixels.
 * Throws `RangeError` before allocating for a malformed or unrepresentably large extent; see
 * {@link checkedDestinationByteLength} (a zero extent is valid and returns an empty buffer).
 */
export function resampleClone(
  pyramid: ClonePyramid,
  mapping: Homography,
  width: number,
  height: number,
  options: CloneResampleOptions = {}
): Uint8ClampedArray {
  const output = new Uint8ClampedArray(checkedDestinationByteLength(width, height));
  // A zero-width raster can have a very large height. Avoid walking its empty rows.
  if (output.length === 0) return output;
  const rgba = new Float64Array(4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!sampleCloneSource(pyramid, mapping, x, y, rgba, options)) continue;
      const o = (y * width + x) * 4;
      output[o] = rgba[0]!;
      output[o + 1] = rgba[1]!;
      output[o + 2] = rgba[2]!;
      output[o + 3] = rgba[3]!;
    }
  }
  return output;
}
