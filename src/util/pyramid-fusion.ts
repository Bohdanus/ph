/**
 * Burt-Adelson Laplacian-pyramid fusion of N aligned layers (PEWORK-193 / PH-33-S06). Reference
 * implementation, no callers: nothing here is wired into a tool, store or worker.
 *
 * METHOD (Burt and Adelson 1983, "A multiresolution spline with application to image mosaics";
 * the exposure measures are Mertens, Kautz and Van Reeth 2007, "Exposure Fusion"). Every layer k
 * gets a per-pixel weight map W_k. The maps are normalised to sum to 1 across layers at each pixel.
 * The weights are decomposed into Gaussian pyramids, the layers into Laplacian pyramids, and the
 * output pyramid at level l is sum_k G(W_k)_l * L(I_k)_l, which is collapsed back to an image.
 * Blending band by band is what removes the seams a per-pixel weighted average leaves: coarse
 * bands are mixed over a wide transition, fine bands over a narrow one.
 *
 * WEIGHTS.
 *  - 'exposure': (contrast + floor)^wc * (saturation + floor)^ws * (wellExposedness + floor)^we with
 *    the Mertens definitions: |3x3 Laplacian of luma|, the standard deviation across R, G, B, and a
 *    Gaussian of each channel around 0.5. Inputs are assumed to be in [0, 1].
 *  - 'focus': local RMS of the 3x3 Laplacian of luma over a binomial window, raised to `exponent`.
 *    This is the focus-stack path with the sharpest layer winning softly; it is NOT the 3D contrast
 *    graph-cut (see docs/AUTO-ALIGN-BLEND.md).
 *
 * VALIDITY. A layer may carry a `valid` mask (as `warpFloatImage` in image-registration.ts
 * produces). Invalid pixels get weight exactly 0 and are filled with the layer's valid mean before
 * the pyramids are built, so their contents cannot leak into the output. Where no layer is valid the
 * output is 0 and `coverage` is 0.
 *
 * PYRAMID. REDUCE is the 5-tap binomial [1 4 6 4 1] / 16 followed by decimation by 2 (size
 * ceil(n / 2), coarse sample i sits on fine pixel 2i); EXPAND is its adjoint with gain 2 per axis,
 * so a constant stays constant. Edges replicate. The Laplacian is defined with the same EXPAND that
 * the collapse uses, so reconstruction is exact up to float rounding for any image size.
 *
 * KNOWN LIMITS. Pyramid blending still leaks a little across a weight discontinuity at the
 * coarsest levels (the usual Mertens halo when too many levels are used); `levels` is the control.
 * Float32 storage; weights and accumulators are not tiled, so memory is roughly
 * (N weight planes + 3 pyramid sets) of the image size. All arithmetic is deterministic.
 */

export interface Plane {
  readonly width: number;
  readonly height: number;
  readonly data: Float32Array;
}

/** Interleaved float image, nominal range [0, 1]. `valid` is 1 where the pixel carries data. */
export interface FloatImage {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly data: Float32Array;
  readonly valid?: Uint8Array;
}

export type FusionMode = 'exposure' | 'focus';

export interface ExposureWeightOptions {
  /** Exponent of the contrast measure. Default 1. 0 switches the measure off. */
  readonly contrast?: number;
  /** Exponent of the saturation measure. Default 1. 0 switches the measure off. */
  readonly saturation?: number;
  /** Exponent of the well-exposedness measure. Default 1. 0 switches the measure off. */
  readonly wellExposedness?: number;
  /** Standard deviation of the well-exposedness Gaussian around 0.5. Default 0.2. */
  readonly sigma?: number;
  /** Added to every measure and to the product, so flat regions average instead of dividing by 0. Default 1e-6. */
  readonly floor?: number;
}

export interface FocusWeightOptions {
  /** Binomial smoothing passes applied to the squared Laplacian. Default 2. */
  readonly window?: number;
  /** Exponent applied to the local RMS Laplacian. Larger is closer to winner-takes-all. Default 2. */
  readonly exponent?: number;
  /** Added to every weight so flat regions average instead of dividing by 0. Default 1e-6. */
  readonly floor?: number;
}

