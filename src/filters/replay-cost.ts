import { readStoredFilterStack } from './filter-contract.ts';
import { getFilterDefinition, type FilterParams, type RegisteredFilterType } from './filter-registry.ts';
import { activeFilters } from './filter-stack.ts';

/**
 * PEWORK-1028 (audit A8): how long one history step takes to REPLAY, synchronously, on undo, redo and
 * materialization, and the freeze guard that refuses to commit a step whose replay would freeze the
 * page for longer than {@link REPLAY_FREEZE_CEILING_MS} unless a checkpoint covers it (ADR 0011 D2/D6;
 * checkpoints are PEWORK-266).
 *
 * THE MODEL. One replayed step is one `filter` processor call: a fixed per-call cost (`processorFixedMs`:
 * the upload, the `readPixels` sync, the `getImageData` / `putImageData` calls, which a 16384 x 1 strip pays
 * as much as a large raster does), a per-pixel cost for the canvas round trip (`drawImage`, `getImageData`,
 * `putImageData`), both paid once per call, plus each enabled entry's own cost:
 *   GPU form   MP * (msPerMp + msPerMpPerHaloPx * halo)          (halo: the registry's own, ceil(3 sigma))
 *   sliced     `studioFilterEstimateMs` through the registry's `sliced.estimateMs` (the util reference that
 *              replay runs synchronously; its constants are `studio-bands.ts`'s, not re-fitted here)
 * with MP = pixels / 1e6. GPU coefficients come from the injected, qualified profile of the running
 * hardware; {@link ADR0005_REFERENCE_COST_MODEL} is the reference fit to ADR 0005's measured tables
 * (Apple M3 Pro, Chrome 158, ANGLE Metal), used to pin the model's shape and as the conservative stand-in
 * for the freeze guard until a profile exists. It is NOT a qualified profile.
 *
 * A step with a GPU form cannot replay without a usable GPU (ADR 0011: no CPU fallback), so with the GPU
 * unavailable such a step is `needs-gpu`, not a CPU time. Box Blur has neither form, so `unmodelled-filter`.
 *
 * Pure; never throws on hostile input; reads every caller object once.
 */

/** The longest a non-checkpointed step may take to replay synchronously (owner decision, ADR 0011). */
export const REPLAY_FREEZE_CEILING_MS = 2000;

/** The registry types that have a GPU form, and so a GPU cost coefficient. */
export const GPU_COSTED_FILTER_TYPES = Object.freeze([
  'adjustment.invert',
  'blur.gaussian',
  'sharpen.unsharp-mask',
  'other.high-pass',
  'other.fringe-reduction',
] as const satisfies readonly RegisteredFilterType[]);
export type GpuCostedFilterType = (typeof GPU_COSTED_FILTER_TYPES)[number];

export type GpuFilterCost = Readonly<{ msPerMp: number; msPerMpPerHaloPx: number }>;

export type FilterCostModel = Readonly<{
  /** The processor call's fixed cost in ms, whatever the size, paid once per replayed step. */
  processorFixedMs: number;
  /** The processor's canvas round trip, per megapixel, paid once per replayed step. */
  processorBaseMsPerMp: number;
  gpu: Readonly<Record<GpuCostedFilterType, GpuFilterCost>>;
}>;

