/**
 * Scene-linear, hue-locked Dodge / Burn and a skin-safe Vibrance Sponge, as pure per-pixel
 * functions over linear-light RGB plus a byte-array adapter for ImageData.
 *
 * WHY THIS EXISTS. `src/tools/dodgeBurn.ts` and `src/tools/sponge.ts` move each ENCODED sRGB
 * channel towards 255 or 0 on its own. That matches Photoshop's classic behaviour and is a
 * deliberate choice there, but three channels moving by different amounts is a hue and saturation
 * change, not a pure lightness change. The failure is starker for a plain linear-light gain, which
 * clips the red channel of tan skin first and swings its hue by tens of degrees (the control in this
 * module's tests). Photoshop's own "Protect Tones" option exists to fight hue shift and clipping,
 * and this module is a way to implement it: lightness moves, hue does not.
 *
 * WHAT IT DOES (spec: Scene-Linear Dodge/Burn, Local Clarity/Dehaze & Defringe Brushes, 3.2/3.3):
 *  1. Tonal range weights over Oklab lightness L: smooth shadows / midtones / highlights bands that
 *     sum to exactly 1, so a stroke in one band never leaves a seam where the next begins.
 *  2. Exposure in STOPS on linear luminance: `Y1 = Y0 * 2^de`, de = sign * EV * weight * band.
 *  3. A rational shoulder above Y = 0.78 so a dodge rolls off into white instead of clipping flat.
 *  4. Hue lock: the pixel is moved in Oklab along its own (a, b) direction, so its hue angle is
 *     unchanged by construction, and chroma follows a damped Hunt-style curve (L1 / L0)^0.35.
 *  5. Gamut: anything still outside [0, 1] is pulled back along a segment in its own hue plane,
 *     from a colour known to be in gamut (the scaled pixel for a burn, the input for a dodge).
 *
 * DEVIATIONS FROM THE SPEC TEXT, all deliberate and covered by tests:
 *  - The highlight chroma roll-off `1 - smoothstep(0.85, 1, L1)` is applied RELATIVE to the same
 *    factor at the source lightness (`f(L1) / f(L0)`, capped at 1), not as the absolute factor. The
 *    literal form is discontinuous in the exposure: a pixel at L0 = 0.92 dodged by a vanishing
 *    amount (the soft rim of a brush, where weight -> 0) would lose most of its chroma at once, a
 *    visible desaturated ring around every stroke on bright areas. The two forms agree wherever
 *    L0 <= 0.85, which includes the spec's own acceptance fixture.
 *  - The shoulder is applied to the pixel's INPUT as well as its output, and only for a dodge. The
 *    literal `Y_safe = shoulder(Y1)` also bends a pixel that is already above the knee: at Y0 = 0.87 a
 *    dodge of a vanishing amount lands on 0.844, a luminance step at the soft rim of every stroke on
 *    bright areas. Here an SDR pixel is treated as already shouldered, so `Y_out =
 *    shoulder(2^de * inverse_shoulder(Y0))`: identical to the spec whenever Y0 is below the knee,
 *    continuous in `de` everywhere, and composable (two dodges equal one of the summed stops). A
 *    burn skips the shoulder entirely; it exists to stop a dodge clipping, and applying it to a burn
 *    would leave highlights nearly immune to burning.
 *  - The gamut clip is a bisection along a segment from an in-gamut ANCHOR to the target, both in the
 *    pixel's hue plane. A burn uses the plain scaled pixel k * rgb as anchor (same lightness, so this
 *    is the constant-lightness chroma clip, but bracketed); a dodge uses the input pixel, so a clipped
 *    dodge lands between input and target and never darkens. A bisection from the grey axis (Ottosson's
 *    `gamut_clip_preserve_chroma` projection) is NOT used: near the blue primary the sRGB gamut is not
 *    star-shaped around the axis in Oklab, the hue ray leaves the gamut and re-enters at the vertex,
 *    and the grey-axis bisection lands on the wrong branch (review PEMSG-509: a saturated blue under
 *    a vanishing burn lost 15 % chroma and gained 8 % luminance). It only runs for pixels that are
 *    actually out of gamut.
 */

export type LinearRgb = { r: number; g: number; b: number };
export type Oklab = { L: number; a: number; b: number };
/** `h` is in degrees, `[0, 360)`. */
export type Oklch = { L: number; C: number; h: number };

