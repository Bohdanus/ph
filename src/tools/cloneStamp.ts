import {
  BRUSH_SPACING_DEFAULT,
  brushDabCenters,
  clampBrushTipSettings,
  tipAlphaAt,
  type BrushTipSettings,
} from '../util/brush-engine.ts';
import { blendPixel, clampPointToSize, forEachPixelInRect, pixelIndex, readRgba } from '../util/pixels.ts';
import { selectionCoverage, type SelectionCoverage } from '../util/selection-coverage.ts';
import { advanceFlowCoverage, FLOW_COVERAGE_SCALE } from '../util/flow-coverage.ts';
import { PAINT_FLOW_MAX, PAINT_FLOW_MIN } from '../util/brush-airbrush.ts';
import { retireCanvas } from '../contexts/retire-canvas.ts';
import {
  DocumentSampleMissingError,
  requiresDocumentSample,
  type DocumentSample,
  type DocumentSampleReadback,
} from './documentSample.ts';
import type {
  Point,
  Pos,
  PositionedRasterSelectionMask,
  SelectionPointPaths,
  Size,
} from '../contexts/general-types.ts';
import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';

/** Photoshop's Sample menu, in its order; the first is the default. */
export const CLONE_STAMP_SAMPLES = [
  { value: 'current-layer', label: 'Current Layer' },
  { value: 'current-and-below', label: 'Current & Below' },
  { value: 'all-layers', label: 'All Layers' },
] as const;

export type CloneStampSample = (typeof CLONE_STAMP_SAMPLES)[number]['value'];

export type CloneStampToolArgs = {
  size: number;
  hardness: number;
  alpha: number;
  /** The Alt/Option-clicked sampling origin; stays fixed when Aligned is disabled. */
  source: Point | null;
  /** Most recent aligned sample point; absent in older saved settings and history. */
  alignedOffset?: Point | null;
  aligned: boolean;
  /** Flow percentage; absent on historical actions that use the pre-Flow renderer. */
  flow?: number;
  /** Per-stroke source-to-destination offset; absent only on pre-fix durable history. */
  samplingOffset?: Point;
  points: Point[];
  toolName: 'clone-stamp';
  /**
   * The layers the source is read from; paint always lands on the active layer. Committed only for
   * the composite modes, so a Current Layer action records what it always did.
   */
  sample?: CloneStampSample;
  /**
   * Composite modes only: the bounds of the raster the local points address at stroke start.
   * A staged replay position takes precedence over this recorded origin.
   */
  layerBounds?: Pos;
  /** Selection snapshot in processor-raster coordinates. */
  selection?: {
    points: SelectionPointPaths;
    rasterMask?: PositionedRasterSelectionMask;
    featherRadius: number;
    antiAlias: boolean;
  };
};

export type CloneStampToolSettings = Omit<CloneStampToolArgs, 'points'>;

/**
 * The dab spacing, as a percentage of the tip diameter.
 *
 * `CloneStampToolArgs` has no `spacing` field, and that is not an oversight to be patched
 * here: Photoshop's Clone Stamp bar exposes `Brush Preset Picker`, `Mode`, `Opacity`,
 * `Aligned`, `Sample: All Layers / Current & Below / Current Layer` and `Flow` and no
 * spacing, because the dabs are not a stamping density the user tunes. So the value is a
 * constant of the tool rather than a setting, and it is `BRUSH_SPACING_DEFAULT` — the same
 * 25% of the diameter Photoshop's round brushes use — so a clone tip lays down dabs at the
 * density the rest of the paint family does. Exported so the fact is visible from the
 * options bar rather than buried at the call site, exactly as `SMUDGE_SPACING_PERCENT` is.
 */
export const CLONE_STAMP_SPACING_PERCENT = BRUSH_SPACING_DEFAULT;

/** The Flow slider range chosen for this app; Adobe's current Clone Stamp page states no range. */
export const CLONE_STAMP_FLOW_MIN = PAINT_FLOW_MIN;
export const CLONE_STAMP_FLOW_MAX = PAINT_FLOW_MAX;
export const CLONE_STAMP_FLOW_DEFAULT = 100;

