/**
 * Additive frequency separation on float and 8-bit RGBA pixel data (PEWORK-104, first slice).
 * Pure CPU, dependency-free, no callers: nothing in the app imports this yet.
 *
 * DEFINITION. low = G_sigma * source (separable Gaussian, `edge` extension), high = source - low.
 * `high` is SIGNED and is never clamped, so low + high reconstructs the source. The low band is the
 * only thing that is a "picture"; the high band is a residual and must not be routed through colour
 * clamps, premultiplication or an 8-bit canvas except through the explicit offset-128 helpers below.
 *
 * RADIUS. `radius` is the standard deviation sigma of the Gaussian in pixels. It is not claimed to
 * equal any Photoshop "Radius" control: that mapping has not been verified here.
 *
 * TRUNCATION. The kernel is sampled at integer offsets out to ceil(truncate * sigma) taps each side
 * (default truncate = 5, discarded tail mass about 6e-7 of the continuous Gaussian) and then
 * renormalised so the taps sum to 1 (a constant image maps to itself). The dependency halo of one
 * output pixel is therefore exactly `gaussianHalo(sigma, truncate)` pixels in each axis; a tiled
 * caller must pad tiles by at least that much. `gaussianKernelTailMass` reports what was dropped.
 *
 * EXACTNESS. In real arithmetic low + high == source by construction. In storage:
 *  - float path: `low` is the Float32 rounding of the double-precision blur and `high` is the
 *    Float32 rounding of (source - low) computed in double, so the stored pair reconstructs to within
 *    2^-24 * |high| (relative to the residual, not the source), i.e. ~6e-8 for unit-range data. This
 *    is rounding error, NOT a bit-exact claim.
 *  - 8-bit path: low is rounded to integers, high = source - low is an exact integer in [-255, 255],
 *    stored as high + 128. Reconstruction is BYTE-EXACT for every sample whose high lies in
 *    [-128, 127]; samples outside that range are clipped by the encode and lose exactly the excess
 *    (reported as `clipped`). That clipping is the documented loss of the 8-bit representation.
 *
 * ALPHA. Colour is treated as straight (non-premultiplied) RGB. Only R, G, B are blurred and the alpha
 * channel is copied unchanged, so alpha never leaks into the bands. Transparent pixels' RGB takes
 * part in the blur at full weight (no alpha-weighted normalisation); callers with soft alpha edges
 * who need that must prepare the colour first. Not handled here.
 */

export interface FloatImage {
  readonly width: number;
  readonly height: number;
  /** Interleaved samples per pixel. */
  readonly channels: number;
  readonly data: Float32Array;
}

/** `clamp` repeats the edge sample; `mirror` reflects about the image border (edge sample repeated). */
export type EdgeMode = 'clamp' | 'mirror';

export const DEFAULT_GAUSSIAN_TRUNCATE = 5;

const assertDims = (width: number, height: number, channels: number): void => {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`image size must be positive integers, got ${width}x${height}`);
  }
  if (!Number.isInteger(channels) || channels < 1) {
    throw new RangeError(`channels must be a positive integer, got ${channels}`);
  }
};

export const assertFloatImage = (img: FloatImage): void => {
  assertDims(img.width, img.height, img.channels);
  if (img.data.length !== img.width * img.height * img.channels) {
    throw new RangeError(`data length ${img.data.length} != ${img.width}*${img.height}*${img.channels}`);
  }
};

/** Maps any integer index (including far outside [0, n)) to an in-range index. */
export const extendIndex = (i: number, n: number, edge: EdgeMode): number => {
  if (i >= 0 && i < n) return i;
  if (edge === 'clamp') return i < 0 ? 0 : n - 1;
  if (n === 1) return 0;
  const period = 2 * n;
  let m = i % period;
  if (m < 0) m += period;
  return m < n ? m : period - 1 - m;
};

const validateSigma = (sigma: number, truncate: number): void => {
  if (!Number.isFinite(sigma) || sigma < 0) throw new RangeError(`radius (sigma) must be >= 0, got ${sigma}`);
  if (!Number.isFinite(truncate) || truncate <= 0) throw new RangeError(`truncate must be > 0, got ${truncate}`);
};

