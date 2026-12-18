import type { FilterAlgorithmRun, FilterStackV2 } from './filter-contract.ts';
import {
  getFilterDefinition,
  type FilterAlgorithm,
  type FilterEdgeMode,
  type FilterParams,
  type FilterRaster,
} from './filter-registry.ts';
import type { FilterStack } from './filter-stack.ts';
import {
  FilterGpuUnavailableError,
  FilterShaderError,
  getWebGL2FilterRunner,
  gpuUnavailableReason,
  reportGpuRunFailure,
  type WebGL2FilterRunner,
} from './webgl2-filter-runner.ts';
import type { GpuFailureReason } from './gpu-runner-lifecycle.ts';

/**
 * Where the filter processor runs a filter (PEWORK-1027, audit A1). Devices with no usable GPU are not
 * supported for filters with a GPU form, so those run on the GPU or not at all: no GPU, a raster side
 * over MAX_TEXTURE_SIZE, a lost context, OUT_OF_MEMORY, a program the driver refuses or any other GL
 * error throws a `FilterGpuUnavailableError` with its reason, and the CPU function is never called.
 * The processor's caller turns that into its own failure: the dialog and the menu say `needs-gpu`
 * (`hooks/filter-gpu-refusal.ts`), and history navigation fails closed with the history kept intact
 * (`useHistory.ts`, the replay `catch`).
 *
 * Filters with no GPU form are a different case: Box Blur (registered, not in the menu) and the three
 * studio filters that run in slices (Median, Surface Blur, Dust and Scratches), whose stored entries
 * replay through `cpu`. `runCpuOnlyFilter` is the one production call of an algorithm's `cpu`, and it
 * refuses an algorithm that has a GPU form, so the type and the code agree that a GPU-form filter
 * never reaches the CPU (a source scan in `gpu-only-execution.test.ts` keeps it that way).
 */

export type FilterRunBackend = 'webgl2' | 'cpu';

/** An algorithm with no GPU form: the only kind that may run its `cpu` outside a test. */
export type CpuOnlyFilterAlgorithm = FilterAlgorithm & Readonly<{ gpu?: undefined }>;

const NO_GPU_MESSAGES: Record<GpuFailureReason, string> = {
  'no-webgl2': 'WebGL2 is not available in this browser',
  'context-lost': 'The GPU context was lost and could not be recreated yet',
  'out-of-memory': 'The GPU ran out of memory',
  'texture-limit': "A side of the raster is over this GPU's texture limit",
  compile: 'A filter program did not compile on this GPU',
  'gl-error': 'The GPU could not run the filter',
};

/** The runner, or a typed refusal naming why there is none. Never an untyped throw. */
export const requireWebGL2FilterRunner = (): WebGL2FilterRunner => {
  const runner = getWebGL2FilterRunner();
  if (runner) return runner;
  const reason = gpuUnavailableReason();
  throw new FilterGpuUnavailableError(reason, NO_GPU_MESSAGES[reason]);
};

/**
 * The GPU failure of the run in progress, for whoever opened the scope (review finding 7): a
 * per-run answer, where comparing a global failure counter before and after would also catch a
 * failure of some other run that happened meanwhile. Only synchronous work inside the scope counts.
 */
let runScope: { failure: GpuFailureReason | null } | null = null;

/** Records `error`'s reason in the open scope, if it is a GPU refusal; returns `error`. */
const noted = (error: unknown): unknown => {
  if (runScope && error instanceof FilterGpuUnavailableError) runScope.failure = error.reason;
  return error;
};

/**
 * The runner, ready for a `width × height` raster: no runner, a context lost since it was handed out
 * (it then gives no texture limit, review finding 5), or a side over the texture limit is a typed
 * refusal, reported to the lifecycle, before anything is allocated or staged.
 */
export const requireGpuForRaster = (width: number, height: number): WebGL2FilterRunner => {
  try {
    const runner = requireWebGL2FilterRunner();
    const maxSide = runner.contextLost ? null : runner.maxTextureSize;
    if (typeof maxSide !== 'number' || !Number.isFinite(maxSide) || maxSide <= 0) {
      reportGpuRunFailure('context-lost');
      throw new FilterGpuUnavailableError('context-lost', NO_GPU_MESSAGES['context-lost']);
    }
    if (width > maxSide || height > maxSide) {
      reportGpuRunFailure('texture-limit');
      throw new FilterGpuUnavailableError(
        'texture-limit',
        `A ${width}×${height} raster exceeds this GPU's texture size (${maxSide})`
      );
    }
    return runner;
  } catch (error) {
    throw noted(error);
  }
};

