/**
 * Smudge pickup engine: pure, DOM-free, deterministic.
 *
 * Why this exists. The shipped `smudge` tool reads the immutable SOURCE one dab-step behind
 * every dab, so a texel can move at most one step in total and a drag leaves a short stub, not
 * a trail; and with nothing carried between dabs, "Finger Painting" has nothing to start from.
 * This engine instead keeps a brush-local PICKUP buffer `B` that travels with the brush:
 *
 *   first dab   B0 = (1 - g0) * canvas + g0 * foreground          g0 = strength if Finger Painting else 0
 *   later dabs  Bk = (1 - gr) * (r * Bk-1 + (1 - r) * canvas) + gr * foreground
 *   deposit     canvas = mix(canvas, Bk, 1 - (1 - tip(x) * flow * selection) ^ (step / ref))
 *
 * `canvas` in the pickup lines is the raster FROZEN at stroke start (see `pickupSource`): reading
 * the live raster instead makes the carried colour chase its own deposits, and the amount of
 * chasing is proportional to the dab spacing. The deposit exponent compensates the dab spacing
 * for the same reason (a pixel at the soft rim of the tip is crossed by more dabs when they are
 * denser). Both are what make the stroke spacing-invariant, measured by a test.
 *
 * `B` is STATIONARY in brush space: texel `(i, j)` always means "the point `(i, j) - c` from the
 * brush centre". The brush moves, `B` is not re-centred on a pixel grid and not shifted, so a
 * carried colour is only resampled where the canvas is read (the pickup) and where it is
 * written (the deposit), never merely because time passed. `r` is the retention and depends on
 * the arc length of the step, so the trail length is independent of dab spacing.
 *
 * Colour space: `raster` is LINEAR-LIGHT PREMULTIPLIED RGBA floats (see `smudge-linear-color`).
 * Mixing in that space is what keeps a red-to-green smear from going through a dark muddy
 * middle, which mixing gamma-encoded bytes does.
 */

import { tipAlphaAt } from './brush-engine.ts';
import { ALPHA_EPSILON, linearRgbToOklab, oklabToGamutLinearRgb } from './smudge-linear-color.ts';
import { catmullRomWeights, sampleCatmullRomWeighted } from './smudge-bicubic.ts';
import { SMUDGE_REFERENCE_TRAVEL, compensatedRate, smudgeRetention, type Dab } from './smudge-spline.ts';

export type SmudgeBlendMode = 'normal' | 'darken' | 'lighten' | 'hue' | 'saturation' | 'color' | 'luminosity';

export type FloatRaster = {
  width: number;
  height: number;
  /** Linear-light premultiplied RGBA, `width * height * 4` floats. Modified in place. */
  data: Float32Array;
  /**
   * Whole-pixel position of the raster's pixel (0, 0) in the space the dabs are given in; default 0.
   * The arithmetic on a dab's coordinates never sees it, so the same dabs over the same pixels give
   * bit-identical floats whichever window of the layer the raster covers. Shifting the DABS into the
   * window instead rounds each one differently for every window origin.
   */
  x?: number;
  y?: number;
};

export type SmudgeEngineParams = {
  /** Tip diameter in px. */
  diameter: number;
  /** 0-100, same meaning as the brush engine's hardness. */
  hardness: number;
  /** 0-1. Retention of carried colour over the reference travel (and the Finger Painting start mix). */
  strength: number;
  /** 0-1 deposit weight per reference travel. Default 1. */
  flow?: number;
  /** 0-1 per reference travel: how much foreground is mixed into the pickup after the first dab. Default 0. */
  colorRate?: number;
  /** Start each stroke from the foreground colour (mixed by `strength`). */
  fingerPainting?: boolean;
  /** Linear-light premultiplied foreground. Required for Finger Painting and `colorRate`. */
  foreground?: readonly [number, number, number, number];
  /** Let strength 1 mean "never fade". */
  infiniteCarry?: boolean;
  mode?: SmudgeBlendMode;
  /** Keep every pixel's alpha; only colour moves. */
  preserveAlpha?: boolean;
  /** Allow channel values above 1 (no upper clamp, no upper gamut clip). */
  sceneReferred?: boolean;
  /**
   * Where the pickup reads from. `snapshot` (default) freezes the raster when the stroke starts,
   * which makes the carried colour a pure function of the PATH, so the result does not depend
   * on dab spacing and a stroke crossing itself cannot feed back on itself. `live` reads the
   * raster as the stroke has already modified it; that is how a stamped brush would behave, but
   * the trail then depends on the dab spacing.
   */
  pickupSource?: 'snapshot' | 'live';
  /**
   * A frozen raster to pick up from instead of `raster`, with its size and layout
   * (`width * height * 4` linear-light premultiplied floats). Overrides `pickupSource`. Sample All
   * Layers passes the visible document composite at stroke start here, so the colour is read from
   * every layer and deposited on this one.
   */
  pickupRaster?: Float32Array;
  /** Optional per-pixel coverage 0-1, `width * height`: a mask on the finished stroke. 0 means untouchable. */
  selection?: Float32Array;
  /** Optional out-mask, `width * height`: set to 1 for every pixel a dab wrote. */
  touched?: Uint8Array;
};

