/**
 * Edge-aware smoothing filters: Median, Surface Blur, Dust and Scratches (PH-33-S09, step 33F).
 *
 * Pure, dependency-free CPU REFERENCE implementations over 8-bit straight-alpha RGBA buffers
 * (anything shaped like `ImageData`). Admitted into Filter ▸ Noise / Blur by PEWORK-248: the filter
 * registry's algo 1 of each runs exactly these functions (`filters/studio-bands.ts` runs them in
 * slices on the main thread, with progress and Cancel, and proves its pieces byte-identical to a
 * whole-raster call). Its units run these same kernels on a rectangle of the whole raster, through
 * `prepareStudioRegionKernel`. The GPU / 16-bit variants are out of scope (the 16-bit upgrade path
 * is described at the bottom of this header).
 *
 * SHARED CONVENTIONS
 *
 *  - Input is never mutated. Every function returns a NEW `{ width, height, data }` image whose
 *    `data` is a `Uint8ClampedArray` holding integer values only.
 *  - Border rule: CLAMP-TO-EDGE (replicate). A window that hangs over the image reads the nearest
 *    edge pixel, so the window always has exactly its nominal size. This is the rule that makes the
 *    tile apron exact (below).
 *  - Window: SQUARE (2r+1) x (2r+1) for Median / Dust and Scratches; CIRCULAR (dx^2 + dy^2 <= r^2)
 *    for Surface Blur. A round median window is a possible follow-up; it changes neighbour sets, not
 *    the structure of the code.
 *  - Radius is a non-negative INTEGER, otherwise RangeError. Radius 0 is the identity (bit exact copy).
 *    Caps (reference speed, not a correctness limit): MEDIAN_MAX_RADIUS, SURFACE_BLUR_MAX_RADIUS,
 *    DUST_AND_SCRATCHES_MAX_RADIUS. Larger values throw RangeError rather than silently clamping, so
 *    a caller cannot ask for a cost it did not budget for.
 *  - Alpha handling, `alphaMode` (default 'ignore-transparent'):
 *      'independent'        the four channels are filtered as four unrelated planes.
 *      'ignore-transparent' colour statistics only use window pixels with alpha > 0 (a fully
 *                           transparent pixel's RGB is meaningless and must not bleed into
 *                           opaque neighbours); alpha is filtered over the whole window. If a window
 *                           holds no pixel with alpha > 0 the pixel keeps its own RGB.
 *      'preserve'           as 'ignore-transparent' for colour, but the output alpha is the input alpha.
 *  - Selection mask: optional `Uint8Array | Uint8ClampedArray` of width*height coverage 0..255.
 *    out = round-half-up((src * (255 - m) + filtered * m) / 255) per channel, so m = 0 is a bit-exact
 *    copy and m = 255 is the full result. Pixels with m = 0 are never computed: the filter runs only
 *    over the bounding box of the non-zero mask (and, when tiled, only over tiles that hold some).
 *    Mask length must equal width*height, otherwise RangeError.
 *  - Tiling, `tileSize` (optional integer 1..STUDIO_FILTER_MAX_TILE_SIZE = 65536, RangeError outside it): the
 *    image is processed in tileSize x tileSize cells. Each cell is copied together with an APRON of `radius`
 *    pixels on every side (clamp-replicated at the image border), filtered as a standalone buffer, and only
 *    its interior is written back. Since every window of an interior pixel lies inside the apron, the result
 *    is IDENTICAL, byte for byte, to the monolithic result at every tile seam. `studioFilterApron(radius)` is
 *    the apron width.
 *
 * MEDIAN (`medianFilter`)
 *  Per channel, the LOWER median of the window values (rank floor((n - 1) / 2) of n values; n is odd
 *  and the median exact whenever the whole window participates). Implementation: sliding-window
 *  256-bin histograms (Huang), one per channel, rebuilt at the start of each row and updated by one
 *  column out / one column in per step: O(r) per pixel per channel. `medianFilterReference` is the
 *  brute-force oracle (gather window, sort, pick) and must agree exactly.
 *
 * SURFACE BLUR (`surfaceBlur`)
 *  Bilateral-style, evaluated directly over the circular window:
 *    weight(n) = spatial(n) * range(n),
 *    spatial   = 1 - dist / (r + 1)                      (circular tent, > 0 inside the window)
 *    range     = max(0, 1 - d / threshold)               (d = tonal distance below)
 *    d(c, n)   = max(|dR|, |dG|, |dB|, |dA|) between centre c and neighbour n, 0..255; when either
 *                pixel is fully transparent (it has no colour) only |dA| counts, so RGB hidden under
 *                alpha 0 cannot influence the RANGE WEIGHTS. In 'ignore-transparent' and 'preserve' it
 *                also gets no colour weight (colour is weighted by neighbour alpha), so it never
 *                influences the output. In 'independent' the four channels are unrelated planes by
 *                design: a transparent neighbour with a similar alpha still contributes its RGB to the
 *                mean (e.g. a (255,0,0,1) pixel beside two (0,0,255,0) pixels at threshold 255 becomes
 *                (170,0,85,1)). Callers who do not want that must not use 'independent'.
 *  THRESHOLD SEMANTICS: a neighbour whose tonal distance from the centre is >= threshold gets weight
 *  exactly 0 and cannot influence the pixel; threshold 0 is the identity. The centre always has weight
 *  1, so the weight sum is never 0. Under 'independent' the output is the weighted mean of each
 *  channel; otherwise colour is the alpha-weighted mean (weight * neighbour alpha) and alpha the plain
 *  weighted mean.
 *  EDGE-PRESERVATION METRIC, verified by the tests: take a step edge of height H with additive noise of
 *  amplitude A (every pixel within A of its noiseless value), so two pixels on opposite sides of the edge are
 *  at least H - 2A apart in tone. A threshold of at most H - 2A gives every cross-edge neighbour weight exactly
 *  0: no cross-edge mixing at all, every output pixel stays within A of the noiseless step, and (threshold
 *  above 2A, so same-side neighbours are not cut off either) the noise standard deviation inside each flat side
 *  drops by at least 40% (the test uses H = 160, A = 6, threshold 60). Between H - 2A and H the guarantee is
 *  gone, not merely weaker: noiseless step 40|140 (H = 100) with the noise at its extremes (left 46, right 134,
 *  A = 6), radius 3, gives 46|134 untouched at threshold 88 (= H - 2A), but threshold 95 moves the pixels
 *  beside the edge to 50 and 130, outside the allowed 34..46 and 134..146. An unthresholded blur (threshold
 *  255) on the same input moves pixels beside the edge by far more than A.
 *  Not a constant-time bilateral grid (Chen, Paris, Durand 2007): this is the O(r^2) per-pixel exact
 *  form that a grid implementation must be compared against.
 *
 *  COST. The kernel is synchronous and O(r^2) per pixel (about pi * r^2 window taps): measured on one
 *  development machine, radius 16 on a 256 x 256 image took about 0.87 s and radius 32 about 3.3 s.
 *  Callers MUST budget pixels * r^2 (the cap of 64 is a ceiling, not a recommendation) or process
 *  through `tileSize` from their own scheduler, yielding to the event loop between tiles.
 *  DIFFERENCES FROM PHOTOSHOP SURFACE BLUR: threshold 0 is allowed here (identity) where Photoshop's
 *  minimum is 2; the radius cap is 64 where Photoshop allows 100; and the kernel (circular tent
 *  spatial weight times linear range weight on the max-channel distance) is this module's own choice,
 *  not Photoshop's undocumented kernel, so results will not match Photoshop pixel for pixel.
 *
 * DUST AND SCRATCHES (`dustAndScratches`)
 *  M = median(radius). A pixel is REPLACED by M when its tonal distance d(source, M) is >= threshold
 *  and BLENDED BACK (kept exactly as the source) when it is below. Threshold 0 therefore replaces
 *  every pixel, i.e. equals the plain median; raising it keeps more of the original. GRAIN: because
 *  sub-threshold pixels are kept bit-exact, the film grain / noise that sits below the threshold
 *  survives untouched, while a replaced outlier becomes the smooth local median and so is locally
 *  grain-free. Callers that need the repair to match the grain have to re-add noise afterwards (that
 *  is a separate step, not done here). The rule is a hard switch, not a ramp, so it is exactly
 *  reproducible and idempotent on isolated outliers.
 *
 * MEMORY (bounded, see `studioFilterWorkingSetBytes`)
 *  Let N = width * height. Besides the caller-owned input, a call allocates the output (4N bytes) and
 *  scratch that does NOT grow with N:
 *   - Median / Dust and Scratches: 4 histograms x 256 x 4 B = 4 KiB.
 *   - Surface Blur: offset table of at most (2r+1)^2 entries x 16 B plus a 256 x 8 B range table
 *     (about 270 KiB at the cap of 64).
 *   - Tiled: plus two apron buffers of 4 * (tileSize + 2r)^2 bytes each (source and result). The
 *     mask, when given, is caller-owned (N bytes) and not counted.
 *  There is no whole-image float copy, no integral image and no per-pixel sort buffer.
 *  `studioFilterWorkingSetBytes` is the figure for a call. It validates its input like the filters do (kind,
 *  the radius cap of that kind, tile size) plus non-negative safe-integer dimensions, computes the image
 *  bytes and the total in checked arithmetic, and throws RangeError rather than return a negative, NaN or
 *  imprecise charge. The scratch is the PEAK: a tiled call allocates the kernel scratch once per tile and
 *  drops it, so it is counted once, together with the two apron buffers.
 *
 * 16-BIT UPGRADE PATH (not implemented): 65536 bins break the per-pixel 256-bin histogram scan, so the
 * median would move to coarse-to-fine radix histograms (Perreault and Hebert 2007; 256 coarse bins on
 * the high byte, then 256 fine bins of the selected coarse bin) with column histograms for O(1)
 * updates. Border rule, apron, mask and alpha semantics above stay unchanged, and this 8-bit code is
 * the oracle for that work.
 */

