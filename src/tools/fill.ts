import { OwnedRasterScratchRetirementError } from '../contexts/owned-raster-scratch.ts';
import { retireScratch } from '../contexts/retire-scratch.ts';
import { createFloodFillMask } from '../util/floodFill.ts';
import { blendPixel } from '../util/pixels.ts';
import { selectionCoverage, type SelectionCoverage } from '../util/selection-coverage.ts';
import { isRasterSelectionSizeWithinBudget } from '../util/selection-mask.ts';
import { DocumentSampleMissingError, requiresDocumentSample, type DocumentSample } from './documentSample.ts';
import type { ToolArgs } from '../contexts/tool-types.ts';
import type {
  BitmapSource,
  Point,
  Pos,
  PositionedRasterSelectionMask,
  SelectionPointPaths,
  Size,
} from '../contexts/general-types.ts';
import type { CreatorToolParams, ProcessorToolParams, ToolResult } from './toolProcessors.ts';

export type FillToolName = 'magic-eraser' | 'paint-bucket';

/**
 * Adobe's tolerance scale for the bucket, the magic eraser and the background eraser is 0-255,
 * not the 0-100 the Magic Wand uses. The fill scales tolerance across the full RGBA distance;
 * `createFloodFillMask` uses the same 0-255 scale, and both Options bars render the slider with
 * `max={FILL_TOLERANCE_MAX}` so the two cannot drift into each other.
 */
export const FILL_TOLERANCE_MAX = 255;

/** Adobe's seeded default for both the bucket and the magic eraser, and `createFloodFillMask`'s. */
export const FILL_TOLERANCE_DEFAULT = 32;

export type FillToolArgs = {
  toolName: FillToolName;
  /** Adobe's 0-255 scale. See `FILL_TOLERANCE_MAX`. */
  tolerance: number;
  /** Photoshop's Contiguous: 4-connected from the seed, or every matching pixel in the layer. */
  contiguous: boolean;
  /** 0..1, the convention `DrawToolArgs.alpha` already uses. */
  alpha: number;
  /**
   * The fill colour, meaningful for the bucket. Carried for both names so the pair shares one args
   * type and so the Magic Eraser's own options bar can render a swatch that is honestly inert
   * rather than absent.
   */
  color: string;
  /** The click, in image coordinates — the flood fill's seed. It has no other channel: a durable
   * `apply-raster-processor` op replays from the stored args alone. */
  pos: Point;
  /**
   * The committed selection snapshot that clips this fill during replay.
   *
   * Follows `EraserToolArgs.selection`: points already rebased into the staged raster's
   * local-raster coordinate space, so the processor never reads live store state. The mask is
   * built from it by `createSelectionAlphaMask` and multiplied into the flood-fill coverage,
   * preserving fractional edge alpha so bucket opacity and magic-eraser alpha compose
   * correctly. Absent, the fill behaves as if no selection existed — byte-for-byte identical.
   */
  selection?: {
    points: SelectionPointPaths;
    rasterMask?: PositionedRasterSelectionMask;
    featherRadius: number;
    antiAlias: boolean;
  };
  /**
   * The Paint Bucket's All Layers: the region is matched on the visible document composite and painted
   * on the active layer only. Recorded only when on. Without it the layer's own pixels are matched,
   * which is every Magic Eraser click and every bucket record made before the option.
   */
  sampleAllLayers?: boolean;
  /**
   * All Layers only: the bounds of the raster `pos` addresses at the click. A replay uses the origin and
   * extent it staged that raster at; the recorded ones stand in for whichever it does not supply.
   */
  layerBounds?: Pos;
  /**
   * No `size`, and its absence is the same argument as `pos`'s presence inverted: both processors
   * read the geometry from the curried `ProcessorToolParams`, and the durable call site passes
   * `{ bitmap, size }` beside the stored args rather than inside them. A `size` here was written by
   * the tool area and read by nothing, so a reader trusting it got the seeded `1x1` and a writer
   * forgetting it produced a silently layer-sized fill.
   */
};

