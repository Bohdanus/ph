/**
 * PEWORK-305 (ARCH-13-DEC2, M-I1b input): the measurement RECEIPT a decoder-qualification run must produce, with a
 * strict, fail-closed validator and a canonical serializer.
 *
 * WHAT IT IS. A schema (`ph.decoder-measurement-receipt/1`) and the code that decides whether a value claiming to be
 * one is acceptable: exact browser/build/backend, decoder path, the fixture (id, dimensions, encoded bytes, fingerprint,
 * the RGBA8 floor), the ordered phase boundaries, the declared metrics, the repetitions and every RAW observation, the
 * allocations that could not be observed, and provenance. Two kinds are kept apart on purpose:
 *
 *   synthetic-fixture-proof   proves a FIXTURE (its identity and floor). It carries NO observations and no environment,
 *                             and cannot claim anything about memory. A receipt that carries numbers is refused as this kind.
 *   browser-measurement       actual observations from a named browser. Every (run x phase x metric) cell is present once,
 *                             in canonical order; a cell is either a measured non-negative integer or `null` WITH a reason.
 *
 * FAIL CLOSED. Unknown is never zero: a missing cell, an `undefined`, a `NaN`, a negative, a fractional or a string value
 * is an error, and an unobservable cell must say why. Unknown keys are errors. The RGBA8 floor is recomputed here
 * (`width * height * 4`, checked) and must equal the stated one. A receipt may claim `browserPeak` only if a metric of
 * scope `process` was observed in every run and phase: a JS-heap number is not a browser's memory, and a receipt built
 * from heap numbers alone cannot say otherwise.
 *
 * WHAT IT IS NOT. It derives no multiplier, no peak and no profile (`decode-peak-plan.ts` takes a profile a human or a
 * later ticket builds FROM receipts), it measures nothing and activates nothing. It does not decide whether a receipt is
 * representative, only whether it is well formed, internally consistent and honest about what it did not see.
 */

import { rgba8Bytes, LedgerError } from './architecture-workspace-memory-ledger.ts';
import type { DecodeRequest } from './decode-peak-plan.ts';

export const RECEIPT_SCHEMA = 'ph.decoder-measurement-receipt/1';

export type ReceiptKind = 'synthetic-fixture-proof' | 'browser-measurement';
export type MetricScope = 'process' | 'js-heap' | 'gpu' | 'estimate';

export type ReceiptFixture = Readonly<{
  fixtureId: string;
  format: 'png';
  width: number;
  height: number;
  encodedBytes: number;
  rgba8FloorBytes: number;
  fingerprint: string;
}>;

export type ReceiptEnvironment = Readonly<{
  browser: Readonly<{ name: string; version: string }>;
  build: string;
  backend: string;
  decoderPath: string;
}>;

export type ReceiptPhase = Readonly<{ name: string; startMarker: string; endMarker: string }>;

export type ReceiptMetric = Readonly<{ name: string; scope: MetricScope; unit: 'bytes'; source: string }>;

export type ReceiptObservation = Readonly<{
  phase: string;
  metric: string;
  /** A measured non-negative integer, or `null` for "could not be observed" (then `unobservable` says why). */
  value: number | null;
  unobservable?: string;
}>;

export type ReceiptRun = Readonly<{ run: number; observations: readonly ReceiptObservation[] }>;

export type MeasurementReceipt = Readonly<{
  schema: typeof RECEIPT_SCHEMA;
  kind: ReceiptKind;
  fixture: ReceiptFixture;
  environment: ReceiptEnvironment | null;
  phases: readonly ReceiptPhase[];
  metrics: readonly ReceiptMetric[];
  repetitions: number;
  runs: readonly ReceiptRun[];
  unobserved: readonly Readonly<{ allocation: string; reason: string }>[];
  claims: Readonly<{ browserPeak: boolean }>;
  provenance: Readonly<{ tool: string; runId: string; collectedAt: string }>;
}>;

export type ReceiptErrorCode =
  | 'not-object'
  | 'schema'
  | 'unknown-key'
  | 'missing'
  | 'type'
  | 'range'
  | 'mismatch'
  | 'order'
  | 'duplicate'
  | 'incomplete'
  | 'unobservable-reason'
  | 'kind-rule'
  | 'claim'
  | 'not-plain'
  | 'json'
  | 'bad-limit'
  | 'too-large'
  | 'too-deep';