export interface FusionOptions {
  readonly mode: FusionMode;
  readonly exposure?: ExposureWeightOptions;
  readonly focus?: FocusWeightOptions;
  /** Pyramid levels. Default `autoPyramidLevels`. */
  readonly levels?: number;
  /** Clamp the output to this range. Default [0, 1]; `false` returns the raw collapse. */
  readonly clamp?: readonly [number, number] | false;
}

export interface BlendOptions {
  readonly levels?: number;
  readonly clamp?: readonly [number, number] | false;
}

export interface FusionResult {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly data: Float32Array;
  /** 1 where at least one layer had a valid pixel. */
  readonly coverage: Uint8Array;
  readonly levels: number;
}

const KERNEL: readonly number[] = [1 / 16, 4 / 16, 6 / 16, 4 / 16, 1 / 16];
const LUMA_RED = 0.2126;
const LUMA_GREEN = 0.7152;
const LUMA_BLUE = 0.0722;
const DEFAULT_WEIGHT_FLOOR = 1e-6;
const MIN_PYRAMID_SIDE = 4;
const MAX_AUTO_LEVELS = 8;

const clampIndex = (value: number, last: number): number => (value < 0 ? 0 : value > last ? last : value);

/** Number of pyramid levels whose coarsest level is still at least 4 pixels on the short side. */
export function autoPyramidLevels(width: number, height: number): number {
  const side = Math.max(1, Math.min(width, height));
  const levels = Math.floor(Math.log2(side / MIN_PYRAMID_SIDE)) + 1;
  return Math.min(MAX_AUTO_LEVELS, Math.max(1, levels));
}

/** 5-tap binomial blur then decimation by 2; output is ceil(n / 2) per axis. */
export function reducePlane(source: Plane): Plane {
  const width = Math.max(1, Math.ceil(source.width / 2));
  const height = Math.max(1, Math.ceil(source.height / 2));
  const lastX = source.width - 1;
  const lastY = source.height - 1;
  const horizontal = new Float32Array(width * source.height);
  for (let y = 0; y < source.height; y++) {
    const row = y * source.width;
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = -2; k <= 2; k++) sum += KERNEL[k + 2] * source.data[row + clampIndex(2 * x + k, lastX)];
      horizontal[y * width + x] = sum;
    }
  }
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = -2; k <= 2; k++) sum += KERNEL[k + 2] * horizontal[clampIndex(2 * y + k, lastY) * width + x];
      data[y * width + x] = sum;
    }
  }
  return { width, height, data };
}

/** Adjoint of `reducePlane` with gain 2 per axis, producing exactly `width` x `height`. */
export function expandPlane(source: Plane, width: number, height: number): Plane {
  const lastX = source.width - 1;
  const lastY = source.height - 1;
  const horizontal = new Float32Array(width * source.height);
  for (let y = 0; y < source.height; y++) {
    const row = y * source.width;
    for (let x = 0; x < width; x++) {
      const center = x >> 1;
      horizontal[y * width + x] =
        (x & 1) === 0
          ? (source.data[row + clampIndex(center - 1, lastX)] +
              6 * source.data[row + clampIndex(center, lastX)] +
              source.data[row + clampIndex(center + 1, lastX)]) /
            8
          : (source.data[row + clampIndex(center, lastX)] + source.data[row + clampIndex(center + 1, lastX)]) / 2;
    }
  }
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const center = y >> 1;
    const above = clampIndex(center - 1, lastY) * width;
    const here = clampIndex(center, lastY) * width;
    const below = clampIndex(center + 1, lastY) * width;
    const odd = (y & 1) === 1;
    for (let x = 0; x < width; x++) {
      data[y * width + x] = odd
        ? (horizontal[here + x] + horizontal[below + x]) / 2
        : (horizontal[above + x] + 6 * horizontal[here + x] + horizontal[below + x]) / 8;
    }
  }
  return { width, height, data };
}

export function buildGaussianPyramid(base: Plane, levels: number): Plane[] {
  const pyramid: Plane[] = [base];
  for (let level = 1; level < levels; level++) pyramid.push(reducePlane(pyramid[level - 1]));
  return pyramid;
}

