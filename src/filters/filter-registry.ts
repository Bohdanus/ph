import { invertPixels } from '../tools/invert.ts';
import {
  DUST_AND_SCRATCHES_MAX_RADIUS,
  MEDIAN_MAX_RADIUS,
  SURFACE_BLUR_MAX_RADIUS,
  studioFilterApron,
} from '../util/studio-filters.ts';
import { boxBlur, BOX_BLUR_MAX_RADIUS } from './box-blur.ts';
import { reduceColorFringingInt } from './defringe-int.ts';
import { GAUSSIAN_MAX_RADIUS, gaussianBlurRgba8, gaussianWeights } from './gaussian.ts';
import {
  highPass,
  highPassFromBlur,
  SHARPEN_MAX_RADIUS,
  SHARPEN_MIN_RADIUS,
  UNSHARP_MAX_AMOUNT,
  UNSHARP_MAX_THRESHOLD,
  UNSHARP_MIN_AMOUNT,
  unsharpMask,
  unsharpMaskFromBlur,
} from './unsharp-mask.ts';
import {
  fringeHalo,
  FRINGE_MAX_AMOUNT,
  FRINGE_MAX_REACH,
  FRINGE_MAX_WIDTH,
  FRINGE_MIN_REACH,
  type ReduceColorFringingParams,
} from './reduce-color-fringing.ts';
import type { SlicedJob } from './sliced-runner.ts';
import {
  createStudioFilterJob,
  studioUnitTrackingBytes,
  studioFilterBytes,
  studioFilterEstimateMs,
  type StudioFilterSpec,
} from './studio-bands.ts';
import { INVERT_FRAGMENT_SHADER, type WebGL2FilterRunner } from './webgl2-filter-runner.ts';

/**
 * The filter registry of filter contract v2 (PEWORK-241, FLT-03): one entry per filter, and the
 * single place a stored v2 filter entry is resolved against. A stored entry names a `type` and the
 * `algo` its pixels were computed with; replay runs exactly that algorithm, so a document reopens
 * with the arithmetic it was applied with.
 *
 * Rules every entry keeps:
 * - **algo** is bumped whenever the arithmetic changes, and the old algorithm stays registered, so
 *   history written with it keeps replaying byte for byte. `algo` is what Apply writes today.
 * - **No library transcendentals; IEEE basic operations only** in anything that decides stored
 *   pixels. `+ - * /` and comparisons on doubles are correctly rounded, so every engine computes
 *   the same bits; `Math.exp`, `Math.pow`, `Math.sin`, `Math.log` and the like are not, so they are
 *   banned (a source scan enforces it). Gaussian's weights come from `gaussian.ts`'s own `expApprox`,
 *   a range reduction and Taylor series in basic operations, and are pinned by test, so a change to
 *   them is an algo change. A random filter stores its seed as a parameter (`usesSeed`), so replay
 *   draws the same numbers.
 * - **Neighbourhood filters average premultiplied colour** (colour weighted by alpha); averaging
 *   straight colour lets the colour of transparent pixels bleed in, which is a defect.
 * - **The CPU function is the definition.** It reads straight-alpha RGBA8, returns new straight-alpha
 *   RGBA8 of the same size, and never mutates its input. An optional GPU pass must match it byte for
 *   byte. A filter with a GPU form runs on the GPU only: the CPU function is its test oracle, and
 *   anything the GPU refuses is a `FilterGpuUnavailableError`, never a CPU run (PEWORK-1027,
 *   `gpu-filter-dispatch.ts`). A filter with no GPU form runs its CPU function.
 * - **Selection coverage is not the filter's business.** The CPU function filters the whole raster;
 *   `filter-contract.ts` applies the selection once, after the whole stack, as masked replacement.
 *   So the optional `mask` argument of the PEWORK-247 utils (a straight-RGBA blend) is never passed.
 *
 * Registered: Invert (point, with v1 semantics), Box Blur, Gaussian Blur, Unsharp Mask and High Pass
 * (neighbourhood), since PEWORK-248 Median, Surface Blur and Dust and Scratches, and since PEWORK-1039
 * Reduce Color Fringing (GPU only, its integer `cpu` the byte oracle). The other
 * PEWORK-247 utils are not registered yet; see the PEWORK-241 report for why each waits.
 *
 * **CPU filters that run in slices.** Median, Surface Blur and Dust and Scratches have no GPU form
 * and cost seconds to minutes per megapixel, so their definitions say `execution:
 * 'async-cpu-sliced'` and their algorithm carries a `sliced` form beside its `cpu`: the dialog runs
 * it cooperatively on the main thread, with progress and Cancel (`sliced-runner.ts`), and commits
 * the finished bytes through the ordinary one-state path. `cpu` stays the definition, and the one
 * that replay, redo and export run, synchronously, with no UI. `sliced` must produce `cpu`'s bytes.
 * The three are the util's own functions (`util/studio-filters.ts`, the oracle) with the default
 * alpha rule, 'ignore-transparent'; changing the rule, the window or the weights is a new algo. One
 * dependency is outside this file's scan: Surface Blur's spatial weights take a square root of
 * a small integer through the engine's `Math.sqrt`, which every engine rounds correctly (it is an
 * IEEE operation) but ECMAScript does not require; no other library function decides a byte.
 */

