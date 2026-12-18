/**
 * PEWORK-1029 (audit A10): the filter stress RECEIPT, `ph.filter-stress-receipt/1`, in exactly the shape the
 * PEWORK-1028 budget-profile qualifier reads, and the hardware fingerprint it binds to.
 *
 * MIRRORED SCHEMA. PEWORK-1028 defines this schema in `src/filters/filter-budget-profile.ts`
 * (`FilterStressReceipt`, `FilterStressCase`, `FilterHardwareFingerprint`, `readFilterStressReceipt`) and its
 * qualifier REFUSES unknown keys. The two slices land separately, so this module MIRRORS that shape instead of
 * importing it: the same top-level keys (`schema`, `runId`, `gitSha`, `fingerprint`, `cases`), the same 14 case
 * fields, the same 7 fingerprint fields, the same phases, outcomes and per-field rules. The key lists are pinned
 * by `__tests__/filter-stress-receipt.unit.test.ts`, so a later slice can replace this mirror with an import of
 * 1028's reader and delete the copy. Two rules here are STRICTER than 1028's reader, never looser: the renderer
 * must classify as hardware with `classifyWebGLRenderer` (1028 refuses only named software rasterizers), and
 * `type` is only checked for shape (the registry check is 1028's, through `isRegisteredFilterType`).
 *
 * DIAGNOSTICS. PEWORK-1028 is being amended (coordinator, 2026-12-18; not yet in its commit 70d32b7c2) to
 * accept an OPTIONAL `diagnostics` object at the receipt level and per case: plain bounded JSON, ignored by
 * the qualification rules, included in the digest. Every extra measurement (RSS per process, GPU-process
 * memory, wall times, long tasks, counters, renderer strings beyond the fingerprint) goes there and nowhere
 * else; the required keys stay exactly 1028's. Bounds here: a plain object, at most `MAX_DIAGNOSTICS_BYTES`
 * of JSON each. Until 1028 lands the amendment its reader refuses a receipt that carries `diagnostics`: the
 * harness can then write receipts without it (`withoutDiagnostics`).
 *
 * NO GPU FORM. A studio filter (Median, Dust & Scratches, Surface Blur) has no GPU form: its case records
 * `plannedGpuBytes: 0`, and a failure of it is recordable (crash, timeout, out-of-memory meaning the CPU
 * working set) without being attributed to GPU memory. The one outcome refused for it is `context-lost`,
 * which can only come from a GPU context it never had (stricter than 1028).
 *
 * Nothing the qualifier would refuse goes in here. The kernel ladder's diagnostics (outcomes per size, wall
 * times, RSS peaks, strips, the bisection summary) live in a SEPARATE document, `ph.filter-stress-ladder/1`
 * (`filter-stress-ladder-record.ts`), which the qualifier never reads; both carry the same fingerprint.
 *
 * FINGERPRINT. `{ renderer, gpuVendor, driver, browserBuild, deviceMemory, hardwareConcurrency, os }`. The
 * qualifier compares it field for field with the profile's and with the one the app observes at startup, so
 * the harness and the app must FORMAT the text fields the same way. `fingerprintFromObservation` is that
 * formatter (`browserBuild` = `Chrome <UA-CH full version>`, `os` = `<UA-CH platform> <UA-CH platformVersion>`,
 * `driver` = the ANGLE backend and driver part of the renderer string); the app-side reader must use it too
 * (handoff to whoever wires `setFilterBudgetProfile`). `fingerprintKey` hashes it for grouping:
 * `groupByFingerprint` never mixes the owner's laptop with a GPU box.
 *
 * Pure apart from `node:crypto`. Never throws on any input; validated output is deep-frozen.
 */
import { createHash } from 'node:crypto';

import { classifyWebGLRenderer } from '../../src/engine/verification/webgl-renderer-record';
import { deepFreeze, readPlainData } from '../../src/engine/verification/gpu-qualification-receipt';
import { stressErrorReason, type StressOutcome as LadderOutcome } from './filter-stress-ladder';

