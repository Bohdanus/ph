import {
  BRUSH_SPACING_DEFAULT,
  brushDabCenters,
  clampBrushTipSettings,
  tipAlphaAt,
  type BrushTipSettings,
} from '../util/brush-engine.ts';
import { blendPixel, clampPointToSize, forEachPixelInRect, pixelIndex, readRgba } from '../util/pixels.ts';
import { correctionAt, solvePoissonCorrection } from '../util/poisson-blend.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import type { Point, Size } from '../contexts/general-types.ts';
import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';

export type SpotHealingToolArgs = {
  size: number;
  hardness: number;
  opacity: number;
  points: Point[];
  toolName: 'spot-healing';
};

export type SpotHealingToolSettings = Omit<SpotHealingToolArgs, 'points'>;

export const SPOT_HEALING_SPACING_PERCENT = BRUSH_SPACING_DEFAULT;

type PixelSpan = { left: number; top: number; right: number; bottom: number };

/** The pre-stroke pixels the dabs sample: `width` pixels per row, starting at raster pixel `left`, `top`. */
type Donor = { data: Uint8ClampedArray; left: number; top: number; width: number };

/** A regional donor copy covering this share of the raster or more saves too little to leave the full copy. */
const DONOR_REGION_MAX_SHARE = 0.75;

const clampChannel = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

const extent = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);

const dabSpan = (center: Point, radius: number, width: number, height: number): PixelSpan | null => {
  const left = Math.max(0, Math.ceil(center.x - radius));
  const right = Math.min(width - 1, Math.floor(center.x + radius));
  const top = Math.max(0, Math.ceil(center.y - radius));
  const bottom = Math.min(height - 1, Math.floor(center.y + radius));
  return left > right || top > bottom ? null : { left, top, right, bottom };
};

/**
 * The raster rectangle holding every donor pixel these dabs can read, or the whole raster when that
 * rectangle is most of it, is empty, or is not a number; null when no dab reaches the raster.
 *
 * `proximitySample` runs for the pixels a tip covers, which are less than `radius` from its center,
 * and for their 4-neighbours on the Poisson border, less than `radius + 1` away. For those it samples
 * less than `1.75 * radius + 1` from the center. Rounding and clamping keep such a sample between the
 * outward roundings of that reach, clamped the same way.
 */
const donorSpan = (raster: Size, centers: Point[], radius: number): PixelSpan | null => {
  let reaches = false;
  const reach = 1.75 * radius + 1;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const center of centers) {
    if (!dabSpan(center, radius, raster.width, raster.height)) continue;
    reaches = true;
    const near = clampPointToSize({ x: Math.floor(center.x - reach), y: Math.floor(center.y - reach) }, raster);
    const far = clampPointToSize({ x: Math.ceil(center.x + reach), y: Math.ceil(center.y + reach) }, raster);
    left = Math.min(left, near.x);
    top = Math.min(top, near.y);
    right = Math.max(right, far.x);
    bottom = Math.max(bottom, far.y);
  }
  if (!reaches) return null;
  // A NaN bound multiplies to NaN, so it does not pass as a region.
  const area = (right - left + 1) * (bottom - top + 1);
  return area < raster.width * raster.height * DONOR_REGION_MAX_SHARE
    ? { left, top, right, bottom }
    : { left: 0, top: 0, right: raster.width - 1, bottom: raster.height - 1 };
};

/** An independent copy of `span` from the readback, to be taken before any dab writes to it. */
const copyDonor = (image: Uint8ClampedArray, rasterWidth: number, span: PixelSpan): Donor => {
  const width = span.right - span.left + 1;
  const height = span.bottom - span.top + 1;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    const from = pixelIndex(span.left, span.top + row, rasterWidth);
    data.set(image.subarray(from, from + width * 4), row * width * 4);
  }
  return { data, left: span.left, top: span.top, width };
};

