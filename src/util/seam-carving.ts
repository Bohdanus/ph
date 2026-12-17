/**
 * Content-aware scale reference: forward-energy seam carving on RGBA 8-bit buffers.
 *
 * Dependency-free and CPU-only. It is a REFERENCE implementation: it favours being obviously
 * correct, deterministic and replayable over speed. It is not wired into any tool, store or
 * worker, and nothing here claims an interactive frame rate.
 *
 * SOURCES (to be confirmed against the papers, see docs/CONTENT-AWARE-SCALE.md):
 *  - Avidan and Shamir, "Seam Carving for Content-Aware Image Resizing", SIGGRAPH 2007. Source of
 *    the seam definition (one pixel per row, 8-connected), the dynamic programme, removal order,
 *    and enlargement by inserting seams found on the removal pass. Also the "backward" energy
 *    (gradient magnitude) kept here as `energy: 'backward'` for comparison.
 *  - Rubinstein, Shamir and Avidan, "Improved Seam Carving for Video Retargeting", SIGGRAPH 2008.
 *    Source of the forward energy: a seam is priced by the energy of the edges its removal
 *    INSERTS, not by the energy of the pixels it deletes.
 *
 * CONVENTIONS
 *  - A vertical seam holds one x per row and removes one pixel from every row (width shrinks by
 *    one). A horizontal seam holds one y per column and shrinks the height. Horizontal carving is
 *    implemented by transposing, carving vertically, and transposing back, so both axes share one
 *    code path and are exact mirrors.
 *  - Seams are 8-connected: consecutive entries differ by at most one.
 *  - Pixel difference is the L1 distance between ALPHA-PREMULTIPLIED RGBA, all four channels on
 *    the same 0..65025 scale (colour * alpha, and alpha * 255). Everything is an integer, so the
 *    cost map is exact in a Float64 and tie-breaking is not at the mercy of rounding. A
 *    fully transparent pixel therefore compares as "nothing", whatever RGB it happens to hold.
 *
 * FORWARD ENERGY. For pixel (i, j) with L = I(i, j-1), R = I(i, j+1), U = I(i-1, j):
 *   cu = |R - L|           cl = cu + |U - L|           cr = cu + |U - R|
 *   M(i, j) = bias(i, j) + min(M(i-1, j-1) + cl, M(i-1, j) + cu, M(i-1, j+1) + cr)
 * where the three terms are the parent at j-1, j, j+1. A term that needs a neighbour that does not
 * exist is 0 (removing a border pixel inserts no edge there), and a parent outside the image is
 * not allowed. Row 0 is `cu + bias`. This is the cost of exactly the new adjacencies the removal
 * creates (a test checks that against a direct count on brute-forced seams).
 *
 * DETERMINISM. All tie-breaks are fixed: among equal parents prefer j-1, then j, then j+1; among
 * equal final-row cells prefer the smallest x. No randomness, no Map/Set iteration order, no
 * floating-point reductions whose order could vary. The same input yields byte-identical seams,
 * order maps and pixels on every run.
 *
 * MASKS. `protect` and `remove` are Uint8 maps (0..255, row-major, same size as the image; the
 * shape a PH-19 soft mask rasterises to). They bias the per-pixel term by +/- (m / 255) * BIAS,
 * where BIAS exceeds the largest possible cost of any mask-free seam. Consequences, all tested:
 *  - protect = 255 pixels are never on a seam while a seam that avoids every protected pixel
 *    exists (such a seam costs less than BIAS; one through a protected pixel costs at least BIAS
 *    unless it also crosses remove pixels, which offset it: overlapping masks simply sum).
 *  - Lower protect values (soft masks) are only a proportional penalty, not a guarantee.
 *  - remove pixels attract seams the same way. The masks are carved together with the pixels, so
 *    they stay aligned over many seams.
 * A skin/protect-weight HOOK (`protectWeight`) is evaluated once per source pixel and merged into
 * the protect mask with max(). `skinProtectWeight` is a deliberately crude YCbCr box offered as
 * an example hook; it is a heuristic, not a skin detector, and makes no accuracy claim.
 *
 * REPLAY. `carveSeams` records every seam, in the coordinates of the image as it was when that
 * seam was removed, in `SeamRecord`. `applySeamRecord` re-removes them with no energy computation,
 * so a result can be reproduced from (source pixels, record) alone. With `recordOrder` it also
 * produces an order map: one Uint32 per source pixel holding the rank (0-based) of the seam that
 * removed it, or `count` for survivors. The image after k seams is exactly the pixels whose rank
 * is >= k, which makes any smaller size one threshold (`resizeFromOrder`) and gives enlargement
 * the original-space seam positions it needs (`insertSeams`).
 *
 * MEMORY (bounded, see `estimateSeamCarveMemory`). Peak, in bytes per source pixel, excluding the
 * caller's input image: 4 working RGBA + 4 result RGBA + 1 backpointer, +1 per mask, + 8 more with
 * `recordOrder` (Int32 original-x map and Uint32 order map), + 4 when horizontal with an order map
 * (transpose back), plus 4 * height * count for the record. The DP itself keeps two Float64 rows,
 * not a full cost map: forward energy depends only on the pixels, so backtracking uses the 1-byte
 * backpointers. Sources above `SEAM_CARVE_MAX_PIXELS` are refused unless the caller raises
 * `maxPixels` explicitly.
 *
 * TIME. Each seam is O(width * height) (one DP over the current image) plus an O(width * height)
 * compaction, so k seams cost O(k * width * height). That is why interactive drag is meant to be
 * served from a precomputed order map built once, ideally on a downscaled copy.
 */