/** Clamp saved or live Flow values to the app's slider range. */
export const normalizeCloneStampFlow = (flow: number | undefined): number => {
  const value = Number.isFinite(flow) ? flow! : CLONE_STAMP_FLOW_DEFAULT;
  return Math.round(Math.min(CLONE_STAMP_FLOW_MAX, Math.max(CLONE_STAMP_FLOW_MIN, value)));
};

/** `Size` reduced to the integer extents a pixel buffer can address. */
const extent = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);

/**
 * Stops a dab from writing outside the raster, returned as an INCLUSIVE pixel span.
 * `null` is the no-op arm: a stroke routinely leaves the canvas, and a tool that threw
 * there would take the whole stroke down for a dab that had nowhere to land.
 *
 * A disc's bounding box is the cheaper filter — one `tipAlphaAt` per covered pixel rather
 * than one per pixel in the square. This is the same span as the private `dabSpan` in
 * `src/tools/smudge.ts` and `src/tools/eraser.ts` and the private
 * `stampClampedDab` span in `src/util/brush-engine.ts`; it is spelled out again
 * rather than imported because all three are private, and a shared home for it is a change
 * to `pixels.ts` that this file does not own.
 */
type PixelSpan = { left: number; top: number; right: number; bottom: number };

const dabSpan = (center: Point, radius: number, width: number, height: number): PixelSpan | null => {
  const left = Math.max(0, Math.ceil(center.x - radius));
  const right = Math.min(width - 1, Math.floor(center.x + radius));
  const top = Math.max(0, Math.ceil(center.y - radius));
  const bottom = Math.min(height - 1, Math.floor(center.y + radius));

  return left > right || top > bottom ? null : { left, top, right, bottom };
};

/**
 * Legacy source offset for history written before Photoshop-style alignment was added.
 *
 * New interactions store `samplingOffset` on the commit args: both modes sample from the
 * source position under the first dab, while Aligned keeps one source-to-cursor offset
 * across successive strokes (`CloneStampToolArea`). Older history has no such field and must
 * retain the exact renderer it was committed with, including the former end-anchored
 * unaligned behavior. `points` is non-empty here because `cloneStroke` checks it first.
 */
const legacyCloneOffset = (source: Point, points: Point[], aligned: boolean): Point => {
  const anchor = aligned ? points[0] : points[points.length - 1];

  return { x: source.x - anchor.x, y: source.y - anchor.y };
};

const isFinitePoint = (point: Point | null | undefined): point is Point =>
  Boolean(point && Number.isFinite(point.x) && Number.isFinite(point.y));

/**
 * The texels a stroke copies from, as they were when it started. Raster texel `(x, y)` lies at
 * `(x + left, y + top)` in them: in the rectangle copied from the layer for Current Layer, and at its
 * document position in the composite for the other modes.
 */
type CloneSource = Readonly<Size & { data: Uint8ClampedArray; left: number; top: number }>;

/** What a composite-mode stroke copies from, and where it keeps those pixels between renders. */
type CompositeRead = Readonly<{ sample: DocumentSample; layerBounds: Point; readback: DocumentSampleReadback }>;

const readComposite = ({ bitmap }: DocumentSample): ImageData => {
  const { width, height } = bitmap;
  const copy = new OffscreenCanvas(width, height);
  try {
    const context = copy.getContext('2d')!;
    context.drawImage(bitmap as CanvasImageSource, 0, 0);
    return context.getImageData(0, 0, width, height);
  } finally {
    retireCanvas(copy);
  }
};

/**
 * The composite as a clone source. Its pixel grid is the document's, so the raster's origin is
 * rounded to it once, like the stroke offset.
 */
const compositeSource = ({ sample, layerBounds, readback }: CompositeRead): CloneSource => {
  const { data, width, height } = (readback.pixels ??= readComposite(sample));

  return {
    data,
    width,
    height,
    left: Math.round(layerBounds.x - sample.x),
    top: Math.round(layerBounds.y - sample.y),
  };
};