export type DirtyRect = { left: number; top: number; right: number; bottom: number };

export type SmudgeResult = {
  dabCount: number;
  /** Inclusive pixel bounds of everything written, or `null` if nothing was. */
  dirty: DirtyRect | null;
};

/** Largest tip the engine will allocate pickup buffers for; far above any real brush. */
export const SMUDGE_MAX_DIAMETER = 1500;

/** Oklab chroma below which a colour is treated as grey: it has no meaningful hue angle. */
const ACHROMATIC_CHROMA = 1e-4;

/** Texels read past the tip radius: 2 bicubic taps plus the phase fraction and one of slack. */
const PICKUP_REACH_PAD = 3;

const clamp01 = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

const scratchLabDst = new Float64Array(3);
const scratchLabSrc = new Float64Array(3);
const scratchRgb = new Float64Array(3);

/**
 * Mix the carried colour `b` into pixel `index` of `data` with weight `weight`.
 * Writes the result back to `data`. All inputs/outputs are premultiplied linear.
 */
const compositeDeposit = (
  data: Float32Array,
  index: number,
  b: Float32Array,
  weight: number,
  mode: SmudgeBlendMode,
  preserveAlpha: boolean,
  hdr: boolean
): void => {
  const dr = data[index];
  const dg = data[index + 1];
  const db = data[index + 2];
  const da = data[index + 3];
  const sa = b[3];

  let tr = b[0];
  let tg = b[1];
  let tb = b[2];
  const ta = sa;

  // The channel-wise and perceptual modes compare COLOURS, so they must unpremultiply; a pixel
  // (or carried colour) with no coverage has no colour and just takes the plain mix.
  if (mode !== 'normal' && da > ALPHA_EPSILON && sa > ALPHA_EPSILON) {
    const ur = dr / da;
    const ug = dg / da;
    const ub = db / da;
    const vr = b[0] / sa;
    const vg = b[1] / sa;
    const vb = b[2] / sa;

    if (mode === 'darken') {
      tr = Math.min(ur, vr) * sa;
      tg = Math.min(ug, vg) * sa;
      tb = Math.min(ub, vb) * sa;
    } else if (mode === 'lighten') {
      tr = Math.max(ur, vr) * sa;
      tg = Math.max(ug, vg) * sa;
      tb = Math.max(ub, vb) * sa;
    } else {
      linearRgbToOklab(ur, ug, ub, scratchLabDst);
      linearRgbToOklab(vr, vg, vb, scratchLabSrc);
      // Luminosity: the carried lightness over the canvas's own chroma. Color: the reverse.
      // Hue and Saturation split Color in polar (Oklch) form: Hue takes the carried hue angle at
      // the canvas's own lightness and chroma, Saturation the carried chroma at the canvas's own
      // lightness and hue. An achromatic operand has no hue to give or keep, so a grey carried
      // colour leaves the hue alone and a grey canvas pixel cannot take a saturation.
      if (mode === 'luminosity') {
        oklabToGamutLinearRgb(scratchLabSrc[0], scratchLabDst[1], scratchLabDst[2], hdr, scratchRgb);
      } else if (mode === 'hue' || mode === 'saturation') {
        const dstChroma = Math.hypot(scratchLabDst[1], scratchLabDst[2]);
        const srcChroma = Math.hypot(scratchLabSrc[1], scratchLabSrc[2]);
        let a = scratchLabDst[1];
        let b = scratchLabDst[2];
        if (mode === 'hue' && srcChroma > ACHROMATIC_CHROMA) {
          a = (scratchLabSrc[1] / srcChroma) * dstChroma;
          b = (scratchLabSrc[2] / srcChroma) * dstChroma;
        } else if (mode === 'saturation' && dstChroma > ACHROMATIC_CHROMA) {
          a = (scratchLabDst[1] / dstChroma) * srcChroma;
          b = (scratchLabDst[2] / dstChroma) * srcChroma;
        }
        oklabToGamutLinearRgb(scratchLabDst[0], a, b, hdr, scratchRgb);
      } else {
        oklabToGamutLinearRgb(scratchLabDst[0], scratchLabSrc[1], scratchLabSrc[2], hdr, scratchRgb);
      }
      tr = scratchRgb[0] * sa;
      tg = scratchRgb[1] * sa;
      tb = scratchRgb[2] * sa;
    }
  }

  let r = dr + (tr - dr) * weight;
  let g = dg + (tg - dg) * weight;
  let bl = db + (tb - db) * weight;
  let a = da + (ta - da) * weight;

  if (preserveAlpha) {
    if (a > ALPHA_EPSILON) {
      const scale = da / a;
      r *= scale;
      g *= scale;
      bl *= scale;
      a = da;
    } else {
      // The mix left no coverage to take a colour from: keep the pixel exactly as it was.
      r = dr;
      g = dg;
      bl = db;
      a = da;
    }
  }

  if (!hdr) {
    a = a < 0 ? 0 : a > 1 ? 1 : a;
    r = r < 0 ? 0 : r > a ? a : r;
    g = g < 0 ? 0 : g > a ? a : g;
    bl = bl < 0 ? 0 : bl > a ? a : bl;
  } else {
    a = a < 0 ? 0 : a;
    r = r < 0 ? 0 : r;
    g = g < 0 ? 0 : g;
    bl = bl < 0 ? 0 : bl;
  }

  if (Number.isFinite(r + g + bl + a)) {
    data[index] = r;
    data[index + 1] = g;
    data[index + 2] = bl;
    data[index + 3] = a;
  }
};

