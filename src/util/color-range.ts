/**
 * Color Range and Wand reference (PEWORK-129, PH-35-S03): the CPU definition of "which pixels match these colours",
 * with an explicit metric, several samples, a fuzziness ramp, and connected components that can be labelled tile by
 * tile and still agree with a whole-image labelling. Pure functions and one small state machine; nothing imports it
 * yet and the existing Wand (`magicWand.ts`, `flood-fill.ts`) is untouched. See docs/briefs/color-range.md.
 *
 * WHY A SEPARATE MODULE. The Wand's colour rule is a published behaviour of saved documents: the plain Euclidean
 * distance over unpremultiplied RGBA, a tolerance that is a share of the largest such distance, a hard edge and
 * four-neighbour growth. Changing any of that silently changes old selections. So the legacy rule is one named metric
 * here (`rgba-euclid-v1`), computed by the same functions `flood-fill.ts` exports, and everything new is a second
 * named metric or an option that is off by default.
 *
 * THE PIPELINE.
 * 1. `classify`: each pixel gets a distance to the nearest sample (so several samples are a union and the order of
 *    the samples cannot matter), and the distance becomes a coverage in [0, 1]: 1 up to `threshold * (1 - fuzziness)`,
 *    0 from `threshold` on, a straight ramp between. With fuzziness 0 that is exactly the legacy `distance <=
 *    threshold` test, including the pixel at the threshold itself.
 * 2. `labelComponents` / `TiledLabeler`: connected components of the pixels with coverage above 0, four or eight
 *    neighbours, numbered in order of their first pixel in reading order. The tiled labeller does each tile on its
 *    own and then joins the labels across tile edges and corners; the tile size changes where the work can be
 *    stopped and resumed, never the answer. It does not shrink the memory: this reference keeps whole-image label
 *    arrays, and `workspaceBytes` is what a build must reserve for them.
 * 3. `selectColorRange`: either every pixel with coverage (not contiguous) or the component that holds the seed.
 *
 * THE LAB METRIC (`lab76-alpha-v1`). CIE 1976 distance between sRGB colours (D65, the usual sRGB matrix), because
 * equal steps in it are closer to equal steps in what the eye sees than in RGB. Alpha is part of the distance,
 * not an afterthought: it is scaled so that fully transparent against opaque is `ALPHA_SCALE` (the length of the
 * lightness axis), and the colour part is weighted by the smaller of the two alphas, so the colour of a transparent
 * pixel, which is not data, cannot make two transparent pixels differ.
 *
 * DETERMINISM. Plain double arithmetic in a fixed order; the same input gives the same bits. The coverage is stored
 * as a float32 and is never rounded to 8 bits unless `quantizeCoverage` is asked for.
 */
import type { Point, Pos } from '../contexts/general-types.ts';
import { getMagicWandColorDistance, getToleranceDistance, type RgbaColor } from './flood-fill.ts';

export type { RgbaColor };

/** The legacy rule, byte for byte: Euclidean over unpremultiplied RGBA. */
export const LEGACY_METRIC = 'rgba-euclid-v1';
/** CIE76 in sRGB D65 with alpha folded in as described above. */
export const LAB_METRIC = 'lab76-alpha-v1';
export type Metric = typeof LEGACY_METRIC | typeof LAB_METRIC;

/** Alpha 0..255 maps to 0..`ALPHA_SCALE` in the Lab metric: the span of lightness, 100. */
export const ALPHA_SCALE = 100;
/**
 * The largest CIE76 distance between two sRGB colours, rounded up: 258.68 between (0, 0, 255) and (0, 255, 0),
 * found over the eight corners and a six-level grid of the cube. The Lab tolerance is a share of the full scale
 * built from this and `ALPHA_SCALE`, the way the legacy tolerance is a share of its own largest distance.
 */
export const LAB_COLOUR_MAX = 259;
export const LAB_FULL_SCALE = Math.sqrt(LAB_COLOUR_MAX * LAB_COLOUR_MAX + ALPHA_SCALE * ALPHA_SCALE);
/** More samples than this is refused: the cost is linear in it and a person does not place more. */
export const MAX_SAMPLES = 64;

export type Connectivity = 4 | 8;