/** Source images larger than this many pixels are refused (see `SeamCarveError`). Placeholder pending measurement. */
export const SEAM_CARVE_MAX_PIXELS = 25_000_000;

/** Largest possible per-row cost of one seam step: two 4-channel premultiplied L1 differences. */
const MAX_STEP_COST = 2 * 4 * 255 * 255;

export type SeamAxis = 'vertical' | 'horizontal';
export type SeamEnergy = 'forward' | 'backward';

export interface SeamImage {
  readonly data: Uint8ClampedArray | Uint8Array;
  readonly width: number;
  readonly height: number;
}

/** Writable result image; `data` is always a fresh Uint8ClampedArray. */
export interface SeamResultImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/**
 * Per-pixel protect weight in 0..1: finite values are clamped into that range, non-finite ones (NaN, +-Infinity) are
 * ignored (no protection). Called once per source pixel, in row-major order.
 */
export type SeamProtectWeightHook = (r: number, g: number, b: number, a: number, x: number, y: number) => number;

/**
 * The refusal limit, shared by every function that takes an image. A source that `carveSeams` was allowed to carve
 * under a raised `maxPixels` can only be replayed, thresholded or enlarged if the same limit is passed again.
 */
export interface SeamLimitOptions {
  /** Refusal limit on source width*height; must be finite and positive (use `Number.MAX_SAFE_INTEGER` to disable). Defaults to `SEAM_CARVE_MAX_PIXELS`. */
  maxPixels?: number;
}

export interface SeamOptions extends SeamLimitOptions {
  /** `vertical` (default) removes columns; `horizontal` removes rows. */
  axis?: SeamAxis;
  /** `forward` (default) or `backward` (gradient magnitude, for comparison). */
  energy?: SeamEnergy;
  /** width*height, 0..255. Seams avoid these pixels; 255 is a hard protect. */
  protect?: Uint8Array;
  /** width*height, 0..255. Seams are drawn to these pixels. */
  remove?: Uint8Array;
  /** Merged into `protect` with max(). */
  protectWeight?: SeamProtectWeightHook;
}

export interface SeamCarveOptions extends SeamOptions {
  /** Also produce the order map (see `SeamCarveResult.order`). */
  recordOrder?: boolean;
}