export const STRESS_RECEIPT_SCHEMA = 'ph.filter-stress-receipt/1';
/** PEWORK-1028's `MIN_REPETITIONS`: a passing case is evidence only when repeated at least this often. */
export const MIN_REPETITIONS = 3;

/** The optional extra-measurement key, at the receipt level and per case (1028 amendment). */
export const DIAGNOSTICS_KEY = 'diagnostics';
export const MAX_DIAGNOSTICS_BYTES = 64 * 1024;
/** Mirrors 1028's `exactKeys(plain, [...])` of `readFilterStressReceipt` (required keys). */
export const STRESS_RECEIPT_KEYS = Object.freeze(['schema', 'runId', 'gitSha', 'fingerprint', 'cases'] as const);
/** Mirrors 1028's `CASE_KEYS`. */
export const STRESS_CASE_KEYS = Object.freeze([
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
] as const);
/** Mirrors 1028's `FINGERPRINT_TEXT` plus its two numeric fields. */
export const FINGERPRINT_TEXT_KEYS = Object.freeze(['renderer', 'gpuVendor', 'driver', 'browserBuild', 'os'] as const);
export const FINGERPRINT_KEYS = Object.freeze([
  ...FINGERPRINT_TEXT_KEYS,
  'deviceMemory',
  'hardwareConcurrency',
] as const);
export const STRESS_PHASES = Object.freeze(['preview', 'apply', 'undo', 'redo'] as const);
export const STRESS_RECEIPT_OUTCOMES = Object.freeze([
  'pass',
  'crash',
  'context-lost',
  'out-of-memory',
  'timeout',
  'refused',
] as const);

export type FilterHardwareFingerprint = Readonly<{
  renderer: string;
  gpuVendor: string;
  driver: string;
  browserBuild: string;
  deviceMemory: number;
  hardwareConcurrency: number;
  os: string;
}>;
export type StressPhase = (typeof STRESS_PHASES)[number];
export type StressReceiptOutcome = (typeof STRESS_RECEIPT_OUTCOMES)[number];
export type FilterStressCase = Readonly<{
  id: string;
  type: string;
  version: 1 | 2;
  params: Readonly<Record<string, number>>;
  width: number;
  height: number;
  hasSelection: boolean;
  stackLength: number;
  phase: StressPhase;
  outcome: StressReceiptOutcome;
  repetitions: number;
  /** Median of the `filter` processor call's own time over the repetitions; null when not timed. */
  processorMs: number | null;
  /** `planFilterPeak` (PEWORK-1028) of this request, as the harness computed it in the same build. */
  plannedGpuBytes: number;
  plannedCpuBytes: number;
  diagnostics?: StressDiagnostics;
}>;
/** Plain bounded JSON the qualification rules ignore. */
export type StressDiagnostics = Readonly<Record<string, unknown>>;
export type FilterStressReceipt = Readonly<{
  schema: typeof STRESS_RECEIPT_SCHEMA;
  runId: string;
  gitSha: string;
  fingerprint: FilterHardwareFingerprint;
  cases: readonly FilterStressCase[];
  diagnostics?: StressDiagnostics;
}>;

type Rec = Record<string, unknown>;
const GIT_SHA = /^[0-9a-f]{40}$/;
const PLACEHOLDER = /^(unknown|n\/a|na|none|null|undefined|unspecified|tbd|todo|-+|\?+)$/i;
const FILTER_TYPE = /^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9-]*)+$/;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && v === v.trim();
const isCount = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
const isMs = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 3_600_000;

function exactKeys(value: Rec, keys: readonly string[], optional: readonly string[] = []): string | undefined {
  for (const key of Object.keys(value)) if (!keys.includes(key) && !optional.includes(key)) return `unknown key ${key}`;
  for (const key of keys) if (!(key in value)) return `missing ${key}`;
  return undefined;
}

