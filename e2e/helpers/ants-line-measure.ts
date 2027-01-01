import type { Point } from './screenshot-scale';

/**
 * Measures a straight black-and-white marching-ants line over a pure red background, from screenshot pixels.
 *
 * Browser compositing of black, white and red is linear per channel, so each pixel splits exactly: green is the
 * white coverage and `1 - red` is the black coverage. Integrating coverage across the line gives its width
 * however it was antialiased, and the autocorrelation of white-minus-black along it gives the dash period.
 */

export type AntsLineImage = { data: ArrayLike<number>; width: number; height: number };

export type AntsLineMeasurement = {
  periodCssPx: number;
  widthCssPx: number;
  /** The 95th percentile of coverage of any one sample: how solid the line looks, 1 being opaque. */
  peakOpacity: number;
  sampledLengthCssPx: number;
};

const STEP_CSS_PX = 0.25;
/** How far either side of the expected line a cross-section reaches. */
const HALF_SECTION_CSS_PX = 8;

/** Bilinear read of one channel at a position in device pixels, where pixel `i` is centred on `i + 0.5`. */
function sample(image: AntsLineImage, x: number, y: number, channel: number): number {
  const px = Math.min(Math.max(x - 0.5, 0), image.width - 1);
  const py = Math.min(Math.max(y - 0.5, 0), image.height - 1);
  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const x1 = Math.min(x0 + 1, image.width - 1);
  const y1 = Math.min(y0 + 1, image.height - 1);
  const read = (col: number, row: number) => image.data[(row * image.width + col) * 4 + channel]!;
  const top = read(x0, y0) + (read(x1, y0) - read(x0, y0)) * (px - x0);
  const bottom = read(x0, y1) + (read(x1, y1) - read(x0, y1)) * (px - x0);
  return (top + (bottom - top) * (py - y0)) / 255;
}

/** The lag, in samples, of the first repeat of the signal; 0 when it never repeats. */
export function dominantPeriod(signal: readonly number[]): number {
  const mean = signal.reduce((sum, value) => sum + value, 0) / signal.length;
  const centred = signal.map((value) => value - mean);
  const correlation = (lag: number) => {
    let sum = 0;
    for (let index = 0; index + lag < centred.length; index += 1) sum += centred[index]! * centred[index + lag]!;
    return sum / (centred.length - lag);
  };
  const maxLag = Math.floor((centred.length * 2) / 3);

  let lag = 1;
  while (lag < maxLag && correlation(lag) >= 0) lag += 1;
  while (lag < maxLag && correlation(lag) < 0) lag += 1;

  let best = 0;
  let bestValue = 0;
  for (; lag < maxLag; lag += 1) {
    const value = correlation(lag);
    if (value < 0) break;
    if (value > bestValue) {
      best = lag;
      bestValue = value;
    }
  }
  if (best === 0) return 0;

  // Parabolic refinement between the neighbouring lags.
  const before = correlation(best - 1);
  const after = correlation(best + 1);
  const curve = before - 2 * bestValue + after;
  return curve === 0 ? best : best + (before - after) / (2 * curve);
}

/**
 * `from` and `to` are the expected ends of the line in page CSS px; `clip` is the page rectangle the image was
 * captured from, at any device scale.
 */
export function measureAntsLine(
  image: AntsLineImage,
  clip: { x: number; y: number; width: number },
  from: Point,
  to: Point
): AntsLineMeasurement {
  const deviceScale = image.width / clip.width;
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  const along = { x: (to.x - from.x) / length, y: (to.y - from.y) / length };
  const across = { x: -along.y, y: along.x };

  const signal: number[] = [];
  const opacities: number[] = [];
  let width = 0;
  for (let t = 0; t <= length; t += STEP_CSS_PX) {
    let difference = 0;
    let coverage = 0;
    let peak = 0;
    for (let offset = -HALF_SECTION_CSS_PX; offset <= HALF_SECTION_CSS_PX; offset += STEP_CSS_PX) {
      const x = (from.x + along.x * t + across.x * offset - clip.x) * deviceScale;
      const y = (from.y + along.y * t + across.y * offset - clip.y) * deviceScale;
      const white = sample(image, x, y, 1);
      const black = 1 - sample(image, x, y, 0);
      difference += (white - black) * STEP_CSS_PX;
      coverage += (white + black) * STEP_CSS_PX;
      peak = Math.max(peak, white + black);
    }
    signal.push(difference);
    opacities.push(peak);
    width += coverage;
  }

  opacities.sort((a, b) => a - b);
  const round = (value: number) => Math.round(value * 100) / 100;
  return {
    periodCssPx: round(dominantPeriod(signal) * STEP_CSS_PX),
    widthCssPx: round(width / signal.length),
    peakOpacity: round(opacities[Math.floor(opacities.length * 0.95)] ?? 0),
    sampledLengthCssPx: round(length),
  };
}
