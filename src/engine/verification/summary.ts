/**
 * The per-run summary of the GPU verification harness (PEWORK-213).
 *
 * One JSON document per run, versioned, holding every check that ran, the adapter it ran on, what
 * was skipped and why, and what the harness does not cover yet. The builder is pure: the caller
 * supplies the timestamp, so the same inputs give the same document.
 *
 * Two-tier tolerance rule (also in docs/implementation/ph-gpu-verification-harness.md):
 *  - `strict`: a CPU reference. Results are deterministic, so the tolerance is as tight as the
 *    check's own definition allows (often 0). A strict check must have run on the CPU; a strict
 *    check that claims to have run on the GPU is itself a failure, because GPU arithmetic differs
 *    from a CPU's in the last bits and a strict tolerance on it would be either false or luck.
 *  - `tolerant`: a GPU output. The tolerance is stated per check and written beside the check.
 *  - `advisory`: a measurement that cannot gate (timings on a software adapter are not hardware
 *    timings). A miss is listed under `advisoryMisses` and never fails the run.
 *
 * A measurement that is NaN fails closed, whatever the comparator. A run with no checks does not
 * pass: nothing was verified.
 */
import type { AdapterRecord } from './adapter-record.ts';

export const GPU_HARNESS_SUMMARY_SCHEMA = 'ph-gpu-harness-summary';
export const GPU_HARNESS_SUMMARY_VERSION = 1 as const;

export type ToleranceTier = 'strict' | 'tolerant' | 'advisory';
export type RanOn = 'cpu' | 'gpu';
export type Comparator = '<=' | '<' | '>=' | '==';

/** What a check measures and what it must satisfy. */
export type CheckSpec = {
  /** The chart, harness area or scenario, e.g. `micro-ramp`. */
  chart: string;
  /** The assertion within it, e.g. `distinct unorm16 codes`. */
  check: string;
  tier: ToleranceTier;
  ranOn: RanOn;
  /** What the number is, e.g. `max abs delta`. */
  metric: string;
  comparator: Comparator;
  tolerance: number;
  /** Unit text appended in messages, e.g. `px` or `dB`. */
  unit?: string;
};

export type CheckResult = CheckSpec & {
  /** The number measured; null when it is not finite (see `measuredText`). */
  measured: number | null;
  /** The measurement as text: `0.00031`, `Infinity`, `NaN`. */
  measuredText: string;
  passed: boolean;
  /** Why a check failed for a reason other than the comparison; null otherwise. */
  reason: string | null;
};

function holds(comparator: Comparator, measured: number, tolerance: number): boolean {
  switch (comparator) {
    case '<=':
      return measured <= tolerance;
    case '<':
      return measured < tolerance;
    case '>=':
      return measured >= tolerance;
    case '==':
      return measured === tolerance;
  }
}

/** Judges one measurement against its spec. Never throws. */
export function evaluateCheck(spec: CheckSpec, measured: number): CheckResult {
  const measuredText = String(measured);
  const finiteOrNull = Number.isFinite(measured) ? measured : null;
  const base = { ...spec, measured: finiteOrNull, measuredText };
  if (Number.isNaN(measured)) {
    return { ...base, passed: false, reason: 'the measurement is NaN (the comparison could not be made)' };
  }
  // No metric of the harness can be negative infinity (deltas are absolute values, PSNR is infinite
  // only upward), so a -Infinity is a defect upstream; under `<` or `<=` it would otherwise pass.
  // Positive infinity is a real answer (the PSNR of identical images) and is left to the comparator.
  if (measured === Number.NEGATIVE_INFINITY) {
    return {
      ...base,
      passed: false,
      reason: 'the measurement is negative infinity, which no metric of the harness can produce',
    };
  }
  if (!Number.isFinite(spec.tolerance)) {
    return { ...base, passed: false, reason: 'the tolerance is not a finite number' };
  }
  if (spec.tier === 'strict' && spec.ranOn !== 'cpu') {
    return {
      ...base,
      passed: false,
      reason: 'a strict tolerance applies to CPU references only; a GPU output is tolerant',
    };
  }
  return { ...base, passed: holds(spec.comparator, measured, spec.tolerance), reason: null };
}

/** One line naming the chart, the check, the tolerance and the measured value. */
export function describeCheck(result: CheckResult): string {
  const unit = result.unit ? ` ${result.unit}` : '';
  const head = `${result.chart} / ${result.check} [${result.tier}, ${result.ranOn}]`;
  const body = `${result.metric} measured ${result.measuredText}${unit}, required ${result.comparator} ${result.tolerance}${unit}`;
  return result.reason ? `${head}: ${body} (${result.reason})` : `${head}: ${body}`;
}

