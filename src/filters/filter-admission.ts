import { isQualifiedFilterBudgetProfile, type QualifiedFilterBudgetProfile } from './filter-budget-profile.ts';
import {
  isFilterMemoryPlan,
  isFilterPlanOutcome,
  planFilterPeak,
  planFilterStackPeak,
  type FilterMemoryPlan,
  type RasterMaskSize,
  type FilterPlanOutcome,
} from './filter-memory-plan.ts';
import { getFilterDefinition, type FilterParams, type RegisteredFilterType } from './filter-registry.ts';
import {
  ADR0005_REFERENCE_COST_MODEL,
  estimateReplayMs,
  replayFreezeVerdict,
  type FilterCostModel,
} from './replay-cost.ts';

/**
 * PEWORK-1028 (audit A4 and A5): device-aware admission of a LIVE filter run (a dialog's preview or OK, the
 * Gallery's preview or Apply), decided from the analytic plan (`filter-memory-plan.ts`) before anything is
 * allocated. Mirrors `contexts/export-memory-gate.ts`:
 *
 * - **Inactive until a QUALIFIED profile is injected.** The memory and time budgets come only from a profile
 *   `qualifyFilterBudgetProfile` accepted for this hardware (`filter-budget-profile.ts`); a hand-made object is
 *   not one. With none, the gate admits (`gate: 'inactive'`) and today's fixed pixel cap is the only bound.
 * - **Never refuses replay.** Stored history must stay reproducible: replay is governed by the GPU-only rule
 *   (ADR 0011) and by the commit-time freeze guard (`replay-cost.ts`), never by this gate.
 * - **`needs-gpu` is a fact, not a budget**, so it is checked with or without a profile: a plan that runs on
 *   the GPU is refused when the GPU state is not `available`, or when a side exceeds `MAX_TEXTURE_SIZE`
 *   (GPU tiling is a separate card).
 * - **Every figure is an estimate**, and the messages say so. Byte arithmetic is the workspace ledger's
 *   checked multiplication (`checkedMul`), so a size whose bytes overflow is refused, not wrapped.
 *
 * Order: replay exemption, a request that cannot be planned, `needs-gpu`, then (with a profile) the live side,
 * GPU bytes, CPU bytes, time. Equal to a limit is admitted; one more is refused.
 *
 * NOT YET: `gpuChurnBytes` (the sum over a stack's runs, the bound if the driver frees deleted textures late) is
 * reported by the plan but not admitted against, until the stress harness measures whether churn matters (brief,
 * stress item 5). The CPU bound holds only once PEWORK-1027 removes the CPU fallback from `tools/filter.ts`
 * (see `filter-memory-plan.ts`); the wiring must not land before it.
 *
 * Inputs: only plans and refusals the planner made (a `WeakSet` brand) and only profiles the qualifier made are
 * trusted; any other object in those places is refused without reading it, so a Proxy trap or a getter on a plan
 * or a profile never runs. A `stack` is different: it is caller data, read exactly once by the strict reader
 * (`readStoredFilterStack`), which does call a getter on it once; the plan keeps that frozen copy and nothing
 * reads the caller's stack again.
 */

/** The GPU runner's state as the dialog sees it (audit A3's lifecycle, plus `unavailable` for no WebGL2 at all). */
export type FilterGpuLiveState = 'available' | 'unknown' | 'lost' | 'restoring' | 'blocked' | 'unavailable';

export type FilterRunPurpose = 'preview' | 'commit' | 'replay';

/** `maxTextureSize: null` while available means unknown: the texture-limit check is skipped, nothing is refused for it. */
export type FilterLiveContext = Readonly<{ gpuState: FilterGpuLiveState; maxTextureSize: number | null }>;

export type FilterAdmissionRefusalReason = 'over-memory-budget' | 'needs-gpu' | 'over-time-budget' | 'invalid-request';

