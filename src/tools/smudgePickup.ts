import { clampBrushTipSettings } from '../util/brush-engine.ts';
import {
  smudgeDabs,
  type DirtyRect,
  type FloatRaster,
  type SmudgeBlendMode,
  type SmudgeEngineParams,
} from '../util/smudge-engine.ts';
import { guidedApron, splitLowHigh } from '../util/smudge-guided.ts';
import {
  decodeSrgb8ToLinearPremul,
  encodeLinearPremulToSrgb8Pixel,
  parseHexColorBytes,
  srgb8ToLinearPremulColor,
} from '../util/smudge-linear-color.ts';
import { SMUDGE_DEFAULT_SPACING, emitStrokeDabs, visitStrokeDabs, type Dab } from '../util/smudge-spline.ts';
import type { Size } from '../contexts/general-types.ts';
import { smudge, type SmudgeToolArgs } from './smudge.ts';
import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';

/**
 * Smudge with a carried pickup buffer (see `util/smudge-engine.ts` for the model).
 *
 * This is a drop-in replacement for the `smudge` processor: the same `ProcessorToolParams`,
 * the same `SmudgeToolArgs` fields with the same meaning, the same always-fresh full-size
 * canvas result. Every extra field is optional and defaults to the Photoshop behaviour, so a
 * recorded `smudge` history entry replays through this processor unchanged (it will look
 * different, by design: colour now travels along the whole stroke).
 *
 * It is NOT registered anywhere. Wiring it in is the integrator's change; see the handoff.
 *
 * RESOURCE BUDGET. The engine works on a Float32 copy of the stroke's bounding region, about 37
 * bytes per pixel (about 113 with `preserveTexture`, measured 9 Dec 2026). A long stroke across a big canvas could
 * therefore need gigabytes, so a stroke whose region exceeds the budget below is handed to the
 * shipped `smudge` processor instead of risking an out-of-memory tab. That fallback holds two
 * RGBA8 copies of the stroke's bounding region, 8 bytes per region pixel.
 */
export type SmudgePickupToolArgs = SmudgeToolArgs & {
  /** Start the stroke from the foreground colour, mixed in by `strength`. */
  fingerPainting?: boolean;
  /** Foreground as `#rgb` or `#rrggbb`. Used by Finger Painting. Default black. */
  color?: string;
  /** Default `normal`. */
  mode?: SmudgeBlendMode;
  /** 0-100, default 100: how fully the carried colour replaces the canvas under the tip. */
  flow?: number;
  /** Keep every pixel's alpha and move colour only. */
  preserveAlpha?: boolean;
  /** Strength 100 never fades instead of fading very slowly. */
  infiniteCarry?: boolean;
  /** Smudge only the low-frequency band and keep the surface texture where it is. */
  preserveTexture?: boolean;
  /** Texture split scale in px, 1-16, default 3. */
  textureScale?: number;
  /** 0-100, default 100: how much of the original texture is added back. */
  textureAmount?: number;
};

export const SMUDGE_PICKUP_STRENGTH_SCALE = 100;
export const SMUDGE_PICKUP_FLOW_SCALE = 100;
export const SMUDGE_TEXTURE_SCALE_DEFAULT = 3;
export const SMUDGE_TEXTURE_SCALE_MIN = 1;
export const SMUDGE_TEXTURE_SCALE_MAX = 16;

/** Spacing as a fraction of the diameter. It is a quality constant, not a setting: the decay laws are spacing-invariant. */
export const SMUDGE_PICKUP_SPACING = SMUDGE_DEFAULT_SPACING;

/** Region pixels above which the stroke falls back to the shipped smudge: about 0.9 GB of working memory. */
export const SMUDGE_PICKUP_MAX_REGION_PIXELS = 24_000_000;
/** The same limit with `preserveTexture`, whose guided filter needs about three times the working memory (about 113 bytes per pixel). */
export const SMUDGE_PICKUP_MAX_TEXTURE_REGION_PIXELS = 8_000_000;

export type PixelRect = { x: number; y: number; width: number; height: number };

