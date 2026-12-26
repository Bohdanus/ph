import { sha256, toHex } from '../util/sha256.ts';
import { planFilterPeak } from './filter-memory-plan.ts';
import { isRegisteredFilterType, type RegisteredFilterType } from './filter-registry.ts';
import { estimateReplayMs, readFilterCostModel, type FilterCostModel } from './replay-cost.ts';

/**
 * PEWORK-1028 (audit A11, schema and validator only): the measured filter budget profile of ONE hardware
 * fingerprint, and the pure qualifier that turns it into the only object the admission gate accepts.
 * Modelled on `engine/memory/decode-profile-qualification.ts` (PNG decode): a profile is plain JSON, committed
 * and reviewed; it is bound by digest to the stress receipts it was derived from (PEWORK-1029 writes them) and
 * to the hardware it was measured on; anything that does not bind is refused and the gate stays inactive.
 *
 * WHAT `qualifyFilterBudgetProfile` CHECKS, in order (the first failure names itself and stops):
 *   input        read once into bounded plain data (accessors, symbols, extra array fields, cycles, -0 and
 *                non-finite numbers are refused; unreadable objects also fail), so what is checked is what is returned
 *   profile      schema, fingerprint, limits, cost model, derivation rule, receipt digests (exact keys)
 *   digest       sha256 of the profile's canonical JSON equals the reviewed `expectedDigest` (a committed value)
 *   receipts     each is a well-formed `ph.filter-stress-receipt/1`; the SET of their digests equals the
 *                profile's `receiptDigests` (a missing, extra or substituted receipt is a mismatch)
 *   hardware     every receipt's fingerprint, the profile's and the OBSERVED one are equal field for field, and
 *                the renderer is not a software rasterizer (SwiftShader, llvmpipe, Microsoft Basic Render)
 *   plan         every case's recorded planned bytes equal `planFilterPeak` of the same request in THIS build
 *                (a harness built from a different plan cannot qualify a profile for this one)
 *   evidence     at least one passing case, each passing case repeated at least {@link MIN_REPETITIONS} times
 *   derivation   the GPU and CPU byte limits are at most `fraction` (0 < fraction <= 0.7) of the largest PASSING
 *                planned bytes and strictly below the smallest FAILING case's (crash, context loss, out of
 *                memory): never the crash point. `maxLiveSide` is at most the largest side that passed.
 *   cost model   it never under-estimates and never wildly over-estimates: for every passing timed case the
 *                model's estimate (`estimateReplayMs` with the profile's coefficients) is at least the measured
 *                processor time and at most {@link MAX_OVERESTIMATE} times it
 *   failures     a crash, context loss or out-of-memory caps only the memory it can be blamed on: a run with a
 *                GPU form caps the GPU limit, a run without one (the studio filters) caps the CPU limit
 *   diagnostics  an optional, bounded `diagnostics` object per receipt and per case is free JSON for the harness:
 *                ignored by every rule above, included in the digest; any OTHER unknown key is refused
 *
 * NOT CHECKED: that the receipts are representative, or that the reviewer was right; the time budgets
 * (`maxRunMs`, `maxStackMs`) are policy figures, only bounded. Pure: nothing imports a browser API.
 */

export const FILTER_BUDGET_PROFILE_SCHEMA = 'ph.filter-budget-profile/1';
export const FILTER_STRESS_RECEIPT_SCHEMA = 'ph.filter-stress-receipt/1';
/** The largest fraction of the largest passing size a limit may be (audit A11: 70 %, never the crash point). */
export const MAX_DERIVATION_FRACTION = 0.7;
export const MIN_REPETITIONS = 3;
/** The cost model may estimate at most this many times a passing case's measured median (an upper bound). */
export const MAX_OVERESTIMATE = 3;

export type FilterHardwareFingerprint = Readonly<{
  /** `UNMASKED_RENDERER_WEBGL`, e.g. `ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)`. */
  renderer: string;
  /** `UNMASKED_VENDOR_WEBGL`. */
  gpuVendor: string;
  /** The driver or ANGLE backend and version as the harness reads it. */
  driver: string;
  /** The browser and its exact build, e.g. `Chrome 158.0.8127.108`. */
  browserBuild: string;
  /** `navigator.deviceMemory` (GiB, Chromium's coarse bucket). */
  deviceMemory: number;
  /** `navigator.hardwareConcurrency`. */
  hardwareConcurrency: number;
  /** The OS name and version. */
  os: string;
}>;

