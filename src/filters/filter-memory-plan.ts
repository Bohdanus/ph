import { LedgerError, checkedAdd, checkedMul } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { studioFilterApron } from '../util/studio-filters.ts';
import { readStoredFilterStack, type StoredFilterStack } from './filter-contract.ts';
import {
  getFilterDefinition,
  isRegisteredFilterType,
  type FilterParams,
  type RegisteredFilterType,
} from './filter-registry.ts';
import { activeFilters, MAX_FILTER_STACK_LENGTH } from './filter-stack.ts';
import { gaussianWeights } from './gaussian.ts';
import { studioUnitSize, type StudioFilterSpec } from './studio-bands.ts';

/**
 * PEWORK-1028 (audit A6): the analytic peak memory of one live filter run, read from the code's
 * allocation sites and checked against them. Pure: it allocates nothing of the raster's size and
 * never throws on hostile input (a typed refusal instead).
 *
 * N is the pixel count (`width * height`). Every term below is a whole-raster allocation the code
 * makes. A term marked `recorded` is pinned EXACTLY, AT THE WEBGL API SURFACE, by
 * `filter-memory-plan.test.ts`, which runs the real runner on a recording fake WebGL2 context (live
 * texture bytes at the high-water mark) and intercepts the `Uint8ClampedArray` constructor. A term
 * marked `analytic` is read from the code. Neither sees what lies below the API: ANGLE's D3D11
 * `readPixels` staging texture (about 4N), Metal's upload staging, Chrome's GPU-process transfer and
 * shared-memory copies for uploads and readbacks, lazy zero-initialisation of `texImage2D(null)`
 * textures, allocator slack, and the app's baseline GPU memory (compositor layer textures, other open
 * documents). The qualified profile's 30 % margin (at most 70 % of the largest passing size) must
 * absorb all of that, the baseline included; the stress harness measures it in-app with a realistic
 * document loaded (brief, stress list).
 *
 * VALID ONLY WITHOUT A CPU FALLBACK. Today `tools/filter.ts` (`runFilterOnGpuOrCpu`, and the v1 path)
 * falls back to the CPU reference after a `FilterShaderError`, which allocates outside this plan (the
 * CPU Gaussian holds about 20N more). The CPU bound holds only once PEWORK-1027 (A1/A2: typed GPU-only
 * refusal, fallback removed) is on main; the admission wiring must not land before it.
 *
 * GPU textures alive at the high-water mark of one runner call (`webgl2-filter-runner.ts`: every
 * texture lives until `RunResources.dispose()` in the `finally`, so the peak is the sum of what the
 * call creates):
 *   Invert v2 (`runFragment`)          source RGBA8UI 4N + target RGBA8UI 4N + pack RGBA8 4N  = 12N
 *   Gaussian / Unsharp / High Pass     source 4N + weights R32UI 4·taps + pass-1 RGBA16UI 8N
 *     (`gaussianBlur`)                 + result RGBA8UI 4N + pack RGBA8 4N             = 20N + 4·taps
 *   Invert v1 stack of k (`run`)       source 4N + mask R8UI N (with a selection) + min(k, 2)
 *                                      pooled RGBA8UI targets 4N each + pack 4N
 *   Reduce Color Fringing (`defringe`, source 4N + tables R32I 1024 x 16 (64 KiB) + Oklab and luminance RGBA32I
 *     path `gpu-defringe`, PEWORK-1039) 16N + two pooled RG32I planes 8N each (four passes share them) + result
 *                                      RGBA8UI 4N + pack RGBA8 4N                        = 44N + 64 KiB
 *     `livePathOf` maps `other.fringe-reduction` to it (DF-4).
 * CORRECTION to ADR 0005 "Peak memory" (366 MiB at 24 MP = 16N for the Gaussian's "source, RGBA16UI
 * pass 1, result"): it omits the RGBA8 pack (readback) target. The code holds 20N + 4·taps, 458 MiB
 * at 24 MP (24,000,000 px), plus the 1.5 KiB weights texture at r = 64.
 *
 * GPU runs of a stack are sequential and each disposes its textures before the next starts, so a
 * stack's GPU peak is the LARGEST run (`gpuBytes`); `gpuChurnBytes` is the SUM, the bound if the
 * driver frees deleted textures late (audit M4; unmeasured, see the brief's stress list).
 *
 * CPU (JS heap and canvas) of the `filter` processor (`tools/filter.ts`). Held for the whole call:
 *   processor canvas (OffscreenCanvas of the raster) 4N                              analytic
 *   its ImageData (`getImageData`) 4N                                                analytic
 *   browser staging of `getImageData` / `putImageData` 4N                            analytic
 *   selection coverage mask (`createSelectionAlphaMask`) N, with a selection         analytic
 *   a raster selection's decoded mask, ceil(mask pixels / 8)                         analytic
 * The last is sized by the MASK, which may be far larger than the layer, so a request carries its dimensions
 * (`rasterMask`, PEWORK-2114). `selection-mask.ts` keeps those bytes cached, so they are held for the whole call.
 * Building that mask happens after the canvas and ImageData exist and before any run, and is its own candidate peak.
 * A request says no more of the outline than that, so the worst phase any selection can reach is planned (PEWORK-1527):
 * a feathered one holds its rasterized coverage N and two Float32 distance planes 8N (PEWORK-2111 fills them straight
 * from the coverage), and the plan adds a result N. `createSelectionAlphaMask` writes that result into the coverage
 * (PEWORK-2093), so the plan stands N above what is held. Rasterizing a polygon (canvas 4N, its ImageData 4N, coverage
 * N) holds no more than those 9N; the browser staging of that `getImageData` falls in the processor's staging term,
 * which is idle then. The regional mask (PEWORK-2070) allocates the same over its rectangle, at most N pixels.
 * NOT counted: where the engine has no `Uint8Array.fromBase64`, the decode's `atob` string, as long as the decoded mask.
 * It is gone before the coverage and the planes exist, so it passes the plan only when the decoded mask (at most
 * `MAX_RASTER_SELECTION_PIXELS` / 8 = 2 MiB) is over ten bytes a layer pixel, a run of a few MiB.
 * The staging term follows ADR 0005 "Peak memory" (analytic ~275 MiB = 12N at 24 MP for "canvas,
 * ImageData and its staging"; +183 MiB measured in the renderer): the readback and the write-back each
 * go through a browser-side copy of the whole raster that JS never sees, and the larger of the two is
 * counted once because they are not concurrent (`getImageData` returns before the filters run,
 * `putImageData` runs after them).
 * Per GPU run (v2): readback `Uint8ClampedArray` 4N (recorded), Unsharp Mask / High Pass combine output
 * 4N (recorded), the Gaussian weights `Uint32Array` 4·taps (analytic).
 * HOW RUNS COMBINE (v2, `applyFilterStackV2`): run i reads the previous run's result and returns a new
 * one; after the assignment the previous result is unreachable (only `original`, the ImageData, stays).
 * So the reachable peak is the processor terms plus the LARGEST of: run i's own allocations plus the
 * 4N result it reads (i >= 1), and, with a selection, the last result plus the `replaceByCoverage`
 * output (8N). V8 runs a full collection before it reports out-of-memory, so the reachable set, not the
 * sum of every allocation, is what can crash the tab; RSS may still show more until a collection, and
 * that slack is a calibration item (stress list). This is an upper bound on what is reachable, not a
 * measurement.
 * The three sliced studio filters (Median, Surface Blur, Dust & Scratches) have no GPU form; their
 * live path is the dialog's sliced run then the commit (`useFilterDialog.ts`): the dialog's read
 * canvas 4N, the banded raster 4N (kept as the precomputed entry's input), the job's output 4N (its
 * output), the job's pad and mask scratch, then the processor base above. Their REPLAY runs the
 * util's whole-raster reference, whose working set is not modelled here (stress list).
 *
 * Box Blur is registered but has neither a GPU nor a sliced form, so it has no live path under the
 * GPU-only policy (ADR 0011): `no-live-path`.
 */