/**
 * The reference fit to ADR 0005 (processor times on Apple M3 Pro, Chrome 158, ANGLE Metal; rounded): the
 * processor call 4.3 ms fixed + 4.5 ms/MP (Invert's replay, undo after 10 steps: 21 / 63 / 84 ms at
 * 4 / 12 / 16 MP); the Gaussian family linear in the halo between r = 2.5 (halo 8) and r = 64 (halo 192),
 * one shared halo slope of 0.038 ms/MP/px. The fixed term and the base were fitted together on a 0.1 ms /
 * 0.1 ms/MP grid to the smallest worst relative error over the 25 GPU cells: 10.9 % (5.3 ms/MP with no fixed
 * term gave 17.8 %). The pin test holds it within 25 % of every measured cell. ADR 0005 has no cell below
 * 4 MP, so the fixed term is weakly determined here; the stress harness fits it from strips (brief, item 4).
 *
 * Reduce Color Fringing (PEWORK-1039) is not in ADR 0005: its coefficients come from the DF-3 runner timings on the
 * same machine (Browser pane, ANGLE Metal, worst-case image with most pixels gated, `defringe` call alone, upload and
 * read-back included): 1 MP 13-17 ms at reach 4 (halo 7) and 22 ms at reach 8 (halo 11); 4 MP 44-53 ms and
 * 85-99 ms. Per MP that is 11-17 at halo 7 and 21-25 at halo 11. The cost grows with the square of the reach (the
 * propagation window is (2 reach + 1)^2 taps), so a straight line in the halo through these cells has a NEGATIVE
 * intercept (4 MP upper ends: 13.25 and 24.75 ms/MP give a slope of 2.9 and -6.9 at halo 0), which a coefficient
 * cannot be. The min-max fit with msPerMp >= 0 over the four cell ranges, on a 0.1 / 0.01 grid, is msPerMp 0 and
 * 1.94 ms/MP/px (worst error 3 %); rounded up to 2.0 it is at or above the lower end of every cell (14, 22, 56,
 * 88 ms against 13-17, 22, 44-53, 85-99) and at most 6 % over an upper end. Not measured: reach 1..3 and fringe
 * width 3 (halo 4..6 and 12); at reach 1 the square law extrapolates to about 9 ms/MP where this line gives 8. One
 * machine's reference, not a qualified profile.
 */
export const ADR0005_REFERENCE_COST_MODEL: FilterCostModel = Object.freeze({
  processorFixedMs: 4.3,
  processorBaseMsPerMp: 4.5,
  gpu: Object.freeze({
    'adjustment.invert': Object.freeze({ msPerMp: 0, msPerMpPerHaloPx: 0 }),
    'blur.gaussian': Object.freeze({ msPerMp: 1.9, msPerMpPerHaloPx: 0.038 }),
    'sharpen.unsharp-mask': Object.freeze({ msPerMp: 5.9, msPerMpPerHaloPx: 0.038 }),
    'other.high-pass': Object.freeze({ msPerMp: 4.9, msPerMpPerHaloPx: 0.038 }),
    'other.fringe-reduction': Object.freeze({ msPerMp: 0, msPerMpPerHaloPx: 2 }),
  }),
});

export type ReplayBackend = Readonly<{ gpu: 'available' | 'unavailable'; model: FilterCostModel }>;

export type ReplayStepKind = 'gpu' | 'cpu-sliced';

export type ReplayStepEstimate = Readonly<{ type: RegisteredFilterType; kind: ReplayStepKind; ms: number }>;

export type ReplayEstimate = Readonly<{
  ok: true;
  /** The whole processor call: the canvas round trip (when any entry is enabled) plus every entry. */
  ms: number;
  processorMs: number;
  steps: readonly ReplayStepEstimate[];
}>;

export type ReplayCostRefusalReason = 'invalid-request' | 'needs-gpu' | 'unmodelled-filter';

export type ReplayCostRefusal = Readonly<{ ok: false; reason: ReplayCostRefusalReason; detail: string }>;

const refuse = (reason: ReplayCostRefusalReason, detail: string): ReplayCostRefusal =>
  Object.freeze({ ok: false, reason, detail });

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;

function ownData(record: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined) return undefined;
  if (!('value' in descriptor)) throw new TypeError(`${key} is an accessor, not a data property`);
  return descriptor.value as unknown;
}

const isCoefficient = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e9;

