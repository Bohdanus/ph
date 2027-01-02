import { BLEND_MODE_REGISTRY, type BlendModeId, type ChannelBlendFunction } from '../util/blend-mode-registry.ts';
import { replaceByCoverage } from './filter-contract.ts';

/**
 * Fade arithmetic (PEWORK-249, slice 249a): the pure pixel function behind Edit > Fade, and nothing
 * else. There is no dialog, history entry, menu, shortcut or Last Filter here, and no caller; see
 * `docs/implementation/ph-fade.md` for what is not built and what is undecided.
 *
 * Inputs, all straight-alpha RGBA8 of one size:
 * - P0, the whole layer before the filter;
 * - F, the whole layer after the filter, with no selection applied;
 * - k, optional: the per-pixel selection coverage (0..255) of the ORIGINAL apply. Absent is 255
 *   everywhere.
 * - o, the Fade opacity, an integer percent 0..100, and a mode.
 *
 * Per pixel:
 * 1. B = the blend of F over P0 in `mode`: each colour channel is the shared registry's per-channel
 *    function of (P0 channel / 255, F channel / 255), rounded half up to a byte (see `TIE_GUARD`). B's alpha is F's
 *    alpha, because the filter, not the blend, decides what is there. The registry's functions ignore
 *    alpha, so P0's colour is used as stored, even where P0 is transparent (an undecided point, see
 *    the doc).
 * 2. fadedFull = `replaceByCoverage(P0, B, kf)` with the constant kf = floor((o * 255 + 50) / 100).
 * 3. result = `replaceByCoverage(P0, fadedFull, k)`.
 *
 * So the selection is applied the way the filter applied it, a pixel outside it is P0, and the only
 * rounding rules are the primitive's plus the one half-up byte rounding of B. Endpoints are exact:
 * o = 0 gives P0's bytes (hidden colour of transparent pixels included), and o = 100 in Normal gives
 * `replaceByCoverage(P0, F, k)`, the bytes the filter committed.
 *
 * Memory (PEWORK-2317): steps 1 to 3 run over bands of `BAND_PIXELS` pixels, so the output is the only
 * array of the image's size made here. Each band holds one scratch for B and one for the constant kf,
 * and the two replacements each return a band of their own. Where a result is already known no blend
 * function is evaluated: o = 0 is a copy of P0, o = 100 in Normal is a copy of F or the one replacement
 * `replaceByCoverage(P0, F, k)`, and a band with nothing selected is a copy of P0.
 *
 * Determinism: the only operations are `+ - * /`, comparisons and `Math.floor`, plus whatever the
 * registry's formulas use (`Math.min`, `Math.max`, `Math.abs`, and one `Math.sqrt` in Soft Light, all
 * exact or correctly rounded). The function reads only its arguments and never mutates them.
 */

/** Bumped whenever the arithmetic above changes, so stored Fade results can be replayed with their own. */
export const FADE_ALGORITHM_VERSION = 1;

export type FadeModeId = BlendModeId;

export type FadeMode = Readonly<
  | { id: FadeModeId; label: string; enabled: true; disabledReason: null }
  | { id: FadeModeId; label: string; enabled: false; disabledReason: string }
>;

const NON_SEPARABLE_REASON =
  'A non-separable mode: this slice covers Normal and the separable modes, and the registry has not compared its formula with Photoshop.';
const COLOR_MODE_REASON =
  "A non-separable colour mode, held back in this slice: it depends on the registry's luminosity weights, which this slice neither changes nor verifies.";
const NO_FORMULA_REASON = 'The shared blend registry defines no formula for this mode yet.';

/** Why a registry mode is not offered. A mode absent from this table is enabled, if the registry has its formula. */
const DISABLED_REASONS: Readonly<Partial<Record<BlendModeId, string>>> = {
  dissolve: 'Dissolve draws a hard 0/1 alpha from the pixel position and a seed, and Fade has neither in this slice.',
  'darker-color': NON_SEPARABLE_REASON,
  'lighter-color': NON_SEPARABLE_REASON,
  'linear-burn': NO_FORMULA_REASON,
  'linear-dodge': NO_FORMULA_REASON,
  'vivid-light': NO_FORMULA_REASON,
  'linear-light': NO_FORMULA_REASON,
  'pin-light': NO_FORMULA_REASON,
  'hard-mix': NO_FORMULA_REASON,
  hue: COLOR_MODE_REASON,
  saturation: COLOR_MODE_REASON,
  color: COLOR_MODE_REASON,
  luminosity: COLOR_MODE_REASON,
};