export type FilterPlanDomain = 'gpu' | 'cpu';
export type FilterPlanBasis = 'recorded' | 'analytic';
/**
 * `processor`: held for the whole processor call; `run`: allocated by one entry's runner call (one item per entry);
 * `mask`: held only while the selection's coverage is built, before the first run; `final`: allocated after the last run
 * (the selection's `replaceByCoverage` output).
 */
export type FilterPlanScope = 'run' | 'processor' | 'mask' | 'final';

export type FilterPlanItem = Readonly<{
  label: string;
  bytes: number;
  domain: FilterPlanDomain;
  basis: FilterPlanBasis;
  scope: FilterPlanScope;
}>;

export type RasterMaskSize = Readonly<{ width: number; height: number }>;

export type FilterPlanPath =
  'gpu-fragment' | 'gpu-gaussian' | 'gpu-gaussian-combine' | 'gpu-defringe' | 'gpu-v1-stack' | 'cpu-sliced';

export type FilterPlanRequest = Readonly<{
  type: RegisteredFilterType;
  /** 1 for the Filter Gallery's version-1 Invert stack, 2 for the registry (the default). */
  version: 1 | 2;
  params: FilterParams;
  width: number;
  height: number;
  hasSelection: boolean;
  /** The dimensions of the selection's packed raster mask, where it has one; read only with `hasSelection`. */
  rasterMask?: RasterMaskSize;
  /** How many enabled entries of this filter, with these parameters, the stack holds (1 for a dialog). */
  stackLength: number;
}>;

