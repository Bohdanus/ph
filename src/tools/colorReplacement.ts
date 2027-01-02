import type { RgbaColor } from '../util/magicWand.ts';
import type { ToolArgs } from '../contexts/tool-types.ts';
import type { BitmapSource, Point, Size } from '../contexts/general-types.ts';
import { createModeSubstitution, type Substitution } from './colorReplacementModes.ts';
import type { CreatorToolParams, ProcessorToolParams, ToolResult } from './toolProcessors.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import { retireScratch } from '../contexts/retire-scratch.ts';
import { OwnedRasterScratchRetirementError } from '../contexts/owned-raster-scratch.ts';

/**
 * Adobe's Limits control. `contiguous` replaces the whole connected region of colour-matching
 * pixels the stroke touches; `discontinuous` replaces only what is under the brush. Photoshop
 * ships `Contiguous` selected, which is what `defaultSettings` seeds.
 *
 * This is the same pair of words `FillToolArgs.contiguous` already uses, spelled as a union
 * rather than a boolean because Photoshop renders it as a two-option popup, not a checkbox, and
 * because `false` is a poor name for "Discontinuous" at a call site.
 */
export type ColorReplacementLimits = 'contiguous' | 'discontinuous';

/**
 * Adobe's Sampling control. `all-layers` samples against the composite of every visible layer.
 *
 * Only `current-layer` is live: the tool area has the ACTIVE layer's pixels, and `commit:
 * 'raster'` writes the result back to the active layer alone, so `all-layers` would need a
 * composite read that nothing in this path performs. It is kept in the type and rendered
 * `disabled` in the options bar, which follows the `Eyedropper` bar's precedent for
 * `sampleAllLayers` — a Photoshop control with a real value behind it, honestly inert rather
 * than absent, so turning it on is a rendering change and not a schema change.
 */
export type ColorReplacementSampling = 'current-layer' | 'all-layers';

/**
 * Photoshop's Mode: which components of the foreground the stroke transfers. Each is the W3C non-separable
 * blend of that name, as the layer blend modes define it, with the pixel as backdrop and the foreground as source.
 * Color takes hue and saturation, and Hue and Saturation take one of them; all three keep the pixel's
 * luminosity (`lum`, weights 0.3/0.59/0.11). Luminosity takes the foreground's and keeps the pixel's colour.
 */
export type ColorReplacementMode = 'hue' | 'saturation' | 'color' | 'luminosity';

/** Photoshop's order. */
export const COLOR_REPLACEMENT_MODES: readonly ColorReplacementMode[] = ['hue', 'saturation', 'color', 'luminosity'];

/** The mode of a new stroke. */
export const COLOR_REPLACEMENT_MODE_DEFAULT: ColorReplacementMode = 'color';

/** Whether `mode` names one of the four modes. A recorded stroke or a live setting can carry anything. */
export const isColorReplacementMode = (mode: unknown): mode is ColorReplacementMode =>
  COLOR_REPLACEMENT_MODES.some((known) => known === mode);

/**
 * This tool uses a local 0-100 percentage input, separate from the fill tool's 0-255 input
 * (`FILL_TOLERANCE_MAX`) and the wand's 0-100 input measured against a different distance. The
 * app converts this value before calculating its squared RGB-distance threshold. Adobe describes
 * Tolerance as a percentage but does not state numeric bounds or matching math in the archived
 * Photoshop CC reference, so this input range should not be read as Photoshop's verified scale.
 */
export const COLOR_REPLACEMENT_TOLERANCE_MAX = 100;

/** This app's default; Adobe's archived reference does not state a Photoshop default. */
export const COLOR_REPLACEMENT_TOLERANCE_DEFAULT = 30;

/** Adobe's Smoothness (`Anti-aliased` on older builds) runs 0-50, not 0-100. */
export const COLOR_REPLACEMENT_SMOOTHNESS_MAX = 50;

/** Adobe's seeded Smoothness. */
export const COLOR_REPLACEMENT_SMOOTHNESS_DEFAULT = 10;

/**
 * Bounds Color Replacement's full-frame pixel buffers and flood-fill workspace.
 * It keeps the common 4K UHD canvas within budget while limiting larger documents.
 */
export const COLOR_REPLACEMENT_MAX_STAGING_PIXELS = 8_388_608;

