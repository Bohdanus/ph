/**
 * Photoshop blend-mode registry: one entry for each of the 27 Photoshop layer modes
 * (Pass Through is a group mode, not a pixel blend, and is deliberately absent).
 *
 * This module is PURE DATA plus pure float math. It is not wired into the layer store,
 * the compositor, the PSD reader/writer or any options bar, and importing it changes no
 * runtime rendering. Today's renderer composites with `globalCompositeOperation`, so
 * the only modes that can render are the 16 Canvas-native ones listed in
 * `LAYER_BLEND_MODES` (`src/contexts/layer-types.ts`). The remaining 11 have no Canvas
 * operation; for them this registry is the single place that states their identity,
 * PSD key and formula, ready for a shader or software compositor to consume.
 *
 * Ownership of each mode, as stated by the PEWORK-159 ticket:
 *  - `existing`: the 16 Canvas modes already rendered by the app.
 *  - `PEWORK-159`: Dissolve, Darker Color, Lighter Color, Subtract, Divide. Formulas live here.
 *  - `PH-30-S04`: the "Special 8" Fill-semantics modes. Color Burn and Color Dodge are also
 *    Canvas-native and carry their standard formula here; Linear Burn, Linear Dodge, Vivid
 *    Light, Linear Light, Pin Light and Hard Mix are registered with `blend: null` so their
 *    identity and PSD key are frozen, but their formulas are intentionally NOT guessed here
 *    (the ticket flags the published Hard Mix formula as violating Fill-0 neutrality).
 *
 * Formula conventions:
 *  - Inputs are float RGB in 0..1 on whatever encoding the caller composites in. The
 *    registry does not convert between sRGB and linear light; that is a per-document
 *    policy the caller owns.
 *  - Inputs must already be clamped to 0..1; out-of-range values are not clamped here and
 *    give unspecified (but non-throwing) results. `dissolveHash` / `dissolveCoverage` need
 *    integer document-pixel coordinates and throw RangeError otherwise.
 *  - A `BlendFunction` is the colour-mixing function B(Cb, Cs) of the W3C Compositing
 *    spec: it ignores alpha. Alpha compositing, Opacity and Fill are the caller's job.
 *  - The 16 Canvas-native formulas follow the W3C Compositing and Blending Level 1
 *    definitions, which are what Canvas2D implements.
 *  - The five PEWORK-159 formulas have NOT been compared against Photoshop output (no
 *    Photoshop reference was available). Where the ticket leaves a corner undefined
 *    (Divide by zero, luminosity ties) the chosen rule is documented on the function and
 *    should be treated as unproven until a reference fixture exists.
 */

export type Rgb = readonly [number, number, number];

/** B(Cb, Cs): backdrop colour and source colour in, mixed colour out. Alpha is not involved. */
export type BlendFunction = (backdrop: Rgb, source: Rgb) => Rgb;

/** Single-channel form of a separable mode. */
export type ChannelBlendFunction = (backdrop: number, source: number) => number;

export type BlendModeOwner = 'existing' | 'PEWORK-159' | 'PH-30-S04';

export type BlendModeId =
  | 'normal'
  | 'dissolve'
  | 'darken'
  | 'multiply'
  | 'color-burn'
  | 'linear-burn'
  | 'darker-color'
  | 'lighten'
  | 'screen'
  | 'color-dodge'
  | 'linear-dodge'
  | 'lighter-color'
  | 'overlay'
  | 'soft-light'
  | 'hard-light'
  | 'vivid-light'
  | 'linear-light'
  | 'pin-light'
  | 'hard-mix'
  | 'difference'
  | 'exclusion'
  | 'subtract'
  | 'divide'
  | 'hue'
  | 'saturation'
  | 'color'
  | 'luminosity';

