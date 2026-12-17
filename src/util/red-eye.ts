/**
 * Red-Eye / Pet-Eye pupil segmentation and catchlight-preserving correction.
 *
 * A pure, dependency-free CPU reference over 8-bit straight-alpha RGBA. It is a new util with no
 * callers. The existing click-driven Red Eye tool (`src/tools/redEye.ts`) is untouched: this module
 * is the region-based reference that tool could adopt (pupil segmentation inside a user-supplied
 * rectangle, hole filling, soft edge, catchlight rule, pet mode). Wiring it in, selection clipping
 * and history integration are deliberately out of scope here.
 *
 * PIPELINE, all of it confined to the clamped region rectangle:
 *
 *  1. SCORE. Every opaque pixel gets a 0..1 "affected pupil" score.
 *       red mode: redness = (R - max(G, B)) / R, zero when R < RED_MIN_RED (dark noise has no
 *                 meaningful ratio).
 *       pet mode: saturation * brightness ramp * hue window. The default hue window spans
 *                 yellow through blue (tapetum shine: golden, green, cyan, blue); it is
 *                 configurable and may wrap through 0 degrees.
 *  2. SEED. Pixels at or above the STRICT threshold (the one `pupilSize` = 0 uses) are grouped into
 *     8-connected components. Components smaller than MIN_SEED_PIXELS are discarded as noise; the
 *     `maxPupils` components with the largest total score (ties: earliest pixel) are the seeds.
 *     The seed set does not depend on `pupilSize`, which is what makes the size parameter nested.
 *  3. GROW. From the seeds, 8-connected region growing over pixels whose score reaches the
 *     `pupilSize`-dependent threshold (a lower threshold for a larger size). Because the threshold
 *     only ever decreases and the seeds are fixed, a larger size yields a superset mask.
 *  4. FILL HOLES. Non-member pixels that are not 4-connected to the outside of the grown mask are
 *     enclosed holes (a catchlight, a dark pupil core) and join the mask so the pupil is one solid
 *     shape. The catchlight rule below, not the mask, then decides what is left alone.
 *  5. SOFT EDGE. The mask is dilated by a small disc (at most MAX_DILATE_PX, growing with
 *     `pupilSize` and the pupil's own radius) and a feather ring of `feather` pixels is added
 *     outside it. Pixels inside the dilated mask get weight 1; ring pixels get a falling weight
 *     that is further scaled by how pupil-like the pixel's own score is, so neutral skin or sclera
 *     touching the ring is barely tinted.
 *  6. CATCHLIGHT. A pixel that is both bright and desaturated is a specular highlight. Its weight is
 *     multiplied by (1 - strength), where strength reaches exactly 1 for a clearly bright
 *     desaturated pixel, so those pixels are bit-exact untouched. Strength is a smooth ramp, so
 *     the highlight's anti-aliased rim is only partly corrected, never snapped.
 *  7. CORRECT. out = lerp(original, gray(n), weight) per channel, with a single neutral level n per
 *     pixel derived from the pixel itself (see below), so some luminance texture inside the pupil is kept (in red mode only the (G+B)/2 structure, which
 *     flattens differences between G and B).
 *     Alpha is never written.
 *
 * NEUTRAL LEVEL. base = (G + B) / 2 in red mode (the red channel IS the artifact, G and B carry the
 * real structure), Rec. 601 luma in pet mode (the glare is not confined to one channel).
 * n = min(base, base - (base - neutralFloor) * DARKEN_RANGE * darkenAmount / 100). So:
 *   - `darkenAmount` only controls darkness. At 0 the pupil is merely desaturated to `base`.
 *     This is a deliberate choice: Adobe documents the option only as "Darken Amount: sets the
 *     darkness of the pupil area", not what 0 does. The existing tool does not treat 0 as a no-op
 *     either (`correctRedEyePixels` in `src/tools/redEye.ts` sets red to max(G, B) and leaves G and
 *     B alone); this module likewise neutralises the red at 0, because a red pupil with no
 *     darkening is still a red pupil, but it moves all three channels to the one level `base`.
 *   - n never rises above base, so darkening can never brighten an already dark pixel.
 *   - at the maximum darkenAmount a fraction of the base structure survives, so pupil texture
 *     is never flattened to one flat color.
 *
 * PET-MODE WHITE GLARE. A bright desaturated hole inside the chromatic pet pupil is ambiguous: a
 * small one is a catchlight, a large one is blown-out tapetum glare. In pet mode a hole component
 * larger than `glareFraction` of the filled pupil is glare and is exempt from the catchlight rule.
 * Red mode defaults to no exemption.
 *
 * LIMITATIONS (stated, not hidden): a rectangle only (no selection mask); no gamma-aware
 * math (sRGB bytes are mixed directly); white glare is recognised only when enclosed by the
 * chromatic pupil; a natural iris whose hue matches the pet window can be taken at large pupil sizes;
 * thresholds are hand-set and not tuned on real photographs (the ticket's licensed-crop fixtures
 * and IoU metric do not exist yet).
 */