export type FilterMemoryPlan = Readonly<{
  ok: true;
  /** A frozen copy of what was planned; the admission gate and the cost model read it, never the caller's object. */
  request: FilterPlanRequest;
  /** Every path the stack's entries take, in stack order (one per enabled entry; one for a v1 stack). */
  paths: readonly FilterPlanPath[];
  /** Whether any entry runs on the GPU, so the run needs a usable WebGL2 context. */
  requiresGpu: boolean;
  /** Live GPU texture bytes at the high-water mark: the largest single runner call. */
  gpuBytes: number;
  /** The sum over runner calls: the bound if the driver frees deleted textures late. */
  gpuChurnBytes: number;
  /** JS heap and canvas bytes reachable at the call's peak (see the header: processor terms + the largest run). */
  cpuBytes: number;
  /** Every allocation, once each. The CPU items do not sum to `cpuBytes`: runs are not live together. */
  items: readonly FilterPlanItem[];
  /** The strictly read, frozen stack that was planned: the one copy every later estimate must use. */
  stack: StoredFilterStack;
}>;

export type FilterPlanRefusalReason =
  'invalid-request' | 'unknown-filter' | 'no-live-path' | 'unplanned-algo' | 'overflow';

export type FilterPlanRefusal = Readonly<{ ok: false; reason: FilterPlanRefusalReason; detail: string }>;

export type FilterPlanOutcome = FilterMemoryPlan | FilterPlanRefusal;

/** Bytes per texel of the sized internal formats the runner creates (WebGL2 / ES 3.0 table 3.13). */
export const RUNNER_TEXEL_BYTES = Object.freeze({
  rgba8ui: 4,
  rgba16ui: 8,
  rgba8: 4,
  r8ui: 1,
  r32ui: 4,
  r32i: 4,
  rg32i: 8,
  rgba32i: 16,
});

/** The defringe table texture: 1024 x 16 R32I texels (`webgl2-defringe.ts`, `DEFRINGE_TABLE_WIDTH` x `_HEIGHT`). */
const DEFRINGE_TABLE_TEXELS = 1024 * 16;

/**
 * What one `defringe` runner call allocates for an `n`-pixel raster (path `gpu-defringe`): every GPU texture alive
 * at its high-water mark, and the CPU arrays it creates. Exported for the runner's own test, which records the
 * same run on a software WebGL2 context.
 */
export function defringeRunItems(n: number): FilterPlanItem[] {
  const gpu = (label: string, bytes: number): FilterPlanItem => ({
    label,
    bytes,
    domain: 'gpu',
    basis: 'recorded',
    scope: 'run',
  });
  const tables = checkedMul(DEFRINGE_TABLE_TEXELS, RUNNER_TEXEL_BYTES.r32i);
  return [
    gpu('source texture RGBA8UI', checkedMul(n, RUNNER_TEXEL_BYTES.rgba8ui)),
    gpu('tables texture R32I', tables),
    gpu('Oklab and luminance target RGBA32I', checkedMul(n, RUNNER_TEXEL_BYTES.rgba32i)),
    gpu('luminance rows, then dilated axial, target RG32I', checkedMul(n, RUNNER_TEXEL_BYTES.rg32i)),
    gpu('edge and axial, then gate and alpha, target RG32I', checkedMul(n, RUNNER_TEXEL_BYTES.rg32i)),
    gpu('result target RGBA8UI', checkedMul(n, RUNNER_TEXEL_BYTES.rgba8ui)),
    gpu('pack (readback) target RGBA8', checkedMul(n, RUNNER_TEXEL_BYTES.rgba8)),
    { label: 'tables upload Int32Array', bytes: tables, domain: 'cpu', basis: 'analytic', scope: 'run' },
    { label: 'readback Uint8ClampedArray', bytes: checkedMul(n, 4), domain: 'cpu', basis: 'recorded', scope: 'run' },
  ];
}