const proximitySample = (donor: Donor, raster: Size, center: Point, x: number, y: number, radius: number) => {
  const dx = x - center.x;
  const dy = y - center.y;
  const distance = Math.hypot(dx, dy);
  const direction = distance > 0 ? { x: dx / distance, y: dy / distance } : { x: 0, y: -1 };
  const sampleDistance = Math.max(radius + 1, distance + radius * 0.75);
  const sample = clampPointToSize(
    { x: Math.round(center.x + direction.x * sampleDistance), y: Math.round(center.y + direction.y * sampleDistance) },
    raster
  );
  return readRgba(donor.data, sample.x - donor.left, sample.y - donor.top, donor.width);
};

const healDab = (
  donor: Donor,
  outputData: Uint8ClampedArray,
  raster: Size,
  center: Point,
  settings: BrushTipSettings
): void => {
  const radius = settings.size / 2;
  const span = dabSpan(center, radius, raster.width, raster.height);
  if (!span) return;

  const weightAt = (x: number, y: number) =>
    tipAlphaAt(Math.hypot(x - center.x, y - center.y), radius, settings.hardness) * settings.opacity;

  // Seamless (Poisson) fill: the nearby-texture sample keeps its detail and a smooth correction
  // makes the dab's edge meet the pixels around it.
  const correction = solvePoissonCorrection({
    width: raster.width,
    height: raster.height,
    span,
    isInside: (x, y) => weightAt(x, y) > 0,
    destination: outputData,
    guidance: (x, y, out) => {
      const sample = proximitySample(donor, raster, center, x, y, radius);
      out[0] = sample.r;
      out[1] = sample.g;
      out[2] = sample.b;
      out[3] = sample.a;
    },
  });

  forEachPixelInRect(raster, span, (x, y, byteOffset) => {
    const weight = weightAt(x, y);
    if (!(weight > 0)) return;
    const sample = proximitySample(donor, raster, center, x, y, radius);
    blendPixel(
      outputData,
      byteOffset,
      {
        r: clampChannel(sample.r + (correction ? correctionAt(correction, x, y, 0) : 0)),
        g: clampChannel(sample.g + (correction ? correctionAt(correction, x, y, 1) : 0)),
        b: clampChannel(sample.b + (correction ? correctionAt(correction, x, y, 2) : 0)),
        a: sample.a,
      },
      weight
    );
  });
};

const healStroke = (
  ctx: OffscreenCanvasRenderingContext2D,
  size: Size,
  points: Point[],
  settings: BrushTipSettings
): void => {
  if (points.length === 0 || !(settings.opacity > 0) || settings.size <= 0) return;
  const raster: Size = { width: extent(size.width), height: extent(size.height) };
  if (raster.width === 0 || raster.height === 0) return;
  const centers = brushDabCenters(points, settings.size, settings.spacing);
  if (centers.length === 0) return;

  const image = ctx.getImageData(0, 0, raster.width, raster.height);
  const span = donorSpan(raster, centers, settings.size / 2);
  // The layer is still written back: a canvas round trip need not return partly transparent bytes unchanged.
  if (span) {
    const donor = copyDonor(image.data, raster.width, span);
    for (const center of centers) healDab(donor, image.data, raster, center, settings);
  }
  ctx.putImageData(image, 0, 0);
};

export const spotHealing =
  ({ bitmap, size }: ProcessorToolParams) =>
  ({ size: tipSize, hardness, opacity, points }: SpotHealingToolArgs): ToolResult => {
    const canvas = new OffscreenCanvas(size.width, size.height);
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Spot Healing could not create a 2D canvas context');
      ctx.drawImage(bitmap, 0, 0);
      if (!points.length || typeof ctx.getImageData !== 'function' || typeof ctx.putImageData !== 'function')
        return [canvas];

      const settings = clampBrushTipSettings({
        size: tipSize,
        hardness,
        opacity,
        spacing: SPOT_HEALING_SPACING_PERCENT,
      });
      healStroke(ctx, size, points, settings);
      return [canvas];
    } catch (error) {
      releaseCanvas(canvas);
      throw error;
    }
  };
