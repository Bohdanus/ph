import { describe, expect, it } from 'vitest';

import type { AdapterRecord } from '../adapter-record.ts';
import {
  buildRunSummary,
  describeCheck,
  describeCoverage,
  evaluateCheck,
  GPU_HARNESS_SUMMARY_SCHEMA,
  GPU_HARNESS_SUMMARY_VERSION,
  NOT_BUILT,
  type CheckSpec,
  type RunSummaryInput,
} from '../summary.ts';

const spec = (overrides: Partial<CheckSpec> = {}): CheckSpec => ({
  chart: 'seam-torture',
  check: 'max boundary discontinuity',
  tier: 'strict',
  ranOn: 'cpu',
  metric: 'discontinuity',
  comparator: '<',
  tolerance: 5e-4,
  ...overrides,
});

const ADAPTER: AdapterRecord = {
  status: 'available',
  kind: 'software',
  kindBasis: 'fallback-flag',
  isFallbackAdapter: true,
  vendor: 'google',
  architecture: 'swiftshader',
  description: '',
  features: ['subgroups', 'timestamp-query'],
  shaderF16: false,
  maxTextureDimension2D: 8192,
  maxComputeWorkgroupStorageSize: 32768,
};

const input = (checks: RunSummaryInput['checks'], extra: Partial<RunSummaryInput> = {}): RunSummaryInput => ({
  generatedAt: '2026-12-12T12:00:00.000Z',
  profile: 'software',
  strictAdapter: true,
  adapter: ADAPTER,
  checks,
  ...extra,
});

describe('evaluateCheck: the four comparators at their boundaries', () => {
  it('"<" passes below the tolerance and FAILS at it', () => {
    expect(evaluateCheck(spec({ comparator: '<', tolerance: 5e-4 }), 4.99e-4).passed).toBe(true);
    expect(evaluateCheck(spec({ comparator: '<', tolerance: 5e-4 }), 5e-4).passed).toBe(false);
    expect(evaluateCheck(spec({ comparator: '<', tolerance: 5e-4 }), 6e-4).passed).toBe(false);
  });

  it('"<=" passes at the tolerance and fails above it', () => {
    expect(evaluateCheck(spec({ comparator: '<=', tolerance: 0.1 }), 0.1).passed).toBe(true);
    expect(evaluateCheck(spec({ comparator: '<=', tolerance: 0.1 }), 0.1000001).passed).toBe(false);
    expect(evaluateCheck(spec({ comparator: '<=', tolerance: 0.1 }), 0).passed).toBe(true);
  });

  it('">=" passes at the tolerance and fails below it', () => {
    expect(evaluateCheck(spec({ comparator: '>=', tolerance: 329 }), 329).passed).toBe(true);
    expect(evaluateCheck(spec({ comparator: '>=', tolerance: 329 }), 328).passed).toBe(false);
    expect(evaluateCheck(spec({ comparator: '>=', tolerance: 329 }), 1311).passed).toBe(true);
  });

  it('"==" passes only on equality', () => {
    expect(evaluateCheck(spec({ comparator: '==', tolerance: 1311 }), 1311).passed).toBe(true);
    expect(evaluateCheck(spec({ comparator: '==', tolerance: 1311 }), 1310).passed).toBe(false);
    expect(evaluateCheck(spec({ comparator: '==', tolerance: 1311 }), 1312).passed).toBe(false);
  });
});