/** Pupil-size and darken-amount range, matching Photoshop's 0..100 percent fields. */
export const RED_EYE_PERCENT_MIN = 0;
export const RED_EYE_PERCENT_MAX = 100;

/** Regions above this many pixels are refused (no-op) to bound scratch memory. */
export const RED_EYE_MAX_REGION_PIXELS = 4_000_000;

/** Red channel floor below which the redness ratio is meaningless. */
export const RED_MIN_RED = 48;
/** Redness at `pupilSize` 0 (strict) and 100 (loose). */
export const RED_THRESHOLD_STRICT = 0.65;
export const RED_THRESHOLD_LOOSE = 0.45;
/** Pet score at `pupilSize` 0 (strict) and 100 (loose). */
export const PET_THRESHOLD_STRICT = 0.6;
export const PET_THRESHOLD_LOOSE = 0.35;
/** Default pet hue window in degrees: yellow (45) through blue (270). */
export const PET_DEFAULT_HUE_MIN = 45;
export const PET_DEFAULT_HUE_MAX = 270;
/** Degrees outside the hue window over which the pet score falls linearly to 0. */
export const PET_HUE_SOFT_DEGREES = 15;

/** Seed components smaller than this many pixels are noise. */
export const MIN_SEED_PIXELS = 2;
/** Largest dilation of the grown mask, in pixels. */
export const MAX_DILATE_PX = 3;
/** Fraction of the pupil's equivalent radius that `pupilSize` 100 dilates by (capped by MAX_DILATE_PX). */
const DILATE_RADIUS_FRACTION = 0.3;
/** Fraction of (base - neutralFloor) removed at `darkenAmount` 100. */
const DARKEN_RANGE = 0.9;

export type RedEyeMode = 'red' | 'pet';

/** Mutable 8-bit RGBA image; only `correctRedEye` writes to `data`, and only R, G, B. */
export interface RedEyeImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray | Uint8Array;
}

/** Pixel rectangle. Fractional edges are widened outward, then clamped to the image. */
export interface RedEyeRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface RedEyeOptions {
  /** `'red'` (default) or `'pet'`. */
  mode?: RedEyeMode;
  /** 0..100, default 50. Larger corrects a larger pupil area (never a smaller one). */
  pupilSize?: number;
  /** 0..100, default 50. Larger gives a darker pupil (never a lighter one). */
  darkenAmount?: number;
  /** Feather ring outside the pupil in pixels, 0..4 (rounded), default 1. */
  feather?: number;
  /** Pet mode only: hue window in degrees. `min > max` wraps through 0. Default 45..270. */
  petHueRange?: { readonly min: number; readonly max: number };
  /** Level (0..255) the darkening moves toward. Default 10. */
  neutralFloor?: number;
  /** How many pupils to pick in the region, by total score. Default 1; `Infinity` for all. */
  maxPupils?: number;
  /**
   * Pet-mode glare rule: a bright desaturated hole larger than this fraction of the filled pupil is
   * glare, not a catchlight. Default 0.35 in pet mode; red mode never exempts unless set.
   */
  glareFraction?: number;
}

