/**
 * `Image ▸ Adjustments ▸ Levels` for 8-bit RGBA pixels.
 *
 * Each of four channels (the composite RGB and red, green, blue) has five numbers, in the 0 to 255
 * units the Photoshop dialog shows: input black point, midtone gamma, input white point, output
 * black and output white. They compile to one 256-entry table per colour channel, applied per pixel.
 * Alpha is never changed and a fully transparent pixel is not touched at all, so its hidden colour
 * stays what it was.
 *
 * What is and is not verified. The formula (rescale between the input points, raise to 1/gamma,
 * rescale into the output range) and the dialog's ranges (gamma 0.10 to 9.99, input points at least
 * two levels apart) are the standard description of the command. Adobe's help pages could not be
 * read when this was written, so three choices below are assumptions kept in one place each:
 * the composite is applied before the channel's own settings (as `curves-adjust.ts` does), the
 * clip rule of Auto, and how Auto Contrast shares points between channels. Colour is the encoded
 * (sRGB) value, with no linear-light conversion, which is also what the dodge, burn and sponge
 * tools do.
 *
 * Stored history arguments are replayed, so every entry point normalises untrusted data instead of
 * trusting it.
 */

export type LevelsChannelSettings = Readonly<{
  inputBlack: number;
  gamma: number;
  inputWhite: number;
  outputBlack: number;
  outputWhite: number;
}>;

export type LevelsAdjustment = Readonly<{
  rgb: LevelsChannelSettings;
  red: LevelsChannelSettings;
  green: LevelsChannelSettings;
  blue: LevelsChannelSettings;
}>;

export type LevelsChannel = keyof LevelsAdjustment;

export const LEVELS_CHANNELS: readonly LevelsChannel[] = Object.freeze(['rgb', 'red', 'green', 'blue']);

/** The dialog's midtone range. */
export const MIN_GAMMA = 0.1;
export const MAX_GAMMA = 9.99;
/** The dialog keeps the input points at least this many levels apart, so the gamma slider has room. */
export const MIN_INPUT_GAP = 2;
/** Auto clips this share of pixels at each end by default (the dialog's default for Auto Options). */
export const DEFAULT_AUTO_CLIP = 0.001;
/** A clip of half the pixels or more would leave nothing between the points. */
export const MAX_AUTO_CLIP = 0.25;

export const IDENTITY_LEVELS_CHANNEL: LevelsChannelSettings = Object.freeze({
  inputBlack: 0,
  gamma: 1,
  inputWhite: 255,
  outputBlack: 0,
  outputWhite: 255,
});

export const IDENTITY_LEVELS: LevelsAdjustment = Object.freeze({
  rgb: IDENTITY_LEVELS_CHANNEL,
  red: IDENTITY_LEVELS_CHANNEL,
  green: IDENTITY_LEVELS_CHANNEL,
  blue: IDENTITY_LEVELS_CHANNEL,
});

export type ToneLuts = Readonly<{ red: Uint8ClampedArray; green: Uint8ClampedArray; blue: Uint8ClampedArray }>;

export type ChannelHistograms = Readonly<{
  red: Uint32Array;
  green: Uint32Array;
  blue: Uint32Array;
  /** Per bin, the sum of the three channels: what a histogram of the "RGB" channel shows (unverified). */
  rgb: Uint32Array;
  /** Pixels counted: opaque enough to matter (alpha above zero) and covered by the selection. */
  pixels: number;
}>;

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * Normalise one channel's settings. Anything that is not a finite number falls back to the identity
 * value for that field; numbers are clamped to the dialog's ranges. The input points are the only
 * two that depend on each other: the white point wins, so a corrupt pair with the black point above
 * the white point moves the black point down to keep the two levels of room.
 */
