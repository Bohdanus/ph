/**
 * Local atmospheric dehaze bake: a CPU reference for the tonal spec's Dehaze slice (PEWORK-206).
 *
 * Haze model: I = J * t + A * (1 - t). With a dark-channel estimate of the transmission t and an
 * atmospheric light A, the scene is recovered as J = (I - A) / max(t, T_FLOOR) + A.
 *
 * The expensive part (dark channel, atmospheric light, guided refinement) depends only on the source
 * pixels, so it is baked once into a {@link DehazeBake}. {@link applyDehaze} then runs per strength in a
 * single pass, so dragging a strength slider never recomputes the transmission.
 *
 * Arithmetic runs on the encoded 8-bit values scaled to 0..1, the convention of the dark channel prior
 * (He, Sun, Tang, 2009). Alpha is never touched; colour is treated as straight (non-premultiplied)
 * ImageData. No host dependencies, no wiring into any tool.
 *
 * Choices the spec leaves open, each covered by a test:
 * - Strength blends the transmission, t_s = 1 - strength * (1 - t), rather than the output. Strength 0 is
 *   an exact identity and strength 1 is the full recovery; in between the recovery stays physically
 *   consistent instead of cross-fading two images.
 * - Atmospheric light is the brightest source pixel among the top 0.2 percent of the dark channel, so a
 *   bright white object alone does not define it. An override lets tiles share one A.
 * - The floor on t is applied after the strength blend, so a hazy-white region cannot be divided by ~0.
 */

export type Rgb = readonly [number, number, number];

export type DehazeBake = Readonly<{
  width: number;
  height: number;
  /** Refined transmission per pixel, each in [0, 1]. */
  transmission: Float32Array;
  /** Atmospheric light in 0..1, each component at least {@link MIN_ATMOSPHERE}. */
  atmosphere: Rgb;
}>;

export type BakeOptions = Readonly<{
  /** Dark-channel patch edge in pixels; odd. Default 15. */
  patchSize?: number;
  /** Fraction of the haziest pixels used to pick A. Default 0.002. */
  atmosphereFraction?: number;
  /** Shared atmospheric light (0..1 per channel) so tiles agree; skips the estimate. */
  atmosphere?: Rgb;
  /** Fraction of haze removed at full strength. Default 0.95; 1 can over-darken the sky. */
  omega?: number;
  /** Guided filter radius in pixels. Default 24. */
  guidedRadius?: number;
  /** Guided filter regularisation. Default 1e-4. */
  guidedEpsilon?: number;
  /** Refuse inputs above this many pixels. Default {@link DEFAULT_MAX_PIXELS}. */
  maxPixels?: number;
}>;

export const DEFAULT_PATCH_SIZE = 15;
export const DEFAULT_ATMOSPHERE_FRACTION = 0.002;
export const DEFAULT_OMEGA = 0.95;
export const DEFAULT_GUIDED_RADIUS = 24;
export const DEFAULT_GUIDED_EPSILON = 1e-4;
/** Floor on the transmission used in the division. */
export const T_FLOOR = 0.12;
/** Keeps I / A finite when a channel of A is zero. */
export const MIN_ATMOSPHERE = 1 / 255;
/** The bake holds a few float planes, so very large frames are refused rather than OOM. */
export const DEFAULT_MAX_PIXELS = 40_000_000;

function assertImage(data: ArrayLike<number>, width: number, height: number, maxPixels: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`dehaze: size must be positive integers, got ${width}x${height}`);
  }
  if (width * height > maxPixels) {
    throw new RangeError(`dehaze: ${width}x${height} exceeds the ${maxPixels} pixel limit`);
  }
  if (data.length !== width * height * 4) {
    throw new RangeError(`dehaze: expected ${width * height * 4} RGBA values, got ${data.length}`);
  }
}

function finiteIn(value: number | undefined, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`dehaze: ${name} must be within [${min}, ${max}], got ${value}`);
  }
  return value;
}

/** Sliding-window minimum along one axis with the window clamped at the borders. */
function minFilterAxis(
  src: Float32Array,
  dst: Float32Array,
  w: number,
  h: number,
  radius: number,
  horizontal: boolean
) {
  const lines = horizontal ? h : w;
  const length = horizontal ? w : h;
  const stride = horizontal ? 1 : w;
  const lineStride = horizontal ? w : 1;
  for (let line = 0; line < lines; line++) {
    const base = line * lineStride;
    for (let i = 0; i < length; i++) {
      const lo = Math.max(0, i - radius);
      const hi = Math.min(length - 1, i + radius);
      let m = Infinity;
      for (let j = lo; j <= hi; j++) {
        const v = src[base + j * stride]!;
        if (v < m) m = v;
      }
      dst[base + i * stride] = m;
    }
  }
}