describe('evaluateCheck: failing closed', () => {
  it('fails a NaN measurement under every comparator', () => {
    for (const comparator of ['<', '<=', '>=', '=='] as const) {
      const result = evaluateCheck(spec({ comparator }), Number.NaN);
      expect(result.passed, comparator).toBe(false);
      expect(result.measured).toBeNull();
      expect(result.measuredText).toBe('NaN');
      expect(result.reason).toContain('NaN');
    }
  });

  it('lets Infinity satisfy ">=" (a PSNR of identical images) and fail "<="', () => {
    const psnr = evaluateCheck(spec({ metric: 'psnr', comparator: '>=', tolerance: 60, unit: 'dB' }), Infinity);
    expect(psnr.passed).toBe(true);
    expect(psnr.measured).toBeNull(); // JSON cannot carry Infinity
    expect(psnr.measuredText).toBe('Infinity');
    expect(evaluateCheck(spec({ comparator: '<=', tolerance: 1 }), Infinity).passed).toBe(false);
  });

  it('fails negative infinity under every comparator: no metric of the harness can produce it', () => {
    for (const comparator of ['<', '<=', '>=', '=='] as const) {
      const result = evaluateCheck(spec({ comparator, tolerance: 100 }), Number.NEGATIVE_INFINITY);
      expect(result.passed, comparator).toBe(false);
      expect(result.measured).toBeNull();
      expect(result.measuredText).toBe('-Infinity');
      expect(result.reason).toContain('negative infinity');
    }
  });

  it('refuses a strict tolerance on a GPU output: strict is for CPU references', () => {
    const result = evaluateCheck(spec({ tier: 'strict', ranOn: 'gpu', comparator: '<=', tolerance: 1 }), 0);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain('CPU references only');
    // The same measurement as a tolerant GPU check passes.
    expect(evaluateCheck(spec({ tier: 'tolerant', ranOn: 'gpu', comparator: '<=', tolerance: 1 }), 0).passed).toBe(
      true
    );
    // And a tolerant check on the CPU is allowed.
    expect(evaluateCheck(spec({ tier: 'tolerant', ranOn: 'cpu', comparator: '<=', tolerance: 1 }), 0).passed).toBe(
      true
    );
  });

  it('refuses a tolerance that is not a finite number', () => {
    for (const tolerance of [Number.NaN, Infinity, -Infinity]) {
      const result = evaluateCheck(spec({ comparator: '<=', tolerance }), 0);
      expect(result.passed).toBe(false);
      expect(result.reason).toContain('tolerance');
    }
  });

  it('keeps the spec fields on the result and records no reason for a plain pass or fail', () => {
    const result = evaluateCheck(spec({ unit: 'px' }), 0.25);
    expect(result).toMatchObject({ chart: 'seam-torture', tier: 'strict', ranOn: 'cpu', unit: 'px', measured: 0.25 });
    expect(result.reason).toBeNull();
  });
});

describe('describeCheck', () => {
  it('names the chart, the check, the tier, the metric, the measured value and the tolerance', () => {
    const line = describeCheck(evaluateCheck(spec({ unit: 'px' }), 0.0123));
    expect(line).toBe(
      'seam-torture / max boundary discontinuity [strict, cpu]: discontinuity measured 0.0123 px, required < 0.0005 px'
    );
  });

  it('appends the reason when there is one', () => {
    const line = describeCheck(evaluateCheck(spec(), Number.NaN));
    expect(line).toContain('measured NaN');
    expect(line).toContain('(the measurement is NaN');
  });
});