export type FilterAdmissionEstimate = Readonly<{ gpuBytes: number; cpuBytes: number; ms: number | null }>;

export type FilterAdmission =
  | Readonly<{ ok: true; gate: 'active' | 'inactive' | 'replay-exempt'; estimate: FilterAdmissionEstimate | null }>
  | Readonly<{
      ok: false;
      reason: FilterAdmissionRefusalReason;
      message: string;
      needed?: number;
      limit?: number;
    }>;

const GPU_STATES: readonly string[] = ['available', 'unknown', 'lost', 'restoring', 'blocked', 'unavailable'];
const PURPOSES: readonly string[] = ['preview', 'commit', 'replay'];

const MIB = 1024 * 1024;
/**
 * A whole number with comma thousands separators ("16,384"), as en-US prints it, without a locale
 * API: the determinism scan bans those in `src/filters` (PEWORK-1030). Anything that is not a safe
 * integer prints as `String` does.
 */
const grouped = (n: number): string => {
  if (!Number.isSafeInteger(n)) return String(n);
  const digits = String(Math.abs(n));
  let out = '';
  for (let end = digits.length; end > 0; end -= 3) {
    out = digits.slice(Math.max(0, end - 3), end) + (out === '' ? '' : `,${out}`);
  }
  return n < 0 ? `-${out}` : out;
};
/** Needed rounds up and the limit down, so a refusal never prints "needs 2 MiB, 2 MiB allowed". */
const mibUp = (bytes: number): string => `${grouped(Math.ceil(bytes / MIB))} MiB`;
const mibDown = (bytes: number): string => `${grouped(Math.floor(bytes / MIB))} MiB`;
const secondsUp = (ms: number): string => `${(Math.ceil(ms / 100) / 10).toFixed(1)} s`;
const secondsDown = (ms: number): string => `${(Math.floor(ms / 100) / 10).toFixed(1)} s`;

type Refusal = Extract<FilterAdmission, { ok: false }>;
const refusal = (
  reason: FilterAdmissionRefusalReason,
  message: string,
  detail: { needed?: number; limit?: number } = {}
): Refusal => Object.freeze({ ok: false, reason, message, ...detail });

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;

function ownData(record: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined) return undefined;
  if (!('value' in descriptor)) throw new TypeError(`${key} is an accessor`);
  return descriptor.value as unknown;
}

type ReadLive = Readonly<{ gpuState: FilterGpuLiveState; maxTextureSize: number | null }>;

function readLive(value: unknown): ReadLive | string {
  if (!isObject(value)) return 'live must be an object';
  const gpuState = ownData(value, 'gpuState');
  const maxTextureSize = ownData(value, 'maxTextureSize');
  if (typeof gpuState !== 'string' || !GPU_STATES.includes(gpuState)) return 'live.gpuState is not a known state';
  // The one rule for every entry point: only null or absent means unknown; anything else must be a positive
  // integer, whatever the GPU state (garbage is a caller bug, not an unknown).
  const known = maxTextureSize !== null && maxTextureSize !== undefined;
  if (known && (typeof maxTextureSize !== 'number' || !Number.isSafeInteger(maxTextureSize) || maxTextureSize < 1)) {
    return 'live.maxTextureSize must be a positive integer, or null when unknown';
  }
  if (gpuState !== 'available') return { gpuState: gpuState as FilterGpuLiveState, maxTextureSize: null };
  return { gpuState: 'available', maxTextureSize: known ? (maxTextureSize as number) : null };
}

const nameOf = (plan: FilterMemoryPlan): string => getFilterDefinition(plan.request.type).label;
const sizeOf = (plan: FilterMemoryPlan): string => `${plan.request.width} x ${plan.request.height}`;

function planRefusal(plan: Exclude<FilterPlanOutcome, FilterMemoryPlan>): Refusal {
  if (plan.reason === 'overflow') {
    return refusal(
      'over-memory-budget',
      `This layer is too large to filter: its estimated memory cannot be represented (${plan.detail}).`
    );
  }
  return refusal('invalid-request', `This filter cannot be run as asked: ${plan.detail}.`);
}