export type ReceiptError = Readonly<{ path: string; code: ReceiptErrorCode; message: string }>;

export type ReceiptValidation =
  Readonly<{ ok: true; receipt: MeasurementReceipt }> | Readonly<{ ok: false; errors: readonly ReceiptError[] }>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isName = (v: unknown): v is string => isText(v) && v === v.trim();
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const SCOPES: readonly string[] = ['process', 'js-heap', 'gpu', 'estimate'];

const MAX_ARRAY = 100_000;
const MAX_DEPTH = 8;
const MAX_NODES = 1_000_000;

class SnapshotError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(message);
    this.path = path;
  }
}

/**
 * A plain-data copy of an untrusted value, or a `SnapshotError`. Only own, enumerable DATA properties are read (a getter,
 * a Proxy trap or an inherited property can neither hide nor change a value between checking and serializing), arrays
 * must have no holes and a bounded length (checked BEFORE any walk), objects must be plain, and bigint, symbol and
 * function values are refused. The copy has null prototypes so a `__proto__` key is an ordinary (unknown) key.
 */
function snapshot(value: unknown, path: string, depth: number, budget: { nodes: number }): unknown {
  budget.nodes += 1;
  if (budget.nodes > MAX_NODES) throw new SnapshotError(path, 'too many values');
  if (depth > MAX_DEPTH) throw new SnapshotError(path, 'nested too deeply');
  const type = typeof value;
  if (value === null || type === 'string' || type === 'boolean' || type === 'number' || type === 'undefined')
    return value;
  if (type !== 'object') throw new SnapshotError(path, `a ${type} is not receipt data`);
  if (Array.isArray(value)) {
    const length = value.length;
    if (length > MAX_ARRAY) throw new SnapshotError(path, `an array longer than ${MAX_ARRAY}`);
    const copy: unknown[] = [];
    for (let i = 0; i < length; i += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, i);
      if (descriptor === undefined) throw new SnapshotError(`${path}[${i}]`, 'a hole in an array');
      if (!('value' in descriptor)) throw new SnapshotError(`${path}[${i}]`, 'an accessor property');
      copy.push(snapshot(descriptor.value, `${path}[${i}]`, depth + 1, budget));
    }
    return copy;
  }
  const proto = Object.getPrototypeOf(value);
  // Plain = no prototype, or a prototype that is itself a root (an `Object.prototype` of ANY realm: structuredClone and
  // iframe objects carry another realm's). An object that inherits from a data object, a Date or a class instance is not.
  if (proto !== null && Object.getPrototypeOf(proto) !== null) throw new SnapshotError(path, 'not a plain object');
  const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const source = value as object;
  for (const key of Reflect.ownKeys(source)) {
    if (typeof key === 'symbol') throw new SnapshotError(path, 'a symbol key');
    const descriptor = Object.getOwnPropertyDescriptor(source, key)!;
    if (!('value' in descriptor)) throw new SnapshotError(`${path}.${key}`, 'an accessor property');
    if (!descriptor.enumerable) throw new SnapshotError(`${path}.${key}`, 'a non-enumerable property');
    Object.defineProperty(copy, key, {
      value: snapshot(descriptor.value, `${path}.${key}`, depth + 1, budget),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/**
 * Validate an untrusted value. Never throws and never hangs for any input: it first reads a plain-data snapshot (see
 * `snapshot`), then validates THAT, and the returned receipt is the snapshot, so a validated receipt cannot change
 * under the serializer. Collects every error (up to a cap) so one run shows all that is wrong.
 */
export function validateReceipt(input: unknown): ReceiptValidation {
  let copy: unknown;
  try {
    copy = snapshot(input, '$', 0, { nodes: 0 });
  } catch (error) {
    return {
      ok: false,
      errors: [
        {
          path: error instanceof SnapshotError ? error.path : '$',
          code: 'not-plain',
          message: error instanceof SnapshotError ? error.message : 'the value could not be read safely',
        },
      ],
    };
  }
  return validateSnapshot(copy);
}

function validateSnapshot(input: unknown): ReceiptValidation {
  const errors: ReceiptError[] = [];
  const err = (path: string, code: ReceiptErrorCode, message: string) => {
    if (errors.length < 50) errors.push({ path, code, message });
  };
  if (!isRecord(input))
    return { ok: false, errors: [{ path: '$', code: 'not-object', message: 'a receipt is an object' }] };

  const knownKeys = (value: Record<string, unknown>, keys: readonly string[], path: string) => {
    for (const key of Object.keys(value))
      if (!keys.includes(key)) err(`${path}.${key}`, 'unknown-key', 'not part of the schema');
  };
  const need = (value: Record<string, unknown>, key: string, path: string): unknown => {
    if (!(key in value) || value[key] === undefined) {
      err(`${path}.${key}`, 'missing', 'required');
      return undefined;
    }
    return value[key];
  };
  const text = (value: Record<string, unknown>, key: string, path: string): string | undefined => {
    const v = need(value, key, path);
    if (v === undefined) return undefined;
    if (!isText(v)) {
      err(`${path}.${key}`, 'type', 'must be a non-empty string');
      return undefined;
    }
    return v;
  };
  const array = (value: Record<string, unknown>, key: string, path: string): unknown[] | undefined => {
    const v = need(value, key, path);
    if (v === undefined) return undefined;
    if (!Array.isArray(v)) {
      err(`${path}.${key}`, 'type', 'must be an array');
      return undefined;
    }
    return v;
  };

  knownKeys(
    input,
    [
      'schema',
      'kind',
      'fixture',
      'environment',
      'phases',
      'metrics',
      'repetitions',
      'runs',
      'unobserved',
      'claims',
      'provenance',
    ],
    '$'
  );
  if (input.schema !== RECEIPT_SCHEMA) err('$.schema', 'schema', `must be ${RECEIPT_SCHEMA}`);
  const kind = input.kind;
  if (kind !== 'synthetic-fixture-proof' && kind !== 'browser-measurement') {
    err('$.kind', 'type', 'must be synthetic-fixture-proof or browser-measurement');
  }

  // fixture
  const fx = need(input, 'fixture', '$');
  if (fx !== undefined) {
    if (!isRecord(fx)) err('$.fixture', 'type', 'must be an object');
    else {
      knownKeys(
        fx,
        ['fixtureId', 'format', 'width', 'height', 'encodedBytes', 'rgba8FloorBytes', 'fingerprint'],
        '$.fixture'
      );
      text(fx, 'fixtureId', '$.fixture');
      if (fx.format !== 'png') err('$.fixture.format', 'type', 'only png is supported');
      const w = need(fx, 'width', '$.fixture');
      const h = need(fx, 'height', '$.fixture');
      const eb = need(fx, 'encodedBytes', '$.fixture');
      const fl = need(fx, 'rgba8FloorBytes', '$.fixture');
      const dimsOk = isInt(w) && w >= 1 && isInt(h) && h >= 1;
      if (w !== undefined && !(isInt(w) && w >= 1)) err('$.fixture.width', 'range', 'must be a positive safe integer');
      if (h !== undefined && !(isInt(h) && h >= 1)) err('$.fixture.height', 'range', 'must be a positive safe integer');
      if (eb !== undefined && !(isInt(eb) && eb >= 1))
        err('$.fixture.encodedBytes', 'range', 'must be a positive safe integer');
      if (fl !== undefined && !(isInt(fl) && fl >= 4))
        err('$.fixture.rgba8FloorBytes', 'range', 'must be a positive safe integer');
      if (dimsOk && isInt(fl)) {
        try {
          const independent = rgba8Bytes(w as number, h as number);
          if (independent !== fl)
            err('$.fixture.rgba8FloorBytes', 'mismatch', `width x height x 4 is ${independent}, receipt says ${fl}`);
        } catch (error) {
          if (!(error instanceof LedgerError)) throw error;
          err('$.fixture.rgba8FloorBytes', 'range', error.message);
        }
      }
      const fp = need(fx, 'fingerprint', '$.fixture');
      if (fp !== undefined && !(typeof fp === 'string' && /^[0-9a-f]{16}$/.test(fp))) {
        err('$.fixture.fingerprint', 'type', 'must be 16 lowercase hex digits');
      }
    }
  }

  // phases: ordered, unique, contiguous boundaries
  const phaseNames: string[] = [];
  const phases = array(input, 'phases', '$');
  if (phases !== undefined) {
    if (phases.length < 1) err('$.phases', 'range', 'at least one phase');
    let previousEnd: string | undefined;
    phases.forEach((phase, index) => {
      const path = `$.phases[${index}]`;
      if (!isRecord(phase)) return err(path, 'type', 'must be an object');
      knownKeys(phase, ['name', 'startMarker', 'endMarker'], path);
      const name = text(phase, 'name', path);
      const start = text(phase, 'startMarker', path);
      const end = text(phase, 'endMarker', path);
      if (name !== undefined && !isName(name))
        err(`${path}.name`, 'type', 'must not have leading or trailing whitespace');
      if (start !== undefined && start === end) err(path, 'order', 'a phase needs distinct start and end markers');
      if (name !== undefined) {
        if (phaseNames.includes(name)) err(`${path}.name`, 'duplicate', `phase ${name} appears twice`);
        phaseNames.push(name);
      }
      if (previousEnd !== undefined && start !== undefined && start !== previousEnd) {
        err(
          `${path}.startMarker`,
          'order',
          `must equal the previous phase's endMarker (${previousEnd}): phases are contiguous`
        );
      }
      previousEnd = end;
    });
  }

  // metrics
  const metricNames: string[] = [];
  const metricScopes = new Map<string, string>();
  const metrics = array(input, 'metrics', '$');
  if (metrics !== undefined) {
    metrics.forEach((metric, index) => {
      const path = `$.metrics[${index}]`;
      if (!isRecord(metric)) return err(path, 'type', 'must be an object');
      knownKeys(metric, ['name', 'scope', 'unit', 'source'], path);
      const name = text(metric, 'name', path);
      const source = text(metric, 'source', path);
      if (name !== undefined && !isName(name))
        err(`${path}.name`, 'type', 'must not have leading or trailing whitespace');
      if (metric.scope === 'process' && source !== undefined && /heap/i.test(source)) {
        err(`${path}.scope`, 'claim', 'a heap source cannot be declared process scope');
      }
      if (metric.unit !== 'bytes') err(`${path}.unit`, 'type', 'only bytes is supported');
      if (typeof metric.scope !== 'string' || !SCOPES.includes(metric.scope))
        err(`${path}.scope`, 'type', `must be one of ${SCOPES.join(', ')}`);
      if (name !== undefined) {
        if (metricNames.includes(name)) err(`${path}.name`, 'duplicate', `metric ${name} appears twice`);
        metricNames.push(name);
        if (typeof metric.scope === 'string') metricScopes.set(name, metric.scope);
      }
    });
  }

  // environment
  const env = need(input, 'environment', '$');
  if (env !== undefined && env !== null) {
    if (!isRecord(env)) err('$.environment', 'type', 'must be an object or null');
    else {
      knownKeys(env, ['browser', 'build', 'backend', 'decoderPath'], '$.environment');
      const b = need(env, 'browser', '$.environment');
      if (b !== undefined) {
        if (!isRecord(b)) err('$.environment.browser', 'type', 'must be an object');
        else {
          knownKeys(b, ['name', 'version'], '$.environment.browser');
          text(b, 'name', '$.environment.browser');
          text(b, 'version', '$.environment.browser');
        }
      }
      text(env, 'build', '$.environment');
      text(env, 'backend', '$.environment');
      text(env, 'decoderPath', '$.environment');
    }
  }

  const repetitions = need(input, 'repetitions', '$');
  if (repetitions !== undefined && !(isInt(repetitions) && repetitions >= 0))
    err('$.repetitions', 'range', 'must be a non-negative integer');

  // runs
  let everyProcessObserved = metricNames.some((n) => metricScopes.get(n) === 'process');
  const runs = array(input, 'runs', '$');
  if (runs !== undefined) {
    runs.forEach((run, runIndex) => {
      const path = `$.runs[${runIndex}]`;
      if (!isRecord(run)) return err(path, 'type', 'must be an object');
      knownKeys(run, ['run', 'observations'], path);
      if (run.run !== runIndex + 1)
        err(`${path}.run`, 'order', `runs are numbered from 1 in order; expected ${runIndex + 1}`);
      const observations = array(run, 'observations', path);
      if (observations === undefined) return;
      const expectedCells = phaseNames.length * metricNames.length;
      if (observations.length !== expectedCells) {
        err(
          `${path}.observations`,
          'incomplete',
          `expected ${expectedCells} cells (${phaseNames.length} phases x ${metricNames.length} metrics), got ${observations.length}`
        );
      }
      observations.forEach((obs, obsIndex) => {
        const opath = `${path}.observations[${obsIndex}]`;
        if (!isRecord(obs)) return err(opath, 'type', 'must be an object');
        knownKeys(obs, ['phase', 'metric', 'value', 'unobservable'], opath);
        const phase = obs.phase;
        const metric = obs.metric;
        const pi = typeof phase === 'string' ? phaseNames.indexOf(phase) : -1;
        const mi = typeof metric === 'string' ? metricNames.indexOf(metric) : -1;
        if (pi < 0) err(`${opath}.phase`, 'mismatch', 'not a declared phase');
        if (mi < 0) err(`${opath}.metric`, 'mismatch', 'not a declared metric');
        if (pi >= 0 && mi >= 0 && obsIndex < expectedCells && pi * metricNames.length + mi !== obsIndex) {
          err(
            opath,
            'order',
            'cells must be in canonical order: phases in order, metrics in declared order within a phase'
          );
        }
        if (!('value' in obs) || obs.value === undefined)
          err(`${opath}.value`, 'missing', 'a value, or null with a reason');
        else if (obs.value === null) {
          if (!isText(obs.unobservable))
            err(`${opath}.unobservable`, 'unobservable-reason', 'an unobservable cell must say why');
          if (mi >= 0 && metricScopes.get(metricNames[mi]!) === 'process') everyProcessObserved = false;
        } else if (!isInt(obs.value) || obs.value < 0 || Object.is(obs.value, -0)) {
          err(`${opath}.value`, 'range', 'must be a non-negative safe integer, or null with a reason');
        } else if ('unobservable' in obs) {
          err(`${opath}.unobservable`, 'unobservable-reason', 'a measured cell carries no unobservable reason');
        }
      });
    });
    if (isInt(repetitions) && repetitions !== runs.length) {
      err('$.runs', 'mismatch', `repetitions is ${repetitions} but ${runs.length} runs are present`);
    }
  }

  // unobserved
  const unobserved = array(input, 'unobserved', '$');
  if (unobserved !== undefined) {
    unobserved.forEach((entry, index) => {
      const path = `$.unobserved[${index}]`;
      if (!isRecord(entry)) return err(path, 'type', 'must be an object');
      knownKeys(entry, ['allocation', 'reason'], path);
      text(entry, 'allocation', path);
      text(entry, 'reason', path);
    });
  }

  // claims + provenance
  const claims = need(input, 'claims', '$');
  let claimsPeak = false;
  if (claims !== undefined) {
    if (!isRecord(claims)) err('$.claims', 'type', 'must be an object');
    else {
      knownKeys(claims, ['browserPeak'], '$.claims');
      if (typeof claims.browserPeak !== 'boolean') err('$.claims.browserPeak', 'type', 'must be a boolean');
      else claimsPeak = claims.browserPeak;
    }
  }
  const prov = need(input, 'provenance', '$');
  if (prov !== undefined) {
    if (!isRecord(prov)) err('$.provenance', 'type', 'must be an object');
    else {
      knownKeys(prov, ['tool', 'runId', 'collectedAt'], '$.provenance');
      text(prov, 'tool', '$.provenance');
      text(prov, 'runId', '$.provenance');
      const at = text(prov, 'collectedAt', '$.provenance');
      if (at !== undefined && !(Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at)) {
        err('$.provenance.collectedAt', 'type', 'must be an ISO-8601 UTC instant like 2026-12-13T09:30:00.000Z');
      }
    }
  }

  // kind rules
  if (kind === 'synthetic-fixture-proof') {
    if (input.environment !== null && input.environment !== undefined)
      err('$.environment', 'kind-rule', 'a fixture proof names no browser: environment must be null');
    if (Array.isArray(runs) && runs.length > 0) err('$.runs', 'kind-rule', 'a fixture proof carries no observations');
    if (isInt(repetitions) && repetitions !== 0)
      err('$.repetitions', 'kind-rule', 'a fixture proof has zero repetitions');
    if (Array.isArray(metrics) && metrics.length > 0)
      err('$.metrics', 'kind-rule', 'a fixture proof declares no metrics');
    if (claimsPeak) err('$.claims.browserPeak', 'claim', 'a fixture proof cannot claim a browser peak');
  } else if (kind === 'browser-measurement') {
    if (input.environment === null || input.environment === undefined)
      err('$.environment', 'kind-rule', 'a measurement must name its browser, build, backend and decoder path');
    if (Array.isArray(unobserved) && unobserved.length < 1) {
      err('$.unobserved', 'kind-rule', 'a measurement lists what it could not observe (decoder internals at least)');
    }
    if (isInt(repetitions) && repetitions < 1)
      err('$.repetitions', 'kind-rule', 'a measurement has at least one repetition');
    if (Array.isArray(metrics) && metrics.length < 1)
      err('$.metrics', 'kind-rule', 'a measurement declares at least one metric');
    if (claimsPeak && !everyProcessObserved) {
      err(
        '$.claims.browserPeak',
        'claim',
        'browserPeak needs a process-scope metric observed in every run and phase; heap, gpu and estimate numbers do not stand for the browser'
      );
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, receipt: input as unknown as MeasurementReceipt };
}

export class ReceiptValidationError extends Error {
  readonly errors: readonly ReceiptError[];
  constructor(errors: readonly ReceiptError[]) {
    super(`invalid receipt: ${errors.map((e) => `${e.path} ${e.code}`).join('; ')}`);
    this.name = 'ReceiptValidationError';
    this.errors = errors;
  }
}

/** Sorted-key JSON so equal receipts are equal bytes. Arrays keep their (meaningful) order. */
function canonical(value: unknown, indent: string): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return `[\n${value.map((v) => `${indent}  ${canonical(v, `${indent}  `)}`).join(',\n')}\n${indent}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    if (keys.length === 0) return '{}';
    return `{\n${keys.map((k) => `${indent}  ${JSON.stringify(k)}: ${canonical(value[k], `${indent}  `)}`).join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(value);
}

/** Validate, then serialize canonically (sorted keys, two-space indent, trailing newline). Throws `ReceiptValidationError`. */
export function serializeReceipt(receipt: unknown): string {
  const checked = validateReceipt(receipt);
  if (!checked.ok) throw new ReceiptValidationError(checked.errors);
  return `${canonical(checked.receipt, '')}\n`;
}

/** Parse and validate text. Never throws for any input. */
export function parseReceipt(text: string): ReceiptValidation {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      errors: [{ path: '$', code: 'json', message: error instanceof Error ? error.message : 'not JSON' }],
    };
  }
  return validateReceipt(value);
}

/**
 * BOUNDED INTAKE (PEWORK-334). `parseReceipt` hands the whole text to `JSON.parse` and only then applies the node, depth
 * and array limits, and strings have no length budget at all, so a very large text is fully allocated before anything can
 * refuse it. `parseReceiptBounded` is the explicit entry point for text that did not come from this process: it refuses,
 * BEFORE `JSON.parse`, a non-string, an invalid limit, a text over `maxBytes` of UTF-8 and a text that nests deeper than
 * any receipt can. Everything that survives goes through the one existing `parseReceipt`, so valid bounded receipts are
 * accepted and canonicalised exactly as before; `parseReceipt` itself is unchanged.
 *
 * THE LIMIT. The caller states `maxBytes`. `MAX_RECEIPT_BYTES_CEILING` is the most a caller may state, and
 * `DEFAULT_MAX_RECEIPT_BYTES` is a suggested limit; both are derived from what a measurement HARNESS emits, not from any
 * product decoder admission number: a receipt has at most a few dozen phases and metrics and a few hundred runs, and
 * an observation is about 200 bytes canonical, so the largest plausible harness receipt (200 runs x 16 phases x 8 metrics,
 * about 5 MB) fits in the 8 MiB default with room to spare, and the ceiling is four times that.
 */
export const DEFAULT_MAX_RECEIPT_BYTES = 8 * 1024 * 1024;
export const MAX_RECEIPT_BYTES_CEILING = 32 * 1024 * 1024;
const MAX_ERROR_TEXT = 200;

/**
 * The number of UTF-8 bytes of `text` (as `TextEncoder` would encode it: a lone surrogate is U+FFFD, three bytes), or
 * `limit + 1` as soon as it is known to exceed `limit`. No copy of the text is made and at most `limit + 1` bytes are
 * counted, so a huge string costs at most one pass over its first `limit + 1` code units.
 */
export function utf8LengthUpTo(text: string, limit: number): number {
  // Every UTF-16 unit is at least one UTF-8 byte, so a longer string is over the limit without being read.
  if (text.length > limit) return limit + 1;
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else bytes += 3;
    } else bytes += 3;
    if (bytes > limit) return limit + 1;
  }
  return bytes;
}

/** The deepest bracket nesting of the JSON text outside string literals, stopping as soon as it passes `limit`. */
function nestingExceeds(text: string, limit: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (inString) {
      if (unit === 0x5c)
        i += 1; // a backslash escapes the next unit
      else if (unit === 0x22) inString = false;
    } else if (unit === 0x22) inString = true;
    else if (unit === 0x5b || unit === 0x7b) {
      depth += 1;
      if (depth > limit) return true;
    } else if (unit === 0x5d || unit === 0x7d) depth -= 1;
  }
  return false;
}

