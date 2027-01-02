/**
 * Pre-matrix guided highlight reconstruction: a CPU reference for the Develop graph (spec §3.3).
 *
 * Multiplying a clipped sensor pixel (1, 1, 1) by white-balance gains (for example 2.2, 1.0, 1.7) leaves
 * green at 1.0 while red and blue reach 2.2 and 1.7, which renders as a magenta cast. This reconstructs
 * the clipped channel from the unclipped ones, in camera space and before the colour matrix, using
 * chrominance ratios diffused in from neighbouring unclipped pixels.
 *
 * Deliberate departures from the spec text, each covered by a test:
 * - The spec diffuses the ratios with four Red-Black Laplace sweeps. Four sweeps move information a few
 *   pixels, so the core of a large clipped island keeps its initial value. A push-pull (mip pyramid) fill
 *   reaches any island in log2(size) levels.
 * - The spec raises every channel with max(c, estimate). That also raises unclipped channels whose own
 *   ratio differs from the diffused one, shifting the hue of legitimately saturated pixels, and it switches
 *   on abruptly at N_clip = 0. Here a channel moves only in proportion to its own clip weight, so an
 *   unclipped channel is returned exactly as measured.
 * - For a fully blown pixel the spec keeps the magenta pixel's luminance and removes its chroma in Oklab.
 *   That lowers the luminance of the brightest pixels below that of their reconstructed surroundings.
 *   The default here blends to a neutral at the highest clip level instead; the Oklab variant is kept as
 *   an option so the two can be compared.
 *
 * No host dependencies and no demosaic: input is demosaiced sensor RGB normalised so 1.0 is the clip level.
 */

import { ap1ToOklab, mat3Apply, oklabToAp1, type Mat3, type Vec3 } from './develop-color.ts';

export type RgbImage = Readonly<{ width: number; height: number; data: Float32Array }>;

export const CLIP_SMOOTHSTEP_START = 0.94;
export const CLIP_SMOOTHSTEP_END = 0.995;
export const BLOWOUT_START = 2.2;
export const BLOWOUT_END = 2.95;

const LOG_EPSILON = 1e-4;
/**
 * Chroma ratios from near-black pixels are mostly noise: log(0.05 / 1e-4) is a huge ratio from
 * nothing. A pixel's say in the fill rises from 0 at 0.5% of clip to full at 2% of clip on its
 * darkest sensor channel.
 */
export const RATIO_NOISE_FLOOR_START = 0.005;
export const RATIO_NOISE_FLOOR_END = 0.02;
const LUMINANCE_WEIGHT_EPSILON = 1e-5;
const MIN_LOG_INPUT = 1e-6;

export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) {
    return x < edge0 ? 0 : 1;
  }
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function assertStrength(strength: number): void {
  if (!(strength >= 0 && strength <= 1)) {
    throw new RangeError('Highlight recovery strength must be within [0, 1]');
  }
}

function assertImage(image: RgbImage, name: string): void {
  if (!Number.isInteger(image.width) || !Number.isInteger(image.height) || image.width < 1 || image.height < 1) {
    throw new RangeError(`${name} needs positive integer dimensions`);
  }
  if (image.data.length !== image.width * image.height * 3) {
    throw new RangeError(`${name} data length ${image.data.length} does not match ${image.width}x${image.height}x3`);
  }
}

// ---------------------------------------------------------------------------------------------------
// Push-pull fill
// ---------------------------------------------------------------------------------------------------

type PullLevel = { width: number; height: number; value: Float32Array; confidence: Float32Array };

function pullLevel(fine: PullLevel, channels: number): PullLevel {
  const width = Math.ceil(fine.width / 2);
  const height = Math.ceil(fine.height / 2);
  const value = new Float32Array(width * height * channels);
  const confidence = new Float32Array(width * height);
  const sum = new Float64Array(channels);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      sum.fill(0);
      let total = 0;
      for (let dy = 0; dy < 2; dy += 1) {
        const fy = 2 * y + dy;
        if (fy >= fine.height) continue;
        for (let dx = 0; dx < 2; dx += 1) {
          const fx = 2 * x + dx;
          if (fx >= fine.width) continue;
          const index = fy * fine.width + fx;
          const c = fine.confidence[index];
          total += c;
          for (let k = 0; k < channels; k += 1) {
            sum[k] += c * fine.value[index * channels + k];
          }
        }
      }
      const out = y * width + x;
      confidence[out] = Math.min(1, total);
      if (total > 1e-9) {
        for (let k = 0; k < channels; k += 1) {
          value[out * channels + k] = sum[k] / total;
        }
      }
    }
  }
  return { width, height, value, confidence };
}