export interface SeamRecord {
  readonly axis: SeamAxis;
  readonly energy: SeamEnergy;
  /** Source dimensions the record applies to. */
  readonly width: number;
  readonly height: number;
  /** Number of seams (width-1 at most for vertical, height-1 for horizontal). */
  readonly count: number;
  /** Entries per seam: `height` for vertical seams, `width` for horizontal ones. */
  readonly seamLength: number;
  /**
   * `count * seamLength` entries; seam s is `seams[s*seamLength .. (s+1)*seamLength)`, expressed
   * in the coordinates of the image after seams 0..s-1 were removed.
   */
  readonly seams: Uint32Array;
}

export interface SeamCarveResult {
  image: SeamResultImage;
  record: SeamRecord;
  /**
   * Only with `recordOrder`: width*height Uint32 in the SOURCE image's row-major layout; the
   * rank of the seam that removed the pixel, or `record.count` if it survived.
   */
  order: Uint32Array | null;
}

export type SeamCarveErrorCode = 'invalid-input' | 'too-large' | 'too-narrow' | 'bad-record';

export class SeamCarveError extends Error {
  readonly code: SeamCarveErrorCode;
  constructor(code: SeamCarveErrorCode, message: string) {
    super(message);
    this.name = 'SeamCarveError';
    this.code = code;
  }
}

export interface SeamMemoryEstimate {
  /** Bytes by component; `total` is their sum. The caller's input buffers are not included. */
  workingRgba: number;
  resultRgba: number;
  backpointers: number;
  masks: number;
  orderMaps: number;
  transposeBack: number;
  record: number;
  dpRows: number;
  total: number;
}

export interface SeamMemoryOptions {
  axis?: SeamAxis;
  count?: number;
  recordOrder?: boolean;
  hasProtect?: boolean;
  hasRemove?: boolean;
}

/** Peak-memory model documented in the module header. Pure arithmetic; nothing is allocated. */
export function estimateSeamCarveMemory(
  width: number,
  height: number,
  opts: SeamMemoryOptions = {}
): SeamMemoryEstimate {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 0 || height < 0) {
    throw new RangeError('estimateSeamCarveMemory needs non-negative integer width and height');
  }
  const px = width * height;
  const axis = opts.axis ?? 'vertical';
  const count = opts.count ?? 0;
  const maskCount = (opts.hasProtect ? 1 : 0) + (opts.hasRemove ? 1 : 0);
  const seamLength = axis === 'vertical' ? height : width;
  const lanes = axis === 'vertical' ? width : height;
  const parts = {
    workingRgba: 4 * px,
    resultRgba: 4 * px,
    backpointers: px,
    masks: maskCount * px,
    orderMaps: opts.recordOrder ? 8 * px : 0,
    transposeBack: opts.recordOrder && axis === 'horizontal' ? 4 * px : 0,
    record: 4 * seamLength * count,
    dpRows: 16 * lanes,
  };
  return { ...parts, total: Object.values(parts).reduce((a, b) => a + b, 0) };
}

/**
 * Crude YCbCr skin-tone box, usable as a `protectWeight` hook. HEURISTIC ONLY: it fires on
 * many non-skin warm tones and misses skin in unusual light or on dark/very light complexions.
 */
export function skinProtectWeight(r: number, g: number, b: number, a: number): number {
  if (a < 128) return 0;
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  return cb >= 77 && cb <= 127 && cr >= 133 && cr <= 173 ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------
// Internals. A `Plane` is always in "vertical" orientation: seams run top to bottom. Rows keep the
// source stride, and `cw` (current width) shrinks as seams are removed.
// ---------------------------------------------------------------------------------------------

interface Plane {
  rgba: Uint8ClampedArray;
  protect: Uint8Array | null;
  remove: Uint8Array | null;
  /** Source x of every cell, only when an order map is wanted. */
  origX: Int32Array | null;
  stride: number;
  cw: number;
  height: number;
}

function fail(code: SeamCarveErrorCode, message: string): never {
  throw new SeamCarveError(code, message);
}

function checkImage(image: SeamImage, opts: SeamOptions): void {
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    fail('invalid-input', `image size must be positive integers, got ${width}x${height}`);
  }
  if (data.length !== width * height * 4) {
    fail('invalid-input', `image data length ${data.length} does not match ${width}x${height} RGBA`);
  }
  const limit = opts.maxPixels ?? SEAM_CARVE_MAX_PIXELS;
  if (!Number.isFinite(limit) || limit <= 0) {
    fail('invalid-input', `maxPixels must be a finite positive number, got ${String(limit)}`);
  }
  if (width * height > limit) {
    fail(
      'too-large',
      `${width}x${height} (${width * height} px) exceeds the supported ${limit} px; carve a downscaled copy`
    );
  }
  for (const [name, mask] of [
    ['protect', opts.protect],
    ['remove', opts.remove],
  ] as const) {
    if (mask && mask.length !== width * height) {
      fail('invalid-input', `${name} mask length ${mask.length} does not match ${width * height}`);
    }
  }
}

