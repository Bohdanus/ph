import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AGGREGATE_STATUSES,
  ATTEMPT_STATUSES,
  OUTCOME_KINDS,
  classifyReportOutcomes,
  classifyTestOutcome,
  computePlaywrightOutcome,
} from '../lib/e2e-report-outcome.mjs';

/**
 * Pinned semantics: @playwright/test 1.65 `computeTestCaseOutcome` (playwright/lib/runner/index.js)
 * and the JSON reporter's `_serializeTest` / `_serializeTestSpec`:
 *
 *   interrupted attempt                       -> counted, but neither expected nor unexpected
 *   skipped attempt, expectedStatus skipped   -> skipped
 *   skipped attempt, any other expectedStatus -> did not run
 *   attempt.status === expectedStatus         -> expected
 *   any other attempt                         -> unexpected
 *   expected === 0 && unexpected === 0        -> "skipped"
 *   unexpected === 0                          -> "expected"
 *   expected === 0 && skipped === 0           -> "unexpected"
 *   otherwise                                 -> "flaky"
 *   spec.ok = outcome in {expected, flaky, skipped}
 *
 * Retries are not ordered: serial-suite retries re-run tests that already passed, so these
 * tests deliberately do not assert "failed then passed".
 */

const FIXTURE = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'e2e-skip-baseline-ci-reports.json'), 'utf8')
);

const attempt = (status, retry = 0) => ({ status, retry });
const test = (status, expectedStatus, attempts) => ({
  projectId: 'chromium',
  projectName: 'chromium',
  expectedStatus,
  status,
  results: attempts === undefined ? undefined : attempts.map((s, i) => attempt(s, i)),
});

/** A report with one file suite holding one spec per entry. */
const report = (tests, { stats, extra } = {}) => ({
  config: {},
  errors: [],
  stats: stats ?? { expected: 0, unexpected: 0, flaky: 0, skipped: 0 },
  suites: [
    {
      title: 'a/b.spec.ts',
      file: 'a/b.spec.ts',
      specs: tests.map((t, i) => ({
        title: `spec ${i}`,
        id: `id-${i}`,
        file: 'a/b.spec.ts',
        ...(extra ?? {}),
        tests: [t],
      })),
      suites: [],
    },
  ],
});

const only = (t, options) => classifyReportOutcomes(report([t]), options).tests[0];

describe('computePlaywrightOutcome mirrors the pinned computeTestCaseOutcome', () => {
  it.each([
    ['passed', [], 'skipped'],
    ['passed', ['passed'], 'expected'],
    ['passed', ['passed', 'passed'], 'expected'],
    ['passed', ['failed'], 'unexpected'],
    ['passed', ['failed', 'timedOut'], 'unexpected'],
    ['passed', ['failed', 'passed'], 'flaky'],
    ['passed', ['timedOut', 'passed'], 'flaky'],
    ['passed', ['passed', 'failed'], 'flaky'],
    ['passed', ['skipped'], 'skipped'],
    ['passed', ['interrupted'], 'skipped'],
    ['passed', ['failed', 'skipped'], 'unexpected'],
    ['passed', ['failed', 'failed', 'interrupted'], 'unexpected'],
    ['passed', ['passed', 'interrupted'], 'expected'],
    ['skipped', ['skipped'], 'skipped'],
    ['skipped', ['passed'], 'unexpected'],
    ['skipped', ['failed', 'skipped'], 'flaky'],
    ['failed', ['failed'], 'expected'],
    ['failed', ['passed'], 'unexpected'],
    ['failed', ['passed', 'failed'], 'flaky'],
  ])('expectedStatus %s attempts %j -> %s', (expectedStatus, attempts, outcome) => {
    expect(computePlaywrightOutcome(expectedStatus, attempts)).toBe(outcome);
  });

  it('exposes the status vocabularies the pinned reporter uses', () => {
    expect([...AGGREGATE_STATUSES].sort()).toEqual(['expected', 'flaky', 'skipped', 'unexpected']);
    expect([...ATTEMPT_STATUSES].sort()).toEqual(['failed', 'interrupted', 'passed', 'skipped', 'timedOut']);
  });
});