function sampleBilinear(
  source: Float32Array,
  width: number,
  height: number,
  channels: number,
  fx: number,
  fy: number,
  channel: number
): number {
  const x = Math.min(width - 1, Math.max(0, fx));
  const y = Math.min(height - 1, Math.max(0, fy));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const tx = x - x0;
  const ty = y - y0;
  const at = (px: number, py: number): number => source[(py * width + px) * channels + channel];
  return (1 - ty) * ((1 - tx) * at(x0, y0) + tx * at(x1, y0)) + ty * ((1 - tx) * at(x0, y1) + tx * at(x1, y1));
}

/**
 * Fills low-confidence pixels from high-confidence ones by pulling a confidence-weighted pyramid and pushing
 * it back down. A pixel with confidence 1 keeps its own value; confidence 0 takes the coarser estimate.
 * With no confidence anywhere the result is zero.
 */
export function pullPushFill(
  values: Float32Array,
  confidence: Float32Array,
  width: number,
  height: number,
  channels: number
): Float32Array {
  if (values.length !== width * height * channels || confidence.length !== width * height) {
    throw new RangeError('pullPushFill buffers do not match the given dimensions');
  }
  // One non-finite sample would otherwise poison every coarser level, and so every filled pixel in the image.
  // A sample with a non-finite value or confidence counts as confidence 0; confidence is clamped to [0, 1].
  const cleanValues = new Float32Array(values.length);
  const cleanConfidence = new Float32Array(confidence.length);
  for (let i = 0; i < cleanConfidence.length; i += 1) {
    let finite = Number.isFinite(confidence[i]);
    for (let k = 0; k < channels && finite; k += 1) {
      finite = Number.isFinite(values[i * channels + k]);
    }
    if (finite) {
      cleanConfidence[i] = Math.min(1, Math.max(0, confidence[i]));
      for (let k = 0; k < channels; k += 1) {
        cleanValues[i * channels + k] = values[i * channels + k];
      }
    }
  }
  const levels: PullLevel[] = [{ width, height, value: cleanValues, confidence: cleanConfidence }];
  while (levels[levels.length - 1].width > 1 || levels[levels.length - 1].height > 1) {
    levels.push(pullLevel(levels[levels.length - 1], channels));
  }

  // All pyramid levels own their buffers. Only reuse them when the loops cover every element;
  // malformed dimensions retain the legacy zero-initialized push outputs.
  const canReuse = [width, height, channels].every((n) => Number.isInteger(n) && n > 0);
  let result = canReuse ? levels[levels.length - 1].value : levels[levels.length - 1].value.slice();
  if (levels.length === 1) {
    // A single pixel never goes through a pull step, so apply its confidence here: no confidence, no value.
    for (let k = 0; k < channels; k += 1) {
      result[k] = cleanConfidence[0] > 1e-9 ? result[k] : 0;
    }
  }
  for (let level = levels.length - 2; level >= 0; level -= 1) {
    const fine = levels[level];
    const coarse = levels[level + 1];
    const next = canReuse ? fine.value : new Float32Array(fine.width * fine.height * channels);
    for (let y = 0; y < fine.height; y += 1) {
      for (let x = 0; x < fine.width; x += 1) {
        const index = y * fine.width + x;
        const c = fine.confidence[index];
        for (let k = 0; k < channels; k += 1) {
          const up = sampleBilinear(
            result,
            coarse.width,
            coarse.height,
            channels,
            (x + 0.5) / 2 - 0.5,
            (y + 0.5) / 2 - 0.5,
            k
          );
          next[index * channels + k] = c * fine.value[index * channels + k] + (1 - c) * up;
        }
      }
    }
    result = next;
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------
// Reconstruction
// ---------------------------------------------------------------------------------------------------

export type HighlightRecoveryOptions = Readonly<{
  /** White-balance gains applied to sensor RGB, for example (2.2, 1, 1.7). */
  gains: Vec3;
  /** 0 returns the plain white-balanced image, 1 the full reconstruction. Defaults to 1. */
  strength?: number;
}>;

export type HighlightRecoveryResult = Readonly<{
  /** White-balanced camera RGB with clipped channels reconstructed. May exceed 1. */
  camera: RgbImage;
  /** Per-pixel clip count N_clip in [0, 3]. */
  clipCount: Float32Array;
}>;

function validateOptions(options: HighlightRecoveryOptions): number {
  for (const gain of options.gains) {
    if (!(gain > 0) || !Number.isFinite(gain)) {
      throw new RangeError('White-balance gains must be positive and finite');
    }
  }
  const strength = options.strength ?? 1;
  assertStrength(strength);
  return strength;
}

/**
 * Steps 1 and 2 of the spec: detect per-channel clipping on the pre-white-balance sensor values and rebuild
 * clipped channels in white-balanced camera space from the unclipped ones.
 */
export function recoverHighlightsCamera(sensor: RgbImage, options: HighlightRecoveryOptions): HighlightRecoveryResult {
  assertImage(sensor, 'sensor image');
  const strength = validateOptions(options);
  const [gainR, gainG, gainB] = options.gains;
  const { width, height } = sensor;
  const pixels = width * height;

  const camera = new Float32Array(pixels * 3);
  const chi = new Float32Array(pixels * 3);
  const clipCount = new Float32Array(pixels);
  const ratios = new Float32Array(pixels * 2);
  const validity = new Float32Array(pixels);

  for (let i = 0; i < pixels; i += 1) {
    const r = gainR * sensor.data[i * 3];
    const g = gainG * sensor.data[i * 3 + 1];
    const b = gainB * sensor.data[i * 3 + 2];
    camera[i * 3] = r;
    camera[i * 3 + 1] = g;
    camera[i * 3 + 2] = b;
    if (!(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b))) {
      // A dead or corrupt sample passes through untouched, counts as unclipped, and feeds nothing to its neighbours.
      continue;
    }
    const chiR = smoothstep(CLIP_SMOOTHSTEP_START, CLIP_SMOOTHSTEP_END, sensor.data[i * 3]);
    const chiG = smoothstep(CLIP_SMOOTHSTEP_START, CLIP_SMOOTHSTEP_END, sensor.data[i * 3 + 1]);
    const chiB = smoothstep(CLIP_SMOOTHSTEP_START, CLIP_SMOOTHSTEP_END, sensor.data[i * 3 + 2]);
    chi[i * 3] = chiR;
    chi[i * 3 + 1] = chiG;
    chi[i * 3 + 2] = chiB;
    clipCount[i] = chiR + chiG + chiB;
    // Values a little below zero are normal after black-level subtraction. They clamp to 0 for the
    // chroma ratio, so the log stays finite (non-finite pixels were skipped above).
    const darkest = Math.min(sensor.data[i * 3], sensor.data[i * 3 + 1], sensor.data[i * 3 + 2]);
    const signal = smoothstep(RATIO_NOISE_FLOOR_START, RATIO_NOISE_FLOOR_END, darkest);
    validity[i] = (1 - chiR) * (1 - chiG) * (1 - chiB) * signal;
    ratios[i * 2] = Math.log((Math.max(r, 0) + LOG_EPSILON) / (Math.max(g, 0) + LOG_EPSILON));
    ratios[i * 2 + 1] = Math.log((Math.max(b, 0) + LOG_EPSILON) / (Math.max(g, 0) + LOG_EPSILON));
  }

  const filled = pullPushFill(ratios, validity, width, height, 2);
  // Ratios are complete and each reconstruction reads its entire pixel before writing it.
  const out = camera;
  for (let i = 0; i < pixels; i += 1) {
    const r = camera[i * 3];
    const g = camera[i * 3 + 1];
    const b = camera[i * 3 + 2];
    const chiR = chi[i * 3];
    const chiG = chi[i * 3 + 1];
    const chiB = chi[i * 3 + 2];
    // A non-finite pixel is returned exactly as measured: recovery would only spread the bad value
    // into its finite channels.
    if ((chiR === 0 && chiG === 0 && chiB === 0) || !(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b))) {
      out[i * 3] = r;
      out[i * 3 + 1] = g;
      out[i * 3 + 2] = b;
      continue;
    }
    const rhoR = filled[i * 2];
    const rhoB = filled[i * 2 + 1];
    const wR = 1 - chiR;
    const wG = 1 - chiG;
    const wB = 1 - chiB;
    const logLuminance =
      (wR * (Math.log(Math.max(r, MIN_LOG_INPUT)) - rhoR) +
        wG * Math.log(Math.max(g, MIN_LOG_INPUT)) +
        wB * (Math.log(Math.max(b, MIN_LOG_INPUT)) - rhoB)) /
      (wR + wG + wB + LUMINANCE_WEIGHT_EPSILON);
    const estimateR = Math.exp(logLuminance + rhoR);
    const estimateG = Math.exp(logLuminance);
    const estimateB = Math.exp(logLuminance + rhoB);
    // A channel moves only as far as it is clipped, so an unclipped channel is returned as measured.
    const recoveredR = r + chiR * Math.max(0, estimateR - r);
    const recoveredG = g + chiG * Math.max(0, estimateG - g);
    const recoveredB = b + chiB * Math.max(0, estimateB - b);
    out[i * 3] = r + strength * (recoveredR - r);
    out[i * 3 + 1] = g + strength * (recoveredG - g);
    out[i * 3 + 2] = b + strength * (recoveredB - b);
  }
  return { camera: { width, height, data: out }, clipCount };
}