function transposeBytes(
  src: ArrayLike<number>,
  w: number,
  h: number,
  bpp: number,
  Out: typeof Uint8ClampedArray
): Uint8ClampedArray;
function transposeBytes(src: ArrayLike<number>, w: number, h: number, bpp: number, Out: typeof Uint8Array): Uint8Array;
function transposeBytes(
  src: ArrayLike<number>,
  w: number,
  h: number,
  bpp: number,
  Out: typeof Uint32Array
): Uint32Array;
function transposeBytes(
  src: ArrayLike<number>,
  w: number,
  h: number,
  bpp: number,
  Out: typeof Uint8ClampedArray | typeof Uint8Array | typeof Uint32Array
): Uint8ClampedArray | Uint8Array | Uint32Array {
  const dst = new Out(w * h * bpp);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * bpp;
      const d = (x * h + y) * bpp;
      for (let k = 0; k < bpp; k++) dst[d + k] = src[s + k] as number;
    }
  }
  return dst;
}

/** Merge an optional hook into a private copy of the protect mask. */
function resolveProtect(image: SeamImage, opts: SeamOptions): Uint8Array | null {
  const { width, height, data } = image;
  if (!opts.protectWeight) return opts.protect ? opts.protect.slice() : null;
  const out = opts.protect ? opts.protect.slice() : new Uint8Array(width * height);
  const hook = opts.protectWeight;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const w = hook(
        data[p * 4] as number,
        data[p * 4 + 1] as number,
        data[p * 4 + 2] as number,
        data[p * 4 + 3] as number,
        x,
        y
      );
      const q = Number.isFinite(w) ? Math.round(Math.min(1, Math.max(0, w)) * 255) : 0;
      if (q > (out[p] as number)) out[p] = q;
    }
  }
  return out;
}

function makePlane(image: SeamImage, opts: SeamOptions, withOrigX: boolean): Plane {
  const axis = opts.axis ?? 'vertical';
  const protect = resolveProtect(image, opts);
  const remove = opts.remove ? opts.remove.slice() : null;
  let { width, height } = image;
  let rgba: Uint8ClampedArray;
  let p: Uint8Array | null = protect;
  let r: Uint8Array | null = remove;
  if (axis === 'horizontal') {
    rgba = transposeBytes(image.data, width, height, 4, Uint8ClampedArray);
    if (p) p = transposeBytes(p, width, height, 1, Uint8Array);
    if (r) r = transposeBytes(r, width, height, 1, Uint8Array);
    [width, height] = [height, width];
  } else {
    rgba = new Uint8ClampedArray(image.data);
  }
  let origX: Int32Array | null = null;
  if (withOrigX) {
    origX = new Int32Array(width * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) origX[y * width + x] = x;
  }
  return { rgba, protect: p, remove: r, origX, stride: width, cw: width, height };
}

/** L1 distance between two premultiplied RGBA pixels at byte offsets `a` and `b`. */
function pixelDiff(d: Uint8ClampedArray, a: number, b: number): number {
  const aa = d[a + 3] as number;
  const ab = d[b + 3] as number;
  return (
    Math.abs((d[a] as number) * aa - (d[b] as number) * ab) +
    Math.abs((d[a + 1] as number) * aa - (d[b + 1] as number) * ab) +
    Math.abs((d[a + 2] as number) * aa - (d[b + 2] as number) * ab) +
    255 * Math.abs(aa - ab)
  );
}