/**
 * Per-pixel minimum over RGB of I / A, then the minimum over a patch. Alpha is ignored. Windows are clamped
 * at the borders. Values can exceed 1 when A is below the pixel (I > A); the bake clamps before use.
 */
export function darkChannel(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  patchSize: number = DEFAULT_PATCH_SIZE,
  atmosphere: Rgb = [1, 1, 1]
): Float32Array {
  assertImage(rgba, width, height, Number.MAX_SAFE_INTEGER);
  if (!Number.isInteger(patchSize) || patchSize < 1 || patchSize % 2 === 0) {
    throw new RangeError(`dehaze: patchSize must be a positive odd integer, got ${patchSize}`);
  }
  const n = width * height;
  const minRgb = new Float32Array(n);
  const ar = Math.max(atmosphere[0], MIN_ATMOSPHERE);
  const ag = Math.max(atmosphere[1], MIN_ATMOSPHERE);
  const ab = Math.max(atmosphere[2], MIN_ATMOSPHERE);
  for (let p = 0, o = 0; p < n; p++, o += 4) {
    minRgb[p] = Math.min(rgba[o]! / 255 / ar, rgba[o + 1]! / 255 / ag, rgba[o + 2]! / 255 / ab);
  }
  const radius = (patchSize - 1) >> 1;
  const tmp = new Float32Array(n);
  minFilterAxis(minRgb, tmp, width, height, radius, true);
  minFilterAxis(tmp, minRgb, width, height, radius, false);
  return minRgb;
}

/** Colour of the most intense source pixel among those with the highest dark-channel values. */
export function estimateAtmosphere(
  rgba: ArrayLike<number>,
  dark: Float32Array,
  fraction: number = DEFAULT_ATMOSPHERE_FRACTION
): Rgb {
  const n = dark.length;
  const count = Math.max(1, Math.ceil(n * fraction));
  // Select the `count` largest dark-channel values without sorting every pixel: histogram them.
  const BINS = 4096;
  const hist = new Uint32Array(BINS);
  for (let p = 0; p < n; p++) hist[Math.min(BINS - 1, Math.floor(Math.min(1, dark[p]!) * (BINS - 1)))]!++;
  let bin = BINS - 1;
  for (let taken = 0; bin > 0; bin--) {
    taken += hist[bin]!;
    if (taken >= count) break;
  }
  let best = -1;
  let bestIntensity = -1;
  for (let p = 0; p < n; p++) {
    if (Math.floor(Math.min(1, dark[p]!) * (BINS - 1)) < bin) continue;
    const o = p * 4;
    const intensity = rgba[o]! + rgba[o + 1]! + rgba[o + 2]!;
    if (intensity > bestIntensity) {
      bestIntensity = intensity;
      best = o;
    }
  }
  const o = best < 0 ? 0 : best;
  return [
    Math.max(rgba[o]! / 255, MIN_ATMOSPHERE),
    Math.max(rgba[o + 1]! / 255, MIN_ATMOSPHERE),
    Math.max(rgba[o + 2]! / 255, MIN_ATMOSPHERE),
  ];
}

/** Box mean with a window clamped at the borders, normalised by the real window size. */
function boxMean(src: Float64Array, w: number, h: number, r: number): Float64Array {
  const tmp = new Float64Array(w * h);
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    const init = Math.min(w - 1, r);
    for (let x = 0; x <= init; x++) sum += src[row + x]!;
    for (let x = 0; x < w; x++) {
      const lo = x - r - 1;
      const hi = x + r;
      if (x > 0) {
        if (hi < w) sum += src[row + hi]!;
        if (lo >= 0) sum -= src[row + lo]!;
      }
      tmp[row + x] = sum / (Math.min(w - 1, x + r) - Math.max(0, x - r) + 1);
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    const init = Math.min(h - 1, r);
    for (let y = 0; y <= init; y++) sum += tmp[y * w + x]!;
    for (let y = 0; y < h; y++) {
      const lo = y - r - 1;
      const hi = y + r;
      if (y > 0) {
        if (hi < h) sum += tmp[hi * w + x]!;
        if (lo >= 0) sum -= tmp[lo * w + x]!;
      }
      out[y * w + x] = sum / (Math.min(h - 1, y + r) - Math.max(0, y - r) + 1);
    }
  }
  return out;
}