/**
 * The widest Euclidean RGB distance two colours can have. Tolerance 100 therefore matches every
 * pixel and tolerance 0 matches only an exact one, which is the invariant the tests pin.
 */
const MAX_COLOR_DISTANCE = Math.sqrt(3 * 255 * 255);

/** Rec. 709 luminance weights, the same primaries the CSS `rgb()` the store holds already uses. */
const LUMINANCE_RED = 0.2126;
const LUMINANCE_GREEN = 0.7152;
const LUMINANCE_BLUE = 0.0722;

/**
 * The pixels a single brush stamp covers, as a soft disc. The radius is `lineWidth` in pixels, so
 * the seeded 18 is an 18px-radius brush, and the falloff starts halfway out so the core is solid
 * and only the rim is feathered — which is what makes Smoothness and the brush's own edge the
 * same kind of quantity and lets the two be multiplied.
 */
const COVERAGE_CORE_RATIO = 0.5;

/**
 * How far Smoothness reaches, in pixels, at the top of its 0-50 range. Photoshop exposes no unit
 * for it, so this is the one free constant in the tool; it is named so a test can pin the ends of
 * the scale rather than an implementation's blur radius.
 */
const SMOOTHNESS_MAX_RADIUS = 12;

export type ColorReplacementToolArgs = {
  /** 0..1, the convention `DrawToolArgs.alpha` already uses. This is Photoshop's Opacity. */
  alpha: number;
  /** The replacement colour, the store's foreground at the moment of the drag. */
  color: string;
  /** Photoshop's Size: the replacement brush's radius in pixels. */
  lineWidth: number;
  /**
   * Absent only on a stroke recorded before Mode existed, which replays with `replaceColorPreservingLuminance`.
   * Every new stroke carries one, so absent must not be read as the default.
   */
  mode?: ColorReplacementMode;
  /** 0..100. See `COLOR_REPLACEMENT_TOLERANCE_MAX`. */
  tolerance: number;
  limits: ColorReplacementLimits;
  sampling: ColorReplacementSampling;
  /** 0..50. See `COLOR_REPLACEMENT_SMOOTHNESS_MAX`. */
  smoothness: number;
  /**
   * The colour the user clicked to choose, or null when the tool is still asking for one.
   *
   * Optional-and-nullable rather than required for the same reason `draw`'s `points` is optional:
   * the settings arm in `src/util/settings.ts` persists the other controls and omits this one, so
   * a restored args object genuinely has no key here. Absent, null and "never sampled" are one
   * state to every reader of this file.
   */
  sampleColor?: RgbaColor | null;
  /** The drag, in the active layer's own coordinates. Omitted by the settings arm, like `draw`. */
  points?: Point[];

  toolName: 'color-replacement';
};

/** `hexToRgb` returns the triple as a string for `rgba(...)`; a substitution needs the numbers. */
const parseHexColor = (color: string): [number, number, number] => {
  const hex = color.replace('#', '');

  return [
    Number.parseInt(hex.substring(0, 2), 16) || 0,
    Number.parseInt(hex.substring(2, 4), 16) || 0,
    Number.parseInt(hex.substring(4, 6), 16) || 0,
  ];
};

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

const luminance = (r: number, g: number, b: number): number =>
  LUMINANCE_RED * r + LUMINANCE_GREEN * g + LUMINANCE_BLUE * b;

/**
 * The factor that converts this tool's 0-100 Tolerance to a 0-255 value before applying its own
 * RGB distance. This does not share the Paint Bucket's RGBA matcher; it preserves this tool's
 * normalized threshold when using the 0-255 input scale.
 */
export const COLOR_REPLACEMENT_TOLERANCE_TO_FILL_TOLERANCE_SCALE = 255 / COLOR_REPLACEMENT_TOLERANCE_MAX;

/** The maximum distance this tool's tolerance maps onto, squared, so no per-pixel `Math.sqrt`. */
const toleranceDistanceSquared = (tolerance: number): number => {
  const clamped = clamp(
    Number.isFinite(tolerance) ? tolerance : COLOR_REPLACEMENT_TOLERANCE_DEFAULT,
    0,
    COLOR_REPLACEMENT_TOLERANCE_MAX
  );
  if (clamped === COLOR_REPLACEMENT_TOLERANCE_MAX) return 3 * 255 * 255;

  const fillTolerance = clamp(clamped * COLOR_REPLACEMENT_TOLERANCE_TO_FILL_TOLERANCE_SCALE, 0, 255);
  return ((fillTolerance / 255) * MAX_COLOR_DISTANCE) ** 2;
};