/**
 * Step 3, neutral variant: as all three channels clip, blend the pixel to a neutral at its highest channel
 * value. The highest channel is the highest clip level in white-balanced space, so the blown core meets its
 * reconstructed surroundings without a luminance step. Operates on white-balanced camera RGB.
 */
export function blowoutToNeutral(camera: RgbImage, clipCount: Float32Array, strength = 1): RgbImage {
  assertStrength(strength);
  assertImage(camera, 'camera image');
  if (clipCount.length !== camera.width * camera.height) {
    throw new RangeError('clipCount does not match the image');
  }
  const out = new Float32Array(camera.data.length);
  for (let i = 0; i < clipCount.length; i += 1) {
    const r = camera.data[i * 3];
    const g = camera.data[i * 3 + 1];
    const b = camera.data[i * 3 + 2];
    const blend = strength * smoothstep(BLOWOUT_START, BLOWOUT_END, clipCount[i]);
    const peak = Math.max(r, g, b);
    if (
      !(Number.isFinite(peak) && Number.isFinite(blend)) ||
      !(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b))
    ) {
      // Leave a non-finite pixel as it is; Infinity - Infinity would turn its finite channels into NaN.
      out[i * 3] = r;
      out[i * 3 + 1] = g;
      out[i * 3 + 2] = b;
      continue;
    }
    out[i * 3] = r + blend * (peak - r);
    out[i * 3 + 1] = g + blend * (peak - g);
    out[i * 3 + 2] = b + blend * (peak - b);
  }
  return { width: camera.width, height: camera.height, data: out };
}