/** Pixels of dependency in each axis for one output pixel (the apron a tile needs). */
export const gaussianHalo = (sigma: number, truncate: number = DEFAULT_GAUSSIAN_TRUNCATE): number => {
  validateSigma(sigma, truncate);
  return sigma === 0 ? 0 : Math.max(1, Math.ceil(truncate * sigma));
};

/** Normalised, symmetric, length 2*halo+1. sigma = 0 gives the identity kernel [1]. */
export const gaussianKernel = (sigma: number, truncate: number = DEFAULT_GAUSSIAN_TRUNCATE): Float64Array => {
  const r = gaussianHalo(sigma, truncate);
  if (r === 0) return Float64Array.of(1);
  const k = new Float64Array(2 * r + 1);
  const inv = 1 / (2 * sigma * sigma);
  let sum = 0;
  for (let i = 0; i <= r; i++) {
    const w = Math.exp(-i * i * inv);
    k[r + i] = w;
    k[r - i] = w;
  }
  // Sum small-to-large so the tails are not swallowed by the peak.
  for (let i = 2 * r; i >= 0; i--) sum += k[i];
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return k;
};

/** Fraction of the sampled (infinite) Gaussian's mass that truncation at `truncate` discards. */
export const gaussianKernelTailMass = (sigma: number, truncate: number = DEFAULT_GAUSSIAN_TRUNCATE): number => {
  const r = gaussianHalo(sigma, truncate);
  if (r === 0) return 0;
  const inv = 1 / (2 * sigma * sigma);
  const far = r + Math.ceil(12 * sigma) + 8;
  let tail = 0;
  for (let i = far; i > r; i--) tail += Math.exp(-i * i * inv);
  let inner = 0;
  for (let i = r; i >= 1; i--) inner += Math.exp(-i * i * inv);
  inner = 1 + 2 * inner;
  return (2 * tail) / (inner + 2 * tail);
};

type NumericPlane = Float32Array | Float64Array;
const MIN_GAUSSIAN_ROW_RING_ELEMENTS = 1_000_000;

/**
 * Separable convolution of an interleaved image with a symmetric-or-not 1-D kernel whose tap k sits at
 * offset (k - centre) * dilation (dilation > 1 gives the a-trous "holes"). Accumulates in double and
 * returns Float64 so a multi-level caller does not round between levels.
 */
const separableConvolveInternal = (
  src: NumericPlane,
  width: number,
  height: number,
  channels: number,
  kernel: ArrayLike<number>,
  dilation: number,
  edge: EdgeMode,
  useGaussianRowRing: boolean
): Float64Array => {
  assertDims(width, height, channels);
  if (src.length !== width * height * channels) throw new RangeError('source length does not match dimensions');
  if (!Number.isInteger(dilation) || dilation < 1) throw new RangeError('dilation must be a positive integer');
  const taps = kernel.length;
  const centre = (taps - 1) >> 1;
  const stride = width * channels;
  const rowRing =
    useGaussianRowRing && dilation === 1 && taps > 0 && taps < height && src.length >= MIN_GAUSSIAN_ROW_RING_ELEMENTS;
  const tmp = new Float64Array(rowRing ? taps * stride : src.length);
  const out = new Float64Array(src.length);

  const xs = new Int32Array(width * taps);
  for (let x = 0; x < width; x++) {
    for (let k = 0; k < taps; k++) xs[x * taps + k] = extendIndex(x + (k - centre) * dilation, width, edge);
  }

  // Both modes use these same mapped columns. The general/public path below keeps its original operation and
  // ArrayLike read order; only private immutable Gaussian kernels can use the row-ring branch.
  // Keep the two hot accumulation loops specialized: a shared per-row callback measured 334 ms versus 238 ms at
  // 1280x720 RGB in the local comparison. Both branches remain covered by exact Float64 output-bit oracles.
  if (rowRing) {
    const ys = new Int32Array(height * taps);
    for (let y = 0; y < height; y++) {
      for (let k = 0; k < taps; k++) ys[y * taps + k] = extendIndex(y + k - centre, height, edge);
    }
    const sourceRows = new Int32Array(taps);
    sourceRows.fill(-1);
    for (let y = 0; y < height; y++) {
      const o = y * stride;
      for (let k = 0; k < taps; k++) {
        const sourceY = ys[y * taps + k];
        const slot = sourceY % taps;
        if (sourceRows[slot] !== sourceY) {
          const row = sourceY * stride;
          const destinationOffset = slot * stride;
          for (let x = 0; x < width; x++) {
            for (let c = 0; c < channels; c++) {
              let acc = 0;
              for (let horizontalTap = 0; horizontalTap < taps; horizontalTap++) {
                acc += kernel[horizontalTap] * src[row + xs[x * taps + horizontalTap] * channels + c];
              }
              tmp[destinationOffset + x * channels + c] = acc;
            }
          }
          sourceRows[slot] = sourceY;
        }
        const weight = kernel[k];
        const sourceOffset = slot * stride;
        for (let j = 0; j < stride; j++) out[o + j] += weight * tmp[sourceOffset + j];
      }
    }
    return out;
  }

  for (let y = 0; y < height; y++) {
    const row = y * stride;
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < channels; c++) {
        let acc = 0;
        for (let k = 0; k < taps; k++) acc += kernel[k] * src[row + xs[x * taps + k] * channels + c];
        tmp[row + x * channels + c] = acc;
      }
    }
  }
  const ys = new Int32Array(height * taps);
  for (let y = 0; y < height; y++) {
    for (let k = 0; k < taps; k++) ys[y * taps + k] = extendIndex(y + (k - centre) * dilation, height, edge);
  }
  for (let y = 0; y < height; y++) {
    const o = y * stride;
    for (let k = 0; k < taps; k++) {
      const w = kernel[k];
      const s = ys[y * taps + k] * stride;
      for (let j = 0; j < stride; j++) out[o + j] += w * tmp[s + j];
    }
  }
  return out;
};

