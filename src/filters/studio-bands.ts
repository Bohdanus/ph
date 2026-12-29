import {
  DUST_AND_SCRATCHES_MAX_RADIUS,
  MEDIAN_MAX_RADIUS,
  SURFACE_BLUR_MAX_RADIUS,
  dustAndScratches,
  medianFilter,
  studioFilterApron,
  surfaceBlur,
  type StudioAlphaMode,
  type StudioFilterKind,
  type StudioImage8,
} from '../util/studio-filters.ts';
import type { SlicedJob } from './sliced-runner.ts';

/**
 * Median, Surface Blur and Dust and Scratches cut into units a cooperative runner can interleave
 * with the event loop (PEWORK-248). The arithmetic is `src/util/studio-filters.ts`'s and is not
 * copied here: every unit calls the util's own public function on a crop and keeps only the part of
 * the crop that is the unit, so the util stays the oracle and the pieces cannot drift from it.
 *
 * **Why the pieces join exactly.** A unit is a rectangle of the raster. Its crop is that rectangle
 * grown by the filter's apron, `studioFilterApron(radius)` pixels on every side, read with the same
 * clamp-to-edge rule the util itself uses at the image border, so a pixel's whole window is in the
 * crop whether the window hangs over the raster's edge or over a neighbouring unit. The util is run
 * on the crop with a coverage mask that is 255 over the unit and 0 over the apron: it then filters
 * only the unit (its mask bounding box) and leaves the blend alone (255 is the full result). The
 * filters are per-pixel functions of the pixel's own window, so each output byte equals the
 * whole-raster result's byte. `studio-bands.test.ts` proves it, byte for byte, against the whole
 * raster call and the util's own tiled mode, over odd sizes, one-pixel units, windows larger than
 * the raster and every alpha mode.
 *
 * **Unit shape.** Row bands where a row is cheap, narrower rectangles where it is not: Surface Blur
 * at radius 64 costs about 200 microseconds per pixel, so a unit there is a few pixels. A band
 * crop costs `(w + 2r) * (h + 2r)` pixels to copy, so a unit is made as big as its time budget allows.
 *
 * **The cost model** (`studioPixelCostNs`) is a guide for sizing units and for the dialog's time
 * estimate. It never decides a pixel. Constants were fitted to the reference as measured with Node 24
 * on one busy Apple M3 Pro (load average 7 to 15, so they lean slow). On a 1 MP raster: Median
 * 0.57 / 0.63 / 2.2 s per megapixel at radius 2 / 10 / 100, Dust and Scratches 0.52 / 0.73 s at
 * radius 1 / 16, Surface Blur 1.15 / 10.7 s at radius 5 / 16; on 4 MP under heavier load Median
 * 0.78 s at radius 10 and 3.7 s at 100, Dust and Scratches 0.91 s at 16, Surface Blur 13.8 s at 16.
 * The model gives 0.82 / 2.8 / 0.95 / 13.0 s for those four, a guide within about 25 % either way.
 * Radius 64 Surface Blur (about 200 s per megapixel) is the model's, not measured.
 */

export type StudioFilterSpec = Readonly<
  | { kind: 'median'; radius: number }
  | { kind: 'surface-blur'; radius: number; threshold: number }
  | { kind: 'dust-and-scratches'; radius: number; threshold: number }
>;

/** The default alpha rule: colour statistics skip fully transparent pixels. See the util's header. */
export const STUDIO_DEFAULT_ALPHA_MODE: StudioAlphaMode = 'ignore-transparent';

/** The largest radius each kind accepts, from the util: this app's caps, not Adobe's. */
export const STUDIO_MAX_RADIUS: Readonly<Record<StudioFilterKind, number>> = {
  median: MEDIAN_MAX_RADIUS,
  'surface-blur': SURFACE_BLUR_MAX_RADIUS,
  'dust-and-scratches': DUST_AND_SCRATCHES_MAX_RADIUS,
};

