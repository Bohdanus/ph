/**
 * Blur Gallery CPU references: Field Blur, Iris Blur, Tilt-Shift, Spin Blur and Path Blur, with an
 * optional highlight boost (bokeh-style).
 *
 * A pure, dependency-free reference over 8-bit straight-alpha RGBA. It is a new util with no
 * callers: nothing in the UI, stores or filter pipeline uses it. Photoshop's Blur Gallery
 * algorithms are not published, so nothing here claims equivalence; behaviour is defined by this
 * file and its tests.
 *
 * MODEL. Field, Iris and Tilt-Shift differ only in how the blur radius varies over the image, so
 * each is a *radius field generator* (a Float32Array of per-pixel radii in pixels) feeding one
 * shared gather kernel, `blurWithRadiusField`:
 *
 *   out(p) = sum over taps q of w(q) * c(q)  /  sum over taps q of w(q)
 *
 * taps q being every pixel whose integer offset d from p satisfies dx*dx + dy*dy <= r(p)^2 (a hard
 * disc, not a Gaussian: a normalised R = 5 disc has 81 taps of weight 1/81). Taps outside the
 * image are dropped and the weights renormalised, so edges do not darken.
 *
 *  - Radii below 1 px contain only the centre tap, so such pixels are copied bit-exactly. A radius
 *    field of zeros is therefore an exact identity, and an in-focus region is untouched.
 *  - Foreground-bleed guard (`protectSharp`, default on): a tap q is skipped when d > r(q), i.e.
 *    when q's own blur reach does not extend to p. A sharp subject (r = 0) therefore never
 *    contributes to a blurred neighbour, so its colour cannot halo into the blurred region. With a
 *    uniform radius field the guard is a no-op. A blurred pixel's colour reaches a sharper one only
 *    where that pixel itself has a radius of at least 1 px (below that it is copied), so where the
 *    radius jumps from under 1 px to a blur the edge stays hard from both sides; radii that differ
 *    above 1 px still mix. The radius field is the only depth proxy this reference has.
 *  - Alpha: colour is averaged weighted by alpha (so transparent pixels never tint opaque ones) and
 *    alpha is the plain mean over taps. A neighbourhood with no opaque tap keeps the source RGB.
 *  - Highlight boost: each tap's weight is multiplied by a gain g(L) = 1 + amount * smoothstep(
 *    threshold, 1, L) of its luminance L in the working space (scene-linear for 'linear', the
 *    encoded values for 'srgb'). The gain-weighted mean blur(c*g)/blur(g) is the
 *    "boost before blur, restore after" step in one pass: bright pixels dominate their
 *    neighbourhood (bokeh discs), the result stays inside the range of the inputs, and nothing is
 *    clipped. g is monotonic in L and bounded to [1, 1 + amount]. An already clipped pixel
 *    (L = 1) gets the maximum gain and cannot be boosted further. amount = 0 is a plain blur.
 *  - Working space: 'linear' (default) decodes sRGB to scene-linear before averaging and encodes
 *    after, so a white dot blurred with R = 5 peaks at linear 1/81 of the input; 'srgb' averages
 *    the encoded values directly (darkens highlights; kept for comparison).
 *
 * Spin Blur and Path Blur use a different kernel: a 1-D set of bilinear taps along an arc around a
 * centre (Spin) or along the local tangent of the nearest polyline segment (Path). They share the
 * alpha, highlight and working-space rules; the bleed guard does not apply to them.
 *
 * COST AND MEMORY. The gather is O(pixels * R^2). Radii are clamped to MAX_BLUR_RADIUS (64);
 * line and arc kernels take at most 2 * MAX_BLUR_RADIUS + 1 taps. Images over MAX_BLUR_PIXELS
 * throw. Besides the output image, Spin and Path allocate nothing per pixel. The gather holds one
 * sanitised radius per pixel (4 bytes, 128 MB at the 32 Mpx cap): `blurWithRadiusField` makes that
 * copy of the caller's field, and Field, Iris and Tilt-Shift sanitise the field they generated where
 * it lies. No per-tap or per-row buffers.
 *
 * DETERMINISM. Fixed iteration order and no randomness: identical inputs give identical bytes.
 * Pixel centres are at integer coordinates.
 */

/** Largest blur radius in pixels; larger requests clamp. */
export const MAX_BLUR_RADIUS = 64;
/** Pixel-count cap for any entry point (32 Mpx). */
export const MAX_BLUR_PIXELS = 1 << 25;
/** Largest highlight `amount`. */
export const MAX_HIGHLIGHT_AMOUNT = 32;