export type RangeImage = {
  /** Unpremultiplied RGBA bytes, row-major, as `getImageData` returns them. */
  data: ArrayLike<number>;
  width: number;
  height: number;
};

export type RangeParams = {
  metric: Metric;
  /** 0 to 100, the slider; clamped like the legacy Wand clamps it. */
  tolerance: number;
  /** 0 to 1: the share of the tolerance, from the far end, over which coverage ramps from 1 down to 0. */
  fuzziness: number;
};

export type Labeling = {
  width: number;
  height: number;
  connectivity: Connectivity;
  /** 0 for background; 1..count for components, numbered by the reading-order position of their first pixel. */
  labels: Int32Array;
  count: number;
};

export type ColorRangeSelection = {
  width: number;
  height: number;
  /** Per pixel coverage in [0, 1]. */
  coverage: Float32Array;
  /** Pixels with coverage above 0. */
  selectedPixelCount: number;
  /** Box of the pixels with coverage above 0, or `null` when there are none. */
  bounds: Pos | null;
};

function checkDimensions(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError(`image size must be non-negative integers, got ${width} by ${height}`);
  }
}

function checkImage(image: RangeImage): void {
  checkDimensions(image.width, image.height);
  if (image.data.length !== image.width * image.height * 4) {
    throw new RangeError(`image data has ${image.data.length} values, ${image.width * image.height * 4} expected`);
  }
}