/**
 * One dab of clone stamp: for every texel the tip covers at `center`, composite in the
 * SOURCE texel at the same texel translated by `offset`, weighted by the tip's coverage.
 *
 * `out[p] = source_over(out[p], source[p + offset], tipAlphaAt(dist(p, center)) * opacity)`.
 *
 * FOUR THINGS ARE LOAD-BEARING HERE.
 *
 * **This is a COPY, not a paint.** `stampBrushDab` in `src/util/brush-engine.ts` is the
 * wrong primitive: it composites a caller-supplied `Rgba` colour source-over, and the
 * Clone Stamp has no colour to supply — what it supplies is a POSITION. The tip itself is
 * borrowed wholesale from the same module, because the tip is not the part that differs:
 * `clampBrushTipSettings` for the ranges, `brushDabCenters` for the stroke geometry, and
 * `tipAlphaAt` for the coverage, so a soft Clone Stamp edge is the same soft edge the
 * Brush, Eraser, Smudge, Dodge and Burn stamp. The composite that rides on that coverage
 * is `blendPixel` from `src/util/pixels.ts`, which is the one source-over in straight alpha
 * the repo has, and it takes the read texel's own alpha with it — so a clone out of a
 * transparent region leaves the destination transparent rather than painting it opaque
 * black, which is what a straight colour composite would do.
 *
 * **The source is never the buffer being written.** That is guaranteed by the caller
 * handing this function a COPY or the composite (`cloneStroke`), and every `readRgba` below is
 * indexed into `from.data` while every `blendPixel` is indexed into `outputData`. Sampling the
 * output instead would make each dab read the copy the previous dab just laid down, which
 * compounds: a stroke carries its own tail forward and a drag that overlaps its own source
 * degenerates into one colour smeared along the path. The offset is constant per stroke
 * (saved as `samplingOffset` for new actions, derived by `legacyCloneOffset` for old ones),
 * so the read set of a dab and the write set of the NEXT dab overlap heavily and the bug is
 * not a corner case — it is the common case.
 *
 * **The offset is rounded ONCE per dab, not per texel.** A pointer coordinate is
 * fractional, so `offset` usually is, and `readRgba` reads TRANSPARENT for a fractional
 * byte offset rather than rounding — an unrounded offset would punch a hole rather than
 * clone. Rounding the single translation rather than each `(x + offset.x, y + offset.y)` is
 * what keeps the copy rigid: per-texel rounding would shift different texels of the same
 * disc by different amounts, so the disc would no longer be a disc.
 *
 * **`clampPointToSize` on the READ is the same choice the Smudge makes**
 * (`smudgeStroke()`): a dab whose footprint hangs over an edge samples the nearest
 * real texel rather than reading out of range, and `clampPointToSize` also guarantees the
 * integer coordinate `readRgba` needs. It clamps against the source's own extents, which is what
 * keeps a `Size` that disagrees with the buffer from wrapping a read onto another row: the copied
 * rectangle for Current Layer, which reads what the reduced raster would (see `currentLayerSource`),
 * and the document for the composite modes, so a read off the document takes its nearest edge pixel.
 */
const cloneDab = (
  from: CloneSource,
  outputData: Uint8ClampedArray,
  raster: Size,
  center: Point,
  offset: Point,
  settings: BrushTipSettings,
  coverageAt: SelectionCoverage
): void => {
  const radius = settings.size / 2;
  const span = dabSpan(center, radius, raster.width, raster.height);
  if (!span) return;

  const deltaX = Math.round(offset.x) + from.left;
  const deltaY = Math.round(offset.y) + from.top;

  forEachPixelInRect(raster, span, (x, y, byteOffset) => {
    const distanceX = x - center.x;
    const distanceY = y - center.y;
    const weight =
      tipAlphaAt(Math.sqrt(distanceX * distanceX + distanceY * distanceY), radius, settings.hardness) *
      settings.opacity;
    // `blendPixel` no-ops on a non-positive weight too; this is the cheap half of it.
    if (!(weight > 0)) return;

    const selected = coverageAt(x, y);
    if (!(selected > 0)) return;

    const at = clampPointToSize({ x: x + deltaX, y: y + deltaY }, from);
    blendPixel(outputData, byteOffset, readRgba(from.data, at.x, at.y, from.width), weight * selected);
  });
};