describe('known legitimate outcomes stay distinct', () => {
  const cases = [
    ['regular pass', test('expected', 'passed', ['passed']), 'passed', true],
    ['serial re-run that passed twice', test('expected', 'passed', ['passed', 'passed']), 'passed', true],
    ['retry pass (failed then passed)', test('flaky', 'passed', ['failed', 'passed']), 'flaky-passed', true],
    ['retry pass after timeout', test('flaky', 'passed', ['timedOut', 'passed']), 'flaky-passed', true],
    ['order-agnostic flaky (serial retry)', test('flaky', 'passed', ['passed', 'failed']), 'flaky-passed', true],
    ['genuine skip (test.skip)', test('skipped', 'skipped', ['skipped']), 'skipped', false],
    ['expected failure (test.fail)', test('expected', 'failed', ['failed']), 'expected-failed', false],
    ['unexpected failure after retries', test('unexpected', 'passed', ['failed', 'failed']), 'unexpected', false],
    ['unexpected timeout', test('unexpected', 'passed', ['failed', 'timedOut']), 'timed-out', false],
    [
      'interrupted shard (real report shape)',
      test('unexpected', 'passed', ['failed', 'failed', 'interrupted']),
      'interrupted',
      false,
    ],
    ['only interrupted attempt', test('skipped', 'passed', ['interrupted']), 'interrupted', false],
    ['never started', test('skipped', 'passed', []), 'not-run', false],
    ['skip expectation with no attempt', test('skipped', 'skipped', []), 'not-run', false],
    ['attempt cut off as skipped', test('skipped', 'passed', ['skipped']), 'not-run', false],
  ];

  it.each(cases)('%s', (_name, t, kind, success) => {
    const c = classifyTestOutcome(t);
    expect(c.kind).toBe(kind);
    expect(c.success).toBe(success);
    expect(c.verified).toBe(true);
    expect(c.reasons).toEqual([]);
    expect(c.aggregateStatus).toBe(t.status);
  });

  it('gives every legitimate case a different kind except where the spec says they coincide', () => {
    const kinds = new Set(cases.map(([, , kind]) => kind));
    expect(kinds).toEqual(
      new Set([
        'passed',
        'flaky-passed',
        'skipped',
        'expected-failed',
        'unexpected',
        'timed-out',
        'interrupted',
        'not-run',
      ])
    );
    expect(OUTCOME_KINDS).toEqual(expect.arrayContaining([...kinds, 'unverified']));
  });

  it('is the only success path: success implies kind passed or flaky-passed', () => {
    for (const [, t] of cases) {
      const c = classifyTestOutcome(t);
      expect(c.success).toBe(c.kind === 'passed' || c.kind === 'flaky-passed');
    }
  });

  it('does not treat a flaky test that only has a failing-then-skipped pair as passed', () => {
    const c = classifyTestOutcome(test('flaky', 'skipped', ['failed', 'skipped']));
    expect(c.kind).toBe('unverified');
    expect(c.success).toBe(false);
    expect(c.reasons.map((r) => r.code)).toEqual(['unsupported-flaky-expectation']);
  });

  it('does not treat a flaky test.fail test as a pass', () => {
    const c = classifyTestOutcome(test('flaky', 'failed', ['passed', 'failed']));
    expect(c.kind).toBe('unverified');
    expect(c.success).toBe(false);
  });
});

