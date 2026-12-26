/**
 * The pure half of the three Levels eyedroppers: average a small area, then turn the average into
 * ordinary `LevelsAdjustment` values.
 *
 * What is and is not verified. Adobe's help says the black and white eyedroppers set the darkest and
 * lightest points from a click and the gray one removes a colour cast. It states no formula and no
 * sample size, and nothing here was measured in Photoshop. These are app decisions:
 * the 5 by 5 average, per-channel input points, and a gray that keeps the sample's own luminance.
 *
 * The sample must come from the pixels the adjustment is computed from, never from a preview of it.
 * Given that, a pick replaces the earlier pick of the same kind and repeating it changes nothing.
 *
 * A pick that cannot be reached is refused with a reason. Storing a clamped value instead would put
 * the clicked colour somewhere other than where the button promises.
 */
import type { Point } from '../contexts/general-types.ts';
import {
  MAX_GAMMA,
  MIN_GAMMA,
  MIN_INPUT_GAP,
  mapLevel,
  normalizeLevelsAdjustment,
  type LevelsAdjustment,
  type LevelsChannelSettings,
} from '../util/tone-lut.ts';
import { colorSampleBounds, roundChannel } from './colorSampler.ts';

/** The side of the averaged square, in raster pixels. */
export const LEVELS_EYEDROPPER_SAMPLE_SIZE = 5;

const COLOR_CHANNELS = ['red', 'green', 'blue'] as const;
type ColorChannel = (typeof COLOR_CHANNELS)[number];

/** Whole channel levels, 0 to 255. */
export type LevelsSample = Readonly<Record<ColorChannel, number>>;

export type LevelsSampleRefusal =
  /** The black and white input points of some channel would be less than the dialog's gap apart. */
  | 'points-too-close'
  /** A channel sits at or past an input point, where every gamma gives the same output. */
  | 'sample-clipped'
  /** Neutral needs a gamma outside the dialog's range. */
  | 'gamma-out-of-range'
  /** A channel's output range does not contain the shared gray. */
  | 'gray-unreachable';

export type LevelsSampleResult = { ok: true; levels: LevelsAdjustment } | { ok: false; reason: LevelsSampleRefusal };

/**
 * The average colour around `point`, in the raster's own pixels, clipped at its edges. Pixels are
 * weighted by alpha, so transparent neighbours contribute nothing. `null` means there is nothing to
 * sample: the point is off the raster or its own pixel is fully transparent.
 */
export function sampleLevelsColor(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  point: Point
): LevelsSample | null {
  const bounds = colorSampleBounds({ width, height }, point, LEVELS_EYEDROPPER_SAMPLE_SIZE);
  if (!bounds || !data[(bounds.centerY * width + bounds.centerX) * 4 + 3]) return null;

  let red = 0;
  let green = 0;
  let blue = 0;
  let weight = 0;
  for (let y = bounds.top; y < bounds.bottom; y++) {
    for (let x = bounds.left; x < bounds.right; x++) {
      const offset = (y * width + x) * 4;
      const alpha = data[offset + 3]!;
      red += data[offset]! * alpha;
      green += data[offset + 1]! * alpha;
      blue += data[offset + 2]! * alpha;
      weight += alpha;
    }
  }
  return { red: roundChannel(red, weight), green: roundChannel(green, weight), blue: roundChannel(blue, weight) };
}

function withColorChannels(
  levels: LevelsAdjustment,
  change: (own: LevelsChannelSettings, channel: ColorChannel) => LevelsChannelSettings
): LevelsAdjustment {
  return {
    rgb: levels.rgb,
    red: change(levels.red, 'red'),
    green: change(levels.green, 'green'),
    blue: change(levels.blue, 'blue'),
  };
}

/** Absorbs float noise, so a level that is whole in exact arithmetic is not rounded past itself. */
const ROUNDING_SLACK = 1e-6;

function setInputPoint(
  current: LevelsAdjustment,
  sample: LevelsSample,
  field: 'inputBlack' | 'inputWhite'
): LevelsSampleResult {
  const before = normalizeLevelsAdjustment(current);
  const levels = withColorChannels(before, (own, channel) => {
    // The composite runs before the channel's own settings, so the point is set where it puts the sample.
    const level = mapLevel(before.rgb, sample[channel]);
    // Points are whole levels. Rounding toward the inside makes the sample itself reach the end.
    // The outer `Math.max` keeps the `-0` that `Math.ceil` gives for level 0 out of stored arguments.
    const inputPoint =
      field === 'inputBlack' ? Math.max(0, Math.ceil(level - ROUNDING_SLACK)) : Math.floor(level + ROUNDING_SLACK);
    return { ...own, [field]: inputPoint };
  });
  const roomy = COLOR_CHANNELS.every(
    (channel) => levels[channel].inputWhite - levels[channel].inputBlack >= MIN_INPUT_GAP
  );
  return roomy ? { ok: true, levels } : { ok: false, reason: 'points-too-close' };
}

/** Each colour channel's input black becomes the sampled level, so the sample maps to output black. */
export function setBlackPointFromSample(current: LevelsAdjustment, sample: LevelsSample): LevelsSampleResult {
  return setInputPoint(current, sample, 'inputBlack');
}

/** Each colour channel's input white becomes the sampled level, so the sample maps to output white. */
export function setWhitePointFromSample(current: LevelsAdjustment, sample: LevelsSample): LevelsSampleResult {
  return setInputPoint(current, sample, 'inputWhite');
}

/**
 * Each colour channel's gamma is set so the three channels of the sample come out equal, at the
 * luminance (0.2126, 0.7152, 0.0722 on encoded values) the sample has under the current points with
 * every channel gamma at 1. Starting from gamma 1 is what keeps repeated picks from compounding.
 *
 * With `s` the sample's position between a channel's input points and `t` the gray's position in its
 * output range, the engine's `s ^ (1 / gamma) = t` gives `gamma = ln(s) / ln(t)`.
 */
export function setGrayPointFromSample(current: LevelsAdjustment, sample: LevelsSample): LevelsSampleResult {
  const before = normalizeLevelsAdjustment(current);
  const position = (channel: ColorChannel): number => {
    const own = before[channel];
    return (mapLevel(before.rgb, sample[channel]) - own.inputBlack) / (own.inputWhite - own.inputBlack);
  };
  if (COLOR_CHANNELS.some((channel) => position(channel) <= 0 || position(channel) >= 1)) {
    return { ok: false, reason: 'sample-clipped' };
  }

  const linear = (channel: ColorChannel): number => {
    const own = before[channel];
    return own.outputBlack + position(channel) * (own.outputWhite - own.outputBlack);
  };
  const gray = 0.2126 * linear('red') + 0.7152 * linear('green') + 0.0722 * linear('blue');

  const target = (channel: ColorChannel): number => {
    const own = before[channel];
    return (gray - own.outputBlack) / (own.outputWhite - own.outputBlack);
  };
  // Written as "not inside" so the NaN and infinities of a flat output range are refused too.
  if (COLOR_CHANNELS.some((channel) => !(target(channel) > 0 && target(channel) < 1))) {
    return { ok: false, reason: 'gray-unreachable' };
  }

  const levels = withColorChannels(before, (own, channel) => ({
    ...own,
    gamma: Math.log(position(channel)) / Math.log(target(channel)),
  }));
  const inRange = COLOR_CHANNELS.every(
    (channel) => levels[channel].gamma >= MIN_GAMMA && levels[channel].gamma <= MAX_GAMMA
  );
  return inRange ? { ok: true, levels } : { ok: false, reason: 'gamma-out-of-range' };
}
