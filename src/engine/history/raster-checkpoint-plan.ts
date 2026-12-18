/**
 * PEWORK-266 (FLT-14, audit-A slice A9): the pure planning half of the undo checkpoint cache.
 *
 * Five pure functions:
 *
 *  1. `prefixIdentities(steps, baselineIdentity)`: the CONTENT identity of every timeline prefix. A checkpoint is valid
 *     exactly for the prefix that produced it, so the cache keys checkpoints by this identity instead of trusting a
 *     revision counter (a derived `branchRevision` can repeat for two different timelines after a rolled-back replay).
 *     The identity of index `i` covers the baseline (the starting state `replayHistory` derives from the WHOLE history:
 *     the first frame entry and the selection baseline; see docs/briefs/raster-checkpoint-cache.md) and
 *     `(entryId, disabled)` of entries `0..i`, plus an optional `contentDigest` per entry. `entryId` must name IMMUTABLE
 *     content: history items are immutable apart from `disabled` (a toggle replaces the item), and any future edit that
 *     rewrites an entry's arguments must mint a new id. A caller that wants a check on that can pass `contentDigest`
 *     (for example a digest of the entry's arguments in development builds); when present it joins the identity.
 *
 *     Hash: a streaming 128-bit hash (two 64-bit lanes: FNV-1a 64, and an add-multiply-xorshift lane with a different
 *     multiplier) over a prefix-free, length-prefixed encoding of UTF-16 code units, so two different sequences never
 *     share an encoding. It is NOT cryptographic and an adversary could build collisions. The inputs are app-minted
 *     ids, not attacker data, and a cache key also holds the exact `entryId`, so a wrong hit needs the same entry id
 *     and a 128-bit collision; for `n` distinct prefixes the accidental chance is about `n^2 / 2^129`.
 *
 *  2. `replayStartFor(targetIndex, cachedIndices)`: the newest cached index at or before the target, or the origin.
 *
 *  3. `planCheckpoints(steps, cost, options)`: which `(index, layer)` pairs get a checkpoint (policy below).
 *
 *  4. `resolveReplayStarts(steps, targetIndex, cached)`: per-layer replay starts that respect BARRIERS (a step that reads
 *     other layers, such as Sample All Layers, needs those layers exact at its index), by a fixpoint.
 *
 *  5. `checkpointsToPut(checkpoints, replay)`: the planned checkpoints a replay with those starts holds EXACT.
 *
 * CHECKPOINT POLICY. A checkpoint is a pair `(index, layerId)`: the raster of `layerId` right after entry `index`. It
 * need not be the layer the step at `index` changed: replay holds every layer at every index, and the cache key
 * `(entry, layer, prefix)` names exactly that raster. Disabled steps are skipped (replay skips them). At an enabled step
 * on a raster layer `L`:
 *  - `stride`: `(index, L)` is checkpointed when `L` has had `stride` EXPENSIVE (or unknown-cost) steps since its last
 *    checkpoint. Cheap steps do not count toward the stride.
 *  - `replay-ceiling`: the raster replay WINDOW is `W = sum over existing layers of msSince[layer]`; every enabled raster
 *    step's known estimate (cheap ones included) adds to its layer's `msSince`. While `W >= maxReplayMsBetweenCheckpoints`,
 *    the layer with the LARGEST `msSince` (ties: `L` first, then the smallest id) is checkpointed at this index and its
 *    counters reset. Each layer is chosen at most once per index, so the loop ends; in fact one pass always suffices
 *    (the window was below the ceiling before this step and the chosen layer holds at least this step's increment;
 *    tested), so the loop is a guard.
 *  `layerId: null` steps add nothing to `W` and never trigger a checkpoint: structural replay walks every entry from 0,
 *  so no checkpoint can skip their work, and checkpointing a layer for them would copy a raster for nothing.
 *  LAYER REMOVAL. A step may list `removes`: layers that no longer exist after it. Their counters leave the window at
 *  that step, and no later checkpoint names them (until a step uses the id again: a new layer). The integrator's
 *  mapping (`history-replay.ts`): a MERGE with a stored `source` is `{ layerId: result, removes: every other layer
 *  present at that index }` with NO `reads` (replay builds the result from the stored source and replaces the whole
 *  layer record; it reads the old layers only for name and order); a MERGE with no source changes nothing in replay
 *  and removes NOTHING (`{ layerId: null }`); a layer removal is `{ layerId: null, removes: [thatLayer] }`; Sample All
 *  Layers reads every layer present at that index. So the pre-merge steps of a removed layer are skipped by
 *  `resolveReplayStarts` unless a running reader before the removal needs them.
 *  Bounded quantities (tested): after every enabled raster step `W < ceiling`; and every ceiling checkpoint removes at
 *  least `W / n` from the window, `n` the number of layers holding time, so ceiling checkpoints never exceed
 *  `(total estimated raster ms) * layers / ceiling`: a single heavy layer can no longer make every small step on another
 *  layer copy a raster. So the estimated raster replay of an undo to any raster step, with every planned checkpoint
 *  present and no barrier pulling a start earlier, is below the ceiling. NOT bounded: (a) `layerId: null` work, which
 *  structural replay always runs from entry 0; (b) unknown estimates add 0 ms (they count toward the stride instead);
 *  (c) evictions and barriers lengthen replays (`resolveReplayStarts` reports the real starts), including a barrier
 *  before a removal that reads the removed layer: a removed layer drops out of `W`, and its steps replay only when
 *  such a running barrier pulls it back.
 *
 * PUTS DURING REPLAY. A replay that restores layers from checkpoints does not hold every layer exact at every index: a
 * layer is exact at `i` only when it is not skipped and `i` is above its start. `checkpointsToPut` filters the plan for
 * a replay; a live commit holds exact state and needs no filter.
 *
 * The plan depends only on the timeline, never on what the cache holds: an evicted checkpoint is a miss, not a re-plan.
 * Nothing here throws on hostile input (revoked proxies included): refusals are typed values, outputs are frozen.
 */