export type FilterBudgetLimits = Readonly<{
  maxGpuBytesPerRun: number;
  maxCpuBytesPerRun: number;
  maxLiveSide: number;
  /** Policy: the longest one live run (preview or OK) may be estimated to take. */
  maxRunMs: number;
  /** Policy: the longest a whole stack may be estimated to take in one processor call. */
  maxStackMs: number;
}>;

export type FilterBudgetProfile = Readonly<{
  schema: typeof FILTER_BUDGET_PROFILE_SCHEMA;
  fingerprint: FilterHardwareFingerprint;
  limits: FilterBudgetLimits;
  costModel: FilterCostModel;
  derivation: Readonly<{ rule: 'fraction-of-largest-passing'; fraction: number }>;
  /** Free text naming the run(s), e.g. the receipt file names. */
  measurementRef: string;
  receiptDigests: readonly string[];
}>;

export type StressPhase = 'preview' | 'apply' | 'undo' | 'redo';
export type StressOutcome = 'pass' | 'crash' | 'context-lost' | 'out-of-memory' | 'timeout' | 'refused';

/** One case of a stress receipt, as the qualifier reads it (PEWORK-1029's receipt must carry at least this). */
export type FilterStressCase = Readonly<{
  id: string;
  type: RegisteredFilterType;
  version: 1 | 2;
  params: Readonly<Record<string, number>>;
  width: number;
  height: number;
  hasSelection: boolean;
  stackLength: number;
  phase: StressPhase;
  outcome: StressOutcome;
  repetitions: number;
  /** Median of the `filter` processor call's own time over the repetitions; null when not timed (a failure). */
  processorMs: number | null;
  /** `planFilterPeak` of this case as the harness computed it. */
  plannedGpuBytes: number;
  plannedCpuBytes: number;
  /** Optional free JSON (RSS, GPU-process memory, long tasks); ignored by qualification, part of the digest. */
  diagnostics?: Readonly<Record<string, unknown>>;
}>;

export type FilterStressReceipt = Readonly<{
  schema: typeof FILTER_STRESS_RECEIPT_SCHEMA;
  runId: string;
  gitSha: string;
  fingerprint: FilterHardwareFingerprint;
  cases: readonly FilterStressCase[];
  /** Optional free JSON for the whole run; ignored by qualification, part of the digest. */
  diagnostics?: Readonly<Record<string, unknown>>;
}>;

export type FilterBudgetRefusalKind =
  | 'invalid-input'
  | 'invalid-profile'
  | 'profile-digest-mismatch'
  | 'invalid-receipt'
  | 'receipt-set-mismatch'
  | 'software-renderer'
  | 'fingerprint-mismatch'
  | 'plan-mismatch'
  | 'insufficient-evidence'
  | 'limit-not-derived'
  | 'cost-model-underestimates'
  | 'cost-model-overestimates';

export type FilterBudgetRefusal = Readonly<{ ok: false; kind: FilterBudgetRefusalKind; detail: string }>;

/** The only shape the admission gate accepts; made here and nowhere else (see {@link isQualifiedFilterBudgetProfile}). */
export type QualifiedFilterBudgetProfile = Readonly<{
  qualified: true;
  digest: string;
  fingerprint: FilterHardwareFingerprint;
  limits: FilterBudgetLimits;
  costModel: FilterCostModel;
  receiptDigests: readonly string[];
  measurementRef: string;
}>;

export type FilterBudgetQualification =
  Readonly<{ ok: true; profile: QualifiedFilterBudgetProfile }> | FilterBudgetRefusal;

const refuse = (kind: FilterBudgetRefusalKind, detail: string): FilterBudgetRefusal =>
  Object.freeze({ ok: false, kind, detail });

// ---------------------------------------------------------------------------------------------------------------------
// plain data and digests

const MAX_DEPTH = 8;
const MAX_NODES = 200_000;
const MAX_ARRAY = 10_000;
const MAX_TEXT = 512;
/** Metadata envelope, not a measured device memory budget. Applies to a whole qualification input,
 * including its receipts. Bound escaped canonical JSON before constructing it or its UTF-8 bytes;
 * the independent per-diagnostics limit still applies. */
const MAX_CANONICAL_JSON_CHARS = 16 * 1024 * 1024;