export function normalizeLevelsChannel(value: unknown): LevelsChannelSettings {
  const source = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const inputWhite = clamp(finiteOr(source.inputWhite, 255), MIN_INPUT_GAP, 255);
  const inputBlack = clamp(finiteOr(source.inputBlack, 0), 0, inputWhite - MIN_INPUT_GAP);
  return {
    inputBlack,
    gamma: clamp(finiteOr(source.gamma, 1), MIN_GAMMA, MAX_GAMMA),
    inputWhite,
    outputBlack: clamp(finiteOr(source.outputBlack, 0), 0, 255),
    outputWhite: clamp(finiteOr(source.outputWhite, 255), 0, 255),
  };
}

export function normalizeLevelsAdjustment(value: unknown): LevelsAdjustment {
  const source = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  return {
    rgb: normalizeLevelsChannel(source.rgb),
    red: normalizeLevelsChannel(source.red),
    green: normalizeLevelsChannel(source.green),
    blue: normalizeLevelsChannel(source.blue),
  };
}

/** One channel's mapping in float, for a level in 0 to 255 (not necessarily a whole number). */
export function mapLevel(settings: LevelsChannelSettings, level: number): number {
  const scaled = clamp((level - settings.inputBlack) / (settings.inputWhite - settings.inputBlack), 0, 1);
  const lifted = Math.pow(scaled, 1 / settings.gamma);
  return settings.outputBlack + lifted * (settings.outputWhite - settings.outputBlack);
}

/**
 * Compile the adjustment into three 8-bit tables. The composite runs first and the channel's own
 * settings second, in float, and the result is rounded once, so two adjustments in a row do not add
 * a rounding step between them. Adobe publishes no statement of the order; it is one assumption,
 * kept in this function.
 */
export function buildLevelsLuts(adjustment: LevelsAdjustment): ToneLuts {
  const normalized = normalizeLevelsAdjustment(adjustment);
  const tables = [normalized.red, normalized.green, normalized.blue].map((own) => {
    const table = new Uint8ClampedArray(256);
    for (let level = 0; level < 256; level++) {
      table[level] = Math.round(clamp(mapLevel(own, mapLevel(normalized.rgb, level)), 0, 255));
    }
    return table;
  });
  return { red: tables[0]!, green: tables[1]!, blue: tables[2]! };
}

export function isIdentityLevels(adjustment: LevelsAdjustment): boolean {
  const { red, green, blue } = buildLevelsLuts(adjustment);
  for (let level = 0; level < 256; level++) {
    if (red[level] !== level || green[level] !== level || blue[level] !== level) return false;
  }
  return true;
}

/**
 * Apply the tables in place, leaving alpha alone and skipping fully transparent pixels. With a
 * selection mask a pixel moves toward its adjusted value by its coverage, so a feathered or
 * anti-aliased edge blends instead of stepping. A mask shorter than the pixel data counts as no
 * coverage past its end.
 */
export function applyToneLuts(data: Uint8ClampedArray, luts: ToneLuts, selectionMask: Uint8Array | null): void {
  for (let pixel = 0, offset = 0; offset + 3 < data.length; pixel++, offset += 4) {
    if (data[offset + 3] === 0) continue;
    const coverage = selectionMask ? (selectionMask[pixel] ?? 0) / 255 : 1;
    if (coverage === 0) continue;

    const red = data[offset]!;
    const green = data[offset + 1]!;
    const blue = data[offset + 2]!;
    const mappedRed = luts.red[red]!;
    const mappedGreen = luts.green[green]!;
    const mappedBlue = luts.blue[blue]!;
    if (coverage === 1) {
      data[offset] = mappedRed;
      data[offset + 1] = mappedGreen;
      data[offset + 2] = mappedBlue;
    } else {
      data[offset] = red + (mappedRed - red) * coverage;
      data[offset + 1] = green + (mappedGreen - green) * coverage;
      data[offset + 2] = blue + (mappedBlue - blue) * coverage;
    }
  }
}

/**
 * Count the levels of each channel over the pixels the adjustment would touch: alpha above zero and,
 * with a selection mask, coverage above zero (past the end of a short mask there is none). A pixel
 * counts once however faint it is.
 */
