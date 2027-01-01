import { brushDabCenters, clampBrushTipSettings, tipAlphaAt, type BrushTipSettings } from '../util/brush-engine.ts';
import { blendPixel, clampPointToSize, forEachPixelInRect, readRgba } from '../util/pixels.ts';
import { correctionAt, solvePoissonCorrection } from '../util/poisson-blend.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import type { Point, Size } from '../contexts/general-types.ts';
import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';

export type HealingBrushToolArgs = {
  size: number;
  hardness: number;
  opacity: number;
  source: Point | null;
  /** Most recent aligned source point; transient tool state, absent on legacy actions. */
  alignedOffset?: Point | null;
  aligned: boolean;
  /** Per-stroke source-to-first-dab translation; absent on legacy history. */
  samplingOffset?: Point;
  points: Point[];
  toolName: 'healing-brush';
};

export const HEALING_BRUSH_SPACING_PERCENT = 25;

const clampChannel = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

const cloneOffset = (source: Point, points: Point[], aligned: boolean): Point => {
  // Keep the historical calculation for recorded actions that predate samplingOffset.
  const anchor = aligned ? points[0] : points[points.length - 1];
  return { x: source.x - anchor.x, y: source.y - anchor.y };
};

const isFinitePoint = (point: Point | null | undefined): point is Point =>
  Boolean(point && Number.isFinite(point.x) && Number.isFinite(point.y));

const dabSpan = (center: Point, radius: number, size: Size) => ({
  left: Math.max(0, Math.ceil(center.x - radius)),
  top: Math.max(0, Math.ceil(center.y - radius)),
  right: Math.min(size.width - 1, Math.floor(center.x + radius)),
  bottom: Math.min(size.height - 1, Math.floor(center.y + radius)),
});

/** The donor pixel a target pixel samples. */
const donorPoint = (x: number, y: number, offset: Point, raster: Size): Point =>
  clampPointToSize({ x: Math.round(x + offset.x), y: Math.round(y + offset.y) }, raster);

/** Where the donor buffer lies in the raster, and how wide it is. */
type DonorFrame = Readonly<{ left: number; top: number; width: number }>;

const healDab = (
  sourceData: Uint8ClampedArray,
  frame: DonorFrame,
  outputData: Uint8ClampedArray,
  raster: Size,
  target: Point,
  offset: Point,
  settings: BrushTipSettings
) => {
  const radius = settings.size / 2;
  const span = dabSpan(target, radius, raster);
  if (span.left > span.right || span.top > span.bottom) return;

  const sourceAt = (x: number, y: number) => {
    const point = donorPoint(x, y, offset, raster);
    return readRgba(sourceData, point.x - frame.left, point.y - frame.top, frame.width);
  };
  const weightAt = (x: number, y: number) =>
    tipAlphaAt(Math.hypot(x - target.x, y - target.y), radius, settings.hardness) * settings.opacity;

  // Seamless (Poisson) cloning over the dab: the source keeps its texture and a smooth
  // correction makes the dab's edge meet the destination, instead of a flat brightness shift.
  const correction = solvePoissonCorrection({
    width: raster.width,
    height: raster.height,
    span,
    isInside: (x, y) => weightAt(x, y) > 0,
    destination: outputData,
    guidance: (x, y, out) => {
      const source = sourceAt(x, y);
      out[0] = source.r;
      out[1] = source.g;
      out[2] = source.b;
      out[3] = source.a;
    },
  });

  forEachPixelInRect(raster, span, (x, y, byteOffset) => {
    const weight = weightAt(x, y);
    if (!(weight > 0)) return;
    const source = sourceAt(x, y);
    blendPixel(
      outputData,
      byteOffset,
      {
        r: clampChannel(source.r + (correction ? correctionAt(correction, x, y, 0) : 0)),
        g: clampChannel(source.g + (correction ? correctionAt(correction, x, y, 1) : 0)),
        b: clampChannel(source.b + (correction ? correctionAt(correction, x, y, 2) : 0)),
        a: source.a,
      },
      weight
    );
  });
};

/**
 * Heal every dab in order. A later dab reads after earlier ones have written, so `sourceData` must still hold the
 * original wherever a dab samples it. It is the whole raster, unless `frame` says which rectangle of it.
 */