export type BlendModeDescriptor = {
  /** Stable registry id. Distinct from `canvasOperation`, which is a Canvas2D string. */
  id: BlendModeId;
  label: string;
  /** Mode name as `ag-psd` reads and writes it (its `BlendMode` type). */
  psdName: string;
  /** Four-character PSD blend key as stored in the file ('norm', 'diss', 'dkCl', ...). */
  psdKey: string;
  /** True when Canvas2D can render the mode natively via `globalCompositeOperation`. */
  canvasNative: boolean;
  /** The Canvas2D operation for a Canvas-native mode, otherwise null. */
  canvasOperation: GlobalCompositeOperation | null;
  /**
   * Separable modes mix each channel independently from that channel's pair of inputs.
   * Non-separable modes (Hue, Saturation, Color, Luminosity, Darker Color, Lighter Color)
   * depend on all three channels of at least one input at once.
   */
  separable: boolean;
  /**
   * The mode's alpha is replaced by a hard 0/1 coverage chosen per document pixel
   * (see `dissolveCoverage`). Only Dissolve sets this; its colour function is Normal.
   */
  stochasticAlpha: boolean;
  /**
   * Per the ticket's "Special 8": modes whose Fill (as opposed to Opacity) behaviour is
   * not the standard "Fill scales the layer's own contribution" rule. For every other
   * mode Opacity 40 / Fill 100 and Opacity 100 / Fill 40 must agree.
   */
  fillSemantics: 'standard' | 'special';
  owner: BlendModeOwner;
  /** Colour function, or null when this module deliberately does not define it (see header). */
  blend: BlendFunction | null;
  /** Per-channel form, present only for separable modes that have a formula. */
  channel: ChannelBlendFunction | null;
};

// SCALAR HELPERS

const clamp01 = (value: number): number => (value > 0 ? (value < 1 ? value : 1) : 0);

const mapChannels =
  (channel: ChannelBlendFunction): BlendFunction =>
  (backdrop, source) => [
    channel(backdrop[0], source[0]),
    channel(backdrop[1], source[1]),
    channel(backdrop[2], source[2]),
  ];

// SEPARABLE FORMULAS (W3C Compositing and Blending Level 1)

export const normalChannel: ChannelBlendFunction = (_backdrop, source) => source;
export const darkenChannel: ChannelBlendFunction = (backdrop, source) => Math.min(backdrop, source);
export const lightenChannel: ChannelBlendFunction = (backdrop, source) => Math.max(backdrop, source);
export const multiplyChannel: ChannelBlendFunction = (backdrop, source) => backdrop * source;
export const screenChannel: ChannelBlendFunction = (backdrop, source) => backdrop + source - backdrop * source;
export const differenceChannel: ChannelBlendFunction = (backdrop, source) => Math.abs(backdrop - source);
export const exclusionChannel: ChannelBlendFunction = (backdrop, source) => backdrop + source - 2 * backdrop * source;

export const colorDodgeChannel: ChannelBlendFunction = (backdrop, source) => {
  if (backdrop === 0) return 0;
  if (source >= 1) return 1;

  return Math.min(1, backdrop / (1 - source));
};

export const colorBurnChannel: ChannelBlendFunction = (backdrop, source) => {
  if (backdrop >= 1) return 1;
  if (source <= 0) return 0;

  return 1 - Math.min(1, (1 - backdrop) / source);
};

export const hardLightChannel: ChannelBlendFunction = (backdrop, source) =>
  source <= 0.5 ? multiplyChannel(backdrop, 2 * source) : screenChannel(backdrop, 2 * source - 1);

/** Overlay is Hard Light with the roles of backdrop and source swapped. */
export const overlayChannel: ChannelBlendFunction = (backdrop, source) => hardLightChannel(source, backdrop);

export const softLightChannel: ChannelBlendFunction = (backdrop, source) => {
  if (source <= 0.5) return backdrop - (1 - 2 * source) * backdrop * (1 - backdrop);

  const d = backdrop <= 0.25 ? ((16 * backdrop - 12) * backdrop + 4) * backdrop : Math.sqrt(backdrop);

  return backdrop + (2 * source - 1) * (d - backdrop);
};