/** ImageData-like 8-bit straight-alpha RGBA buffer (`ImageData` satisfies it). */
export interface StudioImage8 {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray | Uint8Array;
}

export type StudioAlphaMode = 'independent' | 'ignore-transparent' | 'preserve';

export interface StudioFilterOptions {
  /** Default 'ignore-transparent'. */
  alphaMode?: StudioAlphaMode;
  /** Coverage 0..255 per pixel (length width*height). Default: everywhere 255. */
  mask?: Uint8Array | Uint8ClampedArray;
  /** Integer 1..STUDIO_FILTER_MAX_TILE_SIZE: process in tileSize x tileSize cells with an apron of `radius`. Default: one monolithic pass. */
  tileSize?: number;
}

export interface MedianOptions extends StudioFilterOptions {
  /** Integer 0..MEDIAN_MAX_RADIUS. */
  radius: number;
}

export interface SurfaceBlurOptions extends StudioFilterOptions {
  /** Integer 0..SURFACE_BLUR_MAX_RADIUS. */
  radius: number;
  /** Tonal distance 0..255 at which a neighbour stops contributing; 0 is the identity. */
  threshold: number;
}

export interface DustAndScratchesOptions extends StudioFilterOptions {
  /** Integer 0..DUST_AND_SCRATCHES_MAX_RADIUS. */
  radius: number;
  /** Tonal distance 0..255 from the median at or above which a pixel is replaced; 0 replaces all. */
  threshold: number;
}