/** Read `bitmap` back at `size`. The same read `src/tools/transform.ts:87-94` performs. */

/** `hexToRgb` returns the `"r, g, b"` triple as a string for `rgba(...)`; a fill needs the numbers. */
const parseHexColor = (color: string): [number, number, number] => {
  const hex = color.replace('#', '');

  return [
    parseInt(hex.substring(0, 2), 16) || 0,
    parseInt(hex.substring(2, 4), 16) || 0,
    parseInt(hex.substring(4, 6), 16) || 0,
  ];
};

const readSourcePixels = (bitmap: BitmapSource, size: Size): ImageData => {
  const sourceCanvas = new OffscreenCanvas(size.width, size.height);
  let settled = false;
  let imageData: ImageData;
  try {
    const context = sourceCanvas.getContext('2d')!;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    imageData = context.getImageData(0, 0, size.width, size.height);
  } finally {
    // Scratch for this one read; the ImageData does not borrow it. A refused reset stays owed to the page, and a
    // failure of the read keeps its own error.
    settled = retireScratch(sourceCanvas);
  }
  // Nothing more is read or painted beside a surface that is still allocated (PEWORK-2388).
  if (!settled) {
    throw new OwnedRasterScratchRetirementError(new Error('Fill readback reset was not confirmed'));
  }
  return imageData;
};

type FillMatch = {
  /** 1 = a raster pixel the fill replaces. */
  mask: Uint8Array;
  bounds: { left: number; top: number; right: number; bottom: number };
  /**
   * Present when `mask` covers only part of the raster: pixel `(x, y)` is at `(y - top) * stride + (x - left)`, for the
   * pixels within `bounds`. Absent, the mask is laid out as the raster is.
   */
  maskWindow?: { left: number; top: number; stride: number };
};

type FillRegion = FillMatch & { imageData: ImageData };

/** Raster pixel `(x, y)` is at `y * stride - shift + x` in the match's mask. */
const maskLayout = ({ maskWindow }: FillMatch, rasterWidth: number) =>
  maskWindow
    ? { stride: maskWindow.stride, shift: maskWindow.top * maskWindow.stride + maskWindow.left }
    : { stride: rasterWidth, shift: 0 };

/**
 * The indices in `0..count` whose coordinate is within `first..last`, as a half-open span. `coordinateAt` must never
 * decrease. It is searched as it stands: solving it for the index would round differently.
 */
const indexSpan = (count: number, coordinateAt: (index: number) => number, first: number, last: number) => {
  const firstReaching = (target: number): number => {
    let low = 0;
    let high = count;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (coordinateAt(middle) >= target) high = middle;
      else low = middle + 1;
    }
    return low;
  };
  return { start: firstReaching(first), end: firstReaching(last + 1) };
};

/**
 * The recorded click is `point - origin`; adding the origin back can land one ulp under the whole number it started
 * from when the raster starts on a fraction, and the seed is floored: that would ask about the neighbouring pixel.
 */
const snapToWhole = (value: number): number => {
  const whole = Math.round(value);
  return Math.abs(value - whole) < 1e-6 ? whole : value;
};

/**
 * All Layers. Matching runs on the composite, in document coordinates, so Tolerance and Contiguous mean
 * what the user sees: two parts of the layer joined only outside it are one region. Each raster pixel
 * then takes the verdict of the document pixel under its centre. Matched area outside the raster is
 * dropped (the bucket never grows a layer), and raster pixels outside the document match nothing.
 * `null` when no raster pixel matched. Both the click and the processor ask this, so they cannot
 * disagree.
 */
export const createAllLayersFillMask = (
  sample: DocumentSample,
  layerBounds: Pos,
  size: Size,
  args: Pick<FillToolArgs, 'pos' | 'tolerance' | 'contiguous'>,
  readPixels: (bitmap: BitmapSource, size: Size) => ImageData | null = readSourcePixels
): FillMatch | null => matchAllLayers(sample, layerBounds, size, args, readPixels, false);