/** `SmudgeEngineParams` reduced to the clamped values the dab loop uses. */
export type SmudgeRun = Readonly<{
  strength: number;
  colorRate: number;
  flow: number;
  fingerPainting: boolean;
  diameter: number;
  hardness: number;
  hdr: boolean;
  mode: SmudgeBlendMode;
  preserveAlpha: boolean;
  infiniteCarry: boolean;
  foreground: readonly [number, number, number, number];
}>;

/** Clamp the parameters, or `null` when they make every stroke the identity. */
export const resolveSmudgeRun = (params: SmudgeEngineParams): SmudgeRun | null => {
  const strength = clamp01(params.strength);
  const colorRate = clamp01(params.colorRate ?? 0);
  const flow = params.flow === undefined ? 1 : clamp01(params.flow);
  const fingerPainting = params.fingerPainting === true && params.foreground !== undefined;
  // Strength 0 is the identity, as it is for the shipped tool: nothing carried, nothing to add.
  if (!(strength > 0) && !(colorRate > 0 && params.foreground)) return null;
  if (!(flow > 0)) return null;

  const diameter = Number.isFinite(params.diameter) ? Math.min(SMUDGE_MAX_DIAMETER, Math.max(1, params.diameter)) : 1;
  const hardness = Number.isFinite(params.hardness) ? Math.min(100, Math.max(0, params.hardness)) : 100;

  return {
    strength,
    colorRate,
    flow,
    fingerPainting,
    diameter,
    hardness,
    hdr: params.sceneReferred === true,
    mode: params.mode ?? 'normal',
    preserveAlpha: params.preserveAlpha === true,
    infiniteCarry: params.infiniteCarry === true,
    foreground: params.foreground ?? [0, 0, 0, 0],
  };
};

/** What the brush holds between two dabs: with the raster, the whole state of an unfinished stroke. */
export type SmudgeCarry = {
  previous: Float32Array;
  next: Float32Array;
  /** Dabs already run; 0 means the next one is the first of the stroke. */
  dabCount: number;
};

const carrySize = (diameter: number): number => Math.ceil(diameter) + 4;

export const createSmudgeCarry = ({ diameter }: SmudgeRun): SmudgeCarry => {
  const length = carrySize(diameter) ** 2 * 4;
  return { previous: new Float32Array(length), next: new Float32Array(length), dabCount: 0 };
};

/** Bytes of ONE of a carry's two buffers. */
export const smudgeCarryBytes = ({ diameter }: SmudgeRun): number => carrySize(diameter) ** 2 * 16;

/** Make `target` hold the same brush state as `source`. `next` is scratch the following dab overwrites. */
export const copySmudgeCarry = (source: SmudgeCarry, target: SmudgeCarry): void => {
  target.previous.set(source.previous);
  target.dabCount = source.dabCount;
};

