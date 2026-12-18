/**
 * PEWORK-158 (ADR 0010): the pinned preprocessing of the 320 x 320 foreground predictor (U2-Netp candidate).
 *
 * Parity target: rembg, the source of the candidate u2netp bytes. Its pipeline is
 * `img.convert('RGB').resize((320, 320), Image.LANCZOS)`, then `im / max(np.max(im), 1e-6)`, then ImageNet mean/std,
 * NCHW float32. Input here: the UPRIGHT straight-RGBA raster the predictor sees (see `geometry.ts`; alpha is dropped
 * exactly like PIL's RGBA -> RGB convert, no compositing). Steps, in this order:
 *
 *   1. Resize R, G, B to 320 x 320 with PIL's Lanczos resample (`resampleLanczos`): separable, a = 3, the filter
 *      support scaled by `max(1, in / out)` (antialiased when downscaling, unscaled support when upscaling), centres
 *      at `(x + 0.5) * scale`, weights normalised per output pixel and edge-clipped, converted to 22-bit fixed point
 *      like PIL, horizontal pass first, then vertical, each pass rounded and clamped to uint8. An axis whose size does
 *      not change is not resampled (PIL skips that pass).
 *   2. Max-pixel normalisation: divide every resized value by `M`, the maximum over ALL resized R, G, B values (one
 *      scalar for the whole image). If `M == 0` every value is 0 (rembg divides by 1e-6, which also gives 0).
 *   3. Per channel `(v - mean[c]) / std[c]` with ImageNet mean (0.485, 0.456, 0.406) and std (0.229, 0.224, 0.225),
 *      in float64.
 *   4. Store as float32, NCHW [1, 3, 320, 320], index `c * 320 * 320 + y * 320 + x`, channels R, G, B.
 *
 * The inputs of `preprocessForForeground` and `resampleLanczos` must already be validated (`validateRgbaRaster`);
 * they are not boundary functions.
 */
import { PREDICTOR_SIZE, IMAGENET_MEAN, IMAGENET_STD, type RgbaRaster } from './types.ts';

export type PredictorTensor = Readonly<{
  layout: 'NCHW';
  dims: readonly [1, 3, typeof PREDICTOR_SIZE, typeof PREDICTOR_SIZE];
  data: Float32Array;
}>;

/** Lanczos window half-width (PIL `LANCZOS`). */
export const LANCZOS_A = 3;
/** PIL's fixed-point precision for 8-bit resampling (`32 - 8 - 2`). */
const PRECISION_BITS = 22;
const ONE = 2 ** PRECISION_BITS;
const HALF = 2 ** (PRECISION_BITS - 1);

const sinc = (x: number): number => {
  if (x === 0) return 1;
  const px = x * Math.PI;
  return Math.sin(px) / px;
};

/** PIL's `lanczos_filter`: sinc(x) * sinc(x / 3) on [-3, 3), else 0. */
export const lanczos = (x: number): number => (x >= -LANCZOS_A && x < LANCZOS_A ? sinc(x) * sinc(x / LANCZOS_A) : 0);

type Coefficients = Readonly<{ start: Int32Array; count: Int32Array; weights: Int32Array; stride: number }>;

/** PIL `precompute_coeffs` + `normalize_coeffs_8bpc` for one axis of `inSize -> outSize`. */
function coefficients(inSize: number, outSize: number): Coefficients {
  const scale = inSize / outSize;
  const filterScale = Math.max(1, scale);
  const support = LANCZOS_A * filterScale;
  const ss = 1 / filterScale;
  const stride = Math.ceil(support) * 2 + 1;
  const start = new Int32Array(outSize);
  const count = new Int32Array(outSize);
  const weights = new Int32Array(outSize * stride);
  const k = new Float64Array(stride);
  for (let xx = 0; xx < outSize; xx += 1) {
    const center = (xx + 0.5) * scale;
    // C `(int)` casts truncate toward zero; PIL clamps the window to the image afterwards.
    let xmin = Math.trunc(center - support + 0.5);
    if (xmin < 0) xmin = 0;
    let xmax = Math.trunc(center + support + 0.5);
    if (xmax > inSize) xmax = inSize;
    const n = xmax - xmin;
    let total = 0;
    for (let x = 0; x < n; x += 1) {
      const w = lanczos((x + xmin - center + 0.5) * ss);
      k[x] = w;
      total += w;
    }
    for (let x = 0; x < n; x += 1) {
      const w = total !== 0 ? k[x]! / total : 0;
      weights[xx * stride + x] = w < 0 ? Math.trunc(-0.5 + w * ONE) : Math.trunc(0.5 + w * ONE);
    }
    start[xx] = xmin;
    count[xx] = n;
  }
  return { start, count, weights, stride };
}

