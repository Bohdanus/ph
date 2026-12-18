/**
 * The filter GPU qualification RECEIPT (PEWORK-1029, audit B3): schema `ph.gpu-qualification-receipt/1`,
 * a strict fail-closed validator, a verifier against the current code, a bounded parser and a canonical
 * serializer. Modelled on `src/engine/memory/decoder-measurement-receipt.ts` (snapshot, then validate the
 * snapshot; collect every error; bounded intake) and `summary.ts` (pure builder, caller-supplied time).
 *
 * WHAT A RECEIPT SAYS. "At git commit C (tree T, a clean worktree), whose filter GPU file set hashes to D,
 * `npm run qualify:filters:local` ran the qualification specs on machine M with WebGL2 renderer R in
 * browser B, and every spec passed: none failed, none was flaky, none was skipped, and the run had no
 * top-level error." It is VALID only when that is literally what it contains:
 *   - the renderer is HARDWARE, recomputed here from the stored vendor and renderer strings with
 *     `classifyWebGLRenderer` (a stored `kind: 'hardware'` beside a SwiftShader string is refused);
 *   - `failed`, `flaky`, `skipped` and `runErrors` are all zero, every spec ran at least one test, and the
 *     totals are the sums of the specs;
 *   - `git.clean` is true.
 * `verifyQualificationReceipt` adds the two facts a receipt cannot know about itself: its surface digest
 * equals the CURRENT one, and every required spec appears. Staleness is decided by that digest, never by
 * age: a receipt stays good while the filter GPU file set is byte-identical, and is stale after any change.
 *
 * WHERE. `qualification/filters/<surfaceDigest>.<machineLabel>.json`, committed by a HUMAN after a local
 * run (several machines may each have one for the same digest). The writer only writes the file and prints
 * the `git add` line.
 *
 * TRUST MODEL. An honest-machine convenience (as `scripts/lib/publication-batch.mjs` says of itself), not a
 * security boundary. There is no signature: anyone can hand-write a valid file. Provenance is the human
 * commit plus `resultsDigest`, the SHA-256 of the exact Playwright JSON report the receipt was built from.
 */
import { classifyWebGLRenderer } from './webgl-renderer-record.ts';
import { machineLabel, type RunTotals, type SpecTotals } from './filter-qualification.ts';

export const QUALIFICATION_RECEIPT_SCHEMA = 'ph.gpu-qualification-receipt/1';
export const QUALIFICATION_SUITE = 'filters';

export type QualificationReceipt = Readonly<{
  schema: typeof QUALIFICATION_RECEIPT_SCHEMA;
  suite: typeof QUALIFICATION_SUITE;
  surfaceDigest: string;
  git: Readonly<{ commit: string; tree: string; clean: true }>;
  /** When the run started, ISO 8601 UTC. Informational only: nothing expires by age. */
  ranAt: string;
  machine: Readonly<{ label: string; os: string; arch: string; cpu: string; logicalCpus: number; memGiB: number }>;
  gpu: Readonly<{
    kind: 'hardware';
    vendor: string;
    renderer: string;
    unmasked: true;
    angleBackend: string | null;
    driver: string | null;
    maxTextureSize: number;
  }>;
  browser: Readonly<{ product: string; version: string; userAgent: string; headless: boolean }>;
  command: string;
  specs: readonly SpecTotals[];
  totals: RunTotals;
  runErrors: number;
  resultsDigest: string;
}>;

export type QualificationErrorCode =
  | 'not-plain'
  | 'json'
  | 'bad-limit'
  | 'type'
  | 'too-large'
  | 'not-object'
  | 'schema'
  | 'unknown-key'
  | 'missing'
  | 'format'
  | 'range'
  | 'order'
  | 'inconsistent'
  | 'not-hardware'
  | 'not-clean-run'
  | 'dirty-tree'
  | 'stale-digest'
  | 'missing-spec'
  | 'bad-expectation';