export type SmudgePickupPlan = {
  /** Dabs in DOCUMENT coordinates. */
  dabs: Dab[];
  /** Leading dabs that appending a point should not change (`emitResumableStrokeDabs`). Only a preview session reads it. */
  stableDabCount?: number;
  /** The only part of the canvas that has to be read and written back. */
  region: PixelRect;
  diameter: number;
  hardness: number;
  strength: number;
  flow: number;
  textureRadius: number;
  textureAmount: number;
};

const clampNumber = (value: number | undefined, min: number, max: number, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

/** Pixels beyond the outermost dab centre that a dab can read: tip radius, bicubic taps, phase, slack. */
export const SAMPLING_MARGIN_PAD = 6;

/**
 * Decide what a stroke touches, WITHOUT looking at pixels.
 *
 * Returns `null` when the stroke is the identity (no points, 0% strength, or an empty path),
 * so the caller can skip the read-back altogether.
 */
export const planSmudgePickup = (args: SmudgePickupToolArgs, canvas: Size): SmudgePickupPlan | null => {
  const width = Math.max(0, Math.floor(Number.isFinite(canvas.width) ? canvas.width : 0));
  const height = Math.max(0, Math.floor(Number.isFinite(canvas.height) ? canvas.height : 0));
  if (width === 0 || height === 0 || !Array.isArray(args.points) || args.points.length === 0) return null;

  const tip = clampBrushTipSettings({ size: args.size, hardness: args.hardness });
  const strength = clampNumber(args.strength, 0, SMUDGE_PICKUP_STRENGTH_SCALE, 0) / SMUDGE_PICKUP_STRENGTH_SCALE;
  if (!(strength > 0)) return null;

  const dabs = emitStrokeDabs(args.points, { diameter: tip.size, spacing: SMUDGE_PICKUP_SPACING });
  if (dabs.length === 0) return null;

  const textureOn = args.preserveTexture === true;
  const textureSigma = clampNumber(
    args.textureScale,
    SMUDGE_TEXTURE_SCALE_MIN,
    SMUDGE_TEXTURE_SCALE_MAX,
    SMUDGE_TEXTURE_SCALE_DEFAULT
  );
  const textureRadius = textureOn ? Math.ceil(2 * textureSigma) : 0;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const dab of dabs) {
    minX = Math.min(minX, dab.x);
    minY = Math.min(minY, dab.y);
    maxX = Math.max(maxX, dab.x);
    maxY = Math.max(maxY, dab.y);
  }

  const margin = Math.ceil(tip.size / 2) + SAMPLING_MARGIN_PAD + (textureOn ? guidedApron(textureRadius) : 0);
  const left = Math.max(0, Math.floor(minX) - margin);
  const top = Math.max(0, Math.floor(minY) - margin);
  const right = Math.min(width - 1, Math.ceil(maxX) + margin);
  const bottom = Math.min(height - 1, Math.ceil(maxY) + margin);
  if (right < left || bottom < top) return null;

  return {
    dabs,
    region: { x: left, y: top, width: right - left + 1, height: bottom - top + 1 },
    diameter: tip.size,
    hardness: tip.hardness,
    strength,
    flow: clampNumber(args.flow, 0, SMUDGE_PICKUP_FLOW_SCALE, SMUDGE_PICKUP_FLOW_SCALE) / SMUDGE_PICKUP_FLOW_SCALE,
    textureRadius,
    textureAmount: clampNumber(args.textureAmount, 0, 100, 100) / 100,
  };
};

/** The engine parameters of a planned stroke, shared by the full render and the resumed preview. */
export const smudgeEngineParams = (plan: SmudgePickupPlan, args: SmudgePickupToolArgs): SmudgeEngineParams => {
  const [r, g, b] = parseHexColorBytes(args.color ?? '#000000');
  return {
    diameter: plan.diameter,
    hardness: plan.hardness,
    strength: plan.strength,
    flow: plan.flow,
    fingerPainting: args.fingerPainting === true,
    foreground: srgb8ToLinearPremulColor(r, g, b),
    infiniteCarry: args.infiniteCarry === true,
    mode: args.mode ?? 'normal',
    preserveAlpha: args.preserveAlpha === true,
  };
};