interface Scratch {
  dir: Uint8Array;
  rowA: Float64Array;
  rowB: Float64Array;
}

function makeScratch(stride: number, height: number): Scratch {
  return { dir: new Uint8Array(stride * height), rowA: new Float64Array(stride), rowB: new Float64Array(stride) };
}

/** Fill `out` (length `plane.height`) with the minimal seam of the plane's current `cw` columns. */
function findSeamInPlane(plane: Plane, energy: SeamEnergy, scratch: Scratch, out: Uint32Array): void {
  const { rgba, protect, remove, stride, cw, height } = plane;
  if (cw < 2) fail('too-narrow', 'cannot find a seam in an image one pixel wide');
  // Any seam that touches no mask pixel costs less than MAX_STEP_COST * height (row 0 has no diagonal term, so it falls
  // short by one cu). The worst case is a seam forced into a staircase of maximum-cost diagonal steps by pinned
  // pixels, which is why the bound prices every row at a full MAX_STEP_COST; a test builds exactly that case.
  const biasUnit = MAX_STEP_COST * height + 1;
  const { dir } = scratch;
  let prev = scratch.rowA;
  let cur = scratch.rowB;

  for (let i = 0; i < height; i++) {
    const row = i * stride;
    for (let j = 0; j < cw; j++) {
      const idx = row + j;
      let m = 0;
      if (protect) m += protect[idx] as number;
      if (remove) m -= remove[idx] as number;
      const bias = m === 0 ? 0 : (m * biasUnit) / 255;
      const hasBoth = j > 0 && j < cw - 1;

      if (energy === 'forward') {
        const cu = hasBoth ? pixelDiff(rgba, (idx - 1) * 4, (idx + 1) * 4) : 0;
        if (i === 0) {
          cur[j] = cu + bias;
          continue;
        }
        const up = (idx - stride) * 4;
        let best = Infinity;
        let d = 1;
        if (j > 0) {
          best = (prev[j - 1] as number) + cu + pixelDiff(rgba, up, (idx - 1) * 4);
          d = 0;
        }
        const vUp = (prev[j] as number) + cu;
        if (vUp < best) {
          best = vUp;
          d = 1;
        }
        if (j < cw - 1) {
          const vr = (prev[j + 1] as number) + cu + pixelDiff(rgba, up, (idx + 1) * 4);
          if (vr < best) {
            best = vr;
            d = 2;
          }
        }
        cur[j] = best + bias;
        dir[idx] = d;
      } else {
        const l = j > 0 ? idx - 1 : idx;
        const r = j < cw - 1 ? idx + 1 : idx;
        const u = i > 0 ? idx - stride : idx;
        const dn = i < height - 1 ? idx + stride : idx;
        const e = pixelDiff(rgba, l * 4, r * 4) + pixelDiff(rgba, u * 4, dn * 4);
        if (i === 0) {
          cur[j] = e + bias;
          continue;
        }
        let best = Infinity;
        let d = 1;
        if (j > 0) {
          best = prev[j - 1] as number;
          d = 0;
        }
        const vUp = prev[j] as number;
        if (vUp < best) {
          best = vUp;
          d = 1;
        }
        if (j < cw - 1 && (prev[j + 1] as number) < best) {
          best = prev[j + 1] as number;
          d = 2;
        }
        cur[j] = best + e + bias;
        dir[idx] = d;
      }
    }
    const t = prev;
    prev = cur;
    cur = t;
  }

  // After the final swap the last computed row is in `prev`.
  let bestJ = 0;
  let bestV = prev[0] as number;
  for (let j = 1; j < cw; j++) {
    if ((prev[j] as number) < bestV) {
      bestV = prev[j] as number;
      bestJ = j;
    }
  }
  let j = bestJ;
  out[height - 1] = j;
  for (let i = height - 1; i >= 1; i--) {
    j += (dir[i * stride + j] as number) - 1;
    out[i - 1] = j;
  }
}

