/**
 * PEWORK-315 (ARCH-13-DEC4, M-I1b input): the validation boundary between a decode profile and `planDecodePeak`
 * (PEWORK-299). `planDecodePeak` accepts a profile marked `qualification: 'measured'` with a non-empty `measurementRef`;
 * that flag is the PRODUCER's own word. This module asks for more: an externally REVIEWED qualification record that
 * binds the exact profile, the exact receipts it was built from, the exact runtime it was measured on and the
 * dimension / encoded-size envelope those receipts actually cover. Only when every binding holds does it call
 * `planDecodePeak`; on any refusal it plans nothing, so a refusal costs nothing.
 *
 * WHAT IS CHECKED, in order (the first failure names itself and stops):
 *   input            the call's shape, read once into plain data (getters, Proxies and later mutation cannot change a
 *                    value between checking and planning; the profile that is planned is the profile that was checked)
 *   qualification    the reviewed record is well formed (schema, digests, runtime, envelope, required phases / metrics)
 *   receipts         every receipt passes PEWORK-305's `validateReceipt`; the SET of receipt digests equals the reviewed
 *                    set (a missing, extra or substituted receipt is a mismatch)
 *   profile          the profile's canonical digest equals the reviewed one (a changed term with the same
 *                    `measurementRef` is caught here), `measurementRef` and phases match the record, every receipt's
 *                    run id is cited by `measurementRef`, no receipt postdates the review, and the profile does not
 *                    claim animation support (no receipt can evidence it)
 *   runtime          the OBSERVED runtime equals the reviewed runtime, and so does every receipt's environment
 *   receipt content  each receipt is a browser measurement (a `synthetic-fixture-proof` proves a fixture, not memory),
 *                    carries every required phase and required metric at its declared scope, has no unobservable cell
 *                    among them, enough repetitions, exactly the profile's phases in order with the same markers and
 *                    the same metric source / unit in every receipt, and, if the record claims an upper bound (which
 *                    itself needs a process-scope metric, 2+ repetitions and 2+ fixtures), claims `browserPeak`
 *   coverage         enough distinct fixtures (by content, not by the producer's label), and the envelope does not
 *                    reach past the extremes the receipts measured: pixels and encoded bytes are bounded below and
 *                    above, width and height ABOVE only (`maxWidth`, `maxHeight`; the envelope has no minimum for
 *                    them). The envelope is a bounding box of the measured fixtures, NOT a hull: a combination no
 *                    fixture measured (for example the smallest pixel count with the largest encoded size) is inside
 *                    it, and so is a width or height below every measured fixture when the pixel count and the
 *                    encoded size are in range (6 x 18 against fixtures of 12 x 9 and 24 x 18). Whether that is
 *                    acceptable is the reviewer's call.
 *   request          the request is inside the envelope: format, width, height, pixel count, encoded size, and not animated
 *   plan             `planDecodePeak(request, profile)`; its own refusals pass through unchanged
 *
 * DIGESTS. `sha256` (src/util/sha256.ts) over a canonical JSON of the plain-data copy (sorted keys, no whitespace) for
 * a profile, and over `serializeReceipt` for a receipt. They are computed HERE from the supplied values: a digest or
 * fingerprint written by the producer (such as a fixture's FNV) is never trusted. A digest proves that these bytes are
 * the reviewed bytes; it does not prove the review was sound, nor that the receipts are representative.
 *
 * NOT CHECKED, on purpose or for lack of a basis: that the planned peak covers the values the receipts observed (a
 * process-wide `resident` metric is not comparable to a per-decode plan without a reviewed baseline rule); that a
 * measured zero is plausible; the observed runtime is the caller's own reading of its environment, and a runtime is
 * five strings (no OS, GPU or device memory), no more than the receipts record.
 *
 * WHAT IT IS NOT. It generates and approves no profile, invents no multiplier, fits or extrapolates nothing, changes no
 * limit and activates nothing (nothing imports it). Whether a reviewer should have approved a record is a human call:
 * `review` is recorded, not verified. It does not replace measurement on a real browser (PEWORK-319).
 */