/**
 * Runs `run` (synchronously) and returns its value with the reason of the GPU refusal any filter
 * run inside it threw, or null. The processor runs synchronously, in a preview and in the
 * synchronous part of a commit, so a commit's promise is enough: open the scope around the call
 * that returns it. Scopes nest; the inner one sees its own failures only.
 */
export function withGpuRunScope<T>(run: () => T): { value: T; gpuFailure: GpuFailureReason | null } {
  const outer = runScope;
  const scope = { failure: null as GpuFailureReason | null };
  runScope = scope;
  try {
    return { value: run(), gpuFailure: scope.failure };
  } finally {
    runScope = outer;
  }
}

/** A GPU failure from a runner method keeps its type; a bare `FilterShaderError` becomes `gl-error`. */
const typed = (error: unknown): unknown =>
  error instanceof FilterShaderError && !(error instanceof FilterGpuUnavailableError)
    ? new FilterGpuUnavailableError('gl-error', error.message)
    : error;

/**
 * An algorithm with no GPU form, on its CPU function. Refuses one that has a GPU form: that one runs
 * on the GPU only (`runFilterAlgorithm`).
 */
export const runCpuOnlyFilter = (
  algorithm: CpuOnlyFilterAlgorithm,
  raster: FilterRaster,
  params: FilterParams,
  edge: FilterEdgeMode
): Uint8ClampedArray => {
  if (algorithm.gpu !== undefined) {
    throw new FilterGpuUnavailableError('gl-error', 'A filter with a GPU form never runs on the CPU');
  }
  return algorithm.cpu(raster, params, edge);
};

/**
 * One filter's algorithm: its GPU form when it has one (or a `FilterGpuUnavailableError`), its CPU
 * function only when it has none. Any error that is not a GPU failure (an out-of-range parameter, a
 * raster whose size does not match its bytes) is the algorithm's own and passes through untouched.
 */
export const runFilterAlgorithm = (
  ...[algorithm, raster, params, edge]: Parameters<FilterAlgorithmRun>
): { pixels: Uint8ClampedArray; backend: FilterRunBackend } => {
  const gpu = algorithm.gpu;
  if (!gpu)
    return { pixels: runCpuOnlyFilter(algorithm as CpuOnlyFilterAlgorithm, raster, params, edge), backend: 'cpu' };
  try {
    const runner = requireGpuForRaster(raster.width, raster.height);
    const pixels =
      'fragmentShader' in gpu
        ? runner.runFragment(raster.data, raster.width, raster.height, gpu.fragmentShader)
        : gpu.run(runner, raster, params);
    return { pixels, backend: 'webgl2' };
  } catch (error) {
    throw noted(typed(error));
  }
};

/**
 * Whether running `stack` needs the GPU: a version 1 stack (Invert) always, a version 2 stack when an
 * enabled filter's algorithm has a GPU form. An entry whose algorithm is unknown is left to the run,
 * which reports it against its entry.
 */
export const filterStackNeedsGpu = (stack: FilterStack | FilterStackV2): boolean =>
  stack.version === 2
    ? stack.filters.some(
        (entry) => entry.enabled && getFilterDefinition(entry.type).algorithms[entry.algo]?.gpu !== undefined
      )
    : stack.filters.some((entry) => entry.enabled);

/**
 * A version 1 stack (Invert, which the Filter Gallery writes) on the GPU, or a
 * `FilterGpuUnavailableError`. `mask` is one coverage byte per pixel, or null for the whole raster.
 */
export const runFilterStackV1OnGpu = (
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  stack: FilterStack,
  mask: Uint8Array | null
): Uint8ClampedArray => {
  try {
    return requireGpuForRaster(width, height).run(pixels, width, height, stack, mask);
  } catch (error) {
    throw noted(typed(error));
  }
};