/** `createAllLayersFillMask`; `windowed` lets a projected mask cover only the raster pixels that can be hits. */
const matchAllLayers = (
  sample: DocumentSample,
  layerBounds: Pos,
  size: Size,
  args: Pick<FillToolArgs, 'pos' | 'tolerance' | 'contiguous'>,
  readPixels: (bitmap: BitmapSource, size: Size) => ImageData | null,
  windowed: boolean
): FillMatch | null => {
  const { width, height } = sample.bitmap;
  // The flood fill answers `null` for an over-budget image, which here would read as "nothing matched".
  if (!isRasterSelectionSizeWithinBudget(width, height))
    throw new RangeError('The document is too large to sample all layers for a fill');
  const imageData = readPixels(sample.bitmap, { width, height });
  if (!imageData) return null;
  const region = createFloodFillMask(
    imageData,
    {
      x: snapToWhole(layerBounds.x + args.pos.x - sample.x),
      y: snapToWhole(layerBounds.y + args.pos.y - sample.y),
    },
    { tolerance: args.tolerance, contiguous: args.contiguous }
  );
  if (!region) return null;

  // A raster that lies exactly on the composite projects every pixel onto itself, so the flood mask (0 or 1, and only
  // read from here on) is the answer as it stands. Anything else, however close, is projected.
  const onComposite =
    Number.isFinite(sample.x) &&
    Number.isFinite(sample.y) &&
    layerBounds.x === sample.x &&
    layerBounds.y === sample.y &&
    layerBounds.width === width &&
    layerBounds.height === height &&
    size.width === width &&
    size.height === height;
  if (onComposite && region.bounds) return { mask: region.mask, bounds: region.bounds };

  const scaleX = layerBounds.width / size.width;
  const scaleY = layerBounds.height / size.height;
  // The composite pixel under the centre of a raster pixel.
  const columnAt = (x: number) => Math.floor(layerBounds.x - sample.x + (x + 0.5) * scaleX);
  const rowAt = (y: number) => Math.floor(layerBounds.y - sample.y + (y + 0.5) * scaleY);

  // Only raster pixels over the match's bounds can be hits. That needs both lookups never to decrease, and a raster and
  // bounds that make sense; anything else is projected whole.
  const found = region.bounds;
  const restrictTo =
    found &&
    size.width > 0 &&
    size.height > 0 &&
    isRasterSelectionSizeWithinBudget(size.width, size.height) &&
    [sample.x, sample.y, layerBounds.x, layerBounds.y, scaleX, scaleY].every(Number.isFinite) &&
    scaleX > 0 &&
    scaleY > 0 &&
    [found.left, found.top, found.right, found.bottom].every(Number.isInteger) &&
    found.left >= 0 &&
    found.top >= 0 &&
    found.left <= found.right &&
    found.top <= found.bottom &&
    found.right < width &&
    found.bottom < height
      ? found
      : null;
  const columns = restrictTo
    ? indexSpan(size.width, columnAt, restrictTo.left, restrictTo.right)
    : { start: 0, end: size.width };
  const rows = restrictTo
    ? indexSpan(size.height, rowAt, restrictTo.top, restrictTo.bottom)
    : { start: 0, end: size.height };
  if (restrictTo && (columns.start === columns.end || rows.start === rows.end)) return null;

  const compact = windowed && restrictTo !== null;
  const left = compact ? columns.start : 0;
  const top = compact ? rows.start : 0;
  const stride = compact ? columns.end - columns.start : size.width;
  const length = compact ? stride * (rows.end - rows.start) : size.width * size.height;

  // A restricted projection builds its mask at the first hit: holes in the match can leave it with none.
  let mask = restrictTo ? null : new Uint8Array(length);
  const bounds = { left: size.width, top: size.height, right: -1, bottom: -1 };
  for (let y = rows.start; y < rows.end; y++) {
    const row = rowAt(y);
    if (row < 0 || row >= height) continue;
    for (let x = columns.start; x < columns.end; x++) {
      const column = columnAt(x);
      if (column < 0 || column >= width || !region.mask[row * width + column]) continue;
      mask ??= new Uint8Array(length);
      mask[(y - top) * stride + (x - left)] = 1;
      bounds.left = Math.min(bounds.left, x);
      bounds.top = Math.min(bounds.top, y);
      bounds.right = Math.max(bounds.right, x);
      bounds.bottom = Math.max(bounds.bottom, y);
    }
  }

  if (!mask || bounds.right < 0) return null;
  return compact ? { mask, bounds, maskWindow: { left, top, stride } } : { mask, bounds };
};