describe('buildRunSummary', () => {
  const passing = evaluateCheck(spec(), 0);
  const failing = evaluateCheck(
    spec({
      chart: 'micro-ramp',
      check: 'distinct unorm16 codes',
      metric: 'distinct codes',
      comparator: '==',
      tolerance: 1311,
    }),
    6
  );
  const advisoryMiss = evaluateCheck(
    spec({
      chart: 'timing',
      check: 'seam dispatch',
      tier: 'advisory',
      ranOn: 'gpu',
      metric: 'ms',
      comparator: '<=',
      tolerance: 4,
      unit: 'ms',
    }),
    90
  );

  it('passes a run whose checks all passed, with the schema, the version and the totals', () => {
    const summary = buildRunSummary(input([passing]));
    expect(summary.schema).toBe('ph-gpu-harness-summary');
    expect(summary.version).toBe(1);
    expect(GPU_HARNESS_SUMMARY_SCHEMA).toBe('ph-gpu-harness-summary');
    expect(GPU_HARNESS_SUMMARY_VERSION).toBe(1);
    expect(summary.passed).toBe(true);
    expect(summary.failures).toEqual([]);
    expect(summary.totals).toEqual({ checks: 1, passed: 1, failed: 0, advisoryMissed: 0, skipped: 0 });
  });

  it('fails a run with a failing check and names its chart, its tolerance and the measured value', () => {
    const summary = buildRunSummary(input([passing, failing]));
    expect(summary.passed).toBe(false);
    expect(summary.failures).toHaveLength(1);
    const line = summary.failures[0]!;
    expect(line).toContain('micro-ramp');
    expect(line).toContain('distinct unorm16 codes');
    expect(line).toContain('measured 6');
    expect(line).toContain('required == 1311');
    expect(summary.totals).toMatchObject({ checks: 2, passed: 1, failed: 1 });
  });

  it('lists every failure, in the order of the checks', () => {
    const second = evaluateCheck(
      spec({ chart: 'slanted-edge', check: 'rise', comparator: '<=', tolerance: 0.05 }),
      0.4
    );
    const summary = buildRunSummary(input([failing, passing, second]));
    expect(summary.failures).toHaveLength(2);
    expect(summary.failures[0]).toContain('micro-ramp');
    expect(summary.failures[1]).toContain('slanted-edge');
  });

  it('keeps an advisory miss out of the failures: it is listed apart and never fails the run', () => {
    const summary = buildRunSummary(input([passing, advisoryMiss]));
    expect(summary.passed).toBe(true);
    expect(summary.failures).toEqual([]);
    expect(summary.advisoryMisses).toHaveLength(1);
    expect(summary.advisoryMisses[0]).toContain('timing / seam dispatch');
    expect(summary.advisoryMisses[0]).toContain('measured 90 ms');
    expect(summary.totals).toMatchObject({ checks: 2, passed: 1, failed: 0, advisoryMissed: 1 });
  });

  it('does not pass a run with no checks: nothing was verified', () => {
    const summary = buildRunSummary(input([]));
    expect(summary.passed).toBe(false);
    expect(summary.failures).toEqual(['no checks were recorded: nothing was verified']);
    expect(summary.totals.checks).toBe(0);
  });

  it('a run of only advisory checks that all passed is still a run with a check', () => {
    const fine = evaluateCheck(spec({ tier: 'advisory', ranOn: 'gpu', comparator: '<=', tolerance: 4 }), 2);
    expect(buildRunSummary(input([fine])).passed).toBe(true);
  });

  it('records the adapter, the profile, the strictness, the skips, the not-built list and the environment', () => {
    const summary = buildRunSummary(
      input([passing], {
        skipped: [{ name: 'webgl2 forced run', reason: 'the application has no backend switch' }],
        notBuilt: ['chart: siemens-star'],
        environment: { userAgent: 'HeadlessChrome/158' },
      })
    );
    expect(summary.adapter).toEqual(ADAPTER);
    expect(summary.profile).toBe('software');
    expect(summary.strictAdapter).toBe(true);
    expect(summary.generatedAt).toBe('2026-12-12T12:00:00.000Z');
    expect(summary.skipped).toEqual([{ name: 'webgl2 forced run', reason: 'the application has no backend switch' }]);
    expect(summary.notBuilt).toEqual(['chart: siemens-star']);
    expect(summary.environment).toEqual({ userAgent: 'HeadlessChrome/158' });
    expect(summary.totals.skipped).toBe(1);
  });

  it('is pure and deterministic: the same input gives the same document, and the input is not changed', () => {
    const checks = [passing, failing];
    const snapshot = JSON.stringify(checks);
    const a = buildRunSummary(input(checks));
    const b = buildRunSummary(input(checks));
    expect(a).toEqual(b);
    expect(JSON.stringify(checks)).toBe(snapshot);
    a.checks[0]!.chart = 'mutated';
    a.notBuilt.push('x');
    expect(checks[0]!.chart).toBe('seam-torture');
    expect(buildRunSummary(input(checks)).notBuilt).toEqual([]);
  });

  it('survives a JSON round trip unchanged: nothing in it is NaN, Infinity or undefined', () => {
    const infinite = evaluateCheck(spec({ metric: 'psnr', comparator: '>=', tolerance: 60 }), Infinity);
    const nan = evaluateCheck(spec(), Number.NaN);
    const summary = buildRunSummary(
      input([passing, failing, advisoryMiss, infinite, nan], { skipped: [{ name: 'a', reason: 'b' }] })
    );
    expect(JSON.parse(JSON.stringify(summary))).toEqual(summary);
  });

  it('records a run with no adapter and a failed adapter check as a failed run', () => {
    const none: AdapterRecord = { status: 'none', reason: 'no-adapter' };
    const adapterCheck = evaluateCheck(
      {
        chart: 'harness',
        check: 'adapter present',
        tier: 'strict',
        ranOn: 'cpu',
        metric: 'adapters',
        comparator: '>=',
        tolerance: 1,
      },
      0
    );
    const summary = buildRunSummary(input([adapterCheck], { adapter: none }));
    expect(summary.passed).toBe(false);
    expect(summary.adapter).toEqual(none);
    expect(summary.failures[0]).toContain('harness / adapter present');
  });
});