/** Remove the seam from rgba/masks/origX in place, closing the gap, and shrink `cw`. */
function removeSeamFromPlane(plane: Plane, seam: Uint32Array): void {
  const { rgba, protect, remove, origX, stride, cw, height } = plane;
  for (let i = 0; i < height; i++) {
    const idx = i * stride + (seam[i] as number);
    const end = i * stride + cw;
    rgba.copyWithin(idx * 4, (idx + 1) * 4, end * 4);
    if (protect) protect.copyWithin(idx, idx + 1, end);
    if (remove) remove.copyWithin(idx, idx + 1, end);
    if (origX) origX.copyWithin(idx, idx + 1, end);
  }
  plane.cw = cw - 1;
}

function validateSeam(seam: ArrayLike<number>, length: number, cw: number, what: string): void {
  if (seam.length !== length) fail('bad-record', `${what}: expected ${length} entries, got ${seam.length}`);
  for (let i = 0; i < length; i++) {
    const x = seam[i] as number;
    if (!Number.isInteger(x) || x < 0 || x >= cw)
      fail('bad-record', `${what}: entry ${i} = ${x} is outside 0..${cw - 1}`);
    if (i > 0 && Math.abs(x - (seam[i - 1] as number)) > 1)
      fail('bad-record', `${what}: entry ${i} is not 8-connected`);
  }
}

/** Pack the plane's live `cw` columns into a tight image, undoing the transpose if needed. */
function extractImage(plane: Plane, axis: SeamAxis): SeamResultImage {
  const { rgba, stride, cw, height } = plane;
  const tight = new Uint8ClampedArray(cw * height * 4);
  for (let i = 0; i < height; i++) tight.set(rgba.subarray(i * stride * 4, (i * stride + cw) * 4), i * cw * 4);
  if (axis === 'vertical') return { data: tight, width: cw, height };
  return { data: transposeBytes(tight, cw, height, 4, Uint8ClampedArray), width: height, height: cw };
}