/** Grow `rect` to hold `other`; either may be `null`. */
export const unionDirty = (rect: DirtyRect | null, other: DirtyRect | null): DirtyRect | null => {
  if (!rect || !other) return rect ?? other;
  return {
    left: Math.min(rect.left, other.left),
    top: Math.min(rect.top, other.top),
    right: Math.max(rect.right, other.right),
    bottom: Math.max(rect.bottom, other.bottom),
  };
};

/**
 * Run the dabs against `raster`, in place.
 *
 * Deterministic: the same raster, dabs and parameters give bit-identical output, which is what
 * lets a stroke be replayed from its recorded arguments.
 */
export const smudgeDabs = (raster: FloatRaster, dabs: readonly Dab[], params: SmudgeEngineParams): SmudgeResult => {
  const empty: SmudgeResult = { dabCount: 0, dirty: null };
  if (dabs.length === 0 || raster.width < 1 || raster.height < 1) return empty;
  const run = resolveSmudgeRun(params);
  if (!run) return empty;

  const { width, height, data } = raster;
  if (params.pickupRaster && params.pickupRaster.length !== data.length) {
    throw new RangeError(`smudgeDabs: pickupRaster holds ${params.pickupRaster.length} floats, raster ${data.length}`);
  }
  const pickupData = params.pickupRaster ?? (params.pickupSource === 'live' ? data : data.slice());
  // The pre-stroke pixels, needed once to feather a fractional selection back out at the end. An
  // external pickup raster is not this raster's pre-stroke state, so it is never reused for this.
  const ownSnapshot = pickupData !== data && pickupData !== params.pickupRaster;
  const original = params.selection ? (ownSnapshot ? pickupData : data.slice()) : null;
  const touchedMask = params.touched ?? (params.selection ? new Uint8Array(width * height) : null);
  const carry = createSmudgeCarry(run);
  const dirty = advanceSmudgeDabs(raster, dabs, 0, dabs.length, run, carry, {
    pickupData,
    selection: params.selection,
    touched: touchedMask,
  });

  if (original && touchedMask && params.selection && dirty) {
    for (let y = dirty.top; y <= dirty.bottom; y++) {
      for (let x = dirty.left; x <= dirty.right; x++) {
        const pixel = y * width + x;
        if (touchedMask[pixel] === 0) continue;
        const coverage = clamp01(params.selection[pixel]);
        if (coverage >= 1) continue;
        for (let channel = 0; channel < 4; channel++) {
          const index = pixel * 4 + channel;
          data[index] = original[index] + (data[index] - original[index]) * coverage;
        }
      }
    }
  }

  return { dabCount: carry.dabCount, dirty };
};

/**
 * Run `dabs[start..end)` from the brush state in `carry`, leaving the state after them in `carry`
 * and in `raster`. Running a stroke in consecutive pieces is bit-identical to running it at once,
 * provided `pickupData` stays the pre-stroke raster. Returns the raster-relative bounds written.
 *
 * This is the stroke BEFORE a selection's fractional coverage is blended in: `smudgeDabs` applies
 * that once, after the last dab, and a caller resuming a stroke must do the same.
 */
