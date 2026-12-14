/**
 * Direct 2-D convolution / correlation oracle with explicit boundary models (PEWORK-106 / PH-25,
 * slice 25A). Pure CPU Float32 reference, O(width * height * channels * kernel area): it exists to
 * define the right answer for the Fourier path (`fft2d.ts`) and the Wiener reference, not to be fast.
 * No callers: nothing in the app imports this yet.
 *
 * IMAGES. Interleaved Float32, `data[(y * width + x) * channels + c]`, the `FloatImage` shape of
 * `frequency-separation.ts`. Samples are treated as linear, unclamped reals; nothing is clamped,
 * rounded or gamma-converted. Accumulation is double precision, the result is stored as Float32.
 *
 * ALPHA. This module has no notion of alpha: it convolves every channel it is told to convolve and
 * nothing else. The caller decides. `passthroughChannels` lists channel indices that are copied
 * verbatim instead (for RGBA pass `[3]`). Straight versus premultiplied alpha is the caller's concern.
 *
 * KERNEL AND ORIENTATION. The kernel is a `Psf` (see `psf.ts`): origin at (floor(width/2), floor(height/2)),
 * x right, y down. `mode: 'convolution'` (default) computes y(p) = sum_d k(d) x(p - d); `mode: 'correlation'`
 * computes y(p) = sum_d k(d) x(p + d). A centred impulse kernel is the identity in both modes; an
 * asymmetric kernel with its tap off-centre by d0 translates the image by +d0 under convolution
 * (content moves towards +d0) and by -d0 under correlation.
 *
 * BOUNDARY MODELS (how x is read outside [0, width) x [0, height); applied per axis):
 *  - `periodic`:  index modulo size (the model the DFT computes).
 *  - `replicate`: clamp to the nearest edge sample.
 *  - `reflect`:   half-sample symmetric, the edge sample is repeated (-1 reads 0, -2 reads 1; period 2n).
 *  - `zero`:      samples outside read as 0.
 * Every model is defined for ANY offset, so a kernel larger than the image is legal here (it simply reads
 * the extension many times; for `periodic` it folds). Because a PSF sums to 1, a constant image is
 * preserved exactly (to float rounding) under periodic, replicate and reflect; `zero` darkens near the
 * borders by construction and is the only model that does not preserve a constant.
 */

import type { FloatImage } from './frequency-separation.ts';
import { assertPsf, psfOrigin, type Psf } from './psf.ts';

export type BoundaryMode = 'periodic' | 'replicate' | 'reflect' | 'zero';
export type ConvolutionMode = 'convolution' | 'correlation';

const BOUNDARY_MODES: readonly BoundaryMode[] = ['periodic', 'replicate', 'reflect', 'zero'];
const CONVOLUTION_MODES: readonly ConvolutionMode[] = ['convolution', 'correlation'];

/**
 * Maps any integer index to an in-range index for the boundary model, or -1 for `zero` outside the
 * image. `n` must be >= 1.
 */
export const resolveBoundaryIndex = (i: number, n: number, boundary: BoundaryMode): number => {
  if (i >= 0 && i < n) return i;
  switch (boundary) {
    case 'zero':
      return -1;
    case 'replicate':
      return i < 0 ? 0 : n - 1;
    case 'periodic':
      return ((i % n) + n) % n;
    case 'reflect': {
      if (n === 1) return 0;
      const period = 2 * n;
      const m = ((i % period) + period) % period;
      return m < n ? m : period - 1 - m;
    }
    default:
      // Not one of the four models (a JavaScript caller, a cast, a stale string): refuse it. Returning undefined would be
      // stored as 0 by an Int32Array and silently read column 0 / row 0 for every pixel past the edge.
      throw new RangeError(`unknown boundary model ${String(boundary)}`);
  }
};