export const MEDIAN_MAX_RADIUS = 100;
export const SURFACE_BLUR_MAX_RADIUS = 64;
export const DUST_AND_SCRATCHES_MAX_RADIUS = 16;
export const STUDIO_FILTER_MAX_TILE_SIZE = 65536;

/** Tile apron in pixels for a filter of the given radius: exactly the radius. */
export const studioFilterApron = (radius: number): number => radius;

type Bytes = Uint8ClampedArray | Uint8Array;

export interface StudioRegion {
  readonly x0: number;
  readonly y0: number;
  /** Exclusive. */
  readonly x1: number;
  /** Exclusive. */
  readonly y1: number;
}

/** Writes the filtered pixels of `region` into `out`; pixels outside the region are not touched. */
export type StudioRegionKernel = (
  src: Bytes,
  width: number,
  height: number,
  region: StudioRegion,
  out: Uint8ClampedArray
) => void;

const clampIndex = (value: number, max: number): number => (value < 0 ? 0 : value > max ? max : value);

const validateImage = (name: string, image: StudioImage8): void => {
  const { width, height } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError(`${name}: width and height must be non-negative integers`);
  }
  if (image.data.length !== width * height * 4) {
    throw new RangeError(`${name}: data length must be width * height * 4`);
  }
};

const validateRadius = (name: string, radius: number, max: number): void => {
  if (!Number.isInteger(radius) || radius < 0 || radius > max) {
    throw new RangeError(`${name}: radius must be an integer between 0 and ${max}`);
  }
};

const validateThreshold = (name: string, threshold: number): void => {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 255) {
    throw new RangeError(`${name}: threshold must be a number between 0 and 255`);
  }
};

const validateAlphaMode = (name: string, mode: StudioAlphaMode | undefined): void => {
  if (mode !== undefined && mode !== 'independent' && mode !== 'ignore-transparent' && mode !== 'preserve') {
    throw new RangeError(`${name}: unknown alphaMode`);
  }
};

