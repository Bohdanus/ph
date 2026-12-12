/**
 * Chart: the slanted edge (PEWORK-213).
 *
 * A step edge tilted slightly off the pixel grid, the target ISO 12233 uses to measure how sharply
 * an imaging chain resolves an edge. The harness uses it for one thing: the EDGE-SPREAD FUNCTION
 * (ESF) and its 10 to 90 percent rise distance, a single number in pixels that grows when a filter
 * blurs and shrinks when it sharpens. It is a generator, not a file.
 *
 * Geometry.
 *  - 128 x 128 pixels. The edge passes through the image centre (64, 64) with a slope of exactly
 *    1 pixel across per `SLANTED_EDGE_RUN` = 11 rows down: an angle of atan(1/11) = 5.1944 degrees
 *    from vertical. The angle is a ratio of integers on purpose: the chart is built with integer
 *    arithmetic only, so no `Math.sin` or `Math.cos` (whose last bits differ between engines)
 *    touches it. ISO 12233 asks for a few degrees; 5.19 degrees is in that range and its 11-row
 *    period gives the oversampled ESF a dense, even spread of sub-pixel offsets.
 *  - The low side is 0.125 and the high side 0.875 (contrast 7:1, both exactly representable), on
 *    the left and right of the edge respectively.
 *  - Each pixel holds the AREA COVERAGE of the high side, estimated with a regular 16 x 16 grid of
 *    samples inside the pixel: value = 0.125 + 0.75 * k / 256, k the number of grid samples on the
 *    high side. A sample exactly on the edge counts as low. The grid and the counting are integer
 *    arithmetic, so the same float32 bytes come out on every run and every engine.
 *
 * Measurement (the ISO 12233 slanted-edge projection, reduced to its ESF):
 *  1. For every pixel centre in the region of interest (96 x 96 around the middle, clear of the
 *     borders where a blur's clamped edge would bend the edge), compute the signed distance along the
 *     edge normal to the edge, in pixels.
 *  2. Bin the pixels by that distance at `ESF_OVERSAMPLING` = 4 bins per pixel (bin width 0.25 px)
 *     and average each bin. The bin means, in order of distance, are the ESF.
 *  3. The rise distance is the distance from where the ESF crosses 10 percent of the step to where
 *     it crosses 90 percent, by linear interpolation between neighbouring bins.
 *
 * Expected values, derived from the geometry and not from this code (`chart-slanted-edge.test.ts`):
 * an unblurred chart is the CDF of the unit pixel projected onto the edge normal, a trapezoid
 * spread of width cos + sin = 1.0864 px, whose 10 to 90 percent rise is 0.8 px. The 0.25 px binning
 * adds a little, so the measured rise is a bit wider; the tolerance is stated where it is used.
 */
import { binomialKernel, blurSeparableClamped } from './kernels.ts';
import type { PixelRect } from './metrics.ts';

export const SLANTED_EDGE_SIZE = 128;
export const SLANTED_EDGE_RUN = 11;
export const SLANTED_EDGE_SUPERSAMPLE = 16;
export const SLANTED_EDGE_LOW = 0.125;
export const SLANTED_EDGE_HIGH = 0.875;
export const SLANTED_EDGE_ROI: PixelRect = { x: 16, y: 16, width: 96, height: 96 };
export const ESF_OVERSAMPLING = 4;

/** The edge's angle from vertical, in degrees: atan(1 / 11). */
export function slantedEdgeAngleDegrees(): number {
  return (Math.atan(1 / SLANTED_EDGE_RUN) * 180) / Math.PI;
}

/** The chart: `SLANTED_EDGE_SIZE ^ 2` float32 values, row-major. */
export function slantedEdgeImage(): Float32Array {
  const n = SLANTED_EDGE_SIZE;
  const s = SLANTED_EDGE_SUPERSAMPLE;
  const out = new Float32Array(n * n);
  // Coordinates in units of 1/(2s) pixel, so every sample position and the centre are integers.
  const centre = s * n; // n/2 pixels * 2s units
  for (let py = 0; py < n; py++) {
    for (let px = 0; px < n; px++) {
      let high = 0;
      for (let j = 0; j < s; j++) {
        const y = 2 * s * py + 2 * j + 1;
        for (let i = 0; i < s; i++) {
          const x = 2 * s * px + 2 * i + 1;
          // Right of the edge x = centre + (y - centre) / RUN, ties counted as low.
          if (SLANTED_EDGE_RUN * (x - centre) - (y - centre) > 0) high += 1;
        }
      }
      out[py * n + px] = SLANTED_EDGE_LOW + (SLANTED_EDGE_HIGH - SLANTED_EDGE_LOW) * (high / (s * s));
    }
  }
  return out;
}