export type QualificationError = Readonly<{ path: string; code: QualificationErrorCode; message: string }>;

export type QualificationValidation =
  | Readonly<{ ok: true; receipt: QualificationReceipt }>
  | Readonly<{ ok: false; errors: readonly QualificationError[] }>;

/** A qualification receipt is a few KiB; this bound leaves a wide margin and refuses before `JSON.parse`. */
export const MAX_QUALIFICATION_RECEIPT_BYTES = 256 * 1024;
const MAX_TEXT = 512;
const MAX_SPECS = 64;
const MAX_COUNT = 1_000_000;
const MAX_DEPTH = 6;
const MAX_NODES = 10_000;
const MAX_ERRORS = 50;
const MAX_ERROR_TEXT = 200;

const HEX64 = /^[0-9a-f]{64}$/;
const GIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SPEC_FILE = /^e2e\/[A-Za-z0-9._/-]{1,250}$/;

// --------------------------------------------------------------------------------------------------
// Snapshot: a plain-data copy, read once (the decoder receipt's discipline, with stated limits).

const clip = (value: string): string => {
  if (value.length <= MAX_ERROR_TEXT) return value;
  const last = value.charCodeAt(MAX_ERROR_TEXT - 1);
  return `${value.slice(0, last >= 0xd800 && last <= 0xdbff ? MAX_ERROR_TEXT - 1 : MAX_ERROR_TEXT)}...`;
};

class SnapshotError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(message);
    this.path = path;
  }
}

export type PlainDataLimits = Readonly<{
  maxDepth: number;
  maxNodes: number;
  maxArray: number;
  /** The longest string accepted anywhere in the value (UTF-16 code units); unbounded when absent. */
  maxString?: number;
}>;

