import { invertPixels } from '../tools/invert.ts';
import { boxBlur, BOX_BLUR_MAX_RADIUS } from './box-blur.ts';
import { GAUSSIAN_MAX_RADIUS, gaussianBlurRgba8, gaussianWeights } from './gaussian.ts';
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
 *   byte, so replay may run either; the processor uses the GPU where WebGL2 runs and falls back to
 *   the CPU for anything the GPU refuses (`FilterShaderError`).
 * - **Selection coverage is not the filter's business.** The CPU function filters the whole raster;
 *   `filter-contract.ts` applies the selection once, after the whole stack, as masked replacement.
 *   So the optional `mask` argument of the PEWORK-247 utils (a straight-RGBA blend) is never passed.
 *
 * Registered: Invert (point, with v1 semantics), Box Blur and Gaussian Blur (neighbourhood). The
 * other PEWORK-247 utils are not registered yet; see the PEWORK-241 report for why each waits.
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

export type FilterParamUnit = 'px' | 'percent' | 'none';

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
 * Either throws `FilterShaderError` for anything the GPU cannot do, and the caller runs `cpu`.
 */
export type FilterGpuPass = Readonly<
  | { fragmentShader: string }
  | { run: (runner: WebGL2FilterRunner, raster: FilterRaster, params: FilterParams) => Uint8ClampedArray }
>;

export type FilterAlgorithm = Readonly<{
  /** Straight-alpha RGBA8 in, new straight-alpha RGBA8 of the same size out. Never mutates `raster`. */
  cpu: (raster: FilterRaster, params: FilterParams, edge: FilterEdgeMode) => Uint8ClampedArray;
  /** An optional GPU implementation, byte-identical to `cpu`. Only `clamp` edges exist, so it takes none. */
  gpu?: FilterGpuPass;
}>;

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
      // `invertPixels` (tested in `webgl2-filter-runner.test.ts` and in Chrome).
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
  // The kernel's half-width, ceil(3 * radius), exactly as `gaussianWeights` computes it.
  halo: (params) => (gaussianWeights(params.radius).length - 1) >> 1,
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

export const FILTER_REGISTRY = {
  [invertDefinition.type]: invertDefinition,
  [boxBlurDefinition.type]: boxBlurDefinition,
  [gaussianBlurDefinition.type]: gaussianBlurDefinition,
} as const satisfies Readonly<Record<string, FilterDefinition>>;

/**
 * The filters `Filter` offers as commands with a dialog, in menu order (PEWORK-245, FLT-06). Each
 * sits at its definition's `menuPath`. Box Blur is registered but not offered yet: its range is
 * still to be confirmed against Photoshop's.
 *
 * Names: Adobe documents Gaussian Blur at `Filter ▸ Blur ▸ Gaussian Blur`, with a Radius control
 * and a Preview box (https://helpx.adobe.com/photoshop/using/filter-effects-reference.html and
 * https://helpx.adobe.com/photoshop/desktop/effects-filters/blur-sharpen-filters/overview-of-adding-blur-to-images.html).
 * Neither page could be fetched when this was written (the fetch was refused with HTTP 403), so the
 * names are the widely documented ones, not checked against those pages.
 */
export const FILTER_MENU = ['blur.gaussian'] as const satisfies readonly RegisteredFilterType[];
export type FilterMenuType = (typeof FILTER_MENU)[number];

export type RegisteredFilterType = keyof typeof FILTER_REGISTRY;

export const registeredFilterTypes = (): RegisteredFilterType[] =>
  Object.keys(FILTER_REGISTRY) as RegisteredFilterType[];

export const isRegisteredFilterType = (type: unknown): type is RegisteredFilterType =>
  typeof type === 'string' && Object.prototype.hasOwnProperty.call(FILTER_REGISTRY, type);

export const getFilterDefinition = (type: RegisteredFilterType): FilterDefinition => FILTER_REGISTRY[type];