/**
 * Run a planned stroke over `pixels`, the straight-alpha sRGB8 RGBA bytes of `plan.region`
 * (so `region.width * region.height * 4` long). Modifies `pixels` in place and returns the
 * dirty rectangle in REGION coordinates, or `null` if nothing changed.
 *
 * Only pixels a dab wrote are re-encoded; every other byte is exactly what came in.
 */
export const applySmudgePickupToRegion = (
  pixels: Uint8ClampedArray,
  plan: SmudgePickupPlan,
  args: SmudgePickupToolArgs,
  /**
   * Optional sRGB8 RGBA bytes of the region to pick colour up from instead of `pixels`, the same
   * size: Sample All Layers passes the document composite here. `pixels` is still what is written.
   */
  pickupPixels?: Uint8ClampedArray
): DirtyRect | null => {
  const { width, height } = plan.region;
  const pixelCount = width * height;
  if (pixels.length < pixelCount * 4) return null;
  if (pickupPixels && pickupPixels.length < pixelCount * 4) return null;

  // The raster carries the region's origin and the dabs stay in layer coordinates, so the floats do not
  // depend on which region a stroke happens to need (`FloatRaster.x`).
  const raster: FloatRaster = {
    width,
    height,
    data: new Float32Array(pixelCount * 4),
    x: plan.region.x,
    y: plan.region.y,
  };
  decodeSrgb8ToLinearPremul(pixels, raster.data, pixelCount);
  let pickupRaster: Float32Array | undefined;
  if (pickupPixels) {
    pickupRaster = new Float32Array(pixelCount * 4);
    decodeSrgb8ToLinearPremul(pickupPixels, pickupRaster, pixelCount);
  }

  const original = args.preserveTexture === true ? raster.data : null;
  let high: Float32Array | null = null;
  if (original) {
    const split = splitLowHigh(original, width, height, {
      radius: plan.textureRadius,
      splitAlpha: args.preserveAlpha !== true,
    });
    raster.data = split.low;
    high = split.high;
  }

  const touched = new Uint8Array(pixelCount);
  const result = smudgeDabs(raster, plan.dabs, {
    ...smudgeEngineParams(plan, args),
    touched,
    ...(pickupRaster ? { pickupRaster } : {}),
  });
  if (!result.dirty) return null;

  for (let pixel = 0; pixel < pixelCount; pixel++) {
    if (touched[pixel] === 0) continue;
    const index = pixel * 4;

    if (high) {
      // Add the original texture back on top of the smudged low band, then restore the
      // premultiplication invariant the sum can break at an edge.
      const amount = plan.textureAmount;
      const a = Math.min(1, Math.max(0, raster.data[index + 3] + high[index + 3] * amount));
      raster.data[index + 3] = a;
      for (let channel = 0; channel < 3; channel++) {
        raster.data[index + channel] = Math.min(
          a,
          Math.max(0, raster.data[index + channel] + high[index + channel] * amount)
        );
      }
    }

    encodeLinearPremulToSrgb8Pixel(raster.data, index, pixels, index);
  }

  return result.dirty;
};

/**
 * Convenience over `planSmudgePickup` + `applySmudgePickupToRegion` for a FULL-canvas RGBA8
 * buffer (`width * height * 4` bytes): crops the stroke region, runs it, writes it back.
 * Returns the dirty rectangle in canvas coordinates, or `null` if nothing changed.
 */
export const smudgePickupRgba8InPlace = (
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  args: SmudgePickupToolArgs
): DirtyRect | null => {
  if (pixels.length < width * height * 4) return null;
  const plan = planSmudgePickup(args, { width, height });
  if (!plan) return null;

  const { x, y, width: regionWidth, height: regionHeight } = plan.region;
  const region = new Uint8ClampedArray(regionWidth * regionHeight * 4);
  for (let row = 0; row < regionHeight; row++) {
    region.set(
      pixels.subarray(((y + row) * width + x) * 4, ((y + row) * width + x + regionWidth) * 4),
      row * regionWidth * 4
    );
  }

  const dirty = applySmudgePickupToRegion(region, plan, args);
  if (!dirty) return null;

  for (let row = 0; row < regionHeight; row++) {
    pixels.set(region.subarray(row * regionWidth * 4, (row + 1) * regionWidth * 4), ((y + row) * width + x) * 4);
  }

  return { left: dirty.left + x, top: dirty.top + y, right: dirty.right + x, bottom: dirty.bottom + y };
};