describe('contradictory aggregate and attempts are unverified, never success', () => {
  const contradictions = [
    ['expected with only a failed attempt', test('expected', 'passed', ['failed'])],
    ['expected with only a timed-out attempt', test('expected', 'passed', ['timedOut'])],
    ['expected with only a skipped attempt', test('expected', 'passed', ['skipped'])],
    ['expected with only an interrupted attempt', test('expected', 'passed', ['interrupted'])],
    ['expected with no attempts', test('expected', 'passed', [])],
    ['expected test.fail test whose attempt passed', test('expected', 'failed', ['passed'])],
    ['expected skip with a skipped attempt', test('expected', 'skipped', ['skipped'])],
    ['unexpected with only a passing attempt', test('unexpected', 'passed', ['passed'])],
    ['unexpected with only passing attempts', test('unexpected', 'passed', ['passed', 'passed'])],
    ['unexpected with no attempts', test('unexpected', 'passed', [])],
    ['unexpected for a test.fail test that failed as expected', test('unexpected', 'failed', ['failed'])],
    ['flaky with only passing attempts', test('flaky', 'passed', ['passed', 'passed'])],
    ['flaky with only failing attempts', test('flaky', 'passed', ['failed', 'failed'])],
    ['flaky with a single passing attempt', test('flaky', 'passed', ['passed'])],
    ['flaky with no attempts', test('flaky', 'passed', [])],
    ['flaky although the second attempt was only skipped', test('flaky', 'passed', ['failed', 'skipped'])],
    ['skipped although an attempt passed', test('skipped', 'passed', ['passed'])],
    ['skipped although an attempt failed', test('skipped', 'passed', ['failed'])],
    ['skipped skip-expectation although an attempt passed', test('skipped', 'skipped', ['passed'])],
    ['skipped although a retry passed', test('skipped', 'passed', ['skipped', 'passed'])],
  ];

  it.each(contradictions)('%s', (_name, t) => {
    const c = classifyTestOutcome(t);
    expect(c.kind).toBe('unverified');
    expect(c.success).toBe(false);
    expect(c.verified).toBe(false);
    expect(c.reasons.length).toBeGreaterThan(0);
    expect(c.aggregateStatus).toBe(t.status);
  });

  it('names the derived outcome so the contradiction is reviewable', () => {
    const c = classifyTestOutcome(test('expected', 'passed', ['failed']));
    expect(c.derivedStatus).toBe('unexpected');
    expect(c.reasons).toEqual([
      expect.objectContaining({
        code: 'aggregate-contradicts-attempts',
        detail: expect.stringContaining('"expected"'),
      }),
    ]);
    expect(c.reasons[0].detail).toContain('"unexpected"');
  });

  it('names aggregate-contradicts-attempts for a flaky claim backed by failed then skipped', () => {
    const c = classifyTestOutcome(test('flaky', 'passed', ['failed', 'skipped']));
    expect(c.derivedStatus).toBe('unexpected');
    expect(c.reasons.map((r) => r.code)).toEqual(['aggregate-contradicts-attempts']);
  });

  it('reports missing execution distinctly from a contradiction', () => {
    for (const status of ['expected', 'unexpected', 'flaky']) {
      const c = classifyTestOutcome(test(status, 'passed', []));
      expect(c.reasons.map((r) => r.code)).toEqual(['missing-execution']);
    }
  });

  it('refuses a test with no results array at all', () => {
    for (const results of [undefined, null, 'passed', {}, 0]) {
      const c = classifyTestOutcome({ ...test('expected', 'passed', ['passed']), results });
      expect(c.kind).toBe('unverified');
      expect(c.success).toBe(false);
      expect(c.reasons.map((r) => r.code)).toContain('missing-results');
    }
  });

  it('contradicts spec.ok against the aggregate outcome', () => {
    expect(classifyTestOutcome(test('expected', 'passed', ['passed']), { specOk: false }).reasons[0]).toMatchObject({
      code: 'ok-contradicts-outcome',
    });
    expect(classifyTestOutcome(test('unexpected', 'passed', ['failed']), { specOk: true }).kind).toBe('unverified');
    expect(classifyTestOutcome(test('flaky', 'passed', ['failed', 'passed']), { specOk: false }).kind).toBe(
      'unverified'
    );
    expect(classifyTestOutcome(test('skipped', 'skipped', ['skipped']), { specOk: false }).kind).toBe('unverified');
    expect(classifyTestOutcome(test('expected', 'passed', ['passed']), { specOk: 'yes' }).kind).toBe('unverified');
  });

  it('accepts a consistent spec.ok', () => {
    expect(classifyTestOutcome(test('expected', 'passed', ['passed']), { specOk: true }).kind).toBe('passed');
    expect(classifyTestOutcome(test('flaky', 'passed', ['failed', 'passed']), { specOk: true }).kind).toBe(
      'flaky-passed'
    );
    expect(classifyTestOutcome(test('unexpected', 'passed', ['failed']), { specOk: false }).kind).toBe('unexpected');
    expect(classifyTestOutcome(test('skipped', 'skipped', ['skipped']), { specOk: true }).kind).toBe('skipped');
  });
});