const CHANNELS = new Map<FadeModeId, ChannelBlendFunction>();

function buildModes(): readonly FadeMode[] {
  const modes: FadeMode[] = [];
  for (const descriptor of BLEND_MODE_REGISTRY) {
    const { id, label, channel } = descriptor;
    const reason = DISABLED_REASONS[id];
    if (reason === undefined && channel !== null) {
      CHANNELS.set(id, channel);
      modes.push(Object.freeze({ id, label, enabled: true, disabledReason: null }));
    } else {
      modes.push(Object.freeze({ id, label, enabled: false, disabledReason: reason ?? NO_FORMULA_REASON }));
    }
  }
  return Object.freeze(modes);
}

/** Every registry mode, in the registry's order, with whether Fade offers it and, if not, why not. */
export const FADE_MODES: readonly FadeMode[] = buildModes();

const MODES_BY_ID: ReadonlyMap<string, FadeMode> = new Map(FADE_MODES.map((mode) => [mode.id, mode]));

export type FadeErrorCode =
  'bad-options' | 'bad-opacity' | 'unknown-mode' | 'disabled-mode' | 'bad-pixels' | 'size-mismatch' | 'bad-coverage';

/** A call `fadePixels` or `kfFromOpacity` refuses. `code` says which rule; nothing is computed first. */
export class FadeError extends Error {
  readonly code: FadeErrorCode;

  constructor(code: FadeErrorCode, message: string) {
    super(message);
    this.name = 'FadeError';
    this.code = code;
  }
}

/** A value named for an error message without calling anything on it (an object may have no `toString`). */
const describeValue = (value: unknown): string =>
  typeof value === 'string' ? JSON.stringify(value) : typeof value === 'number' ? String(value) : typeof value;

export type FadeOptions = Readonly<{
  mode: FadeModeId;
  /** An integer percent, 0 to 100. */
  opacity: number;
  /** The selection coverage of the original apply, one byte per pixel; absent means 255 everywhere. */
  coverage?: Uint8Array | Uint8ClampedArray;
}>;

/**
 * The coverage Fade's opacity gives every pixel: floor((o * 255 + 50) / 100), the half-up rounding of
 * o * 2.55. So 0, 25, 50, 75 and 100 per cent are 0, 64, 128, 191 and 255, and the step never goes
 * backwards. `opacity` must be an integer from 0 to 100.
 */
export function kfFromOpacity(opacity: number): number {
  if (!Number.isInteger(opacity) || opacity < 0 || opacity > 100) {
    throw new FadeError(
      'bad-opacity',
      `The Fade opacity must be an integer from 0 to 100, not ${describeValue(opacity)}.`
    );
  }
  return Math.floor((opacity * 255 + 50) / 100);
}

/** A typed array by its tag, so one made in another realm (a worker, a frame) is still accepted. */
const isTyped = (value: unknown, tag: string): boolean => Object.prototype.toString.call(value) === `[object ${tag}]`;

function checkPixels(name: string, pixels: unknown): asserts pixels is Uint8ClampedArray {
  if (!isTyped(pixels, 'Uint8ClampedArray')) {
    throw new FadeError('bad-pixels', `${name} must be a Uint8ClampedArray of straight-alpha RGBA8 pixels.`);
  }
  if ((pixels as Uint8ClampedArray).length % 4 !== 0) {
    throw new FadeError('bad-pixels', `${name} has a length that is not a multiple of 4.`);
  }
}

/**
 * Added to the half before flooring, so a value that is exactly k + 1/2 in real arithmetic rounds up
 * whichever way double noise leaves it. Color Burn, Color Dodge and Divide hit such ties (Divide of 7 by 70
 * is 25.5), and without the guard 12 to 38 per cent of them came out one lower, depending on the order of
 * operations in the registry's formula. Doubles carry about 1e-13 of noise at this scale; the nearest
 * value that is not a tie is at least 3e-8 from one, so 1e-9 separates the two.
 */
const TIE_GUARD = 1e-9;

/**
 * A colour in 0..1 as a byte: half up, with exact ties rounding up. It is stored into a Uint8ClampedArray,
 * which holds it to 0..255 (a NaN becomes 0); the registry's formulas stay inside 0..1 for inputs inside it.
 */
const toByte = (unit: number): number => Math.floor(unit * 255 + 0.5 + TIE_GUARD);

/** Pixels per band: 64 KiB of each RGBA array and 16 KiB of mask. */
const BAND_PIXELS = 16_384;