/** Whether the planned region fits the working-memory budget of the pickup engine. */
export const smudgePickupWithinBudget = (plan: SmudgePickupPlan, args: SmudgePickupToolArgs): boolean =>
  plan.region.width * plan.region.height <=
  (args.preserveTexture === true ? SMUDGE_PICKUP_MAX_TEXTURE_REGION_PIXELS : SMUDGE_PICKUP_MAX_REGION_PIXELS);

/**
 * Texel visits at which a Smudge stroke is "slow" and the editor warns before running it. This is a
 * UI threshold only: it never changes how a stroke is rendered, replayed or recorded.
 *
 * Measured cost is about 105 to 190 ns per texel visit (Node, desktop CPU), so 64 million visits is
 * roughly 7 to 12 seconds. It sits below the 10 to 20 seconds a user will sit through, so the warning
 * appears before the wait becomes unreasonable rather than after.
 */
export const SMUDGE_SLOW_STROKE_TEXELS = 64_000_000;

/** Seconds per texel visit used for the time quoted to the user: the middle of the measured 105 to 190 ns range. */
const SMUDGE_SECONDS_PER_TEXEL = 150e-9;

/** The distance beyond the tip radius that the pickup disc of one dab reaches. */
const SMUDGE_PICKUP_RADIUS_PAD = 3;

/**
 * Texel visits one stroke costs: per dab, one visit for each texel of the pickup disc (radius
 * `diameter / 2 + 3`) and of the deposit disc (radius `diameter / 2`). Plain arithmetic over the dab
 * count, no allocation.
 *
 * With `preserveTexture` the guided filter adds cost this estimate does not count; no number is
 * invented for it here.
 */
export const estimateSmudgePickupWork = (plan: Pick<SmudgePickupPlan, 'dabs' | 'diameter'>): number => {
  const radius = plan.diameter / 2;
  const pickupRadius = radius + SMUDGE_PICKUP_RADIUS_PAD;
  const perDab = Math.round(Math.PI * pickupRadius * pickupRadius) + Math.round(Math.PI * radius * radius);
  return perDab * plan.dabs.length;
};

/**
 * Estimate the same work as the planner without retaining its dab objects. The guard still checks
 * the dab bounds against the canvas, since a wholly clipped stroke is an identity.
 */
const measureSmudgeStrokeWork = (args: SmudgePickupToolArgs, canvas: Size, stopAbove?: number): number => {
  const width = Math.max(0, Math.floor(Number.isFinite(canvas.width) ? canvas.width : 0));
  const height = Math.max(0, Math.floor(Number.isFinite(canvas.height) ? canvas.height : 0));
  if (
    !width ||
    !height ||
    !Array.isArray(args.points) ||
    !args.points.length ||
    !(clampNumber(args.strength, 0, SMUDGE_PICKUP_STRENGTH_SCALE, 0) > 0)
  )
    return 0;
  const tip = clampBrushTipSettings({ size: args.size, hardness: args.hardness });
  const sigma = clampNumber(
    args.textureScale,
    SMUDGE_TEXTURE_SCALE_MIN,
    SMUDGE_TEXTURE_SCALE_MAX,
    SMUDGE_TEXTURE_SCALE_DEFAULT
  );
  const margin =
    Math.ceil(tip.size / 2) +
    SAMPLING_MARGIN_PAD +
    (args.preserveTexture === true ? guidedApron(Math.ceil(2 * sigma)) : 0);
  const radius = tip.size / 2;
  const pickupRadius = radius + SMUDGE_PICKUP_RADIUS_PAD;
  const perDab = Math.round(Math.PI * pickupRadius * pickupRadius) + Math.round(Math.PI * radius * radius);
  let count = 0;
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  const intersects = (): boolean =>
    !(
      Math.min(width - 1, Math.ceil(maxX) + margin) < Math.max(0, Math.floor(minX) - margin) ||
      Math.min(height - 1, Math.ceil(maxY) + margin) < Math.max(0, Math.floor(minY) - margin)
    );
  // Bounds expand monotonically for finite geometry. Extreme coordinates use the
  // full walk because intermediate arithmetic can overflow.
  const canStop = stopAbove !== undefined && args.points.every((p) => Math.abs(p.x) <= 1e9 && Math.abs(p.y) <= 1e9);
  visitStrokeDabs(
    args.points,
    { diameter: tip.size, spacing: SMUDGE_PICKUP_SPACING },
    (x, y) => {
      count++;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    },
    canStop ? () => count * perDab > stopAbove! && intersects() : undefined
  );
  return count && intersects() ? perDab * count : 0;
};