/**
 * Subtract: the backdrop minus the source, floored at 0. Source 0 is the identity.
 * The result never exceeds the backdrop, so no upper clamp is needed for in-range input.
 */
export const subtractChannel: ChannelBlendFunction = (backdrop, source) => Math.max(0, backdrop - source);

/**
 * Divide: the backdrop divided by the source, clamped to 0..1. Source 1 is the identity.
 *
 * Divisor-zero rule (unproven against Photoshop): a source of 0 yields 1 when the backdrop
 * is above 0 (the limit of backdrop/source as source -> 0+) and 0 when the backdrop is also
 * 0 (0/0 is resolved to 0, matching the limit along the backdrop = 0 edge so black stays
 * black). A negative or NaN source is treated as 0. The result is always finite.
 */
export const divideChannel: ChannelBlendFunction = (backdrop, source) => {
  if (!(source > 0)) return backdrop > 0 ? 1 : 0;

  return clamp01(backdrop / source);
};

// NON-SEPARABLE HELPERS (W3C Compositing and Blending Level 1)

/** Luma weights used by the W3C non-separable modes. */
export const LUM_WEIGHTS: Rgb = [0.3, 0.59, 0.11];

export const lum = (color: Rgb): number =>
  LUM_WEIGHTS[0] * color[0] + LUM_WEIGHTS[1] * color[1] + LUM_WEIGHTS[2] * color[2];

const sat = (color: Rgb): number => Math.max(color[0], color[1], color[2]) - Math.min(color[0], color[1], color[2]);

const clipColor = (color: Rgb): Rgb => {
  const l = lum(color);
  const n = Math.min(color[0], color[1], color[2]);
  const x = Math.max(color[0], color[1], color[2]);
  let [r, g, b] = color;

  // An all-equal channel triple outside [0, 1] has l === n (or l === x), so the scale below would
  // divide by zero. The only in-gamut grey of that luminosity is the nearest bound.
  if (l === n && n < 0) return [0, 0, 0];
  if (l === x && x > 1) return [1, 1, 1];

  if (n < 0) {
    const scale = l / (l - n);
    r = l + (r - l) * scale;
    g = l + (g - l) * scale;
    b = l + (b - l) * scale;
  }
  if (x > 1) {
    const scale = (1 - l) / (x - l);
    r = l + (r - l) * scale;
    g = l + (g - l) * scale;
    b = l + (b - l) * scale;
  }

  return [r, g, b];
};

const setLum = (color: Rgb, target: number): Rgb => {
  const delta = target - lum(color);

  return clipColor([color[0] + delta, color[1] + delta, color[2] + delta]);
};

const setSat = (color: Rgb, target: number): Rgb => {
  const out: [number, number, number] = [0, 0, 0];
  const order = [0, 1, 2].sort((a, b) => color[a] - color[b]);
  const [iMin, iMid, iMax] = order;
  const range = color[iMax] - color[iMin];

  if (range > 0) {
    out[iMid] = ((color[iMid] - color[iMin]) * target) / range;
    out[iMax] = target;
  }

  return out;
};

export const hueBlend: BlendFunction = (backdrop, source) => setLum(setSat(source, sat(backdrop)), lum(backdrop));
export const saturationBlend: BlendFunction = (backdrop, source) =>
  setLum(setSat(backdrop, sat(source)), lum(backdrop));
export const colorBlend: BlendFunction = (backdrop, source) => setLum(source, lum(backdrop));
export const luminosityBlend: BlendFunction = (backdrop, source) => setLum(backdrop, lum(source));

/**
 * Darker Color: the whole colour vector with the lower luminosity (`lum`) wins; channels
 * are never mixed, so the output is always exactly one of the two inputs. A luminosity tie
 * keeps the backdrop (unproven against Photoshop). Non-separable by construction.
 */
export const darkerColorBlend: BlendFunction = (backdrop, source) => (lum(source) < lum(backdrop) ? source : backdrop);