export interface BlurImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray | Uint8Array;
}

export type BlurColorSpace = 'linear' | 'srgb';

export interface HighlightBoost {
  /** Extra weight of a fully bright pixel: gain = 1 + amount at luminance 1. 0..MAX_HIGHLIGHT_AMOUNT. */
  readonly amount: number;
  /** Luminance (0..1) in the working space ('linear' or 'srgb' encoded values) where the boost starts. Default 0.5. */
  readonly threshold?: number;
}

export interface BlurOptions {
  /** Highlight boost; omitted or amount 0 means a plain blur. */
  readonly highlight?: HighlightBoost;
  /** Averaging space. Default 'linear'. */
  readonly colorSpace?: BlurColorSpace;
  /** Foreground-bleed guard of the radius-field gather. Default true. */
  readonly protectSharp?: boolean;
}

export interface FieldPin {
  readonly x: number;
  readonly y: number;
  /** Blur radius at the pin, px. */
  readonly radius: number;
}

export interface FieldBlurParams {
  readonly pins: readonly FieldPin[];
  /** Inverse-distance exponent, > 0. Default 2. */
  readonly power?: number;
}

export interface IrisBlurParams {
  readonly cx: number;
  readonly cy: number;
  /** Semi-axes of the in-focus ellipse, px, > 0. */
  readonly rx: number;
  readonly ry: number;
  /** Rotation of the ellipse in degrees; the first semi-axis `rx` points along (cos a, sin a), so a positive angle turns it towards +y (clockwise on screen). Default 0. */
  readonly angleDeg?: number;
  /** Blur radius reached outside the transition, px. */
  readonly radius: number;
  /** Transition width as a fraction of the ellipse (normalised distance 1 to 1 + feather). Default 0.5; 0 = hard edge. */
  readonly feather?: number;
}

export interface TiltShiftParams {
  readonly cx: number;
  readonly cy: number;
  /** Direction of the focus band in degrees (0 = horizontal band); the band runs along (cos a, sin a), a positive angle turning it towards +y (clockwise on screen). Default 0. */
  readonly angleDeg?: number;
  /** Half-width of the sharp band, px. */
  readonly focusHalfWidth: number;
  /** Distance over which the radius rises from 0 to `radius`, px. Default 0 (hard). */
  readonly transition?: number;
  readonly radius: number;
}

export interface SpinBlurParams {
  readonly cx: number;
  readonly cy: number;
  /** Total arc angle swept through each pixel, degrees, clamped to 0..360 (360 is a full circle with every location weighted equally). */
  readonly angleDeg: number;
}

export interface PathBlurParams {
  /** Polyline, at least 2 points; zero-length segments are ignored. */
  readonly points: readonly { readonly x: number; readonly y: number }[];
  /** Blur length along the local tangent, px (total, centred on the pixel). */
  readonly length: number;
  /** Distance from the path beyond which blur fades to 0, px. 0 (default) = uniform everywhere. */
  readonly influence?: number;
}

// --------------------------------------------------------------------------- colour

const DECODE = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  DECODE[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
const IDENTITY = new Float64Array(256);
for (let i = 0; i < 256; i++) IDENTITY[i] = i / 255;

/** sRGB 8-bit value to scene-linear 0..1. */
export function srgb8ToLinear(value: number): number {
  return DECODE[Math.max(0, Math.min(255, Math.round(value)))];
}

/** Scene-linear 0..1 to a rounded, clamped sRGB 8-bit value. */
export function linearToSrgb8(linear: number): number {
  if (!(linear > 0)) return 0;
  if (linear >= 1) return 255;
  const e = linear <= 0.0031308 ? 12.92 * linear : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(e * 255)));
}

function encodeIdentity(v: number): number {
  if (!(v > 0)) return 0;
  if (v >= 1) return 255;
  return Math.round(v * 255);
}

/** Highlight gain for a linear luminance; monotonic, in [1, 1 + amount]. */
export function highlightGain(luminance: number, amount: number, threshold: number): number {
  if (!(amount > 0)) return 1;
  if (threshold >= 1) return luminance >= 1 ? 1 + amount : 1;
  if (!(luminance > threshold)) return 1;
  const t = Math.min(1, (luminance - threshold) / (1 - threshold));
  return 1 + amount * t * t * (3 - 2 * t);
}

interface Space {
  readonly lut: Float64Array;
  readonly encode: (v: number) => number;
  readonly amount: number;
  readonly threshold: number;
}