/**
 * `'unchanged'` is a defensive status for a pupil that was found but whose correction rewrote no
 * byte. It cannot occur with this segmentation: every seed pixel has weight 1 and a chromatic
 * score, so its channels always move to the one neutral level. It is therefore not tested.
 */
export type RedEyeStatus = 'changed' | 'unchanged' | 'no-pupil' | 'empty-region' | 'region-too-large';

export interface RedEyeSegmentation {
  readonly status: Exclude<RedEyeStatus, 'changed' | 'unchanged'> | 'ok';
  /**
   * Clamped integer region; every array below is row-major over exactly this rectangle when the
   * status is `ok`. For `no-pupil`, `empty-region` and `region-too-large`
   * the arrays are empty (length 0).
   */
  readonly region: RedEyeRegion;
  /** Final correction weight per region pixel in 0..1 (feather and catchlight rule applied). */
  readonly weights: Float32Array;
  /** 1 where the filled pupil is, before dilation and feather. */
  readonly pupil: Uint8Array;
  /** Pixels in `pupil`. */
  readonly pupilArea: number;
}

export interface RedEyeCorrection {
  readonly status: RedEyeStatus;
  readonly pixelsChanged: number;
  readonly pupilArea: number;
  readonly region: RedEyeRegion;
}

const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value));
/** Option value: undefined or NaN gives `fallback`; any other number (including +/-Infinity) is clamped to [lo, hi]. */
const clampOr = (value: number | undefined, fallback: number, lo: number, hi: number): number =>
  value === undefined || Number.isNaN(value) ? fallback : clamp(value, lo, hi);

/** Hue bound: NaN/undefined gives the default; -Infinity is 0 and +Infinity is 360; finite values wrap as usual. */
const hueOr = (value: number | undefined, fallback: number): number =>
  value === undefined || Number.isNaN(value) ? fallback : value === Infinity ? 360 : value === -Infinity ? 0 : value;

const smoothstep = (edge0: number, edge1: number, x: number): number => {
  if (x <= edge0) return 0;
  if (x >= edge1) return 1;
  const t = (x - edge0) / (edge1 - edge0);
  return t * t * (3 - 2 * t);
};

/** Redness of an RGB triple: the fraction of the red channel not explained by G or B. */
export const redEyeScore = (r: number, g: number, b: number): number => {
  if (r < RED_MIN_RED) return 0;
  return Math.max(0, (r - Math.max(g, b)) / r);
};

/** Hue in degrees [0, 360) of an RGB triple, 0 for grays. */
export const rgbHueDegrees = (r: number, g: number, b: number): number => {
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  if (delta === 0) return 0;
  let hue: number;
  if (max === r) hue = ((g - b) / delta) % 6;
  else if (max === g) hue = (b - r) / delta + 2;
  else hue = (r - g) / delta + 4;
  hue *= 60;
  return hue < 0 ? hue + 360 : hue;
};

/** Weight 1 inside the (possibly wrapping) hue window, falling linearly to 0 over `soft` degrees. */
const hueWindowWeight = (hue: number, min: number, max: number, soft: number): number => {
  if (max - min >= 360) return 1; // a span of a full turn or more admits every hue
  const lo = ((min % 360) + 360) % 360;
  const hi = ((max % 360) + 360) % 360;
  const span = (hi - lo + 360) % 360;
  const offset = (hue - lo + 360) % 360;
  if (offset <= span) return 1;
  const outside = Math.min(offset - span, 360 - offset);
  return soft > 0 ? Math.max(0, 1 - outside / soft) : 0;
};