/** A well-formed fingerprint of a HARDWARE renderer, or why not. Mirrors 1028's `readFingerprint`, plus the hardware rule. */
export function readFingerprint(value: unknown, label = 'fingerprint'): FilterHardwareFingerprint | string {
  if (!isRec(value)) return `${label} must be an object`;
  const bad = exactKeys(value, FINGERPRINT_KEYS);
  if (bad) return `${label}: ${bad}`;
  for (const key of FINGERPRINT_TEXT_KEYS) {
    const field = value[key];
    if (!isText(field)) return `${label}.${key} must be a non-empty trimmed string`;
    if (PLACEHOLDER.test(field)) return `${label}.${key} is a placeholder, not identified hardware`;
  }
  const memory = value.deviceMemory;
  if (typeof memory !== 'number' || !(memory > 0) || memory > 1024)
    return `${label}.deviceMemory must be a positive number of GiB`;
  if (!isCount(value.hardwareConcurrency, 1) || value.hardwareConcurrency > 4096)
    return `${label}.hardwareConcurrency must be a positive integer`;
  const record = classifyWebGLRenderer({
    available: true,
    unmasked: true,
    vendor: value.gpuVendor,
    renderer: value.renderer,
  });
  if (record.kind !== 'hardware')
    return `${label}.renderer classifies as ${record.kind} (${record.basis}), not hardware`;
  return value as unknown as FilterHardwareFingerprint;
}

/** Absent, or a plain object of at most `MAX_DIAGNOSTICS_BYTES` of JSON (the whole receipt is already plain data). */
function readDiagnostics(value: Rec, where: string): string | undefined {
  if (!(DIAGNOSTICS_KEY in value)) return undefined;
  const diagnostics = value[DIAGNOSTICS_KEY];
  if (!isRec(diagnostics)) return `${where}.diagnostics must be an object`;
  if (JSON.stringify(diagnostics).length > MAX_DIAGNOSTICS_BYTES)
    return `${where}.diagnostics is over ${MAX_DIAGNOSTICS_BYTES} bytes of JSON`;
  return undefined;
}

function readCase(value: unknown, where: string): FilterStressCase | string {
  if (!isRec(value)) return `${where} must be an object`;
  const bad = exactKeys(value, STRESS_CASE_KEYS, [DIAGNOSTICS_KEY]);
  if (bad) return `${where}: ${bad}`;
  if (!isText(value.id)) return `${where}.id must be a non-empty trimmed string`;
  if (typeof value.type !== 'string' || !FILTER_TYPE.test(value.type)) return `${where}.type is not a filter type`;
  if (value.version !== 1 && value.version !== 2) return `${where}.version must be 1 or 2`;
  if (!isRec(value.params)) return `${where}.params must be an object`;
  for (const [key, param] of Object.entries(value.params))
    if (typeof param !== 'number' || !Number.isFinite(param)) return `${where}.params.${key} must be a finite number`;
  for (const key of ['width', 'height', 'stackLength', 'repetitions'] as const)
    if (!isCount(value[key], 1)) return `${where}.${key} must be a positive safe integer`;
  if (typeof value.hasSelection !== 'boolean') return `${where}.hasSelection must be a boolean`;
  if (typeof value.phase !== 'string' || !(STRESS_PHASES as readonly string[]).includes(value.phase))
    return `${where}.phase is not a known phase`;
  if (typeof value.outcome !== 'string' || !(STRESS_RECEIPT_OUTCOMES as readonly string[]).includes(value.outcome))
    return `${where}.outcome is not a known outcome`;
  if (value.processorMs !== null && !isMs(value.processorMs))
    return `${where}.processorMs must be null or a positive time`;
  if (value.outcome === 'pass' && value.processorMs === null) return `${where} passed but has no processor time`;
  if (!isCount(value.plannedGpuBytes, 0) || !isCount(value.plannedCpuBytes, 0))
    return `${where}.plannedGpuBytes and plannedCpuBytes must be non-negative safe integers`;
  if (value.plannedGpuBytes === 0 && value.outcome === 'context-lost')
    return `${where} has no GPU form (plannedGpuBytes 0) and cannot lose a GPU context`;
  const diagnostics = readDiagnostics(value, where);
  if (diagnostics) return diagnostics;
  return value as unknown as FilterStressCase;
}