export type FilterKind = 'point' | 'neighbourhood' | 'geometric' | 'generator';

/**
 * How a neighbourhood filter reads past the raster's edge. Resolved when the filter is applied and
 * stored with the stack, never re-derived from the layer on replay (PSD loading can change whether
 * a layer is the Background).
 *
 * Only `clamp` exists: a coordinate outside the raster reads the nearest edge pixel. It is the
 * Background's rule. For other layers Photoshop's behaviour (pad with transparency and grow the
 * layer by the halo) is still to be researched, so they clamp too for now; a growing mode would be
 * a new value here, and stacks stored with `clamp` keep replaying as `clamp`.
 */
export type FilterEdgeMode = 'clamp';
export const FILTER_EDGE_MODES: readonly FilterEdgeMode[] = ['clamp'];

export type FilterParamUnit = 'px' | 'percent' | 'levels' | 'none';

/**
 * One parameter, on the grid `min + n * step` with `min <= v <= max`.
 *
 * An `integer` parameter is a safe integer. A `decimal` one has `decimals` digits after the point
 * and is stored as the double nearest that decimal (a radius of 2.3 is stored as `2.3`), so stored
 * args read as the user typed them. It is checked exactly in whole units of `10^-decimals`:
 * `u = Math.round(v * scale)` must give back `u / scale === v`, and the grid test is on `u`. Both
 * are basic IEEE operations, so every engine agrees on which values are valid.
 */
export type FilterParamSchema = Readonly<
  {
    key: string;
    /** The dialog's name for it, in Photoshop's words where Photoshop has the control ("Radius"). */
    label: string;
    min: number;
    max: number;
    step: number;
    default: number;
    unit: FilterParamUnit;
    /** How the dialog's slider maps to the value; UI only, never part of the arithmetic. */
    slider?: 'linear' | 'log';
  } & ({ type: 'integer' } | { type: 'decimal'; decimals: 1 | 2 })
>;

/** Whole units per 1 of `schema`'s value: 1 for an integer, 10 or 100 for a decimal. */
export const paramScale = (schema: FilterParamSchema): number =>
  schema.type === 'integer' ? 1 : schema.decimals === 1 ? 10 : 100;

export type FilterParams = Readonly<Record<string, number>>;

export type FilterRaster = Readonly<{ width: number; height: number; data: Uint8ClampedArray }>;

/**
 * A GPU implementation of an algorithm, byte-identical to its `cpu`. Two forms:
 * - `{ fragmentShader }`: one RGBA8UI pass that reads `u_source` at its own pixel, run by
 *   `WebGL2FilterRunner.runFragment` (Invert);
 * - `{ run }`: any number of passes, described by a runner method (Gaussian Blur's two passes and
 *   RGBA16UI intermediate, `WebGL2FilterRunner.gaussianBlur`).
 * Either throws `FilterShaderError` (in practice `FilterGpuUnavailableError`) for anything the GPU
 * cannot do; the caller refuses, and never runs `cpu` instead (PEWORK-1027).
 */
export type FilterGpuPass = Readonly<
  | { fragmentShader: string }
  | { run: (runner: WebGL2FilterRunner, raster: FilterRaster, params: FilterParams) => Uint8ClampedArray }
>;

/**
 * A CPU algorithm cut into units, byte-identical to its `cpu` (PEWORK-248). `plan` returns a job
 * whose `result()`, once every unit has run, is `cpu`'s output; `runSliced` interleaves the units
 * with the event loop. It never touches the raster it is given.
 */