function needsGpu(plan: FilterMemoryPlan, live: ReadLive): Refusal | null {
  if (!plan.requiresGpu) return null;
  if (live.gpuState !== 'available') {
    return refusal(
      'needs-gpu',
      `${nameOf(plan)} needs the GPU, which is ${live.gpuState === 'unavailable' ? 'not available in this browser' : `${live.gpuState} right now`}. Your image is unchanged.`
    );
  }
  const side = Math.max(plan.request.width, plan.request.height);
  const max = live.maxTextureSize;
  if (max !== null && side > max) {
    return refusal(
      'needs-gpu',
      `${nameOf(plan)} cannot run on this ${sizeOf(plan)} layer: this GPU takes at most ${grouped(max)} pixels on a side. Your image is unchanged.`,
      { needed: side, limit: max }
    );
  }
  return null;
}

function memoryRefusal(plan: FilterMemoryPlan, profile: QualifiedFilterBudgetProfile, what: string): Refusal | null {
  const { limits } = profile;
  const side = Math.max(plan.request.width, plan.request.height);
  if (side > limits.maxLiveSide) {
    return refusal(
      'over-memory-budget',
      `${what} on this ${sizeOf(plan)} layer is past what this device was measured to handle (${grouped(limits.maxLiveSide)} pixels on a side). This is an estimate from measurements on this hardware. Try a smaller layer. Your image is unchanged.`,
      { needed: side, limit: limits.maxLiveSide }
    );
  }
  if (plan.gpuBytes > limits.maxGpuBytesPerRun) {
    return refusal(
      'over-memory-budget',
      `${what} on this ${sizeOf(plan)} layer needs an estimated ${mibUp(plan.gpuBytes)} of GPU memory; this device's measured budget is ${mibDown(limits.maxGpuBytesPerRun)}. This is an estimate and the real need can be higher. Try a smaller layer. Your image is unchanged.`,
      { needed: plan.gpuBytes, limit: limits.maxGpuBytesPerRun }
    );
  }
  if (plan.cpuBytes > limits.maxCpuBytesPerRun) {
    return refusal(
      'over-memory-budget',
      `${what} on this ${sizeOf(plan)} layer needs an estimated ${mibUp(plan.cpuBytes)} of memory; this device's measured budget is ${mibDown(limits.maxCpuBytesPerRun)}. This is an estimate and the real need can be higher. Try a smaller layer. Your image is unchanged.`,
      { needed: plan.cpuBytes, limit: limits.maxCpuBytesPerRun }
    );
  }
  return null;
}

type LiveReadCall = Readonly<{
  live: ReadLive;
  purpose: 'preview' | 'commit';
  profile: QualifiedFilterBudgetProfile | null;
}>;
type ReadCall = Readonly<{ purpose: 'replay' }> | LiveReadCall;

function readCall(input: object): ReadCall | Refusal {
  let purpose: unknown;
  try {
    const providedPurpose = ownData(input, 'purpose');
    purpose = providedPurpose === undefined ? 'preview' : providedPurpose;
  } catch {
    return refusal('invalid-request', 'This filter cannot be run as asked: the request cannot be read.');
  }
  if (typeof purpose !== 'string' || !PURPOSES.includes(purpose)) {
    return refusal('invalid-request', 'This filter cannot be run as asked: purpose is not preview, commit or replay.');
  }
  if (purpose === 'replay') return { purpose };

  let live: ReturnType<typeof readLive>;
  let profile: unknown;
  try {
    profile = ownData(input, 'profile');
    live = readLive(ownData(input, 'live'));
  } catch {
    return refusal('invalid-request', 'This filter cannot be run as asked: the request cannot be read.');
  }
  if (typeof live === 'string') return refusal('invalid-request', `This filter cannot be run as asked: ${live}.`);
  return {
    live,
    purpose: purpose as 'preview' | 'commit',
    profile: isQualifiedFilterBudgetProfile(profile) ? profile : null,
  };
}