/** Smoothness in pixels. A finite guard, because a non-numeric slider read must not reach `new Int32Array`. */
const smoothnessRadius = (smoothness: number): number => {
  const clamped = clamp(
    Number.isFinite(smoothness) ? smoothness : COLOR_REPLACEMENT_SMOOTHNESS_DEFAULT,
    0,
    COLOR_REPLACEMENT_SMOOTHNESS_MAX
  );

  return Math.round((clamped / COLOR_REPLACEMENT_SMOOTHNESS_MAX) * SMOOTHNESS_MAX_RADIUS);
};

const normalizedOpacity = (opacity: number): number => clamp(Number.isFinite(opacity) ? opacity : 1, 0, 1);

const isWithinColorReplacementBudget = (width: number, height: number): boolean => {
  if (!Number.isSafeInteger(width) || width < 0 || !Number.isSafeInteger(height) || height < 0) return false;
  const area = width * height;
  return Number.isSafeInteger(area) && area <= COLOR_REPLACEMENT_MAX_STAGING_PIXELS;
};

const matchesSampleColor = (
  data: Uint8ClampedArray,
  index: number,
  sampleColor: RgbaColor,
  distanceSquared: number
): boolean => {
  const dataIndex = index * 4;
  const dr = data[dataIndex] - sampleColor.r;
  const dg = data[dataIndex + 1] - sampleColor.g;
  const db = data[dataIndex + 2] - sampleColor.b;
  return dr * dr + dg * dg + db * db <= distanceSquared;
};

/** Refuses a recorded `mode` that names no mode, rather than rendering it as some other one. */
export const validateColorReplacementArgs = (args: ToolArgs): void => {
  const { mode } = args as { mode?: unknown };
  if (mode === undefined || isColorReplacementMode(mode)) return;
  throw new Error(`Color Replacement has no mode ${JSON.stringify(mode)}`);
};

/**
 * The substitution of a stroke with no `mode`, kept byte for byte so those strokes replay unchanged.
 *
 * Substitutes the replacement colour for a pixel while keeping the PIXEL's own luminance, which is
 * the whole difference between this tool and a brush: Photoshop's Color Replacement "retains the
 * texture and shading of the image", so a lit sphere stays lit after the colour changes.
 *
 * The substitution is a single LUMINANCE OFFSET, `out = replacement + (L - L_replacement)`, and not
 * a scale. That choice is load-bearing and the obvious alternative is wrong:
 *
 * - A scale, `replacement * (L / L_replacement)`, is exact only while the result is IN GAMET. Above
 *   the boundary it overruns 255 on its peak channel, and a hue-preserving downscale then lands on
 *   the SAME colour for every brighter pixel — the region flattens into one solid, which is the
 *   failure this function exists to prevent. Restoring the lost luminance as a uniform lift toward
 *   white fixes the flattening and destroys the hue instead: pure white asked to become pure red
 *   comes back white, so the tool did nothing at all.
 * - An offset is exact in luminance whenever nothing clips, stays HUE-EXACT under clipping (one
 *   shared subtraction rather than three independent clamps), and its one imperfection — a channel
 *   that reaches 0 or 255 and stops tracking `L` — flattens only the extreme shadow and extreme
 *   highlight ends, never the mid-range shading a photo is made of. Measured over `L` = 0, 40, 100,
 *   160 and 255 against pure red, the result's luminance is monotone across the whole range; the
 *   scale-then-lift form is not.
 *
 * A black replacement falls out of the arithmetic correctly, which is why there is no special case:
 * it has no chroma, so the offset reduces to a pure luminance remap and the source's own hue, which
 * a black region has none of, is the right answer.
 */
export const replaceColorPreservingLuminance = (
  r: number,
  g: number,
  b: number,
  replacementRed: number,
  replacementGreen: number,
  replacementBlue: number
): [number, number, number] => {
  const offset = luminance(r, g, b) - luminance(replacementRed, replacementGreen, replacementBlue);

  return [
    clamp(replacementRed + offset, 0, 255),
    clamp(replacementGreen + offset, 0, 255),
    clamp(replacementBlue + offset, 0, 255),
  ];
};

