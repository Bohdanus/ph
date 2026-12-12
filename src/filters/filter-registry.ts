import { invertPixels } from '../tools/invert.ts';
import { boxBlur, BOX_BLUR_MAX_RADIUS } from './box-blur.ts';
import { GAUSSIAN_MAX_RADIUS, gaussianBlurRgba8 } from './gaussian.ts';
import { GAUSSIAN_HORIZONTAL_FRAGMENT_SHADER, GAUSSIAN_VERTICAL_FRAGMENT_SHADER } from './webgl2-filter-runner.ts';

/**
 * The filter registry of filter contract v2 (PEWORK-241, FLT-03): one entry per filter, and the
 * single place a stored v2 filter entry is resolved against. A stored entry names a `type` and the
 * `algo` its pixels were computed with; replay runs exactly that algorithm, so a document reopens
 * with the arithmetic it was applied with.
 *
 * Rules every entry keeps:
 * - **algo** is bumped whenever the arithmetic changes, and the old algorithm stays registered, so
 *   history written with it keeps replaying byte for byte. `algo` is what Apply writes today.
 * - **Deterministic arithmetic** for stored pixels. Convolutions use integer arithmetic. Gaussian
 *   weight generation uses the fixed `expApprox` sequence before quantizing to integer weights; its
 *   supported radius grid is pinned by a hash test. Avoid engine-dependent transcendental Math
 *   functions such as `Math.exp`, `Math.pow` and `Math.sin`. A random filter stores its seed as a
 *   parameter (`usesSeed`), so replay draws the same numbers.
 * - **Neighbourhood filters average premultiplied colour** (colour weighted by alpha); averaging
 *   straight colour lets the colour of transparent pixels bleed in, which is a defect.
 * - **The CPU function is the definition.** It reads straight-alpha RGBA8, returns new straight-alpha
 *   RGBA8 of the same size, and never mutates its input. A GPU descriptor records an optional
 *   byte-identical implementation; v2 replay still runs the CPU authority. Gaussian's descriptor
 *   maps the two WebGL2 passes without deciding the UI's missing/lost-GPU policy.
 * - **Selection coverage is not the filter's business.** The CPU function filters the whole raster;
 *   `filter-contract.ts` applies the selection once, after the whole stack, as masked replacement.
 *   So the optional `mask` argument of the PEWORK-247 utils (a straight-RGBA blend) is never passed.
 *
 * Registered: Invert (point, with v1 semantics), Box Blur, and Gaussian Blur. The remaining
 * PEWORK-247 and FLT-05 utils are not registered yet; see the PEWORK-241 report for why each waits.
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
export type FilterDecimalPrecision = 1 | 2 | 3 | 4 | 5 | 6;

/** One parameter on an integer or explicitly fixed-decimal grid, `min + n * step`, `min <= v <= max`. */
type FilterParamSchemaBase = Readonly<{
  key: string;
  min: number;
  max: number;
  step: number;
  default: number;
  unit: FilterParamUnit;
}>;

/** Values are stored on a fixed grid. Decimal parameters name their precision explicitly. */
export type FilterParamSchema =
  | (FilterParamSchemaBase & Readonly<{ type: 'integer' }>)
  | (FilterParamSchemaBase & Readonly<{ type: 'decimal'; precision: FilterDecimalPrecision }>);

export type FilterParams = Readonly<Record<string, number>>;

export type FilterRaster = Readonly<{ width: number; height: number; data: Uint8ClampedArray }>;

export type FilterGpuFormat = 'rgba8ui' | 'rgba16ui' | 'r32ui';

export type FilterGpuPassDescriptor = Readonly<{
  /** Stable runner program id. */
  program: string;
  /** The exact shader source used by the runner. */
  fragmentShader: string;
  inputs: readonly Readonly<{
    uniform: string;
    role: 'source' | 'intermediate' | 'weights';
    format: FilterGpuFormat;
  }>[];
  targetFormat: 'rgba8ui' | 'rgba16ui';
}>;

export type FilterGpuDescriptor =
  /** Backward-compatible shape for a filter implemented with one shader pass. */
  | Readonly<{ fragmentShader: string }>
  | Readonly<{
      kind: 'multi-pass';
      backend: 'webgl2';
      passes: readonly [FilterGpuPassDescriptor, FilterGpuPassDescriptor];
      intermediateFormat: 'rgba16ui';
      outputFormat: 'rgba8ui';
      weights: Readonly<{
        source: 'gaussianWeights';
        parameter: 'radius';
        format: 'r32ui';
        upload: 'texture';
      }>;
    }>;