const REPLAY_EXEMPT: FilterAdmission = Object.freeze({ ok: true, gate: 'replay-exempt', estimate: null });

/**
 * Admit one live run of `plan` (from `planFilterPeak`), or refuse it with a typed reason, before anything is
 * allocated. `profile` counts only if `qualifyFilterBudgetProfile` produced it. Never throws.
 */
export function admitFilterRun(input: unknown): FilterAdmission {
  try {
    return admitRun(input);
  } catch {
    return refusal('invalid-request', 'This filter cannot be run as asked: the request cannot be read.');
  }
}

function admitRun(input: unknown): FilterAdmission {
  if (!isObject(input))
    return refusal('invalid-request', 'This filter cannot be run as asked: the request must be an object.');
  const call = readCall(input);
  if ('ok' in call) return call;
  if (call.purpose === 'replay') return REPLAY_EXEMPT;
  let plan: unknown;
  try {
    plan = ownData(input, 'plan');
  } catch {
    return refusal('invalid-request', 'This filter cannot be run as asked: the plan cannot be read.');
  }
  // Only what the planner made is trusted (the brand is checked without touching the object): a hand-built
  // `{ ok: true, gpuBytes: 0 }`, a Proxy or a frozen object with getters is refused unread.
  if (!isFilterPlanOutcome(plan)) {
    return refusal('invalid-request', 'This filter cannot be run as asked: the plan is not one the planner made.');
  }
  if (!isFilterMemoryPlan(plan)) return planRefusal(plan as Exclude<FilterPlanOutcome, FilterMemoryPlan>);
  return admitPlan(plan, call, (profile) => estimateFromPlan(plan, profile), 'run');
}

/** The time of the plan's own frozen stack: the one copy that was planned, never the caller's object again. */
function estimateFromPlan(plan: FilterMemoryPlan, profile: QualifiedFilterBudgetProfile): number | null {
  const estimate = estimateReplayMs(plan.stack, plan.request.width * plan.request.height, {
    gpu: 'available',
    model: profile.costModel,
  });
  return estimate.ok ? estimate.ms : null;
}

function admitPlan(
  plan: FilterMemoryPlan,
  call: LiveReadCall,
  estimateMs: (profile: QualifiedFilterBudgetProfile) => number | null,
  kind: 'run' | 'stack'
): FilterAdmission {
  const gpu = needsGpu(plan, call.live);
  if (gpu) return gpu;
  const { profile } = call;
  if (!profile) return Object.freeze({ ok: true, gate: 'inactive', estimate: null });
  const what = kind === 'stack' ? 'This filter stack' : nameOf(plan);
  const memory = memoryRefusal(plan, profile, what);
  if (memory) return memory;
  // A sliced CPU run yields between slices and never freezes the page; only a synchronous GPU run is timed here.
  const ms = plan.requiresGpu ? estimateMs(profile) : null;
  if (plan.requiresGpu) {
    if (ms === null) return refusal('invalid-request', `${what} has no time estimate on this device.`);
    const limit = kind === 'stack' ? profile.limits.maxStackMs : profile.limits.maxRunMs;
    if (ms > limit) {
      return refusal(
        'over-time-budget',
        `${what} on this ${sizeOf(plan)} layer would take an estimated ${secondsUp(ms)}, longer than the ${secondsDown(limit)} this device allows for one step. This is an estimate. Try a smaller radius or layer. Your image is unchanged.`,
        { needed: ms, limit }
      );
    }
  }
  return Object.freeze({
    ok: true,
    gate: 'active',
    estimate: Object.freeze({ gpuBytes: plan.gpuBytes, cpuBytes: plan.cpuBytes, ms }),
  });
}