const createSubstitution = (args: ColorReplacementToolArgs): Substitution => {
  validateColorReplacementArgs(args);
  const [replacementRed, replacementGreen, replacementBlue] = parseHexColor(args.color);
  if (args.mode !== undefined) {
    return createModeSubstitution(args.mode, replacementRed, replacementGreen, replacementBlue);
  }

  return (red, green, blue, out) => {
    const [nextRed, nextGreen, nextBlue] = replaceColorPreservingLuminance(
      red,
      green,
      blue,
      replacementRed,
      replacementGreen,
      replacementBlue
    );
    out[0] = nextRed;
    out[1] = nextGreen;
    out[2] = nextBlue;
  };
};

/** Writes the pixel's new bytes into `out`, which each pass reuses so that a pixel allocates nothing. */
const blendReplacementPixel = (
  red: number,
  green: number,
  blue: number,
  substitute: Substitution,
  strength: number,
  alpha: number,
  out: [number, number, number]
): void => {
  substitute(red, green, blue, out);
  const blend = strength * alpha;
  out[0] = Math.round(out[0] * blend + red * (1 - blend));
  out[1] = Math.round(out[1] * blend + green * (1 - blend));
  out[2] = Math.round(out[2] * blend + blue * (1 - blend));
};

/** A separable box blur over a per-pixel strength field, with the edges clamped. */
const blurStrength = (strength: Float32Array, width: number, height: number, radius: number): Float32Array => {
  if (radius <= 0) return strength;

  const window = radius * 2 + 1;
  // Only the horizontally blurred rows one output row reads are held, each in slot `row % rows` (PEWORK-2140).
  const rows = Math.min(height, window);
  const ring = new Float32Array(rows * width);
  // One output row's sums, in double precision. Adding a whole source row at a time keeps the order each pixel adds its
  // values in, and reads the ring straight through.
  const sums = new Float64Array(width);
  let next = 0;

  for (let y = 0; y < height; y++) {
    // A row is blurred across once, before the output is written over it. The horizontal pass reads only its own row, and
    // the slot it takes last held a row above the window.
    for (const last = Math.min(height - 1, y + radius); next <= last; next++) {
      const slot = (next % rows) * width;
      for (let x = 0; x < width; x++) {
        let sum = 0;
        for (let offset = -radius; offset <= radius; offset++) {
          sum += strength[next * width + clamp(x + offset, 0, width - 1)];
        }
        ring[slot + x] = sum / window;
      }
    }
    sums.fill(0);
    for (let offset = -radius; offset <= radius; offset++) {
      const slot = (clamp(y + offset, 0, height - 1) % rows) * width;
      for (let x = 0; x < width; x++) {
        sums[x] += ring[slot + x];
      }
    }
    // Reuse the caller's strength buffer instead of holding a second output-sized blur array.
    for (let x = 0; x < width; x++) {
      strength[y * width + x] = sums[x] / window;
    }
  }

  return strength;
};

/** The squared distance from a pixel to one segment of the drag's polyline. */
const distanceToSegmentSquared = (x: number, y: number, ax: number, ay: number, bx: number, by: number): number => {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;

  if (lengthSquared === 0) return (x - ax) ** 2 + (y - ay) ** 2;

  const t = clamp(((x - ax) * dx + (y - ay) * dy) / lengthSquared, 0, 1);

  return (x - (ax + t * dx)) ** 2 + (y - (ay + t * dy)) ** 2;
};

/**
 * The per-pixel replacement strength the drag's geometry alone produces, before any colour test:
 * a soft disc of radius `lineWidth` swept along the polyline, unioned across the segments by
 * `Math.max` so an overlapping stamp cannot compound the way a `source-over` accumulation would.
 */
export const createStrokeCoverage = (width: number, height: number, points: Point[], lineWidth: number): Float32Array =>
  strokeCoverageWithin({ x: 0, y: 0, width, height }, width, height, points, lineWidth);

/** A rectangle of the raster, in whole pixels. */
type PlanWindow = { x: number; y: number; width: number; height: number };

const strokeRadius = (lineWidth: number): number =>
  Math.max(1, Math.min(Number.isFinite(lineWidth) ? lineWidth : 1, 1024));

/** The raster index of a window's own pixel. */
const rasterIndex = (window: PlanWindow, rasterWidth: number, index: number): number =>
  (window.y + Math.floor(index / window.width)) * rasterWidth + window.x + (index % window.width);