export type StressReceiptValidation =
  Readonly<{ ok: true; receipt: FilterStressReceipt }> | Readonly<{ ok: false; reason: string }>;

/** A well-formed receipt (deep-frozen copy), or the first reason it is not one. Never throws. */
export function validateStressReceipt(value: unknown): StressReceiptValidation {
  // 1028's plainCopy bounds (MAX_DEPTH 8, MAX_NODES 200000, MAX_ARRAY 10000, MAX_TEXT 512; no -0, no
  // non-finite number), so this mirror refuses exactly what 1028's reader refuses as not plain.
  const read = readPlainData(value, { maxDepth: 8, maxNodes: 200_000, maxArray: 10_000, maxString: 512 });
  if (!read.ok) return { ok: false, reason: `the receipt is not plain data: ${read.path}: ${read.message}` };
  const plain = read.value;
  if (!isRec(plain)) return { ok: false, reason: 'the receipt must be an object' };
  const fail = (reason: string): StressReceiptValidation => ({ ok: false, reason });
  const bad = exactKeys(plain, STRESS_RECEIPT_KEYS, [DIAGNOSTICS_KEY]);
  if (bad) return fail(bad);
  const diagnostics = readDiagnostics(plain, 'receipt');
  if (diagnostics) return fail(diagnostics);
  if (plain.schema !== STRESS_RECEIPT_SCHEMA) return fail(`schema must be ${STRESS_RECEIPT_SCHEMA}`);
  if (!isText(plain.runId)) return fail('runId must be a non-empty trimmed string');
  if (typeof plain.gitSha !== 'string' || !GIT_SHA.test(plain.gitSha))
    return fail('gitSha must be 40 lowercase hex digits');
  const fingerprint = readFingerprint(plain.fingerprint);
  if (typeof fingerprint === 'string') return fail(fingerprint);
  const cases = plain.cases;
  if (!Array.isArray(cases) || cases.length < 1) return fail('cases must list at least one case');
  const ids = new Set<string>();
  for (let i = 0; i < cases.length; i += 1) {
    const c = readCase(cases[i], `cases[${i}]`);
    if (typeof c === 'string') return fail(c);
    if (ids.has(c.id)) return fail(`cases[${i}].id repeats ${c.id}`);
    ids.add(c.id);
  }
  return { ok: true, receipt: deepFreeze(plain) as unknown as FilterStressReceipt };
}

/** A copy without any `diagnostics` (receipt and cases): what 1028's reader accepts before its amendment lands. */
export function withoutDiagnostics(receipt: FilterStressReceipt): FilterStressReceipt {
  const { diagnostics: _receiptDiagnostics, ...rest } = receipt;
  return {
    ...rest,
    cases: receipt.cases.map(({ diagnostics: _caseDiagnostics, ...c }) => c),
  };
}

/** Whether a validated receipt's passing cases are evidence (each repeated at least `MIN_REPETITIONS` times). */
export function passingCasesAreEvidence(receipt: FilterStressReceipt): boolean {
  const passing = receipt.cases.filter((c) => c.outcome === 'pass');
  return passing.length > 0 && passing.every((c) => c.repetitions >= MIN_REPETITIONS);
}

/** Serialize after validating (two-space JSON, trailing newline). Throws when invalid. */
export function serializeStressReceipt(receipt: unknown): string {
  const checked = validateStressReceipt(receipt);
  if (!checked.ok) throw new Error(`invalid stress receipt: ${checked.reason}`);
  return `${JSON.stringify(checked.receipt, null, 2)}\n`;
}

// --------------------------------------------------------------------------------------------------
// The fingerprint: one formatter for the harness and (handoff) the app.

export type FingerprintObservation = Readonly<{
  /** `UNMASKED_VENDOR_WEBGL` / `UNMASKED_RENDERER_WEBGL` (the debug extension must have been available). */
  gpuVendor: unknown;
  renderer: unknown;
  unmasked: unknown;
  /** `navigator.userAgentData.getHighEntropyValues(['fullVersionList', 'platformVersion'])`: Chrome's full version. */
  browserFullVersion: unknown;
  /** `navigator.userAgentData.platform` and the high-entropy `platformVersion`. */
  platform: unknown;
  platformVersion: unknown;
  deviceMemory: unknown;
  hardwareConcurrency: unknown;
}>;

