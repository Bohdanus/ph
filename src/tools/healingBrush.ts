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

const healDab = (
  sourceData: Uint8ClampedArray,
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
    const point = clampPointToSize({ x: Math.round(x + offset.x), y: Math.round(y + offset.y) }, raster);
    return readRgba(sourceData, point.x, point.y, raster.width);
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
      const sourceData = new Uint8ClampedArray(image.data);
      const offset =
        samplingOffset === undefined
          ? cloneOffset(source, centers, aligned)
          : isFinitePoint(samplingOffset)
            ? samplingOffset
            : null;
      if (!offset) return [canvas];
      for (const center of centers) healDab(sourceData, image.data, size, center, offset, settings);
      ctx.putImageData(image, 0, 0);
      return [canvas];
    } catch (error) {
      releaseCanvas(canvas);
      throw error;
    }
  };