const validateOptions = (name: string, image: StudioImage8, options: StudioFilterOptions): void => {
  validateAlphaMode(name, options.alphaMode);
  if (options.mask !== undefined && options.mask.length !== image.width * image.height) {
    throw new RangeError(`${name}: mask length must be width * height`);
  }
  const tile = options.tileSize;
  if (tile !== undefined && (!Number.isInteger(tile) || tile < 1 || tile > STUDIO_FILTER_MAX_TILE_SIZE)) {
    throw new RangeError(`${name}: tileSize must be an integer between 1 and ${STUDIO_FILTER_MAX_TILE_SIZE}`);
  }
};

const copyImage = (image: StudioImage8): StudioImage8 => ({
  width: image.width,
  height: image.height,
  data: new Uint8ClampedArray(image.data),
});

/** Bounding box of the non-zero mask pixels, `null` when the mask selects nothing. */
const maskRegion = (mask: Bytes | undefined, width: number, height: number): StudioRegion | null => {
  if (mask === undefined) return width > 0 && height > 0 ? { x0: 0, y0: 0, x1: width, y1: height } : null;
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (mask[row + x] === 0) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      y1 = y;
    }
  }
  return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
};

/** Pulls the filtered pixels in `out` back toward `src` by the mask coverage. */
const blendMask = (src: Bytes, out: Uint8ClampedArray, mask: Bytes, width: number, region: StudioRegion): void => {
  for (let y = region.y0; y < region.y1; y++) {
    for (let x = region.x0; x < region.x1; x++) {
      const p = y * width + x;
      const m = mask[p];
      if (m === 255) continue;
      const o = p * 4;
      if (m === 0) {
        out[o] = src[o];
        out[o + 1] = src[o + 1];
        out[o + 2] = src[o + 2];
        out[o + 3] = src[o + 3];
        continue;
      }
      const keep = 255 - m;
      for (let c = 0; c < 4; c++) out[o + c] = Math.floor((src[o + c] * keep + out[o + c] * m + 127) / 255);
    }
  }
};

const runTiled = (
  src: Bytes,
  width: number,
  height: number,
  region: StudioRegion,
  radius: number,
  tileSize: number,
  mask: Bytes | undefined,
  kernel: StudioRegionKernel,
  out: Uint8ClampedArray
): void => {
  const maxPadW = Math.min(tileSize, region.x1 - region.x0) + 2 * radius;
  const maxPadH = Math.min(tileSize, region.y1 - region.y0) + 2 * radius;
  const padSrc = new Uint8ClampedArray(maxPadW * maxPadH * 4);
  const padOut = new Uint8ClampedArray(maxPadW * maxPadH * 4);
  const maxX = width - 1;
  const maxY = height - 1;
  for (let cellY = Math.floor(region.y0 / tileSize) * tileSize; cellY < region.y1; cellY += tileSize) {
    for (let cellX = Math.floor(region.x0 / tileSize) * tileSize; cellX < region.x1; cellX += tileSize) {
      const x0 = Math.max(cellX, region.x0);
      const y0 = Math.max(cellY, region.y0);
      const x1 = Math.min(cellX + tileSize, region.x1);
      const y1 = Math.min(cellY + tileSize, region.y1);
      if (mask !== undefined) {
        let any = false;
        for (let y = y0; y < y1 && !any; y++) {
          for (let x = x0; x < x1; x++) {
            if (mask[y * width + x] !== 0) {
              any = true;
              break;
            }
          }
        }
        if (!any) continue;
      }
      const tw = x1 - x0;
      const th = y1 - y0;
      const pw = tw + 2 * radius;
      const ph = th + 2 * radius;
      for (let py = 0; py < ph; py++) {
        const rowBase = clampIndex(y0 - radius + py, maxY) * width;
        for (let px = 0; px < pw; px++) {
          const s = (rowBase + clampIndex(x0 - radius + px, maxX)) * 4;
          const d = (py * pw + px) * 4;
          padSrc[d] = src[s];
          padSrc[d + 1] = src[s + 1];
          padSrc[d + 2] = src[s + 2];
          padSrc[d + 3] = src[s + 3];
        }
      }
      kernel(padSrc, pw, ph, { x0: radius, y0: radius, x1: radius + tw, y1: radius + th }, padOut);
      for (let y = 0; y < th; y++) {
        const from = ((y + radius) * pw + radius) * 4;
        const to = ((y0 + y) * width + x0) * 4;
        out.set(padOut.subarray(from, from + tw * 4), to);
      }
    }
  }
};