import { sha256, toHex } from '../../util/sha256.ts';
import { LedgerError, checkedMul } from './architecture-workspace-memory-ledger.ts';
import { planDecodePeak } from './decode-peak-plan.ts';
import type { DecodePlan, DecodePlanRefusal, DecodeProfile, DecodeRequest } from './decode-peak-plan.ts';
import { serializeReceipt, validateReceipt } from './decoder-measurement-receipt.ts';
import type { MeasurementReceipt, MetricScope } from './decoder-measurement-receipt.ts';

export const QUALIFICATION_SCHEMA = 'ph.decode-profile-qualification/1';

export type QualificationRuntime = Readonly<{
  browserName: string;
  browserVersion: string;
  build: string;
  backend: string;
  decoderPath: string;
}>;

export type QualificationEnvelope = Readonly<{
  format: 'png';
  maxWidth: number;
  maxHeight: number;
  minPixels: number;
  maxPixels: number;
  minEncodedBytes: number;
  maxEncodedBytes: number;
  /** Receipts carry no animation evidence: an envelope can only be static. */
  animated: false;
}>;

export type RequiredMetric = Readonly<{ name: string; scope: MetricScope }>;

/** What a reviewer signs: a binding, not a measurement. Every digest is `sha256:` + 64 lowercase hex digits. */
export type ReviewedQualification = Readonly<{
  schema: typeof QUALIFICATION_SCHEMA;
  profileDigest: string;
  measurementRef: string;
  receiptDigests: readonly string[];
  runtime: QualificationRuntime;
  envelope: QualificationEnvelope;
  requiredPhases: readonly string[];
  requiredMetrics: readonly RequiredMetric[];
  minRepetitions: number;
  minDistinctFixtures: number;
  /** When true every receipt must itself claim `browserPeak` (a process-scope metric observed in every run and phase). */
  claimsUpperBound: boolean;
  review: Readonly<{ reviewer: string; reviewedAt: string }>;
}>;

export type QualifiedDecodeInput = Readonly<{
  request: DecodeRequest;
  profile: DecodeProfile;
  qualification: ReviewedQualification;
  receipts: readonly unknown[];
  /** The runtime this process is actually decoding on, read by the caller from the environment. */
  observedRuntime: QualificationRuntime;
}>;

export type QualificationRefusalKind =
  | 'invalid-input'
  | 'invalid-qualification'
  | 'invalid-receipt'
  | 'receipt-set-mismatch'
  | 'profile-mismatch'
  | 'runtime-mismatch'
  | 'receipt-not-qualifying'
  | 'coverage'
  | 'out-of-envelope'
  | 'plan-refused';

export type QualificationRefusal = Readonly<{
  kind: QualificationRefusalKind;
  detail: string;
  /** Only for `plan-refused`: the planner's own refusal, unchanged. */
  refusal?: DecodePlanRefusal;
}>;

export type QualifiedDecodePlan = Readonly<{
  kind: 'qualified';
  plan: DecodePlan;
  binding: Readonly<{
    profileDigest: string;
    receiptDigests: readonly string[];
    runtime: QualificationRuntime;
    /** What the evidence supports: a bound (process-scope, repeated) or only a sample. */
    claimsUpperBound: boolean;
    requiredMetrics: readonly RequiredMetric[];
    reviewer: string;
  }>;
}>;

export type QualifiedDecodeOutcome = QualifiedDecodePlan | QualificationRefusal;

// ---------------------------------------------------------------------------------------------------------------------
// plain data and digests

const MAX_DEPTH = 8;
const MAX_NODES = 100_000;
const MAX_ARRAY = 10_000;

class NotPlain extends Error {}

