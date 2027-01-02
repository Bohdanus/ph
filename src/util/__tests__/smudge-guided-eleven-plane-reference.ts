// Frozen pre-PEWORK-2157 eleven-plane implementation, blob 5b2d86ef69f9d62414a95ece46244d93c3eb6251.
// This test oracle must not share the production plane-lifetime implementation.
/**
 * Edge-aware low/high frequency split for "Preserve Texture" smudging.
 *
 * Smudging the full image drags grain, pores and brush bristle along with the colour and
 * destroys them. Splitting first, smudging only the LOW band and adding the original HIGH band
 * back keeps the surface texture in place while the tone moves. A Gaussian split would put a
 * bright halo on every strong edge (the blur crosses it, so the "detail" there is the edge
 * itself); a guided filter (He, Sun, Tang 2013) with the luminance as its own guide follows
 * edges instead, so the high band holds texture and not structure.
 *
 * All box means are exact O(1)-per-pixel running sums with border-normalised counts, so cost
 * does not grow with the radius. Sums run in Float64: a 4k-wide prefix sum of float32 values
 * loses about two digits and that shows up as faint banding in flat areas.
 */

export type GuidedSplitOptions = {
  /** Box radius in px of EACH of the two cascaded box means. */
  radius: number;
  /** Regularisation. Larger smooths low-contrast edges more. Linear-light units, squared. */
  epsilon?: number;
  /** The high band is clamped to `+-detailClamp` so one fireflies pixel cannot dominate. */
  detailClamp?: number;
  /**
   * Split the alpha plane like the colour planes (default). When false the low band carries the
   * original alpha untouched and the high band's alpha is exactly 0, so a caller that keeps alpha
   * fixed cannot have it moved by the add-back.
   */
  splitAlpha?: boolean;
};

export type GuidedSplit = {
  /** Low band, same layout as the input. */
  low: Float32Array;
  /** `clamp(input - filtered, +-detailClamp)`, same layout. `low + high` reproduces the input exactly. */
  high: Float32Array;
};

/** Spec defaults: regularisation 0.004 in linear luminance, detail clamp 0.12. */
export const DEFAULT_GUIDED_EPSILON = 0.004;
export const DEFAULT_DETAIL_CLAMP = 0.12;

/**
 * Pixels of surrounding context a region needs so that the split is exact inside it.
 *
 * Two box means are cascaded (the filter coefficients are themselves box-averaged), so the
 * support is TWICE the box radius. The spec's `ceil(3 sigma)` apron is one radius short of
 * that for `radius = ceil(2 sigma)`; using the true support is what keeps a tile or region
 * edge from changing the result.
 */
export const guidedApron = (radius: number): number => 2 * Math.max(1, Math.ceil(radius)) + 1;

/** Linear-light luminance of a premultiplied RGB triple. */
const luminance = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/**
 * Border-normalised box mean of one plane, in place of `output`.
 * `scratch` must hold `max(width, height) + 1` doubles.
 */
const boxMean = (
  input: Float32Array,
  width: number,
  height: number,
  radius: number,
  output: Float32Array,
  intermediate: Float32Array,
  scratch: Float64Array
): void => {
  for (let y = 0; y < height; y++) {
    const row = y * width;
    scratch[0] = 0;
    for (let x = 0; x < width; x++) scratch[x + 1] = scratch[x] + input[row + x];
    for (let x = 0; x < width; x++) {
      const left = Math.max(0, x - radius);
      const right = Math.min(width - 1, x + radius);
      intermediate[row + x] = (scratch[right + 1] - scratch[left]) / (right - left + 1);
    }
  }

  for (let x = 0; x < width; x++) {
    scratch[0] = 0;
    for (let y = 0; y < height; y++) scratch[y + 1] = scratch[y] + intermediate[y * width + x];
    for (let y = 0; y < height; y++) {
      const top = Math.max(0, y - radius);
      const bottom = Math.min(height - 1, y + radius);
      output[y * width + x] = (scratch[bottom + 1] - scratch[top]) / (bottom - top + 1);
    }
  }
};