function snapshot(
  value: unknown,
  path: string,
  depth: number,
  budget: { nodes: number },
  limits: PlainDataLimits
): unknown {
  budget.nodes += 1;
  if (budget.nodes > limits.maxNodes) throw new SnapshotError(path, 'too many values');
  if (depth > limits.maxDepth) throw new SnapshotError(path, 'nested too deeply');
  const type = typeof value;
  if (value === null || type === 'boolean') return value;
  if (type === 'string') {
    if (limits.maxString !== undefined && (value as string).length > limits.maxString)
      throw new SnapshotError(path, `a string longer than ${limits.maxString}`);
    return value;
  }
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new SnapshotError(path, 'a non-finite number');
    if (Object.is(value, -0)) throw new SnapshotError(path, 'negative zero');
    return value;
  }
  if (type === 'undefined') throw new SnapshotError(path, 'undefined is not receipt data');
  if (type !== 'object') throw new SnapshotError(path, `a ${type} is not receipt data`);
  if (Array.isArray(value)) {
    const length = value.length;
    if (length > limits.maxArray) throw new SnapshotError(path, `an array longer than ${limits.maxArray}`);
    const copy: unknown[] = [];
    for (let i = 0; i < length; i += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, i);
      if (descriptor === undefined) throw new SnapshotError(`${path}[${i}]`, 'a hole in an array');
      if (!('value' in descriptor)) throw new SnapshotError(`${path}[${i}]`, 'an accessor property');
      copy.push(snapshot(descriptor.value, `${path}[${i}]`, depth + 1, budget, limits));
    }
    return copy;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && Object.getPrototypeOf(proto) !== null) throw new SnapshotError(path, 'not a plain object');
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value as object)) {
    if (typeof key === 'symbol') throw new SnapshotError(path, 'a symbol key');
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!('value' in descriptor)) throw new SnapshotError(`${path}.${key}`, 'an accessor property');
    if (!descriptor.enumerable) throw new SnapshotError(`${path}.${key}`, 'a non-enumerable property');
    Object.defineProperty(copy, key, {
      value: snapshot(descriptor.value, `${path}.${key}`, depth + 1, budget, limits),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/**
 * A plain-data copy of an untrusted value, read once: only own, enumerable DATA properties (a getter or a
 * Proxy trap cannot answer twice), plain objects and hole-free arrays, bounded depth, size, array length and
 * (optionally) string length; finite numbers other than -0 only; no undefined, bigint, symbol or function. The copy has null prototypes, so `__proto__` is an ordinary key.
 * The same discipline as the decoder measurement receipt's snapshot. Never throws.
 */
export function readPlainData(
  value: unknown,
  limits: PlainDataLimits
): Readonly<{ ok: true; value: unknown }> | Readonly<{ ok: false; path: string; message: string }> {
  try {
    return { ok: true, value: snapshot(value, '$', 0, { nodes: 0 }, limits) };
  } catch (error) {
    return error instanceof SnapshotError
      ? { ok: false, path: clip(error.path), message: clip(error.message) }
      : { ok: false, path: '$', message: 'the value could not be read safely' };
  }
}

/** Freezes a plain-data value and everything in it. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

// --------------------------------------------------------------------------------------------------
// Validation.

type Err = (path: string, code: QualificationErrorCode, message: string) => void;
type Rec = Record<string, unknown>;
const isRecord = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

function keys(value: unknown, path: string, allowed: readonly string[], err: Err): value is Rec {
  if (!isRecord(value)) {
    err(path, 'not-object', 'expected an object');
    return false;
  }
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) err(`${path}.${key}`, 'unknown-key', `unknown key ${JSON.stringify(key)}`);
  for (const key of allowed) if (!(key in value)) err(`${path}.${key}`, 'missing', 'required');
  return true;
}

function checkText(value: unknown, path: string, err: Err, pattern?: RegExp, what = 'a non-empty string'): boolean {
  if (typeof value !== 'string' || value.trim() === '' || value !== value.trim() || value.length > MAX_TEXT) {
    err(path, 'type', `expected ${what} of at most ${MAX_TEXT} characters, without surrounding space`);
    return false;
  }
  if (pattern && !pattern.test(value)) {
    err(path, 'format', `expected ${what}`);
    return false;
  }
  return true;
}

function count(value: unknown, path: string, err: Err, min = 0, max = MAX_COUNT): boolean {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    err(path, 'type', 'expected an integer');
    return false;
  }
  if (value < min || value > max) {
    err(path, 'range', `expected an integer from ${min} to ${max}`);
    return false;
  }
  return true;
}

const TOP_KEYS = [
  'schema',
  'suite',
  'surfaceDigest',
  'git',
  'ranAt',
  'machine',
  'gpu',
  'browser',
  'command',
  'specs',
  'totals',
  'runErrors',
  'resultsDigest',
] as const;
const COUNT_KEYS = ['passed', 'failed', 'skipped', 'flaky'] as const;

/**
 * Validate an untrusted value as a receipt. Never throws, never hangs. Reads a plain-data snapshot first,
 * validates that, and returns it deep-frozen, so a validated receipt cannot change afterwards.
 */
export function validateQualificationReceipt(input: unknown): QualificationValidation {
  const read = readPlainData(input, { maxDepth: MAX_DEPTH, maxNodes: MAX_NODES, maxArray: MAX_SPECS });
  if (!read.ok) return { ok: false, errors: [{ path: read.path, code: 'not-plain', message: read.message }] };
  const copy = read.value;
  const errors: QualificationError[] = [];
  const err: Err = (path, code, message) => {
    if (errors.length < MAX_ERRORS) errors.push({ path: clip(path), code, message: clip(message) });
  };
  if (!keys(copy, '$', TOP_KEYS, err)) return { ok: false, errors };
  const r = copy;

  if (r.schema !== QUALIFICATION_RECEIPT_SCHEMA)
    err('$.schema', 'schema', `expected ${JSON.stringify(QUALIFICATION_RECEIPT_SCHEMA)}`);
  if (r.suite !== QUALIFICATION_SUITE) err('$.suite', 'schema', `expected ${JSON.stringify(QUALIFICATION_SUITE)}`);
  checkText(r.surfaceDigest, '$.surfaceDigest', err, HEX64, 'a lower-case SHA-256 hex digest');
  checkText(r.resultsDigest, '$.resultsDigest', err, HEX64, 'a lower-case SHA-256 hex digest');
  if (
    checkText(r.ranAt, '$.ranAt', err, ISO_UTC, 'an ISO 8601 UTC time') &&
    !Number.isFinite(Date.parse(r.ranAt as string))
  )
    err('$.ranAt', 'format', 'not a real time');
  checkText(r.command, '$.command', err);

  if (keys(r.git, '$.git', ['commit', 'tree', 'clean'], err)) {
    checkText(r.git.commit, '$.git.commit', err, GIT_OID, 'a full git object id');
    checkText(r.git.tree, '$.git.tree', err, GIT_OID, 'a full git object id');
    if (r.git.clean !== true) err('$.git.clean', 'dirty-tree', 'the run must have been from a clean worktree');
  }

  if (keys(r.machine, '$.machine', ['label', 'os', 'arch', 'cpu', 'logicalCpus', 'memGiB'], err)) {
    const m = r.machine;
    if (machineLabel(m.label) === null)
      err(
        '$.machine.label',
        'format',
        'expected lower-case letters, digits and dashes, 1 to 40, not starting with a dash'
      );
    checkText(m.os, '$.machine.os', err);
    checkText(m.arch, '$.machine.arch', err);
    checkText(m.cpu, '$.machine.cpu', err);
    count(m.logicalCpus, '$.machine.logicalCpus', err, 1, 4096);
    if (typeof m.memGiB !== 'number' || !Number.isFinite(m.memGiB) || m.memGiB <= 0 || m.memGiB > 65_536)
      err('$.machine.memGiB', 'range', 'expected a positive number of GiB');
  }

  validateGpu(r.gpu, err);

  if (keys(r.browser, '$.browser', ['product', 'version', 'userAgent', 'headless'], err)) {
    checkText(r.browser.product, '$.browser.product', err);
    checkText(r.browser.version, '$.browser.version', err, /^[0-9]+(?:\.[0-9]+){0,3}$/, 'a dotted numeric version');
    checkText(r.browser.userAgent, '$.browser.userAgent', err);
    if (typeof r.browser.headless !== 'boolean') err('$.browser.headless', 'type', 'expected a boolean');
  }

  const sums = { passed: 0, failed: 0, skipped: 0, flaky: 0 };
  let specsOk = false;
  if (!Array.isArray(r.specs)) err('$.specs', 'type', 'expected an array');
  else if (r.specs.length === 0) err('$.specs', 'range', 'a receipt names at least one spec');
  else {
    specsOk = true;
    let previous: string | null = null;
    r.specs.forEach((spec, i) => {
      const path = `$.specs[${i}]`;
      if (!keys(spec, path, ['file', ...COUNT_KEYS], err)) return void (specsOk = false);
      if (!checkText(spec.file, `${path}.file`, err, SPEC_FILE, 'a repository path under e2e/')) specsOk = false;
      else if (
        String(spec.file)
          .split('/')
          .some((part) => part === '' || part === '.' || part === '..')
      ) {
        err(`${path}.file`, 'format', 'a plain path with no empty, . or .. segment');
        specsOk = false;
      } else {
        if (previous !== null && !(previous < (spec.file as string)))
          err(`${path}.file`, 'order', 'specs are sorted by file, each once');
        previous = spec.file as string;
      }
      let ran = 0;
      for (const key of COUNT_KEYS) {
        if (!count(spec[key], `${path}.${key}`, err)) specsOk = false;
        else {
          sums[key] += spec[key] as number;
          ran += spec[key] as number;
        }
      }
      if (ran === 0) err(path, 'not-clean-run', 'a spec that ran no test proves nothing');
      if ((spec.failed as number) > 0 || (spec.flaky as number) > 0 || (spec.skipped as number) > 0)
        err(path, 'not-clean-run', 'every test of every spec must pass: no failed, flaky or skipped test');
    });
  }

  if (keys(r.totals, '$.totals', COUNT_KEYS, err)) {
    for (const key of COUNT_KEYS) {
      if (!count(r.totals[key], `$.totals.${key}`, err)) continue;
      if (specsOk && r.totals[key] !== sums[key])
        err(`$.totals.${key}`, 'inconsistent', `the total is not the sum of the specs (${sums[key]})`);
    }
    if (r.totals.failed !== 0 || r.totals.flaky !== 0 || r.totals.skipped !== 0)
      err('$.totals', 'not-clean-run', 'a qualification has zero failed, flaky and skipped tests');
  }
  if (count(r.runErrors, '$.runErrors', err) && r.runErrors !== 0)
    err('$.runErrors', 'not-clean-run', 'the run reported a top-level error');

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, receipt: deepFreeze(copy) as unknown as QualificationReceipt };
}

function validateGpu(gpu: unknown, err: Err): void {
  const allowed = ['kind', 'vendor', 'renderer', 'unmasked', 'angleBackend', 'driver', 'maxTextureSize'];
  if (!keys(gpu, '$.gpu', allowed, err)) return;
  const vendorOk = checkText(gpu.vendor, '$.gpu.vendor', err);
  const rendererOk = checkText(gpu.renderer, '$.gpu.renderer', err);
  if (typeof gpu.unmasked !== 'boolean') err('$.gpu.unmasked', 'type', 'expected a boolean');
  count(gpu.maxTextureSize, '$.gpu.maxTextureSize', err, 1, 65_536);
  if (!vendorOk || !rendererOk) return;
  // Recompute; never believe the stored class.
  const record = classifyWebGLRenderer({
    available: true,
    vendor: gpu.vendor,
    renderer: gpu.renderer,
    unmasked: gpu.unmasked,
    maxTextureSize: gpu.maxTextureSize,
  });
  if (record.kind !== 'hardware')
    err('$.gpu', 'not-hardware', `the renderer classifies as ${record.kind} (${record.basis}), not hardware`);
  if (gpu.kind !== 'hardware') err('$.gpu.kind', 'not-hardware', `the receipt itself says ${String(gpu.kind)}`);
  if (gpu.kind !== record.kind) err('$.gpu.kind', 'inconsistent', `the renderer classifies as ${record.kind}`);
  if (gpu.angleBackend !== record.angleBackend)
    err('$.gpu.angleBackend', 'inconsistent', `the renderer names ${String(record.angleBackend)}`);
  if (gpu.driver !== record.driver)
    err('$.gpu.driver', 'inconsistent', `the renderer names ${JSON.stringify(record.driver)}`);
}

export type QualificationExpectation = Readonly<{ surfaceDigest: string; requiredSpecs: readonly string[] }>;

/**
 * Validate, then check the receipt against the CURRENT code: its surface digest must equal
 * `expected.surfaceDigest`, and each of `expected.requiredSpecs` must appear. Never throws.
 */
export function verifyQualificationReceipt(
  input: unknown,
  expected: QualificationExpectation
): QualificationValidation {
  const digest = expected?.surfaceDigest;
  const required = expected?.requiredSpecs;
  if (typeof digest !== 'string' || !HEX64.test(digest) || !Array.isArray(required) || required.length === 0)
    return {
      ok: false,
      errors: [{ path: '$', code: 'bad-expectation', message: 'a digest and a spec list are required' }],
    };
  const checked = validateQualificationReceipt(input);
  const errors: QualificationError[] = checked.ok ? [] : [...checked.errors];
  const value = checked.ok ? checked.receipt : null;
  // Even an invalid receipt is told whether it is stale, when its digest can be read.
  const stated = value?.surfaceDigest ?? (isRecord(input) ? safeRead(input, 'surfaceDigest') : undefined);
  if (stated !== digest)
    errors.push({
      path: '$.surfaceDigest',
      code: 'stale-digest',
      message: 'the filter GPU file set changed since this run',
    });
  if (value) {
    const files = new Set(value.specs.map((spec) => spec.file));
    for (const spec of required)
      if (!files.has(spec))
        errors.push({ path: '$.specs', code: 'missing-spec', message: clip(`${spec} did not run`) });
  }
  return errors.length > 0 ? { ok: false, errors: errors.slice(0, MAX_ERRORS) } : checked;
}

function safeRead(record: object, key: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined; // a Proxy trap may throw; the receipt is already refused as not plain
  }
}