/** Refuses what the util would refuse, so a bad spec fails when a job is made, not on the first unit. */
export function assertStudioFilterSpec(spec: StudioFilterSpec): void {
  const max = STUDIO_MAX_RADIUS[spec.kind];
  if (!Number.isInteger(spec.radius) || spec.radius < 0 || spec.radius > max) {
    throw new RangeError(`${spec.kind}: radius must be an integer between 0 and ${max}`);
  }
  if (spec.kind !== 'median') {
    if (!Number.isFinite(spec.threshold) || spec.threshold < 0 || spec.threshold > 255) {
      throw new RangeError(`${spec.kind}: threshold must be a number between 0 and 255`);
    }
  }
}

/** The util's own call for `spec`, which is the definition of the result. */
function callUtil(
  image: StudioImage8,
  spec: StudioFilterSpec,
  alphaMode: StudioAlphaMode,
  extra: Readonly<{ mask?: Uint8Array | Uint8ClampedArray; tileSize?: number }>
): StudioImage8 {
  switch (spec.kind) {
    case 'median':
      return medianFilter(image, { radius: spec.radius, alphaMode, ...extra });
    case 'surface-blur':
      return surfaceBlur(image, { radius: spec.radius, threshold: spec.threshold, alphaMode, ...extra });
    case 'dust-and-scratches':
      return dustAndScratches(image, { radius: spec.radius, threshold: spec.threshold, alphaMode, ...extra });
  }
}

/** The whole raster in one synchronous call: the reference, and the registry's `cpu` function. */
export function studioFilterWhole(
  image: StudioImage8,
  spec: StudioFilterSpec,
  alphaMode: StudioAlphaMode = STUDIO_DEFAULT_ALPHA_MODE
): StudioImage8 {
  return callUtil(image, spec, alphaMode, {});
}

/** `studioFilterWhole`'s bytes, as the registry's `cpu` function returns them. */
export function studioFilterBytes(
  raster: Readonly<{ width: number; height: number; data: Uint8ClampedArray }>,
  spec: StudioFilterSpec,
  alphaMode: StudioAlphaMode = STUDIO_DEFAULT_ALPHA_MODE
): Uint8ClampedArray {
  const { data } = studioFilterWhole(raster, spec, alphaMode);
  return data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data);
}

/** The same through the util's own tiled mode, for the tests: tiles of `tileSize` with an apron. */
export function studioFilterTiled(
  image: StudioImage8,
  spec: StudioFilterSpec,
  tileSize: number,
  alphaMode: StudioAlphaMode = STUDIO_DEFAULT_ALPHA_MODE
): StudioImage8 {
  return callUtil(image, spec, alphaMode, { tileSize });
}

/** Whether the util returns the input unchanged for `spec`, so there is nothing to run. */
const isIdentitySpec = (spec: StudioFilterSpec): boolean =>
  spec.radius === 0 || (spec.kind === 'surface-blur' && spec.threshold === 0);

/** A rectangle of the raster; `x1` and `y1` are exclusive. */
export type StudioUnitRect = Readonly<{ x0: number; y0: number; x1: number; y1: number }>;

export type StudioGrid = Readonly<{
  unitWidth: number;
  unitHeight: number;
  columns: number;
  rows: number;
  /** Units in all: `columns * rows`, 0 for an empty raster. */
  count: number;
  /** Unit `index`, in row-major order: left to right, then top to bottom. */
  rect: (index: number) => StudioUnitRect;
}>;

/** Cuts a `width` x `height` raster into `unitWidth` x `unitHeight` cells; the last in a row or column is smaller. */
export function planStudioGrid(width: number, height: number, unitWidth: number, unitHeight: number): StudioGrid {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 0 || height < 0) {
    throw new RangeError('The raster size must be non-negative integers.');
  }
  if (!Number.isSafeInteger(unitWidth) || !Number.isSafeInteger(unitHeight) || unitWidth < 1 || unitHeight < 1) {
    throw new RangeError('A unit must be at least one pixel wide and high.');
  }
  const columns = Math.ceil(width / unitWidth);
  const rows = Math.ceil(height / unitHeight);
  const count = width === 0 || height === 0 ? 0 : columns * rows;
  return {
    unitWidth,
    unitHeight,
    columns,
    rows,
    count,
    rect: (index) => {
      if (!Number.isSafeInteger(index) || index < 0 || index >= count) {
        throw new RangeError(`Unit ${index} is outside 0 to ${count - 1}.`);
      }
      const x0 = (index % columns) * unitWidth;
      const y0 = Math.floor(index / columns) * unitHeight;
      return { x0, y0, x1: Math.min(width, x0 + unitWidth), y1: Math.min(height, y0 + unitHeight) };
    },
  };
}