/** One rectangle of the raster's pixels, as they were before the first dab. */
type CloneBase = Readonly<{ data: Uint8ClampedArray; left: number; top: number; width: number }>;

const NOTHING_UNDER_DABS: CloneBase = { data: new Uint8ClampedArray(0), left: 0, top: 0, width: 0 };

/** The rectangle the dabs can write, or `null` when none of them reaches the raster. */
const areaUnderDabs = (centers: readonly Point[], radius: number, raster: Size): PixelSpan | null => {
  let left = raster.width;
  let top = raster.height;
  let right = -1;
  let bottom = -1;
  for (const center of centers) {
    const span = dabSpan(center, radius, raster.width, raster.height);
    // A coordinate that is not a number gives a span that holds no pixel.
    if (!span || !(span.left <= span.right && span.top <= span.bottom)) continue;
    left = Math.min(left, span.left);
    top = Math.min(top, span.top);
    right = Math.max(right, span.right);
    bottom = Math.max(bottom, span.bottom);
  }
  return right < left ? null : { left, top, right, bottom };
};

const copyArea = (data: Uint8ClampedArray, raster: Size, area: PixelSpan): CloneBase => {
  const width = area.right - area.left + 1;
  const copy = new Uint8ClampedArray(width * (area.bottom - area.top + 1) * 4);
  for (let y = area.top; y <= area.bottom; y++) {
    const start = pixelIndex(area.left, y, raster.width);
    copy.set(data.subarray(start, start + width * 4), (y - area.top) * width * 4);
  }
  return { data: copy, left: area.left, top: area.top, width };
};

/**
 * The read-back's own pixels under the dabs. Only a composite-mode stroke may do with this much: it wants the original
 * pixels under a dab and nowhere else, while a Current Layer dab also reads them where it samples.
 */
const destinationUnderDabs = (
  data: Uint8ClampedArray,
  raster: Size,
  centers: readonly Point[],
  radius: number
): CloneBase => {
  const area = areaUnderDabs(centers, radius, raster);
  return area ? copyArea(data, raster, area) : NOTHING_UNDER_DABS;
};

/**
 * What a Current Layer stroke keeps of the read-back as it was: one rectangle holding every pixel a dab can write and
 * every pixel it can sample, as a clone source in the raster's own coordinates. A sample outside the raster clamps to
 * the raster's edge, and the rectangle reaches that edge whenever a sample does, so clamping to the rectangle reads the
 * same pixel. Offsets that cannot be rounded to an exact integer, and a read-back that is not the raster's size, keep
 * the whole of it.
 */
const currentLayerSource = (
  data: Uint8ClampedArray,
  raster: Size,
  centers: readonly Point[],
  offset: Point,
  radius: number
): CloneSource => {
  const deltaX = Math.round(offset.x);
  const deltaY = Math.round(offset.y);
  if (
    !Number.isSafeInteger(deltaX) ||
    !Number.isSafeInteger(deltaY) ||
    data.length !== raster.width * raster.height * 4
  ) {
    return { data: new Uint8ClampedArray(data), width: raster.width, height: raster.height, left: 0, top: 0 };
  }

  const written = areaUnderDabs(centers, radius, raster);
  // No dab reaches the raster, so nothing is ever sampled.
  if (!written) return { data: NOTHING_UNDER_DABS.data, width: 0, height: 0, left: 0, top: 0 };

  const first = clampPointToSize({ x: written.left + deltaX, y: written.top + deltaY }, raster);
  const last = clampPointToSize({ x: written.right + deltaX, y: written.bottom + deltaY }, raster);
  const area: PixelSpan = {
    left: Math.min(written.left, first.x),
    top: Math.min(written.top, first.y),
    right: Math.max(written.right, last.x),
    bottom: Math.max(written.bottom, last.y),
  };
  const copy = copyArea(data, raster, area);
  // `left` and `top` are what a dab adds to a raster coordinate to index the source.
  return {
    data: copy.data,
    width: copy.width,
    height: area.bottom - area.top + 1,
    left: -area.left,
    top: -area.top,
  };
};