function resolveSpace(options: BlurOptions | undefined): Space {
  const linear = (options?.colorSpace ?? 'linear') !== 'srgb';
  const rawAmount = options?.highlight?.amount ?? 0;
  const amount = Number.isNaN(rawAmount) ? 0 : Math.max(0, Math.min(MAX_HIGHLIGHT_AMOUNT, rawAmount));
  const rawThreshold = options?.highlight?.threshold ?? 0.5;
  const threshold = Number.isNaN(rawThreshold) ? 0.5 : Math.max(0, Math.min(1, rawThreshold));
  return {
    lut: linear ? DECODE : IDENTITY,
    encode: linear ? linearToSrgb8 : encodeIdentity,
    amount,
    threshold,
  };
}

// --------------------------------------------------------------------------- validation

function checkSize(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`blur-gallery: invalid image size ${width}x${height}`);
  }
  if (width * height > MAX_BLUR_PIXELS) {
    throw new RangeError(`blur-gallery: ${width}x${height} exceeds the ${MAX_BLUR_PIXELS} pixel cap`);
  }
}

function checkImage(image: BlurImage): void {
  const { width, height, data } = image;
  checkSize(width, height);
  if (data.length !== width * height * 4) {
    throw new RangeError(`blur-gallery: data length ${data.length} does not match ${width}x${height} RGBA`);
  }
}

function finite(name: string, value: number): number {
  if (!Number.isFinite(value)) throw new RangeError(`blur-gallery: ${name} is not finite`);
  return value;
}

function clampRadius(r: number): number {
  if (!(r > 0)) return 0;
  return r > MAX_BLUR_RADIUS ? MAX_BLUR_RADIUS : r;
}

function smoothstep01(t: number): number {
  const x = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return x * x * (3 - 2 * x);
}

// --------------------------------------------------------------------------- radius fields

/**
 * Field Blur: inverse-distance-weighted interpolation of pin radii. Exact at a pin, a constant
 * for one pin, all zeros for no pins. Radii clamp to 0..MAX_BLUR_RADIUS.
 */
export function fieldBlurRadiusField(width: number, height: number, params: FieldBlurParams): Float32Array {
  checkSize(width, height);
  const power = params.power ?? 2;
  if (!(power > 0) || !Number.isFinite(power)) throw new RangeError('blur-gallery: power must be > 0');
  const pins = params.pins.map((p, i) => ({
    x: finite(`pin ${i} x`, p.x),
    y: finite(`pin ${i} y`, p.y),
    r: clampRadius(finite(`pin ${i} radius`, p.radius)),
  }));
  const out = new Float32Array(width * height);
  if (pins.length === 0) return out;
  const half = power / 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let num = 0;
      let den = 0;
      let exact = -1;
      for (let i = 0; i < pins.length; i++) {
        const dx = x - pins[i].x;
        const dy = y - pins[i].y;
        const d2 = dx * dx + dy * dy;
        if (d2 === 0) {
          exact = i;
          break;
        }
        const w = 1 / Math.pow(d2, half);
        num += w * pins[i].r;
        den += w;
      }
      out[y * width + x] = exact >= 0 ? pins[exact].r : num / den;
    }
  }
  return out;
}

/** Iris Blur: radius 0 inside an (optionally rotated) ellipse, smoothly rising to `radius` outside it. */
export function irisBlurRadiusField(width: number, height: number, params: IrisBlurParams): Float32Array {
  checkSize(width, height);
  const cx = finite('cx', params.cx);
  const cy = finite('cy', params.cy);
  const rx = finite('rx', params.rx);
  const ry = finite('ry', params.ry);
  if (!(rx > 0) || !(ry > 0)) throw new RangeError('blur-gallery: iris semi-axes must be > 0');
  const radius = clampRadius(finite('radius', params.radius));
  const feather = Math.max(0, finite('feather', params.feather ?? 0.5));
  const a = (finite('angleDeg', params.angleDeg ?? 0) * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const u = (dx * cos + dy * sin) / rx;
      const v = (-dx * sin + dy * cos) / ry;
      const t = Math.sqrt(u * u + v * v);
      if (t <= 1) continue;
      const s = feather > 0 ? smoothstep01((t - 1) / feather) : 1;
      out[y * width + x] = radius * s;
    }
  }
  return out;
}