/** Pet-eye glare score: saturation, scaled by a brightness ramp and the hue window. */
export const petEyeScore = (
  r: number,
  g: number,
  b: number,
  hueRange: { readonly min: number; readonly max: number } = { min: PET_DEFAULT_HUE_MIN, max: PET_DEFAULT_HUE_MAX }
): number => {
  const max = Math.max(r, g, b);
  if (max === 0) return 0;
  const saturation = (max - Math.min(r, g, b)) / max;
  const bright = smoothstep(40, 120, max);
  if (saturation === 0 || bright === 0) return 0;
  return (
    saturation * bright * hueWindowWeight(rgbHueDegrees(r, g, b), hueRange.min, hueRange.max, PET_HUE_SOFT_DEGREES)
  );
};

/**
 * 0..1 strength of "this is a specular highlight": bright (Rec. 601 luma 170 -> 215) and
 * desaturated (HSV saturation 0.30 -> 0.55). Exactly 1 for luma >= 215 and saturation <= 0.30.
 */
export const catchlightStrength = (r: number, g: number, b: number): number => {
  const max = Math.max(r, g, b);
  if (max === 0) return 0;
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  const saturation = (max - Math.min(r, g, b)) / max;
  return smoothstep(170, 215, luma) * (1 - smoothstep(0.3, 0.55, saturation));
};

/** A square region of half-size `radius` centred on a click, for callers that have a point not a marquee. */
export const redEyeRegionAroundPoint = (x: number, y: number, radius: number): RedEyeRegion => {
  const r = Math.max(0, Math.abs(Number.isFinite(radius) ? radius : 0));
  return { x: Math.floor(x - r), y: Math.floor(y - r), width: Math.ceil(2 * r) + 1, height: Math.ceil(2 * r) + 1 };
};

// Frozen: it is handed out to callers, who must not be able to change it for the next call.
const emptyRegion: RedEyeRegion = Object.freeze({ x: 0, y: 0, width: 0, height: 0 });

const clampRegion = (image: RedEyeImage, region: RedEyeRegion): RedEyeRegion => {
  const { x, y, width, height } = region;
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return emptyRegion;
  const x0 = clamp(Math.floor(x), 0, image.width);
  const y0 = clamp(Math.floor(y), 0, image.height);
  const x1 = clamp(Math.ceil(x + width), 0, image.width);
  const y1 = clamp(Math.ceil(y + height), 0, image.height);
  if (x1 <= x0 || y1 <= y0) return emptyRegion;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
};

const noPupil = (
  status: RedEyeSegmentation['status'],
  region: RedEyeRegion,
  weights = new Float32Array(0),
  pupil = new Uint8Array(0)
): RedEyeSegmentation => ({ status, region, weights, pupil, pupilArea: 0 });

interface ResolvedOptions {
  mode: RedEyeMode;
  pupilSize: number;
  darkenAmount: number;
  feather: number;
  hueRange: { min: number; max: number };
  neutralFloor: number;
  maxPupils: number;
  glareFraction: number;
}

const resolveOptions = (options: RedEyeOptions): ResolvedOptions => {
  const mode: RedEyeMode = options.mode === 'pet' ? 'pet' : 'red';
  const maxPupils = options.maxPupils === undefined || Number.isNaN(options.maxPupils) ? 1 : options.maxPupils;
  return {
    mode,
    pupilSize: clampOr(options.pupilSize, 50, RED_EYE_PERCENT_MIN, RED_EYE_PERCENT_MAX),
    darkenAmount: clampOr(options.darkenAmount, 50, RED_EYE_PERCENT_MIN, RED_EYE_PERCENT_MAX),
    feather: Math.round(clampOr(options.feather, 1, 0, 4)),
    hueRange: {
      min: hueOr(options.petHueRange?.min, PET_DEFAULT_HUE_MIN),
      max: hueOr(options.petHueRange?.max, PET_DEFAULT_HUE_MAX),
    },
    neutralFloor: clampOr(options.neutralFloor, 10, 0, 255),
    maxPupils: Math.max(1, maxPupils),
    glareFraction:
      options.glareFraction === undefined || Number.isNaN(options.glareFraction) || options.glareFraction < 0
        ? mode === 'pet'
          ? 0.35
          : Number.POSITIVE_INFINITY
        : options.glareFraction,
  };
};