export type FilterSlicedForm = Readonly<{
  plan: (raster: FilterRaster, params: FilterParams, edge: FilterEdgeMode) => SlicedJob<Uint8ClampedArray>;
  /**
   * A guide to how long `cpu` takes on `pixels` pixels, in milliseconds, from a cost measured on one
   * machine: for the dialog's estimate, never for pixels.
   */
  estimateMs: (pixels: number, params: FilterParams) => number;
  /** The bytes `plan`'s job holds to note which units have run, for the memory plan. */
  trackingBytes: (width: number, height: number, params: FilterParams) => number;
}>;

export type FilterAlgorithm = Readonly<{
  /** Straight-alpha RGBA8 in, new straight-alpha RGBA8 of the same size out. Never mutates `raster`. */
  cpu: (raster: FilterRaster, params: FilterParams, edge: FilterEdgeMode) => Uint8ClampedArray;
  /** An optional GPU implementation, byte-identical to `cpu`. Only `clamp` edges exist, so it takes none. */
  gpu?: FilterGpuPass;
  /** The CPU algorithm in units, for a filter whose `execution` is 'async-cpu-sliced'. */
  sliced?: FilterSlicedForm;
}>;

/**
 * How a filter's dialog runs it:
 * - `sync` (the default): in one synchronous call, on the GPU where there is one, with a live preview;
 * - `async-cpu-sliced`: the CPU algorithm in time slices on the main thread, with progress and
 *   Cancel and no live preview (it costs seconds per megapixel), committed as one history state when
 *   it finishes. Replay still calls `cpu` synchronously, so a stored entry never needs a dialog.
 */
export type FilterExecution = 'sync' | 'async-cpu-sliced';

export type FilterDefinition = Readonly<{
  /** The id stored in history. Never renamed. */
  type: string;
  label: string;
  /**
   * Where the filter sits in the menu, outermost first, its last item the command as the menu shows
   * it. Only the filters `FILTER_MENU` lists are offered in the menu (PEWORK-245).
   */
  menuPath: readonly string[];
  kind: FilterKind;
  /** Absent means `sync`. */
  execution?: FilterExecution;
  params: readonly FilterParamSchema[];
  /** How far, in pixels, one output pixel reads from its own position. 0 for a point filter. */
  halo: (params: FilterParams) => number;
  /**
   * Whether `params` leave every pixel exactly as it was, so applying them records nothing. Absent:
   * no setting is the identity.
   */
  isIdentity?: (params: FilterParams) => boolean;
  usesSeed: boolean;
  /** The algorithm Apply writes now. */
  algo: number;
  /** Every algorithm stored history may name, by `algo`. */
  algorithms: Readonly<Record<number, FilterAlgorithm>>;
}>;

const invertDefinition = {
  type: 'adjustment.invert',
  label: 'Invert',
  menuPath: ['Image', 'Adjustments', 'Invert'],
  kind: 'point',
  params: [],
  halo: () => 0,
  usesSeed: false,
  algo: 1,
  algorithms: {
    // Version 1's arithmetic exactly: each of R, G, B becomes 255 - v and alpha is kept, including
    // on fully transparent pixels. Unmasked, so the selection is left to the contract.
    1: {
      cpu: ({ data }) => {
        const out = data.slice();
        invertPixels(out, null);
        return out;
      },
      // The runner's version 1 Invert shader with no mask: the whole raster, byte-identical to
      // `invertPixels` (tested in Chrome: `e2e/filter-gaussian-webgl2.spec.ts` and
      // `e2e/filter-gallery-invert.spec.ts`).
      gpu: { fragmentShader: INVERT_FRAGMENT_SHADER },
    },
  },
} as const satisfies FilterDefinition;

const boxBlurDefinition = {
  type: 'blur.box',
  label: 'Box Blur',
  menuPath: ['Filter', 'Blur', 'Box Blur…'],
  kind: 'neighbourhood',
  // 1..100 is what `box-blur.ts` supports; Photoshop's own range is still to be confirmed (FLT-06).
  params: [
    {
      key: 'radius',
      label: 'Radius',
      type: 'integer',
      min: 1,
      max: BOX_BLUR_MAX_RADIUS,
      step: 1,
      default: 1,
      unit: 'px',
    },
  ],
  halo: (params) => params.radius,
  usesSeed: false,
  algo: 1,
  algorithms: {
    // `box-blur.ts` as of PEWORK-247: premultiplied window sums, clamp-to-edge, floor rounding.
    1: { cpu: (raster, params) => boxBlur(raster, params.radius).data },
  },
} as const satisfies FilterDefinition;