const runFilter = (
  image: StudioImage8,
  radius: number,
  options: StudioFilterOptions,
  identity: boolean,
  kernel: StudioRegionKernel
): StudioImage8 => {
  const result = copyImage(image);
  if (identity) return result;
  const region = maskRegion(options.mask, image.width, image.height);
  if (region === null) return result;
  const out = result.data as Uint8ClampedArray;
  if (options.tileSize === undefined) {
    kernel(image.data, image.width, image.height, region, out);
  } else {
    runTiled(image.data, image.width, image.height, region, radius, options.tileSize, options.mask, kernel, out);
  }
  if (options.mask !== undefined) blendMask(image.data, out, options.mask, image.width, region);
  return result;
};

/**
 * Tonal distance between two pixels at byte offsets `a` and `b`. A fully transparent pixel has no
 * colour, so when either pixel has alpha 0 only the alpha difference counts (0 when both are clear).
 */
const tonalDistance = (pa: Bytes, a: number, pb: Bytes, b: number): number => {
  const alphaA = pa[a + 3];
  const alphaB = pb[b + 3];
  let d = Math.abs(alphaA - alphaB);
  if (alphaA === 0 || alphaB === 0) return d;
  const dr = Math.abs(pa[a] - pb[b]);
  if (dr > d) d = dr;
  const dg = Math.abs(pa[a + 1] - pb[b + 1]);
  if (dg > d) d = dg;
  const db = Math.abs(pa[a + 2] - pb[b + 2]);
  if (db > d) d = db;
  return d;
};

const roundHalfUp = (value: number): number => Math.floor(value + 0.5);

const medianKernel =
  (radius: number, alphaMode: StudioAlphaMode): StudioRegionKernel =>
  (s, width, height, region, out) => {
    const side = 2 * radius + 1;
    const windowSize = side * side;
    const independent = alphaMode === 'independent';
    const preserve = alphaMode === 'preserve';
    const histR = new Uint32Array(256);
    const histG = new Uint32Array(256);
    const histB = new Uint32Array(256);
    const histA = new Uint32Array(256);
    const rows = new Int32Array(side);
    const maxX = width - 1;
    const maxY = height - 1;
    let colourCount = 0;

    const bump = (i: number, delta: number): void => {
      const a = s[i + 3];
      if (!preserve) histA[a] += delta;
      if (independent || a > 0) {
        histR[s[i]] += delta;
        histG[s[i + 1]] += delta;
        histB[s[i + 2]] += delta;
        colourCount += delta;
      }
    };
    const pick = (hist: Uint32Array, rank: number): number => {
      let acc = 0;
      for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc > rank) return v;
      }
      return 255; // unreachable while rank < total count
    };

    for (let y = region.y0; y < region.y1; y++) {
      for (let k = 0; k < side; k++) rows[k] = clampIndex(y - radius + k, maxY) * width * 4;
      histR.fill(0);
      histG.fill(0);
      histB.fill(0);
      histA.fill(0);
      colourCount = 0;
      for (let k = 0; k < side; k++) {
        for (let dx = -radius; dx <= radius; dx++) bump(rows[k] + clampIndex(region.x0 + dx, maxX) * 4, 1);
      }
      for (let x = region.x0; ; x++) {
        const o = (y * width + x) * 4;
        if (colourCount > 0) {
          const rank = (colourCount - 1) >> 1;
          out[o] = pick(histR, rank);
          out[o + 1] = pick(histG, rank);
          out[o + 2] = pick(histB, rank);
        } else {
          out[o] = s[o];
          out[o + 1] = s[o + 1];
          out[o + 2] = s[o + 2];
        }
        out[o + 3] = preserve ? s[o + 3] : pick(histA, (windowSize - 1) >> 1);
        if (x + 1 >= region.x1) break;
        const leaving = clampIndex(x - radius, maxX) * 4;
        const entering = clampIndex(x + radius + 1, maxX) * 4;
        for (let k = 0; k < side; k++) {
          bump(rows[k] + leaving, -1);
          bump(rows[k] + entering, 1);
        }
      }
    }
  };