function checkConnectivity(connectivity: number): asserts connectivity is Connectivity {
  if (connectivity !== 4 && connectivity !== 8)
    throw new RangeError(`connectivity must be 4 or 8, got ${connectivity}`);
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

// ---------------------------------------------------------------------------------------------------------------
// Colour metric
// ---------------------------------------------------------------------------------------------------------------

/** The sRGB transfer curve undone, for any value from 0 to 255, not only whole bytes. */
function srgbToLinearFormula(value: number): number {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

const LINEAR_BYTES = Float64Array.from({ length: 256 }, (_, value) => srgbToLinearFormula(value));

function srgbToLinear(value: number): number {
  return value > 0 && value <= 255 && Number.isInteger(value) ? LINEAR_BYTES[value] : srgbToLinearFormula(value);
}

const WHITE_X = 0.95047;
const WHITE_Z = 1.08883;
const LAB_EPSILON = Math.pow(6 / 29, 3);

function labF(t: number): number {
  return t > LAB_EPSILON ? Math.cbrt(t) : t / (3 * (6 / 29) * (6 / 29)) + 4 / 29;
}

/** sRGB bytes to CIE L*a*b* under D65. The values are used as given: a fractional channel is not rounded. */
export function rgbToLab(r: number, g: number, b: number): [number, number, number] {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);
  const x = 0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb;
  const y = 0.2126729 * lr + 0.7151522 * lg + 0.072175 * lb;
  const z = 0.0193339 * lr + 0.119192 * lg + 0.9503041 * lb;
  const fx = labF(x / WHITE_X);
  const fy = labF(y);
  const fz = labF(z / WHITE_Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function checkColor(color: RgbaColor): void {
  for (const value of [color.r, color.g, color.b, color.a]) {
    if (!Number.isFinite(value) || value < 0 || value > 255) {
      throw new RangeError(`colour channels must be numbers from 0 to 255, got ${value}`);
    }
  }
}

type LabColor = { l: number; a: number; b: number; alpha: number };

function toLab(color: RgbaColor): LabColor {
  const [l, a, b] = rgbToLab(color.r, color.g, color.b);
  return { l, a, b, alpha: color.a };
}

function labDistance(p: LabColor, q: LabColor): number {
  const weight = Math.min(p.alpha, q.alpha) / 255;
  const dl = p.l - q.l;
  const da = p.a - q.a;
  const db = p.b - q.b;
  const colour = weight * Math.sqrt(dl * dl + da * da + db * db);
  const alpha = ((p.alpha - q.alpha) / 255) * ALPHA_SCALE;
  return Math.sqrt(colour * colour + alpha * alpha);
}

/** Distance between two colours under a metric. */
export function colorDistance(metric: Metric, a: RgbaColor, b: RgbaColor): number {
  checkColor(a);
  checkColor(b);
  if (metric === LEGACY_METRIC) return getMagicWandColorDistance(a, b);
  if (metric === LAB_METRIC) return labDistance(toLab(a), toLab(b));
  throw new RangeError(`unknown metric ${String(metric)}`);
}

/** The slider (0 to 100, clamped) as a distance in the metric's own units. */
export function toleranceDistance(metric: Metric, tolerance: number): number {
  if (!Number.isFinite(tolerance)) throw new RangeError(`tolerance must be a finite number, got ${tolerance}`);
  if (metric === LEGACY_METRIC) return getToleranceDistance(tolerance);
  if (metric === LAB_METRIC) return (Math.max(0, Math.min(100, tolerance)) / 100) * LAB_FULL_SCALE;
  throw new RangeError(`unknown metric ${String(metric)}`);
}

/**
 * The ramp line itself, with no validation: `inner` must already be `threshold * (1 - fuzziness)` for a
 * finite, in-contract `fuzziness`. Shared by `coverageAt` below and by `classify`'s per-pixel loop, which
 * both validate once -- per call for `coverageAt`, once up front for `classify` -- before reaching here, so
 * this stays unchecked and free of the redundant per-pixel validation that would otherwise cost `classify`
 * a range check on every pixel for an invariant it already confirmed for the whole image.
 */
function coverageRamp(distance: number, threshold: number, inner: number): number {
  if (distance <= inner) return 1;
  if (distance >= threshold) return 0;
  return (threshold - distance) / (threshold - inner);
}

/**
 * Distance to coverage. 1 up to `threshold * (1 - fuzziness)` inclusive, 0 from `threshold` on, a straight line
 * between. At fuzziness 0 the two ends meet and the result is the legacy test, `distance <= threshold`; at a
 * positive fuzziness the pixel exactly at the threshold has coverage 0, which is the new behaviour and the only
 * place the two differ.
 *
 * `distance` and `threshold` are validated here too, not just `fuzziness`: a caller that skips classify's
 * own clamp on `fuzziness` can otherwise reach the ramp line with a `threshold - inner` denominator that is
 * wrong either way, but not in the same way -- a negative fuzziness flips its sign (fuzziness -1 makes it
 * `-threshold`), while a fuzziness above 1 keeps the sign but inflates the magnitude (fuzziness 2 makes it
 * `2 * threshold` instead of `threshold`) -- both silently finite and out of contract, not a NaN a caller
 * could detect. Matches `toleranceDistance` above.
 */
export function coverageAt(distance: number, threshold: number, fuzziness: number): number {
  if (!Number.isFinite(distance) || !Number.isFinite(threshold)) {
    throw new RangeError(`distance and threshold must be finite numbers, got ${distance}, ${threshold}`);
  }
  if (!(fuzziness >= 0 && fuzziness <= 1)) {
    throw new RangeError(`fuzziness must be from 0 to 1, got ${fuzziness}`);
  }
  return coverageRamp(distance, threshold, threshold * (1 - fuzziness));
}

/** Coverage as 8-bit values, rounding half up; the one place a fuzzy result is allowed to lose precision. */
export function quantizeCoverage(coverage: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(coverage.length);
  for (let i = 0; i < coverage.length; i += 1) out[i] = Math.round(clamp01(coverage[i]) * 255);
  return out;
}

/** The pixels a coverage reaches: 1 where it is above 0. */
export function supportOf(coverage: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(coverage.length);
  for (let i = 0; i < coverage.length; i += 1) out[i] = coverage[i] > 0 ? 1 : 0;
  return out;
}

/** Coverage of every pixel against the nearest of the samples. */
export function classify(image: RangeImage, samples: readonly RgbaColor[], params: RangeParams): Float32Array {
  checkImage(image);
  if (samples.length === 0 || samples.length > MAX_SAMPLES) {
    throw new RangeError(`between 1 and ${MAX_SAMPLES} samples are needed, got ${samples.length}`);
  }
  for (const sample of samples) checkColor(sample);
  if (!Number.isFinite(params.fuzziness) || params.fuzziness < 0 || params.fuzziness > 1) {
    throw new RangeError(`fuzziness must be from 0 to 1, got ${params.fuzziness}`);
  }
  const threshold = toleranceDistance(params.metric, params.tolerance);
  // fuzziness (and so inner) is already validated and fixed for the whole image, so the per-pixel loop
  // below calls the unchecked coverageRamp directly instead of re-validating and re-deriving this on
  // every pixel through coverageAt -- that redundant work was measurable on multi-megapixel images.
  const inner = threshold * (1 - params.fuzziness);
  const { data, width, height } = image;
  const coverage = new Float32Array(width * height);
  const pixel: RgbaColor = { r: 0, g: 0, b: 0, a: 0 };
  const labSamples = params.metric === LAB_METRIC ? samples.map(toLab) : [];
  for (let i = 0; i < width * height; i += 1) {
    pixel.r = data[i * 4];
    pixel.g = data[i * 4 + 1];
    pixel.b = data[i * 4 + 2];
    pixel.a = data[i * 4 + 3];
    let nearest = Number.POSITIVE_INFINITY;
    if (params.metric === LEGACY_METRIC) {
      for (const sample of samples) {
        nearest = Math.min(nearest, getMagicWandColorDistance(pixel, sample));
        if (nearest <= inner) break;
      }
    } else {
      const lab = toLab(pixel);
      for (const sample of labSamples) {
        nearest = Math.min(nearest, labDistance(lab, sample));
        if (nearest <= inner) break;
      }
    }
    coverage[i] = coverageRamp(nearest, threshold, inner);
  }
  return coverage;
}

// ---------------------------------------------------------------------------------------------------------------
// Connected components
// ---------------------------------------------------------------------------------------------------------------

function checkSupport(support: ArrayLike<number>, width: number, height: number): void {
  checkDimensions(width, height);
  if (support.length !== width * height) {
    throw new RangeError(`support has ${support.length} values, ${width * height} expected`);
  }
}

/**
 * The plain flood-fill labelling, the oracle for the rest: scan in reading order, and at each unlabelled pixel of
 * the support flood its whole component with the next number. No union-find, no tiles.
 */
export function labelComponentsFlood(
  support: ArrayLike<number>,
  width: number,
  height: number,
  connectivity: Connectivity
): Labeling {
  checkSupport(support, width, height);
  checkConnectivity(connectivity);
  const labels = new Int32Array(width * height);
  const queue = new Int32Array(width * height);
  let count = 0;
  for (let start = 0; start < width * height; start += 1) {
    if (!support[start] || labels[start]) continue;
    count += 1;
    labels[start] = count;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    while (head < tail) {
      const index = queue[head++];
      const x = index % width;
      const y = (index - x) / width;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if ((dx === 0 && dy === 0) || (connectivity === 4 && dx !== 0 && dy !== 0)) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const next = ny * width + nx;
          if (!support[next] || labels[next]) continue;
          labels[next] = count;
          queue[tail++] = next;
        }
      }
    }
  }
  return { width, height, connectivity, labels, count };
}

export type TiledLabelerOptions = {
  /** Side of a square tile, at least 1; the last tile of a row or column may be smaller. */
  tile: number;
  connectivity: Connectivity;
  /** The source revision the support was computed from; `finish` refuses a different live one. */
  revision: number;
};

/**
 * Component labelling in tiles, as a job that can be stepped, cancelled and refused when stale. Each tile is labelled
 * on its own with provisional numbers and a union-find over them; `finish` joins every pair of neighbouring support
 * pixels that lie in different tiles (an edge, or, with eight neighbours, a corner), then numbers the result in the
 * reading order of each component's first pixel, which is exactly what `labelComponentsFlood` produces.
 */
export class TiledLabeler {
  readonly width: number;
  readonly height: number;
  readonly tile: number;
  readonly connectivity: Connectivity;
  readonly revision: number;
  /** Tiles in a row and in a column; `tiles` is their product. */
  readonly tilesX: number;
  readonly tilesY: number;
  readonly tiles: number;

  private readonly support: ArrayLike<number>;
  private readonly provisional: Int32Array;
  private readonly parent: number[] = [0];
  private done = 0;
  private stopped = false;

  constructor(support: ArrayLike<number>, width: number, height: number, options: TiledLabelerOptions) {
    checkSupport(support, width, height);
    checkConnectivity(options.connectivity);
    if (!Number.isInteger(options.tile) || options.tile < 1) {
      throw new RangeError(`tile must be a positive integer, got ${options.tile}`);
    }
    this.support = support;
    this.width = width;
    this.height = height;
    this.tile = options.tile;
    this.connectivity = options.connectivity;
    this.revision = options.revision;
    this.tilesX = Math.ceil(width / options.tile);
    this.tilesY = Math.ceil(height / options.tile);
    this.tiles = this.tilesX * this.tilesY;
    this.provisional = new Int32Array(width * height);
  }

  /** Tiles labelled so far. */
  get processed(): number {
    return this.done;
  }

  get cancelled(): boolean {
    return this.stopped;
  }

  /** Provisional labels created so far, before the seams are joined. */
  get provisionalLabels(): number {
    return this.parent.length - 1;
  }

  /** Label up to `count` more tiles in row-major tile order; returns the total done. Does nothing once cancelled. */
  step(count: number): number {
    if (!Number.isInteger(count) || count < 0)
      throw new RangeError(`count must be a non-negative integer, got ${count}`);
    if (this.stopped) return this.done;
    const end = Math.min(this.tiles, this.done + count);
    while (this.done < end) {
      this.labelTile(this.done);
      this.done += 1;
    }
    return this.done;
  }

  /** After this, `step` does nothing and `finish` returns `null`. */
  cancel(): void {
    this.stopped = true;
  }

  /**
   * The labelling, or `null` when the job was cancelled, is not through all its tiles, or was started for another
   * revision than the live one. A refusal leaves nothing behind: the caller never sees a partial labelling.
   */
  finish(liveRevision: number): Labeling | null {
    if (this.stopped || this.done < this.tiles || liveRevision !== this.revision) return null;
    const { width, height, tile } = this;
    const back = this.connectivity === 8 ? [-1, 0, 1] : [0];
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x;
        if (!this.support[index]) continue;
        const tx = Math.floor(x / tile);
        const ty = Math.floor(y / tile);
        // The neighbours earlier in reading order: west, then (north west, north, north east).
        const candidates: Array<[number, number]> = [[x - 1, y]];
        for (const dx of back) candidates.push([x + dx, y - 1]);
        for (const [nx, ny] of candidates) {
          if (nx < 0 || ny < 0 || nx >= width) continue;
          if (Math.floor(nx / tile) === tx && Math.floor(ny / tile) === ty) continue;
          const other = ny * width + nx;
          if (this.support[other]) this.union(this.provisional[index], this.provisional[other]);
        }
      }
    }
    const labels = new Int32Array(width * height);
    const canonical = new Int32Array(this.parent.length);
    let count = 0;
    for (let index = 0; index < width * height; index += 1) {
      if (!this.support[index]) continue;
      const root = this.find(this.provisional[index]);
      if (!canonical[root]) {
        count += 1;
        canonical[root] = count;
      }
      labels[index] = canonical[root];
    }
    return { width, height, connectivity: this.connectivity, labels, count };
  }

  private find(label: number): number {
    let node = label;
    while (this.parent[node] !== node) {
      this.parent[node] = this.parent[this.parent[node]];
      node = this.parent[node];
    }
    return node;
  }

  private union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    if (ra < rb) this.parent[rb] = ra;
    else this.parent[ra] = rb;
  }

  private labelTile(tileIndex: number): void {
    const { width, height, tile } = this;
    const x0 = (tileIndex % this.tilesX) * tile;
    const y0 = Math.floor(tileIndex / this.tilesX) * tile;
    const x1 = Math.min(width, x0 + tile);
    const y1 = Math.min(height, y0 + tile);
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const index = y * width + x;
        if (!this.support[index]) continue;
        let label = 0;
        const join = (nx: number, ny: number): void => {
          const other = this.provisional[ny * width + nx];
          if (!other) return;
          if (!label) label = other;
          else this.union(label, other);
        };
        if (x > x0) join(x - 1, y);
        if (y > y0) {
          join(x, y - 1);
          if (this.connectivity === 8) {
            if (x > x0) join(x - 1, y - 1);
            if (x + 1 < x1) join(x + 1, y - 1);
          }
        }
        if (!label) {
          label = this.parent.length;
          this.parent.push(label);
        }
        this.provisional[index] = label;
      }
    }
  }
}