/** The kernel's half-width in pixels, ceil(3 * radius), exactly as `gaussianWeights` computes it. */
const gaussianHalo = (radius: number) => (gaussianWeights(radius).length - 1) >> 1;

/** Only the centre tap has any weight: the blur reads nothing but the pixel itself. */
const isGaussianIdentity = (radius: number) => gaussianWeights(radius).filter((weight) => weight !== 0).length === 1;

const gaussianBlurDefinition = {
  type: 'blur.gaussian',
  label: 'Gaussian Blur',
  menuPath: ['Filter', 'Blur', 'Gaussian Blur…'],
  kind: 'neighbourhood',
  // Radius is the Gaussian's sigma, in pixels, as in `gaussian.ts`; how Photoshop maps its Radius
  // to sigma is unconfirmed. The range is the card's, 0.1 to 64 (`gaussian.ts`'s limit, so a
  // stored value always runs), in steps of 0.1 px: one decimal is what `gaussian.ts` was written
  // for and what Photoshop's Radius field shows, and a tenth of a pixel is below what a blur of
  // these sizes visibly resolves. The slider is logarithmic: 0.1 to 64 spans almost three decades.
  params: [
    {
      key: 'radius',
      label: 'Radius',
      type: 'decimal',
      decimals: 1,
      min: 0.1,
      max: GAUSSIAN_MAX_RADIUS,
      step: 0.1,
      default: 1,
      unit: 'px',
      slider: 'log',
    },
  ],
  halo: (params) => gaussianHalo(params.radius),
  // At 0.1 and 0.2 every tap but the centre quantizes to 0: the integer passes then return each
  // pixel's own bytes (tested over every alpha), so OK records nothing.
  isIdentity: (params) => isGaussianIdentity(params.radius),
  usesSeed: false,
  algo: 1,
  algorithms: {
    // `gaussian.ts` as of PEWORK-243/244: 14-bit weights from `expApprox`, a premultiplied
    // horizontal pass kept at 16 bits, a vertical pass, one un-premultiply; clamp-to-edge.
    1: {
      cpu: ({ data, width, height }, params) => gaussianBlurRgba8(data, width, height, params.radius),
      gpu: {
        run: (runner, { data, width, height }, params) => runner.gaussianBlur(data, width, height, params.radius),
      },
    },
  },
} as const satisfies FilterDefinition;

const unsharpMaskDefinition = {
  type: 'sharpen.unsharp-mask',
  label: 'Unsharp Mask',
  menuPath: ['Filter', 'Sharpen', 'Unsharp Mask…'],
  kind: 'neighbourhood',
  // Adobe documents Amount 1 to 500 %, Radius 0.1 to 250 pixels and Threshold 0 to 255
  // (https://helpx.adobe.com/photoshop/desktop/effects-filters/smart-filters/sharpen-images-with-unsharp-mask.html,
  // as read by the coordinator in the built-in browser; the fetch tool is refused with HTTP 403). The
  // Amount and Threshold ranges are Adobe's. DEVIATION: the Radius stops at 64, not 250. It is
  // Gaussian Blur's range and the limit of `gaussian.ts`, whose weights are pinned over 0.1 to 64
  // and whose cost, on the CPU and on the GPU, grows with the radius; a stored value therefore
  // always runs. Radius steps by 0.1 on a logarithmic slider, as Gaussian Blur's does. The
  // defaults are this app's own: 100 % is the card's golden vector, Radius 1 and Threshold 0 are
  // the neutral ends. The order of the controls is Adobe's dialog's: Amount, Radius, Threshold.
  params: [
    {
      key: 'amount',
      label: 'Amount',
      type: 'integer',
      min: UNSHARP_MIN_AMOUNT,
      max: UNSHARP_MAX_AMOUNT,
      step: 1,
      default: 100,
      unit: 'percent',
      slider: 'linear',
    },
    {
      key: 'radius',
      label: 'Radius',
      type: 'decimal',
      decimals: 1,
      min: SHARPEN_MIN_RADIUS,
      max: SHARPEN_MAX_RADIUS,
      step: 0.1,
      default: 1,
      unit: 'px',
      slider: 'log',
    },
    {
      key: 'threshold',
      label: 'Threshold',
      type: 'integer',
      min: 0,
      max: UNSHARP_MAX_THRESHOLD,
      step: 1,
      default: 0,
      unit: 'none',
      slider: 'linear',
    },
  ],
  halo: (params) => gaussianHalo(params.radius),
  // Where the Gaussian is the identity (0.1 and 0.2) the blur is the source, every difference is
  // 0 and nothing moves, whatever Amount and Threshold are, so OK records nothing.
  isIdentity: (params) => isGaussianIdentity(params.radius),
  usesSeed: false,
  algo: 1,
  algorithms: {
    // `unsharp-mask.ts` as of PEWORK-246: the Gaussian of `gaussian.ts` algo 1 and an integer
    // per-channel combine, alpha kept. The GPU form blurs on the GPU (byte-identical to the CPU
    // blur) and runs the same combine over the bytes, so the two forms differ in nothing.
    1: {
      cpu: (raster, params) => unsharpMask(raster, params.amount, params.radius, params.threshold).data,
      gpu: {
        run: (runner, { data, width, height }, params) =>
          unsharpMaskFromBlur(
            data,
            runner.gaussianBlur(data, width, height, params.radius),
            params.amount,
            params.threshold
          ),
      },
    },
  },
} as const satisfies FilterDefinition;