/** How many offsets a Surface Blur window of `radius` holds: the pixels with `dx*dx + dy*dy <= r*r`. */
function surfaceBlurTaps(radius: number): number {
  let taps = 0;
  const limit = radius * radius;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx * dx + dy * dy <= limit) taps++;
    }
  }
  return taps;
}

/**
 * Estimated nanoseconds the reference spends per output pixel, with the constants measured as
 * described in the header. Median and Dust and Scratches grow slowly with the radius (a sliding
 * histogram: one column in, one out per row of the window); Surface Blur grows with its window area.
 */
export function studioPixelCostNs(spec: StudioFilterSpec): number {
  switch (spec.kind) {
    case 'median':
      return 600 + 22 * spec.radius;
    case 'dust-and-scratches':
      return 600 + 22 * spec.radius;
    case 'surface-blur':
      return 200 + 16 * surfaceBlurTaps(spec.radius);
  }
}

/** The estimated reference time for a raster of `pixels` pixels, in milliseconds. */
export const studioFilterEstimateMs = (spec: StudioFilterSpec, pixels: number): number =>
  (pixels * studioPixelCostNs(spec)) / 1e6;

/** What one unit should cost, in milliseconds: a few of them fit in a slice. */
export const STUDIO_UNIT_TARGET_MS = 3;

/**
 * The size of a unit that costs about `targetMs`. A unit that is not a whole row is one row high.
 * Median and Dust and Scratches rebuild their window histograms at the start of every row of a
 * unit, about `(2r+1)^2` updates, so those units stay at least two windows wide.
 */
export function studioUnitSize(
  spec: StudioFilterSpec,
  width: number,
  height: number,
  targetMs: number = STUDIO_UNIT_TARGET_MS
): Readonly<{ unitWidth: number; unitHeight: number }> {
  const unitPixels = Math.max(1, Math.floor((targetMs * 1e6) / studioPixelCostNs(spec)));
  const widest = Math.max(1, width);
  const tallest = Math.max(1, height);
  if (unitPixels >= widest) {
    return { unitWidth: widest, unitHeight: Math.min(tallest, Math.max(1, Math.floor(unitPixels / widest))) };
  }
  const minWidth = spec.kind === 'surface-blur' ? 1 : 2 * (2 * spec.radius + 1);
  return { unitWidth: Math.min(widest, Math.max(unitPixels, minWidth)), unitHeight: 1 };
}

export type StudioJobOptions = Readonly<{
  /** Default `STUDIO_DEFAULT_ALPHA_MODE`. */
  alphaMode?: StudioAlphaMode;
  /** Unit size; both or neither. Default `studioUnitSize`. Tests use it to force small, odd units. */
  unitWidth?: number;
  unitHeight?: number;
  /** Cost of one unit in milliseconds, when the size is not given. Default `STUDIO_UNIT_TARGET_MS`. */
  targetMs?: number;
}>;

/**
 * The job that filters `image` unit by unit. `result()` is a new `Uint8ClampedArray` equal, byte for
 * byte, to `studioFilterWhole(image, spec, alphaMode).data`; the input is never changed. A unit may
 * run once only and `result()` refuses until every unit has run, so a partial raster cannot leave.
 */