describe('unknown values are unverified, never success', () => {
  it.each(['passed', 'failed', 'ok', 'success', 'EXPECTED', 'Expected', '', ' expected', 'timedOut', null, 0, true])(
    'unknown aggregate status %j',
    (status) => {
      const c = classifyTestOutcome(test(status, 'passed', ['passed']));
      expect(c.kind).toBe('unverified');
      expect(c.success).toBe(false);
      expect(c.reasons.map((r) => r.code)).toContain('unknown-aggregate-status');
    }
  );

  it('rejects a missing aggregate status', () => {
    const t = test('expected', 'passed', ['passed']);
    delete t.status;
    const c = classifyTestOutcome(t);
    expect(c.kind).toBe('unverified');
    expect(c.reasons.map((r) => r.code)).toContain('unknown-aggregate-status');
  });

  it.each(['pass', 'success', 'FAILED', '', null, undefined, 7])('unknown expectedStatus %j', (expectedStatus) => {
    const c = classifyTestOutcome({ ...test('expected', 'passed', ['passed']), expectedStatus });
    expect(c.kind).toBe('unverified');
    expect(c.success).toBe(false);
    expect(c.reasons.map((r) => r.code)).toContain('unknown-expected-status');
  });

  it.each(['pass', 'expected', 'unexpected', 'flaky', 'ok', '', null, undefined])(
    'unknown attempt status %j',
    (status) => {
      const t = test('expected', 'passed', ['passed']);
      t.results.push({ status, retry: 1 });
      const c = classifyTestOutcome(t);
      expect(c.kind).toBe('unverified');
      expect(c.success).toBe(false);
      expect(c.reasons.map((r) => r.code)).toContain('unknown-attempt-status');
    }
  );

  it.each([null, undefined, 'expected', 5, [], [{}]])('non-record test %j', (value) => {
    const c = classifyTestOutcome(value);
    expect(c.kind).toBe('unverified');
    expect(c.success).toBe(false);
    expect(c.reasons.map((r) => r.code)).toContain('malformed-test');
  });

  it('does not let an unknown attempt hide behind a passing one', () => {
    const c = classifyTestOutcome(test('expected', 'passed', ['passed', 'bogus']));
    expect(c.kind).toBe('unverified');
  });
});