export function cameraToAp1Image(camera: RgbImage, wbToAp1: Mat3): RgbImage {
  assertImage(camera, 'camera image');
  const out = new Float32Array(camera.data.length);
  for (let i = 0; i < camera.width * camera.height; i += 1) {
    const [r, g, b] = mat3Apply(wbToAp1, [camera.data[i * 3], camera.data[i * 3 + 1], camera.data[i * 3 + 2]]);
    out[i * 3] = r;
    out[i * 3 + 1] = g;
    out[i * 3 + 2] = b;
  }
  return { width: camera.width, height: camera.height, data: out };
}

/**
 * Step 3 exactly as the spec words it: scale Oklab chroma by 1 - smoothstep(2.2, 2.95, N_clip), keeping
 * lightness. Operates on linear ACEScg.
 */
export function attenuateChromaOklab(ap1: RgbImage, clipCount: Float32Array, strength = 1): RgbImage {
  assertStrength(strength);
  assertImage(ap1, 'ACEScg image');
  if (clipCount.length !== ap1.width * ap1.height) {
    throw new RangeError('clipCount does not match the image');
  }
  const out = new Float32Array(ap1.data.length);
  for (let i = 0; i < clipCount.length; i += 1) {
    const rgb: Vec3 = [ap1.data[i * 3], ap1.data[i * 3 + 1], ap1.data[i * 3 + 2]];
    const keep = 1 - strength * smoothstep(BLOWOUT_START, BLOWOUT_END, clipCount[i]);
    if (keep === 1) {
      out[i * 3] = rgb[0];
      out[i * 3 + 1] = rgb[1];
      out[i * 3 + 2] = rgb[2];
      continue;
    }
    const lab = ap1ToOklab(rgb);
    const [r, g, b] = oklabToAp1({ l: lab.l, a: lab.a * keep, b: lab.b * keep });
    out[i * 3] = r;
    out[i * 3 + 1] = g;
    out[i * 3 + 2] = b;
  }
  return { width: ap1.width, height: ap1.height, data: out };
}

export type DevelopHighlightsOptions = HighlightRecoveryOptions &
  Readonly<{
    /** Applies to white-balanced camera RGB, from buildCameraToAp1. */
    wbToAp1: Mat3;
    /** Step 3 treatment of fully blown pixels. Defaults to 'neutral'. */
    blowout?: 'neutral' | 'oklab';
  }>;

export type DevelopHighlightsResult = Readonly<{ ap1: RgbImage; clipCount: Float32Array }>;

/** Sensor RGB to linear ACEScg with magenta-free highlights: recovery, blowout handling, colour matrix. */
export function developHighlightsToAp1(sensor: RgbImage, options: DevelopHighlightsOptions): DevelopHighlightsResult {
  const strength = validateOptions(options);
  const { camera, clipCount } = recoverHighlightsCamera(sensor, options);
  if ((options.blowout ?? 'neutral') === 'oklab') {
    return { ap1: attenuateChromaOklab(cameraToAp1Image(camera, options.wbToAp1), clipCount, strength), clipCount };
  }
  return { ap1: cameraToAp1Image(blowoutToNeutral(camera, clipCount, strength), options.wbToAp1), clipCount };
}