export function createStudioFilterJob(
  image: StudioImage8,
  spec: StudioFilterSpec,
  options: StudioJobOptions = {}
): SlicedJob<Uint8ClampedArray> {
  // The caller may retain a writable alias while this job yields between units.
  spec = { ...spec };
  assertStudioFilterSpec(spec);
  const { width, height } = image;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 0 || height < 0) {
    throw new RangeError('The raster size must be non-negative integers.');
  }
  if (image.data.length !== width * height * 4)
    throw new RangeError('The raster data must be width * height * 4 bytes.');
  const alphaMode = options.alphaMode ?? STUDIO_DEFAULT_ALPHA_MODE;
  const apron = studioFilterApron(spec.radius);

  if (isIdentitySpec(spec)) {
    let identity: Uint8ClampedArray | null = new Uint8ClampedArray(image.data);
    return {
      unitCount: 0,
      runUnit: (index) => {
        throw new RangeError(`Unit ${index} does not exist: the filter leaves the raster as it is.`);
      },
      result: () => {
        if (identity === null) throw new Error('The job has been disposed.');
        return identity;
      },
      dispose: () => {
        identity = null;
      },
    };
  }

  if ((options.unitWidth === undefined) !== (options.unitHeight === undefined)) {
    throw new RangeError('Give both unitWidth and unitHeight, or neither.');
  }
  const size =
    options.unitWidth !== undefined && options.unitHeight !== undefined
      ? { unitWidth: options.unitWidth, unitHeight: options.unitHeight }
      : studioUnitSize(spec, width, height, options.targetMs);
  const grid = planStudioGrid(width, height, size.unitWidth, size.unitHeight);

  const padWidthMax = Math.min(grid.unitWidth, width) + 2 * apron;
  const padHeightMax = Math.min(grid.unitHeight, height) + 2 * apron;
  let source: Uint8ClampedArray | Uint8Array | null = image.data;
  let out: Uint8ClampedArray | null = new Uint8ClampedArray(image.data.length);
  let pad: Uint8ClampedArray | null = null;
  let mask: Uint8Array | null = null;
  let ran: Uint8Array | null = new Uint8Array(grid.count);
  let ranCount = 0;

  const runUnit = (index: number): void => {
    if (source === null || out === null || ran === null) throw new Error('The job has been disposed.');
    const unit = grid.rect(index);
    if (ran[index] === 1) throw new Error(`Unit ${index} has already run.`);

    const unitW = unit.x1 - unit.x0;
    const unitH = unit.y1 - unit.y0;
    const padW = unitW + 2 * apron;
    const padH = unitH + 2 * apron;
    pad ??= new Uint8ClampedArray(padWidthMax * padHeightMax * 4);
    mask ??= new Uint8Array(padWidthMax * padHeightMax);
    const padPixels = pad.subarray(0, padW * padH * 4);
    const padMask = mask.subarray(0, padW * padH);

    // The crop: the unit grown by the apron, edge pixels replicated beyond the raster.
    const first = unit.x0 - apron;
    const end = unit.x1 + apron;
    const left = Math.max(0, -first);
    const right = Math.max(0, end - width);
    const midFrom = first + left;
    const midTo = end - right;
    for (let py = 0; py < padH; py++) {
      const sy = Math.min(height - 1, Math.max(0, unit.y0 - apron + py));
      const rowStart = sy * width * 4;
      const to = py * padW * 4;
      for (let k = 0; k < left; k++) padPixels.set(source.subarray(rowStart, rowStart + 4), to + k * 4);
      padPixels.set(source.subarray(rowStart + midFrom * 4, rowStart + midTo * 4), to + left * 4);
      const edge = rowStart + (width - 1) * 4;
      for (let k = 0; k < right; k++) {
        padPixels.set(source.subarray(edge, edge + 4), to + (padW - right + k) * 4);
      }
    }
    // Coverage: 255 over the unit, 0 over the apron, so only the unit is filtered and nothing is blended.
    padMask.fill(0);
    for (let py = apron; py < apron + unitH; py++) padMask.fill(255, py * padW + apron, py * padW + apron + unitW);

    const filtered = callUtil({ width: padW, height: padH, data: padPixels }, spec, alphaMode, { mask: padMask }).data;
    for (let y = 0; y < unitH; y++) {
      const from = ((y + apron) * padW + apron) * 4;
      out.set(filtered.subarray(from, from + unitW * 4), ((unit.y0 + y) * width + unit.x0) * 4);
    }
    // Counted once the unit's pixels are in, so a unit that threw never counts toward `result()`.
    ran[index] = 1;
    ranCount += 1;
  };

  return {
    unitCount: grid.count,
    runUnit,
    result: () => {
      if (out === null) throw new Error('The job has been disposed.');
      if (ranCount !== grid.count) throw new Error(`Only ${ranCount} of ${grid.count} units have run.`);
      return out;
    },
    dispose: () => {
      source = null;
      out = null;
      pad = null;
      mask = null;
      ran = null;
    },
  };
}