/**
 * The fingerprint of what a page observed, formatted the one agreed way, or why it cannot be one (a masked,
 * software or virtual renderer, a missing UA-CH value, a missing `deviceMemory`). Never throws.
 */
export function fingerprintFromObservation(o: FingerprintObservation): FilterHardwareFingerprint | string {
  const source = (isRec(o) ? o : {}) as Partial<FingerprintObservation>;
  const record = classifyWebGLRenderer({
    available: true,
    unmasked: source.unmasked,
    vendor: source.gpuVendor,
    renderer: source.renderer,
  });
  if (record.kind !== 'hardware') return `the renderer is ${record.kind} (${record.basis}), not a hardware GPU`;
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const version = text(source.browserFullVersion);
  if (!/^\d+(?:\.\d+){1,3}$/.test(version)) return 'no Chrome full version (UA-CH fullVersionList)';
  const platform = text(source.platform);
  const platformVersion = text(source.platformVersion);
  if (platform === '' || platformVersion === '') return 'no UA-CH platform and platformVersion';
  const driver = [record.angleBackend, record.driver].filter((part) => part !== null && part !== '').join(' ');
  return readFingerprint({
    renderer: record.renderer,
    gpuVendor: record.vendor,
    driver: driver === '' ? 'native' : driver,
    browserBuild: `Chrome ${version}`,
    deviceMemory: source.deviceMemory,
    hardwareConcurrency: source.hardwareConcurrency,
    os: `${platform} ${platformVersion}`,
  });
}

/** SHA-256 (hex) of the fingerprint's fields in their fixed order: the grouping key. */
export function fingerprintKey(fingerprint: FilterHardwareFingerprint): string {
  const fields = FINGERPRINT_KEYS.map((key) => [key, fingerprint[key]]);
  return createHash('sha256').update(JSON.stringify(fields), 'utf8').digest('hex');
}

/**
 * Groups documents that carry a `fingerprint` by `fingerprintKey`. With `single`, refuses when they come
 * from more than one machine: the laptop's and a GPU box's numbers never mix.
 */
export function groupByFingerprint<T extends Readonly<{ fingerprint: FilterHardwareFingerprint }>>(
  documents: readonly T[],
  options: { single?: boolean } = {}
): Readonly<{ ok: true; groups: ReadonlyMap<string, readonly T[]> }> | Readonly<{ ok: false; reason: string }> {
  const groups = new Map<string, T[]>();
  for (const doc of documents) {
    const key = fingerprintKey(doc.fingerprint);
    const list = groups.get(key) ?? [];
    list.push(doc);
    groups.set(key, list);
  }
  if (options.single && groups.size > 1)
    return { ok: false, reason: `the documents come from ${groups.size} different machines; their numbers do not mix` };
  return { ok: true, groups };
}

/**
 * The qualifier outcome of a ladder outcome, given the error text: `completed` is `pass`; a refusal whose
 * reason (`stressErrorReason`: the typed 1027 reason, or GL_OUT_OF_MEMORY 0x505) is GPU memory is
 * `out-of-memory`, other refusals `refused`; an RSS breach (`over-ceiling`) is
 * `out-of-memory` (the harness stopped a run that was exhausting the machine); `error` has NO qualifier outcome
 * (null): an unexplained exception is a harness defect, not evidence about the hardware.
 */
export function receiptOutcome(outcome: LadderOutcome, error: string | null = null): StressReceiptOutcome | null {
  switch (outcome) {
    case 'completed':
      return 'pass';
    case 'crashed':
      return 'crash';
    case 'context-lost':
      return 'context-lost';
    case 'timeout':
      return 'timeout';
    case 'over-ceiling':
      return 'out-of-memory';
    case 'refused':
      return stressErrorReason(error ?? '') === 'out-of-memory' ? 'out-of-memory' : 'refused';
    default:
      return null;
  }
}