/** Tilt-Shift: radius 0 in a band (at `angleDeg`), rising to `radius` across `transition` px on both sides. */
export function tiltShiftRadiusField(width: number, height: number, params: TiltShiftParams): Float32Array {
  checkSize(width, height);
  const cx = finite('cx', params.cx);
  const cy = finite('cy', params.cy);
  const half = Math.max(0, finite('focusHalfWidth', params.focusHalfWidth));
  const transition = Math.max(0, finite('transition', params.transition ?? 0));
  const radius = clampRadius(finite('radius', params.radius));
  const a = (finite('angleDeg', params.angleDeg ?? 0) * Math.PI) / 180;
  const nx = -Math.sin(a);
  const ny = Math.cos(a);
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d = Math.abs((x - cx) * nx + (y - cy) * ny);
      if (d <= half) continue;
      out[y * width + x] = radius * (transition > 0 ? smoothstep01((d - half) / transition) : 1);
    }
  }
  return out;
}

// --------------------------------------------------------------------------- gather kernel

/**
 * Per-pixel disc gather over a radius field (see the file comment). Returns a new image of the
 * same size; the input is never modified. `field` holds one radius per pixel in px; NaN and
 * negatives count as 0, values above MAX_BLUR_RADIUS clamp.
 */
export function blurWithRadiusField(
  image: BlurImage,
  field: Float32Array | readonly number[],
  options?: BlurOptions
): BlurImage {
  checkRadiusField(image, field);
  const rad = new Float32Array(image.width * image.height);
  for (let i = 0; i < rad.length; i++) rad[i] = clampRadius(field[i]);
  return gather(image, rad, options);
}

function checkRadiusField(image: BlurImage, field: Float32Array | readonly number[]): void {
  checkImage(image);
  const { width, height } = image;
  if (field.length !== width * height) {
    throw new RangeError(`blur-gallery: radius field length ${field.length} does not match ${width}x${height}`);
  }
}

/** `blurWithRadiusField` for a field generated here, which nobody else holds: it is sanitised where it lies. */
function blurWithOwnField(image: BlurImage, field: Float32Array, options: BlurOptions | undefined): BlurImage {
  checkRadiusField(image, field);
  for (let i = 0; i < field.length; i++) field[i] = clampRadius(field[i]);
  return gather(image, field, options);
}

/** The disc gather over sanitised radii, one per pixel. */
function gather(image: BlurImage, rad: Float32Array, options: BlurOptions | undefined): BlurImage {
  const { width, height, data: src } = image;
  const guard = options?.protectSharp !== false;
  const { lut, encode, amount, threshold } = resolveSpace(options);
  const boost = amount > 0;
  const dst = new Uint8ClampedArray(src.length);

  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const pi = py * width + px;
      const o = pi * 4;
      const r = rad[pi];
      if (r < 1) {
        dst[o] = src[o];
        dst[o + 1] = src[o + 1];
        dst[o + 2] = src[o + 2];
        dst[o + 3] = src[o + 3];
        continue;
      }
      const r2 = r * r;
      const reach = Math.floor(r);
      let sW = 0;
      let sR = 0;
      let sG = 0;
      let sB = 0;
      let sA = 0;
      let taps = 0;
      const y0 = Math.max(0, py - reach);
      const y1 = Math.min(height - 1, py + reach);
      for (let qy = y0; qy <= y1; qy++) {
        const dy = qy - py;
        const rem = r2 - dy * dy;
        let hw = Math.floor(Math.sqrt(rem));
        while ((hw + 1) * (hw + 1) <= rem) hw++;
        while (hw * hw > rem) hw--;
        const x0 = Math.max(0, px - hw);
        const x1 = Math.min(width - 1, px + hw);
        for (let qx = x0; qx <= x1; qx++) {
          const qi = qy * width + qx;
          if (guard) {
            const dx = qx - px;
            const rq = rad[qi];
            if (rq * rq < dx * dx + dy * dy) continue;
          }
          taps++;
          const qo = qi * 4;
          const a8 = src[qo + 3];
          if (a8 === 0) continue;
          sA += a8;
          const lr = lut[src[qo]];
          const lg = lut[src[qo + 1]];
          const lb = lut[src[qo + 2]];
          const w = boost
            ? (a8 / 255) * highlightGain(0.2126 * lr + 0.7152 * lg + 0.0722 * lb, amount, threshold)
            : a8 / 255;
          sW += w;
          sR += w * lr;
          sG += w * lg;
          sB += w * lb;
        }
      }
      // taps >= 1: the centre tap is never guarded out (distance 0 <= any radius).
      dst[o + 3] = Math.round(sA / taps);
      if (sW > 0) {
        dst[o] = encode(sR / sW);
        dst[o + 1] = encode(sG / sW);
        dst[o + 2] = encode(sB / sW);
      } else {
        dst[o] = src[o];
        dst[o + 1] = src[o + 1];
        dst[o + 2] = src[o + 2];
      }
    }
  }
  return { width, height, data: dst };
}