const NEIGHBORS_8: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [0, -1],
  [1, -1],
  [-1, 0],
  [1, 0],
  [-1, 1],
  [0, 1],
  [1, 1],
];
const NEIGHBORS_4: ReadonlyArray<readonly [number, number]> = [
  [0, -1],
  [-1, 0],
  [1, 0],
  [0, 1],
];

/** Pure segmentation: computes the weight map without touching the image. */
export function segmentRedEye(
  image: RedEyeImage,
  regionInput: RedEyeRegion,
  options: RedEyeOptions = {}
): RedEyeSegmentation {
  const region = clampRegion(image, regionInput);
  if (region.width === 0) return noPupil('empty-region', region);
  const rw = region.width;
  const rh = region.height;
  const count = rw * rh;
  if (count > RED_EYE_MAX_REGION_PIXELS) return noPupil('region-too-large', region);
  if (image.data.length < image.width * image.height * 4) return noPupil('empty-region', emptyRegion);

  const opts = resolveOptions(options);
  const data = image.data;
  const pet = opts.mode === 'pet';

  // 1. Score.
  const score = new Float32Array(count);
  const offsetOf = (index: number): number =>
    ((region.y + Math.floor(index / rw)) * image.width + region.x + (index % rw)) * 4;
  for (let i = 0; i < count; i++) {
    const o = offsetOf(i);
    if (data[o + 3] === 0) continue;
    score[i] = pet
      ? petEyeScore(data[o], data[o + 1], data[o + 2], opts.hueRange)
      : redEyeScore(data[o], data[o + 1], data[o + 2]);
  }

  const strict = pet ? PET_THRESHOLD_STRICT : RED_THRESHOLD_STRICT;
  const loose = pet ? PET_THRESHOLD_LOOSE : RED_THRESHOLD_LOOSE;
  const growThreshold = strict + (loose - strict) * (opts.pupilSize / 100);

  // 2. Seed components at the strict threshold.
  const label = new Int32Array(count).fill(-1);
  const queue = new Int32Array(count);
  const components: { first: number; mass: number; members: number[] }[] = [];
  for (let start = 0; start < count; start++) {
    const startScore = score[start];
    if (label[start] !== -1 || startScore < strict) continue;
    const id = components.length;
    const members: number[] = [];
    let mass = 0;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    label[start] = id;
    while (head < tail) {
      const p = queue[head++];
      members.push(p);
      mass += score[p];
      const px = p % rw;
      const py = (p - px) / rw;
      for (const [dx, dy] of NEIGHBORS_8) {
        const nx = px + dx;
        const ny = py + dy;
        if (nx < 0 || ny < 0 || nx >= rw || ny >= rh) continue;
        const n = ny * rw + nx;
        if (label[n] !== -1 || score[n] < strict) continue;
        label[n] = id;
        queue[tail++] = n;
      }
    }
    components.push({ first: start, mass, members });
  }
  const seeds = components
    .filter((c) => c.members.length >= MIN_SEED_PIXELS)
    .sort((a, b) => b.mass - a.mass || a.first - b.first)
    .slice(0, Number.isFinite(opts.maxPupils) ? Math.floor(opts.maxPupils) : components.length);
  if (seeds.length === 0) return noPupil('no-pupil', region);

  // 3. Grow from the seeds at the pupil-size threshold.
  const grown = new Uint8Array(count);
  let head = 0;
  let tail = 0;
  for (const seed of seeds) {
    for (const p of seed.members) {
      grown[p] = 1;
      queue[tail++] = p;
    }
  }
  while (head < tail) {
    const p = queue[head++];
    const px = p % rw;
    const py = (p - px) / rw;
    for (const [dx, dy] of NEIGHBORS_8) {
      const nx = px + dx;
      const ny = py + dy;
      if (nx < 0 || ny < 0 || nx >= rw || ny >= rh) continue;
      const n = ny * rw + nx;
      if (grown[n] === 1 || score[n] < growThreshold) continue;
      grown[n] = 1;
      queue[tail++] = n;
    }
  }

  // Bounding box of the grown mask.
  let minX = rw;
  let minY = rh;
  let maxX = -1;
  let maxY = -1;
  for (let i = 0; i < count; i++) {
    if (grown[i] === 0) continue;
    const x = i % rw;
    const y = (i - x) / rw;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }

  // 4. Fill holes: flood the outside over a one-pixel padded bounding box.
  const bw = maxX - minX + 3;
  const bh = maxY - minY + 3;
  const outside = new Uint8Array(bw * bh);
  const bq = new Int32Array(bw * bh);
  const inMask = (bx: number, by: number): boolean => {
    const x = bx - 1 + minX;
    const y = by - 1 + minY;
    return x >= 0 && y >= 0 && x < rw && y < rh && grown[y * rw + x] === 1;
  };
  head = 0;
  tail = 0;
  bq[tail++] = 0;
  outside[0] = 1;
  while (head < tail) {
    const p = bq[head++];
    const bx = p % bw;
    const by = (p - bx) / bw;
    for (const [dx, dy] of NEIGHBORS_4) {
      const nx = bx + dx;
      const ny = by + dy;
      if (nx < 0 || ny < 0 || nx >= bw || ny >= bh) continue;
      const n = ny * bw + nx;
      if (outside[n] === 1 || inMask(nx, ny)) continue;
      outside[n] = 1;
      bq[tail++] = n;
    }
  }
  const pupil = new Uint8Array(count);
  const holeLabel = new Int32Array(bw * bh).fill(-1);
  const holes: { size: number; members: number[] }[] = [];
  let pupilArea = 0;
  for (let by = 1; by < bh - 1; by++) {
    for (let bx = 1; bx < bw - 1; bx++) {
      const b = by * bw + bx;
      const x = bx - 1 + minX;
      const y = by - 1 + minY;
      const isGrown = grown[y * rw + x] === 1;
      if (isGrown || outside[b] === 0) {
        pupil[y * rw + x] = 1;
        pupilArea++;
      }
      if (isGrown || outside[b] === 1 || holeLabel[b] !== -1) continue;
      const members: number[] = [];
      let hh = 0;
      let ht = 0;
      bq[ht++] = b;
      holeLabel[b] = holes.length;
      while (hh < ht) {
        const p = bq[hh++];
        const px = p % bw;
        const py = (p - px) / bw;
        members.push((py - 1 + minY) * rw + (px - 1 + minX));
        for (const [dx, dy] of NEIGHBORS_4) {
          const n = (py + dy) * bw + px + dx;
          if (holeLabel[n] !== -1 || outside[n] === 1 || inMask(px + dx, py + dy)) continue;
          holeLabel[n] = holes.length;
          bq[ht++] = n;
        }
      }
      holes.push({ size: members.length, members });
    }
  }
  const glare = new Uint8Array(count);
  for (const hole of holes) {
    if (hole.size > opts.glareFraction * pupilArea) for (const p of hole.members) glare[p] = 1;
  }

  // 5. Dilate by a small disc, then add the feather ring.
  const equivalentRadius = Math.sqrt(pupilArea / Math.PI);
  const dilate = Math.round(
    Math.min(MAX_DILATE_PX, DILATE_RADIUS_FRACTION * equivalentRadius) * (opts.pupilSize / 100)
  );
  const inner = pupil.slice();
  if (dilate > 0) {
    for (let i = 0; i < count; i++) {
      if (pupil[i] === 0) continue;
      const x = i % rw;
      const y = (i - x) / rw;
      for (let dy = -dilate; dy <= dilate; dy++) {
        for (let dx = -dilate; dx <= dilate; dx++) {
          if (dx * dx + dy * dy > dilate * dilate) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= rw || ny >= rh) continue;
          inner[ny * rw + nx] = 1;
        }
      }
    }
  }

  const f = opts.feather;
  const weights = new Float32Array(count);
  if (f > 0) {
    // Separable triangular blur of the dilated mask, clipped to the region.
    const kernel: number[] = [];
    let kernelSum = 0;
    for (let k = -f; k <= f; k++) {
      const w = f + 1 - Math.abs(k);
      kernel.push(w);
      kernelSum += w;
    }
    const tmp = new Float32Array(count);
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        let acc = 0;
        for (let k = -f; k <= f; k++) {
          const nx = x + k;
          if (nx >= 0 && nx < rw && inner[y * rw + nx] === 1) acc += kernel[k + f];
        }
        tmp[y * rw + x] = acc / kernelSum;
      }
    }
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        let acc = 0;
        for (let k = -f; k <= f; k++) {
          const ny = y + k;
          if (ny >= 0 && ny < rh) acc += kernel[k + f] * tmp[ny * rw + x];
        }
        weights[y * rw + x] = acc / kernelSum;
      }
    }
  }
  for (let i = 0; i < count; i++) {
    if (inner[i] === 1) {
      weights[i] = 1;
    } else if (weights[i] > 0) {
      weights[i] *= smoothstep(0.25 * growThreshold, growThreshold, score[i]);
    }
  }

  // 6. Catchlight rule (and alpha-0 exclusion).
  for (let i = 0; i < count; i++) {
    if (weights[i] === 0) continue;
    const o = offsetOf(i);
    if (data[o + 3] === 0) {
      weights[i] = 0;
      continue;
    }
    if (glare[i] === 1) continue;
    weights[i] *= 1 - catchlightStrength(data[o], data[o + 1], data[o + 2]);
  }

  return { status: 'ok', region, weights, pupil, pupilArea };
}