const clip8 = (accumulator: number): number => {
  const v = Math.floor(accumulator / ONE);
  return v < 0 ? 0 : v > 255 ? 255 : v;
};

/**
 * PIL-style Lanczos resample of one uint8 plane (`w x h`, row-major) to `outW x outH`: horizontal pass, then
 * vertical, each rounded and clamped to uint8.
 */
export function resampleLanczos(plane: Uint8Array, w: number, h: number, outW: number, outH: number): Uint8Array {
  let current = plane;
  let cw = w;
  if (outW !== w) {
    const c = coefficients(w, outW);
    const next = new Uint8Array(outW * h);
    for (let y = 0; y < h; y += 1) {
      const row = y * w;
      for (let xx = 0; xx < outW; xx += 1) {
        let acc = HALF;
        const base = xx * c.stride;
        const s = c.start[xx]!;
        for (let x = 0; x < c.count[xx]!; x += 1) acc += c.weights[base + x]! * current[row + s + x]!;
        next[y * outW + xx] = clip8(acc);
      }
    }
    current = next;
    cw = outW;
  }
  if (outH !== h) {
    const c = coefficients(h, outH);
    const next = new Uint8Array(cw * outH);
    for (let yy = 0; yy < outH; yy += 1) {
      const base = yy * c.stride;
      const s = c.start[yy]!;
      for (let x = 0; x < cw; x += 1) {
        let acc = HALF;
        for (let y = 0; y < c.count[yy]!; y += 1) acc += c.weights[base + y]! * current[(s + y) * cw + x]!;
        next[yy * cw + x] = clip8(acc);
      }
    }
    current = next;
  }
  return current === plane ? new Uint8Array(plane) : current;
}

/** Step 1 for one channel (0..2) of an RGBA raster. */
export function resizeChannel(raster: RgbaRaster, channel: number, size: number = PREDICTOR_SIZE): Uint8Array {
  const { width, height, data } = raster;
  const plane = new Uint8Array(width * height);
  for (let i = 0; i < plane.length; i += 1) plane[i] = data[i * 4 + channel]!;
  return resampleLanczos(plane, width, height, size, size);
}

/** Steps 2 to 4 on three already-resized uint8 planes (R, G, B) of `size * size` values. */
export function normalisePlanes(planes: readonly Uint8Array[], size: number = PREDICTOR_SIZE): Float32Array {
  const area = size * size;
  let max = 0;
  for (const plane of planes) for (let i = 0; i < area; i += 1) if (plane[i]! > max) max = plane[i]!;
  const data = new Float32Array(3 * area);
  for (let c = 0; c < 3; c += 1) {
    const plane = planes[c]!;
    const mean = IMAGENET_MEAN[c]!;
    const std = IMAGENET_STD[c]!;
    for (let i = 0; i < area; i += 1) {
      const scaled = max === 0 ? 0 : plane[i]! / max;
      data[c * area + i] = (scaled - mean) / std;
    }
  }
  return data;
}

/** The whole pinned preprocessing. `raster` must already be validated (`validateRgbaRaster`) and upright. */
export function preprocessForForeground(raster: RgbaRaster): PredictorTensor {
  const planes = [resizeChannel(raster, 0), resizeChannel(raster, 1), resizeChannel(raster, 2)];
  return Object.freeze({
    layout: 'NCHW' as const,
    dims: Object.freeze([1, 3, PREDICTOR_SIZE, PREDICTOR_SIZE] as const),
    data: normalisePlanes(planes),
  });
}