const isUnselected = (coverage: number): boolean => coverage === 0;

/** Step 1 above, B of `f` over `p0`, into `out`; the three have one length. */
function blendInto(out: Uint8ClampedArray, p0: Uint8ClampedArray, f: Uint8ClampedArray, channel: ChannelBlendFunction) {
  for (let offset = 0; offset < out.length; offset += 4) {
    out[offset] = toByte(channel(p0[offset] / 255, f[offset] / 255));
    out[offset + 1] = toByte(channel(p0[offset + 1] / 255, f[offset + 1] / 255));
    out[offset + 2] = toByte(channel(p0[offset + 2] / 255, f[offset + 2] / 255));
    out[offset + 3] = f[offset + 3];
  }
}

/**
 * The result of fading the filter result `f` back toward the original `p0`, as described at the top
 * of this file. Returns new pixels; `p0`, `f` and `coverage` are not touched. Every refusal is a
 * `FadeError`, thrown before any pixel is computed:
 * - `bad-options`: `options` is not an object;
 * - `bad-opacity`: not an integer from 0 to 100;
 * - `unknown-mode` or `disabled-mode` (the message gives the reason): see `FADE_MODES`;
 * - `bad-pixels`: `p0` or `f` is not a Uint8ClampedArray, or its length is not a multiple of 4;
 * - `size-mismatch`: `p0` and `f` differ in length;
 * - `bad-coverage`: not a Uint8Array or Uint8ClampedArray with one byte per pixel.
 */
export function fadePixels(p0: Uint8ClampedArray, f: Uint8ClampedArray, options: FadeOptions): Uint8ClampedArray {
  if (typeof options !== 'object' || options === null) {
    throw new FadeError('bad-options', 'The Fade options must be an object.');
  }
  const { mode: modeId, opacity, coverage } = options;
  const kf = kfFromOpacity(opacity);
  // A Map, so no id outside the registry matches: not 'constructor', not a non-string.
  const mode = MODES_BY_ID.get(modeId);
  if (mode === undefined) throw new FadeError('unknown-mode', `Fade has no blend mode ${describeValue(modeId)}.`);
  const channel = CHANNELS.get(mode.id);
  if (channel === undefined) {
    throw new FadeError('disabled-mode', `Fade does not offer ${mode.label} yet: ${mode.disabledReason}`);
  }
  checkPixels('The original pixels', p0);
  checkPixels('The filtered pixels', f);
  if (p0.length !== f.length) {
    throw new FadeError('size-mismatch', 'The original and filtered pixels differ in length.');
  }
  const pixelCount = p0.length / 4;
  if (
    coverage !== undefined &&
    (!(isTyped(coverage, 'Uint8Array') || isTyped(coverage, 'Uint8ClampedArray')) || coverage.length !== pixelCount)
  ) {
    throw new FadeError(
      'bad-coverage',
      'The coverage must be a Uint8Array or Uint8ClampedArray with one byte per pixel.'
    );
  }

  // The endpoints, whose bytes are known. Both copy, hidden colour included.
  if (kf === 0) return new Uint8ClampedArray(p0);
  if (kf === 255 && mode.id === 'normal') {
    // B is F, byte for byte.
    return coverage === undefined ? new Uint8ClampedArray(f) : replaceByCoverage(p0, f, coverage);
  }

  const out = new Uint8ClampedArray(p0.length);
  const bandPixels = pixelCount < BAND_PIXELS ? pixelCount : BAND_PIXELS;
  const scratch = new Uint8ClampedArray(bandPixels * 4);
  const constant = new Uint8Array(bandPixels).fill(kf);
  for (let first = 0; first < pixelCount; first += BAND_PIXELS) {
    const end = first + BAND_PIXELS < pixelCount ? first + BAND_PIXELS : pixelCount;
    const original = p0.subarray(first * 4, end * 4);
    const selected = coverage?.subarray(first, end);
    if (selected?.every(isUnselected)) {
      out.set(original, first * 4);
      continue;
    }
    const blended = scratch.subarray(0, original.length);
    blendInto(blended, original, f.subarray(first * 4, end * 4), channel);
    const fadedFull = replaceByCoverage(original, blended, constant.subarray(0, end - first));
    // Coverage 255 everywhere gives the second argument's bytes back, so no coverage skips the step.
    out.set(selected === undefined ? fadedFull : replaceByCoverage(original, fadedFull, selected), first * 4);
  }
  return out;
}