/**
 * Walks the drag's stroke over one window, which must hold every pixel of the `width` x `height` raster that the stroke
 * reaches. It fills `coverage`, or marks with 4 in `seeds` each pixel whose stored coverage would be positive.
 */
const stampStroke = (
  window: PlanWindow,
  width: number,
  height: number,
  points: Point[],
  lineWidth: number,
  coverage: Float32Array | null,
  seeds: Uint8Array | null
): void => {
  const radius = strokeRadius(lineWidth);
  const core = radius * COVERAGE_CORE_RATIO;
  const coreSquared = core * core;
  const outerSquared = radius * radius;
  const falloff = radius - core;

  const stamp = (ax: number, ay: number, bx: number, by: number) => {
    const minX = Math.max(0, Math.floor(Math.min(ax, bx) - radius));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(ax, bx) + radius));
    const minY = Math.max(0, Math.floor(Math.min(ay, by) - radius));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(ay, by) + radius));

    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const distanceSquared = distanceToSegmentSquared(x + 0.5, y + 0.5, ax, ay, bx, by);
        if (distanceSquared > outerSquared) continue;

        const strength = distanceSquared <= coreSquared ? 1 : 1 - (Math.sqrt(distanceSquared) - core) / (falloff || 1);
        const index = (y - window.y) * window.width + (x - window.x);
        if (seeds) {
          // Rounded first: a strength too small for the Float32 field would have been stored as 0.
          if (Math.fround(strength) > 0) seeds[index] = 4;
        } else if (coverage && strength > coverage[index]) coverage[index] = strength;
      }
    }
  };

  const [first, ...rest] = points;
  if (!first) return;

  let previous = first;
  stamp(previous.x, previous.y, previous.x, previous.y);
  for (const point of rest) {
    stamp(previous.x, previous.y, point.x, point.y);
    previous = point;
  }
};

/** `createStrokeCoverage`, stored for one window only. */
const strokeCoverageWithin = (
  window: PlanWindow,
  width: number,
  height: number,
  points: Point[],
  lineWidth: number
): Float32Array => {
  const coverage = new Float32Array(window.width * window.height);
  stampStroke(window, width, height, points, lineWidth, coverage, null);
  return coverage;
};

/**
 * What a Discontinuous stroke and its Smoothness can read or write: the brush's bounds, widened by the blur's radius and
 * clipped to the raster. The blur then clamps at a window edge only where the raster ends, or outside the brush. The
 * whole raster when this is not materially smaller, or when a point gives no bounds.
 */
const brushWindow = (width: number, height: number, points: Point[], lineWidth: number, halo: number): PlanWindow => {
  const whole = { x: 0, y: 0, width, height };
  const reach = strokeRadius(lineWidth);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  // `for...of` also visits the holes of a sparse list.
  for (const point of points) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return whole;
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }

  const left = Math.max(0, Math.floor(minX - reach) - halo);
  const top = Math.max(0, Math.floor(minY - reach) - halo);
  const windowWidth = Math.max(0, Math.min(width - 1, Math.ceil(maxX + reach) + halo) - left + 1);
  const windowHeight = Math.max(0, Math.min(height - 1, Math.ceil(maxY + reach) + halo) - top + 1);
  if (windowWidth * windowHeight * 2 > width * height) return whole;

  return { x: left, y: top, width: windowWidth, height: windowHeight };
};

export type ColorReplacementPlan = {
  /** Where `strength` lies in the raster. Absent means it covers all of it. */
  window?: PlanWindow;
  /**
   * Replacement strength, 0..1, per pixel. Pixels outside the replaced region and pixels inside it
   * that the Smoothness pass feathered to nothing are both 0.
   */
  strength: Float32Array;
  /** How many pixels' output RGB bytes differ after applying strength and opacity. */
  changedPixelCount: number;
};

/**
 * Everything the commit needs, computed from the source pixels and the args alone, so the tool
 * area can ask "would this change anything?" before it writes a `TOOL_ACTION` and the processor
 * can refuse the same question without a second opinion.
 *
 * Returns null — not an all-zero plan — when the gesture has no sample or no point under the brush,
 * or when applying the selected opacity would leave every output pixel unchanged.
 * `ColorReplacementToolArea` turns that into no history entry, which is the rule `FillToolArea`
 * already follows for a flood fill that matched nothing.
 */
export const createColorReplacementPlan = (
  imageData: ImageData,
  args: ColorReplacementToolArgs
): ColorReplacementPlan | null => planColorReplacement(imageData, args, false);