/**
 * Admit a whole stack in one processor call (audit A5): the GPU peak is the largest runner call (each disposes
 * before the next), the CPU peak the processor terms plus the largest run with the result it reads
 * (`filter-memory-plan.ts`), and the time is the sum of the entries' estimates against the profile's `maxStackMs`.
 * The stack is read once, strictly, by the planner; the time is estimated from that frozen copy.
 * `MAX_FILTER_STACK_LENGTH` still bounds the entry count. Never refuses replay. Never throws.
 */
export function admitFilterStack(input: unknown): FilterAdmission {
  try {
    return admitStack(input);
  } catch {
    return refusal('invalid-request', 'This filter stack cannot be run as asked: the request cannot be read.');
  }
}

function admitStack(input: unknown): FilterAdmission {
  if (!isObject(input))
    return refusal('invalid-request', 'This filter stack cannot be run as asked: the request must be an object.');
  const call = readCall(input);
  if ('ok' in call) return call;
  if (call.purpose === 'replay') return REPLAY_EXEMPT;
  let stack: unknown;
  let width: unknown;
  let height: unknown;
  let hasSelection: unknown;
  let rasterMask: unknown;
  try {
    stack = ownData(input, 'stack');
    width = ownData(input, 'width');
    height = ownData(input, 'height');
    hasSelection = ownData(input, 'hasSelection');
    rasterMask = ownData(input, 'rasterMask');
  } catch {
    return refusal('invalid-request', 'This filter stack cannot be run as asked: the request cannot be read.');
  }
  const plan = planFilterStackPeak({ stack, width, height, hasSelection, rasterMask });
  if (!plan.ok) return planRefusal(plan);
  return admitPlan(plan, call, (profile) => estimateFromPlan(plan, profile), 'stack');
}

// ---------------------------------------------------------------------------------------------------------------------
// the injected profile

let activeProfile: QualifiedFilterBudgetProfile | null = null;

/** The injected qualified profile, or null (the default: the budgets are off). */
export function getFilterBudgetProfile(): QualifiedFilterBudgetProfile | null {
  return activeProfile;
}

/**
 * Inject (or, with null, remove) the profile. Returns false and changes nothing for anything
 * `qualifyFilterBudgetProfile` did not produce. Startup wiring belongs to `src/contexts` (its owner).
 */
export function setFilterBudgetProfile(profile: unknown): boolean {
  if (profile === null) {
    activeProfile = null;
    return true;
  }
  if (!isQualifiedFilterBudgetProfile(profile)) return false;
  activeProfile = profile;
  return true;
}

// ---------------------------------------------------------------------------------------------------------------------
// the integration seam

export type FilterDialogGateCode =
  'needs-gpu' | 'over-memory-budget' | 'over-time-budget' | 'over-replay-freeze-ceiling' | 'invalid-request';

export type FilterDialogGateRequest = Readonly<{
  type: RegisteredFilterType;
  params: FilterParams;
  /** The processor raster's size (`rasterCommandSize(layer)`). */
  width: number;
  height: number;
  hasSelection: boolean;
  /** The selection's packed raster mask, where it has one: its decoded bytes are planned (PEWORK-2114). */
  rasterMask?: RasterMaskSize;
  purpose: 'preview' | 'commit';
  gpuState: FilterGpuLiveState;
  /** The GPU's `MAX_TEXTURE_SIZE`, or null (or absent) when unknown, which skips that check; anything else is refused. */
  maxTextureSize: number | null;
  /** Whether a checkpoint (PEWORK-266) will hold the committed result; absent means no. */
  hasCheckpoint?: boolean;
  /**
   * The commit-time replay freeze guard. Default 'off': with the studio cost model it refuses Median and Dust &
   * Scratches above about 3.19 MP at any radius and Surface Blur above about 7.0 MP (brief, thresholds table), so
   * it is turned on ('enforce') only together with the PEWORK-266 checkpoint integration.
   */
  freezeGuard?: 'off' | 'enforce';
}>;