/** A frozen copy of a cost model, or a reason it is not one. Reads every field once. */
export function readFilterCostModel(value: unknown): FilterCostModel | string {
  try {
    if (!isObject(value)) return 'the cost model must be an object';
    for (const key of Reflect.ownKeys(value)) {
      if (key !== 'processorFixedMs' && key !== 'processorBaseMsPerMp' && key !== 'gpu') {
        return `unknown cost model key ${String(key)}`;
      }
    }
    const fixed = ownData(value, 'processorFixedMs');
    const base = ownData(value, 'processorBaseMsPerMp');
    const gpu = ownData(value, 'gpu');
    if (!isCoefficient(fixed)) return 'processorFixedMs must be a finite number from 0 to 1e9';
    if (!isCoefficient(base)) return 'processorBaseMsPerMp must be a finite number from 0 to 1e9';
    if (!isObject(gpu)) return 'gpu must be an object';
    const keys = Reflect.ownKeys(gpu);
    for (const key of keys) {
      if (typeof key !== 'string' || !(GPU_COSTED_FILTER_TYPES as readonly string[]).includes(key)) {
        return `gpu.${String(key)} is not a filter with a GPU form`;
      }
    }
    const copy: Partial<Record<GpuCostedFilterType, GpuFilterCost>> = {};
    for (const type of GPU_COSTED_FILTER_TYPES) {
      const entry = ownData(gpu, type);
      if (!isObject(entry)) return `gpu.${type} is missing`;
      for (const key of Reflect.ownKeys(entry)) {
        if (key !== 'msPerMp' && key !== 'msPerMpPerHaloPx') return `unknown key gpu.${type}.${String(key)}`;
      }
      const msPerMp = ownData(entry, 'msPerMp');
      const msPerMpPerHaloPx = ownData(entry, 'msPerMpPerHaloPx');
      if (!isCoefficient(msPerMp) || !isCoefficient(msPerMpPerHaloPx)) {
        return `gpu.${type} needs msPerMp and msPerMpPerHaloPx as finite numbers from 0 to 1e9`;
      }
      copy[type] = Object.freeze({ msPerMp, msPerMpPerHaloPx });
    }
    return Object.freeze({
      processorFixedMs: fixed,
      processorBaseMsPerMp: base,
      gpu: Object.freeze(copy as Record<GpuCostedFilterType, GpuFilterCost>),
    });
  } catch {
    return 'the cost model cannot be read';
  }
}

const isGpuCosted = (type: RegisteredFilterType): type is GpuCostedFilterType =>
  (GPU_COSTED_FILTER_TYPES as readonly string[]).includes(type);

type Entry = Readonly<{ type: RegisteredFilterType; algo: number; params: FilterParams }>;

/** One entry's replay cost in ms, or a refusal. `pixels` and `model` are already validated. */
function entryMs(
  entry: Entry,
  pixels: number,
  gpuAvailable: boolean,
  model: FilterCostModel
): ReplayStepEstimate | ReplayCostRefusal {
  const definition = getFilterDefinition(entry.type);
  const algorithm = definition.algorithms[entry.algo];
  if (algorithm?.gpu) {
    if (!gpuAvailable) return refuse('needs-gpu', `${definition.label} replays only on the GPU, and none is available`);
    if (!isGpuCosted(entry.type)) return refuse('unmodelled-filter', `${definition.label} has no GPU cost coefficient`);
    const cost = model.gpu[entry.type];
    const ms = (pixels / 1e6) * (cost.msPerMp + cost.msPerMpPerHaloPx * definition.halo(entry.params));
    return Object.freeze({ type: entry.type, kind: 'gpu', ms });
  }
  if (algorithm?.sliced) {
    return Object.freeze({
      type: entry.type,
      kind: 'cpu-sliced',
      ms: algorithm.sliced.estimateMs(pixels, entry.params),
    });
  }
  return refuse(
    'unmodelled-filter',
    `${definition.label} has no GPU or sliced form, so its replay cost is not modelled`
  );
}

/**
 * The estimated synchronous replay time of one stored filter step: `stack` as history holds it (read strictly),
 * on a raster of `pixels` pixels, with `backend`'s GPU state and cost model. Never throws.
 */