export type FilterAlgorithm = Readonly<{
  /** Straight-alpha RGBA8 in, new straight-alpha RGBA8 of the same size out. Never mutates `raster`. */
  cpu: (raster: FilterRaster, params: FilterParams, edge: FilterEdgeMode) => Uint8ClampedArray;
  /** Optional GPU plan, byte-identical to `cpu`; multi-pass filters describe their full pipeline. */
  gpu?: FilterGpuDescriptor;
}>;

export type FilterDefinition = Readonly<{
  /** The id stored in history. Never renamed. */
  type: string;
  label: string;
  /** Where the filter will sit in the menu, outermost first. Not wired to any menu yet (FLT-06). */
  menuPath: readonly string[];
  kind: FilterKind;
  params: readonly FilterParamSchema[];
  /** How far, in pixels, one output pixel reads from its own position. 0 for a point filter. */
  halo: (params: FilterParams) => number;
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
    },
  },
} as const satisfies FilterDefinition;

const boxBlurDefinition = {
  type: 'blur.box',
  label: 'Box Blur',
  menuPath: ['Filter', 'Blur', 'Box Blur…'],
  kind: 'neighbourhood',
  // 1..100 is what `box-blur.ts` supports; Photoshop's own range is still to be confirmed (FLT-06).
  params: [{ key: 'radius', type: 'integer', min: 1, max: BOX_BLUR_MAX_RADIUS, step: 1, default: 1, unit: 'px' }],
  halo: (params) => params.radius,
  usesSeed: false,
  algo: 1,
  algorithms: {
    // `box-blur.ts` as of PEWORK-247: premultiplied window sums, clamp-to-edge, floor rounding.
    1: { cpu: (raster, params) => boxBlur(raster, params.radius).data },
  },
} as const satisfies FilterDefinition;

const gaussianDefinition = {
  type: 'blur.gaussian',
  label: 'Gaussian Blur',
  menuPath: ['Filter', 'Blur', 'Gaussian Blur…'],
  kind: 'neighbourhood',
  // Adobe documents the adjustable Radius control but does not publish its initial dialog value.
  // Use 1.0 px as this registry's baseline until Photoshop UI research can verify a default.
  params: [
    {
      key: 'radius',
      type: 'decimal',
      precision: 1,
      min: 0.1,
      max: GAUSSIAN_MAX_RADIUS,
      step: 0.1,
      default: 1,
      unit: 'px',
    },
  ],
  halo: (params) => Math.ceil(3 * params.radius),
  usesSeed: false,
  algo: 1,
  algorithms: {
    1: {
      cpu: (raster, params) => gaussianBlurRgba8(raster.data, raster.width, raster.height, params.radius),
      gpu: {
        kind: 'multi-pass',
        backend: 'webgl2',
        passes: [
          {
            program: 'gaussian.horizontal',
            fragmentShader: GAUSSIAN_HORIZONTAL_FRAGMENT_SHADER,
            inputs: [
              { uniform: 'u_source', role: 'source', format: 'rgba8ui' },
              { uniform: 'u_weights', role: 'weights', format: 'r32ui' },
            ],
            targetFormat: 'rgba16ui',
          },
          {
            program: 'gaussian.vertical',
            fragmentShader: GAUSSIAN_VERTICAL_FRAGMENT_SHADER,
            inputs: [
              { uniform: 'u_pass1', role: 'intermediate', format: 'rgba16ui' },
              { uniform: 'u_source', role: 'source', format: 'rgba8ui' },
              { uniform: 'u_weights', role: 'weights', format: 'r32ui' },
            ],
            targetFormat: 'rgba8ui',
          },
        ],
        intermediateFormat: 'rgba16ui',
        outputFormat: 'rgba8ui',
        weights: { source: 'gaussianWeights', parameter: 'radius', format: 'r32ui', upload: 'texture' },
      },
    },
  },
} as const satisfies FilterDefinition;

export const FILTER_REGISTRY = {
  [invertDefinition.type]: invertDefinition,
  [boxBlurDefinition.type]: boxBlurDefinition,
  [gaussianDefinition.type]: gaussianDefinition,
} as const satisfies Readonly<Record<string, FilterDefinition>>;

export type RegisteredFilterType = keyof typeof FILTER_REGISTRY;

export const registeredFilterTypes = (): RegisteredFilterType[] =>
  Object.keys(FILTER_REGISTRY) as RegisteredFilterType[];

export const isRegisteredFilterType = (type: unknown): type is RegisteredFilterType =>
  typeof type === 'string' && Object.prototype.hasOwnProperty.call(FILTER_REGISTRY, type);

export const getFilterDefinition = (type: RegisteredFilterType): FilterDefinition => FILTER_REGISTRY[type];