/**
 * The same answer as `createColorReplacementPlan`, except that a Discontinuous stroke's plan may hold only its `window`.
 * Contiguous follows connected colour wherever it leads, so it always covers the raster.
 */
export const createBoundedColorReplacementPlan = (
  imageData: ImageData,
  args: ColorReplacementToolArgs
): ColorReplacementPlan | null => planColorReplacement(imageData, args, true);

/** Of the Contiguous search's marks: not yet visited, whether under the brush (4) or not (0). */
const isUnvisited = (mark: number): boolean => mark === 0 || mark === 4;

const planColorReplacement = (
  imageData: ImageData,
  args: ColorReplacementToolArgs,
  bounded: boolean
): ColorReplacementPlan | null => {
  const alpha = normalizedOpacity(args.alpha);
  if (alpha === 0) return null;

  const width = imageData.width;
  const height = imageData.height;
  if (width <= 0 || height <= 0) return null;
  if (!isWithinColorReplacementBudget(width, height)) {
    throw new RangeError(
      `Color Replacement is limited to ${COLOR_REPLACEMENT_MAX_STAGING_PIXELS.toLocaleString()} pixels`
    );
  }
  const substitute = createSubstitution(args);
  const data = imageData.data;

  const sampleColor = args.sampleColor;
  const points = args.points ?? [];
  if (!sampleColor || points.length === 0) return null;

  // A brush whose bounds miss the raster covers no pixel and so finds no seed: known before any plane the size of the
  // raster is made. A point without bounds keeps the whole raster.
  const reached = brushWindow(width, height, points, args.lineWidth, 0);
  if (reached.width === 0 || reached.height === 0) return null;

  const contiguous = args.limits !== 'discontinuous';
  const radius = smoothnessRadius(args.smoothness);
  const window =
    bounded && !contiguous ? brushWindow(width, height, points, args.lineWidth, radius) : { x: 0, y: 0, width, height };
  const distanceSquared = toleranceDistanceSquared(args.tolerance);
  /**
   * Which pixels are ELIGIBLE to be substituted at all: a colour match, and for Discontinuous also
   * under the brush. The Smoothness pass blurs a whole field, so without this gate it would carry
   * the substitution out past the region's edge and tint pixels of a colour the user never asked to
   * replace — a 10-pixel Match would bleed onto the 12th. The gate is what makes Smoothness a
   * feather of the edge the user can see rather than an expansion of the region.
   */
  const eligible = new Uint8Array(window.width * window.height);
  let hasSeed = false;
  // The field the blur and the blend read: the brush's falloff under Discontinuous, the matched region under Contiguous.
  let coverage: Float32Array | null = null;

  if (!contiguous) {
    // Discontinuous: exactly the matching pixels under the brush, at the brush's own falloff.
    const field = strokeCoverageWithin(window, width, height, points, args.lineWidth);
    coverage = field;
    for (let index = 0; index < field.length; index++) {
      if (field[index] <= 0) continue;
      if (!matchesSampleColor(data, rasterIndex(window, width, index), sampleColor, distanceSquared)) {
        field[index] = 0;
        continue;
      }
      eligible[index] = 1;
      hasSeed = true;
    }
  } else {
    // Contiguous: one reusable queue visits each pixel at most once, even when a brush crosses
    // thousands of disconnected matching islands. 0 = unvisited, 1 = matching, 2 = nonmatching,
    // 3 = queued, 4 = under the brush and not yet visited. This uses the same RGB metric and
    // four-connected topology as the shared fill.
    //
    // The brush only says where to start, and every connected match ends at strength 1 and all else at 0. So the stroke
    // marks the seeds in `eligible`, and the field, allocated at the first match, serves as the queue until the last
    // search ends (PEWORK-2240).
    stampStroke(window, width, height, points, args.lineWidth, null, eligible);
    let queue: Int32Array | null = null;
    for (let seedIndex = 0; seedIndex < eligible.length; seedIndex++) {
      if (eligible[seedIndex] !== 4) continue;
      if (!matchesSampleColor(data, seedIndex, sampleColor, distanceSquared)) {
        eligible[seedIndex] = 2;
        continue;
      }

      if (!queue) {
        coverage = new Float32Array(width * height);
        queue = new Int32Array(coverage.buffer);
      }
      hasSeed = true;
      let queueStart = 0;
      let queueEnd = 1;
      queue[0] = seedIndex;
      eligible[seedIndex] = 3;

      while (queueStart < queueEnd) {
        const index = queue[queueStart++];
        if (!matchesSampleColor(data, index, sampleColor, distanceSquared)) {
          eligible[index] = 2;
          continue;
        }

        eligible[index] = 1;
        const x = index % width;
        const y = Math.floor(index / width);

        if (x > 0 && isUnvisited(eligible[index - 1])) {
          eligible[index - 1] = 3;
          queue[queueEnd++] = index - 1;
        }
        if (x < width - 1 && isUnvisited(eligible[index + 1])) {
          eligible[index + 1] = 3;
          queue[queueEnd++] = index + 1;
        }
        if (y > 0 && isUnvisited(eligible[index - width])) {
          eligible[index - width] = 3;
          queue[queueEnd++] = index - width;
        }
        if (y < height - 1 && isUnvisited(eligible[index + width])) {
          eligible[index + width] = 3;
          queue[queueEnd++] = index + width;
        }
      }
    }
    // The blur's input is the region alone. Brush pixels outside it are left out: their coverage would
    // make the same connected island change differently depending on how much non-matching surface
    // the brush happened to cover.
    if (coverage) {
      for (let index = 0; index < coverage.length; index++) coverage[index] = eligible[index] === 1 ? 1 : 0;
    }
  }
  if (!hasSeed || !coverage) return null;

  // Smoothness over whatever each mode produced, so it feathers the edge the user can actually
  // see: the brush's rim under Discontinuous, the region's boundary under Contiguous.
  const blurred = blurStrength(coverage, window.width, window.height, radius);

  let changedPixelCount = 0;
  const next: [number, number, number] = [0, 0, 0];
  for (let index = 0; index < blurred.length; index++) {
    // `Math.min` is what stops a sum of overlapping ones exceeding 1 at a seam.
    blurred[index] = eligible[index] === 1 ? Math.min(1, blurred[index]) : 0;
    const effectiveStrength = blurred[index];
    if (effectiveStrength <= 0) continue;

    const dataIndex = rasterIndex(window, width, index) * 4;
    blendReplacementPixel(
      data[dataIndex],
      data[dataIndex + 1],
      data[dataIndex + 2],
      substitute,
      effectiveStrength,
      alpha,
      next
    );
    if (next[0] !== data[dataIndex] || next[1] !== data[dataIndex + 1] || next[2] !== data[dataIndex + 2])
      changedPixelCount += 1;
  }

  if (changedPixelCount === 0) return null;

  const wholeRaster = window.width === width && window.height === height;
  return { strength: blurred, changedPixelCount, ...(wholeRaster ? {} : { window }) };
};

