import { LUM_WEIGHTS } from '../util/blend-mode-registry.ts';
import type { ColorReplacementMode } from './colorReplacement.ts';

/**
 * The registry's `hueBlend`, `saturationBlend`, `colorBlend` and `luminosityBlend` for one foreground, in scalar
 * arithmetic: a stroke runs this once per pixel of its region, up to millions, so nothing is allocated or sorted
 * there. Each floating-point operation is the registry's own, in the registry's order, so the doubles are the same
 * to the last bit; a test compares them. Change the two together.
 */

/** Writes one pixel's colour at full strength, in 0..255 and not yet rounded, into `out`. */
export type Substitution = (red: number, green: number, blue: number, out: [number, number, number]) => void;

const [WEIGHT_RED, WEIGHT_GREEN, WEIGHT_BLUE] = LUM_WEIGHTS;

const lum = (red: number, green: number, blue: number): number =>
  WEIGHT_RED * red + WEIGHT_GREEN * green + WEIGHT_BLUE * blue;

/** `SetLum` and its `ClipColor`, on channels in 0..1. */
const setLum = (r: number, g: number, b: number, target: number, out: [number, number, number]): void => {
  const delta = target - lum(r, g, b);
  let red = r + delta;
  let green = g + delta;
  let blue = b + delta;
  const l = lum(red, green, blue);
  const n = Math.min(red, green, blue);
  const x = Math.max(red, green, blue);

  if (l === n && n < 0) {
    red = green = blue = 0;
  } else if (l === x && x > 1) {
    red = green = blue = 1;
  } else {
    if (n < 0) {
      const scale = l / (l - n);
      red = l + (red - l) * scale;
      green = l + (green - l) * scale;
      blue = l + (blue - l) * scale;
    }
    if (x > 1) {
      const scale = (1 - l) / (x - l);
      red = l + (red - l) * scale;
      green = l + (green - l) * scale;
      blue = l + (blue - l) * scale;
    }
  }

  out[0] = red * 255;
  out[1] = green * 255;
  out[2] = blue * 255;
};

/** `SetSat` of the foreground keeps the foreground's channel order, so the order is found once. */
const hue = (source: readonly [number, number, number]): Substitution => {
  const [iMin, iMid, iMax] = [0, 1, 2].sort((a, b) => source[a] - source[b]);
  const range = source[iMax] - source[iMin];
  const midOffset = source[iMid] - source[iMin];
  const saturated: [number, number, number] = [0, 0, 0];

  return (red, green, blue, out) => {
    const r = red / 255;
    const g = green / 255;
    const b = blue / 255;
    if (range > 0) {
      const target = Math.max(r, g, b) - Math.min(r, g, b);
      saturated[iMid] = (midOffset * target) / range;
      saturated[iMax] = target;
    }
    setLum(saturated[0], saturated[1], saturated[2], lum(r, g, b), out);
  };
};

/** `SetSat` of the pixel, to the foreground's saturation. */
const saturation = (source: readonly [number, number, number]): Substitution => {
  const target = Math.max(...source) - Math.min(...source);

  return (red, green, blue, out) => {
    const r = red / 255;
    const g = green / 255;
    const b = blue / 255;
    const min = Math.min(r, g, b);
    const max = Math.max(r, g, b);
    const range = max - min;
    let nextRed = 0;
    let nextGreen = 0;
    let nextBlue = 0;
    if (range > 0) {
      // The registry sorts stably, so of two equal largest channels the later one is the max and takes `target`
      // itself. The earlier one is the middle channel, whose scaled value can differ from it in the last bit.
      const maxChannel = b === max ? 2 : g === max ? 1 : 0;
      nextRed = maxChannel === 0 ? target : ((r - min) * target) / range;
      nextGreen = maxChannel === 1 ? target : ((g - min) * target) / range;
      nextBlue = maxChannel === 2 ? target : ((b - min) * target) / range;
    }
    setLum(nextRed, nextGreen, nextBlue, lum(r, g, b), out);
  };
};

/** The substitution of `mode` for a foreground given in 0..255. */
export const createModeSubstitution = (
  mode: ColorReplacementMode,
  foregroundRed: number,
  foregroundGreen: number,
  foregroundBlue: number
): Substitution => {
  const source = [foregroundRed / 255, foregroundGreen / 255, foregroundBlue / 255] as const;
  const [sr, sg, sb] = source;

  switch (mode) {
    case 'hue':
      return hue(source);
    case 'saturation':
      return saturation(source);
    case 'color':
      return (red, green, blue, out) => setLum(sr, sg, sb, lum(red / 255, green / 255, blue / 255), out);
    case 'luminosity': {
      const target = lum(sr, sg, sb);
      return (red, green, blue, out) => setLum(red / 255, green / 255, blue / 255, target, out);
    }
  }
};