/** A null-prototype deep copy of own enumerable DATA properties, bounded; throws `NotPlain` for anything else. */
function plainCopy(value: unknown, depth: number, budget: { nodes: number }): unknown {
  budget.nodes += 1;
  if (budget.nodes > MAX_NODES) throw new NotPlain('too many values');
  if (depth > MAX_DEPTH) throw new NotPlain('nested too deeply');
  const type = typeof value;
  if (value === null || type === 'string' || type === 'boolean' || type === 'undefined') return value;
  if (type === 'number') {
    if (!Number.isFinite(value as number)) throw new NotPlain('a non-finite number');
    if (Object.is(value, -0)) throw new NotPlain('negative zero');
    return value;
  }
  if (type !== 'object') throw new NotPlain(`a ${type} is not plain data`);
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY) throw new NotPlain('an array that is too long');
    const copy: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const d = Object.getOwnPropertyDescriptor(value, i);
      if (d === undefined || !('value' in d)) throw new NotPlain('a hole or an accessor in an array');
      copy.push(plainCopy(d.value, depth + 1, budget));
    }
    return copy;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && Object.getPrototypeOf(proto) !== null) throw new NotPlain('not a plain object');
  const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value as object)) {
    if (typeof key === 'symbol') throw new NotPlain('a symbol key');
    const d = Object.getOwnPropertyDescriptor(value, key)!;
    if (!('value' in d) || !d.enumerable) throw new NotPlain(`property ${key} is not a plain data property`);
    Object.defineProperty(copy, key, {
      value: plainCopy(d.value, depth + 1, budget),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/** Sorted-key JSON of plain data; `undefined` properties are dropped, as JSON would. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(record).sort()) {
      if (record[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value);
}

const digestText = (text: string): string => `sha256:${toHex(sha256(new TextEncoder().encode(text)))}`;

/**
 * The canonical digest of a profile, computed from a plain-data copy. Throws for a value that is not plain data;
 * `qualifyDecodePlan` never calls it on anything it has not already copied.
 */
export function profileDigest(profile: unknown): string {
  return digestText(canonicalJson(plainCopy(profile, 0, { nodes: 0 })));
}

/** The digest of a receipt: its canonical serialization (`serializeReceipt`, which validates first). */
export function receiptDigest(receipt: unknown): string {
  return digestText(serializeReceipt(receipt));
}

// ---------------------------------------------------------------------------------------------------------------------
// validation of the reviewed record

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && v === v.trim();
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isPositive = (v: unknown): v is number => isCount(v) && v >= 1;
/** Safe to put in a message: a null-prototype object has no string conversion and would throw. */
const show = (v: unknown): string =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : typeof v;
const PLACEHOLDER = /^(unknown|n\/a|na|none|null|undefined|unspecified|tbd|todo|-+|\?+)$/i;
const SCOPES: readonly string[] = ['process', 'js-heap', 'gpu', 'estimate'];

const refuse = (kind: QualificationRefusalKind, detail: string): QualificationRefusal => ({ kind, detail });

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of Object.keys(value)) if (!keys.includes(key)) return `unknown key ${key}`;
  for (const key of keys) if (!(key in value) || value[key] === undefined) return `missing ${key}`;
  return undefined;
}

function readRuntime(value: unknown, label: string): QualificationRuntime | string {
  if (!isRecord(value)) return `${label} must be an object`;
  const bad = exactKeys(value, ['browserName', 'browserVersion', 'build', 'backend', 'decoderPath']);
  if (bad) return `${label}: ${bad}`;
  for (const key of Object.keys(value)) {
    const field = value[key];
    if (!isText(field)) return `${label}.${key} must be a non-empty trimmed string`;
    if (PLACEHOLDER.test(field)) return `${label}.${key} is a placeholder, not an identified runtime`;
  }
  return value as unknown as QualificationRuntime;
}

function readQualification(value: unknown): ReviewedQualification | string {
  if (!isRecord(value)) return 'the qualification must be an object';
  const bad = exactKeys(value, [
    'schema',
    'profileDigest',
    'measurementRef',
    'receiptDigests',
    'runtime',
    'envelope',
    'requiredPhases',
    'requiredMetrics',
    'minRepetitions',
    'minDistinctFixtures',
    'claimsUpperBound',
    'review',
  ]);
  if (bad) return bad;
  if (value.schema !== QUALIFICATION_SCHEMA) return `schema must be ${QUALIFICATION_SCHEMA}`;
  if (typeof value.profileDigest !== 'string' || !DIGEST.test(value.profileDigest))
    return 'profileDigest is not a sha256 digest';
  if (!isText(value.measurementRef)) return 'measurementRef must be a non-empty trimmed string';
  const digests = value.receiptDigests;
  if (!Array.isArray(digests) || digests.length < 1) return 'receiptDigests must list at least one receipt';
  for (const d of digests)
    if (typeof d !== 'string' || !DIGEST.test(d)) return 'a receipt digest is not a sha256 digest';
  if (new Set(digests).size !== digests.length) return 'receiptDigests repeats a digest';
  const runtime = readRuntime(value.runtime, 'runtime');
  if (typeof runtime === 'string') return runtime;
  const env = value.envelope;
  if (!isRecord(env)) return 'envelope must be an object';
  const envBad = exactKeys(env, [
    'format',
    'maxWidth',
    'maxHeight',
    'minPixels',
    'maxPixels',
    'minEncodedBytes',
    'maxEncodedBytes',
    'animated',
  ]);
  if (envBad) return `envelope: ${envBad}`;
  if (env.format !== 'png') return 'envelope.format must be png';
  if (env.animated !== false) return 'envelope.animated must be false: receipts carry no animation evidence';
  for (const key of [
    'maxWidth',
    'maxHeight',
    'minPixels',
    'maxPixels',
    'minEncodedBytes',
    'maxEncodedBytes',
  ] as const) {
    if (!isPositive(env[key])) return `envelope.${key} must be a positive safe integer`;
  }
  if ((env.minPixels as number) > (env.maxPixels as number)) return 'envelope.minPixels exceeds maxPixels';
  if ((env.minEncodedBytes as number) > (env.maxEncodedBytes as number))
    return 'envelope.minEncodedBytes exceeds maxEncodedBytes';
  const phases = value.requiredPhases;
  if (!Array.isArray(phases) || phases.length < 1 || !phases.every(isText) || new Set(phases).size !== phases.length) {
    return 'requiredPhases must be a non-empty list of distinct trimmed names';
  }
  const metrics = value.requiredMetrics;
  if (!Array.isArray(metrics) || metrics.length < 1) return 'requiredMetrics must list at least one metric';
  const seen = new Set<string>();
  for (const m of metrics) {
    if (!isRecord(m) || exactKeys(m, ['name', 'scope']) !== undefined)
      return 'a required metric needs exactly name and scope';
    if (!isText(m.name) || typeof m.scope !== 'string' || !SCOPES.includes(m.scope))
      return 'a required metric has a bad name or scope';
    if (m.scope === 'estimate') return `required metric ${m.name} is an estimate, not an observation`;
    if (seen.has(m.name)) return `required metric ${m.name} appears twice`;
    seen.add(m.name);
  }
  if (!isPositive(value.minRepetitions)) return 'minRepetitions must be a positive safe integer';
  if (!isPositive(value.minDistinctFixtures)) return 'minDistinctFixtures must be a positive safe integer';
  if (typeof value.claimsUpperBound !== 'boolean') return 'claimsUpperBound must be a boolean';
  if (value.claimsUpperBound) {
    // An upper bound needs process-scope evidence (a heap or GPU sample is not one) from more than one run and fixture.
    if (!(metrics as Array<{ scope: string }>).some((m) => m.scope === 'process')) {
      return 'claimsUpperBound requires a required metric at process scope';
    }
    if ((value.minRepetitions as number) < 2 || (value.minDistinctFixtures as number) < 2) {
      return 'claimsUpperBound requires at least 2 repetitions and 2 distinct fixtures';
    }
  }
  const review = value.review;
  if (!isRecord(review) || exactKeys(review, ['reviewer', 'reviewedAt']) !== undefined)
    return 'review needs exactly reviewer and reviewedAt';
  if (!isText(review.reviewer)) return 'review.reviewer must be a non-empty trimmed string';
  const at = review.reviewedAt;
  if (typeof at !== 'string' || !(Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at)) {
    return 'review.reviewedAt must be an ISO-8601 UTC instant';
  }
  return value as unknown as ReviewedQualification;
}

const sameRuntime = (a: QualificationRuntime, b: QualificationRuntime): string | undefined => {
  for (const key of ['browserName', 'browserVersion', 'build', 'backend', 'decoderPath'] as const) {
    if (a[key] !== b[key]) return key;
  }
  return undefined;
};

// ---------------------------------------------------------------------------------------------------------------------

/**
 * Plan a decode only if the profile is bound to reviewed evidence for this runtime and this request. Pure; never throws
 * for any input; a refusal plans nothing.
 */
export function qualifyDecodePlan(input: QualifiedDecodeInput): QualifiedDecodeOutcome {
  let call: Record<string, unknown>;
  try {
    const copy = plainCopy(input, 0, { nodes: 0 });
    if (!isRecord(copy)) return refuse('invalid-input', 'the input must be an object');
    call = copy;
  } catch (error) {
    return refuse('invalid-input', error instanceof NotPlain ? error.message : 'the input could not be read safely');
  }
  const { request, profile, receipts } = call;
  if (!isRecord(request)) return refuse('invalid-input', 'the request must be an object');
  if (!isRecord(profile)) return refuse('invalid-input', 'the profile must be an object');
  if (!Array.isArray(receipts)) return refuse('invalid-input', 'receipts must be an array');

  const qualification = readQualification(call.qualification);
  if (typeof qualification === 'string') return refuse('invalid-qualification', qualification);
  const observed = readRuntime(call.observedRuntime, 'observedRuntime');
  if (typeof observed === 'string') return refuse('invalid-input', observed);

  // receipts: well formed, and exactly the reviewed set
  const valid: MeasurementReceipt[] = [];
  const digests: string[] = [];
  for (let i = 0; i < receipts.length; i += 1) {
    const checked = validateReceipt(receipts[i]);
    if (!checked.ok) {
      const first = checked.errors[0]!;
      return refuse('invalid-receipt', `receipt ${i}: ${first.path} ${first.code}: ${first.message}`);
    }
    valid.push(checked.receipt);
    digests.push(receiptDigest(checked.receipt));
  }
  const reviewed = new Set(qualification.receiptDigests);
  if (new Set(digests).size !== digests.length)
    return refuse('receipt-set-mismatch', 'the same receipt is supplied twice');
  if (digests.length !== reviewed.size || !digests.every((d) => reviewed.has(d))) {
    return refuse('receipt-set-mismatch', 'the supplied receipts are not exactly the reviewed set');
  }

  // profile: the reviewed bytes
  const actualProfileDigest = digestText(canonicalJson(profile));
  if (actualProfileDigest !== qualification.profileDigest) {
    return refuse('profile-mismatch', 'the profile is not the reviewed profile (its canonical digest differs)');
  }
  if (profile.measurementRef !== qualification.measurementRef) {
    return refuse('profile-mismatch', 'the profile measurementRef is not the reviewed measurementRef');
  }
  const profilePhases = profile.phases;
  if (
    !Array.isArray(profilePhases) ||
    profilePhases.length !== qualification.requiredPhases.length ||
    !profilePhases.every((p, i) => p === qualification.requiredPhases[i])
  ) {
    return refuse('profile-mismatch', 'the profile phases are not the reviewed requiredPhases, in order');
  }
  if (profile.format !== qualification.envelope.format) {
    return refuse(
      'profile-mismatch',
      `the profile format ${show(profile.format)} is not ${qualification.envelope.format}`
    );
  }

  if (profile.qualifiesAnimated === true) {
    return refuse('profile-mismatch', 'the profile claims animation support, which no receipt evidences');
  }
  // the measurement the profile cites is the runs these receipts record, and the review follows the evidence
  const cited = new Set(qualification.measurementRef.split(/[\s,;]+/).filter((t) => t !== ''));
  for (let i = 0; i < valid.length; i += 1) {
    const prov = valid[i]!.provenance;
    if (!cited.has(prov.runId)) {
      return refuse('profile-mismatch', `receipt ${i} run ${prov.runId} is not cited by the measurementRef`);
    }
    if (Date.parse(prov.collectedAt) > Date.parse(qualification.review.reviewedAt)) {
      return refuse('invalid-qualification', `receipt ${i} was collected after the review it is bound to`);
    }
  }

  // runtime
  const differs = sameRuntime(observed, qualification.runtime);
  if (differs !== undefined) {
    return refuse('runtime-mismatch', `the observed runtime differs from the reviewed runtime in ${differs}`);
  }
  for (let i = 0; i < valid.length; i += 1) {
    const receipt = valid[i]!;
    const env = receipt.environment;
    if (receipt.kind !== 'browser-measurement' || env === null) {
      return refuse(
        'receipt-not-qualifying',
        `receipt ${i} is a ${receipt.kind}: it proves a fixture, not decode memory`
      );
    }
    const asRuntime: QualificationRuntime = {
      browserName: env.browser.name,
      browserVersion: env.browser.version,
      build: env.build,
      backend: env.backend,
      decoderPath: env.decoderPath,
    };
    const rd = sameRuntime(asRuntime, qualification.runtime);
    if (rd !== undefined) return refuse('runtime-mismatch', `receipt ${i} was measured on another ${rd}`);
  }

  // receipt content
  for (let i = 0; i < valid.length; i += 1) {
    const receipt = valid[i]!;
    const phaseNames = receipt.phases.map((p) => p.name);
    for (const phase of qualification.requiredPhases) {
      if (!phaseNames.includes(phase))
        return refuse('receipt-not-qualifying', `receipt ${i} lacks required phase ${phase}`);
    }
    // The receipt's phases are the profile's, in order, with the same boundaries in every receipt: a phase the profile
    // does not model could hold the peak, and a different marker pair measures a different interval.
    if (!phaseNames.every((n, k) => n === qualification.requiredPhases[k])) {
      return refuse('receipt-not-qualifying', `receipt ${i} phases are not exactly the required phases, in order`);
    }
    const first = valid[0]!;
    for (let k = 0; k < receipt.phases.length; k += 1) {
      const a = receipt.phases[k]!;
      const b = first.phases[k]!;
      if (a.startMarker !== b.startMarker || a.endMarker !== b.endMarker) {
        return refuse('receipt-not-qualifying', `receipt ${i} phase ${a.name} has other markers than receipt 0`);
      }
    }
    for (const required of qualification.requiredMetrics) {
      const declared = receipt.metrics.find((m) => m.name === required.name);
      if (declared === undefined)
        return refuse('receipt-not-qualifying', `receipt ${i} lacks required metric ${required.name}`);
      const reference = first.metrics.find((m) => m.name === required.name);
      if (reference !== undefined && declared.source !== reference.source) {
        return refuse(
          'receipt-not-qualifying',
          `receipt ${i} metric ${required.name} has another source than receipt 0`
        );
      }
      if (declared.scope !== required.scope) {
        return refuse(
          'receipt-not-qualifying',
          `receipt ${i} metric ${required.name} has scope ${declared.scope}, not ${required.scope}`
        );
      }
    }
    if (receipt.repetitions < qualification.minRepetitions) {
      return refuse(
        'receipt-not-qualifying',
        `receipt ${i} has ${receipt.repetitions} repetitions, fewer than ${qualification.minRepetitions}`
      );
    }
    for (const run of receipt.runs) {
      for (const cell of run.observations) {
        const required =
          qualification.requiredPhases.includes(cell.phase) &&
          qualification.requiredMetrics.some((m) => m.name === cell.metric);
        if (required && cell.value === null) {
          return refuse(
            'receipt-not-qualifying',
            `receipt ${i} run ${run.run}: ${cell.phase}/${cell.metric} was not observed (${cell.unobservable ?? 'no reason'})`
          );
        }
      }
    }
    if (qualification.claimsUpperBound && !receipt.claims.browserPeak) {
      return refuse(
        'receipt-not-qualifying',
        `receipt ${i} does not claim a browser peak, but the qualification claims an upper bound`
      );
    }
  }

  // coverage: no extrapolation
  // A fixture is its content, not the producer's label for it.
  const fixtureIds = new Set(
    valid.map((r) => `${r.fixture.width}x${r.fixture.height}:${r.fixture.encodedBytes}:${r.fixture.fingerprint}`)
  );
  if (fixtureIds.size < qualification.minDistinctFixtures) {
    return refuse(
      'coverage',
      `${fixtureIds.size} distinct fixtures measured, ${qualification.minDistinctFixtures} required`
    );
  }
  let minPixels = Number.POSITIVE_INFINITY;
  let maxPixels = 0;
  let maxWidth = 0;
  let maxHeight = 0;
  let minEncoded = Number.POSITIVE_INFINITY;
  let maxEncoded = 0;
  try {
    for (const r of valid) {
      const pixels = checkedMul(r.fixture.width, r.fixture.height);
      minPixels = Math.min(minPixels, pixels);
      maxPixels = Math.max(maxPixels, pixels);
      maxWidth = Math.max(maxWidth, r.fixture.width);
      maxHeight = Math.max(maxHeight, r.fixture.height);
      minEncoded = Math.min(minEncoded, r.fixture.encodedBytes);
      maxEncoded = Math.max(maxEncoded, r.fixture.encodedBytes);
    }
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    return refuse('coverage', error.message);
  }
  const env = qualification.envelope;
  if (env.maxPixels > maxPixels)
    return refuse('coverage', `envelope maxPixels ${env.maxPixels} exceeds the largest measured ${maxPixels}`);
  if (env.minPixels < minPixels)
    return refuse('coverage', `envelope minPixels ${env.minPixels} is below the smallest measured ${minPixels}`);
  if (env.maxWidth > maxWidth)
    return refuse('coverage', `envelope maxWidth ${env.maxWidth} exceeds the widest measured ${maxWidth}`);
  if (env.maxHeight > maxHeight)
    return refuse('coverage', `envelope maxHeight ${env.maxHeight} exceeds the tallest measured ${maxHeight}`);
  if (env.minEncodedBytes < minEncoded) {
    return refuse(
      'coverage',
      `envelope minEncodedBytes ${env.minEncodedBytes} is below the smallest measured ${minEncoded}`
    );
  }
  if (env.maxEncodedBytes > maxEncoded) {
    return refuse(
      'coverage',
      `envelope maxEncodedBytes ${env.maxEncodedBytes} exceeds the largest measured ${maxEncoded}`
    );
  }

  // request inside the envelope
  if (request.format !== env.format)
    return refuse('out-of-envelope', `format ${show(request.format)} is not ${env.format}`);
  if (request.animated !== false)
    return refuse('out-of-envelope', `animated is ${show(request.animated)}: the envelope is static only`);
  const { width, height, encodedBytes } = request;
  if (!isPositive(width) || !isPositive(height))
    return refuse('out-of-envelope', 'width and height must be positive safe integers');
  if (!isCount(encodedBytes)) return refuse('out-of-envelope', 'encodedBytes must be a non-negative safe integer');
  let requestPixels: number;
  try {
    requestPixels = checkedMul(width, height);
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    return refuse('out-of-envelope', error.message);
  }
  if (width > env.maxWidth) return refuse('out-of-envelope', `width ${width} exceeds ${env.maxWidth}`);
  if (height > env.maxHeight) return refuse('out-of-envelope', `height ${height} exceeds ${env.maxHeight}`);
  if (requestPixels > env.maxPixels)
    return refuse('out-of-envelope', `${requestPixels} pixels exceeds ${env.maxPixels}`);
  if (requestPixels < env.minPixels)
    return refuse('out-of-envelope', `${requestPixels} pixels is below ${env.minPixels}`);
  if (encodedBytes < env.minEncodedBytes)
    return refuse('out-of-envelope', `${encodedBytes} encoded bytes is below ${env.minEncodedBytes}`);
  if (encodedBytes > env.maxEncodedBytes)
    return refuse('out-of-envelope', `${encodedBytes} encoded bytes exceeds ${env.maxEncodedBytes}`);

  // the plan: the planner sees the checked copy, never the caller's object
  const outcome = planDecodePeak(request as unknown as DecodeRequest, profile as unknown as DecodeProfile);
  if (outcome.kind !== 'planned') {
    return { kind: 'plan-refused', detail: outcome.detail, refusal: outcome as DecodePlanRefusal };
  }
  return {
    kind: 'qualified',
    plan: outcome,
    binding: {
      profileDigest: actualProfileDigest,
      receiptDigests: [...digests],
      runtime: { ...qualification.runtime },
      claimsUpperBound: qualification.claimsUpperBound,
      requiredMetrics: qualification.requiredMetrics.map((m) => ({ ...m })),
      reviewer: qualification.review.reviewer,
    },
  };
}