/** Band-pass levels 0..n-2 followed by the Gaussian residual at n-1. */
export function buildLaplacianPyramid(base: Plane, levels: number): Plane[] {
  const gaussian = buildGaussianPyramid(base, levels);
  const last = gaussian.length - 1;
  const pyramid: Plane[] = [];
  for (let level = 0; level < last; level++) {
    const fine = gaussian[level];
    const up = expandPlane(gaussian[level + 1], fine.width, fine.height);
    // The expanded plane is private, so it can hold the band.
    const band = up.data.length === fine.data.length ? up.data : new Float32Array(fine.data.length);
    for (let i = 0; i < band.length; i++) band[i] = fine.data[i] - up.data[i];
    pyramid.push({ width: fine.width, height: fine.height, data: band });
  }
  pyramid.push(gaussian[last]);
  return pyramid;
}

export function collapseLaplacianPyramid(pyramid: readonly Plane[]): Plane {
  let current = pyramid[pyramid.length - 1];
  for (let level = pyramid.length - 2; level >= 0; level--) {
    const band = pyramid[level];
    const up = expandPlane(current, band.width, band.height);
    const data = up.data.length === band.data.length ? up.data : new Float32Array(band.data.length);
    for (let i = 0; i < data.length; i++) data[i] = band.data[i] + up.data[i];
    current = { width: band.width, height: band.height, data };
  }
  return current;
}

/** Luma (Rec. 709 weights) for 3 or more channels, the first channel otherwise. */
export function lumaPlane(image: FloatImage): Plane {
  const count = image.width * image.height;
  const data = new Float32Array(count);
  const channels = image.channels;
  if (channels >= 3) {
    for (let i = 0; i < count; i++) {
      const o = i * channels;
      data[i] = LUMA_RED * image.data[o] + LUMA_GREEN * image.data[o + 1] + LUMA_BLUE * image.data[o + 2];
    }
  } else {
    for (let i = 0; i < count; i++) data[i] = image.data[i * channels];
  }
  return { width: image.width, height: image.height, data };
}

/** 3x3 Laplacian [0 1 0; 1 -4 1; 0 1 0] with replicated edges. */
const laplacianResponse = (plane: Plane): Float32Array => {
  const { width, height, data } = plane;
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const up = clampIndex(y - 1, height - 1) * width;
    const here = y * width;
    const down = clampIndex(y + 1, height - 1) * width;
    for (let x = 0; x < width; x++) {
      const left = clampIndex(x - 1, width - 1);
      const right = clampIndex(x + 1, width - 1);
      out[here + x] = data[up + x] + data[down + x] + data[here + left] + data[here + right] - 4 * data[here + x];
    }
  }
  return out;
};

/** Same-size 5-tap binomial blur with replicated edges. */
const binomialSmooth = (plane: Plane): Plane => {
  const { width, height, data } = plane;
  const horizontal = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = -2; k <= 2; k++) sum += KERNEL[k + 2] * data[y * width + clampIndex(x + k, width - 1)];
      horizontal[y * width + x] = sum;
    }
  }
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = -2; k <= 2; k++) sum += KERNEL[k + 2] * horizontal[clampIndex(y + k, height - 1) * width + x];
      out[y * width + x] = sum;
    }
  }
  return { width, height, data: out };
};

function assertImage(image: FloatImage, label: string): void {
  if (!Number.isInteger(image.width) || !Number.isInteger(image.height) || image.width < 1 || image.height < 1) {
    throw new RangeError(`${label}: width and height must be positive integers`);
  }
  if (!Number.isInteger(image.channels) || image.channels < 1) {
    throw new RangeError(`${label}: channels must be a positive integer`);
  }
  if (image.data.length !== image.width * image.height * image.channels) {
    throw new RangeError(`${label}: data length must be width * height * channels`);
  }
  if (image.valid && image.valid.length !== image.width * image.height) {
    throw new RangeError(`${label}: valid mask length must be width * height`);
  }
}

function assertLayers(layers: readonly FloatImage[]): void {
  if (layers.length === 0) throw new RangeError('fuseLayers: at least one layer is required');
  layers.forEach((layer, index) => assertImage(layer, `layer ${index}`));
  const first = layers[0];
  for (let index = 1; index < layers.length; index++) {
    const layer = layers[index];
    if (layer.width !== first.width || layer.height !== first.height || layer.channels !== first.channels) {
      throw new RangeError(`fuseLayers: layer ${index} size or channel count differs from layer 0`);
    }
  }
}