/**
 * Read `bitmap` back at `size`, like `readSourcePixels()` in `fill`. Return null when the
 * environment cannot supply pixels — which is the read-back refusal, not an error: a tool that
 * cannot read its own destination must change nothing rather than blank what it cannot see.
 */
export const readLayerImageData = (
  bitmap: BitmapSource,
  size: Size,
  region: { x: number; y: number; width: number; height: number } = { x: 0, y: 0, ...size },
  retire: (canvas: OffscreenCanvas) => void = releaseCanvas
): ImageData | null => {
  if (size.width <= 0 || size.height <= 0) return null;

  let sourceCanvas: OffscreenCanvas | null = null;
  try {
    sourceCanvas = new OffscreenCanvas(region.width, region.height);
    const context = sourceCanvas.getContext('2d') as CanvasRenderingContext2D | null;
    if (!context || typeof context.getImageData !== 'function') return null;

    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    // `0 -` keeps a zero offset positive. The scale is that of the whole layer, so a region reads the same pixels.
    context.drawImage(bitmap, 0 - region.x, 0 - region.y, size.width, size.height);

    return context.getImageData(0, 0, region.width, region.height);
  } catch {
    return null;
  } finally {
    // Scratch for this one read, given back now and not at some later collection; the ImageData does not borrow it.
    if (sourceCanvas) retire(sourceCanvas);
  }
};

/**
 * The pixel at `point`, or null outside the image. The click half of the interaction: the user
 * chooses the colour to replace, and this is where it is read.
 */