/** The labelling through `TiledLabeler` run to the end; one tile the size of the image when `tile` is omitted. */
export function labelComponents(
  support: ArrayLike<number>,
  width: number,
  height: number,
  connectivity: Connectivity,
  tile: number = Math.max(1, width, height)
): Labeling {
  const labeler = new TiledLabeler(support, width, height, { tile, connectivity, revision: 0 });
  labeler.step(labeler.tiles);
  return labeler.finish(0)!;
}

/**
 * The most provisional labels a tiled run can create for an image of this size: a checkerboard in every tile with
 * four neighbours, every other pixel of every other row with eight. Used to reserve the parent table up front.
 */
export function maxProvisionalLabels(width: number, height: number, tile: number, connectivity: Connectivity): number {
  checkDimensions(width, height);
  checkConnectivity(connectivity);
  if (!Number.isInteger(tile) || tile < 1) throw new RangeError(`tile must be a positive integer, got ${tile}`);
  let total = 0;
  for (let y = 0; y < height; y += tile) {
    const th = Math.min(tile, height - y);
    for (let x = 0; x < width; x += tile) {
      const tw = Math.min(tile, width - x);
      total += connectivity === 4 ? Math.ceil((tw * th) / 2) : Math.ceil(tw / 2) * Math.ceil(th / 2);
    }
  }
  return total;
}