export type ToneRange = 'shadows' | 'midtones' | 'highlights';
export type SpongeMode = 'vibrance' | 'saturate' | 'desaturate';

/** Linear luminance above which a protected dodge rolls off towards 1 instead of clipping. */
export const SHOULDER_KNEE = 0.78;
/** Damping exponent of the Hunt-style chroma compensation. */
export const HUNT_EXPONENT = 0.35;
/** Oklch chroma at which vibrance has stopped adding saturation. */
export const VIBRANCE_CHROMA_REFERENCE = 0.25;
/** Centre and width (degrees, Oklch hue) of the skin window vibrance backs off in. */
export const SKIN_HUE_CENTER_DEG = 46;
export const SKIN_HUE_SIGMA_DEG = 18;
/** Upper bound the spec gives for one full wash, in stops. */
export const MAX_EXPOSURE_EV = 2;

const EPSILON = 1e-9;
/** Oklab chroma below which a colour counts as neutral (float noise on a grey is around 1e-8). */
const NEUTRAL_CHROMA = 1e-5;
/** Output luminance the inverse shoulder is capped at, so white stays finite and dodgeable. */
const SHOULDER_INVERSE_CEILING = 1 - 1e-4;
const GAMUT_ITERATIONS = 24;
const AT_LIGHTNESS_SCAN_STEPS = 16;
/** Bisections after the scan: 1/16 of the chroma halved 14 times is finer than any 8-bit step. */
const AT_LIGHTNESS_ITERATIONS = 14;
/** Chroma a dodge may give up at a gamut corner per unit of Oklab lightness it gains. */
const DODGE_CHROMA_LOSS_PER_LIGHTNESS = 8;
/** Sponge: per-channel excursion (linear light) below which an out-of-gamut colour is just clamped. */
const NEAR_GAMUT_TOLERANCE = 2e-3;

const clamp01 = (value: number): number => (value > 0 ? (value < 1 ? value : 1) : 0);