export const samplePixelAt = (imageData: ImageData, point: Point): RgbaColor | null => {
  const { data, width, height } = imageData;
  const x = Math.floor(point.x);
  const y = Math.floor(point.y);
  // Written as "inside the image" so a NaN coordinate, for which every comparison is false, is refused too. Read
  // as an out-of-range test it would reach `data[NaN]` and return a colour whose channels are all undefined.
  if (!(width > 0 && height > 0 && x >= 0 && y >= 0 && x < width && y < height)) return null;

  const dataIndex = (y * width + x) * 4;

  return { r: data[dataIndex], g: data[dataIndex + 1], b: data[dataIndex + 2], a: data[dataIndex + 3] };
};

/**
 * Writes the plan into a copy of the layer's pixels.
 *
 * `Opacity` is the strength of the substitution, not a canvas `globalAlpha`: a partially replaced
 * pixel keeps part of its ORIGINAL colour, and because Color, Hue and Saturation preserve luminosity,
 * a 50% replacement in those modes is a half-tint of the same shading rather than a half-transparent wash
 * of a solid. Exported so a test can assert the arithmetic on real `ImageData` without a canvas.
 */
export const applyColorReplacementPlan = (
  imageData: ImageData,
  plan: ColorReplacementPlan,
  args: ColorReplacementToolArgs
): ImageData => {
  const { data } = imageData;
  const substitute = createSubstitution(args);
  const alpha = clamp(Number.isFinite(args.alpha) ? args.alpha : 1, 0, 1);
  const next: [number, number, number] = [0, 0, 0];

  for (let index = 0; index < plan.strength.length; index++) {
    const strength = plan.strength[index];
    if (strength <= 0) continue;

    const dataIndex = (plan.window ? rasterIndex(plan.window, imageData.width, index) : index) * 4;
    blendReplacementPixel(data[dataIndex], data[dataIndex + 1], data[dataIndex + 2], substitute, strength, alpha, next);
    data[dataIndex] = next[0];
    data[dataIndex + 1] = next[1];
    data[dataIndex + 2] = next[2];
    // The pixel is a substitution, not an erasure: its own alpha is the source's alpha, and a
    // partially transparent layer stays partially transparent.
  }

  return imageData;
};

/**
 * The processor. `commit: 'raster'` REPLACES the active layer's pixels with the canvas returned
 * here, so the whole layer is drawn back and only the replaced region differs.
 *
 * The same shape as `src/tools/fill.ts`'s `fillLayer`, and for the same reason: a fill that
 * matched nothing is a no-op on the layer rather than a blanking of it. `changedPixelCount` is the
 * check — a plan of null is not enough on its own, because Smoothness can reduce a real plan to
 * nothing.
 */
export const colorReplacement =
  (params: ProcessorToolParams | CreatorToolParams) =>
  (args: ToolArgs): ToolResult => {
    const { size } = params;
    const replacementArgs = args as unknown as ColorReplacementToolArgs;

    // No source bitmap means the `createLayerFromTool` path: a brand-new layer with nothing to
    // replace, so the answer is an empty canvas of the right size.
    if (!('bitmap' in params) || !params.bitmap) return [new OffscreenCanvas(size.width, size.height)];
    if (normalizedOpacity(replacementArgs.alpha) === 0) return [params.bitmap];

    const rasterWidth = Math.max(1, Math.ceil(size.width));
    const rasterHeight = Math.max(1, Math.ceil(size.height));
    if (!isWithinColorReplacementBudget(rasterWidth, rasterHeight)) {
      throw new RangeError(
        `Color Replacement is limited to ${COLOR_REPLACEMENT_MAX_STAGING_PIXELS.toLocaleString()} pixels`
      );
    }

    const imageData = readLayerImageData(params.bitmap, size, undefined, (scratch) => {
      if (!retireScratch(scratch)) {
        throw new OwnedRasterScratchRetirementError(new Error('Color Replacement readback reset was not confirmed'));
      }
    });
    const plan = imageData ? createBoundedColorReplacementPlan(imageData, replacementArgs) : null;
    if (imageData && plan) applyColorReplacementPlan(imageData, plan, replacementArgs);

    // Made only now, so the output never coexists with the readback's own surface.
    const canvas = new OffscreenCanvas(size.width, size.height);
    try {
      const ctx = canvas.getContext('2d')!;
      if (imageData) ctx.putImageData(imageData, 0, 0);
      else ctx.drawImage(params.bitmap, 0, 0, size.width, size.height);
    } catch (error) {
      retireScratch(canvas);
      throw error;
    }

    return [canvas];
  };