export const separableConvolve = (
  src: NumericPlane,
  width: number,
  height: number,
  channels: number,
  kernel: ArrayLike<number>,
  dilation: number,
  edge: EdgeMode
): Float64Array => separableConvolveInternal(src, width, height, channels, kernel, dilation, edge, false);

export interface GaussianOptions {
  edge?: EdgeMode;
  truncate?: number;
}

const gaussianBlur64 = (img: FloatImage, sigma: number, opts: GaussianOptions): Float64Array => {
  assertFloatImage(img);
  const kernel = gaussianKernel(sigma, opts.truncate ?? DEFAULT_GAUSSIAN_TRUNCATE);
  return separableConvolveInternal(
    img.data,
    img.width,
    img.height,
    img.channels,
    kernel,
    1,
    opts.edge ?? 'clamp',
    true
  );
};

/** Separable Gaussian blur; output rounded to Float32. */
export const gaussianBlur = (img: FloatImage, sigma: number, opts: GaussianOptions = {}): FloatImage => ({
  width: img.width,
  height: img.height,
  channels: img.channels,
  data: Float32Array.from(gaussianBlur64(img, sigma, opts)),
});

// ---------------------------------------------------------------------------------------------
// Float two-band separation
// ---------------------------------------------------------------------------------------------

export interface FrequencySeparationOptions extends GaussianOptions {
  /** Gaussian sigma in pixels. 0 gives the identity kernel: low = source, high = 0. */
  radius: number;
}

export interface FrequencyBands {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly radius: number;
  readonly edge: EdgeMode;
  readonly truncate: number;
  /** Gaussian low-pass of the source. */
  readonly low: Float32Array;
  /** Signed residual source - low. Negative values are legitimate and must be preserved. */
  readonly high: Float32Array;
}

export interface BandInfo {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
}

/**
 * Per-band edit hook. Receives a COPY of the band (the stored bands are never mutated) and may either
 * edit it in place or return a replacement of the same length.
 */
export type BandEdit = (band: Float32Array, info: BandInfo) => Float32Array | void;

export interface BandEdits {
  low?: BandEdit;
  high?: BandEdit;
}

const applyEdit = (source: Float32Array, edit: BandEdit | undefined, info: BandInfo): Float32Array => {
  const copy = Float32Array.from(source);
  if (!edit) return copy;
  const result = edit(copy, info);
  if (result === undefined) return copy;
  if (result.length !== source.length) throw new RangeError('band edit returned a band of a different length');
  return result;
};

