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
 * `recordOrder` (Int32 original-x map and Uint32 order map), plus 4 * seamLength * count for the
 * record. A horizontal carve costs the same: its transposes are written straight into those buffers.
 * The DP itself keeps two Float64 rows, not a full cost map: forward energy depends only on the
 * pixels, so backtracking uses the 1-byte backpointers.
 *
 * BOUNDS. `admitSeamCarve` refuses a request before a pixel is read or a buffer allocated: source,
 * output, seam count, memory and work, each injectable. Replay from a record is held to the source
 * limit only. `createSeamCarveJob` and `createSeamEnlargeJob` are the forms for a page: they run in
 * short units under `runSliced` (`src/filters/sliced-runner.ts`), which yields and honours Cancel.
 * `carveSeams` and `enlargeSeams` block their thread, so their default work limit is much lower.
 *
 * TIME. Each seam is O(width * height) (one DP over the current image) plus an O(width * height)
 * compaction, so k seams cost O(k * width * height). That is why interactive drag is meant to be
 * served from a precomputed order map built once, ideally on a downscaled copy.
 */

import type { SlicedJob } from '../filters/sliced-runner.ts';

/** Source images larger than this many pixels are refused (see `SeamCarveError`). Placeholder pending measurement. */
export const SEAM_CARVE_MAX_PIXELS = 25_000_000;

export interface SeamCarveLimits {
  /** Pixels in the result of enlarging; a carve only makes the source smaller. */
  maxOutputPixels: number;
  /** Seams in one request. */
  maxSeams: number;
  /** `estimateSeamCarveMemory(...).total`. */
  maxWorkingBytes: number;
  /** `estimateSeamCarveWork(...)`: pixels visited by all seam searches together. */
  maxWork: number;
}

/**
 * Default limits of a sliced run. One pixel of work costs about 40 ns (30 to 58 measured, 1 to 24 MP, Node 24 on an
 * Apple laptop), so `maxWork` is about 200 seconds: it takes 400 seams from 4000 x 3000 (4.6e9), and refuses
 * what would run longer. The others refuse nothing that the source cap admits at that work: twice the source cap for
 * the output, the longest side of a PSD for the seam count, and 512 MiB for memory (every map and mask at the
 * source cap is 475 MB, plus the record).
 */
export const SEAM_CARVE_LIMITS: Readonly<SeamCarveLimits> = {
  maxOutputPixels: 2 * SEAM_CARVE_MAX_PIXELS,
  maxSeams: 30_000,
  maxWorkingBytes: 512 * 1024 * 1024,
  maxWork: 5_000_000_000,
};

/**
 * Default `maxWork` of the functions that block their thread: about 5 seconds at 40 ns a pixel, five seams at the
 * source cap. Use a job for more, or raise it only off the main thread.
 */
export const SEAM_CARVE_BLOCKING_MAX_WORK = 125_000_000;

/** Pixels one unit of a job covers: about 3 ms of seam search, well inside the runner's slice budget. */
const UNIT_PIXELS = 65_536;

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
  /** Overrides of the default limits. Not taken by the replay functions, which only hold the source to `maxPixels`. */
  limits?: Partial<SeamCarveLimits>;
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

export type SeamCarveErrorCode =
  | 'invalid-input'
  | 'too-large'
  | 'output-too-large'
  | 'too-many-seams'
  | 'too-much-memory'
  | 'too-much-work'
  | 'too-narrow'
  | 'bad-record';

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
    record: 4 * seamLength * count,
    dpRows: 16 * lanes,
  };
  return { ...parts, total: Object.values(parts).reduce((a, b) => a + b, 0) };
}

/** Pixels visited by the searches for `count` seams: the image shrinks by one lane after each. Pure arithmetic. */
export function estimateSeamCarveWork(
  width: number,
  height: number,
  count: number,
  axis: SeamAxis = 'vertical'
): number {
  const [lanes, seamLength] = axis === 'vertical' ? [width, height] : [height, width];
  return (count * lanes - (count * (count - 1)) / 2) * seamLength;
}

export interface SeamCarveRequest extends SeamMemoryOptions, SeamLimitOptions {
  width: number;
  height: number;
  /** Columns (vertical) or rows (horizontal) to remove, or to add with `enlarge`. */
  count: number;
  enlarge?: boolean;
  limits?: Partial<SeamCarveLimits>;
}