/**
 * Where the staged raster lies in the document, which is what its pixels are projected over. The recorded click is local
 * to the raster, but an earlier Move or Resize switched off leaves the recorded place or size behind.
 */
const stagedLayerBounds = (recorded: Pos, origin: Point | undefined, extent: Size | undefined): Pos => {
  const covered = (staged: number | undefined, fallback: number) =>
    staged !== undefined && Number.isFinite(staged) && staged > 0 ? staged : fallback;
  return {
    x: origin?.x ?? recorded.x,
    y: origin?.y ?? recorded.y,
    width: covered(extent?.width, recorded.width),
    height: covered(extent?.height, recorded.height),
  };
};

const resolveFillRegion = (
  { bitmap, size, documentSample, layerOrigin, layerExtent }: ProcessorToolParams,
  args: FillToolArgs
): FillRegion | null => {
  if (requiresDocumentSample(args)) {
    // Fail closed: matching the layer instead would fill a different region from the one clicked.
    if (!documentSample || !args.layerBounds) throw new DocumentSampleMissingError(args.toolName);
    const bounds = stagedLayerBounds(args.layerBounds, layerOrigin, layerExtent);
    const match = matchAllLayers(documentSample, bounds, size, args, readSourcePixels, true);
    return match && { ...match, imageData: readSourcePixels(bitmap, size) };
  }

  const imageData = readSourcePixels(bitmap, size);
  const region = createFloodFillMask(imageData, args.pos, {
    tolerance: args.tolerance,
    contiguous: args.contiguous,
  });

  // A `null` region covers both "the seed is outside the layer" and "nothing matched the
  // tolerance", so a caller never has to tell those apart — and a fill that matched nothing is a
  // no-op on the layer rather than a blanking of it.
  if (!region || !region.bounds) return null;

  return { imageData, mask: region.mask, bounds: region.bounds };
};

/**
 * Shared shell for both fills: a layer-sized canvas, the source drawn back in, and `paint` applied
 * to the matched region. Both tools return the *whole* layer, because `commit: 'raster'` replaces
 * the layer's pixels with this canvas.
 */
const fillLayer =
  (
    params: ProcessorToolParams | CreatorToolParams,
    args: ToolArgs,
    paint: (region: FillRegion, args: FillToolArgs, coverageAt: SelectionCoverage) => void
  ) =>
  (): ToolResult => {
    const { size } = params;
    const canvas = new OffscreenCanvas(size.width, size.height);
    // No source bitmap means the `createLayerFromTool` path: a brand-new layer that has nothing to
    // fill, so the answer is an empty canvas of the right size.
    if (!('bitmap' in params)) return [canvas];

    // Nobody else holds the canvas until it is returned, so a refusal or a failed read or write gives it back here
    // instead of leaving a layer-sized surface to the collector (PEWORK-1742).
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('fill: no 2D context for the output');

      const fillArgs = args as unknown as FillToolArgs;
      const region = resolveFillRegion(params, fillArgs);

      if (!region) {
        ctx.drawImage(params.bitmap, 0, 0, size.width, size.height);
        return [canvas];
      }

      paint(region, fillArgs, selectionCoverage(fillArgs.selection, size));
      ctx.putImageData(region.imageData, 0, 0);

      return [canvas];
    } catch (error) {
      retireScratch(canvas);
      throw error;
    }
  };