export type EdgeSpread = {
  /** Bin centres, pixels from the edge along its normal, ascending. */
  distance: number[];
  /** Mean value in each bin. */
  value: number[];
  /** Pixels in each bin. */
  count: number[];
};

/**
 * The oversampled ESF of `image` (`size` x `size`, the chart's geometry) over `roi`. Pixels whose
 * distance falls in the same bin are averaged; empty bins are omitted. Returns empty arrays for an
 * input that does not match `size`.
 */
export function edgeSpreadFunction(
  image: ArrayLike<number>,
  size: number = SLANTED_EDGE_SIZE,
  roi: PixelRect = SLANTED_EDGE_ROI
): EdgeSpread {
  const empty: EdgeSpread = { distance: [], value: [], count: [] };
  if (!Number.isInteger(size) || size < 1 || image.length !== size * size) return empty;
  if (roi.x < 0 || roi.y < 0 || roi.width < 1 || roi.height < 1) return empty;
  if (roi.x + roi.width > size || roi.y + roi.height > size) return empty;
  const norm = 2 * Math.sqrt(SLANTED_EDGE_RUN * SLANTED_EDGE_RUN + 1);
  const bins = new Map<number, { sum: number; count: number }>();
  for (let py = roi.y; py < roi.y + roi.height; py++) {
    for (let px = roi.x; px < roi.x + roi.width; px++) {
      // Pixel centre minus image centre, in half pixels: (2px + 1 - size, 2py + 1 - size).
      const numerator = SLANTED_EDGE_RUN * (2 * px + 1 - size) - (2 * py + 1 - size);
      const distance = numerator / norm;
      const bin = Math.round(distance * ESF_OVERSAMPLING);
      const value = image[py * size + px]!;
      if (!Number.isFinite(value)) return empty;
      const entry = bins.get(bin);
      if (entry) {
        entry.sum += value;
        entry.count += 1;
      } else {
        bins.set(bin, { sum: value, count: 1 });
      }
    }
  }
  const ordered = [...bins.entries()].sort((a, b) => a[0] - b[0]);
  return {
    distance: ordered.map(([bin]) => bin / ESF_OVERSAMPLING),
    value: ordered.map(([, entry]) => entry.sum / entry.count),
    count: ordered.map(([, entry]) => entry.count),
  };
}

/**
 * The distance between where the ESF first reaches `from` and where it first reaches `to` of the
 * step from `low` to `high` (defaults 10 and 90 percent of the chart's own step), by linear
 * interpolation. NaN when the ESF has fewer than two bins or does not reach a level.
 */
export function riseDistance(
  esf: EdgeSpread,
  { low = SLANTED_EDGE_LOW, high = SLANTED_EDGE_HIGH, from = 0.1, to = 0.9 } = {}
): number {
  const crossing = (fraction: number): number => {
    const level = low + (high - low) * fraction;
    for (let i = 1; i < esf.value.length; i++) {
      const a = esf.value[i - 1]!;
      const b = esf.value[i]!;
      if (a < level && b >= level) {
        const t = (level - a) / (b - a);
        return esf.distance[i - 1]! + t * (esf.distance[i]! - esf.distance[i - 1]!);
      }
    }
    return Number.NaN;
  };
  if (esf.value.length < 2 || !(from < to)) return Number.NaN;
  return crossing(to) - crossing(from);
}

/** The chart blurred with the binomial kernel of `order` (sigma = sqrt(order) / 2), edges clamped. */
export function blurredSlantedEdge(order: number): Float32Array {
  return blurSeparableClamped(slantedEdgeImage(), SLANTED_EDGE_SIZE, SLANTED_EDGE_SIZE, binomialKernel(order));
}