/**
 * Throws a `SeamCarveError` whose message can be shown to the user if the request is over a limit; otherwise returns
 * what it will cost. Needs only the numbers, so a dialog can ask before it reads a pixel. Every carving
 * entry point calls it first. The memory of an enlargement is that of its carve: the inserted result (at most 8 bytes per
 * source pixel) and the order map are smaller than the buffers the carve has released by then.
 */
export function admitSeamCarve(request: SeamCarveRequest): { workingBytes: number; work: number } {
  const { width, height, count, axis = 'vertical', enlarge = false } = request;
  checkSource(width, height, request.maxPixels);
  const limitOf = (key: keyof SeamCarveLimits): number => {
    const value = request.limits?.[key] ?? SEAM_CARVE_LIMITS[key];
    if (!Number.isFinite(value) || value <= 0) {
      fail('invalid-input', `${key} must be a finite positive number, got ${String(value)}`);
    }
    return value;
  };
  const maxSeams = limitOf('maxSeams');
  const maxOutputPixels = limitOf('maxOutputPixels');
  const maxWorkingBytes = limitOf('maxWorkingBytes');
  const maxWork = limitOf('maxWork');
  assertCount(count, axis === 'vertical' ? width : height, axis);

  const lines = axis === 'vertical' ? 'columns' : 'rows';
  const verb = enlarge ? 'Add' : 'Remove';
  const size = `${grouped(width)} x ${grouped(height)}`;
  const amount = `${grouped(count)} ${count === 1 ? lines.slice(0, -1) : lines}`;
  const task = enlarge ? `Adding ${amount} to a ${size} image` : `Removing ${amount} from a ${size} image`;
  const smaller = 'educe the image size first';

  if (count > maxSeams) {
    fail(
      'too-many-seams',
      `${task} is more than the ${grouped(maxSeams)} ${lines} Content-Aware Scale can change at a time. ${verb} fewer ${lines}.`
    );
  }
  const outputPixels = width * height + count * (axis === 'vertical' ? height : width);
  if (enlarge && outputPixels > maxOutputPixels) {
    fail(
      'output-too-large',
      `${task} gives ${grouped(outputPixels)} pixels; Content-Aware Scale supports a result of up to ${grouped(maxOutputPixels)}. Add fewer ${lines}, or r${smaller}.`
    );
  }
  const memoryFor = (seams: number) =>
    estimateSeamCarveMemory(width, height, {
      ...request,
      count: seams,
      recordOrder: request.recordOrder || enlarge,
    }).total;
  const workingBytes = memoryFor(count);
  if (workingBytes > maxWorkingBytes) {
    fail(
      'too-much-memory',
      `${task} needs about ${grouped(Math.ceil(workingBytes / 1e6))} MB of memory; the limit is ${grouped(Math.floor(maxWorkingBytes / 1e6))} MB. ${memoryFor(1) <= maxWorkingBytes ? `${verb} fewer ${lines}, or r` : 'R'}${smaller}.`
    );
  }
  const work = estimateSeamCarveWork(width, height, count, axis);
  if (work > maxWork) {
    // Work grows with the count, so bisect for the largest count that fits.
    let most = 0;
    for (let over = count; over - most > 1;) {
      const mid = Math.floor((most + over) / 2);
      if (estimateSeamCarveWork(width, height, mid, axis) <= maxWork) most = mid;
      else over = mid;
    }
    fail(
      'too-much-work',
      `${task} would take too long. ${most > 0 ? `${verb} at most ${grouped(most)} ${lines} at a time, or r` : 'R'}${smaller}.`
    );
  }
  return { workingBytes, work };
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

const grouped = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

function checkSource(width: number, height: number, maxPixels: number = SEAM_CARVE_MAX_PIXELS): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    fail('invalid-input', `image size must be positive integers, got ${width}x${height}`);
  }
  if (!Number.isFinite(maxPixels) || maxPixels <= 0) {
    fail('invalid-input', `maxPixels must be a finite positive number, got ${String(maxPixels)}`);
  }
  if (width * height > maxPixels) {
    fail(
      'too-large',
      `This image is ${grouped(width)} x ${grouped(height)} (${grouped(width * height)} pixels); Content-Aware Scale supports up to ${grouped(maxPixels)} pixels. Reduce the image size first.`
    );
  }
}