/** Estimate the planner's work without retaining dab objects. */
export const estimateSmudgeStrokeWork = (args: SmudgePickupToolArgs, canvas: Size): number =>
  measureSmudgeStrokeWork(args, canvas);

/** Decide the strict threshold without walking remaining dabs after a crossing. */
export const smudgeStrokeExceedsWork = (args: SmudgePickupToolArgs, canvas: Size, threshold: number): boolean =>
  measureSmudgeStrokeWork(args, canvas, threshold) > threshold;

/** Seconds a stroke of `texels` visits will take at 150 ns each, rounded UP to a multiple of 5 and never below 5. */
export const estimateSmudgeSeconds = (texels: number): number => {
  const seconds = Number.isFinite(texels) ? texels * SMUDGE_SECONDS_PER_TEXEL : 0;
  return Math.max(5, Math.ceil(seconds / 5) * 5);
};

/**
 * Whether the stroke in `args` is heavy enough to freeze the editor for longer than a user will wait.
 * Plans only (no pixels are read), so it is cheap to ask on every pointer move. A stroke the planner
 * calls the identity is never slow.
 */
export const smudgeStrokeIsSlow = (args: SmudgePickupToolArgs, canvas: Size): boolean => {
  const plan = planSmudgePickup(args, canvas);
  return plan !== null && estimateSmudgePickupWork(plan) > SMUDGE_SLOW_STROKE_TEXELS;
};

/** `Size` reduced to the integer extents a pixel buffer can address. */
const extent = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);

/**
 * The processor. Like `smudge` it always returns a FRESH full-size canvas (the layer preview
 * assigns it to `tmpCanvas`, so returning the source object would show no edit), and falls back
 * to the plain source when there is no pixel read-back to drag colour through.
 *
 * Like `smudge` it reads and writes back only the stroke's bounding region, not the whole
 * layer, so the cost follows the stroke and not the document.
 */
export const smudgePickup =
  ({ bitmap, size }: ProcessorToolParams) =>
  (args: SmudgePickupToolArgs): ToolResult => {
    const plan = planSmudgePickup(args, { width: extent(size.width), height: extent(size.height) });
    // Decided before any allocation: a stroke too large for the engine never builds its canvas here.
    if (plan && !smudgePickupWithinBudget(plan, args)) return smudge({ bitmap, size })(args);

    const canvas = new OffscreenCanvas(size.width, size.height);
    const ctx = canvas.getContext('2d')!;

    ctx.drawImage(bitmap, 0, 0);

    if (!Array.isArray(args.points) || args.points.length === 0) return [canvas];
    if (typeof ctx.getImageData !== 'function' || typeof ctx.putImageData !== 'function') return [canvas];
    if (!plan) return [canvas];

    const { x, y, width, height } = plan.region;
    const image = ctx.getImageData(x, y, width, height);
    // A read-back that does not honour the requested rectangle cannot be written back to it.
    if (image.width !== width || image.height !== height) return [canvas];

    if (applySmudgePickupToRegion(image.data, plan, args)) ctx.putImageData(image, x, y);

    return [canvas];
  };