function assertCount(count: number, available: number, axis: SeamAxis): void {
  if (!Number.isInteger(count) || count < 0)
    fail('invalid-input', `seam count must be a non-negative integer, got ${count}`);
  if (count > available - 1) {
    fail(
      'too-narrow',
      `cannot remove ${count} ${axis} seams from a dimension of ${available} (at most ${available - 1})`
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

/**
 * Find the single minimal seam without removing it. Returns `height` x values for a vertical seam
 * (one per row) or `width` y values for a horizontal one (one per column).
 */
export function findSeam(image: SeamImage, opts: SeamOptions = {}): Uint32Array {
  checkImage(image, opts);
  const plane = makePlane(image, opts, false);
  const out = new Uint32Array(plane.height);
  findSeamInPlane(plane, opts.energy ?? 'forward', makeScratch(plane.stride, plane.height), out);
  return out;
}

/**
 * Remove `count` minimal seams one after another (re-running the DP on the shrunken image each
 * time, as in the original paper) and record them. The input is never modified.
 */
export function carveSeams(image: SeamImage, count: number, opts: SeamCarveOptions = {}): SeamCarveResult {
  checkImage(image, opts);
  const axis = opts.axis ?? 'vertical';
  const energy = opts.energy ?? 'forward';
  assertCount(count, axis === 'vertical' ? image.width : image.height, axis);

  const plane = makePlane(image, opts, !!opts.recordOrder);
  const seamLength = plane.height;
  const seams = new Uint32Array(count * seamLength);
  const order = opts.recordOrder ? new Uint32Array(plane.stride * plane.height).fill(count) : null;
  const scratch = makeScratch(plane.stride, plane.height);
  const seam = new Uint32Array(seamLength);

  for (let s = 0; s < count; s++) {
    findSeamInPlane(plane, energy, scratch, seam);
    seams.set(seam, s * seamLength);
    if (order && plane.origX) {
      for (let i = 0; i < seamLength; i++) {
        const src = plane.origX[i * plane.stride + (seam[i] as number)] as number;
        order[i * plane.stride + src] = s;
      }
    }
    removeSeamFromPlane(plane, seam);
  }

  const record: SeamRecord = {
    axis,
    energy,
    width: image.width,
    height: image.height,
    count,
    seamLength,
    seams,
  };
  const orderOut =
    order && axis === 'horizontal' ? transposeBytes(order, plane.stride, plane.height, 1, Uint32Array) : order;
  return { image: extractImage(plane, axis), record, order: orderOut };
}

/**
 * Re-apply the first `count` recorded seams (default: all) to `image`, with no energy
 * computation. Applying a record to the image it was recorded on reproduces `carveSeams`'s result
 * byte for byte. Throws `bad-record` for a record that does not fit the image. A record made on a
 * source above `SEAM_CARVE_MAX_PIXELS` (under a raised `maxPixels`) needs the same `maxPixels` here.
 */
export function applySeamRecord(
  image: SeamImage,
  record: SeamRecord,
  count: number = record.count,
  limits: SeamLimitOptions = {}
): SeamResultImage {
  checkImage(image, limits);
  if (image.width !== record.width || image.height !== record.height) {
    fail('bad-record', `record is for ${record.width}x${record.height}, image is ${image.width}x${image.height}`);
  }
  if (!Number.isInteger(count) || count < 0 || count > record.count) {
    fail('bad-record', `count ${count} is outside 0..${record.count}`);
  }
  if (record.seams.length !== record.count * record.seamLength)
    fail('bad-record', 'seams length does not match count * seamLength');
  const plane = makePlane(image, { axis: record.axis }, false);
  if (record.seamLength !== plane.height) fail('bad-record', `seamLength ${record.seamLength} != ${plane.height}`);
  for (let s = 0; s < count; s++) {
    const seam = record.seams.subarray(s * record.seamLength, (s + 1) * record.seamLength);
    validateSeam(seam, plane.height, plane.cw, `seam ${s}`);
    removeSeamFromPlane(plane, seam);
  }
  return extractImage(plane, record.axis);
}

/** Per-lane iteration shared by the order-map consumers: lanes are rows (vertical) or columns. */
function laneGeometry(width: number, height: number, axis: SeamAxis) {
  return axis === 'vertical'
    ? { lanes: height, laneLen: width, laneStride: width, step: 1 }
    : { lanes: width, laneLen: height, laneStride: 1, step: width };
}

/**
 * Resize to `removeCount` fewer columns (vertical) or rows (horizontal) by thresholding an order
 * map from `carveSeams(..., {recordOrder: true})`: keep the pixels whose rank is >= removeCount.
 * Equals carving `removeCount` seams iteratively, by construction, and is O(width * height). An order
 * map made on a source above `SEAM_CARVE_MAX_PIXELS` (under a raised `maxPixels`) needs the same
 * `maxPixels` here.
 */
export function resizeFromOrder(
  image: SeamImage,
  order: Uint32Array,
  axis: SeamAxis,
  removeCount: number,
  limits: SeamLimitOptions = {}
): SeamResultImage {
  checkImage(image, limits);
  const { width, height, data } = image;
  if (order.length !== width * height) fail('invalid-input', 'order map size does not match the image');
  if (!Number.isInteger(removeCount) || removeCount < 0) fail('invalid-input', `bad removeCount ${removeCount}`);
  const { lanes, laneLen, laneStride, step } = laneGeometry(width, height, axis);
  if (removeCount > laneLen - 1) fail('too-narrow', `removeCount ${removeCount} leaves no pixels`);
  const keep = laneLen - removeCount;
  const outW = axis === 'vertical' ? keep : width;
  const outH = axis === 'vertical' ? height : keep;
  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let lane = 0; lane < lanes; lane++) {
    const base = lane * laneStride;
    let k = 0;
    for (let t = 0; t < laneLen; t++) {
      const p = base + t * step;
      if ((order[p] as number) < removeCount) continue;
      if (k >= keep) fail('invalid-input', 'order map does not remove exactly removeCount pixels per lane');
      const dst = axis === 'vertical' ? lane * outW + k : k * outW + lane;
      out.set(data.subarray(p * 4, p * 4 + 4), dst * 4);
      k++;
    }
    if (k !== keep) fail('invalid-input', 'order map does not remove exactly removeCount pixels per lane');
  }
  return { data: out, width: outW, height: outH };
}

/** Alpha-weighted average of two RGBA pixels into `out` at byte offset `o`. */
function blendInto(out: Uint8ClampedArray, o: number, d: Uint8ClampedArray | Uint8Array, a: number, b: number): void {
  const aa = d[a + 3] as number;
  const ab = d[b + 3] as number;
  const sum = aa + ab;
  if (sum === 0) {
    out[o] = d[a] as number;
    out[o + 1] = d[a + 1] as number;
    out[o + 2] = d[a + 2] as number;
    out[o + 3] = 0;
    return;
  }
  for (let k = 0; k < 3; k++) out[o + k] = Math.round(((d[a + k] as number) * aa + (d[b + k] as number) * ab) / sum);
  out[o + 3] = Math.round(sum / 2);
}

/**
 * Enlarge by inserting one new pixel after every pixel with rank < count in `order`
 * (Avidan-Shamir enlargement): the new pixel is the alpha-weighted mean of that pixel's two
 * neighbours across the seam direction; at a border the missing neighbour is clamped to the pixel
 * itself, so the new pixel is the mean of the border pixel and its one neighbour. Output is `count` wider
 * (vertical) or taller (horizontal). The seams come from the REMOVAL pass, so they are 8-connected
 * in the source and unique per lane. Insertion quality is not validated here (see the brief). Takes
 * the same `maxPixels` as the `carveSeams` call that made `order`.
 */
export function insertSeams(
  image: SeamImage,
  order: Uint32Array,
  axis: SeamAxis,
  count: number,
  limits: SeamLimitOptions = {}
): SeamResultImage {
  checkImage(image, limits);
  const { width, height, data } = image;
  if (order.length !== width * height) fail('invalid-input', 'order map size does not match the image');
  if (!Number.isInteger(count) || count < 0) fail('invalid-input', `bad insert count ${count}`);
  const { lanes, laneLen, laneStride, step } = laneGeometry(width, height, axis);
  if (count > laneLen - 1)
    fail('too-narrow', `count ${count} exceeds the ${laneLen - 1} seams a ${laneLen}-wide image can supply`);
  const outLen = laneLen + count;
  const outW = axis === 'vertical' ? outLen : width;
  const outH = axis === 'vertical' ? height : outLen;
  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let lane = 0; lane < lanes; lane++) {
    const base = lane * laneStride;
    let k = 0;
    let inserted = 0;
    const dstOf = () => (axis === 'vertical' ? lane * outW + k : k * outW + lane) * 4;
    for (let t = 0; t < laneLen; t++) {
      const p = base + t * step;
      out.set(data.subarray(p * 4, p * 4 + 4), dstOf());
      k++;
      if ((order[p] as number) < count) {
        const lo = base + Math.max(t - 1, 0) * step;
        const hi = base + Math.min(t + 1, laneLen - 1) * step;
        blendInto(out, dstOf(), data, lo * 4, hi * 4);
        k++;
        inserted++;
      }
    }
    if (inserted !== count) fail('invalid-input', 'order map does not hold exactly count seam pixels per lane');
  }
  return { data: out, width: outW, height: outH };
}

/**
 * Convenience: find `count` seams on the removal pass (honouring masks, hook and energy) and
 * insert them into the original image. The carved intermediate is discarded.
 */
export function enlargeSeams(image: SeamImage, count: number, opts: SeamOptions = {}): SeamResultImage {
  const axis = opts.axis ?? 'vertical';
  const { order } = carveSeams(image, count, { ...opts, recordOrder: true });
  return insertSeams(image, order as Uint32Array, axis, count, { maxPixels: opts.maxPixels });
}