export type SkippedEntry = { name: string; reason: string };

export type RunSummaryInput = {
  /** ISO 8601 time the summary was built. Supplied by the caller so the builder stays pure. */
  generatedAt: string;
  /** The launch profile the run used. */
  profile: string;
  /** Whether the run was strict about having a GPU adapter. */
  strictAdapter: boolean;
  adapter: AdapterRecord;
  checks: readonly CheckResult[];
  skipped?: readonly SkippedEntry[];
  /** Charts and scenarios this harness version does not cover. */
  notBuilt?: readonly string[];
  /** Free-form facts about the run, e.g. the user agent. */
  environment?: Readonly<Record<string, string>>;
};

export type RunSummary = {
  schema: typeof GPU_HARNESS_SUMMARY_SCHEMA;
  version: typeof GPU_HARNESS_SUMMARY_VERSION;
  generatedAt: string;
  profile: string;
  strictAdapter: boolean;
  adapter: AdapterRecord;
  environment: Record<string, string>;
  checks: CheckResult[];
  skipped: SkippedEntry[];
  notBuilt: string[];
  /** One line per failing non-advisory check, from `describeCheck`. */
  failures: string[];
  /** One line per advisory check that missed its figure; these never fail the run. */
  advisoryMisses: string[];
  totals: { checks: number; passed: number; failed: number; advisoryMissed: number; skipped: number };
  passed: boolean;
};

/** The checks that make a run fail: non-advisory and not passed. */
const gating = (result: CheckResult): boolean => result.tier !== 'advisory';

/** Builds the summary document. Pure and total. */
export function buildRunSummary(input: RunSummaryInput): RunSummary {
  const checks = input.checks.map((check) => ({ ...check }));
  const failing = checks.filter((check) => gating(check) && !check.passed);
  const advisory = checks.filter((check) => !gating(check) && !check.passed);
  const failures = failing.map(describeCheck);
  if (checks.length === 0) failures.push('no checks were recorded: nothing was verified');
  return {
    schema: GPU_HARNESS_SUMMARY_SCHEMA,
    version: GPU_HARNESS_SUMMARY_VERSION,
    generatedAt: input.generatedAt,
    profile: input.profile,
    strictAdapter: input.strictAdapter,
    adapter: input.adapter,
    environment: { ...(input.environment ?? {}) },
    checks,
    skipped: (input.skipped ?? []).map((entry) => ({ ...entry })),
    notBuilt: [...(input.notBuilt ?? [])],
    failures,
    advisoryMisses: advisory.map(describeCheck),
    totals: {
      checks: checks.length,
      passed: checks.filter((check) => check.passed).length,
      failed: failing.length,
      advisoryMissed: advisory.length,
      skipped: (input.skipped ?? []).length,
    },
    passed: failures.length === 0,
  };
}

/** What a run verified that can fail it (PEWORK-366). */
export type CoverageClass =
  /** No non-advisory check: only advisory measurements, or none, or everything skipped. */
  | 'no-required-check'
  /** At least one non-advisory check failed. */
  | 'failed-required'
  /** Every non-advisory check passed and every one of them ran on the CPU. */
  | 'cpu-only'
  /** Every non-advisory check passed and at least one of them ran on the GPU. */
  | 'gpu';

export type CoverageReport = {
  class: CoverageClass;
  /** The non-advisory checks, which are the ones that gate the run. */
  required: { total: number; cpu: number; gpu: number; failed: number };
  /** The advisory measurements: listed, never gating. */
  advisory: { total: number; missed: number };
  skipped: number;
  /** The adapter the GPU checks ran on, as the record states it; null when no required GPU check ran. */
  gpuEvidence: string | null;
  /** One line saying what the class does and does not mean. */
  note: string;
};

const COVERAGE_NOTES: Record<CoverageClass, string> = {
  'no-required-check':
    'no required check ran (only advisory measurements, none, or everything skipped): `passed` here says no gating check failed, not that anything was verified',
  'failed-required': 'a required check failed: the run did not verify what it was asked to',
  'cpu-only':
    'every required check passed, and all of them ran on the CPU: nothing here verifies a GPU output or a GPU adapter',
  gpu: 'every required check passed and at least one ran on the GPU, on the adapter named here (the evidence for that adapter only, not for any other device)',
};