/** Guided filter (He et al.) with a single-channel guide. Returns `input` smoothed along the guide's edges. */
export function guidedFilter(
  guide: Float32Array,
  input: Float32Array,
  width: number,
  height: number,
  radius: number = DEFAULT_GUIDED_RADIUS,
  epsilon: number = DEFAULT_GUIDED_EPSILON
): Float32Array {
  const n = width * height;
  if (guide.length !== n || input.length !== n) throw new RangeError('dehaze: guide and input must be width*height');
  const I = Float64Array.from(guide);
  const P = Float64Array.from(input);
  const II = new Float64Array(n);
  const IP = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    II[i] = I[i]! * I[i]!;
    IP[i] = I[i]! * P[i]!;
  }
  const mI = boxMean(I, width, height, radius);
  const mP = boxMean(P, width, height, radius);
  const mII = boxMean(II, width, height, radius);
  const mIP = boxMean(IP, width, height, radius);
  const a = new Float64Array(n);
  const b = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const variance = mII[i]! - mI[i]! * mI[i]!;
    const covariance = mIP[i]! - mI[i]! * mP[i]!;
    a[i] = covariance / (Math.max(variance, 0) + epsilon);
    b[i] = mP[i]! - a[i]! * mI[i]!;
  }
  const mA = boxMean(a, width, height, radius);
  const mB = boxMean(b, width, height, radius);
  const q = new Float32Array(n);
  for (let i = 0; i < n; i++) q[i] = mA[i]! * I[i]! + mB[i]!;
  return q;
}

/** Bake the transmission and atmospheric light once; pass the result to {@link applyDehaze}. */
export function bakeDehaze(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  options: BakeOptions = {}
): DehazeBake {
  assertImage(rgba, width, height, options.maxPixels ?? DEFAULT_MAX_PIXELS);
  const patchSize = options.patchSize ?? DEFAULT_PATCH_SIZE;
  const fraction = finiteIn(options.atmosphereFraction, DEFAULT_ATMOSPHERE_FRACTION, 1e-6, 1, 'atmosphereFraction');
  const omega = finiteIn(options.omega, DEFAULT_OMEGA, 0, 1, 'omega');
  const radius = finiteIn(options.guidedRadius, DEFAULT_GUIDED_RADIUS, 1, 4096, 'guidedRadius');
  const epsilon = finiteIn(options.guidedEpsilon, DEFAULT_GUIDED_EPSILON, 1e-9, 1, 'guidedEpsilon');

  let atmosphere: Rgb;
  if (options.atmosphere) {
    if (options.atmosphere.length !== 3) throw new RangeError('dehaze: atmosphere must have three components');
    atmosphere = [
      Math.max(finiteIn(options.atmosphere[0], 1, 0, 1, 'atmosphere[0]'), MIN_ATMOSPHERE),
      Math.max(finiteIn(options.atmosphere[1], 1, 0, 1, 'atmosphere[1]'), MIN_ATMOSPHERE),
      Math.max(finiteIn(options.atmosphere[2], 1, 0, 1, 'atmosphere[2]'), MIN_ATMOSPHERE),
    ];
  } else {
    atmosphere = estimateAtmosphere(rgba, darkChannel(rgba, width, height, patchSize), fraction);
  }

  const dark = darkChannel(rgba, width, height, patchSize, atmosphere);
  const n = width * height;
  const rough = new Float32Array(n);
  const gray = new Float32Array(n);
  for (let p = 0, o = 0; p < n; p++, o += 4) {
    rough[p] = 1 - omega * Math.min(1, dark[p]!);
    gray[p] = (0.299 * rgba[o]! + 0.587 * rgba[o + 1]! + 0.114 * rgba[o + 2]!) / 255;
  }
  const refined = guidedFilter(gray, rough, width, height, Math.round(radius), epsilon);
  for (let p = 0; p < n; p++) refined[p] = Math.min(1, Math.max(0, refined[p]!));
  return { width, height, transmission: refined, atmosphere };
}

/**
 * Recover the scene at `strength` in 0..1 from a bake of the same pixels. Returns a new RGBA buffer;
 * alpha is copied unchanged and strength 0 returns the input values exactly.
 */
export function applyDehaze(rgba: ArrayLike<number>, bake: DehazeBake, strength: number): Uint8ClampedArray {
  const { width, height, transmission, atmosphere } = bake;
  assertImage(rgba, width, height, Number.MAX_SAFE_INTEGER);
  if (!Number.isFinite(strength)) throw new RangeError(`dehaze: strength must be finite, got ${strength}`);
  const s = Math.min(1, Math.max(0, strength));
  const out = new Uint8ClampedArray(rgba.length);
  const n = width * height;
  if (s === 0) {
    for (let i = 0; i < rgba.length; i++) out[i] = rgba[i]!;
    return out;
  }
  const A0 = atmosphere[0] * 255;
  const A1 = atmosphere[1] * 255;
  const A2 = atmosphere[2] * 255;
  for (let p = 0, o = 0; p < n; p++, o += 4) {
    const t = Math.max(T_FLOOR, 1 - s * (1 - transmission[p]!));
    out[o] = (rgba[o]! - A0) / t + A0;
    out[o + 1] = (rgba[o + 1]! - A1) / t + A1;
    out[o + 2] = (rgba[o + 2]! - A2) / t + A2;
    out[o + 3] = rgba[o + 3]!;
  }
  return out;
}