describe('NOT_BUILT', () => {
  it('lists what this version leaves out, so a green run cannot be read as complete', () => {
    const text = NOT_BUILT.join('\n');
    for (const word of [
      'chaos injector',
      'OPFS',
      'WebGL2-forced',
      'millisecond',
      'GPU memory',
      'Linux and Windows',
      'colorimetric',
      'no-corner-halo',
      'application',
    ]) {
      expect(text.toLowerCase()).toContain(word.toLowerCase());
    }
  });

  it('no longer lists a chart pass 2 built, and names no missing chart by the old "chart:" prefix', () => {
    expect(NOT_BUILT.filter((entry) => entry.startsWith('chart:'))).toEqual([]);
    const text = NOT_BUILT.join('\n').toLowerCase();
    expect(text).not.toContain('five-x-clipped');
    expect(text).not.toContain('hair-over-cyan-cutout');
    expect(text).not.toContain('macbeth-and-skin-tone-ramp');
    expect(text).not.toContain('the cpu reference is built');
  });

  it('does not list what pass 3 built as missing, and says what is still missing about it', () => {
    const text = NOT_BUILT.join('\n');
    // Built: the 200-stroke leak audit, pointercancel after four dabs, the WebGL2 profile of the harness.
    expect(text).not.toContain('leak audit through 200 strokes and 200 undo/redo');
    expect(text).not.toContain('pointercancel after 4 dabs');
    expect(text).not.toContain('WebGL2-forced run (the application has no backend switch)');
    expect(text).toContain(
      'built: device.destroy then acquireDevice recovery, and pointer chaos on the real brush path'
    );
    expect(text).toContain('device.destroy mid-stroke');
    expect(text).toContain('memory.grow');
    expect(text).toContain('QuotaExceededError');
    expect(text).toContain('GPU memory and native backing stores are not measured');
    expect(text).toContain('resident memory of the browser is advisory only');
  });

  it('keeps the entries the harness still cannot cover: 9 entries, none empty, none repeated', () => {
    expect(NOT_BUILT).toHaveLength(9);
    expect(new Set(NOT_BUILT).size).toBe(NOT_BUILT.length);
    for (const entry of NOT_BUILT) expect(entry.trim().length).toBeGreaterThan(10);
  });
});