/** Field Blur convenience: `fieldBlurRadiusField` then `blurWithRadiusField`. */
export function fieldBlur(image: BlurImage, params: FieldBlurParams, options?: BlurOptions): BlurImage {
  checkImage(image);
  return blurWithOwnField(image, fieldBlurRadiusField(image.width, image.height, params), options);
}

/** Iris Blur convenience. */
export function irisBlur(image: BlurImage, params: IrisBlurParams, options?: BlurOptions): BlurImage {
  checkImage(image);
  return blurWithOwnField(image, irisBlurRadiusField(image.width, image.height, params), options);
}

/** Tilt-Shift convenience. */
export function tiltShift(image: BlurImage, params: TiltShiftParams, options?: BlurOptions): BlurImage {
  checkImage(image);
  return blurWithOwnField(image, tiltShiftRadiusField(image.width, image.height, params), options);
}

// --------------------------------------------------------------------------- 1-D kernels

/** Bilinear-tap accumulator over premultiplied-by-weight linear colour. */
class Accumulator {
  sW = 0;
  sR = 0;
  sG = 0;
  sB = 0;
  sA = 0;
  taps = 0;

  private readonly src: Uint8ClampedArray | Uint8Array;
  private readonly width: number;
  private readonly height: number;
  private readonly space: Space;

  constructor(src: Uint8ClampedArray | Uint8Array, width: number, height: number, space: Space) {
    this.src = src;
    this.width = width;
    this.height = height;
    this.space = space;
  }

  reset(): void {
    this.sW = this.sR = this.sG = this.sB = this.sA = 0;
    this.taps = 0;
  }

  private addPixel(x: number, y: number, k: number): void {
    const o = (y * this.width + x) * 4;
    const a8 = this.src[o + 3];
    this.sA += k * a8;
    if (a8 === 0) return;
    const { lut, amount, threshold } = this.space;
    const lr = lut[this.src[o]];
    const lg = lut[this.src[o + 1]];
    const lb = lut[this.src[o + 2]];
    let w = a8 / 255;
    if (amount > 0) w *= highlightGain(0.2126 * lr + 0.7152 * lg + 0.0722 * lb, amount, threshold);
    w *= k;
    this.sW += w;
    this.sR += w * lr;
    this.sG += w * lg;
    this.sB += w * lb;
  }

  /** Adds one bilinear tap at (x, y); taps outside the image are dropped. */
  tap(x: number, y: number): void {
    if (!(x >= 0 && y >= 0 && x <= this.width - 1 && y <= this.height - 1)) return;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const x1 = fx > 0 ? x0 + 1 : x0;
    const y1 = fy > 0 ? y0 + 1 : y0;
    this.taps++;
    this.addPixel(x0, y0, (1 - fx) * (1 - fy));
    if (fx > 0) this.addPixel(x1, y0, fx * (1 - fy));
    if (fy > 0) this.addPixel(x0, y1, (1 - fx) * fy);
    if (fx > 0 && fy > 0) this.addPixel(x1, y1, fx * fy);
  }

  write(dst: Uint8ClampedArray, o: number): void {
    const { encode } = this.space;
    dst[o + 3] = Math.round(this.sA / this.taps);
    if (this.sW > 0) {
      dst[o] = encode(this.sR / this.sW);
      dst[o + 1] = encode(this.sG / this.sW);
      dst[o + 2] = encode(this.sB / this.sW);
    } else {
      dst[o] = this.src[o];
      dst[o + 1] = this.src[o + 1];
      dst[o + 2] = this.src[o + 2];
    }
  }
}

function copyPixel(src: Uint8ClampedArray | Uint8Array, dst: Uint8ClampedArray, o: number): void {
  dst[o] = src[o];
  dst[o + 1] = src[o + 1];
  dst[o + 2] = src[o + 2];
  dst[o + 3] = src[o + 3];
}

/**
 * Spin Blur: each pixel is averaged along the circular arc through it around (cx, cy), spanning
 * `angleDeg` in total (centred on the pixel). The arc half-length is rho * angle / 2 px; pixels
 * whose arc is shorter than 1 px (including the centre) are copied bit-exactly. At most
 * 2 * MAX_BLUR_RADIUS + 1 taps are used, so very long arcs are undersampled. A full circle
 * (360 degrees) reaches its antipodal point at both ends of the sweep, so it uses 2m distinct
 * taps instead of 2m + 1 and every location on the circle has the same weight.
 */