/** Lighter Color: mirror of `darkerColorBlend`; the higher luminosity wins, a tie keeps the backdrop. */
export const lighterColorBlend: BlendFunction = (backdrop, source) => (lum(source) > lum(backdrop) ? source : backdrop);

// DISSOLVE

const rotl32 = (value: number, bits: number): number => (value << bits) | (value >>> (32 - bits));

/**
 * Deterministic hash of an INTEGER document-pixel coordinate and a seed, uniform in [0, 1).
 *
 * The coordinates must be document pixels, never viewport or screen positions, so that pan,
 * zoom and re-render of the same document produce identical dither. Non-integer coordinates
 * are rejected rather than rounded, because a fractional value is the signature of a
 * viewport-space caller and silently flooring it would reintroduce shimmer. Integers
 * outside the 32-bit range wrap, which is still deterministic.
 *
 * Mixing is the MurmurHash3 32-bit body over (x, y) followed by its finalizer.
 */
export function dissolveHash(x: number, y: number, seed = 0): number {
  if (!Number.isInteger(x) || !Number.isInteger(y)) {
    throw new RangeError(`dissolveHash needs integer document-pixel coordinates, got (${x}, ${y})`);
  }

  let h = seed >>> 0;
  for (const word of [x | 0, y | 0]) {
    let k = Math.imul(word, 0xcc9e2d51);
    k = rotl32(k, 15);
    k = Math.imul(k, 0x1b873593);
    h ^= k;
    h = rotl32(h, 13);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }
  h ^= 8;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;

  return (h >>> 0) / 4294967296;
}

/**
 * Dissolve's hard alpha: 1 when the pixel survives, 0 when it is dithered away. A pixel
 * survives when its hash is below `alpha`, so alpha 1 always survives, alpha 0 never does,
 * and the surviving fraction over many pixels approaches `alpha`. The colour of a surviving
 * pixel is the source colour (Dissolve's colour function is Normal).
 *
 * `alpha` is the source's effective alpha for the pixel (layer pixel alpha times Opacity;
 * Fill handling is the caller's concern). NaN is treated as 0.
 */
export function dissolveCoverage(alpha: number, x: number, y: number, seed = 0): 0 | 1 {
  return dissolveHash(x, y, seed) < alpha ? 1 : 0;
}

// REGISTRY

type DescriptorInput = Omit<
  BlendModeDescriptor,
  'canvasNative' | 'separable' | 'stochasticAlpha' | 'fillSemantics' | 'blend' | 'channel' | 'canvasOperation'
> & {
  canvasOperation?: GlobalCompositeOperation;
  separable?: boolean;
  stochasticAlpha?: boolean;
  special?: boolean;
  channel?: ChannelBlendFunction;
  blend?: BlendFunction;
};

const define = (input: DescriptorInput): BlendModeDescriptor => {
  const { canvasOperation, separable, stochasticAlpha, special, channel, blend, ...rest } = input;
  const isSeparable = separable ?? true;

  return Object.freeze({
    ...rest,
    canvasNative: canvasOperation !== undefined,
    canvasOperation: canvasOperation ?? null,
    separable: isSeparable,
    stochasticAlpha: stochasticAlpha ?? false,
    fillSemantics: special ? 'special' : 'standard',
    channel: isSeparable ? (channel ?? null) : null,
    blend: blend ?? (channel && isSeparable ? mapChannels(channel) : null),
  });
};

/**
 * Photoshop's mode order. Frozen: a mode may not be added, removed or reordered without
 * the registry test failing. PSD name/key pairs mirror `ag-psd`'s table and are verified
 * against it by the registry test.
 */