const surfaceBlurKernel =
  (radius: number, threshold: number, alphaMode: StudioAlphaMode): StudioRegionKernel =>
  (s, width, height, region, out) => {
    const independent = alphaMode === 'independent';
    const preserve = alphaMode === 'preserve';
    const rangeWeight = new Float64Array(256);
    for (let d = 0; d < 256; d++) rangeWeight[d] = Math.max(0, 1 - d / threshold);
    const offsets = surfaceBlurOffsets(radius);
    const maxX = width - 1;
    const maxY = height - 1;
    for (let y = region.y0; y < region.y1; y++) {
      for (let x = region.x0; x < region.x1; x++) {
        const o = (y * width + x) * 4;
        let sumW = 0;
        let sumColourW = 0;
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let sumA = 0;
        for (let k = 0; k < offsets.count; k++) {
          const n = (clampIndex(y + offsets.dy[k], maxY) * width + clampIndex(x + offsets.dx[k], maxX)) * 4;
          const wr = rangeWeight[tonalDistance(s, o, s, n)];
          if (wr === 0) continue;
          const w = offsets.weight[k] * wr;
          const alpha = s[n + 3];
          // 'independent' weights colour like any plane; the others weight it by neighbour alpha.
          const wc = independent ? w : w * alpha;
          sumW += w;
          sumColourW += wc;
          sumR += s[n] * wc;
          sumG += s[n + 1] * wc;
          sumB += s[n + 2] * wc;
          sumA += alpha * w;
        }
        if (sumColourW > 0) {
          out[o] = roundHalfUp(sumR / sumColourW);
          out[o + 1] = roundHalfUp(sumG / sumColourW);
          out[o + 2] = roundHalfUp(sumB / sumColourW);
        } else {
          out[o] = s[o];
          out[o + 1] = s[o + 1];
          out[o + 2] = s[o + 2];
        }
        out[o + 3] = preserve ? s[o + 3] : roundHalfUp(sumA / sumW);
      }
    }
  };

interface SurfaceBlurOffsets {
  readonly count: number;
  readonly dx: Int32Array;
  readonly dy: Int32Array;
  readonly weight: Float64Array;
}

/** Circular window offsets with their tent spatial weight 1 - dist / (r + 1). Centre first, weight 1. */
const surfaceBlurOffsets = (radius: number): SurfaceBlurOffsets => {
  const side = 2 * radius + 1;
  const dx = new Int32Array(side * side);
  const dy = new Int32Array(side * side);
  const weight = new Float64Array(side * side);
  let count = 0;
  for (let j = -radius; j <= radius; j++) {
    for (let i = -radius; i <= radius; i++) {
      const d2 = i * i + j * j;
      if (d2 > radius * radius) continue;
      dx[count] = i;
      dy[count] = j;
      weight[count] = 1 - Math.sqrt(d2) / (radius + 1);
      count++;
    }
  }
  return { count, dx, dy, weight };
};

const dustAndScratchesKernel = (radius: number, threshold: number, alphaMode: StudioAlphaMode): StudioRegionKernel => {
  const median = medianKernel(radius, alphaMode);
  return (s, width, height, region, out) => {
    median(s, width, height, region, out);
    for (let y = region.y0; y < region.y1; y++) {
      for (let x = region.x0; x < region.x1; x++) {
        const o = (y * width + x) * 4;
        if (tonalDistance(s, o, out, o) >= threshold) continue; // outlier: keep the median
        out[o] = s[o];
        out[o + 1] = s[o + 1];
        out[o + 2] = s[o + 2];
        out[o + 3] = s[o + 3];
      }
    }
  };
};

/** Per-channel lower median over a square (2r+1)^2 window; fast sliding-histogram implementation. */
export const medianFilter = (image: StudioImage8, options: MedianOptions): StudioImage8 => {
  validateImage('medianFilter', image);
  validateRadius('medianFilter', options.radius, MEDIAN_MAX_RADIUS);
  validateOptions('medianFilter', image, options);
  const alphaMode = options.alphaMode ?? 'ignore-transparent';
  return runFilter(image, options.radius, options, options.radius === 0, medianKernel(options.radius, alphaMode));
};

/** Brute-force oracle for `medianFilter`: gather, sort, pick. Same semantics, no tiling, O(r^2 log r) per pixel. */
export const medianFilterReference = (
  image: StudioImage8,
  options: Pick<MedianOptions, 'radius' | 'alphaMode' | 'mask'>
): StudioImage8 => {
  validateImage('medianFilterReference', image);
  validateRadius('medianFilterReference', options.radius, MEDIAN_MAX_RADIUS);
  validateOptions('medianFilterReference', image, options);
  const mode = options.alphaMode ?? 'ignore-transparent';
  const { width, height, data } = image;
  const out = new Uint8ClampedArray(data);
  const r = options.radius;
  const lower = (values: number[]): number => values.sort((a, b) => a - b)[(values.length - 1) >> 1];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const m = options.mask === undefined ? 255 : options.mask[p];
      if (m === 0) continue;
      const colour: number[][] = [[], [], []];
      const alphas: number[] = [];
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const q = (clampIndex(y + dy, height - 1) * width + clampIndex(x + dx, width - 1)) * 4;
          alphas.push(data[q + 3]);
          if (mode === 'independent' || data[q + 3] > 0) {
            for (let c = 0; c < 3; c++) colour[c].push(data[q + c]);
          }
        }
      }
      const filtered = [0, 0, 0, 0];
      for (let c = 0; c < 3; c++) filtered[c] = colour[0].length > 0 ? lower(colour[c]) : data[p * 4 + c];
      filtered[3] = mode === 'preserve' ? data[p * 4 + 3] : lower(alphas);
      for (let c = 0; c < 4; c++) {
        out[p * 4 + c] = Math.floor((data[p * 4 + c] * (255 - m) + filtered[c] * m + 127) / 255);
      }
    }
  }
  return { width, height, data: out };
};