export const advanceSmudgeDabs = (
  raster: FloatRaster,
  dabs: readonly Dab[],
  start: number,
  end: number,
  run: SmudgeRun,
  carry: SmudgeCarry,
  buffers: { pickupData: Float32Array; selection?: Float32Array; touched: Uint8Array | null }
): DirtyRect | null => {
  const { width, height, data } = raster;
  const offsetX = raster.x ?? 0;
  const offsetY = raster.y ?? 0;
  const { strength, colorRate, flow, fingerPainting, diameter, hardness, hdr, mode, preserveAlpha, foreground } = run;
  const { pickupData, selection, touched: touchedMask } = buffers;
  const radius = diameter / 2;
  const size = carrySize(diameter);
  const center = (size - 1) / 2;
  const reach = radius + PICKUP_REACH_PAD;
  const sampled = new Float32Array(4);
  const carried = new Float32Array(4);
  const weightsX = new Float64Array(4);
  const weightsY = new Float64Array(4);
  const depositX = new Float64Array(4);
  const depositY = new Float64Array(4);

  let dirty: DirtyRect | null = null;

  for (let dabIndex = start; dabIndex < end; dabIndex++) {
    const dab = dabs[dabIndex];
    if (!Number.isFinite(dab.x) || !Number.isFinite(dab.y)) continue;
    const isFirst = carry.dabCount === 0;
    carry.dabCount += 1;
    const pickup = carry.next;
    const held = carry.previous;

    // --- 1. Pickup: read the canvas under the tip BEFORE this dab writes anything. -------------
    // Every texel is sampled at the same sub-pixel phase, so the weights are computed once.
    const originX = dab.x - center;
    const originY = dab.y - center;
    const baseX = Math.floor(originX);
    const baseY = Math.floor(originY);
    catmullRomWeights(originX - baseX, weightsX);
    catmullRomWeights(originY - baseY, weightsY);

    const retention = isFirst ? 0 : smudgeRetention(strength, dab.step, diameter, run.infiniteCarry);
    const startMix = isFirst ? (fingerPainting ? strength : 0) : compensatedRate(colorRate, dab.step, diameter);

    for (let j = 0; j < size; j++) {
      const dy = j - center;
      if (Math.abs(dy) > reach) continue;
      const half = Math.sqrt(reach * reach - dy * dy);
      const iStart = Math.max(0, Math.ceil(center - half));
      const iEnd = Math.min(size - 1, Math.floor(center + half));

      for (let i = iStart; i <= iEnd; i++) {
        sampleCatmullRomWeighted(
          pickupData,
          width,
          height,
          baseX + i - offsetX,
          baseY + j - offsetY,
          weightsX,
          weightsY,
          sampled,
          0,
          hdr
        );
        const slot = (j * size + i) * 4;

        for (let channel = 0; channel < 4; channel++) {
          const fromCanvas = sampled[channel];
          const carriedValue = isFirst ? fromCanvas : retention * held[slot + channel] + (1 - retention) * fromCanvas;
          pickup[slot + channel] =
            startMix > 0 ? (1 - startMix) * carriedValue + startMix * foreground[channel] : carriedValue;
        }
      }
    }

    // A plain click with nothing to start from carries the canvas itself: depositing it would
    // only resample the canvas twice. Finger Painting deposits its foreground even on a click.
    const depositsNow = !isFirst || startMix > 0;
    carry.previous = pickup;
    carry.next = held;
    if (!depositsNow) continue;

    // --- 2. Deposit: write the carried colour under the tip. ------------------------------------
    // Travel, in reference lengths, that this dab stands for; the first dab has travelled none
    // yet and counts as one reference length so that a click deposits at its full strength.
    const travel = isFirst ? 1 : dab.step / (SMUDGE_REFERENCE_TRAVEL * diameter);
    if (!(travel > 0)) continue;

    const phaseX = center - dab.x;
    const phaseY = center - dab.y;
    const depositBaseX = Math.floor(phaseX);
    const depositBaseY = Math.floor(phaseY);
    catmullRomWeights(phaseX - depositBaseX, depositX);
    catmullRomWeights(phaseY - depositBaseY, depositY);

    const left = Math.max(0, Math.ceil(dab.x - radius) - offsetX);
    const right = Math.min(width - 1, Math.floor(dab.x + radius) - offsetX);
    const top = Math.max(0, Math.ceil(dab.y - radius) - offsetY);
    const bottom = Math.min(height - 1, Math.floor(dab.y + radius) - offsetY);

    for (let row = top; row <= bottom; row++) {
      const y = row + offsetY;
      for (let column = left; column <= right; column++) {
        const x = column + offsetX;
        const distance = Math.hypot(x - dab.x, y - dab.y);
        const tip = tipAlphaAt(distance, radius, hardness);
        if (!(tip > 0)) continue;

        const pixel = row * width + column;
        const coverage = selection ? clamp01(selection[pixel]) : 1;
        // A selection is a mask on the finished stroke (applied after the last dab), so it only
        // gates here: folding a fractional coverage into every dab would let overlapping dabs
        // saturate a half-selected pixel up to fully smudged.
        if (!(coverage > 0)) continue;
        const perReference = tip * flow;
        if (!(perReference > 0)) continue;
        // 1 - (1 - w)^travel: equals `w` over one reference length and composes across dabs.
        const weight =
          perReference >= 1 ? 1 : travel === 1 ? perReference : 1 - Math.exp(travel * Math.log1p(-perReference));
        if (!(weight > 0)) continue;

        sampleCatmullRomWeighted(
          pickup,
          size,
          size,
          x + depositBaseX,
          y + depositBaseY,
          depositX,
          depositY,
          carried,
          0,
          hdr
        );
        compositeDeposit(data, pixel * 4, carried, weight, mode, preserveAlpha, hdr);

        if (touchedMask) touchedMask[pixel] = 1;
        if (dirty === null) dirty = { left: column, top: row, right: column, bottom: row };
        else {
          if (column < dirty.left) dirty.left = column;
          if (column > dirty.right) dirty.right = column;
          if (row < dirty.top) dirty.top = row;
          if (row > dirty.bottom) dirty.bottom = row;
        }
      }
    }
  }

  return dirty;
};