const refused = (code: ReceiptErrorCode, message: string): ReceiptValidation => ({
  ok: false,
  errors: [{ path: '$', code, message: clipText(message) }],
});

/** Cut at a code-point boundary: a pair split by the cut would leave a lone surrogate in the error text. */
const clipText = (value: string): string => {
  if (value.length <= MAX_ERROR_TEXT) return value;
  const last = value.charCodeAt(MAX_ERROR_TEXT - 1);
  const cut = last >= 0xd800 && last <= 0xdbff ? MAX_ERROR_TEXT - 1 : MAX_ERROR_TEXT;
  return `${value.slice(0, cut)}...`;
};
const clip = clipText;

/**
 * Parse and validate untrusted text with a stated size limit. Never throws. Refusals carry `code` `bad-limit` (the limit
 * is not a positive safe integer up to `MAX_RECEIPT_BYTES_CEILING`), `type` (not a string), `too-large` (over `maxBytes`
 * of UTF-8), `too-deep` (bracket nesting beyond what any receipt has), or whatever `parseReceipt` reports. Every message
 * and path is clipped, so an enormous key or value cannot make the error enormous.
 */
export function parseReceiptBounded(text: unknown, maxBytes: number): ReceiptValidation {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_RECEIPT_BYTES_CEILING) {
    return refused('bad-limit', `maxBytes must be an integer from 1 to ${MAX_RECEIPT_BYTES_CEILING}`);
  }
  if (typeof text !== 'string') return refused('type', `receipt text must be a string, got ${typeof text}`);
  if (utf8LengthUpTo(text, maxBytes) > maxBytes) {
    return refused('too-large', `receipt text is longer than the ${maxBytes} byte limit`);
  }
  // A receipt nests at most MAX_DEPTH + 1 containers; two spare levels keep this a pure early refusal, never a verdict.
  if (nestingExceeds(text, MAX_DEPTH + 2)) return refused('too-deep', 'receipt text nests too deeply');
  const result = parseReceipt(text);
  if (result.ok) return result;
  return {
    ok: false,
    errors: result.errors.map((e) => ({ path: clip(e.path), code: e.code, message: clip(e.message) })),
  };
}