/** Copy of `image` whose invalid pixels hold the valid-pixel mean per channel. */
function fillInvalid(image: FloatImage): FloatImage {
  const { valid } = image;
  if (!valid) return image;
  const count = image.width * image.height;
  const channels = image.channels;
  const mean = new Float64Array(channels);
  let validCount = 0;
  for (let i = 0; i < count; i++) {
    if (valid[i] === 0) continue;
    validCount++;
    for (let c = 0; c < channels; c++) mean[c] += image.data[i * channels + c];
  }
  if (validCount === count) return image;
  const data = new Float32Array(image.data);
  for (let i = 0; i < count; i++) {
    if (valid[i] !== 0) continue;
    for (let c = 0; c < channels; c++) data[i * channels + c] = validCount > 0 ? mean[c] / validCount : 0;
  }
  return { width: image.width, height: image.height, channels, data, valid };
}

const finiteOr = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) ? value : fallback;

/** Mertens exposure weights for one layer (invalid pixels are zeroed by the caller's mask). */
export function exposureWeights(layer: FloatImage, options: ExposureWeightOptions = {}): Float32Array {
  assertImage(layer, 'exposureWeights');
  const contrastPower = Math.max(0, finiteOr(options.contrast, 1));
  const saturationPower = Math.max(0, finiteOr(options.saturation, 1));
  const exposurePower = Math.max(0, finiteOr(options.wellExposedness, 1));
  const sigma = Math.max(1e-6, finiteOr(options.sigma, 0.2));
  const floor = Math.max(0, finiteOr(options.floor, DEFAULT_WEIGHT_FLOOR));
  const source = fillInvalid(layer);
  const count = source.width * source.height;
  const channels = source.channels;
  const contrast = laplacianResponse(lumaPlane(source));
  const weights = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    let mean = 0;
    let wellExposed = 1;
    for (let c = 0; c < channels; c++) {
      const value = source.data[i * channels + c];
      mean += value;
      wellExposed *= Math.exp(-((value - 0.5) * (value - 0.5)) / (2 * sigma * sigma));
    }
    mean /= channels;
    let variance = 0;
    for (let c = 0; c < channels; c++) {
      const delta = source.data[i * channels + c] - mean;
      variance += delta * delta;
    }
    const saturation = channels > 1 ? Math.sqrt(variance / channels) : 1;
    weights[i] =
      (Math.abs(contrast[i]) + floor) ** contrastPower *
        (saturation + floor) ** saturationPower *
        (wellExposed + floor) ** exposurePower +
      floor;
  }
  return weights;
}

/** Local-focus weights for one layer: smoothed Laplacian energy, so the sharper layer weighs more. */
export function focusWeights(layer: FloatImage, options: FocusWeightOptions = {}): Float32Array {
  assertImage(layer, 'focusWeights');
  const passes = Math.max(0, Math.floor(finiteOr(options.window, 2)));
  const exponent = Math.max(0, finiteOr(options.exponent, 2));
  const floor = Math.max(0, finiteOr(options.floor, DEFAULT_WEIGHT_FLOOR));
  const source = fillInvalid(layer);
  const response = laplacianResponse(lumaPlane(source));
  for (let i = 0; i < response.length; i++) response[i] *= response[i];
  let energy: Plane = { width: source.width, height: source.height, data: response };
  for (let pass = 0; pass < passes; pass++) energy = binomialSmooth(energy);
  const weights = new Float32Array(response.length);
  for (let i = 0; i < weights.length; i++) weights[i] = Math.sqrt(Math.max(0, energy.data[i])) ** exponent + floor;
  return weights;
}

/**
 * Zero the weights of invalid pixels and normalise to sum 1 across layers per pixel. Returns the
 * coverage mask (0 where every layer is invalid there). Works in place on `weights`.
 */
function normaliseWeights(layers: readonly FloatImage[], weights: readonly Float32Array[]): Uint8Array {
  const count = layers[0].width * layers[0].height;
  const coverage = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    let sum = 0;
    for (let k = 0; k < layers.length; k++) {
      const valid = layers[k].valid;
      if (valid && valid[i] === 0) weights[k][i] = 0;
      const value = weights[k][i];
      if (!(value > 0) || !Number.isFinite(value)) weights[k][i] = 0;
      sum += weights[k][i];
    }
    if (sum > 0) {
      coverage[i] = 1;
      for (let k = 0; k < layers.length; k++) weights[k][i] /= sum;
    }
  }
  return coverage;
}