/** A timeline step as the planners see it. `layerId: null` is a step that changes no single raster layer. */
export type CheckpointStep = Readonly<{
  layerId: string | null;
  /** A disabled entry is skipped by replay, so by every planner here. */
  disabled?: boolean;
  /** Layers this step READS besides its own (Sample All Layers: every other layer). Makes it a barrier. */
  reads?: readonly string[];
  /** Layers that no longer exist after this step (a removal; a merge with a stored source). Never its own layer. */
  removes?: readonly string[];
}>;

/**
 * The injected cost model: the estimated synchronous replay time of one step, in milliseconds. Its real source is
 * `estimateReplayMs` of slice A8 (PEWORK-1028), not landed yet. `null`, a non-finite or negative number, or a throw
 * means "unknown".
 */
export type StepCost<S extends CheckpointStep = CheckpointStep> = Readonly<{
  estimateReplayMs(step: S, index: number): number | null;
}>;

export const DEFAULT_CHECKPOINT_STRIDE = 4;
export const DEFAULT_CHEAP_THRESHOLD_MS = 50;
/** ADR 0011's 2 s ceiling; slice A8 owns the shared `REPLAY_FREEZE_CEILING_MS` and should be passed in when it lands. */
export const DEFAULT_MAX_REPLAY_MS_BETWEEN_CHECKPOINTS = 2000;
export const MAX_CHECKPOINT_STRIDE = 1024;
/** Upper bound on steps, indices or identities handled in one call. */
export const MAX_PLAN_STEPS = 1_000_000;
/** Upper bound on the layers one step may read, and on the length of any id. */
export const MAX_READS_PER_STEP = 1024;
export const MAX_PLAN_ID_LENGTH = 512;
export const MAX_BASELINE_IDENTITY_LENGTH = 65_536;

export type PlanRefusalCode =
  'invalid-options' | 'invalid-steps' | 'invalid-cost' | 'invalid-target' | 'invalid-baseline' | 'too-many';
export type PlanRefusal = Readonly<{ ok: false; code: PlanRefusalCode; message: string }>;

const refuse = (code: PlanRefusalCode, message: string): PlanRefusal => Object.freeze({ ok: false, code, message });