type FixtureLike = Readonly<{
  fixtureId: string;
  width: number;
  height: number;
  encodedBytes: number;
  rgba8FloorBytes: number;
  fingerprint: string;
}>;

/** The receipt that proves a FIXTURE only: no environment, no observations, no claim. */
export function buildSyntheticFixtureProof(
  fixture: FixtureLike,
  provenance: Readonly<{ tool: string; runId: string; collectedAt: string }>
): MeasurementReceipt {
  return {
    schema: RECEIPT_SCHEMA,
    kind: 'synthetic-fixture-proof',
    fixture: {
      fixtureId: fixture.fixtureId,
      format: 'png',
      width: fixture.width,
      height: fixture.height,
      encodedBytes: fixture.encodedBytes,
      rgba8FloorBytes: fixture.rgba8FloorBytes,
      fingerprint: fixture.fingerprint,
    },
    environment: null,
    phases: [{ name: 'fixture', startMarker: 'generated', endMarker: 'fingerprinted' }],
    metrics: [],
    repetitions: 0,
    runs: [],
    unobserved: [
      { allocation: 'every decoder allocation', reason: 'no decoder was run: this receipt proves the fixture only' },
    ],
    claims: { browserPeak: false },
    provenance,
  };
}

/** The `DecodeRequest` (PEWORK-299) for a receipt's fixture. It plans nothing: a profile built from receipts does. */
export function toDecodeRequest(fixture: ReceiptFixture): DecodeRequest {
  return {
    format: fixture.format,
    width: fixture.width,
    height: fixture.height,
    encodedBytes: fixture.encodedBytes,
    animated: false,
  };
}