function checkImage(image: SeamImage, opts: SeamOptions): void {
  const { width, height, data } = image;
  checkSource(width, height, opts.maxPixels);
  if (data.length !== width * height * 4) {
    fail('invalid-input', `image data length ${data.length} does not match ${width}x${height} RGBA`);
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

/** Every buffer of a plane, sized and empty. `fillPlaneRows` (and `applyProtectHook`) give it its contents. */
function allocatePlane(image: SeamImage, opts: SeamOptions, withOrigX: boolean): Plane {
  const [stride, height] =
    (opts.axis ?? 'vertical') === 'vertical' ? [image.width, image.height] : [image.height, image.width];
  const px = stride * height;
  return {
    rgba: new Uint8ClampedArray(px * 4),
    protect: opts.protect || opts.protectWeight ? new Uint8Array(px) : null,
    remove: opts.remove ? new Uint8Array(px) : null,
    origX: withOrigX ? new Int32Array(px) : null,
    stride,
    cw: stride,
    height,
  };
}

/** Copy plane rows `from..to` out of the source, transposing for a horizontal carve. */
function fillPlaneRows(plane: Plane, image: SeamImage, opts: SeamOptions, from: number, to: number): void {
  const { rgba, protect, remove, origX, stride } = plane;
  if ((opts.axis ?? 'vertical') === 'vertical') {
    const a = from * stride;
    const b = to * stride;
    rgba.set(image.data.subarray(a * 4, b * 4), a * 4);
    if (protect && opts.protect) protect.set(opts.protect.subarray(a, b), a);
    if (remove && opts.remove) remove.set(opts.remove.subarray(a, b), a);
  } else {
    const { data, width } = image;
    for (let y = from; y < to; y++) {
      for (let x = 0; x < stride; x++) {
        const d = y * stride + x;
        const s = x * width + y;
        for (let k = 0; k < 4; k++) rgba[d * 4 + k] = data[s * 4 + k] as number;
        if (protect && opts.protect) protect[d] = opts.protect[s] as number;
        if (remove && opts.remove) remove[d] = opts.remove[s] as number;
      }
    }
  }
  if (origX) for (let y = from; y < to; y++) for (let x = 0; x < stride; x++) origX[y * stride + x] = x;
}

/** Merge the hook into the filled plane's protect mask, for SOURCE rows `from..to`: the hook sees source order. */
function applyProtectHook(plane: Plane, image: SeamImage, opts: SeamOptions, from: number, to: number): void {
  const hook = opts.protectWeight;
  const out = plane.protect;
  if (!hook || !out) return;
  const { width, data } = image;
  const vertical = (opts.axis ?? 'vertical') === 'vertical';
  for (let y = from; y < to; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const w = hook(data[p] as number, data[p + 1] as number, data[p + 2] as number, data[p + 3] as number, x, y);
      const q = Number.isFinite(w) ? Math.round(Math.min(1, Math.max(0, w)) * 255) : 0;
      const d = vertical ? y * width + x : x * plane.stride + y;
      if (q > (out[d] as number)) out[d] = q;
    }
  }
}

function makePlane(image: SeamImage, opts: SeamOptions): Plane {
  const plane = allocatePlane(image, opts, false);
  fillPlaneRows(plane, image, opts, 0, plane.height);
  applyProtectHook(plane, image, opts, 0, image.height);
  return plane;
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
  /** Cost of the last searched row, and the row to write next; they swap after every row. */
  prev: Float64Array;
  cur: Float64Array;
}

function makeScratch(stride: number, height: number): Scratch {
  return { dir: new Uint8Array(stride * height), prev: new Float64Array(stride), cur: new Float64Array(stride) };
}

/** The DP over rows `from..to` of the plane's current `cw` columns. Rows must be searched in order, from 0. */
function searchRows(plane: Plane, energy: SeamEnergy, scratch: Scratch, from: number, to: number): void {
  const { rgba, protect, remove, stride, cw, height } = plane;
  if (cw < 2) fail('too-narrow', 'cannot find a seam in an image one pixel wide');
  // Any seam that touches no mask pixel costs less than MAX_STEP_COST * height (row 0 has no diagonal term, so it falls
  // short by one cu). The worst case is a seam forced into a staircase of maximum-cost diagonal steps by pinned
  // pixels, which is why the bound prices every row at a full MAX_STEP_COST; a test builds exactly that case.
  const biasUnit = MAX_STEP_COST * height + 1;
  const { dir } = scratch;
  let { prev, cur } = scratch;

  for (let i = from; i < to; i++) {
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
  scratch.prev = prev;
  scratch.cur = cur;
}

/** Fill `out` (length `plane.height`) with the minimal seam, once every row has been searched. */
function traceSeam(plane: Plane, scratch: Scratch, out: Uint32Array): void {
  const { stride, cw, height } = plane;
  const { dir, prev } = scratch;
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

/** Close the gap the seam leaves in rows `from..to` of rgba/masks/origX. The caller shrinks `cw` after the last row. */
function removeSeamRows(plane: Plane, seam: Uint32Array, from: number, to: number): void {
  const { rgba, protect, remove, origX, stride, cw } = plane;
  for (let i = from; i < to; i++) {
    const idx = i * stride + (seam[i] as number);
    const end = i * stride + cw;
    rgba.copyWithin(idx * 4, (idx + 1) * 4, end * 4);
    if (protect) protect.copyWithin(idx, idx + 1, end);
    if (remove) remove.copyWithin(idx, idx + 1, end);
    if (origX) origX.copyWithin(idx, idx + 1, end);
  }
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

/** An empty image for the plane's live `cw` columns, in the source's orientation. */
function allocateResult({ cw, height }: Plane, axis: SeamAxis): SeamResultImage {
  const data = new Uint8ClampedArray(cw * height * 4);
  return axis === 'vertical' ? { data, width: cw, height } : { data, width: height, height: cw };
}

/** Pack plane rows `from..to` into the result, undoing the transpose if needed. */
function extractRows(plane: Plane, axis: SeamAxis, out: SeamResultImage, from: number, to: number): void {
  const { rgba, stride, cw, height } = plane;
  for (let i = from; i < to; i++) {
    const row = i * stride * 4;
    if (axis === 'vertical') {
      out.data.set(rgba.subarray(row, row + cw * 4), i * cw * 4);
      continue;
    }
    for (let j = 0; j < cw; j++) {
      const d = (j * height + i) * 4;
      for (let k = 0; k < 4; k++) out.data[d + k] = rgba[row + j * 4 + k] as number;
    }
  }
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

/** What `admitSeamCarve` needs to know of a call. */
const requestOf = (image: SeamImage, count: number, opts: SeamCarveOptions, enlarge = false): SeamCarveRequest => ({
  width: image.width,
  height: image.height,
  count,
  axis: opts.axis,
  recordOrder: opts.recordOrder,
  hasProtect: !!(opts.protect || opts.protectWeight),
  hasRemove: !!opts.remove,
  maxPixels: opts.maxPixels,
  limits: opts.limits,
  enlarge,
});

/** The same options with the lower default work limit of a call that blocks its thread. */
const blocking = <T extends SeamOptions>(opts: T): T => ({
  ...opts,
  limits: { ...opts.limits, maxWork: opts.limits?.maxWork ?? SEAM_CARVE_BLOCKING_MAX_WORK },
});

/** Lanes of `laneLength` pixels cut into units of about `UNIT_PIXELS`, at least one lane each. */
function bandsOf(lanes: number, laneLength: number) {
  const size = Math.max(1, Math.floor(UNIT_PIXELS / laneLength));
  return {
    count: Math.ceil(lanes / size),
    range: (band: number): [number, number] => [band * size, Math.min(lanes, (band + 1) * size)],
  };
}

function runToEnd<T>(job: SlicedJob<T>): T {
  try {
    for (let i = 0; i < job.unitCount; i++) job.runUnit(i);
    return job.result();
  } finally {
    job.dispose();
  }
}

/** The one carving loop, for a request that has been admitted. Buffers are allocated by the first unit. */
function carveJob(image: SeamImage, count: number, opts: SeamCarveOptions): SlicedJob<SeamCarveResult> {
  const axis = opts.axis ?? 'vertical';
  const energy = opts.energy ?? 'forward';
  const [stride, height] = axis === 'vertical' ? [image.width, image.height] : [image.height, image.width];
  const bands = bandsOf(height, stride);
  const hookBands = bandsOf(image.height, image.width);
  const hookUnits = opts.protectWeight ? hookBands.count : 0;
  const carveStart = bands.count + hookUnits;
  const extractStart = carveStart + count * 2 * bands.count;

  const allocate = () => {
    const plane = allocatePlane(image, opts, !!opts.recordOrder);
    return {
      plane,
      scratch: makeScratch(stride, height),
      seam: new Uint32Array(height),
      seams: new Uint32Array(count * height),
      order: opts.recordOrder ? new Uint32Array(stride * height) : null,
      out: null as SeamResultImage | null,
      done: false,
    };
  };
  let state: ReturnType<typeof allocate> | null = null;

  const runUnit = (unit: number): void => {
    state ??= allocate();
    const { plane, scratch, seam, seams, order } = state;
    if (unit < bands.count) {
      const [from, to] = bands.range(unit);
      fillPlaneRows(plane, image, opts, from, to);
      order?.fill(count, from * stride, to * stride);
    } else if (unit < carveStart) {
      applyProtectHook(plane, image, opts, ...hookBands.range(unit - bands.count));
    } else if (unit < extractStart) {
      const step = unit - carveStart;
      const s = Math.floor(step / (2 * bands.count));
      const phase = step % (2 * bands.count);
      const last = phase % bands.count === bands.count - 1;
      const [from, to] = bands.range(phase % bands.count);
      if (phase < bands.count) {
        searchRows(plane, energy, scratch, from, to);
        if (last) {
          traceSeam(plane, scratch, seam);
          seams.set(seam, s * height);
        }
        return;
      }
      if (order && plane.origX) {
        for (let i = from; i < to; i++) {
          const src = plane.origX[i * stride + (seam[i] as number)] as number;
          // `order` is in the source's layout; a horizontal plane is its transpose.
          order[axis === 'vertical' ? i * stride + src : src * height + i] = s;
        }
      }
      removeSeamRows(plane, seam, from, to);
      if (last) plane.cw -= 1;
    } else {
      state.out ??= allocateResult(plane, axis);
      const band = unit - extractStart;
      extractRows(plane, axis, state.out, ...bands.range(band));
      state.done = band === bands.count - 1;
    }
  };

  return {
    unitCount: extractStart + bands.count,
    runUnit,
    result: () => {
      if (!state?.done || !state.out) throw new Error('the seam carving job is not finished');
      const { width, height: imageHeight } = image;
      const { seams, order, out } = state;
      return {
        image: out,
        record: { axis, energy, width, height: imageHeight, count, seamLength: height, seams },
        order,
      };
    },
    dispose: () => {
      state = null;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

/**
 * Find the single minimal seam without removing it. Returns `height` x values for a vertical seam
 * (one per row) or `width` y values for a horizontal one (one per column).
 */
export function findSeam(image: SeamImage, opts: SeamOptions = {}): Uint32Array {
  admitSeamCarve(requestOf(image, 1, blocking(opts)));
  checkImage(image, opts);
  const plane = makePlane(image, opts);
  const out = new Uint32Array(plane.height);
  const scratch = makeScratch(plane.stride, plane.height);
  searchRows(plane, opts.energy ?? 'forward', scratch, 0, plane.height);
  traceSeam(plane, scratch, out);
  return out;
}

/**
 * Remove `count` minimal seams one after another (re-running the DP on the shrunken image each
 * time, as in the original paper) and record them. The input is never modified. Blocks its thread, so it
 * takes at most `SEAM_CARVE_BLOCKING_MAX_WORK` by default; `createSeamCarveJob` gives the same bytes in slices.
 */
export function carveSeams(image: SeamImage, count: number, opts: SeamCarveOptions = {}): SeamCarveResult {
  return runToEnd(createSeamCarveJob(image, count, blocking(opts)));
}

/**
 * `carveSeams` as a job for `runSliced`. A request over a limit throws here, before anything is allocated.
 * The runner yields between units, and a run whose signal is aborted never gives a result: abort it when the
 * document, layer or dialog it belongs to changes. The job reads `image` and the masks while it runs, so they must
 * not be written to until it ends.
 */
export function createSeamCarveJob(
  image: SeamImage,
  count: number,
  opts: SeamCarveOptions = {}
): SlicedJob<SeamCarveResult> {
  admitSeamCarve(requestOf(image, count, opts));
  checkImage(image, opts);
  return carveJob(image, count, opts);
}

/**
 * Re-apply the first `count` recorded seams (default: all) to `image`, with no energy
 * computation. Applying a record to the image it was recorded on reproduces `carveSeams`'s result
 * byte for byte. Throws `bad-record` for a record that does not fit the image. `SeamCarveLimits` do not
 * apply: a result that was accepted once can always be replayed. A record made on a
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
  const plane = makePlane(image, { axis: record.axis });
  if (record.seamLength !== plane.height) fail('bad-record', `seamLength ${record.seamLength} != ${plane.height}`);
  for (let s = 0; s < count; s++) {
    const seam = record.seams.subarray(s * record.seamLength, (s + 1) * record.seamLength);
    validateSeam(seam, plane.height, plane.cw, `seam ${s}`);
    removeSeamRows(plane, seam, 0, plane.height);
    plane.cw -= 1;
  }
  const out = allocateResult(plane, record.axis);
  extractRows(plane, record.axis, out, 0, plane.height);
  return out;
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
  limits: SeamLimitOptions & { limits?: Partial<SeamCarveLimits> } = {}
): SeamResultImage {
  checkImage(image, limits);
  const { width, height } = image;
  if (order.length !== width * height) fail('invalid-input', 'order map size does not match the image');
  if (!Number.isInteger(count) || count < 0) fail('invalid-input', `bad insert count ${count}`);
  const { lanes, laneLen } = laneGeometry(width, height, axis);
  if (count > laneLen - 1)
    fail('too-narrow', `count ${count} exceeds the ${laneLen - 1} seams a ${laneLen}-wide image can supply`);
  // The one enlarging entry point that does not go through `admitSeamCarve`: it was given the seams already.
  const maxOutputPixels = limits.limits?.maxOutputPixels ?? SEAM_CARVE_LIMITS.maxOutputPixels;
  if (!Number.isFinite(maxOutputPixels) || maxOutputPixels <= 0)
    fail('invalid-input', `maxOutputPixels must be a finite positive number, got ${String(maxOutputPixels)}`);
  const outputPixels = width * height + count * (axis === 'vertical' ? height : width);
  if (outputPixels > maxOutputPixels)
    fail(
      'output-too-large',
      `The result would have ${grouped(outputPixels)} pixels; Content-Aware Scale supports a result of up to ${grouped(maxOutputPixels)}.`
    );
  const out = allocateInsertion(image, axis, count);
  insertLanes(image, order, axis, count, out, 0, lanes);
  return out;
}

function allocateInsertion({ width, height }: SeamImage, axis: SeamAxis, count: number): SeamResultImage {
  const outW = axis === 'vertical' ? width + count : width;
  const outH = axis === 'vertical' ? height : height + count;
  return { data: new Uint8ClampedArray(outW * outH * 4), width: outW, height: outH };
}

/** `insertSeams` for lanes `from..to`. */
function insertLanes(
  image: SeamImage,
  order: Uint32Array,
  axis: SeamAxis,
  count: number,
  result: SeamResultImage,
  from: number,
  to: number
): void {
  const { width, height, data } = image;
  const { data: out, width: outW } = result;
  const { laneLen, laneStride, step } = laneGeometry(width, height, axis);
  for (let lane = from; lane < to; lane++) {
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
}

/**
 * Convenience: find `count` seams on the removal pass (honouring masks, hook and energy) and
 * insert them into the original image. The carved intermediate is discarded. Blocks its thread, like `carveSeams`.
 */
export function enlargeSeams(image: SeamImage, count: number, opts: SeamOptions = {}): SeamResultImage {
  return runToEnd(createSeamEnlargeJob(image, count, blocking(opts)));
}

/** `enlargeSeams` as a job for `runSliced`, on the terms of `createSeamCarveJob`. */
export function createSeamEnlargeJob(
  image: SeamImage,
  count: number,
  opts: SeamOptions = {}
): SlicedJob<SeamResultImage> {
  admitSeamCarve(requestOf(image, count, opts, true));
  checkImage(image, opts);
  const axis = opts.axis ?? 'vertical';
  const carve = carveJob(image, count, { ...opts, recordOrder: true });
  const { lanes, laneLen } = laneGeometry(image.width, image.height, axis);
  const bands = bandsOf(lanes, laneLen);
  let order: Uint32Array | null = null;
  let out: SeamResultImage | null = null;
  let done = false;
  return {
    unitCount: carve.unitCount + bands.count,
    runUnit: (unit) => {
      if (unit < carve.unitCount) {
        carve.runUnit(unit);
        return;
      }
      if (!order || !out) {
        order = carve.result().order as Uint32Array;
        carve.dispose();
        out = allocateInsertion(image, axis, count);
      }
      const band = unit - carve.unitCount;
      insertLanes(image, order, axis, count, out, ...bands.range(band));
      done = band === bands.count - 1;
    },
    result: () => {
      if (!done || !out) throw new Error('the seam enlargement job is not finished');
      return out;
    },
    dispose: () => {
      carve.dispose();
      order = null;
      out = null;
    },
  };
}