describe('classifyReportOutcomes', () => {
  it('walks nested suites and carries identity and kind for every test', () => {
    const r = {
      stats: { expected: 1, unexpected: 0, flaky: 0, skipped: 1 },
      suites: [
        {
          title: 'file.spec.ts',
          file: 'file.spec.ts',
          specs: [
            { title: 'top', id: 's1', file: 'file.spec.ts', ok: true, tests: [test('expected', 'passed', ['passed'])] },
          ],
          suites: [
            {
              title: 'describe',
              file: 'file.spec.ts',
              specs: [
                {
                  title: 'inner',
                  id: 's2',
                  file: 'file.spec.ts',
                  ok: true,
                  tests: [test('skipped', 'skipped', ['skipped'])],
                },
              ],
            },
          ],
        },
      ],
    };
    const out = classifyReportOutcomes(r, { checkStats: true });
    expect(out.ok).toBe(true);
    expect(out.problems).toEqual([]);
    expect(out.unverified).toEqual([]);
    expect(out.tests.map((t) => [t.identity.titlePath, t.kind])).toEqual([
      [['top'], 'passed'],
      [['describe', 'inner'], 'skipped'],
    ]);
    expect(out.tests[1].identity).toMatchObject({ file: 'file.spec.ts', specId: 's2', projectId: 'chromium' });
    expect(out.counts).toMatchObject({ passed: 1, skipped: 1 });
  });

  it('is not ok while any single test is unverified, and lists it', () => {
    const out = classifyReportOutcomes(
      report([test('expected', 'passed', ['passed']), test('expected', 'passed', ['failed'])])
    );
    expect(out.ok).toBe(false);
    expect(out.unverified).toHaveLength(1);
    expect(out.unverified[0].identity.titlePath).toEqual(['spec 1']);
    expect(out.counts).toMatchObject({ passed: 1, unverified: 1 });
  });

  it('feeds spec.ok into the per-test check', () => {
    const r = report([test('expected', 'passed', ['passed'])], { extra: { ok: false } });
    const out = classifyReportOutcomes(r);
    expect(out.ok).toBe(false);
    expect(out.tests[0].reasons[0].code).toBe('ok-contradicts-outcome');
  });

  it('checks spec.ok against the spec first test only, as the reporter serializes it', () => {
    const r = report([test('expected', 'passed', ['passed'])], { extra: { ok: true } });
    r.suites[0].specs[0].tests.push(test('unexpected', 'passed', ['failed']));
    const out = classifyReportOutcomes(r);
    expect(out.tests.map((t) => t.kind)).toEqual(['passed', 'unexpected']);
    expect(out.ok).toBe(true);
  });

  it('records a spec with no tests as missing execution', () => {
    const r = report([test('expected', 'passed', ['passed'])]);
    r.suites[0].specs[0].tests = [];
    const out = classifyReportOutcomes(r);
    expect(out.ok).toBe(false);
    expect(out.problems.map((p) => p.code)).toContain('missing-execution');
  });

  it.each([
    ['a null report', null],
    ['an array report', []],
    ['a report without suites', { stats: {} }],
    ['a report whose suites is not an array', { suites: {} }],
  ])('treats %s as a report problem rather than a pass', (_name, value) => {
    const out = classifyReportOutcomes(value);
    expect(out.ok).toBe(false);
    expect(out.problems.map((p) => p.code)).toContain('malformed-report');
    expect(out.tests).toEqual([]);
  });

  it('flags malformed suites and specs instead of skipping them', () => {
    for (const mutate of [
      (r) => (r.suites[0].specs = undefined),
      (r) => (r.suites[0].suites = 'x'),
      (r) => (r.suites[0].specs[0].tests = 'x'),
      (r) => (r.suites[0] = null),
      (r) => (r.suites[0].specs[0] = null),
    ]) {
      const r = report([test('expected', 'passed', ['passed'])]);
      mutate(r);
      const out = classifyReportOutcomes(r);
      expect(out.ok, JSON.stringify(out.problems)).toBe(false);
      expect(out.problems.map((p) => p.code)).toContain('malformed-report');
    }
  });

  describe('optional stats cross-check', () => {
    const tests = () => [
      test('expected', 'passed', ['passed']),
      test('flaky', 'passed', ['failed', 'passed']),
      test('unexpected', 'passed', ['failed']),
      test('skipped', 'skipped', ['skipped']),
    ];
    it('accepts stats that equal the tally of aggregate statuses', () => {
      const out = classifyReportOutcomes(
        report(tests(), { stats: { expected: 1, flaky: 1, unexpected: 1, skipped: 1 } }),
        {
          checkStats: true,
        }
      );
      expect(out.problems).toEqual([]);
    });

    it('rejects stats that disagree with the tests', () => {
      const out = classifyReportOutcomes(
        report(tests(), { stats: { expected: 2, flaky: 1, unexpected: 1, skipped: 0 } }),
        {
          checkStats: true,
        }
      );
      expect(out.ok).toBe(false);
      expect(out.problems.map((p) => p.code)).toContain('stats-mismatch');
    });

    it('rejects missing or non-integer stats when asked to check', () => {
      for (const stats of [undefined, {}, { expected: 1.5, flaky: 1, unexpected: 1, skipped: 1 }]) {
        const r = report(tests());
        if (stats === undefined) delete r.stats;
        else r.stats = stats;
        expect(classifyReportOutcomes(r, { checkStats: true }).problems.map((p) => p.code)).toContain('stats-mismatch');
      }
    });

    it('does not check stats by default (trimmed reports are legitimate)', () => {
      const out = classifyReportOutcomes(
        report(tests(), { stats: { expected: 400, flaky: 0, unexpected: 9, skipped: 9 } })
      );
      expect(out.problems).toEqual([]);
      expect(out.ok).toBe(true);
    });
  });
});