describe('describeCoverage: what a green run actually verified (PEWORK-366)', () => {
  const cpu = (measured = 0, over: Partial<CheckSpec> = {}) =>
    evaluateCheck(spec({ tier: 'strict', ranOn: 'cpu', comparator: '<=', tolerance: 0, ...over }), measured);
  const gpu = (measured = 0, over: Partial<CheckSpec> = {}) =>
    evaluateCheck(spec({ tier: 'tolerant', ranOn: 'gpu', comparator: '<=', tolerance: 0.01, ...over }), measured);
  const advisory = (measured: number, over: Partial<CheckSpec> = {}) =>
    evaluateCheck(
      spec({ tier: 'advisory', ranOn: 'gpu', metric: 'ms', comparator: '<=', tolerance: 5, ...over }),
      measured
    );
  const NO_ADAPTER: AdapterRecord = { status: 'none', reason: 'no-adapter' };
  const coverage = (checks: RunSummaryInput['checks'], extra: Partial<RunSummaryInput> = {}) =>
    describeCoverage({ checks, adapter: ADAPTER, ...extra });

  it('a run with no check at all, and one where everything was skipped, verified nothing required', () => {
    expect(coverage([])).toMatchObject({
      class: 'no-required-check',
      required: { total: 0, cpu: 0, gpu: 0, failed: 0 },
      advisory: { total: 0, missed: 0 },
      skipped: 0,
      gpuEvidence: null,
    });
    const skipped = [
      { name: 'micro-ramp', reason: 'no WebGPU adapter' },
      { name: 'seam torture', reason: 'no WebGPU adapter' },
    ];
    expect(coverage([], { skipped })).toMatchObject({ class: 'no-required-check', skipped: 2 });
  });

  it('an advisory-only run, passing or failing, is NOT correctness: the existing `passed` is true, the class says why that is thin', () => {
    for (const measured of [1, 50]) {
      const checks = [advisory(measured)];
      const summary = buildRunSummary(input(checks));
      // the case this slice exists for: the run "passed" with only a timing that may even have missed
      expect(summary.passed).toBe(true);
      expect(coverage(checks)).toMatchObject({
        class: 'no-required-check',
        required: { total: 0, cpu: 0, gpu: 0, failed: 0 },
        advisory: { total: 1, missed: measured > 5 ? 1 : 0 },
      });
    }
    // while the same inputs with NO check are a failed run: the two never looked alike in `passed`
    expect(buildRunSummary(input([])).passed).toBe(false);
  });

  it('required checks that all ran on the CPU are cpu-only: no GPU evidence, none claimed', () => {
    const report = coverage([cpu(), cpu(0, { check: 'second' }), advisory(1)]);
    expect(report).toMatchObject({
      class: 'cpu-only',
      required: { total: 2, cpu: 2, gpu: 0, failed: 0 },
      advisory: { total: 1, missed: 0 },
      gpuEvidence: null,
    });
  });

  it('a passing GPU required check is gpu, labelled with the adapter that really ran it, and nothing more', () => {
    const report = coverage([cpu(), gpu()]);
    expect(report).toMatchObject({ class: 'gpu', required: { total: 2, cpu: 1, gpu: 1, failed: 0 } });
    expect(report.gpuEvidence).toContain('software adapter');
    expect(report.gpuEvidence).toContain('google swiftshader');
    expect(report.gpuEvidence).toContain('fallback-flag');
    // the label comes from the record given, so a hardware record gives a hardware label, never an invented device
    const hardware: AdapterRecord = {
      ...(ADAPTER as Extract<AdapterRecord, { status: 'available' }>),
      kind: 'hardware',
      kindBasis: 'not-labelled-software',
      isFallbackAdapter: false,
      vendor: 'apple',
      architecture: 'metal-3',
      description: 'Apple M2',
    };
    const labelled = coverage([gpu()], { adapter: hardware }).gpuEvidence ?? '';
    expect(labelled).toContain('hardware adapter');
    expect(labelled).toContain('apple metal-3 Apple M2');
    expect(labelled).not.toContain('software adapter');
    expect(labelled).toContain('not-labelled-software');
  });

  it('a failed required check is failed-required, whatever else passed, GPU evidence included', () => {
    expect(coverage([cpu(), gpu(), cpu(1, { check: 'broken' })])).toMatchObject({
      class: 'failed-required',
      required: { total: 3, cpu: 2, gpu: 1, failed: 1 },
    });
    expect(coverage([gpu(1)])).toMatchObject({
      class: 'failed-required',
      required: { total: 1, cpu: 0, gpu: 1, failed: 1 },
    });
  });

  it('a passing advisory timing does not rescue a failed required check, and a missed one does not fail a good run', () => {
    expect(coverage([advisory(1), cpu(1)]).class).toBe('failed-required');
    expect(coverage([advisory(99), cpu(), gpu()])).toMatchObject({ class: 'gpu', advisory: { total: 1, missed: 1 } });
  });

  it('judges the results the harness really produces: a NaN, an invalid tier or a bad tolerance is a failed required check', () => {
    expect(coverage([cpu(Number.NaN)]).class).toBe('failed-required');
    // a strict tier on the GPU is refused by evaluateCheck itself: it counts as a failed GPU requirement
    const strictOnGpu = evaluateCheck(spec({ tier: 'strict', ranOn: 'gpu' }), 0);
    expect(strictOnGpu.passed).toBe(false);
    expect(coverage([strictOnGpu])).toMatchObject({ class: 'failed-required', required: { gpu: 1, failed: 1 } });
    expect(coverage([gpu(0, { tolerance: Number.NaN })]).class).toBe('failed-required');
  });

  it('flags GPU checks recorded with no adapter record instead of labelling an adapter that is not there', () => {
    const report = coverage([gpu()], { adapter: NO_ADAPTER });
    expect(report.class).toBe('gpu');
    expect(report.gpuEvidence).toContain('no adapter record');
    expect(report.gpuEvidence).toContain('no-adapter');
    // the note must not claim an adapter that the run does not have (PEMSG-1882)
    expect(report.note).toContain('no adapter record');
    expect(report.note).toContain('unverified');
    expect(report.note).toContain('nothing here is a hardware claim');
    expect(report.note).not.toContain('adapter named here');
    // with a record the same class keeps the note that points at it
    expect(coverage([gpu()]).note).toContain('adapter named here');
    expect(coverage([gpu()]).note).not.toContain('unverified');
  });

  it('a missing adapter record changes the note only of a run whose required checks include a GPU one', () => {
    for (const checks of [[], [advisory(1)], [cpu()], [cpu(), cpu(1, { check: 'broken' })], [gpu(1)]]) {
      expect(coverage(checks, { adapter: NO_ADAPTER }).note).toBe(coverage(checks).note);
    }
  });

  it('says in one line what the class means, and the line never promises more than the class', () => {
    const notes = {
      none: coverage([]).note,
      cpu: coverage([cpu()]).note,
      gpu: coverage([gpu()]).note,
      failed: coverage([cpu(1)]).note,
    };
    expect(notes.none).toMatch(/no required check/i);
    expect(notes.cpu).toMatch(/CPU/);
    expect(notes.cpu).not.toMatch(/GPU (was|were) verified/i);
    expect(notes.gpu).toMatch(/GPU/);
    // the GPU note must not borrow the CPU-only wording, and the CPU-only note must say what it does not verify
    expect(notes.gpu).not.toMatch(/CPU/);
    expect(notes.cpu).toMatch(/nothing here verifies a GPU/);
    expect(notes.failed).toMatch(/failed/i);
    expect(new Set(Object.values(notes)).size).toBe(4);
    for (const note of Object.values(notes)) expect(note).not.toContain('\n');
  });

  it('is pure, total and JSON-safe: the input is not changed and the same input gives the same report', () => {
    const run = { checks: Object.freeze([cpu(), gpu(), advisory(9)]), adapter: ADAPTER, skipped: Object.freeze([]) };
    const first = describeCoverage(run);
    expect(describeCoverage(run)).toEqual(first);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });

  it('adds nothing to the summary document and changes no exit behaviour: the existing report is what it was', () => {
    const summary = buildRunSummary(input([cpu(), advisory(99)]));
    expect(Object.keys(summary).sort()).toEqual(
      [
        'adapter',
        'advisoryMisses',
        'checks',
        'environment',
        'failures',
        'generatedAt',
        'notBuilt',
        'passed',
        'profile',
        'schema',
        'skipped',
        'strictAdapter',
        'totals',
        'version',
      ].sort()
    );
    expect(summary.passed).toBe(true);
    expect(summary.advisoryMisses).toHaveLength(1);
  });
});