class NotPlain extends Error {}

type PlainBudget = { nodes: number; jsonChars: number };

function chargeJson(budget: PlainBudget, chars: number): void {
  budget.jsonChars += chars;
  if (budget.jsonChars > MAX_CANONICAL_JSON_CHARS) throw new NotPlain('too many canonical JSON characters');
}

/** A null-prototype deep copy of own enumerable DATA properties, bounded; throws `NotPlain` for anything else. */
function plainCopy(value: unknown, depth: number, budget: PlainBudget): unknown {
  budget.nodes += 1;
  if (budget.nodes > MAX_NODES) throw new NotPlain('too many values');
  if (depth > MAX_DEPTH) throw new NotPlain('nested too deeply');
  const type = typeof value;
  if (value === null || type === 'boolean') {
    chargeJson(budget, value === null || value === true ? 4 : 5);
    return value;
  }
  if (typeof value === 'string') {
    if (value.length > MAX_TEXT) throw new NotPlain('a string that is too long');
    // Count escaping as well as delimiters; the individual string is already bounded.
    chargeJson(budget, JSON.stringify(value).length);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new NotPlain('a non-finite number');
    if (Object.is(value, -0)) throw new NotPlain('negative zero');
    chargeJson(budget, JSON.stringify(value).length);
    return value;
  }
  if (type !== 'object') throw new NotPlain(`a ${type} is not plain data`);
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) throw new NotPlain('not a plain array');
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    const length: unknown = lengthDescriptor && 'value' in lengthDescriptor ? lengthDescriptor.value : undefined;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > MAX_ARRAY) {
      throw new NotPlain('an invalid or oversized array');
    }
    // An ordinary dense JSON array has exactly length + one own keys (the indices and length).
    // Missing indices are checked below; extra keys, even symbols or nonenumerable keys, are refused.
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== length + 1) throw new NotPlain('extra or missing array properties');
    const keys = new Set(ownKeys);
    chargeJson(budget, 2 + Math.max(0, length - 1));
    const copy: unknown[] = [];
    for (let i = 0; i < length; i += 1) {
      const key = String(i);
      if (!keys.has(key)) throw new NotPlain('missing array index');
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (d === undefined || !('value' in d) || !d.enumerable)
        throw new NotPlain('a hole or a non-plain array property');
      copy.push(plainCopy(d.value, depth + 1, budget));
    }
    return copy;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== null && proto !== Object.prototype) throw new NotPlain('not a plain object');
  const keys = Reflect.ownKeys(value as object);
  if (keys.length > MAX_NODES - budget.nodes) throw new NotPlain('too many values');
  chargeJson(budget, 2 + Math.max(0, keys.length - 1));
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (typeof key === 'symbol') throw new NotPlain('a symbol key');
    if (key.length > MAX_TEXT) throw new NotPlain('a property key that is too long');
    // The key's JSON string and colon; reordering keys for the digest does not change this total.
    chargeJson(budget, JSON.stringify(key).length + 1);
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (d === undefined || !('value' in d) || !d.enumerable)
      throw new NotPlain(`property ${key} is not a plain data property`);
    copy[key] = plainCopy(d.value, depth + 1, budget);
  }
  return copy;
}