export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (!(edge1 > edge0)) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** Signed shortest difference between two angles in degrees, as an absolute value in [0, 180]. */
export function angleDiffDeg(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

// --- sRGB transfer ---------------------------------------------------------------------------

export function srgbToLinear(value: number): number {
  const v = clamp01(value);
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgb(value: number): number {
  const v = clamp01(value);
  return v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
}

let srgb8Table: Float32Array | undefined;
/** Encoded 0..255 byte to linear light 0..1, via a lazily built 256-entry table. */
export function srgb8ToLinear(value: number): number {
  if (!srgb8Table) {
    srgb8Table = new Float32Array(256);
    for (let i = 0; i < 256; i++) srgb8Table[i] = srgbToLinear(i / 255);
  }
  return srgb8Table[Math.min(255, Math.max(0, Math.round(value)))]!;
}

export function linearToSrgb8(value: number): number {
  return Math.round(linearToSrgb(value) * 255);
}

// --- Oklab (Ottosson, 2020) ------------------------------------------------------------------

export function linearRgbToOklab({ r, g, b }: LinearRgb): Oklab {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

export function oklabToLinearRgb({ L, a, b }: Oklab): LinearRgb {
  const l1 = L + 0.3963377774 * a + 0.2158037573 * b;
  const m1 = L - 0.1055613458 * a - 0.0638541728 * b;
  const s1 = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l1 * l1 * l1;
  const m = m1 * m1 * m1;
  const s = s1 * s1 * s1;
  return {
    r: 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    g: -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    b: -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  };
}

export function oklabToOklch({ L, a, b }: Oklab): Oklch {
  const C = Math.hypot(a, b);
  const h = C < EPSILON ? 0 : ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  return { L, C, h };
}

export function oklchToOklab({ L, C, h }: Oklch): Oklab {
  const radians = (h * Math.PI) / 180;
  return { L, a: C * Math.cos(radians), b: C * Math.sin(radians) };
}

/** Rec.709 / sRGB-primaries relative luminance of linear RGB. */
export function linearLuminance({ r, g, b }: LinearRgb): number {
  return 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
}

// --- Gamut -----------------------------------------------------------------------------------

function inGamut(rgb: LinearRgb, upper: number, slack = 1e-7): boolean {
  return (
    rgb.r >= -slack &&
    rgb.g >= -slack &&
    rgb.b >= -slack &&
    rgb.r <= upper + slack &&
    rgb.g <= upper + slack &&
    rgb.b <= upper + slack
  );
}

function clampRgb(rgb: LinearRgb, upper: number): LinearRgb {
  return {
    r: Math.min(upper, Math.max(0, rgb.r)),
    g: Math.min(upper, Math.max(0, rgb.g)),
    b: Math.min(upper, Math.max(0, rgb.b)),
  };
}

/**
 * Linear RGB for the colour at lightness `L` with chroma direction `(a, b)`, reduced along chroma
 * (constant L, constant hue) until every channel lies in `[0, upper]`. `upper = Infinity` only
 * enforces the lower bound, for scene-referred (HDR) data.
 */
export function gamutClipOklab(L: number, a: number, b: number, upper = 1, anchor?: Oklab, tolerance = 0): LinearRgb {
  const direct = oklabToLinearRgb({ L, a, b });
  // A hair outside (round-trip error, or the sliver the blue primary's hue ray bows out by) is
  // clamped per channel: the nearest in-gamut colour is then within the tolerance, whereas the
  // anchored clip below would snap such a pixel back to its anchor and jump when it re-enters.
  if (inGamut(direct, upper, Math.max(1e-7, tolerance))) return clampRgb(direct, upper);

  // Anchored clip: bisect on the segment from a colour KNOWN to be in gamut to the target. The
  // sRGB gamut is not star-shaped around the grey axis in Oklab near the blue primary (the hue
  // ray bows out of gamut and comes back at the vertex), so a bisection that starts at the grey
  // axis can lock onto the wrong branch and desaturate a pixel that was exactly in gamut. The
  // anchored bracket shrinks to the anchor as the edit shrinks, so the result is continuous in
  // the edit strength. A segment between two points of one hue plane stays in that plane.
  // The anchor is in gamut by construction; the Oklab round trip can miss by ~1.3e-7, so use a
  // slack well above that (a tighter one sent ~370 face-tone burn anchors to the fallback path).
  if (anchor && inGamut(oklabToLinearRgb(anchor), upper, 1e-6)) {
    let low = 0;
    let high = 1;
    for (let i = 0; i < GAMUT_ITERATIONS; i++) {
      const mid = (low + high) / 2;
      const probe = oklabToLinearRgb({
        L: anchor.L + (L - anchor.L) * mid,
        a: anchor.a + (a - anchor.a) * mid,
        b: anchor.b + (b - anchor.b) * mid,
      });
      if (inGamut(probe, upper)) low = mid;
      else high = mid;
    }
    return clampRgb(
      oklabToLinearRgb({
        L: anchor.L + (L - anchor.L) * low,
        a: anchor.a + (a - anchor.a) * low,
        b: anchor.b + (b - anchor.b) * low,
      }),
      upper
    );
  }

  // Even the neutral axis is out of range: nothing to do with chroma, so clamp the grey.
  const grey = oklabToLinearRgb({ L, a: 0, b: 0 });
  if (!inGamut(grey, upper)) return clampRgb(grey, upper);

  let low = 0;
  let high = 1;
  for (let i = 0; i < GAMUT_ITERATIONS; i++) {
    const mid = (low + high) / 2;
    if (inGamut(oklabToLinearRgb({ L, a: a * mid, b: b * mid }), upper)) low = mid;
    else high = mid;
  }
  return clampRgb(oklabToLinearRgb({ L, a: a * low, b: b * low }), upper);
}

/**
 * The most chromatic in-gamut colour at lightness `L` along the hue direction `(a, b)`: the target
 * itself when it is in gamut, otherwise the largest chroma scale in `[0, 1]` that is. Scans down
 * from the full chroma instead of bisecting up from grey, because the sRGB gamut is not star-shaped
 * around the grey axis near the blue primary and a bisection can lock onto the wrong branch.
 */
export function gamutClipAtLightness(L: number, a: number, b: number, upper = 1): LinearRgb {
  return clipAtLightness(L, a, b, upper).rgb;
}

/** `gamutClipAtLightness` plus the chroma scale it kept, 1 meaning the target was in gamut. */
function clipAtLightness(L: number, a: number, b: number, upper: number): { rgb: LinearRgb; scale: number } {
  const direct = oklabToLinearRgb({ L, a, b });
  if (inGamut(direct, upper, 1e-6)) return { rgb: clampRgb(direct, upper), scale: 1 };

  const grey = oklabToLinearRgb({ L, a: 0, b: 0 });
  if (!inGamut(grey, upper, 1e-6)) return { rgb: clampRgb(grey, upper), scale: 0 };

  let outside = 1;
  let inside = 0;
  for (let step = 1; step <= AT_LIGHTNESS_SCAN_STEPS; step++) {
    const scale = 1 - step / AT_LIGHTNESS_SCAN_STEPS;
    if (oklabInGamut(L, a * scale, b * scale, upper, 1e-6)) {
      inside = scale;
      break;
    }
    outside = scale;
  }
  for (let i = 0; i < AT_LIGHTNESS_ITERATIONS; i++) {
    const mid = (inside + outside) / 2;
    if (oklabInGamut(L, a * mid, b * mid, upper, 1e-6)) inside = mid;
    else outside = mid;
  }
  return { rgb: clampRgb(oklabToLinearRgb({ L, a: a * inside, b: b * inside }), upper), scale: inside };
}

/** `inGamut(oklabToLinearRgb(...))` without the allocation: the hot loop of the dodge clip. */
function oklabInGamut(L: number, a: number, b: number, upper: number, slack: number): boolean {
  const l1 = L + 0.3963377774 * a + 0.2158037573 * b;
  const m1 = L - 0.1055613458 * a - 0.0638541728 * b;
  const s1 = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l1 * l1 * l1;
  const m = m1 * m1 * m1;
  const s = s1 * s1 * s1;
  const hi = upper + slack;
  const lo = -slack;
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  if (r < lo || r > hi) return false;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  if (g < lo || g > hi) return false;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return bl >= lo && bl <= hi;
}

// --- Tonal range weights and shoulder --------------------------------------------------------

/**
 * Shadows / midtones / highlights weights at Oklab lightness `L` (SDR 0..1, HDR above 1). They are
 * non-negative and sum to exactly 1 for every `L`.
 */
export function tonalRangeWeights(L: number): Record<ToneRange, number> {
  const shadows = (1 - smoothstep(0.15, 0.55, L)) ** 2;
  const highlights = smoothstep(0.45, 0.88, L) ** 2;
  return { shadows, midtones: Math.max(0, 1 - shadows - highlights), highlights };
}

/** Identity up to `knee`, then a rational roll-off that is C1-continuous there and tends to 1. */
export function filmicShoulder(Y: number, knee = SHOULDER_KNEE): number {
  if (Y <= knee) return Y;
  const over = Y - knee;
  const room = 1 - knee;
  return knee + (room * over) / (room + over);
}

/**
 * The scene luminance `filmicShoulder` displays as `Y`. Identity up to `knee`; capped just below 1
 * so a pure white maps to a large finite value instead of infinity.
 */
export function filmicShoulderInverse(Y: number, knee = SHOULDER_KNEE): number {
  if (Y <= knee) return Y;
  const shown = Math.min(Y, SHOULDER_INVERSE_CEILING);
  return knee + ((1 - knee) * (shown - knee)) / (1 - shown);
}

// --- Dodge / Burn ----------------------------------------------------------------------------

export type ExposureOptions = Readonly<{
  /** Hue lock, shoulder and Hunt chroma. Default true. False is a plain linear gain, clamped. */
  protectTones?: boolean;
  /** HDR data: no shoulder, no chroma roll-off, no upper clip. Default false. */
  sceneReferred?: boolean;
}>;

/**
 * Exposure change of `deltaEV` stops with hue lock, `lab0` being `linearRgbToOklab(rgb)`. Returns
 * `rgb` itself when `deltaEV` is zero.
 */
function exposeWithLab(rgb: LinearRgb, lab0: Oklab, deltaEV: number, options: ExposureOptions): LinearRgb {
  if (!(Math.abs(deltaEV) > EPSILON)) return rgb;
  const sceneReferred = options.sceneReferred === true;
  const upper = sceneReferred ? Infinity : 1;
  const gain = 2 ** deltaEV;

  if (options.protectTones === false) {
    return clampRgb({ r: rgb.r * gain, g: rgb.g * gain, b: rgb.b * gain }, upper);
  }

  const Y0 = linearLuminance(rgb);
  if (!(Y0 > EPSILON)) return clampRgb({ r: rgb.r * gain, g: rgb.g * gain, b: rgb.b * gain }, upper);

  // Total linear gain after the shoulder. Scaling linear RGB by k scales Oklab (L, a, b) by cbrt(k).
  let k = gain;
  if (!sceneReferred && gain > 1) {
    k = filmicShoulder(gain * filmicShoulderInverse(Y0)) / Y0;
  }
  const L1 = lab0.L * Math.cbrt(k);

  const C0 = Math.hypot(lab0.a, lab0.b);
  if (C0 < NEUTRAL_CHROMA) return gamutClipOklab(L1, 0, 0, upper);

  let chromaScale = (Math.max(L1, 0.02) / Math.max(lab0.L, 0.02)) ** HUNT_EXPONENT;
  if (!sceneReferred) {
    const before = 1 - smoothstep(0.85, 1, lab0.L);
    const after = 1 - smoothstep(0.85, 1, L1);
    chromaScale *= before <= 1e-6 ? 1 : Math.min(1, after / before);
  }
  const a1 = lab0.a * chromaScale;
  const b1 = lab0.b * chromaScale;
  if (k < 1) {
    // Burn. The plain scaled pixel k * rgb is in gamut and sits at the same lightness L1, so
    // it is the anchor: a burn never lifts luminance, and tends to the input as k tends to 1.
    const scale = Math.cbrt(k);
    return gamutClipOklab(L1, a1, b1, upper, { L: L1, a: lab0.a * scale, b: lab0.b * scale });
  }
  // Dodge. When the full target is out of gamut (a saturated colour has no room above it), the
  // result keeps the target LIGHTNESS and the hue and gives up chroma, the way Photoshop's dodge
  // washes a saturated colour toward white. Stopping at the input instead (an anchored clip, as a
  // burn needs) leaves such a pixel untouched, which is a no-op the user can see.
  const clipped = clipAtLightness(L1, a1, b1, upper);
  if (clipped.scale >= 1) return clipped.rgb;
  // At a gamut corner (the blue primary above all) the hue ray leaves the gamut at once, so the
  // chroma kept falls by tens of percent for a vanishing lightness gain, and the result would
  // jump away from the input as the edit tends to zero. Bound how much chroma may be given up per
  // unit of lightness gained by blending toward the clipped colour in linear light (a convex mix
  // stays in gamut): the blend is 1 whenever the loss is small and tends to 0 with the edit.
  const chromaLost = (1 - clipped.scale) * Math.hypot(a1, b1);
  const blend = Math.min(1, (DODGE_CHROMA_LOSS_PER_LIGHTNESS * Math.max(0, L1 - lab0.L)) / chromaLost);
  return {
    r: rgb.r + (clipped.rgb.r - rgb.r) * blend,
    g: rgb.g + (clipped.rgb.g - rgb.g) * blend,
    b: rgb.b + (clipped.rgb.b - rgb.b) * blend,
  };
}

/** Exposure change of `deltaEV` stops on one linear RGB pixel. */
export function exposeLinearRgb(rgb: LinearRgb, deltaEV: number, options: ExposureOptions = {}): LinearRgb {
  return exposeWithLab(rgb, linearRgbToOklab(rgb), deltaEV, options);
}

export type DodgeBurnParams = ExposureOptions &
  Readonly<{
    tool: 'dodge' | 'burn';
    range: ToneRange;
    /** Stops for a full-weight pixel, clamped to `0..MAX_EXPOSURE_EV`. */
    exposureEV: number;
    /** Stroke coverage `W` at this pixel, 0..1. */
    weight: number;
  }>;

const BAND_LUT_SIZE = 1024;
/** Fraction of the largest slope that still keeps a tone curve strictly rising. */
const MONOTONE_SLOPE_MARGIN = 0.95;
const bandLutCache = new Map<string, Float64Array>();
let lastBandLut: { key: string; lut: Float64Array } | null = null;

/**
 * The tonal-range weight of `range` at Oklab lightness `L = i / (size - 1)`, tilted so that the
 * dodge or burn it drives never reverses the order of two tones.
 *
 * The plain band falls away faster with luminance than a large exposure grows the gain, so at high
 * Exposure a brighter input would come out darker than a dimmer one (a solarised ridge in a
 * gradient). A tone curve `ln Y' = ln Y + ln 2 * EV * band` is non-decreasing iff its stop shift
 * changes by at most `1 / ln 2` per unit of `ln Y` in the direction that would flatten it. Where the
 * band would break that limit the shift is instead held at the limit: the dodge keeps a gently
 * falling tail, the burn a gently rising lead, so the effect leaks a little past its range at high
 * exposure and the curve stays monotone. At low exposure the limit is never reached and the band is
 * returned unchanged.
 */
function buildBandLut(tool: 'dodge' | 'burn', range: ToneRange, exposureEV: number): Float64Array {
  const lut = new Float64Array(BAND_LUT_SIZE);
  const lnY = (index: number) => 3 * Math.log(Math.max(index / (BAND_LUT_SIZE - 1), 1e-4));
  for (let i = 0; i < BAND_LUT_SIZE; i++) lut[i] = tonalRangeWeights(i / (BAND_LUT_SIZE - 1))[range];
  const perStop = MONOTONE_SLOPE_MARGIN / Math.LN2 / exposureEV;
  if (tool === 'dodge') {
    // The shift may fall by at most `perStop` per unit of ln Y: sweep up, lifting a too-steep fall.
    for (let i = 1; i < BAND_LUT_SIZE; i++) {
      lut[i] = Math.max(lut[i]!, lut[i - 1]! - perStop * (lnY(i) - lnY(i - 1)));
    }
  } else {
    // The burn may grow by at most `perStop` per unit of ln Y: sweep down, lifting a too-steep rise.
    for (let i = BAND_LUT_SIZE - 2; i >= 0; i--) {
      lut[i] = Math.max(lut[i]!, lut[i + 1]! - perStop * (lnY(i + 1) - lnY(i)));
    }
  }
  return lut;
}

function bandLutFor(tool: 'dodge' | 'burn', range: ToneRange, exposureEV: number): Float64Array {
  const key = `${tool}|${range}|${exposureEV}`;
  if (lastBandLut?.key === key) return lastBandLut.lut;
  let lut = bandLutCache.get(key);
  if (!lut) {
    if (bandLutCache.size >= 32) bandLutCache.clear();
    lut = buildBandLut(tool, range, exposureEV);
    bandLutCache.set(key, lut);
  }
  lastBandLut = { key, lut };
  return lut;
}

function monotoneBand(lut: Float64Array, L: number): number {
  const position = Math.min(1, Math.max(0, L)) * (BAND_LUT_SIZE - 1);
  const index = Math.min(BAND_LUT_SIZE - 2, Math.floor(position));
  const fraction = position - index;
  return lut[index]! + (lut[index + 1]! - lut[index]!) * fraction;
}

/**
 * One dodge or burn step on a linear RGB pixel. Returns `rgb` itself when it changes nothing.
 *
 * The brush coverage `weight` is the OPACITY of the effect, as for any Photoshop brush: the pixel is
 * the convex mix of the input and the full-coverage result in linear light. A soft edge therefore
 * fades smoothly and stays in gamut, whatever the colour (scaling the exposure by the coverage
 * instead is discontinuous at a gamut corner, and showed as a halo on saturated colours).
 */
export function dodgeBurnLinear(rgb: LinearRgb, params: DodgeBurnParams): LinearRgb {
  const weight = clamp01(Number.isFinite(params.weight) ? params.weight : 0);
  if (!(weight > 0)) return rgb;
  const exposure = Math.min(MAX_EXPOSURE_EV, Math.max(0, Number.isFinite(params.exposureEV) ? params.exposureEV : 0));
  if (!(exposure > 0)) return rgb;

  const lab0 = linearRgbToOklab(rgb);
  const band = monotoneBand(bandLutFor(params.tool, params.range, exposure), lab0.L);
  if (!(band > 0)) return rgb;

  const deltaEV = (params.tool === 'dodge' ? 1 : -1) * exposure * band;
  const full = exposeWithLab(rgb, lab0, deltaEV, params);
  if (full === rgb || weight >= 1) return full;
  return {
    r: rgb.r + (full.r - rgb.r) * weight,
    g: rgb.g + (full.g - rgb.g) * weight,
    b: rgb.b + (full.b - rgb.b) * weight,
  };
}

// --- Sponge ----------------------------------------------------------------------------------

export type SpongeParams = Readonly<{
  mode: SpongeMode;
  /** 0..1. */
  strength: number;
  /** Stroke coverage `W` at this pixel, 0..1. */
  weight: number;
}>;

/** Multiplier on chroma that vibrance leaves at hue `hueDeg`: down to 0.35 in the skin window. */
export function skinProtection(hueDeg: number): number {
  const diff = angleDiffDeg(hueDeg, SKIN_HUE_CENTER_DEG);
  return 1 - 0.65 * Math.exp(-(diff * diff) / (2 * SKIN_HUE_SIGMA_DEG * SKIN_HUE_SIGMA_DEG));
}

/** One sponge step on a linear RGB pixel (lightness and hue held). Returns `rgb` when unchanged. */
export function spongeLinear(rgb: LinearRgb, params: SpongeParams): LinearRgb {
  const weight = clamp01(Number.isFinite(params.weight) ? params.weight : 0);
  const strength = clamp01(Number.isFinite(params.strength) ? params.strength : 0);
  const amount = weight * strength;
  if (!(amount > 0)) return rgb;

  const lab = linearRgbToOklab(rgb);
  const C0 = Math.hypot(lab.a, lab.b);
  if (C0 < NEUTRAL_CHROMA) return rgb;

  let factor: number;
  if (params.mode === 'vibrance') {
    const hue = oklabToOklch(lab).h;
    const vivid = 1 - clamp01(C0 / VIBRANCE_CHROMA_REFERENCE);
    factor = 1 + amount * skinProtection(hue) * vivid * vivid;
  } else if (params.mode === 'saturate') {
    factor = 1 + amount;
  } else {
    factor = 1 - amount;
  }
  if (factor === 1) return rgb;
  // Anchor the clip at the source colour (known in gamut) so it is continuous in the strength;
  // a grey-axis bisection can pick the wrong branch near the blue primary.
  return gamutClipOklab(lab.L, lab.a * factor, lab.b * factor, 1, lab, NEAR_GAMUT_TOLERANCE);
}

// --- ImageData adapter -----------------------------------------------------------------------

export type ToneOperation =
  ({ kind: 'dodgeBurn' } & Omit<DodgeBurnParams, 'weight'>) | ({ kind: 'sponge' } & Omit<SpongeParams, 'weight'>);

/**
 * Apply `operation` in place to straight (non-premultiplied) sRGB RGBA bytes, with `weights` the
 * per-pixel stroke coverage (`width * height` entries, e.g. from `buildStrokeCoverage`). Pixels
 * with zero weight, zero alpha, or an operation that changes nothing are left byte-identical, and
 * alpha is never written. Only the pixels that fit in `data` are visited.
 */
export function applyToneToRgba8(
  data: Uint8ClampedArray,
  size: Readonly<{ width: number; height: number }>,
  weights: ArrayLike<number>,
  operation: ToneOperation
): void {
  // Never read or write past the buffer: a size larger than `data` would otherwise feed
  // `undefined` channels through the colour maths and write NaN (stored as 0) into the image.
  const count = Math.min(
    Math.max(0, Math.floor(size.width)) * Math.max(0, Math.floor(size.height)),
    Math.floor(data.length / 4)
  );
  for (let i = 0; i < count; i++) {
    const weight = weights[i]!;
    if (!(weight > 0)) continue;
    const o = i * 4;
    if (data[o + 3] === 0) continue;

    const rgb: LinearRgb = {
      r: srgb8ToLinear(data[o]!),
      g: srgb8ToLinear(data[o + 1]!),
      b: srgb8ToLinear(data[o + 2]!),
    };
    const next =
      operation.kind === 'dodgeBurn'
        ? dodgeBurnLinear(rgb, { ...operation, weight })
        : spongeLinear(rgb, { ...operation, weight });
    if (next === rgb) continue;

    data[o] = linearToSrgb8(next.r);
    data[o + 1] = linearToSrgb8(next.g);
    data[o + 2] = linearToSrgb8(next.b);
  }
}