const FLOW_TILE_SIZE = 64;
const FLOW_TILE_AREA = FLOW_TILE_SIZE * FLOW_TILE_SIZE;

type CloneCoverageTile = { coverage: Uint16Array };

/**
 * One Flow-aware dab. Coverage is retained per pixel for this stroke, not across preview frames
 * or commits. Each updated pixel is recomposited from its original destination, avoiding color
 * rounding from repeated incremental blends. The sampled alpha participates in source-over
 * composition, while accumulated Flow coverage remains bounded by the tool's Opacity ceiling.
 */
const cloneDabWithFlow = (
  from: CloneSource,
  base: CloneBase,
  outputData: Uint8ClampedArray,
  raster: Size,
  center: Point,
  offset: Point,
  settings: BrushTipSettings,
  flowRate: number,
  coverageAt: SelectionCoverage,
  coverageTiles: Map<number, CloneCoverageTile>
): void => {
  const radius = settings.size / 2;
  const span = dabSpan(center, radius, raster.width, raster.height);
  if (!span) return;

  const deltaX = Math.round(offset.x) + from.left;
  const deltaY = Math.round(offset.y) + from.top;
  const tileColumns = Math.ceil(raster.width / FLOW_TILE_SIZE);

  for (let y = span.top; y <= span.bottom; y++) {
    const distanceY = y - center.y;
    for (let x = span.left; x <= span.right; x++) {
      const tipCoverage = tipAlphaAt(
        Math.sqrt((x - center.x) * (x - center.x) + distanceY * distanceY),
        radius,
        settings.hardness
      );
      const selected = coverageAt(x, y);
      if (!(selected > 0)) continue;
      const deposit = tipCoverage * flowRate;
      if (!(deposit > 0)) continue;

      const tileRow = Math.floor(y / FLOW_TILE_SIZE);
      const tileColumn = Math.floor(x / FLOW_TILE_SIZE);
      const tileKey = tileRow * tileColumns + tileColumn;
      let tile = coverageTiles.get(tileKey);
      if (!tile) {
        tile = { coverage: new Uint16Array(FLOW_TILE_AREA) };
        coverageTiles.set(tileKey, tile);
      }

      const localIndex = (y % FLOW_TILE_SIZE) * FLOW_TILE_SIZE + (x % FLOW_TILE_SIZE);
      const previousUnits = tile.coverage[localIndex]!;
      const nextUnits = advanceFlowCoverage(previousUnits, deposit, settings.opacity);
      if (nextUnits === previousUnits) continue;
      tile.coverage[localIndex] = nextUnits;

      const at = clampPointToSize({ x: x + deltaX, y: y + deltaY }, from);
      const source = readRgba(from.data, at.x, at.y, from.width);
      const destinationIndex = pixelIndex(x, y, raster.width);
      const baseIndex = pixelIndex(x - base.left, y - base.top, base.width);
      outputData[destinationIndex] = base.data[baseIndex]!;
      outputData[destinationIndex + 1] = base.data[baseIndex + 1]!;
      outputData[destinationIndex + 2] = base.data[baseIndex + 2]!;
      outputData[destinationIndex + 3] = base.data[baseIndex + 3]!;
      blendPixel(outputData, destinationIndex, source, (nextUnits / FLOW_COVERAGE_SCALE) * selected);
    }
  }
};

/**
 * Clone a whole stroke onto a copy of the source raster.
 *
 * WHY A CURRENT LAYER STROKE KEEPS A SECOND RECTANGLE, NOT A ROW BUFFER. The resampler's row-at-a-time shape
 * (`src/util/homography-resample.ts`) streams because its output row `n` is a function of
 * source row `n` alone. A clone dab has no such locality: dab `k` writes the disc around
 * `centers[k]` and reads the disc around `centers[k] + offset`, and with a constant offset
 * the two discs OVERLAP — dab `k+1`'s reads sit inside dab `k`'s writes. There is no order
 * over rows that keeps a one-row buffer correct. So every pixel the stroke can read or write is
 * copied once before the first dab: every dab reads that copy and Flow recomposites from it, and
 * `outputData` is the one the dabs accumulate into. The copy is the bounding rectangle of what the
 * dabs write and what they sample, or the whole raster where `currentLayerSource` cannot bound it.
 * The composite modes read the composite instead, which no dab writes; there only Flow wants
 * the original destination, and only under the dabs (PEWORK-2103, PEWORK-2120).
 *
 * The copy is what makes the self-reference guarantee structural rather than a promise: the
 * buffer the reads are indexed into is a different object from the buffer the writes are
 * indexed into, and neither line above can reach the other.
 */