function readPlain(value: unknown): unknown {
  try {
    return plainCopy(value, 0, { nodes: 0, jsonChars: 0 });
  } catch (error) {
    if (error instanceof NotPlain) throw error;
    // A Proxy trap or a getter that throws: refused like any other non-plain value.
    throw new NotPlain('it cannot be read as plain data');
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

const digestText = (text: string): string => `sha256:${toHex(sha256(new TextEncoder().encode(text)))}`;

/** The canonical digest of plain data (sorted keys, no whitespace). Returns null for a value that is not plain. */
export function filterBudgetDigest(value: unknown): string | null {
  try {
    return digestText(canonicalJson(readPlain(value)));
  } catch (error) {
    if (error instanceof NotPlain) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// readers (over plain copies only)

type Rec = Record<string, unknown>;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const GIT_SHA = /^[0-9a-f]{40}$/;
const PLACEHOLDER = /^(unknown|n\/a|na|none|null|undefined|unspecified|tbd|todo|-+|\?+)$/i;
const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|basic render|software (adapter|rasteri[sz]er)/i;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && v === v.trim();
const isCount = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
const isMs = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 3_600_000;

function exactKeys(value: Rec, keys: readonly string[], optional: readonly string[] = []): string | undefined {
  for (const key of Object.keys(value)) if (!keys.includes(key) && !optional.includes(key)) return `unknown key ${key}`;
  for (const key of keys) if (!(key in value)) return `missing ${key}`;
  return undefined;
}

/** The largest `diagnostics` object, as canonical JSON characters. */
export const MAX_DIAGNOSTICS_JSON = 65_536;

/**
 * The optional `diagnostics` of a receipt or a case: free plain JSON the stress harness records beside the evidence
 * (RSS, GPU-process memory, long tasks, timings). Bounded (an object, at most 64 KiB of canonical JSON, within the
 * reader's depth and node bounds), ignored by every qualification rule, and part of the receipt's digest.
 */
function readDiagnostics(value: Rec, where: string): string | undefined {
  if (!('diagnostics' in value)) return undefined;
  const diagnostics = value.diagnostics;
  if (!isRec(diagnostics)) return `${where}.diagnostics must be an object`;
  if (canonicalJson(diagnostics).length > MAX_DIAGNOSTICS_JSON) {
    return `${where}.diagnostics is over ${MAX_DIAGNOSTICS_JSON} characters of JSON`;
  }
  return undefined;
}

const FINGERPRINT_TEXT = ['renderer', 'gpuVendor', 'driver', 'browserBuild', 'os'] as const;

function readFingerprint(value: unknown, label: string): FilterHardwareFingerprint | string {
  if (!isRec(value)) return `${label} must be an object`;
  const bad = exactKeys(value, [...FINGERPRINT_TEXT, 'deviceMemory', 'hardwareConcurrency']);
  if (bad) return `${label}: ${bad}`;
  for (const key of FINGERPRINT_TEXT) {
    const field = value[key];
    if (!isText(field)) return `${label}.${key} must be a non-empty trimmed string`;
    if (PLACEHOLDER.test(field)) return `${label}.${key} is a placeholder, not identified hardware`;
  }
  const memory = value.deviceMemory;
  if (typeof memory !== 'number' || !(memory > 0) || memory > 1024)
    return `${label}.deviceMemory must be a positive number of GiB`;
  if (!isCount(value.hardwareConcurrency, 1) || value.hardwareConcurrency > 4096) {
    return `${label}.hardwareConcurrency must be a positive integer`;
  }
  return value as unknown as FilterHardwareFingerprint;
}

const sameFingerprint = (a: FilterHardwareFingerprint, b: FilterHardwareFingerprint): boolean =>
  FINGERPRINT_TEXT.every((key) => a[key] === b[key]) &&
  a.deviceMemory === b.deviceMemory &&
  a.hardwareConcurrency === b.hardwareConcurrency;

function readProfile(value: unknown): FilterBudgetProfile | string {
  if (!isRec(value)) return 'the profile must be an object';
  const bad = exactKeys(value, [
    'schema',
    'fingerprint',
    'limits',
    'costModel',
    'derivation',
    'measurementRef',
    'receiptDigests',
  ]);
  if (bad) return bad;
  if (value.schema !== FILTER_BUDGET_PROFILE_SCHEMA) return `schema must be ${FILTER_BUDGET_PROFILE_SCHEMA}`;
  const fingerprint = readFingerprint(value.fingerprint, 'fingerprint');
  if (typeof fingerprint === 'string') return fingerprint;
  const limits = value.limits;
  if (!isRec(limits)) return 'limits must be an object';
  const limitsBad = exactKeys(limits, [
    'maxGpuBytesPerRun',
    'maxCpuBytesPerRun',
    'maxLiveSide',
    'maxRunMs',
    'maxStackMs',
  ]);
  if (limitsBad) return `limits: ${limitsBad}`;
  for (const key of ['maxGpuBytesPerRun', 'maxCpuBytesPerRun', 'maxLiveSide'] as const) {
    if (!isCount(limits[key], 1)) return `limits.${key} must be a positive safe integer`;
  }
  if (!isMs(limits.maxRunMs) || !isMs(limits.maxStackMs))
    return 'limits.maxRunMs and maxStackMs must be positive, at most an hour';
  const costModel = readFilterCostModel(value.costModel);
  if (typeof costModel === 'string') return `costModel: ${costModel}`;
  const derivation = value.derivation;
  if (!isRec(derivation) || exactKeys(derivation, ['rule', 'fraction']) !== undefined) {
    return 'derivation needs exactly rule and fraction';
  }
  if (derivation.rule !== 'fraction-of-largest-passing') return 'derivation.rule must be fraction-of-largest-passing';
  const fraction = derivation.fraction;
  if (typeof fraction !== 'number' || !(fraction > 0) || fraction > MAX_DERIVATION_FRACTION) {
    return `derivation.fraction must be above 0 and at most ${MAX_DERIVATION_FRACTION}`;
  }
  if (!isText(value.measurementRef)) return 'measurementRef must be a non-empty trimmed string';
  const digests = value.receiptDigests;
  if (!Array.isArray(digests) || digests.length < 1 || digests.length > 64)
    return 'receiptDigests must list 1 to 64 receipts';
  for (const d of digests)
    if (typeof d !== 'string' || !DIGEST.test(d)) return 'a receipt digest is not a sha256 digest';
  if (new Set(digests).size !== digests.length) return 'receiptDigests repeats a digest';
  return { ...(value as unknown as FilterBudgetProfile), costModel };
}

const PHASES: readonly string[] = ['preview', 'apply', 'undo', 'redo'];
const OUTCOMES: readonly string[] = ['pass', 'crash', 'context-lost', 'out-of-memory', 'timeout', 'refused'];
const CASE_KEYS = [
  'id',
  'type',
  'version',
  'params',
  'width',
  'height',
  'hasSelection',
  'stackLength',
  'phase',
  'outcome',
  'repetitions',
  'processorMs',
  'plannedGpuBytes',
  'plannedCpuBytes',
] as const;

function readCase(value: unknown, where: string): FilterStressCase | string {
  if (!isRec(value)) return `${where} must be an object`;
  const bad = exactKeys(value, CASE_KEYS, ['diagnostics']) ?? readDiagnostics(value, where);
  if (bad) return bad.startsWith(where) ? bad : `${where}: ${bad}`;
  if (!isText(value.id)) return `${where}.id must be a non-empty trimmed string`;
  if (!isRegisteredFilterType(value.type)) return `${where}.type is not a registered filter`;
  if (value.version !== 1 && value.version !== 2) return `${where}.version must be 1 or 2`;
  if (!isRec(value.params)) return `${where}.params must be an object`;
  for (const key of ['width', 'height', 'stackLength', 'repetitions'] as const) {
    if (!isCount(value[key], 1)) return `${where}.${key} must be a positive safe integer`;
  }
  if (typeof value.hasSelection !== 'boolean') return `${where}.hasSelection must be a boolean`;
  if (typeof value.phase !== 'string' || !PHASES.includes(value.phase)) return `${where}.phase is not a known phase`;
  if (typeof value.outcome !== 'string' || !OUTCOMES.includes(value.outcome))
    return `${where}.outcome is not a known outcome`;
  if (value.processorMs !== null && !isMs(value.processorMs))
    return `${where}.processorMs must be null or a positive time`;
  if (value.outcome === 'pass' && value.processorMs === null) return `${where} passed but has no processor time`;
  if (!isCount(value.plannedGpuBytes, 0) || !isCount(value.plannedCpuBytes, 0)) {
    return `${where}.plannedGpuBytes and plannedCpuBytes must be non-negative safe integers`;
  }
  return value as unknown as FilterStressCase;
}

/** A well-formed receipt from plain data, or why it is not one. */
export function readFilterStressReceipt(value: unknown): FilterStressReceipt | string {
  let plain: unknown;
  try {
    plain = readPlain(value);
  } catch (error) {
    if (error instanceof NotPlain) return `the receipt is not plain data: ${error.message}`;
    throw error;
  }
  if (!isRec(plain)) return 'the receipt must be an object';
  const bad =
    exactKeys(plain, ['schema', 'runId', 'gitSha', 'fingerprint', 'cases'], ['diagnostics']) ??
    readDiagnostics(plain, 'receipt');
  if (bad) return bad;
  if (plain.schema !== FILTER_STRESS_RECEIPT_SCHEMA) return `schema must be ${FILTER_STRESS_RECEIPT_SCHEMA}`;
  if (!isText(plain.runId)) return 'runId must be a non-empty trimmed string';
  if (typeof plain.gitSha !== 'string' || !GIT_SHA.test(plain.gitSha)) return 'gitSha must be 40 lowercase hex digits';
  const fingerprint = readFingerprint(plain.fingerprint, 'fingerprint');
  if (typeof fingerprint === 'string') return fingerprint;
  const cases = plain.cases;
  if (!Array.isArray(cases) || cases.length < 1) return 'cases must list at least one case';
  const ids = new Set<string>();
  for (let i = 0; i < cases.length; i += 1) {
    const read = readCase(cases[i], `cases[${i}]`);
    if (typeof read === 'string') return read;
    if (ids.has(read.id)) return `cases[${i}].id repeats ${read.id}`;
    ids.add(read.id);
  }
  return plain as unknown as FilterStressReceipt;
}

// ---------------------------------------------------------------------------------------------------------------------
// qualification

const qualifiedProfiles = new WeakSet<object>();

/** True only for an object {@link qualifyFilterBudgetProfile} returned: a hand-made `{ qualified: true }` is not one. */
export function isQualifiedFilterBudgetProfile(value: unknown): value is QualifiedFilterBudgetProfile {
  return typeof value === 'object' && value !== null && qualifiedProfiles.has(value);
}

const deepFreeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze((value as Rec)[key]);
    Object.freeze(value);
  }
  return value;
};

export type FilterBudgetQualificationInput = Readonly<{
  profile: unknown;
  /** The reviewed digest committed beside the profile. */
  expectedDigest: unknown;
  receipts: unknown;
  /** The fingerprint of the hardware this page is running on, read by the caller. */
  observedFingerprint: unknown;
}>;

/** Qualify `profile` against its receipts and the running hardware. Never throws; plans nothing on refusal. */
export function qualifyFilterBudgetProfile(input: unknown): FilterBudgetQualification {
  let plain: unknown;
  try {
    plain = readPlain(input);
  } catch (error) {
    if (error instanceof NotPlain) return refuse('invalid-input', `the input is not plain data: ${error.message}`);
    throw error;
  }
  if (!isRec(plain)) return refuse('invalid-input', 'the input must be an object');
  const inputBad = exactKeys(plain, ['profile', 'expectedDigest', 'receipts', 'observedFingerprint']);
  if (inputBad) return refuse('invalid-input', inputBad);

  const profile = readProfile(plain.profile);
  if (typeof profile === 'string') return refuse('invalid-profile', profile);
  if (typeof plain.expectedDigest !== 'string' || !DIGEST.test(plain.expectedDigest)) {
    return refuse('invalid-input', 'expectedDigest is not a sha256 digest');
  }
  const digest = digestText(canonicalJson(plain.profile));
  if (digest !== plain.expectedDigest) return refuse('profile-digest-mismatch', `the profile digests to ${digest}`);

  if (SOFTWARE_RENDERER.test(profile.fingerprint.renderer)) {
    return refuse('software-renderer', 'a software rasterizer measures nothing about a GPU');
  }
  const observed = readFingerprint(plain.observedFingerprint, 'observedFingerprint');
  if (typeof observed === 'string') return refuse('invalid-input', observed);
  if (!sameFingerprint(observed, profile.fingerprint)) {
    return refuse('fingerprint-mismatch', 'the profile was measured on other hardware or another browser build');
  }

  const rawReceipts = plain.receipts;
  if (!Array.isArray(rawReceipts) || rawReceipts.length < 1 || rawReceipts.length > 64) {
    return refuse('invalid-input', 'receipts must list 1 to 64 receipts');
  }
  const receipts: FilterStressReceipt[] = [];
  const digests = new Set<string>();
  for (let i = 0; i < rawReceipts.length; i += 1) {
    const receipt = readFilterStressReceipt(rawReceipts[i]);
    if (typeof receipt === 'string') return refuse('invalid-receipt', `receipts[${i}]: ${receipt}`);
    receipts.push(receipt);
    digests.add(digestText(canonicalJson(rawReceipts[i])));
  }
  const reviewed = new Set(profile.receiptDigests);
  if (
    digests.size !== rawReceipts.length ||
    digests.size !== reviewed.size ||
    [...digests].some((d) => !reviewed.has(d))
  ) {
    return refuse('receipt-set-mismatch', 'the receipts are not exactly the ones the profile names');
  }

  let maxPassGpu = 0;
  let maxPassCpu = 0;
  let maxPassSide = 0;
  let minFailGpu = Infinity;
  let minFailCpu = Infinity;
  let passes = 0;
  for (const receipt of receipts) {
    if (!sameFingerprint(receipt.fingerprint, profile.fingerprint)) {
      return refuse('fingerprint-mismatch', `receipt ${receipt.runId} was measured on other hardware`);
    }
    for (const c of receipt.cases) {
      const plan = planFilterPeak({
        type: c.type,
        version: c.version,
        params: c.params,
        width: c.width,
        height: c.height,
        hasSelection: c.hasSelection,
        stackLength: c.stackLength,
      });
      if (!plan.ok) return refuse('plan-mismatch', `case ${c.id} cannot be planned: ${plan.detail}`);
      if (plan.gpuBytes !== c.plannedGpuBytes || plan.cpuBytes !== c.plannedCpuBytes) {
        return refuse('plan-mismatch', `case ${c.id} was planned differently from this build's plan`);
      }
      if (c.outcome === 'pass') {
        if (c.repetitions < MIN_REPETITIONS) {
          return refuse('insufficient-evidence', `case ${c.id} passed only ${c.repetitions} times`);
        }
        passes += 1;
        maxPassGpu = Math.max(maxPassGpu, plan.gpuBytes);
        maxPassCpu = Math.max(maxPassCpu, plan.cpuBytes);
        maxPassSide = Math.max(maxPassSide, c.width, c.height);
        const estimate = estimateReplayMs(plan.stack, c.width * c.height, {
          gpu: 'available',
          model: profile.costModel,
        });
        if (!estimate.ok)
          return refuse('cost-model-underestimates', `case ${c.id} has no estimate: ${estimate.detail}`);
        if (c.processorMs !== null && estimate.ms < c.processorMs) {
          return refuse(
            'cost-model-underestimates',
            `case ${c.id} took ${c.processorMs} ms; the cost model estimates ${estimate.ms.toFixed(1)} ms`
          );
        }
        if (c.processorMs !== null && estimate.ms > MAX_OVERESTIMATE * c.processorMs) {
          return refuse(
            'cost-model-overestimates',
            `case ${c.id} took ${c.processorMs} ms; the cost model estimates ${estimate.ms.toFixed(1)} ms, over ${MAX_OVERESTIMATE} times that`
          );
        }
      } else if (c.outcome === 'crash' || c.outcome === 'context-lost' || c.outcome === 'out-of-memory') {
        // A failure caps only the memory it can be blamed on: a GPU-form run's failure caps the GPU limit (its CPU
        // bytes are not what it ran out of), a run with no GPU form caps the CPU limit.
        if (plan.gpuBytes > 0) minFailGpu = Math.min(minFailGpu, plan.gpuBytes);
        else if (plan.cpuBytes > 0) minFailCpu = Math.min(minFailCpu, plan.cpuBytes);
      }
    }
  }
  if (passes === 0) return refuse('insufficient-evidence', 'no case passed');
  const { limits, derivation } = profile;
  const gpuCeiling = Math.floor(derivation.fraction * maxPassGpu);
  const cpuCeiling = Math.floor(derivation.fraction * maxPassCpu);
  if (limits.maxGpuBytesPerRun > gpuCeiling || limits.maxGpuBytesPerRun >= minFailGpu) {
    return refuse('limit-not-derived', `maxGpuBytesPerRun must be at most ${gpuCeiling} and below every failing case`);
  }
  if (limits.maxCpuBytesPerRun > cpuCeiling || limits.maxCpuBytesPerRun >= minFailCpu) {
    return refuse('limit-not-derived', `maxCpuBytesPerRun must be at most ${cpuCeiling} and below every failing case`);
  }
  if (limits.maxLiveSide > maxPassSide) {
    return refuse('limit-not-derived', `maxLiveSide must be at most ${maxPassSide}, the largest side that passed`);
  }

  const qualified: QualifiedFilterBudgetProfile = deepFreeze({
    qualified: true as const,
    digest,
    fingerprint: { ...profile.fingerprint },
    limits: { ...limits },
    costModel: profile.costModel,
    receiptDigests: [...profile.receiptDigests],
    measurementRef: profile.measurementRef,
  });
  qualifiedProfiles.add(qualified);
  return Object.freeze({ ok: true, profile: qualified });
}