export const assertImageShape = (img: FloatImage): void => {
  const { width, height, channels } = img;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`image size must be positive integers, got ${width}x${height}`);
  }
  if (!Number.isInteger(channels) || channels < 1) {
    throw new RangeError(`channels must be a positive integer, got ${channels}`);
  }
  if (img.data.length !== width * height * channels) {
    throw new RangeError(`data length ${img.data.length} != ${width}*${height}*${channels}`);
  }
};

/** Validates and sorts out the passthrough list into a per-channel flag array. */
export const passthroughFlags = (channels: number, passthrough: readonly number[] | undefined): Uint8Array => {
  const flags = new Uint8Array(channels);
  for (const c of passthrough ?? []) {
    if (!Number.isInteger(c) || c < 0 || c >= channels) {
      throw new RangeError(`passthrough channel ${c} out of range for ${channels} channels`);
    }
    flags[c] = 1;
  }
  return flags;
};

export interface Convolve2dOptions {
  /** Default `periodic`. */
  readonly boundary?: BoundaryMode;
  /** Default `convolution`. */
  readonly mode?: ConvolutionMode;
  /** Channel indices copied unchanged instead of convolved (for example the alpha channel). */
  readonly passthroughChannels?: readonly number[];
}

/**
 * Direct 2-D convolution or correlation of an interleaved Float32 image with a PSF. An omitted `boundary` or `mode` takes
 * its default; any other value outside the supported sets (null and the empty string included) is a RangeError.
 */
export const convolve2d = (img: FloatImage, psf: Psf, opts: Convolve2dOptions = {}): FloatImage => {
  assertImageShape(img);
  assertPsf(psf);
  // Only an omitted option (undefined) takes the default; null, '' and any other value are refused, before any flag,
  // index table or output is built.
  const boundary = opts.boundary === undefined ? 'periodic' : opts.boundary;
  const mode = opts.mode === undefined ? 'convolution' : opts.mode;
  if (!BOUNDARY_MODES.includes(boundary)) throw new RangeError(`unknown boundary ${String(boundary)}`);
  if (!CONVOLUTION_MODES.includes(mode)) throw new RangeError(`unknown mode ${String(mode)}`);
  const { width, height, channels } = img;
  const flags = passthroughFlags(channels, opts.passthroughChannels);
  const ox = psfOrigin(psf.width);
  const oy = psfOrigin(psf.height);
  // sign = -1 for convolution (read x(p - d)), +1 for correlation (read x(p + d)).
  const sign = mode === 'convolution' ? -1 : 1;

  // Source index tables: xs[x * kw + i] = column read for output column x by kernel column i (or -1).
  const kw = psf.width;
  const kh = psf.height;
  const xs = new Int32Array(width * kw);
  const ys = new Int32Array(height * kh);
  for (let x = 0; x < width; x++) {
    for (let i = 0; i < kw; i++) xs[x * kw + i] = resolveBoundaryIndex(x + sign * (i - ox), width, boundary);
  }
  for (let y = 0; y < height; y++) {
    for (let j = 0; j < kh; j++) ys[y * kh + j] = resolveBoundaryIndex(y + sign * (j - oy), height, boundary);
  }

  const out = new Float32Array(img.data.length);
  const src = img.data;
  for (let c = 0; c < channels; c++) {
    if (flags[c]) {
      for (let p = c; p < out.length; p += channels) out[p] = src[p];
      continue;
    }
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let acc = 0;
        for (let j = 0; j < kh; j++) {
          const sy = ys[y * kh + j];
          if (sy < 0) continue;
          const rowBase = sy * width;
          for (let i = 0; i < kw; i++) {
            const sx = xs[x * kw + i];
            if (sx < 0) continue;
            const k = psf.data[j * kw + i];
            if (k !== 0) acc += k * src[(rowBase + sx) * channels + c];
          }
        }
        out[(y * width + x) * channels + c] = acc;
      }
    }
  }
  return { width, height, channels, data: out };
};