export const separateFrequencies = (img: FloatImage, opts: FrequencySeparationOptions): FrequencyBands => {
  const edge = opts.edge ?? 'clamp';
  const truncate = opts.truncate ?? DEFAULT_GAUSSIAN_TRUNCATE;
  const blurred = gaussianBlur64(img, opts.radius, { edge, truncate });
  const low = Float32Array.from(blurred);
  const high = new Float32Array(low.length);
  // Both operands are Float32 values, so the difference is formed in double without further rounding.
  for (let i = 0; i < low.length; i++) high[i] = img.data[i] - low[i];
  return {
    width: img.width,
    height: img.height,
    channels: img.channels,
    radius: opts.radius,
    edge,
    truncate,
    low,
    high,
  };
};

/** low + high, after the optional per-band edits. With no edits this reconstructs the source. */
export const recombineFrequencies = (bands: FrequencyBands, edits: BandEdits = {}): FloatImage => {
  const info: BandInfo = { width: bands.width, height: bands.height, channels: bands.channels };
  const low = applyEdit(bands.low, edits.low, info);
  const high = applyEdit(bands.high, edits.high, info);
  const data = new Float32Array(low.length);
  for (let i = 0; i < data.length; i++) data[i] = low[i] + high[i];
  return { width: bands.width, height: bands.height, channels: bands.channels, data };
};

// ---------------------------------------------------------------------------------------------
// Offset-128 8-bit encoding of a signed band
// ---------------------------------------------------------------------------------------------

export const SIGNED_BAND_OFFSET = 128;

export interface EncodedSignedBand8 {
  data: Uint8ClampedArray;
  /**
   * Samples whose rounded value fell outside [-128, 127] and were clipped, plus any NaN sample (which has no value to
   * store: it is written as a zero residual, byte 128, and counted here).
   */
  clipped: number;
  /** Largest |value - decoded| over the clipped samples (0 if none; Infinity when a sample was NaN or infinite). */
  maxClipError: number;
}

/**
 * Stores a signed band as round(h) + 128 in a byte. LOSSY in two documented ways: values are rounded
 * to integers (error <= 0.5) and values outside [-128, 127] are clipped (error = the excess). Use the
 * float bands when reconstruction must not suffer either loss. A NaN sample is neither: it is stored as a zero
 * residual and reported as clipped with an infinite `maxClipError`, so no input is lost without being counted.
 */
export const encodeSignedBand8 = (band: ArrayLike<number>): EncodedSignedBand8 => {
  const data = new Uint8ClampedArray(band.length);
  let clipped = 0;
  let maxClipError = 0;
  for (let i = 0; i < band.length; i++) {
    const v = Math.round(band[i]);
    if (Number.isNaN(v)) {
      clipped++;
      maxClipError = Number.POSITIVE_INFINITY;
      data[i] = SIGNED_BAND_OFFSET;
      continue;
    }
    const e = v + SIGNED_BAND_OFFSET;
    if (e < 0 || e > 255) {
      clipped++;
      const clampedValue = e < 0 ? -SIGNED_BAND_OFFSET : 255 - SIGNED_BAND_OFFSET;
      maxClipError = Math.max(maxClipError, Math.abs(band[i] - clampedValue));
      data[i] = e < 0 ? 0 : 255;
    } else {
      data[i] = e;
    }
  }
  return { data, clipped, maxClipError };
};

export const decodeSignedBand8 = (data: ArrayLike<number>): Float32Array => {
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] - SIGNED_BAND_OFFSET;
  return out;
};

// ---------------------------------------------------------------------------------------------
// 8-bit RGBA
// ---------------------------------------------------------------------------------------------

/** RGB of an RGBA8 buffer as a 3-channel float image in 0..255 units (alpha dropped). */
export const rgba8ToFloatRgb = (rgba: ArrayLike<number>, width: number, height: number): FloatImage => {
  assertDims(width, height, 4);
  if (rgba.length !== width * height * 4) throw new RangeError('RGBA length does not match dimensions');
  const data = new Float32Array(width * height * 3);
  for (let p = 0, n = width * height; p < n; p++) {
    data[p * 3] = rgba[p * 4];
    data[p * 3 + 1] = rgba[p * 4 + 1];
    data[p * 3 + 2] = rgba[p * 4 + 2];
  }
  return { width, height, channels: 3, data };
};