/**
 * Paint bucket: the matched region's RGB becomes `color`, composited at `alpha`, and its alpha
 * rises to the fill's own coverage so a fill over fully transparent pixels makes them opaque
 * instead of tinting nothing.
 */
export const paintBucket =
  (params: ProcessorToolParams | CreatorToolParams) =>
  (args: ToolArgs): ToolResult =>
    fillLayer(params, args, (region, fillArgs, coverageAt) => {
      const [fillRed, fillGreen, fillBlue] = parseHexColor(fillArgs.color);
      const { alpha } = fillArgs;
      const { data, width } = region.imageData;
      const { left, top, right, bottom } = region.bounds;
      const { stride, shift } = maskLayout(region, width);

      for (let y = top; y <= bottom; y++) {
        for (let x = left; x <= right; x++) {
          if (!region.mask[y * stride - shift + x]) continue;
          const pixelIndex = y * width + x;

          const coverage = coverageAt(x, y);
          blendPixel(data, pixelIndex * 4, { r: fillRed, g: fillGreen, b: fillBlue, a: 255 }, alpha * coverage);
        }
      }
    })();

/**
 * Magic Eraser: the matched region loses alpha, at `alpha` — the same `destination-out` model the
 * Eraser's stroke uses, so the two agree on what Opacity means. At the seeded `1` the region
 * becomes fully transparent; below 1 it is partially erased, which is what Photoshop's slider
 * does. The region's RGB is deliberately left alone: erasing to transparent discards alpha, not
 * colour, and keeps a later re-fill from inheriting a darkened edge.
 */
const eraseRegion =
  (changed: () => void) => (region: FillRegion, fillArgs: FillToolArgs, coverageAt: SelectionCoverage) => {
    const { data, width } = region.imageData;
    const { left, top, right, bottom } = region.bounds;
    const { stride, shift } = maskLayout(region, width);
    // An opacity that is not a finite number cannot say how much to erase, so it erases nothing
    // (the bucket's `blendPixel` refuses the same inputs); a finite one outside 0..1 is clamped,
    // so a negative value can no longer ADD alpha and a value above 1 cannot overshoot.
    const opacity = Number.isFinite(fillArgs.alpha) ? Math.min(1, fillArgs.alpha) : 0;
    if (!(opacity > 0)) return;

    for (let y = top; y <= bottom; y++) {
      for (let x = left; x <= right; x++) {
        if (!region.mask[y * stride - shift + x]) continue;
        const pixelIndex = y * width + x;

        const coverage = coverageAt(x, y);
        // Outside the selection nothing is erased, before any alpha arithmetic touches the pixel.
        if (!(coverage > 0)) continue;
        const effectiveAlpha = opacity * coverage;
        const alpha = Math.round(data[pixelIndex * 4 + 3] * (1 - effectiveAlpha));
        if (alpha === data[pixelIndex * 4 + 3]) continue;
        data[pixelIndex * 4 + 3] = alpha;
        changed();
      }
    }
  };

export const magicEraser =
  (params: ProcessorToolParams | CreatorToolParams) =>
  (args: ToolArgs): ToolResult =>
    fillLayer(
      params,
      args,
      eraseRegion(() => {})
    )();

/**
 * The same erase for a Background, where a click that changes no pixel must not convert the layer: no match,
 * nothing selected, an opacity too low to move a byte, or a raster over the flood fill's budget. `null` then.
 */
export const magicEraseIfChanged = (params: ProcessorToolParams, args: ToolArgs): OffscreenCanvas | null => {
  let changed = false;
  const [canvas] = fillLayer(
    params,
    args,
    eraseRegion(() => {
      changed = true;
    })
  )();
  if (changed) return canvas as OffscreenCanvas;
  retireScratch(canvas as OffscreenCanvas);

  return null;
};