export function estimateReplayMs(
  stack: unknown,
  pixels: unknown,
  backend: unknown
): ReplayEstimate | ReplayCostRefusal {
  if (typeof pixels !== 'number' || !Number.isSafeInteger(pixels) || pixels < 1) {
    return refuse('invalid-request', 'pixels must be a positive safe integer');
  }
  let gpuState: unknown;
  let modelInput: unknown;
  try {
    if (!isObject(backend)) return refuse('invalid-request', 'the backend must be an object');
    gpuState = ownData(backend, 'gpu');
    modelInput = ownData(backend, 'model');
  } catch {
    return refuse('invalid-request', 'the backend cannot be read');
  }
  if (gpuState !== 'available' && gpuState !== 'unavailable') {
    return refuse('invalid-request', "backend.gpu must be 'available' or 'unavailable'");
  }
  const model = readFilterCostModel(modelInput);
  if (typeof model === 'string') return refuse('invalid-request', model);
  let stored: ReturnType<typeof readStoredFilterStack>;
  try {
    stored = readStoredFilterStack(stack);
  } catch (error) {
    return refuse('invalid-request', error instanceof Error ? error.message : 'the stack cannot be read');
  }
  const gpuAvailable = gpuState === 'available';
  const entries: Entry[] =
    stored.version === 1
      ? activeFilters(stored).map((entry) => ({ type: entry.type, algo: 1, params: {} }))
      : stored.filters
          .filter((entry) => entry.enabled)
          .map((entry) => ({ type: entry.type, algo: entry.algo, params: entry.params }));
  if (entries.length === 0) return Object.freeze({ ok: true, ms: 0, processorMs: 0, steps: Object.freeze([]) });
  const processorMs = model.processorFixedMs + (pixels / 1e6) * model.processorBaseMsPerMp;
  const steps: ReplayStepEstimate[] = [];
  let ms = processorMs;
  for (const entry of entries) {
    const step = entryMs(entry, pixels, gpuAvailable, model);
    if ('ok' in step) return step;
    steps.push(step);
    ms += step.ms;
  }
  if (!Number.isFinite(ms)) return refuse('invalid-request', 'the estimate is not a finite number');
  return Object.freeze({ ok: true, ms, processorMs, steps: Object.freeze(steps) });
}

export type ReplayFreezeVerdict =
  | Readonly<{ ok: true; estimateMs: number; checkpointed: boolean }>
  | Readonly<{
      ok: false;
      reason: 'over-replay-freeze-ceiling';
      estimateMs: number;
      ceilingMs: number;
      message: string;
    }>
  | ReplayCostRefusal;

const seconds = (ms: number): string =>
  ms >= 10_000 ? `${Math.ceil(ms / 1000)} s` : `${(Math.ceil(ms / 100) / 10).toFixed(1)} s`;

/**
 * Whether OK may commit a step: refused when its estimated synchronous replay exceeds
 * {@link REPLAY_FREEZE_CEILING_MS} (strictly) and no checkpoint will hold its result. The estimate's own
 * refusals pass through. Never refuses a replay (it is asked before a commit, never during one).
 */
export function replayFreezeVerdict(
  input: Readonly<{ stack: unknown; pixels: unknown; backend: unknown; hasCheckpoint?: unknown; label?: unknown }>
): ReplayFreezeVerdict {
  let stack: unknown;
  let pixels: unknown;
  let backend: unknown;
  let hasCheckpoint: unknown;
  let label: unknown;
  try {
    if (!isObject(input)) return refuse('invalid-request', 'the request must be an object');
    stack = ownData(input, 'stack');
    pixels = ownData(input, 'pixels');
    backend = ownData(input, 'backend');
    hasCheckpoint = ownData(input, 'hasCheckpoint');
    label = ownData(input, 'label');
  } catch {
    return refuse('invalid-request', 'the request cannot be read');
  }
  if (hasCheckpoint !== undefined && typeof hasCheckpoint !== 'boolean') {
    return refuse('invalid-request', 'hasCheckpoint must be a boolean');
  }
  const estimate = estimateReplayMs(stack, pixels, backend);
  if (!estimate.ok) return estimate;
  if (hasCheckpoint === true) return Object.freeze({ ok: true, estimateMs: estimate.ms, checkpointed: true });
  if (estimate.ms <= REPLAY_FREEZE_CEILING_MS) {
    return Object.freeze({ ok: true, estimateMs: estimate.ms, checkpointed: false });
  }
  const name = typeof label === 'string' && label.trim() !== '' ? label.trim() : 'This filter';
  return Object.freeze({
    ok: false,
    reason: 'over-replay-freeze-ceiling',
    estimateMs: estimate.ms,
    ceilingMs: REPLAY_FREEZE_CEILING_MS,
    message: `${name} with these settings on this layer would take an estimated ${seconds(estimate.ms)} to redo every time you undo or redo past it, longer than the ${seconds(REPLAY_FREEZE_CEILING_MS)} this app allows. This is an estimate. Try a smaller radius or a smaller layer. Your image and history are unchanged.`,
  });
}