/**
 * Corrects red-eye (or pet-eye) in place inside `region`. Returns what happened; pixels outside the
 * clamped region, alpha, and every pixel with weight 0 are left bit-exact.
 */
export function correctRedEye(
  image: RedEyeImage,
  regionInput: RedEyeRegion,
  options: RedEyeOptions = {}
): RedEyeCorrection {
  const seg = segmentRedEye(image, regionInput, options);
  if (seg.status !== 'ok') {
    return { status: seg.status, pixelsChanged: 0, pupilArea: 0, region: seg.region };
  }
  const opts = resolveOptions(options);
  const pet = opts.mode === 'pet';
  const { region, weights } = seg;
  const data = image.data;
  const darken = (opts.darkenAmount / 100) * DARKEN_RANGE;
  let pixelsChanged = 0;
  for (let ry = 0; ry < region.height; ry++) {
    for (let rx = 0; rx < region.width; rx++) {
      const w = weights[ry * region.width + rx];
      if (w <= 0) continue;
      const o = ((region.y + ry) * image.width + region.x + rx) * 4;
      const r = data[o];
      const g = data[o + 1];
      const b = data[o + 2];
      const base = pet ? 0.299 * r + 0.587 * g + 0.114 * b : (g + b) / 2;
      const level = Math.min(base, base - (base - opts.neutralFloor) * darken);
      const nr = Math.round(r + (level - r) * w);
      const ng = Math.round(g + (level - g) * w);
      const nb = Math.round(b + (level - b) * w);
      if (nr === r && ng === g && nb === b) continue;
      data[o] = nr;
      data[o + 1] = ng;
      data[o + 2] = nb;
      pixelsChanged++;
    }
  }
  return {
    status: pixelsChanged > 0 ? 'changed' : 'unchanged',
    pixelsChanged,
    pupilArea: seg.pupilArea,
    region,
  };
}