describe('real Playwright JSON reports (CI runs #208, #211, #214) as a control', () => {
  const entries = Object.entries(FIXTURE.reports);

  it('keeps the control non-vacuous', () => {
    expect(entries.length).toBe(9);
  });

  it.each(entries)('%s has no unverified test and no report problem', (_name, entry) => {
    const out = classifyReportOutcomes(entry.report);
    expect(out.problems).toEqual([]);
    expect(out.unverified).toEqual([]);
    expect(out.ok).toBe(true);
    for (const t of out.tests) expect(t.success).toBe(false);
  });

  it.each(entries)('%s aggregate skipped tally equals the runner stats.skipped', (_name, entry) => {
    const out = classifyReportOutcomes(entry.report);
    expect(out.aggregateCounts.skipped).toBe(entry.report.stats.skipped);
  });

  it('separates the genuine skips from the shard that never ran tests', () => {
    const total = {};
    for (const [, entry] of entries) {
      for (const [kind, n] of Object.entries(classifyReportOutcomes(entry.report).counts)) {
        total[kind] = (total[kind] ?? 0) + n;
      }
    }
    expect(total).toEqual({ skipped: 8, 'not-run': 23, interrupted: 1 });
  });

  it('classifies the interrupted shard test as interrupted, not as a failure or a pass', () => {
    const out = classifyReportOutcomes(FIXTURE.reports['208/windows-2'].report);
    const interrupted = out.tests.filter((t) => t.kind === 'interrupted');
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0].aggregateStatus).toBe('unexpected');
    expect(interrupted[0].success).toBe(false);
  });

  it('turns every real report into unverified when a trimmed test is forced to contradict', () => {
    const copy = structuredClone(FIXTURE.reports['214/linux-1'].report);
    const t = copy.suites[0].specs[0].tests[0];
    expect(t.status).toBe('skipped');
    t.status = 'expected';
    t.expectedStatus = 'passed';
    const out = classifyReportOutcomes(copy);
    expect(out.ok).toBe(false);
    expect(out.unverified).toHaveLength(1);
  });
});

describe('throwing contract', () => {
  // The helper never throws for anything JSON.parse can produce. It does throw for
  // pathological nesting depth (RangeError), cyclic suites graphs, and throwing
  // getters/Proxy traps; none of those can come out of a parsed report.
  it('treats null and non-object options as no options', () => {
    const t = test('expected', 'passed', ['passed']);
    for (const options of [null, 'x', 5, [], true]) {
      expect(classifyTestOutcome(t, options).kind).toBe('passed');
      expect(classifyReportOutcomes(report([t]), options).ok).toBe(true);
    }
  });

  it('does not throw while formatting a BigInt or circular status into a reason', () => {
    const circular = {};
    circular.self = circular;
    for (const status of [10n, circular, Symbol('s'), () => 1]) {
      const c = classifyTestOutcome({ ...test('expected', 'passed', ['passed']), status });
      expect(c.kind).toBe('unverified');
      expect(c.reasons.map((r) => r.code)).toContain('unknown-aggregate-status');
      const a = classifyTestOutcome({ ...test('expected', 'passed', ['passed']), expectedStatus: status });
      expect(a.kind).toBe('unverified');
      const t = test('expected', 'passed', ['passed']);
      t.results.push({ status });
      expect(classifyTestOutcome(t).reasons.map((r) => r.code)).toContain('unknown-attempt-status');
    }
    expect(classifyTestOutcome(test('expected', 'passed', ['passed']), { specOk: 1n }).kind).toBe('unverified');
    const bigAttempt = { ...test('expected', 'passed', ['passed']), results: [{ status: 5n }] };
    expect(classifyTestOutcome(bigAttempt).kind).toBe('unverified');
  });

  it('survives a hostile spec title in a missing-execution problem', () => {
    const r = report([test('expected', 'passed', ['passed'])]);
    r.suites[0].specs[0].tests = [];
    r.suites[0].specs[0].title = 10n;
    expect(classifyReportOutcomes(r).problems.map((p) => p.code)).toContain('missing-execution');
  });

  it('does not throw for any value JSON.parse produces in test position', () => {
    for (const raw of ['null', '1', '"x"', '[]', '{}', '{"status":{},"expectedStatus":[],"results":[null,[],1]}']) {
      expect(() => classifyTestOutcome(JSON.parse(raw))).not.toThrow();
      expect(classifyTestOutcome(JSON.parse(raw)).success).toBe(false);
    }
  });
});