const madeOutcomes = new WeakSet<object>();

/** True only for a plan or refusal this module made: a hand-built or Proxy object is never one, and no trap runs. */
export const isFilterPlanOutcome = (value: unknown): value is FilterPlanOutcome =>
  typeof value === 'object' && value !== null && madeOutcomes.has(value);

/** True only for a plan this module made: a hand-built `{ ok: true, gpuBytes: 0 }` is not one. */
export const isFilterMemoryPlan = (value: unknown): value is FilterMemoryPlan => isFilterPlanOutcome(value) && value.ok;

const refuse = (reason: FilterPlanRefusalReason, detail: string): FilterPlanRefusal => {
  const refusal: FilterPlanRefusal = Object.freeze({ ok: false, reason, detail });
  madeOutcomes.add(refusal);
  return refusal;
};

// ---------------------------------------------------------------------------------------------------------------------
// read-once input

class Hostile extends Error {}

/** One own DATA property, read once; an accessor, a Proxy trap that throws or a missing key is `Hostile`. */
function ownData(record: object, key: string): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(record, key);
  } catch {
    throw new Hostile(`${key} cannot be read`);
  }
  if (descriptor === undefined) return undefined;
  if (!('value' in descriptor)) throw new Hostile(`${key} is an accessor, not a data property`);
  return descriptor.value as unknown;
}

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;

/** A plain copy of a params record: own enumerable data properties holding finite numbers, at most 16. */
function copyParams(value: unknown): Record<string, number> {
  if (!isObject(value) || Array.isArray(value)) throw new Hostile('params must be an object');
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    throw new Hostile('params cannot be read');
  }
  if (keys.length > 16) throw new Hostile('params has too many keys');
  const copy: Record<string, number> = {};
  for (const key of keys) {
    if (typeof key === 'symbol') throw new Hostile('params has a symbol key');
    const field = ownData(value, key);
    if (typeof field !== 'number' || !Number.isFinite(field)) throw new Hostile(`params.${key} is not a finite number`);
    copy[key] = field;
  }
  return copy;
}

const isSide = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

type ReadRequest = Readonly<{
  type: RegisteredFilterType;
  version: 1 | 2;
  params: Record<string, number>;
  width: number;
  height: number;
  hasSelection: boolean;
  rasterMask?: RasterMaskSize;
  stackLength: number;
}>;

/** The frozen dimensions of a raster mask, or `undefined` where there is none. The mask's data is never read. */
function readMaskSize(value: unknown): RasterMaskSize | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Hostile('rasterMask must be an object');
  const width = ownData(value, 'width');
  const height = ownData(value, 'height');
  if (!isSide(width) || !isSide(height))
    throw new Hostile('rasterMask width and height must be positive safe integers');
  return Object.freeze({ width, height });
}