/** Bilateral-style Surface Blur: radius = spatial reach, threshold = tonal distance that stops mixing. */
export const surfaceBlur = (image: StudioImage8, options: SurfaceBlurOptions): StudioImage8 => {
  validateImage('surfaceBlur', image);
  validateRadius('surfaceBlur', options.radius, SURFACE_BLUR_MAX_RADIUS);
  validateThreshold('surfaceBlur', options.threshold);
  validateOptions('surfaceBlur', image, options);
  const alphaMode = options.alphaMode ?? 'ignore-transparent';
  return runFilter(
    image,
    options.radius,
    options,
    options.radius === 0 || options.threshold === 0,
    surfaceBlurKernel(options.radius, options.threshold, alphaMode)
  );
};

/** Dust and Scratches: threshold median, pixels closer than `threshold` to the median are kept as is. */
export const dustAndScratches = (image: StudioImage8, options: DustAndScratchesOptions): StudioImage8 => {
  validateImage('dustAndScratches', image);
  validateRadius('dustAndScratches', options.radius, DUST_AND_SCRATCHES_MAX_RADIUS);
  validateThreshold('dustAndScratches', options.threshold);
  validateOptions('dustAndScratches', image, options);
  const alphaMode = options.alphaMode ?? 'ignore-transparent';
  return runFilter(
    image,
    options.radius,
    options,
    options.radius === 0,
    dustAndScratchesKernel(options.radius, options.threshold, alphaMode)
  );
};

export type StudioFilterKind = 'median' | 'surface-blur' | 'dust-and-scratches';

export type StudioKernelSpec = Readonly<
  | { kind: 'median'; radius: number }
  | { kind: 'surface-blur'; radius: number; threshold: number }
  | { kind: 'dust-and-scratches'; radius: number; threshold: number }
>;

/**
 * For `filters/studio-bands.ts`: one filter's kernel, ready to write a rectangle of a whole raster.
 * Refuses the radius, threshold and alpha mode its public function refuses. The caller provides the
 * rest: `src` and `out` are different width * height * 4 arrays, `region` is not empty and lies
 * inside the raster, and identity settings (radius 0, Surface Blur threshold 0) never get here.
 * Windows clamp at the raster's edges, not the region's.
 */
export const prepareStudioRegionKernel = (spec: StudioKernelSpec, alphaMode: StudioAlphaMode): StudioRegionKernel => {
  switch (spec.kind) {
    case 'median':
      validateRadius('medianFilter', spec.radius, MEDIAN_MAX_RADIUS);
      validateAlphaMode('medianFilter', alphaMode);
      return medianKernel(spec.radius, alphaMode);
    case 'surface-blur':
      validateRadius('surfaceBlur', spec.radius, SURFACE_BLUR_MAX_RADIUS);
      validateThreshold('surfaceBlur', spec.threshold);
      validateAlphaMode('surfaceBlur', alphaMode);
      return surfaceBlurKernel(spec.radius, spec.threshold, alphaMode);
    case 'dust-and-scratches':
      validateRadius('dustAndScratches', spec.radius, DUST_AND_SCRATCHES_MAX_RADIUS);
      validateThreshold('dustAndScratches', spec.threshold);
      validateAlphaMode('dustAndScratches', alphaMode);
      return dustAndScratchesKernel(spec.radius, spec.threshold, alphaMode);
  }
};

/** The typed-array scratch one kernel call allocates; it does not depend on the raster or the region. */
export const studioKernelScratchBytes = (kind: StudioFilterKind, radius: number): number =>
  // Surface Blur's offset tables are allocated at the full (2r+1)^2 size: two Int32Array and one Float64Array.
  kind === 'surface-blur' ? (2 * radius + 1) ** 2 * 16 + 256 * 8 : 4 * 256 * 4 + (2 * radius + 1) * 4;