/** The `gpu` note when the run holds no adapter record: the check says it ran on the GPU, nothing says which one. */
const GPU_NOTE_WITHOUT_ADAPTER =
  'every required check passed and at least one is marked as run on the GPU, but the run has no adapter record: which adapter ran it is unverified, and nothing here is a hardware claim';

function describeGpuEvidence(adapter: AdapterRecord): string {
  if (adapter.status !== 'available') {
    return `GPU checks are recorded but the run has no adapter record (${adapter.reason})`;
  }
  const device = [adapter.vendor, adapter.architecture, adapter.description].filter((part) => part !== '').join(' ');
  return `${adapter.kind} adapter (${device || 'unnamed'}), classified by ${adapter.kindBasis}`;
}

/**
 * What a run's `passed` really rests on. `passed` is true for a run whose only checks are advisory timings (even
 * missed ones), while a run with no check at all is false; so `passed` alone says "no gating check failed", not "a
 * required check ran". This separates the cases: no required check, a failed required check, CPU-only required
 * checks, and required checks on the GPU, and labels GPU evidence with the adapter the record names. It is a
 * separate pure view: the summary document, `passed` and the exit behaviour are unchanged, and advisory results stay
 * non-gating.
 */
export function describeCoverage(run: {
  checks: readonly CheckResult[];
  adapter: AdapterRecord;
  skipped?: readonly SkippedEntry[];
}): CoverageReport {
  const required = run.checks.filter(gating);
  const advisory = run.checks.filter((check) => !gating(check));
  const counts = {
    total: required.length,
    cpu: required.filter((check) => check.ranOn === 'cpu').length,
    gpu: required.filter((check) => check.ranOn === 'gpu').length,
    failed: required.filter((check) => !check.passed).length,
  };
  let coverage: CoverageClass;
  if (counts.total === 0) coverage = 'no-required-check';
  else if (counts.failed > 0) coverage = 'failed-required';
  else if (counts.gpu === 0) coverage = 'cpu-only';
  else coverage = 'gpu';
  return {
    class: coverage,
    required: counts,
    advisory: { total: advisory.length, missed: advisory.filter((check) => !check.passed).length },
    skipped: (run.skipped ?? []).length,
    gpuEvidence: counts.gpu > 0 ? describeGpuEvidence(run.adapter) : null,
    note:
      coverage === 'gpu' && run.adapter.status !== 'available' ? GPU_NOTE_WITHOUT_ADAPTER : COVERAGE_NOTES[coverage],
  };
}

/**
 * What this version of the harness does not cover. Listed in every summary so a green run is not read as complete.
 * Pass 2 built the Siemens star, the Macbeth fixture and skin ramp, the 5x clipped night chart, the hair over cyan and
 * the seam torture on the GPU. Pass 3 built, on the real application's CPU brush path, the pointer chaos cases and the
 * 200-stroke undo/redo leak audit, and a WebGL2-forced launch profile for the harness; what is still missing about each
 * of those is listed here instead of the thing itself.
 */
export const NOT_BUILT: readonly string[] = [
  'leak audit of OPFS slabs (the repository has no OPFS slab bitmap)',
  "the leak audit runs through the application's CPU brush and sees the JS heap, DOM nodes, event listeners and live canvas, OffscreenCanvas and ImageBitmap objects of the page; GPU memory and native backing stores are not measured, the resident memory of the browser is advisory only, and the application has no GPU stroke path to audit",
  'chaos injector, the cases that need code the repository does not have: device.destroy mid-stroke (no GPU stroke path), WASM memory.grow mid-solve (no WASM solver), QuotaExceededError at 95% arena fill (no arena) (built: device.destroy then acquireDevice recovery, and pointer chaos on the real brush path)',
  'WebGL2-forced run of the application itself (built: a launch profile that runs the harness without WebGPU, which skips every WebGPU-only check with a stated reason; the application has no backend switch)',
  'millisecond gates on hardware',
  'runs on Linux and Windows runners, and on adapters other than the Apple M-series and SwiftShader ones that were measured',
  "the new charts through the application's own filters, composite or export: the Siemens star and the seam torture use a harness blur, the Macbeth, night and hair fixtures a plain rgba16float store",
  'colorimetric validation of the Macbeth patch values (the table is an unverified approximation, used only as a fixture)',
  'seam torture on the GPU for the no-corner-halo variant, and for any kernel but the binomial blur of order 16',
];