function readRequest(input: unknown): ReadRequest | FilterPlanRefusal {
  if (!isObject(input)) return refuse('invalid-request', 'the request must be an object');
  try {
    const type = ownData(input, 'type');
    const version = ownData(input, 'version');
    const params = ownData(input, 'params');
    const width = ownData(input, 'width');
    const height = ownData(input, 'height');
    const hasSelection = ownData(input, 'hasSelection');
    const stackLength = ownData(input, 'stackLength');
    const rasterMask = readMaskSize(ownData(input, 'rasterMask'));
    if (!isRegisteredFilterType(type))
      return refuse(
        'unknown-filter',
        `no filter ${String(typeof type === 'string' ? type : typeof type)} is registered`
      );
    if (version !== undefined && version !== 1 && version !== 2)
      return refuse('invalid-request', 'version must be 1 or 2');
    if (!isSide(width) || !isSide(height))
      return refuse('invalid-request', 'width and height must be positive safe integers');
    if (typeof hasSelection !== 'boolean') return refuse('invalid-request', 'hasSelection must be a boolean');
    if (typeof stackLength !== 'number' || !Number.isSafeInteger(stackLength) || stackLength < 1) {
      return refuse('invalid-request', 'stackLength must be a positive safe integer');
    }
    // Refused here: the planner builds one entry per unit of it before the strict stack reader would.
    if (stackLength > MAX_FILTER_STACK_LENGTH) {
      return refuse('invalid-request', `stackLength must be at most ${MAX_FILTER_STACK_LENGTH}`);
    }
    return {
      type,
      version: version ?? 2,
      params: params === undefined && version === 1 ? {} : copyParams(params),
      width,
      height,
      hasSelection,
      ...(rasterMask ? { rasterMask } : {}),
      stackLength,
    };
  } catch (error) {
    if (error instanceof Hostile) return refuse('invalid-request', error.message);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// the arithmetic

type Item = { label: string; bytes: number; domain: FilterPlanDomain; basis: FilterPlanBasis; scope: FilterPlanScope };

const STUDIO_KINDS: Readonly<Partial<Record<RegisteredFilterType, StudioFilterSpec['kind']>>> = {
  'noise.median': 'median',
  'blur.surface': 'surface-blur',
  'noise.dust-and-scratches': 'dust-and-scratches',
};

/** The path a registry entry's current algorithm takes live, or null where it has none. */
export function livePathOf(type: RegisteredFilterType): FilterPlanPath | null {
  const definition = getFilterDefinition(type);
  const algorithm = definition.algorithms[definition.algo];
  if (algorithm?.gpu) {
    if ('fragmentShader' in algorithm.gpu) return 'gpu-fragment';
    if (type === 'blur.gaussian') return 'gpu-gaussian';
    if (type === 'sharpen.unsharp-mask' || type === 'other.high-pass') return 'gpu-gaussian-combine';
    if (type === 'other.fringe-reduction') return 'gpu-defringe';
    return null; // A GPU form this plan does not know: unplanned, so refused rather than guessed.
  }
  if (algorithm?.sliced && STUDIO_KINDS[type] !== undefined) return 'cpu-sliced';
  return null;
}

/** The items one enabled v2 entry's runner call allocates. */
function runItems(path: FilterPlanPath, type: RegisteredFilterType, params: FilterParams, n: number): Item[] {
  const raster = checkedMul(n, 4);
  const gpu = (label: string, bytes: number): Item => ({
    label,
    bytes,
    domain: 'gpu',
    basis: 'recorded',
    scope: 'run',
  });
  switch (path) {
    case 'gpu-fragment':
      return [
        gpu('source texture RGBA8UI', raster),
        gpu('target texture RGBA8UI', raster),
        gpu('pack (readback) target RGBA8', raster),
        { label: 'readback Uint8ClampedArray', bytes: raster, domain: 'cpu', basis: 'recorded', scope: 'run' },
      ];
    case 'gpu-gaussian':
    case 'gpu-gaussian-combine': {
      const taps = gaussianWeights(params.radius).length;
      const weights = checkedMul(taps, 4);
      const items: Item[] = [
        gpu('source texture RGBA8UI', raster),
        gpu('weights texture R32UI', weights),
        gpu('pass-1 target RGBA16UI', checkedMul(n, 8)),
        gpu('result target RGBA8UI', raster),
        gpu('pack (readback) target RGBA8', raster),
        { label: 'weights upload Uint32Array', bytes: weights, domain: 'cpu', basis: 'analytic', scope: 'run' },
        { label: 'readback Uint8ClampedArray', bytes: raster, domain: 'cpu', basis: 'recorded', scope: 'run' },
      ];
      if (path === 'gpu-gaussian-combine') {
        items.push({
          label: `${type === 'other.high-pass' ? 'High Pass' : 'Unsharp Mask'} combine output`,
          bytes: raster,
          domain: 'cpu',
          basis: 'recorded',
          scope: 'run',
        });
      }
      return items;
    }
    case 'gpu-defringe':
      return defringeRunItems(n);
    default:
      return [];
  }
}

function sumOf(items: readonly Item[], predicate: (item: Item) => boolean): number {
  let total = 0;
  for (const item of items) if (predicate(item)) total = checkedAdd(total, item.bytes);
  return total;
}

function processorItems(n: number, hasSelection: boolean, rasterMask: RasterMaskSize | undefined): Item[] {
  const raster = checkedMul(n, 4);
  const items: Item[] = [
    { label: 'processor canvas', bytes: raster, domain: 'cpu', basis: 'analytic', scope: 'processor' },
    { label: 'processor ImageData', bytes: raster, domain: 'cpu', basis: 'analytic', scope: 'processor' },
    {
      label: 'getImageData / putImageData browser staging',
      bytes: raster,
      domain: 'cpu',
      basis: 'analytic',
      scope: 'processor',
    },
  ];
  if (hasSelection) {
    items.push({ label: 'selection coverage mask', bytes: n, domain: 'cpu', basis: 'analytic', scope: 'processor' });
    if (rasterMask) {
      const bytes = Math.ceil(checkedMul(rasterMask.width, rasterMask.height) / 8);
      items.push({
        label: 'selection packed mask bytes',
        bytes,
        domain: 'cpu',
        basis: 'analytic',
        scope: 'processor',
      });
    }
  }
  return items;
}

/** What building a selection's coverage holds beside the coverage itself, at its worst (see the header). */
function selectionMaskItems(n: number): Item[] {
  const item = (label: string, bytes: number): Item => ({
    label,
    bytes,
    domain: 'cpu',
    basis: 'analytic',
    scope: 'mask',
  });
  return [item('selection rasterized coverage', n), item('selection feather distance planes', checkedMul(n, 8))];
}

function studioItems(
  type: RegisteredFilterType,
  params: FilterParams,
  width: number,
  height: number,
  n: number
): Item[] {
  const raster = checkedMul(n, 4);
  const kind = STUDIO_KINDS[type]!;
  const spec = (
    kind === 'median' ? { kind, radius: params.radius } : { kind, radius: params.radius, threshold: params.threshold }
  ) as StudioFilterSpec;
  const unit = studioUnitSize(spec, width, height);
  const apron = studioFilterApron(params.radius);
  const padPixels = checkedMul(
    checkedAdd(Math.min(unit.unitWidth, width), 2 * apron),
    checkedAdd(Math.min(unit.unitHeight, height), 2 * apron)
  );
  return [
    { label: 'dialog read canvas', bytes: raster, domain: 'cpu', basis: 'analytic', scope: 'run' },
    { label: 'banded raster (precomputed input)', bytes: raster, domain: 'cpu', basis: 'analytic', scope: 'run' },
    { label: 'sliced job output (precomputed output)', bytes: raster, domain: 'cpu', basis: 'analytic', scope: 'run' },
    {
      label: 'sliced job pad and mask scratch',
      bytes: checkedMul(padPixels, 5),
      domain: 'cpu',
      basis: 'analytic',
      scope: 'run',
    },
  ];
}

type PlannedEntry = Readonly<{ type: RegisteredFilterType; algo: number; params: FilterParams }>;

/** The plan of one processor call over `entries` (v2), or of a v1 stack of `v1Count` enabled Inverts. */
function planEntries(
  request: FilterPlanRequest,
  entries: readonly PlannedEntry[],
  v1Count: number,
  stack: StoredFilterStack
): FilterPlanOutcome {
  const { width, height, hasSelection, rasterMask } = request;
  try {
    const n = checkedMul(width, height);
    const raster = checkedMul(n, 4);
    const items: Item[] = [];
    const paths: FilterPlanPath[] = [];
    const runGpu: number[] = [];
    /** CPU bytes reachable at each candidate peak beyond the processor terms (see the header). */
    const cpuPeaks: number[] = [0];

    if (request.version === 1) {
      if (v1Count === 0) {
        // The processor returns its canvas without reading pixels when nothing is enabled.
        items.push({ label: 'processor canvas', bytes: raster, domain: 'cpu', basis: 'analytic', scope: 'processor' });
      } else {
        items.push(...processorItems(n, hasSelection, rasterMask));
        const gpu = (label: string, bytes: number): Item => ({
          label,
          bytes,
          domain: 'gpu',
          basis: 'recorded',
          scope: 'run',
        });
        const run: Item[] = [gpu('source texture RGBA8UI', raster)];
        if (hasSelection) run.push(gpu('mask texture R8UI', n));
        for (let i = 0; i < Math.min(v1Count, 2); i += 1) run.push(gpu(`pooled target RGBA8UI #${i + 1}`, raster));
        run.push(gpu('pack (readback) target RGBA8', raster));
        run.push({
          label: 'readback Uint8ClampedArray',
          bytes: raster,
          domain: 'cpu',
          basis: 'recorded',
          scope: 'run',
        });
        items.push(...run);
        if (hasSelection) {
          const mask = selectionMaskItems(n);
          items.push(...mask);
          cpuPeaks.push(sumOf(mask, () => true));
        }
        paths.push('gpu-v1-stack');
        runGpu.push(sumOf(run, (item) => item.domain === 'gpu'));
        cpuPeaks.push(sumOf(run, (item) => item.domain === 'cpu'));
      }
    } else if (entries.length === 0) {
      items.push({ label: 'processor canvas', bytes: raster, domain: 'cpu', basis: 'analytic', scope: 'processor' });
    } else {
      items.push(...processorItems(n, hasSelection, rasterMask));
      for (const [index, entry] of entries.entries()) {
        if (entry.algo !== getFilterDefinition(entry.type).algo) {
          return refuse(
            'unplanned-algo',
            `${getFilterDefinition(entry.type).label} algo ${entry.algo} is not the one this plan models`
          );
        }
        const path = livePathOf(entry.type);
        if (path === null) {
          return refuse(
            'no-live-path',
            `${getFilterDefinition(entry.type).label} has no GPU or sliced form to run live`
          );
        }
        if (path === 'cpu-sliced' && entries.length !== 1) {
          return refuse(
            'no-live-path',
            `${getFilterDefinition(entry.type).label} runs live only alone, from its dialog`
          );
        }
        const run =
          path === 'cpu-sliced'
            ? studioItems(entry.type, entry.params, width, height, n)
            : runItems(path, entry.type, entry.params, n);
        items.push(...run);
        paths.push(path);
        runGpu.push(sumOf(run, (item) => item.domain === 'gpu'));
        // Run i >= 1 also holds the previous run's 4N result, which it reads.
        const carried = index >= 1 ? raster : 0;
        cpuPeaks.push(
          checkedAdd(
            carried,
            sumOf(run, (item) => item.domain === 'cpu')
          )
        );
      }
      if (hasSelection) {
        const mask = selectionMaskItems(n);
        items.push(...mask);
        // A sliced run's input and output were computed before this call and stay offered until the run takes them,
        // so both are still held while the mask is built.
        const offered = paths.includes('cpu-sliced') ? checkedMul(raster, 2) : 0;
        cpuPeaks.push(
          checkedAdd(
            offered,
            sumOf(mask, () => true)
          )
        );
        // The last result and the coverage output, together. Below the mask phase (9N) today, and planned on its own so
        // that a cheaper mask builder cannot drop it.
        cpuPeaks.push(checkedMul(raster, 2));
        // The processor blends into its own readback now and allocates this only if the arrays share memory; it stays
        // charged, so the plan remains an upper bound and admits nothing it did not before.
        items.push({
          label: 'selection replaceByCoverage output',
          bytes: raster,
          domain: 'cpu',
          basis: 'analytic',
          scope: 'final',
        });
      }
    }

    let gpuChurnBytes = 0;
    for (const bytes of runGpu) gpuChurnBytes = checkedAdd(gpuChurnBytes, bytes);
    const plan: FilterMemoryPlan = {
      ok: true,
      request,
      paths: Object.freeze(paths),
      requiresGpu: paths.some((path) => path !== 'cpu-sliced'),
      gpuBytes: runGpu.reduce((max, bytes) => Math.max(max, bytes), 0),
      gpuChurnBytes,
      cpuBytes: checkedAdd(
        sumOf(items, (item) => item.domain === 'cpu' && item.scope === 'processor'),
        cpuPeaks.reduce((max, bytes) => Math.max(max, bytes), 0)
      ),
      items: Object.freeze(items.map((item) => Object.freeze({ ...item }))),
      stack,
    };
    Object.freeze(plan);
    madeOutcomes.add(plan);
    return plan;
  } catch (error) {
    if (error instanceof LedgerError)
      return refuse('overflow', `a ${width} x ${height} raster's bytes are not a safe integer`);
    throw error;
  }
}

/** Freezes a fresh value from the strict reader (plain arrays and objects only), all the way down. */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

const freezeRequest = (request: ReadRequest, params: FilterParams): FilterPlanRequest =>
  Object.freeze({ ...request, params: Object.freeze({ ...params }) });

/**
 * The peak of running `stackLength` enabled entries of `type` with `params` (strictly validated, as
 * history replay reads them) on a `width x height` raster in one processor call. Never throws.
 */
export function planFilterPeak(input: unknown): FilterPlanOutcome {
  const read = readRequest(input);
  if ('ok' in read) return read;
  const definition = getFilterDefinition(read.type);
  let stored: ReturnType<typeof readStoredFilterStack>;
  try {
    const filters = Array.from({ length: read.stackLength }, (_, index) =>
      read.version === 1
        ? { id: `plan-${index}`, type: read.type, enabled: true }
        : { id: `plan-${index}`, type: read.type, algo: definition.algo, enabled: true, params: { ...read.params } }
    );
    stored = readStoredFilterStack(
      read.version === 1 ? { version: 1, filters } : { version: 2, edge: 'clamp', filters }
    );
  } catch (error) {
    return refuse(
      'invalid-request',
      error instanceof Error ? error.message : 'the request is not a valid filter stack'
    );
  }
  const frozen = deepFreeze(stored);
  if (frozen.version === 1) return planEntries(freezeRequest(read, {}), [], activeFilters(frozen).length, frozen);
  const params = frozen.filters[0]!.params;
  return planEntries(
    freezeRequest(read, params),
    frozen.filters.map((entry) => ({ type: entry.type, algo: entry.algo, params: entry.params })),
    0,
    frozen
  );
}

/**
 * The peak of one processor call over a stored stack of either version (read strictly, so at most
 * `MAX_FILTER_STACK_LENGTH` entries). `request` names the first enabled entry (or Invert for an empty
 * stack) and `stackLength` the number of enabled entries. Never throws.
 */
export function planFilterStackPeak(input: unknown): FilterPlanOutcome {
  if (!isObject(input)) return refuse('invalid-request', 'the request must be an object');
  let stackInput: unknown;
  let width: unknown;
  let height: unknown;
  let hasSelection: unknown;
  let rasterMask: RasterMaskSize | undefined;
  try {
    stackInput = ownData(input, 'stack');
    width = ownData(input, 'width');
    height = ownData(input, 'height');
    hasSelection = ownData(input, 'hasSelection');
    rasterMask = readMaskSize(ownData(input, 'rasterMask'));
  } catch (error) {
    if (error instanceof Hostile) return refuse('invalid-request', error.message);
    throw error;
  }
  if (!isSide(width) || !isSide(height))
    return refuse('invalid-request', 'width and height must be positive safe integers');
  if (typeof hasSelection !== 'boolean') return refuse('invalid-request', 'hasSelection must be a boolean');
  let stack: StoredFilterStack;
  try {
    stack = deepFreeze(readStoredFilterStack(stackInput));
  } catch (error) {
    return refuse('invalid-request', error instanceof Error ? error.message : 'the stack cannot be read');
  }
  if (stack.version === 1) {
    const count = activeFilters(stack).length;
    const request = Object.freeze({
      type: 'adjustment.invert' as const,
      version: 1 as const,
      params: Object.freeze({}),
      width,
      height,
      hasSelection,
      ...(rasterMask ? { rasterMask } : {}),
      stackLength: Math.max(1, count),
    });
    return planEntries(request, [], count, stack);
  }
  const enabled = stack.filters.filter((entry) => entry.enabled);
  const first = enabled[0];
  const request = Object.freeze({
    type: first?.type ?? ('adjustment.invert' as const),
    version: 2 as const,
    params: Object.freeze({ ...(first?.params ?? {}) }),
    width,
    height,
    hasSelection,
    ...(rasterMask ? { rasterMask } : {}),
    stackLength: Math.max(1, enabled.length),
  });
  return planEntries(
    request,
    enabled.map((entry) => ({ type: entry.type, algo: entry.algo, params: entry.params })),
    0,
    stack
  );
}