// --------------------------------------------------------------------------------------------------
// Text in and out.

/** Parse untrusted text with a stated byte bound, refusing before `JSON.parse`. Never throws. */
export function parseQualificationReceipt(
  text: unknown,
  maxBytes: number = MAX_QUALIFICATION_RECEIPT_BYTES
): QualificationValidation {
  const refuse = (code: QualificationErrorCode, message: string): QualificationValidation => ({
    ok: false,
    errors: [{ path: '$', code, message }],
  });
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_QUALIFICATION_RECEIPT_BYTES)
    return refuse('bad-limit', `maxBytes must be an integer from 1 to ${MAX_QUALIFICATION_RECEIPT_BYTES}`);
  if (typeof text !== 'string') return refuse('type', `receipt text must be a string, got ${typeof text}`);
  // Every UTF-16 unit is at least one UTF-8 byte, so a longer string is refused without being encoded.
  if (text.length > maxBytes || new TextEncoder().encode(text).length > maxBytes)
    return refuse('too-large', `receipt text is longer than ${maxBytes} bytes`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return refuse('json', clip(error instanceof Error ? error.message : 'not JSON'));
  }
  return validateQualificationReceipt(value);
}

function canonical(value: unknown, indent: string): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return `[\n${value.map((v) => `${indent}  ${canonical(v, `${indent}  `)}`).join(',\n')}\n${indent}]`;
  }
  if (isRecord(value)) {
    const sorted = Object.keys(value).sort();
    if (sorted.length === 0) return '{}';
    return `{\n${sorted.map((k) => `${indent}  ${JSON.stringify(k)}: ${canonical(value[k], `${indent}  `)}`).join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(value);
}

/** Validate, then serialize canonically (sorted keys, two-space indent, trailing newline). Throws when invalid. */
export function serializeQualificationReceipt(receipt: unknown): string {
  const checked = validateQualificationReceipt(receipt);
  if (!checked.ok)
    throw new Error(`invalid qualification receipt: ${checked.errors.map((e) => `${e.path} ${e.code}`).join('; ')}`);
  return `${canonical(checked.receipt, '')}\n`;
}

// --------------------------------------------------------------------------------------------------
// File names.

/** The directory receipts are committed under, relative to the repository root. */
export const QUALIFICATION_RECEIPT_DIR = 'qualification/filters';

/** `<digest>.<label>.json`, or null when either part is malformed. */
export function qualificationReceiptFileName(surfaceDigest: string, label: string): string | null {
  return HEX64.test(surfaceDigest) && machineLabel(label) !== null ? `${surfaceDigest}.${label}.json` : null;
}

/** The digest and label a receipt file name states, or null when the name is not one this module writes. */
export function parseQualificationReceiptFileName(
  name: unknown
): Readonly<{ surfaceDigest: string; label: string }> | null {
  if (typeof name !== 'string' || name.length > 200) return null;
  const match = /^([0-9a-f]{64})\.([a-z0-9][a-z0-9-]{0,39})\.json$/.exec(name);
  return match ? Object.freeze({ surfaceDigest: match[1]!, label: match[2]! }) : null;
}

// --------------------------------------------------------------------------------------------------
// Building a receipt from a run.

/** What the renderer probe records, as JSON, in its `FILTER_QUALIFY_PROBE_ANNOTATION` annotation. */
export type ProbeRecord = Readonly<{
  available: boolean;
  unmasked: boolean;
  vendor: string;
  renderer: string;
  maxTextureSize: number;
  browserVersion: string;
  userAgent: string;
  headless: boolean;
}>;

const MAX_PROBE_TEXT = 16 * 1024;

/** The probe's annotation text, read with a bound, or a reason. Never throws. */
export function parseProbeAnnotation(
  text: unknown
): Readonly<{ ok: true; probe: ProbeRecord }> | Readonly<{ ok: false; reason: string }> {
  if (typeof text !== 'string' || text.length > MAX_PROBE_TEXT) return { ok: false, reason: 'no bounded probe text' };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'the probe text is not JSON' };
  }
  if (!isRecord(value)) return { ok: false, reason: 'the probe text is not an object' };
  const p = value;
  const strings = ['vendor', 'renderer', 'browserVersion', 'userAgent'] as const;
  const booleans = ['available', 'unmasked', 'headless'] as const;
  for (const key of strings)
    if (typeof p[key] !== 'string') return { ok: false, reason: `probe ${key} is not a string` };
  for (const key of booleans)
    if (typeof p[key] !== 'boolean') return { ok: false, reason: `probe ${key} is not a boolean` };
  if (typeof p.maxTextureSize !== 'number') return { ok: false, reason: 'probe maxTextureSize is not a number' };
  return {
    ok: true,
    probe: Object.freeze({
      available: p.available as boolean,
      unmasked: p.unmasked as boolean,
      vendor: p.vendor as string,
      renderer: p.renderer as string,
      maxTextureSize: p.maxTextureSize as number,
      browserVersion: p.browserVersion as string,
      userAgent: p.userAgent as string,
      headless: p.headless as boolean,
    }),
  };
}

export type ReceiptParts = Readonly<{
  surfaceDigest: string;
  git: Readonly<{ commit: string; tree: string; clean: boolean }>;
  ranAt: string;
  machine: QualificationReceipt['machine'];
  probe: ProbeRecord;
  command: string;
  specs: readonly SpecTotals[];
  totals: RunTotals;
  runErrors: number;
  resultsDigest: string;
}>;

/**
 * Assemble a receipt from a run's parts and validate it. The GPU block is derived from the probe by
 * `classifyWebGLRenderer`, so a software, virtual, masked or absent renderer comes back as a refusal
 * (`not-hardware`), never as a receipt. Pure: the caller supplies the time and every fact.
 */
export function buildQualificationReceipt(parts: ReceiptParts): QualificationValidation {
  const record = classifyWebGLRenderer({
    available: parts.probe.available,
    vendor: parts.probe.vendor,
    renderer: parts.probe.renderer,
    unmasked: parts.probe.unmasked,
    maxTextureSize: parts.probe.maxTextureSize,
  });
  return validateQualificationReceipt({
    schema: QUALIFICATION_RECEIPT_SCHEMA,
    suite: QUALIFICATION_SUITE,
    surfaceDigest: parts.surfaceDigest,
    git: { commit: parts.git.commit, tree: parts.git.tree, clean: parts.git.clean },
    ranAt: parts.ranAt,
    machine: { ...parts.machine },
    gpu: {
      kind: record.kind,
      vendor: record.vendor,
      renderer: record.renderer,
      unmasked: record.unmasked,
      angleBackend: record.angleBackend,
      driver: record.driver,
      maxTextureSize: record.maxTextureSize,
    },
    browser: {
      product: 'chrome',
      version: parts.probe.browserVersion,
      userAgent: parts.probe.userAgent,
      headless: parts.probe.headless,
    },
    command: parts.command,
    specs: parts.specs.map((spec) => ({ ...spec })),
    totals: { ...parts.totals },
    runErrors: parts.runErrors,
    resultsDigest: parts.resultsDigest,
  });
}