/** Rounds and clamps RGB to bytes; alpha comes from `alphaSource` (an RGBA buffer). */
export const floatRgbToRgba8 = (img: FloatImage, alphaSource: ArrayLike<number>): Uint8ClampedArray => {
  const n = img.width * img.height;
  const out = new Uint8ClampedArray(n * 4);
  for (let p = 0; p < n; p++) {
    out[p * 4] = img.data[p * 3];
    out[p * 4 + 1] = img.data[p * 3 + 1];
    out[p * 4 + 2] = img.data[p * 3 + 2];
    out[p * 4 + 3] = alphaSource[p * 4 + 3];
  }
  return out;
};

export interface Rgba8Bands {
  readonly width: number;
  readonly height: number;
  readonly radius: number;
  readonly edge: EdgeMode;
  readonly truncate: number;
  /** Rounded Gaussian low band, alpha copied from the source. */
  readonly low: Uint8ClampedArray;
  /** (source - low) + 128 per RGB sample, clipped to a byte; alpha copied from the source. */
  readonly high: Uint8ClampedArray;
  /** RGB samples of `high` that were clipped (and so will not reconstruct exactly). */
  readonly clipped: number;
  readonly maxClipError: number;
}

export type BandEdit8 = (band: Uint8ClampedArray, info: { width: number; height: number }) => Uint8ClampedArray | void;

export interface Rgba8BandEdits {
  low?: BandEdit8;
  high?: BandEdit8;
}

export const separateRgba8 = (
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  opts: FrequencySeparationOptions
): Rgba8Bands => {
  const edge = opts.edge ?? 'clamp';
  const truncate = opts.truncate ?? DEFAULT_GAUSSIAN_TRUNCATE;
  const rgb = rgba8ToFloatRgb(rgba, width, height);
  const blurred = gaussianBlur64(rgb, opts.radius, { edge, truncate });
  const n = width * height;
  const low = new Uint8ClampedArray(n * 4);
  const residual = new Float32Array(n * 3);
  for (let p = 0; p < n; p++) {
    for (let c = 0; c < 3; c++) {
      const l = Math.round(blurred[p * 3 + c]);
      low[p * 4 + c] = l;
      // Exact integer in [-255, 255].
      residual[p * 3 + c] = rgba[p * 4 + c] - low[p * 4 + c];
    }
    low[p * 4 + 3] = rgba[p * 4 + 3];
  }
  const encoded = encodeSignedBand8(residual);
  const high = new Uint8ClampedArray(n * 4);
  for (let p = 0; p < n; p++) {
    high[p * 4] = encoded.data[p * 3];
    high[p * 4 + 1] = encoded.data[p * 3 + 1];
    high[p * 4 + 2] = encoded.data[p * 3 + 2];
    high[p * 4 + 3] = rgba[p * 4 + 3];
  }
  return {
    width,
    height,
    radius: opts.radius,
    edge,
    truncate,
    low,
    high,
    clipped: encoded.clipped,
    maxClipError: encoded.maxClipError,
  };
};

const applyEdit8 = (
  source: Uint8ClampedArray,
  edit: BandEdit8 | undefined,
  info: { width: number; height: number }
): Uint8ClampedArray => {
  const copy = Uint8ClampedArray.from(source);
  if (!edit) return copy;
  const result = edit(copy, info);
  if (result === undefined) return copy;
  if (result.length !== source.length) throw new RangeError('band edit returned a band of a different length');
  return result;
};

/** clamp(low + high - 128) per RGB sample; alpha is taken from the (possibly edited) low band. */
export const recombineRgba8 = (bands: Rgba8Bands, edits: Rgba8BandEdits = {}): Uint8ClampedArray => {
  const info = { width: bands.width, height: bands.height };
  const low = applyEdit8(bands.low, edits.low, info);
  const high = applyEdit8(bands.high, edits.high, info);
  const out = new Uint8ClampedArray(low.length);
  for (let p = 0, n = bands.width * bands.height; p < n; p++) {
    for (let c = 0; c < 3; c++) out[p * 4 + c] = low[p * 4 + c] + high[p * 4 + c] - SIGNED_BAND_OFFSET;
    out[p * 4 + 3] = low[p * 4 + 3];
  }
  return out;
};