const channelPlane = (image: FloatImage, channel: number): Plane => {
  const count = image.width * image.height;
  const data = new Float32Array(count);
  for (let i = 0; i < count; i++) data[i] = image.data[i * image.channels + channel];
  return { width: image.width, height: image.height, data };
};

/**
 * The pyramid core: blend `layers` with caller-supplied per-pixel `weights` (any non-negative
 * scale; they are normalised here, and zeroed where a layer is invalid). Throws RangeError on
 * malformed input, which is a caller bug rather than an image-quality outcome.
 */
export function blendWithWeights(
  layers: readonly FloatImage[],
  weights: readonly Float32Array[],
  options: BlendOptions = {}
): FusionResult {
  assertLayers(layers);
  if (weights.length !== layers.length) throw new RangeError('blendWithWeights: one weight map per layer is required');
  const { width, height, channels } = layers[0];
  const count = width * height;
  weights.forEach((map, index) => {
    if (map.length !== count) throw new RangeError(`blendWithWeights: weight map ${index} must be width * height`);
  });
  const levels = Math.max(1, Math.floor(finiteOr(options.levels, autoPyramidLevels(width, height))));
  const normalised = weights.map((map) => new Float32Array(map));
  const coverage = normaliseWeights(layers, normalised);

  // Only the level sizes are needed here, so no pixels are made to learn them.
  const sizes = [{ width, height }];
  for (let level = 1; level < levels; level++) {
    const above = sizes[level - 1];
    sizes.push({
      width: Math.max(1, Math.ceil(above.width / 2)),
      height: Math.max(1, Math.ceil(above.height / 2)),
    });
  }
  const accumulated: Float32Array[][] = [];
  for (let c = 0; c < channels; c++) {
    accumulated.push(sizes.map((level) => new Float32Array(level.width * level.height)));
  }
  const weightSum = sizes.map((level) => new Float32Array(level.width * level.height));

  for (let k = 0; k < layers.length; k++) {
    const layer = fillInvalid(layers[k]);
    const weightPyramid = buildGaussianPyramid({ width, height, data: normalised[k] }, levels);
    for (let level = 0; level < levels; level++) {
      const sum = weightSum[level];
      const gaussianWeight = weightPyramid[level].data;
      for (let i = 0; i < sum.length; i++) sum[i] += gaussianWeight[i];
    }
    for (let c = 0; c < channels; c++) {
      const bands = buildLaplacianPyramid(channelPlane(layer, c), levels);
      for (let level = 0; level < levels; level++) {
        const target = accumulated[c][level];
        const gaussianWeight = weightPyramid[level].data;
        const band = bands[level].data;
        for (let i = 0; i < target.length; i++) target[i] += gaussianWeight[i] * band[i];
      }
    }
  }

  const output = new Float32Array(count * channels);
  const clamp = options.clamp === undefined ? ([0, 1] as const) : options.clamp;
  for (let c = 0; c < channels; c++) {
    const pyramid = sizes.map((level, index) => {
      const sum = weightSum[index];
      const data = accumulated[c][index];
      for (let i = 0; i < data.length; i++) data[i] = sum[i] > 1e-6 ? data[i] / sum[i] : 0;
      return { width: level.width, height: level.height, data };
    });
    const collapsed = collapseLaplacianPyramid(pyramid).data;
    for (let i = 0; i < count; i++) {
      if (coverage[i] === 0) continue;
      const value = collapsed[i];
      output[i * channels + c] = clamp === false ? value : Math.min(clamp[1], Math.max(clamp[0], value));
    }
  }
  return { width, height, channels, data: output, coverage, levels };
}

/** Fuse aligned layers with the exposure or focus weight measure and the Laplacian pyramid. */
export function fuseLayers(layers: readonly FloatImage[], options: FusionOptions): FusionResult {
  assertLayers(layers);
  const weights = layers.map((layer) =>
    options.mode === 'exposure' ? exposureWeights(layer, options.exposure) : focusWeights(layer, options.focus)
  );
  return blendWithWeights(layers, weights, { levels: options.levels, clamp: options.clamp });
}