/**
 * Split a premultiplied RGBA float raster into a low band and a clamped high band.
 * The luminance of the premultiplied colour is the guide; every channel, alpha included, is
 * filtered with the same coefficients so colour and coverage edges stay registered.
 */
export const splitLowHigh = (
  data: Float32Array,
  width: number,
  height: number,
  options: GuidedSplitOptions
): GuidedSplit => {
  const radius = Math.max(1, Math.round(options.radius));
  const epsilon = options.epsilon !== undefined && options.epsilon > 0 ? options.epsilon : DEFAULT_GUIDED_EPSILON;
  const detailClamp =
    options.detailClamp !== undefined && options.detailClamp > 0 ? options.detailClamp : DEFAULT_DETAIL_CLAMP;
  const splitAlpha = options.splitAlpha !== false;
  const pixelCount = width * height;

  const guide = new Float32Array(pixelCount);
  for (let pixel = 0; pixel < pixelCount; pixel++) {
    guide[pixel] = luminance(data[pixel * 4], data[pixel * 4 + 1], data[pixel * 4 + 2]);
  }

  const scratch = new Float64Array(Math.max(width, height) + 1);
  const intermediate = new Float32Array(pixelCount);
  const meanGuide = new Float32Array(pixelCount);
  const variance = new Float32Array(pixelCount);
  const product = new Float32Array(pixelCount);
  const channel = new Float32Array(pixelCount);
  const meanChannel = new Float32Array(pixelCount);
  const coefficientA = new Float32Array(pixelCount);
  const coefficientB = new Float32Array(pixelCount);
  const meanA = new Float32Array(pixelCount);
  const meanB = new Float32Array(pixelCount);

  boxMean(guide, width, height, radius, meanGuide, intermediate, scratch);
  for (let pixel = 0; pixel < pixelCount; pixel++) product[pixel] = guide[pixel] * guide[pixel];
  boxMean(product, width, height, radius, variance, intermediate, scratch);
  for (let pixel = 0; pixel < pixelCount; pixel++) {
    // Cancellation can leave a tiny negative variance; it must never reach the divisor.
    variance[pixel] = Math.max(0, variance[pixel] - meanGuide[pixel] * meanGuide[pixel]);
  }

  const low = new Float32Array(data.length);
  const high = new Float32Array(data.length);

  for (let component = 0; component < 4; component++) {
    if (component === 3 && !splitAlpha) {
      for (let pixel = 0; pixel < pixelCount; pixel++) low[pixel * 4 + 3] = data[pixel * 4 + 3];
      continue;
    }
    for (let pixel = 0; pixel < pixelCount; pixel++) {
      channel[pixel] = data[pixel * 4 + component];
      product[pixel] = guide[pixel] * channel[pixel];
    }
    boxMean(channel, width, height, radius, meanChannel, intermediate, scratch);
    boxMean(product, width, height, radius, coefficientA, intermediate, scratch);

    for (let pixel = 0; pixel < pixelCount; pixel++) {
      const covariance = coefficientA[pixel] - meanGuide[pixel] * meanChannel[pixel];
      const a = covariance / (variance[pixel] + epsilon);
      coefficientA[pixel] = a;
      coefficientB[pixel] = meanChannel[pixel] - a * meanGuide[pixel];
    }
    boxMean(coefficientA, width, height, radius, meanA, intermediate, scratch);
    boxMean(coefficientB, width, height, radius, meanB, intermediate, scratch);

    for (let pixel = 0; pixel < pixelCount; pixel++) {
      const filtered = meanA[pixel] * guide[pixel] + meanB[pixel];
      const detail = channel[pixel] - filtered;
      const clamped = Math.max(-detailClamp, Math.min(detailClamp, detail));
      low[pixel * 4 + component] = channel[pixel] - clamped;
      high[pixel * 4 + component] = clamped;
    }
  }

  return { low, high };
};