export const healStrokes = (
  sourceData: Uint8ClampedArray,
  outputData: Uint8ClampedArray,
  raster: Size,
  centers: Point[],
  offset: Point,
  settings: BrushTipSettings,
  frame: DonorFrame = { left: 0, top: 0, width: raster.width }
): void => {
  for (const center of centers) healDab(sourceData, frame, outputData, raster, center, offset, settings);
};

/**
 * The rectangle holding every pixel the dabs sample as donor, and whether they can write none of it. Writes stay inside
 * the union of the dab spans. The solve also samples one pixel beyond each span, so that ring counts. `null` when this
 * cannot be derived.
 */
const donorArea = (centers: Point[], offset: Point, radius: number, raster: Size) => {
  if (!isFinitePoint(offset) || !Number.isInteger(raster.width) || !Number.isInteger(raster.height)) return null;

  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const center of centers) {
    const span = dabSpan(center, radius, raster);
    if (![span.left, span.top, span.right, span.bottom].every(Number.isFinite)) return null;
    if (span.left > span.right || span.top > span.bottom) continue;
    left = Math.min(left, span.left);
    top = Math.min(top, span.top);
    right = Math.max(right, span.right);
    bottom = Math.max(bottom, span.bottom);
  }
  // Every span is clipped away: no dab reads or writes, so no donor has to be kept.
  if (left > right) return { untouched: true } as const;

  // Rounding and clamping never reorder coordinates, so the two corners bound every donor pixel.
  const first = donorPoint(Math.max(0, left - 1), Math.max(0, top - 1), offset, raster);
  const last = donorPoint(
    Math.min(raster.width - 1, right + 1),
    Math.min(raster.height - 1, bottom + 1),
    offset,
    raster
  );
  return {
    left: first.x,
    top: first.y,
    right: last.x,
    bottom: last.y,
    untouched: last.x < left || first.x > right || last.y < top || first.y > bottom,
  };
};

/**
 * The donor the strokes read: the working buffer itself when no dab can write a donor pixel or none reaches the raster, else a copy made before the
 * first dab, of the donor rectangle alone where it is known and of the whole read-back where it is not.
 */
const donorFor = (
  data: Uint8ClampedArray,
  centers: Point[],
  offset: Point,
  radius: number,
  raster: Size
): { data: Uint8ClampedArray; frame?: DonorFrame } => {
  const area = donorArea(centers, offset, radius, raster);
  if (area?.untouched) return { data };
  if (!area || data.length !== raster.width * raster.height * 4) return { data: new Uint8ClampedArray(data) };

  const width = area.right - area.left + 1;
  const copy = new Uint8ClampedArray(width * (area.bottom - area.top + 1) * 4);
  for (let y = area.top; y <= area.bottom; y++) {
    const start = (y * raster.width + area.left) * 4;
    copy.set(data.subarray(start, start + width * 4), (y - area.top) * width * 4);
  }
  return { data: copy, frame: { left: area.left, top: area.top, width } };
};

export const healingBrush =
  ({ bitmap, size }: ProcessorToolParams) =>
  ({ size: tipSize, hardness, opacity, source, aligned, samplingOffset, points }: HealingBrushToolArgs): ToolResult => {
    const canvas = new OffscreenCanvas(size.width, size.height);
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Healing Brush could not create a 2D canvas context');
      ctx.drawImage(bitmap, 0, 0);
      if (
        !source ||
        points.length === 0 ||
        typeof ctx.getImageData !== 'function' ||
        typeof ctx.putImageData !== 'function'
      )
        return [canvas];

      const settings = clampBrushTipSettings({
        size: tipSize,
        hardness,
        opacity,
        spacing: HEALING_BRUSH_SPACING_PERCENT,
      });
      const centers = brushDabCenters(points, settings.size, settings.spacing);
      if (centers.length === 0) return [canvas];
      const image = ctx.getImageData(0, 0, size.width, size.height);
      const offset =
        samplingOffset === undefined
          ? cloneOffset(source, centers, aligned)
          : isFinitePoint(samplingOffset)
            ? samplingOffset
            : null;
      if (!offset) return [canvas];
      const donor = donorFor(image.data, centers, offset, settings.size / 2, size);
      healStrokes(donor.data, image.data, size, centers, offset, settings, donor.frame);
      ctx.putImageData(image, 0, 0);
      return [canvas];
    } catch (error) {
      releaseCanvas(canvas);
      throw error;
    }
  };