const isIndex = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isPlanId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_PLAN_ID_LENGTH;

/** An array's length, read once; `null` for a non-array, a revoked proxy or a length above `max`. */
function readLength(value: unknown, max: number): number | null {
  try {
    if (!Array.isArray(value)) return null;
    const length: unknown = value.length;
    return isIndex(length) && length <= max ? length : null;
  } catch {
    return null;
  }
}

type ParsedStep = {
  original: unknown;
  layerId: string | null;
  disabled: boolean;
  reads: readonly string[];
  removes: readonly string[];
};

/** A list of distinct plan ids, read once; `null` when invalid. `undefined` reads as empty. */
function readIdList(raw: unknown): string[] | null {
  const out: string[] = [];
  if (raw === undefined) return out;
  const length = readLength(raw, MAX_READS_PER_STEP);
  if (length === null) return null;
  for (let i = 0; i < length; i += 1) {
    const id: unknown = (raw as unknown[])[i];
    if (!isPlanId(id)) return null;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** One step, read once; `null` when it is not a valid step. */
function readStep(input: unknown): ParsedStep | null {
  try {
    if (input === null || typeof input !== 'object') return null;
    const o = input as Record<string, unknown>;
    const layerId = o.layerId;
    const disabled = o.disabled;
    const rawReads = o.reads;
    const rawRemoves = o.removes;
    if (layerId !== null && !isPlanId(layerId)) return null;
    if (disabled !== undefined && typeof disabled !== 'boolean') return null;
    const reads = readIdList(rawReads);
    const removes = readIdList(rawRemoves);
    if (!reads || !removes) return null;
    if (layerId !== null && removes.includes(layerId)) return null;
    return { original: input, layerId, disabled: disabled === true, reads, removes };
  } catch {
    return null;
  }
}

function readSteps(steps: unknown): ParsedStep[] | PlanRefusal {
  const length = readLength(steps, MAX_PLAN_STEPS);
  if (length === null) return refuse('invalid-steps', `steps must be an array of at most ${MAX_PLAN_STEPS}`);
  const out: ParsedStep[] = [];
  for (let index = 0; index < length; index += 1) {
    let raw: unknown;
    try {
      raw = (steps as unknown[])[index];
    } catch {
      return refuse('invalid-steps', `step ${index} could not be read`);
    }
    const step = readStep(raw);
    if (!step) return refuse('invalid-steps', `step ${index} is not a valid step`);
    out.push(step);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. Prefix identities
// ---------------------------------------------------------------------------------------------------------------------

const MASK_64 = (1n << 64n) - 1n;
const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const LANE_B_SEED = 0x9e3779b97f4a7c15n;
const LANE_B_MULTIPLIER = 0xff51afd7ed558ccdn;

/** A streaming two-lane 64-bit hash over 16-bit code units. */
class PrefixHasher {
  #a = FNV_OFFSET;
  #b = LANE_B_SEED;

  unit(unit: number): void {
    const u = BigInt(unit & 0xffff);
    // Lane A: FNV-1a 64, low byte then high byte.
    this.#a = ((this.#a ^ (u & 0xffn)) * FNV_PRIME) & MASK_64;
    this.#a = ((this.#a ^ (u >> 8n)) * FNV_PRIME) & MASK_64;
    // Lane B: add, multiply, xorshift.
    const b = (((this.#b + u + 1n) & MASK_64) * LANE_B_MULTIPLIER) & MASK_64;
    this.#b = b ^ (b >> 33n);
  }

  /** Length-prefixed, so a sequence of strings has a prefix-free encoding. */
  string(value: string): void {
    this.unit(value.length & 0xffff);
    this.unit(Math.floor(value.length / 0x10000));
    for (let i = 0; i < value.length; i += 1) this.unit(value.charCodeAt(i));
  }

  digest(): string {
    return this.#a.toString(16).padStart(16, '0') + this.#b.toString(16).padStart(16, '0');
  }
}

export type PrefixStep = Readonly<{
  entryId: string;
  disabled?: boolean;
  /** Optional digest of the entry's content (a development check that ids name immutable content). */
  contentDigest?: string;
}>;
export type PrefixIdentities = Readonly<{ ok: true; identities: readonly string[] }>;

/**
 * The identity of each prefix `0..i` of `steps` under `baselineIdentity` (32 hex digits per index). Deterministic. A
 * change to the baseline, to any earlier entry id, or to any earlier `disabled` flag changes every later identity.
 */
export function prefixIdentities(steps: unknown, baselineIdentity: unknown): PrefixIdentities | PlanRefusal {
  if (typeof baselineIdentity !== 'string' || baselineIdentity.length > MAX_BASELINE_IDENTITY_LENGTH) {
    return refuse('invalid-baseline', `baselineIdentity must be a string of at most ${MAX_BASELINE_IDENTITY_LENGTH}`);
  }
  const length = readLength(steps, MAX_PLAN_STEPS);
  if (length === null) return refuse('invalid-steps', `steps must be an array of at most ${MAX_PLAN_STEPS}`);
  const hasher = new PrefixHasher();
  hasher.unit(0x42); // 'B': the baseline
  hasher.string(baselineIdentity);
  const identities: string[] = [];
  for (let index = 0; index < length; index += 1) {
    let entryId: unknown;
    let disabled: unknown;
    let digest: unknown;
    try {
      const step: unknown = (steps as unknown[])[index];
      if (step === null || typeof step !== 'object') throw new TypeError('not an object');
      entryId = (step as Record<string, unknown>).entryId;
      disabled = (step as Record<string, unknown>).disabled;
      digest = (step as Record<string, unknown>).contentDigest;
    } catch {
      return refuse('invalid-steps', `step ${index} could not be read`);
    }
    if (!isPlanId(entryId)) return refuse('invalid-steps', `step ${index} has no valid entryId`);
    if (disabled !== undefined && typeof disabled !== 'boolean') {
      return refuse('invalid-steps', `step ${index} has a non-boolean disabled`);
    }
    if (digest !== undefined && (typeof digest !== 'string' || digest.length > MAX_PLAN_ID_LENGTH)) {
      return refuse('invalid-steps', `step ${index} has an invalid contentDigest`);
    }
    hasher.unit(disabled === true ? 0x44 : 0x45); // 'D' disabled, 'E' enabled
    hasher.string(entryId);
    if (digest === undefined)
      hasher.unit(0x4e); // 'N': no digest
    else {
      hasher.unit(0x43); // 'C': content digest
      hasher.string(digest);
    }
    identities.push(hasher.digest());
  }
  return Object.freeze({ ok: true, identities: Object.freeze(identities) });
}

// ---------------------------------------------------------------------------------------------------------------------
// 2. Replay start
// ---------------------------------------------------------------------------------------------------------------------

export type ReplayStart =
  | Readonly<{ ok: true; start: 'checkpoint'; index: number; replaySteps: number; ignored: number }>
  | Readonly<{ ok: true; start: 'origin'; replaySteps: number; ignored: number }>;

/** Newest index in `cachedIndices` at or before `targetIndex`; malformed elements are ignored and counted. */
export function replayStartFor(targetIndex: unknown, cachedIndices: unknown): ReplayStart | PlanRefusal {
  if (!isIndex(targetIndex)) return refuse('invalid-target', 'targetIndex must be a non-negative safe integer');
  const length = readLength(cachedIndices, MAX_PLAN_STEPS);
  if (length === null) return refuse('invalid-steps', `cachedIndices must be an array of at most ${MAX_PLAN_STEPS}`);
  let best = -1;
  let ignored = 0;
  for (let i = 0; i < length; i += 1) {
    let candidate: unknown;
    try {
      candidate = (cachedIndices as unknown[])[i];
    } catch {
      ignored += 1;
      continue;
    }
    if (!isIndex(candidate)) {
      ignored += 1;
      continue;
    }
    if (candidate <= targetIndex && candidate > best) best = candidate;
  }
  if (best < 0) return Object.freeze({ ok: true, start: 'origin', replaySteps: targetIndex + 1, ignored });
  return Object.freeze({ ok: true, start: 'checkpoint', index: best, replaySteps: targetIndex - best, ignored });
}

// ---------------------------------------------------------------------------------------------------------------------
// 3. Checkpoint policy
// ---------------------------------------------------------------------------------------------------------------------

export type CheckpointPolicyOptions = Readonly<{
  stride?: number;
  cheapThresholdMs?: number;
  maxReplayMsBetweenCheckpoints?: number;
}>;

export type ResolvedCheckpointPolicy = Readonly<{
  stride: number;
  cheapThresholdMs: number;
  maxReplayMsBetweenCheckpoints: number;
}>;

export type StepCostClass = 'disabled' | 'not-raster' | 'cheap' | 'expensive' | 'unknown';
export type CheckpointReason = 'stride' | 'replay-ceiling';

/** One planned checkpoint: snapshot `layerId` right after entry `index`. */
export type PlannedCheckpoint = Readonly<{ index: number; layerId: string; reason: CheckpointReason }>;

export type StepDecision = Readonly<{
  index: number;
  layerId: string | null;
  costClass: StepCostClass;
  /** The estimate used; `null` when unknown or disabled. */
  estimateMs: number | null;
  /** The checkpoints planned at this index, in order (empty for most steps). */
  checkpoints: readonly PlannedCheckpoint[];
  /** The replay window `W` after this step (module header). */
  windowMs: number;
}>;

export type CheckpointPlan = Readonly<{
  ok: true;
  policy: ResolvedCheckpointPolicy;
  decisions: readonly StepDecision[];
  /** Every planned checkpoint, by index then planning order. */
  checkpoints: readonly PlannedCheckpoint[];
}>;

export function resolveCheckpointPolicy(options: unknown): ResolvedCheckpointPolicy | PlanRefusal {
  let stride: unknown;
  let cheap: unknown;
  let ceiling: unknown;
  try {
    if (options !== undefined) {
      if (options === null || typeof options !== 'object') {
        return refuse('invalid-options', 'options must be an object');
      }
      const o = options as Record<string, unknown>;
      stride = o.stride;
      cheap = o.cheapThresholdMs;
      ceiling = o.maxReplayMsBetweenCheckpoints;
    }
  } catch {
    return refuse('invalid-options', 'options could not be read');
  }
  const s = stride === undefined ? DEFAULT_CHECKPOINT_STRIDE : stride;
  const c = cheap === undefined ? DEFAULT_CHEAP_THRESHOLD_MS : cheap;
  const m = ceiling === undefined ? DEFAULT_MAX_REPLAY_MS_BETWEEN_CHECKPOINTS : ceiling;
  if (typeof s !== 'number' || !Number.isSafeInteger(s) || s < 1 || s > MAX_CHECKPOINT_STRIDE) {
    return refuse('invalid-options', `stride must be an integer in 1..${MAX_CHECKPOINT_STRIDE}`);
  }
  if (typeof c !== 'number' || !Number.isFinite(c) || c < 0) {
    return refuse('invalid-options', 'cheapThresholdMs must be a finite number >= 0');
  }
  if (typeof m !== 'number' || !Number.isFinite(m) || m <= 0) {
    return refuse('invalid-options', 'maxReplayMsBetweenCheckpoints must be a finite number > 0');
  }
  return Object.freeze({ stride: s, cheapThresholdMs: c, maxReplayMsBetweenCheckpoints: m });
}

/** Plan which steps get a checkpoint. See the module header for the rules and what they bound. */
export function planCheckpoints<S extends CheckpointStep>(
  steps: readonly S[],
  cost: StepCost<S>,
  options?: CheckpointPolicyOptions
): CheckpointPlan | PlanRefusal {
  const policy = resolveCheckpointPolicy(options);
  if ('ok' in policy) return policy;
  let estimate: unknown;
  try {
    estimate = cost === null || typeof cost !== 'object' ? undefined : cost.estimateReplayMs;
  } catch {
    return refuse('invalid-cost', 'cost could not be read');
  }
  if (typeof estimate !== 'function') return refuse('invalid-cost', 'cost.estimateReplayMs must be a function');
  const parsed = readSteps(steps);
  if (!Array.isArray(parsed)) return parsed;
  const readEstimate = (step: unknown, index: number): number | null => {
    let value: unknown;
    try {
      value = (estimate as (s: unknown, i: number) => unknown).call(cost, step, index);
    } catch {
      return null;
    }
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  };

  const msSince = new Map<string, number>();
  const heavySince = new Map<string, number>();
  // Recomputed from the parts rather than kept as a running sum, so it carries no floating-point drift.
  const windowOf = (): number => {
    let total = 0;
    for (const ms of msSince.values()) total += ms;
    return total;
  };
  const decisions: StepDecision[] = [];
  const all: PlannedCheckpoint[] = [];
  const none: readonly PlannedCheckpoint[] = Object.freeze([]);
  const decide = (d: Omit<StepDecision, 'windowMs'>) => decisions.push(Object.freeze({ ...d, windowMs: windowOf() }));
  for (let index = 0; index < parsed.length; index += 1) {
    const { original, layerId, disabled, removes } = parsed[index];
    if (disabled) {
      decide({ index, layerId, costClass: 'disabled', estimateMs: null, checkpoints: none });
      continue;
    }
    const ms = readEstimate(original, index);
    // Removed layers leave the window and are never checkpointed again (until the id is used again).
    const remove = () => {
      for (const gone of removes) {
        msSince.delete(gone);
        heavySince.delete(gone);
      }
    };
    if (layerId === null) {
      remove();
      decide({ index, layerId, costClass: 'not-raster', estimateMs: ms, checkpoints: none });
      continue;
    }
    const costClass: StepCostClass = ms === null ? 'unknown' : ms < policy.cheapThresholdMs ? 'cheap' : 'expensive';
    msSince.set(layerId, (msSince.get(layerId) ?? 0) + (ms ?? 0));
    const heavy = costClass !== 'cheap';
    heavySince.set(layerId, (heavySince.get(layerId) ?? 0) + (heavy ? 1 : 0));
    remove();
    const here: PlannedCheckpoint[] = [];
    const checkpoint = (target: string, reason: CheckpointReason) => {
      msSince.set(target, 0);
      heavySince.set(target, 0);
      here.push(Object.freeze({ index, layerId: target, reason }));
    };
    if ((heavySince.get(layerId) ?? 0) >= policy.stride) checkpoint(layerId, 'stride');
    while (windowOf() >= policy.maxReplayMsBetweenCheckpoints) {
      // The layer holding the most replay time; ties go to this step's layer, then to the smallest id.
      let chosen: string | null = null;
      let most = -1;
      for (const [candidate, held] of msSince) {
        if (here.some((c) => c.layerId === candidate)) continue;
        const better =
          held > most ||
          (held === most && chosen !== layerId && (candidate === layerId || candidate < (chosen as string)));
        if (better) {
          chosen = candidate;
          most = held;
        }
      }
      // Unreachable (every layer checkpointed here leaves W = 0); a guard against an endless loop.
      if (chosen === null) break;
      checkpoint(chosen, 'replay-ceiling');
    }
    all.push(...here);
    decide({ index, layerId, costClass, estimateMs: ms, checkpoints: here.length ? Object.freeze(here) : none });
  }
  return Object.freeze({
    ok: true,
    policy,
    decisions: Object.freeze(decisions),
    checkpoints: Object.freeze(all),
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// 4. Replay starts with barriers
// ---------------------------------------------------------------------------------------------------------------------

export type ReplayStarts = Readonly<{
  ok: true;
  targetIndex: number;
  /**
   * Per needed layer: the checkpoint index replay restores, or -1 for the origin. Keys sorted. Every value other than
   * -1 is a cached checkpoint index of that layer. Skipped layers are NOT here.
   */
  starts: Readonly<Record<string, number>>;
  /** Enabled raster steps at or before the target that replay must run (index above their layer's start). */
  rasterSteps: number;
  /**
   * Layers removed at or before the target that nothing running reads, mapped to the index of the removing step: all
   * their raster steps are skipped and NOTHING is restored (the layer does not exist at the target). Keys sorted.
   */
  skipped: Readonly<Record<string, number>>;
  /** Fixpoint passes taken (at least 1). */
  passes: number;
}>;

/**
 * Per-layer replay starts for `targetIndex`. Replay walks every entry `0..targetIndex`; an enabled raster step on layer
 * `L` runs only when its index is above `L`'s start, and at the start index `L` is restored from its checkpoint. A
 * step that runs and reads other layers needs each of them exact at its index, so a read layer whose start is after
 * that index moves to its newest checkpoint at or before it (or the origin). A `null`-layer step always runs. Starts
 * only move earlier, so the fixpoint ends. A layer removed by an enabled step `r <= targetIndex` and not used after `r`
 * starts as SKIPPED at `r` (none of its raster work is needed), and a running reader at `i <= r` moves it to a real
 * start like any other read layer. `cached` maps a layer id to its checkpoint indices (any order; malformed or
 * out-of-range indices ignored).
 */
export function resolveReplayStarts(steps: unknown, targetIndex: unknown, cached: unknown): ReplayStarts | PlanRefusal {
  if (!isIndex(targetIndex)) return refuse('invalid-target', 'targetIndex must be a non-negative safe integer');
  const parsed = readSteps(steps);
  if (!Array.isArray(parsed)) return parsed;
  if (targetIndex >= parsed.length) return refuse('invalid-target', 'targetIndex must index steps');
  const checkpoints = new Map<string, number[]>();
  try {
    if (cached === null || typeof cached !== 'object' || Array.isArray(cached)) {
      return refuse('invalid-steps', 'cached must be a record of layer id to indices');
    }
    const layerIds = Object.keys(cached);
    if (layerIds.length > MAX_PLAN_STEPS) return refuse('too-many', 'too many cached layers');
    for (const layerId of layerIds) {
      if (!isPlanId(layerId)) return refuse('invalid-steps', 'cached has an invalid layer id');
      const raw: unknown = (cached as Record<string, unknown>)[layerId];
      const length = readLength(raw, MAX_PLAN_STEPS);
      if (length === null) return refuse('invalid-steps', `cached[${layerId}] must be an array`);
      const indices: number[] = [];
      for (let i = 0; i < length; i += 1) {
        const value: unknown = (raw as unknown[])[i];
        if (isIndex(value) && value <= targetIndex) indices.push(value);
      }
      indices.sort((a, b) => b - a);
      checkpoints.set(layerId, indices);
    }
  } catch {
    return refuse('invalid-steps', 'cached could not be read');
  }
  const newestAtOrBefore = (layerId: string, bound: number): number => {
    for (const index of checkpoints.get(layerId) ?? []) if (index <= bound) return index;
    return -1;
  };
  // A layer removed by an enabled step and not used after its last removal is not needed at the target.
  const removedAt = new Map<string, number>();
  for (let i = 0; i <= targetIndex; i += 1) {
    const { layerId, disabled, reads, removes } = parsed[i];
    if (disabled) continue;
    for (const used of layerId === null ? reads : [layerId, ...reads]) {
      if ((removedAt.get(used) ?? i) < i) removedAt.delete(used);
    }
    for (const gone of removes) removedAt.set(gone, i);
  }
  const skipped = new Set<string>();
  const start = new Map<string, number>();
  const startOf = (layerId: string): number => {
    let value = start.get(layerId);
    if (value === undefined) {
      const removed = removedAt.get(layerId);
      if (removed === undefined) value = newestAtOrBefore(layerId, targetIndex);
      else {
        value = removed;
        skipped.add(layerId);
      }
      start.set(layerId, value);
    }
    return value;
  };
  for (let i = 0; i <= targetIndex; i += 1) {
    const { layerId, reads, removes } = parsed[i];
    if (layerId !== null) startOf(layerId);
    for (const read of reads) startOf(read);
    for (const gone of removes) startOf(gone);
  }
  let passes = 0;
  let changed = true;
  while (changed) {
    changed = false;
    passes += 1;
    for (let i = 0; i <= targetIndex; i += 1) {
      const { layerId, disabled, reads } = parsed[i];
      if (disabled || reads.length === 0) continue;
      if (layerId !== null && i <= startOf(layerId)) continue; // skipped: restored from a checkpoint
      for (const read of reads) {
        if (read !== layerId && (startOf(read) > i || skipped.has(read))) {
          start.set(read, newestAtOrBefore(read, i));
          skipped.delete(read);
          changed = true;
        }
      }
    }
  }
  let rasterSteps = 0;
  for (let i = 0; i <= targetIndex; i += 1) {
    const { layerId, disabled } = parsed[i];
    if (!disabled && layerId !== null && i > startOf(layerId)) rasterSteps += 1;
  }
  const starts: Record<string, number> = {};
  const skippedAt: Record<string, number> = {};
  for (const layerId of Array.from(start.keys()).sort()) {
    if (skipped.has(layerId)) skippedAt[layerId] = start.get(layerId) as number;
    else starts[layerId] = start.get(layerId) as number;
  }
  return Object.freeze({
    ok: true,
    targetIndex,
    starts: Object.freeze(starts),
    rasterSteps,
    skipped: Object.freeze(skippedAt),
    passes,
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// 5. Which planned checkpoints a replay may store
// ---------------------------------------------------------------------------------------------------------------------

export type CheckpointsToPut = Readonly<{
  ok: true;
  puts: readonly Readonly<{ index: number; layerId: string }>[];
  /** Planned checkpoints left out because the replay does not hold that layer exact at that index. */
  withheld: number;
}>;

/**
 * The planned checkpoints `(i, X)` a REPLAY with `replay` (from `resolveReplayStarts`) may store: those with `X` in
 * `replay.starts` (not skipped, so its raster steps run) and `starts[X] < i <= targetIndex`. Below or at its start a
 * layer holds its creation or restored raster, not the raster after entry `i`; at the start itself the raster is the
 * checkpoint it was restored from, which is already cached. A skipped layer is never exact. A LIVE commit holds exact
 * state and needs no filter. `checkpoints` is the plan's list (any `{ index, layerId }` elements).
 */
export function checkpointsToPut(checkpoints: unknown, replay: unknown): CheckpointsToPut | PlanRefusal {
  const length = readLength(checkpoints, MAX_PLAN_STEPS * 4);
  if (length === null) return refuse('invalid-steps', 'checkpoints must be an array');
  let targetIndex: unknown;
  const starts = new Map<string, number>();
  try {
    if (replay === null || typeof replay !== 'object') throw new TypeError('not an object');
    const o = replay as Record<string, unknown>;
    targetIndex = o.targetIndex;
    const rawStarts = o.starts;
    if (rawStarts === null || typeof rawStarts !== 'object' || Array.isArray(rawStarts)) {
      throw new TypeError('starts');
    }
    for (const layerId of Object.keys(rawStarts)) {
      const value: unknown = (rawStarts as Record<string, unknown>)[layerId];
      if (!isPlanId(layerId) || typeof value !== 'number' || !Number.isSafeInteger(value) || value < -1) {
        throw new TypeError('start');
      }
      starts.set(layerId, value);
    }
  } catch {
    return refuse('invalid-target', 'replay must be a resolveReplayStarts result');
  }
  if (!isIndex(targetIndex)) return refuse('invalid-target', 'replay.targetIndex must be an index');
  const puts: Readonly<{ index: number; layerId: string }>[] = [];
  let withheld = 0;
  for (let k = 0; k < length; k += 1) {
    let index: unknown;
    let layerId: unknown;
    try {
      const c: unknown = (checkpoints as unknown[])[k];
      if (c === null || typeof c !== 'object') throw new TypeError('not an object');
      index = (c as Record<string, unknown>).index;
      layerId = (c as Record<string, unknown>).layerId;
    } catch {
      return refuse('invalid-steps', `checkpoint ${k} could not be read`);
    }
    if (!isIndex(index) || !isPlanId(layerId)) return refuse('invalid-steps', `checkpoint ${k} is invalid`);
    const start = starts.get(layerId);
    if (start !== undefined && index > start && index <= targetIndex) puts.push(Object.freeze({ index, layerId }));
    else withheld += 1;
  }
  return Object.freeze({ ok: true, puts: Object.freeze(puts), withheld });
}