export interface StudioFilterMemoryInput {
  readonly width: number;
  readonly height: number;
  readonly radius: number;
  readonly tileSize?: number;
}

export interface StudioFilterMemory {
  /** The caller-owned input buffer (4 * width * height). */
  readonly inputBytes: number;
  /** The returned image (4 * width * height). */
  readonly outputBytes: number;
  /** Everything else; independent of width and height. */
  readonly scratchBytes: number;
  /** inputBytes + outputBytes + scratchBytes. The optional mask is caller-owned and not included. */
  readonly totalBytes: number;
}

/** `a * b` when it is an exact (safe) integer, otherwise RangeError: a product past 2^53 is silently imprecise. */
const checkedProduct = (name: string, what: string, a: number, b: number): number => {
  const product = a * b;
  if (!Number.isSafeInteger(product)) throw new RangeError(`${name}: ${what} is not a safe integer`);
  return product;
};

/** `a + b` when it is an exact (safe) integer, otherwise RangeError. */
const checkedSum = (name: string, what: string, a: number, b: number): number => {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw new RangeError(`${name}: ${what} is not a safe integer`);
  return sum;
};

/** The radius cap of a kind, or `undefined` for anything that is not one of the three (never an inherited property). */
const maxRadiusOfKind = (kind: unknown): number | undefined =>
  kind === 'median'
    ? MEDIAN_MAX_RADIUS
    : kind === 'surface-blur'
      ? SURFACE_BLUR_MAX_RADIUS
      : kind === 'dust-and-scratches'
        ? DUST_AND_SCRATCHES_MAX_RADIUS
        : undefined;

/**
 * Documented memory model of the three filters (see the header). An estimate of typed-array payloads.
 *
 * It accepts exactly what the filters themselves accept (the kind, the radius up to that kind's cap, a tile size of
 * 1..STUDIO_FILTER_MAX_TILE_SIZE) and non-negative SAFE-integer dimensions, and throws RangeError for anything else:
 * an unknown kind, a negative, fractional, non-finite or non-numeric value, or a figure that is not an exact safe
 * integer. The image bytes and the total are computed in checked arithmetic. The scratch is not: with the radius and
 * tile size bounded as above it is at most about 3.5e10 bytes, so it cannot overflow. Zero-area images keep their
 * contract (no pixel bytes, the fixed scratch still charged).
 */
export const studioFilterWorkingSetBytes = (
  kind: StudioFilterKind,
  input: StudioFilterMemoryInput
): StudioFilterMemory => {
  const name = 'studioFilterWorkingSetBytes';
  const maxRadius = maxRadiusOfKind(kind);
  if (maxRadius === undefined) throw new RangeError(`${name}: unknown kind`);
  if (typeof input !== 'object' || input === null) throw new RangeError(`${name}: input must be an object`);
  const { width, height, radius, tileSize } = input;
  if (!Number.isSafeInteger(width) || width < 0 || !Number.isSafeInteger(height) || height < 0) {
    throw new RangeError(`${name}: width and height must be non-negative safe integers`);
  }
  validateRadius(name, radius, maxRadius);
  if (
    tileSize !== undefined &&
    (!Number.isInteger(tileSize) || tileSize < 1 || tileSize > STUDIO_FILTER_MAX_TILE_SIZE)
  ) {
    throw new RangeError(`${name}: tileSize must be an integer between 1 and ${STUDIO_FILTER_MAX_TILE_SIZE}`);
  }
  // `|| 0` turns a -0 axis into +0, so a zero-area image reports 0 bytes and not -0. Checking only the final product is
  // enough: an intermediate past 2^53 makes the result unsafe too unless the other axis is 0, which is exactly 0 bytes.
  const imageBytes = checkedProduct(name, 'image bytes', 4 * (width || 0), height || 0);
  let scratch = studioKernelScratchBytes(kind, radius);
  if (tileSize !== undefined) {
    const padW = Math.min(tileSize, width) + 2 * radius;
    const padH = Math.min(tileSize, height) + 2 * radius;
    scratch += 2 * 4 * padW * padH;
  }
  return {
    inputBytes: imageBytes,
    outputBytes: imageBytes,
    scratchBytes: scratch,
    // Doubling a safe integer is exact, and the scratch is not negative, so a total past 2^53 is caught by the sum.
    totalBytes: checkedSum(name, 'total bytes', 2 * imageBytes, scratch),
  };
};