const cloneStroke = (
  ctx: OffscreenCanvasRenderingContext2D,
  size: Size,
  source: Point,
  points: Point[],
  aligned: boolean,
  samplingOffset: Point | undefined,
  flow: number | undefined,
  settings: BrushTipSettings,
  coverageAt: SelectionCoverage,
  composite: CompositeRead | null
): void => {
  if (points.length === 0 || !(settings.opacity > 0) || settings.size <= 0) return;

  // The document size reduced to whole-pixel extents. Flooring is not cosmetic here: it is
  // what makes `clampPointToSize` below hand `readRgba` an INTEGER bound, and a fractional
  // bound clamps a rounded coordinate straight back to a fraction — which `readRgba`
  // answers with transparent rather than a neighbour, so every dab along such a stroke
  // would read a hole and erase instead of cloning.
  const raster: Size = { width: extent(size.width), height: extent(size.height) };
  if (raster.width === 0 || raster.height === 0) return;

  // A single-point stroke is a click, and a click still copies a dab: the anchor for both
  // offset arms is that one point, so the click lands the source exactly under the pointer.
  // `brushDabCenters` emits that one centre.
  const centers = brushDabCenters(points, settings.size, settings.spacing);
  if (centers.length === 0) return;

  const image = ctx.getImageData(0, 0, raster.width, raster.height);
  const outputData = image.data;

  // New commits carry their exact stroke offset so durable replay does not depend on
  // transient tool settings. Missing means a historical action and uses its old algorithm.
  const offset =
    samplingOffset === undefined
      ? legacyCloneOffset(source, points, aligned)
      : isFinitePoint(samplingOffset)
        ? samplingOffset
        : null;
  if (!offset) return;

  // A composite read can be the size of the document. When every dab is clipped away, nothing samples it. A centre that
  // is not a number keeps a span and so keeps the read.
  if (composite && centers.every((center) => !dabSpan(center, settings.size / 2, raster.width, raster.height))) {
    ctx.putImageData(image, 0, 0);
    return;
  }

  // For Current Layer the source is a COPY, because the destination as it was is immutable to every dab and
  // `outputData` is the buffer the dabs write into. See `cloneDab`.
  const from = composite
    ? compositeSource(composite)
    : currentLayerSource(outputData, raster, centers, offset, settings.size / 2);

  if (flow === undefined) {
    // Older saved actions, including actions created after Aligned was added but before Flow,
    // retain their exact per-dab renderer.
    for (const center of centers) {
      cloneDab(from, outputData, raster, center, offset, settings, coverageAt);
    }
  } else {
    const flowRate = normalizeCloneStampFlow(flow) / CLONE_STAMP_FLOW_MAX;
    if (!(flowRate > 0)) return;

    // Flow recomposites from the original destination. A Current Layer source already holds it. The composite modes
    // copy what lies under the dabs, or all of it if the read-back is not the raster's size.
    const base: CloneBase = !composite
      ? { data: from.data, left: -from.left, top: -from.top, width: from.width }
      : outputData.length === raster.width * raster.height * 4
        ? destinationUnderDabs(outputData, raster, centers, settings.size / 2)
        : { data: new Uint8ClampedArray(outputData), left: 0, top: 0, width: raster.width };

    const coverageTiles = new Map<number, CloneCoverageTile>();
    for (const center of centers) {
      cloneDabWithFlow(from, base, outputData, raster, center, offset, settings, flowRate, coverageAt, coverageTiles);
    }
  }

  ctx.putImageData(image, 0, 0);
};