const highPassDefinition = {
  type: 'other.high-pass',
  label: 'High Pass',
  menuPath: ['Filter', 'Other', 'High Pass…'],
  kind: 'neighbourhood',
  // Filter > Other > High Pass: Adobe's filter effects reference (last updated 4 Oct 2026, read on
  // 12 Dec 2026 in the built-in browser; the fetch tool is refused with HTTP 403) lists High Pass
  // under "Other filters" as retaining edge detail in a specified radius where sharp colour
  // transitions occur and suppressing the rest. That confirms the name, the category and that it is
  // a radius filter; it states no Radius range and no default, so those are this app's: Gaussian
  // Blur's 0.1 to 64 in tenths, logarithmic slider, the same default. A dedicated High Pass page
  // was not found.
  params: [
    {
      key: 'radius',
      label: 'Radius',
      type: 'decimal',
      decimals: 1,
      min: SHARPEN_MIN_RADIUS,
      max: SHARPEN_MAX_RADIUS,
      step: 0.1,
      default: 1,
      unit: 'px',
      slider: 'log',
    },
  ],
  halo: (params) => gaussianHalo(params.radius),
  // No setting is the identity: at 0.1 and 0.2 the blur is the source, and the result is 128 grey.
  usesSeed: false,
  algo: 1,
  algorithms: {
    // `unsharp-mask.ts` as of PEWORK-246: the Gaussian of `gaussian.ts` algo 1, then
    // `s - b + 128` per colour channel, alpha kept; the GPU form as for Unsharp Mask.
    1: {
      cpu: (raster, params) => highPass(raster, params.radius).data,
      gpu: {
        run: (runner, { data, width, height }, params) =>
          highPassFromBlur(data, runner.gaussianBlur(data, width, height, params.radius)),
      },
    },
  },
} as const satisfies FilterDefinition;

/** The four stored integers as the oracle and the runner read them (the strict reader has checked them). */
const fringeParams = (params: FilterParams): ReduceColorFringingParams => ({
  purpleAmount: params.purpleAmount,
  greenAmount: params.greenAmount,
  fringeWidth: params.fringeWidth,
  reach: params.reach,
});

