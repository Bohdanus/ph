/**
 * The Spot Healing pixel loop as it was while the donor was a copy of the whole raster, kept so the
 * regional donor copy can be compared with it byte for byte. It shares the production solver and blend
 * on purpose: only the donor differs. `spot-heal-oracle.ts` is the independent solver reference.
 */
import { brushDabCenters, clampBrushTipSettings, tipAlphaAt } from '../../util/brush-engine.ts';
import { blendPixel, clampPointToSize, forEachPixelInRect, readRgba } from '../../util/pixels.ts';
import { correctionAt, solvePoissonCorrection } from '../../util/poisson-blend.ts';
import { SPOT_HEALING_SPACING_PERCENT, type SpotHealingToolArgs } from '../spotHealing.ts';
import type { Point, Size } from '../../contexts/general-types.ts';

const clampByte = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

/** The healed pixels of `input`, which is left unchanged. */
export function fullCopySpotHeal(input: Uint8ClampedArray, raster: Size, args: SpotHealingToolArgs): Uint8ClampedArray {
  const output = new Uint8ClampedArray(input);
  const settings = clampBrushTipSettings({
    size: args.size,
    hardness: args.hardness,
    opacity: args.opacity,
    spacing: SPOT_HEALING_SPACING_PERCENT,
  });
  if (args.points.length === 0 || !(settings.opacity > 0)) return output;
  const source = new Uint8ClampedArray(input);
  const radius = settings.size / 2;

  for (const center of brushDabCenters(args.points, settings.size, settings.spacing)) {
    const left = Math.max(0, Math.ceil(center.x - radius));
    const right = Math.min(raster.width - 1, Math.floor(center.x + radius));
    const top = Math.max(0, Math.ceil(center.y - radius));
    const bottom = Math.min(raster.height - 1, Math.floor(center.y + radius));
    if (left > right || top > bottom) continue;
    const span = { left, top, right, bottom };

    const sampleAt = (x: number, y: number) => {
      const dx = x - center.x;
      const dy = y - center.y;
      const distance = Math.hypot(dx, dy);
      const direction: Point = distance > 0 ? { x: dx / distance, y: dy / distance } : { x: 0, y: -1 };
      const sampleDistance = Math.max(radius + 1, distance + radius * 0.75);
      const sample = clampPointToSize(
        {
          x: Math.round(center.x + direction.x * sampleDistance),
          y: Math.round(center.y + direction.y * sampleDistance),
        },
        raster
      );
      return readRgba(source, sample.x, sample.y, raster.width);
    };
    const weightAt = (x: number, y: number) =>
      tipAlphaAt(Math.hypot(x - center.x, y - center.y), radius, settings.hardness) * settings.opacity;

    const correction = solvePoissonCorrection({
      width: raster.width,
      height: raster.height,
      span,
      isInside: (x, y) => weightAt(x, y) > 0,
      destination: output,
      guidance: (x, y, out) => {
        const sample = sampleAt(x, y);
        out[0] = sample.r;
        out[1] = sample.g;
        out[2] = sample.b;
        out[3] = sample.a;
      },
    });

    forEachPixelInRect(raster, span, (x, y, byteOffset) => {
      const weight = weightAt(x, y);
      if (!(weight > 0)) return;
      const sample = sampleAt(x, y);
      blendPixel(
        output,
        byteOffset,
        {
          r: clampByte(sample.r + (correction ? correctionAt(correction, x, y, 0) : 0)),
          g: clampByte(sample.g + (correction ? correctionAt(correction, x, y, 1) : 0)),
          b: clampByte(sample.b + (correction ? correctionAt(correction, x, y, 2) : 0)),
          a: sample.a,
        },
        weight
      );
    });
  }
  return output;
}