export function spinBlur(image: BlurImage, params: SpinBlurParams, options?: BlurOptions): BlurImage {
  checkImage(image);
  const { width, height, data: src } = image;
  const cx = finite('cx', params.cx);
  const cy = finite('cy', params.cy);
  const degrees = Math.max(0, Math.min(360, finite('angleDeg', params.angleDeg)));
  const angle = (degrees * Math.PI) / 180;
  const fullCircle = degrees >= 360;
  const acc = new Accumulator(src, width, height, resolveSpace(options));
  const dst = new Uint8ClampedArray(src.length);
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const o = (py * width + px) * 4;
      const dx = px - cx;
      const dy = py - cy;
      const rho = Math.sqrt(dx * dx + dy * dy);
      const m = Math.min(MAX_BLUR_RADIUS, Math.floor((rho * angle) / 2));
      if (m < 1) {
        copyPixel(src, dst, o);
        continue;
      }
      const phi = Math.atan2(dy, dx);
      const step = angle / 2 / m;
      acc.reset();
      for (let i = -m; i <= (fullCircle ? m - 1 : m); i++) {
        // The centre tap is the pixel itself (no trig round-off), so every pixel has >= 1 tap.
        if (i === 0) acc.tap(px, py);
        else {
          const t = phi + i * step;
          acc.tap(cx + rho * Math.cos(t), cy + rho * Math.sin(t));
        }
      }
      acc.write(dst, o);
    }
  }
  return { width, height, data: dst };
}

/**
 * Path Blur: each pixel is averaged along a straight line of `length` px (centred on it) in the
 * direction of the nearest polyline segment (ties: lowest segment index). With `influence` > 0
 * the length fades linearly to 0 at that distance from the path. Lengths under 2 px are copied
 * bit-exactly. The kernel is straight per pixel; it does not follow path curvature.
 */
export function pathBlur(image: BlurImage, params: PathBlurParams, options?: BlurOptions): BlurImage {
  checkImage(image);
  const { width, height, data: src } = image;
  const length = Math.max(0, Math.min(2 * MAX_BLUR_RADIUS, finite('length', params.length)));
  const influence = Math.max(0, finite('influence', params.influence ?? 0));
  const segs: { ax: number; ay: number; ex: number; ey: number; len2: number; ux: number; uy: number }[] = [];
  const pts = params.points.map((p, i) => ({ x: finite(`point ${i} x`, p.x), y: finite(`point ${i} y`, p.y) }));
  for (let i = 0; i + 1 < pts.length; i++) {
    const ex = pts[i + 1].x - pts[i].x;
    const ey = pts[i + 1].y - pts[i].y;
    const len2 = ex * ex + ey * ey;
    if (len2 > 0) {
      const len = Math.sqrt(len2);
      segs.push({ ax: pts[i].x, ay: pts[i].y, ex, ey, len2, ux: ex / len, uy: ey / len });
    }
  }
  const acc = new Accumulator(src, width, height, resolveSpace(options));
  const dst = new Uint8ClampedArray(src.length);
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const o = (py * width + px) * 4;
      if (segs.length === 0 || length < 2) {
        copyPixel(src, dst, o);
        continue;
      }
      let best = 0;
      let bestD2 = Infinity;
      for (let s = 0; s < segs.length; s++) {
        const g = segs[s];
        const t = Math.max(0, Math.min(1, ((px - g.ax) * g.ex + (py - g.ay) * g.ey) / g.len2));
        const qx = px - (g.ax + t * g.ex);
        const qy = py - (g.ay + t * g.ey);
        const d2 = qx * qx + qy * qy;
        if (d2 < bestD2) {
          bestD2 = d2;
          best = s;
        }
      }
      const scale = influence > 0 ? Math.max(0, 1 - Math.sqrt(bestD2) / influence) : 1;
      const m = Math.floor((length * scale) / 2);
      if (m < 1) {
        copyPixel(src, dst, o);
        continue;
      }
      const g = segs[best];
      const step = (length * scale) / 2 / m;
      acc.reset();
      for (let i = -m; i <= m; i++) acc.tap(px + g.ux * i * step, py + g.uy * i * step);
      acc.write(dst, o);
    }
  }
  return { width, height, data: dst };
}