const reduceColorFringingDefinition = {
  type: 'other.fringe-reduction',
  label: 'Reduce Color Fringing',
  menuPath: ['Filter', 'Other', 'Reduce Color Fringing…'],
  kind: 'neighbourhood',
  // NOT an Adobe command and never called "Defringe" (ADR 0011 D9; `Layer > Matting > Defringe` is a different
  // feature): this app's own filter, under Filter > Other. The stored id never contains the label, so the label
  // may change. Ranges are the oracle's (`defringe-int.ts`, `reduce-color-fringing.ts`), all integers; the
  // defaults are the contract's: both amounts at full strength, fringe width 1, reach 4
  // (`docs/implementation/ph-defringe-filter.md`, Parameters).
  params: [
    {
      key: 'purpleAmount',
      label: 'Purple Amount',
      type: 'integer',
      min: 0,
      max: FRINGE_MAX_AMOUNT,
      step: 1,
      default: 100,
      unit: 'percent',
      slider: 'linear',
    },
    {
      key: 'greenAmount',
      label: 'Green Amount',
      type: 'integer',
      min: 0,
      max: FRINGE_MAX_AMOUNT,
      step: 1,
      default: 100,
      unit: 'percent',
      slider: 'linear',
    },
    {
      key: 'fringeWidth',
      label: 'Fringe Width',
      type: 'integer',
      min: 0,
      max: FRINGE_MAX_WIDTH,
      step: 1,
      default: 1,
      unit: 'px',
      slider: 'linear',
    },
    {
      key: 'reach',
      label: 'Reach',
      type: 'integer',
      min: FRINGE_MIN_REACH,
      max: FRINGE_MAX_REACH,
      step: 1,
      default: 4,
      unit: 'px',
      slider: 'linear',
    },
  ],
  // reach + max(3, fringeWidth + 1): 4 to 12 pixels, 7 by default.
  halo: (params) => fringeHalo(fringeParams(params)),
  // Both amounts 0: every gate is 0 and the oracle returns the input's bytes, whatever the width and reach.
  isIdentity: (params) => params.purpleAmount === 0 && params.greenAmount === 0,
  usesSeed: false,
  algo: 1,
  algorithms: {
    // `defringe-int.ts` as of PEWORK-1039 (DF-2): the integer / fixed-point design, the BYTE ORACLE. The product
    // path is the GPU form (DF-3, `webgl2-defringe.ts`), equal to it byte for byte; `cpu` never runs outside a
    // test (ADR 0011 D1/D9). A change to any table, constant or rounding is a new algo.
    1: {
      cpu: (raster, params, edge) => reduceColorFringingInt(raster, fringeParams(params), edge),
      gpu: {
        run: (runner, { data, width, height }, params) => runner.defringe(data, width, height, fringeParams(params)),
      },
    },
  },
} as const satisfies FilterDefinition;

/**
 * The CPU algorithm and its sliced form for one of the three studio filters, from one spec builder,
 * so the two cannot be given different arithmetic: `cpu` is the util's whole-raster call and
 * `sliced` plans the same call in units (`studio-bands.ts`).
 */
const studioAlgorithm = (spec: (params: FilterParams) => StudioFilterSpec): FilterAlgorithm => ({
  cpu: ({ data, width, height }, params) => studioFilterBytes({ width, height, data }, spec(params)),
  sliced: {
    plan: ({ data, width, height }, params) => createStudioFilterJob({ width, height, data }, spec(params)),
    estimateMs: (pixels, params) => studioFilterEstimateMs(spec(params), pixels),
    trackingBytes: (width, height, params) => studioUnitTrackingBytes(spec(params), width, height),
  },
});

const medianDefinition = {
  type: 'noise.median',
  label: 'Median',
  menuPath: ['Filter', 'Noise', 'Median…'],
  kind: 'neighbourhood',
  execution: 'async-cpu-sliced',
  // Filter > Noise > Median: the card's reading of Adobe's filter effects reference
  // (https://helpx.adobe.com/photoshop/using/filter-effects-reference.html) is that it lists Median
  // under Noise; this implementer could not re-read the page (the fetch tool is refused with HTTP
  // 403). The page states no radius range, so 1 to 100 pixels is THIS APP'S cap: `util/studio-filters.ts`
  // refuses more, because the reference's cost grows with the radius (about 0.6 to 0.8 s per megapixel
  // at radius 10 and 2 to 4 s at 100, measured in PEWORK-248). Radius 0 is the identity and is not offered.
  // The window is the util's square (2r+1) x (2r+1), taking the lower median of each channel, which
  // is this app's own choice and will not match Photoshop's pixel for pixel. The default is the
  // smallest radius; the slider is logarithmic because 1 to 100 spans two decades.
  params: [
    {
      key: 'radius',
      label: 'Radius',
      type: 'integer',
      min: 1,
      max: MEDIAN_MAX_RADIUS,
      step: 1,
      default: 1,
      unit: 'px',
      slider: 'log',
    },
  ],
  halo: (params) => studioFilterApron(params.radius),
  usesSeed: false,
  algo: 1,
  algorithms: {
    // `util/studio-filters.ts` `medianFilter` as of PEWORK-196: square window, clamp-to-edge,
    // per-channel lower median by sliding histograms, alpha 'ignore-transparent'.
    1: studioAlgorithm((params) => ({ kind: 'median', radius: params.radius })),
  },
} as const satisfies FilterDefinition;