/**
 * Bytes a typed-array implementation of the whole selection holds at its peak: coverage (float32), support (byte),
 * provisional labels and final labels (int32 each), and the parent table and the renumbering table (int32 each,
 * sized for the worst case). The reference here uses a plain array for the parent table, so this is the number to
 * reserve for a real build, not what this file allocates.
 */
export function workspaceBytes(width: number, height: number, tile: number, connectivity: Connectivity): number {
  const pixels = width * height;
  const labels = maxProvisionalLabels(width, height, tile, connectivity) + 1;
  return pixels * (4 + 1 + 4 + 4) + labels * 4 * 2;
}

// ---------------------------------------------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------------------------------------------

export type ColorRangeOptions = RangeParams & {
  /** Keep only the component that holds the seed; needs `seed`. */
  contiguous: boolean;
  seed?: Point;
  connectivity?: Connectivity;
  /** Tile side for the labelling; the whole image in one tile by default. */
  tile?: number;
};

function boundsOf(coverage: Float32Array, width: number, height: number): { bounds: Pos | null; count: number } {
  let count = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!(coverage[y * width + x] > 0)) continue;
      count += 1;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  if (count === 0) return { bounds: null, count };
  return { bounds: { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }, count };
}

/**
 * Pixels whose colour is within the range of any sample, as a coverage. Contiguous mode keeps the component of the
 * pixels with coverage above 0 that holds the seed, four-connected unless asked otherwise, and the seed outside the
 * image or on a pixel with no coverage gives an empty selection, the legacy result for a mismatching seed.
 */
export function selectColorRange(
  image: RangeImage,
  samples: readonly RgbaColor[],
  options: ColorRangeOptions
): ColorRangeSelection {
  const { width, height } = image;
  const connectivity = options.connectivity ?? 4;
  checkConnectivity(connectivity);
  let coverage = classify(image, samples, options);
  if (options.contiguous) {
    if (!options.seed) throw new RangeError('a contiguous selection needs a seed');
    const seedX = Math.floor(options.seed.x);
    const seedY = Math.floor(options.seed.y);
    const inside = seedX >= 0 && seedY >= 0 && seedX < width && seedY < height;
    const labeling = labelComponents(supportOf(coverage), width, height, connectivity, options.tile);
    const wanted = inside ? labeling.labels[seedY * width + seedX] : 0;
    const kept = new Float32Array(width * height);
    for (let i = 0; i < kept.length; i += 1) if (labeling.labels[i] === wanted) kept[i] = coverage[i];
    coverage = kept;
  }
  const { bounds, count } = boundsOf(coverage, width, height);
  return { width, height, coverage, selectedPixelCount: count, bounds };
}