export const BLEND_MODE_REGISTRY: readonly BlendModeDescriptor[] = Object.freeze([
  define({
    id: 'normal',
    label: 'Normal',
    psdName: 'normal',
    psdKey: 'norm',
    canvasOperation: 'source-over',
    owner: 'existing',
    channel: normalChannel,
  }),
  define({
    id: 'dissolve',
    label: 'Dissolve',
    psdName: 'dissolve',
    psdKey: 'diss',
    stochasticAlpha: true,
    owner: 'PEWORK-159',
    channel: normalChannel,
  }),
  define({
    id: 'darken',
    label: 'Darken',
    psdName: 'darken',
    psdKey: 'dark',
    canvasOperation: 'darken',
    owner: 'existing',
    channel: darkenChannel,
  }),
  define({
    id: 'multiply',
    label: 'Multiply',
    psdName: 'multiply',
    psdKey: 'mul ',
    canvasOperation: 'multiply',
    owner: 'existing',
    channel: multiplyChannel,
  }),
  define({
    id: 'color-burn',
    label: 'Color Burn',
    psdName: 'color burn',
    psdKey: 'idiv',
    canvasOperation: 'color-burn',
    special: true,
    owner: 'PH-30-S04',
    channel: colorBurnChannel,
  }),
  define({
    id: 'linear-burn',
    label: 'Linear Burn',
    psdName: 'linear burn',
    psdKey: 'lbrn',
    special: true,
    owner: 'PH-30-S04',
  }),
  define({
    id: 'darker-color',
    label: 'Darker Color',
    psdName: 'darker color',
    psdKey: 'dkCl',
    separable: false,
    owner: 'PEWORK-159',
    blend: darkerColorBlend,
  }),
  define({
    id: 'lighten',
    label: 'Lighten',
    psdName: 'lighten',
    psdKey: 'lite',
    canvasOperation: 'lighten',
    owner: 'existing',
    channel: lightenChannel,
  }),
  define({
    id: 'screen',
    label: 'Screen',
    psdName: 'screen',
    psdKey: 'scrn',
    canvasOperation: 'screen',
    owner: 'existing',
    channel: screenChannel,
  }),
  define({
    id: 'color-dodge',
    label: 'Color Dodge',
    psdName: 'color dodge',
    psdKey: 'div ',
    canvasOperation: 'color-dodge',
    special: true,
    owner: 'PH-30-S04',
    channel: colorDodgeChannel,
  }),
  define({
    id: 'linear-dodge',
    label: 'Linear Dodge (Add)',
    psdName: 'linear dodge',
    psdKey: 'lddg',
    special: true,
    owner: 'PH-30-S04',
  }),
  define({
    id: 'lighter-color',
    label: 'Lighter Color',
    psdName: 'lighter color',
    psdKey: 'lgCl',
    separable: false,
    owner: 'PEWORK-159',
    blend: lighterColorBlend,
  }),
  define({
    id: 'overlay',
    label: 'Overlay',
    psdName: 'overlay',
    psdKey: 'over',
    canvasOperation: 'overlay',
    owner: 'existing',
    channel: overlayChannel,
  }),
  define({
    id: 'soft-light',
    label: 'Soft Light',
    psdName: 'soft light',
    psdKey: 'sLit',
    canvasOperation: 'soft-light',
    owner: 'existing',
    channel: softLightChannel,
  }),
  define({
    id: 'hard-light',
    label: 'Hard Light',
    psdName: 'hard light',
    psdKey: 'hLit',
    canvasOperation: 'hard-light',
    owner: 'existing',
    channel: hardLightChannel,
  }),
  define({
    id: 'vivid-light',
    label: 'Vivid Light',
    psdName: 'vivid light',
    psdKey: 'vLit',
    special: true,
    owner: 'PH-30-S04',
  }),
  define({
    id: 'linear-light',
    label: 'Linear Light',
    psdName: 'linear light',
    psdKey: 'lLit',
    special: true,
    owner: 'PH-30-S04',
  }),
  define({
    id: 'pin-light',
    label: 'Pin Light',
    psdName: 'pin light',
    psdKey: 'pLit',
    special: true,
    owner: 'PH-30-S04',
  }),
  define({
    id: 'hard-mix',
    label: 'Hard Mix',
    psdName: 'hard mix',
    psdKey: 'hMix',
    special: true,
    owner: 'PH-30-S04',
  }),
  define({
    id: 'difference',
    label: 'Difference',
    psdName: 'difference',
    psdKey: 'diff',
    canvasOperation: 'difference',
    owner: 'existing',
    channel: differenceChannel,
  }),
  define({
    id: 'exclusion',
    label: 'Exclusion',
    psdName: 'exclusion',
    psdKey: 'smud',
    canvasOperation: 'exclusion',
    owner: 'existing',
    channel: exclusionChannel,
  }),
  define({
    id: 'subtract',
    label: 'Subtract',
    psdName: 'subtract',
    psdKey: 'fsub',
    owner: 'PEWORK-159',
    channel: subtractChannel,
  }),
  define({
    id: 'divide',
    label: 'Divide',
    psdName: 'divide',
    psdKey: 'fdiv',
    owner: 'PEWORK-159',
    channel: divideChannel,
  }),
  define({
    id: 'hue',
    label: 'Hue',
    psdName: 'hue',
    psdKey: 'hue ',
    canvasOperation: 'hue',
    separable: false,
    owner: 'existing',
    blend: hueBlend,
  }),
  define({
    id: 'saturation',
    label: 'Saturation',
    psdName: 'saturation',
    psdKey: 'sat ',
    canvasOperation: 'saturation',
    separable: false,
    owner: 'existing',
    blend: saturationBlend,
  }),
  define({
    id: 'color',
    label: 'Color',
    psdName: 'color',
    psdKey: 'colr',
    canvasOperation: 'color',
    separable: false,
    owner: 'existing',
    blend: colorBlend,
  }),
  define({
    id: 'luminosity',
    label: 'Luminosity',
    psdName: 'luminosity',
    psdKey: 'lum ',
    canvasOperation: 'luminosity',
    separable: false,
    owner: 'existing',
    blend: luminosityBlend,
  }),
]);