const surfaceBlurDefinition = {
  type: 'blur.surface',
  label: 'Surface Blur',
  menuPath: ['Filter', 'Blur', 'Surface Blur…'],
  kind: 'neighbourhood',
  execution: 'async-cpu-sliced',
  // Filter > Blur > Surface Blur: the card's reading of Adobe's filter effects reference lists it
  // under Blur (not re-read here; see Median). The page states no Radius or Threshold range, so
  // both are THIS APP'S: Radius 1 to 64 pixels, `util/studio-filters.ts`'s cap (the reference costs
  // 11 to 14 seconds per megapixel at radius 16, measured, and about 200 at radius 64, estimated, so
  // a larger radius is not offered), and Threshold 1 to 255 levels (0 would be the identity, so it is
  // not offered). The defaults, Radius 5 and Threshold 15, are this app's own: a visible smoothing
  // that costs about 1.2 s per megapixel, measured. The kernel (circular tent spatial weight times a linear range weight on
  // the largest channel distance) is the util's, not Photoshop's undocumented one.
  params: [
    {
      key: 'radius',
      label: 'Radius',
      type: 'integer',
      min: 1,
      max: SURFACE_BLUR_MAX_RADIUS,
      step: 1,
      default: 5,
      unit: 'px',
      slider: 'log',
    },
    {
      key: 'threshold',
      label: 'Threshold',
      type: 'integer',
      min: 1,
      max: 255,
      step: 1,
      default: 15,
      unit: 'levels',
      slider: 'linear',
    },
  ],
  halo: (params) => studioFilterApron(params.radius),
  isIdentity: (params) => params.threshold === 1,
  usesSeed: false,
  algo: 1,
  algorithms: {
    // `util/studio-filters.ts` `surfaceBlur` as of PEWORK-196: bilateral-style weights over a
    // circular window, colour weighted by neighbour alpha, clamp-to-edge, alpha 'ignore-transparent'.
    1: studioAlgorithm((params) => ({ kind: 'surface-blur', radius: params.radius, threshold: params.threshold })),
  },
} as const satisfies FilterDefinition;

const dustAndScratchesDefinition = {
  type: 'noise.dust-and-scratches',
  label: 'Dust & Scratches',
  menuPath: ['Filter', 'Noise', 'Dust & Scratches…'],
  kind: 'neighbourhood',
  execution: 'async-cpu-sliced',
  // Filter > Noise > Dust & Scratches: the card's reading of Adobe's filter effects reference lists
  // it under Noise (not re-read here; see Median). The page states no range, so Radius 1 to 16
  // pixels (`util/studio-filters.ts`'s cap) and Threshold 0 to 255 levels are THIS APP'S. Threshold
  // 0 replaces every pixel with the median, which is a real setting, so it is offered. The
  // defaults, Radius 1 and Threshold 0, are the neutral ends and this app's own.
  params: [
    {
      key: 'radius',
      label: 'Radius',
      type: 'integer',
      min: 1,
      max: DUST_AND_SCRATCHES_MAX_RADIUS,
      step: 1,
      default: 1,
      unit: 'px',
      slider: 'linear',
    },
    {
      key: 'threshold',
      label: 'Threshold',
      type: 'integer',
      min: 0,
      max: 255,
      step: 1,
      default: 0,
      unit: 'levels',
      slider: 'linear',
    },
  ],
  halo: (params) => studioFilterApron(params.radius),
  usesSeed: false,
  algo: 1,
  algorithms: {
    // `util/studio-filters.ts` `dustAndScratches` as of PEWORK-196: the median, kept only where a
    // pixel is at least `threshold` levels from it, alpha 'ignore-transparent'.
    1: studioAlgorithm((params) => ({
      kind: 'dust-and-scratches',
      radius: params.radius,
      threshold: params.threshold,
    })),
  },
} as const satisfies FilterDefinition;