export function buildChannelHistograms(data: Uint8ClampedArray, selectionMask: Uint8Array | null): ChannelHistograms {
  const red = new Uint32Array(256);
  const green = new Uint32Array(256);
  const blue = new Uint32Array(256);
  let pixels = 0;
  for (let pixel = 0, offset = 0; offset + 3 < data.length; pixel++, offset += 4) {
    if (data[offset + 3] === 0) continue;
    if (selectionMask && !selectionMask[pixel]) continue;
    red[data[offset]!]!++;
    green[data[offset + 1]!]!++;
    blue[data[offset + 2]!]!++;
    pixels++;
  }
  const rgb = new Uint32Array(256);
  for (let level = 0; level < 256; level++) rgb[level] = red[level]! + green[level]! + blue[level]!;
  return { red, green, blue, rgb, pixels };
}

/**
 * The input points of one histogram after clipping `clip` of the pixels at each end: the black point
 * is the first level whose running count from the dark end exceeds the clip, the white point the
 * last level whose running count from the light end does. With a clip of zero they are the lowest
 * and highest levels present. An empty histogram, or one whose points would be less than the
 * dialog's two levels apart, has no usable points and gives `null`.
 */
export function clippedInputPoints(
  histogram: Uint32Array,
  pixels: number,
  clip: number
): { black: number; white: number } | null {
  if (pixels <= 0) return null;
  const limit = clamp(finiteOr(clip, DEFAULT_AUTO_CLIP), 0, MAX_AUTO_CLIP) * pixels;
  let black = -1;
  for (let level = 0, running = 0; level < 256; level++) {
    running += histogram[level]!;
    if (running > limit) {
      black = level;
      break;
    }
  }
  let white = -1;
  for (let level = 255, running = 0; level >= 0; level--) {
    running += histogram[level]!;
    if (running > limit) {
      white = level;
      break;
    }
  }
  // Both scans cross the same total, so the black point is missing exactly when the white point is.
  if (black < 0 || white - black < MIN_INPUT_GAP) return null;
  return { black, white };
}

function withInputPoints(black: number, white: number): LevelsChannelSettings {
  return { ...IDENTITY_LEVELS_CHANNEL, inputBlack: black, inputWhite: white };
}

/**
 * Auto (per channel): each of red, green and blue gets its own clipped input points, stretched to the
 * full output range with the midtone left at 1. A channel with no usable points is left alone. This is
 * the "enhance per channel contrast" behaviour, and it can shift colour balance.
 */
export function autoLevelsPerChannel(
  histograms: ChannelHistograms,
  clip: number = DEFAULT_AUTO_CLIP
): LevelsAdjustment {
  const channel = (histogram: Uint32Array): LevelsChannelSettings => {
    const points = clippedInputPoints(histogram, histograms.pixels, clip);
    return points ? withInputPoints(points.black, points.white) : IDENTITY_LEVELS_CHANNEL;
  };
  return {
    rgb: IDENTITY_LEVELS_CHANNEL,
    red: channel(histograms.red),
    green: channel(histograms.green),
    blue: channel(histograms.blue),
  };
}

/**
 * Auto contrast: one pair of input points shared by the three channels, so colour balance is kept. The
 * shared black point is the lowest of the channels' own and the shared white point the highest, so no
 * channel loses more than the clip. Adobe's exact rule is not published; this is the conservative
 * reading of "clips all channels identically". Nothing usable in any channel leaves the image alone.
 */
export function autoContrast(histograms: ChannelHistograms, clip: number = DEFAULT_AUTO_CLIP): LevelsAdjustment {
  const points = [histograms.red, histograms.green, histograms.blue]
    .map((histogram) => clippedInputPoints(histogram, histograms.pixels, clip))
    .filter((point): point is { black: number; white: number } => point !== null);
  if (points.length === 0) return IDENTITY_LEVELS;
  const black = Math.min(...points.map((point) => point.black));
  const white = Math.max(...points.map((point) => point.white));
  return { ...IDENTITY_LEVELS, rgb: withInputPoints(black, white) };
}