const BY_ID: ReadonlyMap<BlendModeId, BlendModeDescriptor> = new Map(BLEND_MODE_REGISTRY.map((m) => [m.id, m]));
const BY_PSD_KEY: ReadonlyMap<string, BlendModeDescriptor> = new Map(BLEND_MODE_REGISTRY.map((m) => [m.psdKey, m]));
const BY_PSD_NAME: ReadonlyMap<string, BlendModeDescriptor> = new Map(BLEND_MODE_REGISTRY.map((m) => [m.psdName, m]));
const BY_CANVAS_OPERATION: ReadonlyMap<string, BlendModeDescriptor> = new Map(
  BLEND_MODE_REGISTRY.filter((m) => m.canvasOperation !== null).map((m) => [m.canvasOperation as string, m])
);

export const BLEND_MODE_IDS: readonly BlendModeId[] = BLEND_MODE_REGISTRY.map((mode) => mode.id);

/** Look up by id. Unlike the `find*` lookups, an id outside `BlendModeId` (e.g. from untyped data) throws a RangeError. */
export function getBlendMode(id: BlendModeId): BlendModeDescriptor {
  const mode = BY_ID.get(id);
  if (!mode) throw new RangeError(`Unknown blend mode id: ${String(id)}`);
  return mode;
}

/** Look up by four-character PSD key, e.g. 'dkCl'. Unknown keys return undefined. */
export const findBlendModeByPsdKey = (psdKey: string): BlendModeDescriptor | undefined => BY_PSD_KEY.get(psdKey);

/** Look up by `ag-psd` mode name, e.g. 'darker color'. Unknown names return undefined. */
export const findBlendModeByPsdName = (psdName: string): BlendModeDescriptor | undefined => BY_PSD_NAME.get(psdName);

/** Look up by Canvas2D operation, e.g. 'soft-light'. Non-Canvas-native modes are never returned. */
export const findBlendModeByCanvasOperation = (operation: string): BlendModeDescriptor | undefined =>
  BY_CANVAS_OPERATION.get(operation);