export const FILTER_REGISTRY = {
  [invertDefinition.type]: invertDefinition,
  [boxBlurDefinition.type]: boxBlurDefinition,
  [gaussianBlurDefinition.type]: gaussianBlurDefinition,
  [unsharpMaskDefinition.type]: unsharpMaskDefinition,
  [highPassDefinition.type]: highPassDefinition,
  [reduceColorFringingDefinition.type]: reduceColorFringingDefinition,
  [medianDefinition.type]: medianDefinition,
  [surfaceBlurDefinition.type]: surfaceBlurDefinition,
  [dustAndScratchesDefinition.type]: dustAndScratchesDefinition,
} as const satisfies Readonly<Record<string, FilterDefinition>>;

/**
 * The filters `Filter` offers as commands with a dialog, in menu order (PEWORK-245, FLT-06;
 * PEWORK-246, FLT-07; PEWORK-248, FLT-09). Each sits at its definition's `menuPath`, and the header
 * groups them by its middle item, in order of first appearance: Blur, Noise, Sharpen, Other, which
 * is the order of Photoshop's Filter menu. Box Blur is registered but not offered yet: its range is
 * still to be confirmed against Photoshop's.
 *
 * Names, from Adobe's pages as read on 12 December 2026 by PEWORK-246's coordinator in the built-in
 * browser (the fetch tool is refused by helpx.adobe.com with HTTP 403, so the implementer did not
 * read them and relies on that reading):
 * - `Filter ▸ Sharpen ▸ Unsharp Mask`, a dialog with Amount 1 to 500 %, Radius 0.1 to 250 pixels
 *   and Threshold 0 to 255, applied with OK (last updated 23 February 2026):
 *   https://helpx.adobe.com/photoshop/desktop/effects-filters/smart-filters/sharpen-images-with-unsharp-mask.html
 *   Our Radius stops at 64 (see `unsharpMaskDefinition`).
 * - `Filter ▸ Blur ▸ Gaussian Blur`, with a Radius control:
 *   https://helpx.adobe.com/photoshop/desktop/effects-filters/blur-sharpen-filters/overview-of-adding-blur-to-images.html
 *   (and https://helpx.adobe.com/photoshop/using/filter-effects-reference.html, not read).
 * - `Filter ▸ Other ▸ High Pass`: listed under "Other filters" in Adobe's filter effects reference
 *   (last updated 4 October 2026, read on 12 December 2026 in the built-in browser), "Retains edge
 *   detail in specified radius where sharp color transitions occur, suppressing the rest":
 *   https://helpx.adobe.com/photoshop/using/filter-effects-reference.html
 *   The page gives no Radius range or default, so the app's own range stands.
 * - `Filter ▸ Other ▸ Reduce Color Fringing…` (PEWORK-1039): this app's own filter, not an Adobe command
 *   (ADR 0011 D9; never "Defringe"). GPU only: disabled with its reason when the GPU is blocked.
 * - `Filter ▸ Noise ▸ Median`, `Filter ▸ Noise ▸ Dust & Scratches` and `Filter ▸ Blur ▸ Surface
 *   Blur`: the card's reading of the same filter effects reference is that it lists Median and
 *   Dust & Scratches under Noise and Surface Blur under Blur. This implementer did not re-read it
 *   (the fetch tool is refused), and the page's radius ranges are not relied on: the caps are this
 *   app's own (`util/studio-filters.ts`). These three run in slices with progress and Cancel and
 *   have no live preview (`FilterDefinition.execution`).
 */
export const FILTER_MENU = [
  'blur.gaussian',
  'blur.surface',
  'noise.median',
  'noise.dust-and-scratches',
  'sharpen.unsharp-mask',
  'other.high-pass',
  'other.fringe-reduction',
] as const satisfies readonly RegisteredFilterType[];
export type FilterMenuType = (typeof FILTER_MENU)[number];

export type RegisteredFilterType = keyof typeof FILTER_REGISTRY;

export const registeredFilterTypes = (): RegisteredFilterType[] =>
  Object.keys(FILTER_REGISTRY) as RegisteredFilterType[];

export const isRegisteredFilterType = (type: unknown): type is RegisteredFilterType =>
  typeof type === 'string' && Object.prototype.hasOwnProperty.call(FILTER_REGISTRY, type);

export const getFilterDefinition = (type: RegisteredFilterType): FilterDefinition => FILTER_REGISTRY[type];