/**
 * Photoshop's Clone Stamp Tool: each dab copies the source raster at the committed sampling
 * offset under a soft-edged tip. New gestures store that offset explicitly; historical actions
 * without it continue through the legacy alignment calculation above.
 *
 * `Size` is the tip DIAMETER (not a stroke width), `Hardness` 0-100 is the tip's falloff,
 * and `alpha` is the per-dab copy strength. All three come from the shared tip engine —
 * `clampBrushTipSettings`, `brushDabCenters` and `tipAlphaAt` — so the Clone Stamp's soft
 * edge is the same soft edge the Brush, Eraser, Smudge, Dodge and Burn stamp, and a change
 * to that curve reaches all of them at once. This file contributes the COPY, not the tip.
 *
 * `alpha` is mapped onto the engine's `opacity` rather than passed under its own name: the
 * two are the same 0-1 per-dab coverage (`defaultSettings['clone-stamp'].alpha` is 1, and
 * `src/tools/__tests__/tool-settings.test.ts` pins the 0..1 convention the whole paint
 * family uses), and the engine's field is called `opacity` because the Brush panel labels
 * that control `Flow`. On the Clone Stamp it is the Opacity the bar exposes, which is the
 * same quantity under the name this tool's bar actually shows. So the rename is a mapping
 * and not a reinterpretation. `clampBrushTipSettings` is what bounds it, which is also what
 * makes a non-finite `size`/`hardness`/`alpha` a defined behaviour (it falls back to the
 * Photoshop default) rather than a `NaN` that makes every bounding box `NaN` and stamps
 * nothing.
 *
 * `source` is nullable because "the user has not Alt-clicked a source yet" is a real state
 * the tool has to carry: with no source there is nothing to copy FROM, so stamping is a
 * no-op and NOT a fill-everything. The source raster has already been drawn into the
 * returned canvas by the caller, so the no-op is the source unchanged rather than a blank
 * layer — `tempUpdateLayer()` assigns the result straight to
 * `layer.tmpCanvas`, so returning an un-drawn canvas would blank the preview.
 *
 * The returned canvas is always FULL DOCUMENT SIZE and always freshly allocated, even for
 * an empty path. Handing back the source bitmap instead would leave the layer's `tmpCanvas`
 * holding the very object it already had, and the preview would show no edit at all.
 */
export const cloneStamp =
  ({ bitmap, size, documentSample, documentReadback, layerOrigin }: ProcessorToolParams) =>
  (args: CloneStampToolArgs): ToolResult => {
    const {
      size: tipSize,
      hardness,
      alpha,
      source,
      aligned,
      flow,
      samplingOffset,
      points,
      selection,
      layerBounds,
    } = args;
    // Fail closed: copying from the layer instead would paint other pixels than the stroke showed.
    let composite: CompositeRead | null = null;
    if (requiresDocumentSample(args)) {
      if (!documentSample || !layerBounds) throw new DocumentSampleMissingError('clone-stamp');
      composite = { sample: documentSample, layerBounds: layerOrigin ?? layerBounds, readback: documentReadback ?? {} };
    }

    const canvas = new OffscreenCanvas(size.width, size.height);
    // The caller holds this canvas only once it is returned, so a stroke that throws gives it back here.
    try {
      const ctx = canvas.getContext('2d')!;

      ctx.drawImage(bitmap, 0, 0);

      if (!source || points.length === 0) return [canvas];

      // The reduced-canvas guard the raster processors already use
      // (the readback-capability guard in `smudgeStroke()`): with no read-back there is no raster to copy texels
      // through, and the source already drawn above is the honest answer rather than a throw.
      if (typeof ctx.getImageData !== 'function' || typeof ctx.putImageData !== 'function') return [canvas];

      const settings = clampBrushTipSettings({
        size: tipSize,
        hardness,
        opacity: alpha,
        spacing: CLONE_STAMP_SPACING_PERCENT,
      });

      const coverageAt = selectionCoverage(selection, size);
      cloneStroke(ctx, size, source, points, aligned, samplingOffset, flow, settings, coverageAt, composite);

      return [canvas];
    } catch (error) {
      retireCanvas(canvas);
      throw error;
    }
  };