export type FilterDialogGateResult =
  Readonly<{ ok: true }> | Readonly<{ ok: false; code: FilterDialogGateCode; message: string }>;

const GATE_OK: FilterDialogGateResult = Object.freeze({ ok: true });

/**
 * THE ONE CALL a filter dialog makes, before a preview and before OK (wiring: see
 * docs/briefs/filter-budget-admission.md). Plans the run and admits it against the injected profile (inactive
 * without one; `needs-gpu` and the texture limit always). With `freezeGuard: 'enforce'` (default 'off'), OK also
 * refuses a step whose synchronous replay would exceed the 2 s freeze ceiling without a checkpoint (GPU steps
 * timed with the profile's model, or ADR 0005's reference model when no profile is injected). Never throws;
 * allocates nothing of the layer's size.
 */
export function gateFilterDialogRun(request: unknown): FilterDialogGateResult {
  try {
    return gateRun(request);
  } catch {
    return Object.freeze({
      ok: false,
      code: 'invalid-request',
      message: 'This filter cannot be run as asked: the request cannot be read.',
    });
  }
}

function gateRun(request: unknown): FilterDialogGateResult {
  const fail = (code: FilterDialogGateCode, message: string): FilterDialogGateResult =>
    Object.freeze({ ok: false, code, message });
  if (!isObject(request))
    return fail('invalid-request', 'This filter cannot be run as asked: the request must be an object.');
  let fields: Record<string, unknown>;
  try {
    fields = {};
    for (const key of [
      'type',
      'params',
      'width',
      'height',
      'hasSelection',
      'rasterMask',
      'purpose',
      'gpuState',
      'maxTextureSize',
      'hasCheckpoint',
      'freezeGuard',
    ]) {
      fields[key] = ownData(request, key);
    }
  } catch {
    return fail('invalid-request', 'This filter cannot be run as asked: the request cannot be read.');
  }
  if (fields.purpose !== 'preview' && fields.purpose !== 'commit') {
    return fail('invalid-request', 'This filter cannot be run as asked: purpose is not preview or commit.');
  }
  const freezeGuard = fields.freezeGuard ?? 'off';
  if (freezeGuard !== 'off' && freezeGuard !== 'enforce') {
    return fail('invalid-request', "This filter cannot be run as asked: freezeGuard is not 'off' or 'enforce'.");
  }
  // Only null or absent means unknown (the texture check is skipped); `readLive` refuses anything else that is not
  // a positive integer, whatever the GPU state, the same rule `admitFilterRun` applies.
  const maxTextureSize = fields.maxTextureSize ?? null;
  const plan = planFilterPeak({
    type: fields.type,
    version: 2,
    params: fields.params,
    width: fields.width,
    height: fields.height,
    hasSelection: fields.hasSelection,
    rasterMask: fields.rasterMask,
    stackLength: 1,
  });
  const profile = activeProfile;
  const admission = admitFilterRun({
    plan,
    profile,
    purpose: fields.purpose,
    live: { gpuState: fields.gpuState, maxTextureSize },
  });
  if (!admission.ok) return fail(admission.reason, admission.message);
  if (fields.purpose === 'commit' && freezeGuard === 'enforce' && plan.ok) {
    const model: FilterCostModel = profile?.costModel ?? ADR0005_REFERENCE_COST_MODEL;
    const verdict = replayFreezeVerdict({
      stack: plan.stack,
      pixels: plan.request.width * plan.request.height,
      backend: { gpu: 'available', model },
      hasCheckpoint: fields.hasCheckpoint ?? false,
      label: getFilterDefinition(plan.request.type).label,
    });
    if (!verdict.ok) {
      return 'message' in verdict
        ? fail('over-replay-freeze-ceiling', verdict.message)
        : fail('invalid-request', `This filter cannot be run as asked: ${verdict.detail}.`);
    }
  }
  return GATE_OK;
}
