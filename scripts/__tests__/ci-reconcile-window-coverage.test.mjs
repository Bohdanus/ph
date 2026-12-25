// Pins the parts of scripts/lib/ci-reconcile-window-coverage.mjs that the PEWORK-1160 fixtures in
// ci-reconcile.test.mjs leave unpinned: tie ordering, field-by-field snapshot consistency, watermark
// counts, limit edges and the parser's exact boundaries. Pure functions only: no filesystem, network,
// subprocess or wall clock; the randomized scenarios use a fixed-seed generator.
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';

import {
  parseReconciliationWindowFixture,
  reconcileWindowCoverage,
  RECONCILE_WINDOW_LIMITS,
} from '../lib/ci-reconcile-window-coverage.mjs';

const sha = (value) => String(value).padStart(40, '0');
const attempt = (runId, overrides = {}) => ({
  runId: String(runId),
  attempt: 1,
  headSha: sha(runId),
  conclusion: 'failure',
  eligibility: 'eligible',
  completedAt: new Date(Date.parse('2026-01-01T00:00:00.000Z') + Number(runId) * 60_000).toISOString(),
  ...overrides,
});
const reportId = (runId, overrides = {}) => ({
  runId: String(runId),
  attempt: 1,
  headSha: String(runId).padStart(40, 'b'),
  ...overrides,
});
const row = (source, status = 'present') => ({
  identity: { runId: source.runId, attempt: source.attempt, headSha: source.headSha },
  status,
});
const report = (runId, rows = [], overrides = {}) => ({
  identity: reportId(runId),
  complete: true,
  inspected: rows,
  ...overrides,
});
const input = (attempts, reports, overrides = {}) => ({
  inventoryComplete: true,
  reportScanComplete: true,
  attempts,
  expectedReports: reports.map(({ identity }) => identity),
  reports,
  limit: 20,
  ...overrides,
});
const reduce = (...args) => reconcileWindowCoverage(...args);
const refused = (result, kind) => {
  expect(result).toMatchObject({ complete: false, coverageComplete: false, nextUncovered: null, watermark: null });
  expect(result.findings[0].kind).toBe(kind);
};
const pageOf = (result) => result.nextUncovered.map(({ identity: id }) => `${id.runId}/${id.attempt}`);

// Fixed-seed generator so the randomized scenarios are reproducible on every machine.
function mulberry32(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const shuffled = (items, random) => {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
};

describe('window coverage ordering and determinism', () => {
  it('orders attempts that completed in the same second by run id, then attempt, whatever the input order', () => {
    const completedAt = '2026-01-01T00:00:00Z';
    // 99 vs 100 and 10 vs 100 would swap under a string comparison of the run ids.
    const members = [
      attempt(200, { completedAt }),
      attempt(100, { completedAt, attempt: 2, headSha: sha(1002) }),
      attempt(100, { completedAt }),
      attempt(99, { completedAt }),
      attempt(10, { completedAt }),
    ];
    const expected = ['10/1', '99/1', '100/1', '100/2', '200/1'];
    const random = mulberry32(1160);
    for (let round = 0; round < 40; round += 1) {
      const result = reduce(input(shuffled(members, random), [], { limit: 20 }));
      expect(pageOf(result)).toEqual(expected);
      expect(result.dispositions.map(({ identity: id }) => `${id.runId}/${id.attempt}`)).toEqual(expected);
    }
  });

  it('puts an earlier completion first even when its run id is larger', () => {
    const early = attempt(500, { completedAt: '2026-01-01T00:00:00Z' });
    const late = attempt(1, { completedAt: '2026-06-01T00:00:00Z' });
    const result = reduce(input([late, early], []));
    expect(pageOf(result)).toEqual(['500/1', '1/1']);
  });

  it('gives the same verdict, pages and watermark for every shuffle of seeded random scenarios', () => {
    const random = mulberry32(20261222);
    let watermarks = 0;
    for (let scenario = 0; scenario < 120; scenario += 1) {
      const attempts = [];
      const used = new Set();
      for (let index = 0; index < 1 + Math.floor(random() * 9); index += 1) {
        const runId = 1 + Math.floor(random() * 60);
        const number = random() < 0.25 ? 2 : 1;
        if (used.has(`${runId}/${number}`)) continue;
        used.add(`${runId}/${number}`);
        attempts.push(
          attempt(runId, {
            attempt: number,
            headSha: sha(runId * 10 + number),
            conclusion: ['failure', 'cancelled', 'timed_out'][Math.floor(random() * 3)],
            eligibility: random() < 0.85 ? 'eligible' : 'pre-rollout',
            // Only ten distinct times, so most scenarios contain ties.
            completedAt: new Date(Date.UTC(2026, 0, 1, 0, Math.floor(random() * 10))).toISOString(),
          })
        );
      }
      const reports = [];
      for (let windowIndex = 0; windowIndex < 1 + Math.floor(random() * 3); windowIndex += 1) {
        const rows = attempts
          .filter((source) => source.eligibility === 'eligible' && random() < 0.7)
          .map((source) => row(source, random() < 0.8 ? 'present' : 'unavailable'));
        reports.push(report(9000 + windowIndex * 7, rows));
      }
      const base = input(attempts, reports, { limit: 1 + Math.floor(random() * 6) });
      const result = reduce(structuredClone(base));
      expect(result.complete).toBe(true);

      // Independent oracle: covered means a present receipt for the exact attempt.
      const present = new Set(
        reports.flatMap(({ inspected }) =>
          inspected.filter(({ status }) => status === 'present').map(({ identity: id }) => `${id.runId}/${id.attempt}`)
        )
      );
      const uncovered = attempts.filter(
        (source) => source.eligibility === 'eligible' && !present.has(`${source.runId}/${source.attempt}`)
      );
      expect(result.uncoveredCount).toBe(uncovered.length);
      expect(result.coverageComplete).toBe(uncovered.length === 0);
      expect(result.watermark === null).toBe(uncovered.length > 0);
      expect(result.nextUncoveredTruncated).toBe(uncovered.length > base.limit);
      if (result.watermark) watermarks += 1;

      const permuted = structuredClone(base);
      permuted.attempts = shuffled(permuted.attempts, random);
      permuted.expectedReports = shuffled(permuted.expectedReports, random);
      permuted.reports = shuffled(permuted.reports, random).map((entry) => ({
        ...entry,
        inspected: shuffled(entry.inspected, random),
      }));
      const again = reduce(permuted);
      for (const field of [
        'complete',
        'coverageComplete',
        'dispositions',
        'nextUncovered',
        'uncoveredCount',
        'watermark',
      ]) {
        expect(again[field]).toEqual(result[field]);
      }
    }
    // The generator must reach both outcomes or the loop proves nothing.
    expect(watermarks).toBeGreaterThan(5);
    expect(watermarks).toBeLessThan(115);
  });

  it('binds the watermark to every report, whatever order the reports arrive in', () => {
    const first = attempt(100);
    const second = attempt(101);
    const a = report(9001, [row(first)]);
    const b = report(9002, [row(second)]);
    const forward = reduce(input([first, second], [a, b]));
    const backward = reduce(input([second, first], [b, a], { expectedReports: [b.identity, a.identity] }));
    expect(forward.coverageComplete).toBe(true);
    expect(backward.watermark).toEqual(forward.watermark);
  });
});

describe('window coverage snapshot consistency', () => {
  it.each([
    ['conclusion', { conclusion: 'cancelled' }],
    ['eligibility', { eligibility: 'pre-rollout' }],
    ['completion time', { completedAt: '2026-02-02T00:00:00Z' }],
  ])('refuses two rows for one source attempt that disagree on the %s', (_name, change) => {
    const original = attempt(100);
    const result = reduce(input([original, { ...original, ...change }], [report(9001, [row(original)])]));
    refused(result, 'inconsistent-inventory-snapshot');
  });

  it('counts a repeated identical source attempt once, in the watermark as well as in the dispositions', () => {
    const only = attempt(100);
    const result = reduce(input([only, { ...only }], [report(9001, [row(only)])]));
    expect(result.dispositions).toHaveLength(1);
    expect(result.watermark).toMatchObject({ eligibleAttempts: 1, coveredAttempts: 1 });
  });

  it('does not count pre-rollout rows as eligible attempts in the watermark', () => {
    const live = attempt(100);
    const old = attempt(99, { eligibility: 'pre-rollout' });
    const result = reduce(input([old, live], [report(9001, [row(live)])]));
    expect(result.coverageComplete).toBe(true);
    expect(result.watermark).toMatchObject({ eligibleAttempts: 1, coveredAttempts: 1 });
    expect(result.dispositions[0]).toMatchObject({ status: 'pre-rollout', eligible: false, covered: false });
  });

  it('never labels a pre-rollout source attempt as covered or lists it as uncovered', () => {
    const old = attempt(99, { eligibility: 'pre-rollout' });
    const result = reduce(input([old], []));
    expect(result.dispositions).toEqual([
      { identity: expect.objectContaining({ runId: '99' }), status: 'pre-rollout', eligible: false, covered: false },
    ]);
    expect(result.uncoveredCount).toBe(0);
    expect(result.nextUncovered).toEqual([]);
  });

  it('refuses a repeated expected report identity that carries another SHA, and accepts an identical repeat', () => {
    const only = attempt(100);
    const entry = report(9001, [row(only)]);
    refused(
      reduce(input([only], [entry], { expectedReports: [entry.identity, { ...entry.identity, headSha: sha(7) }] })),
      'inconsistent-report-snapshot'
    );
    const repeated = reduce(input([only], [entry], { expectedReports: [entry.identity, { ...entry.identity }] }));
    expect(repeated.coverageComplete).toBe(true);
  });

  it('refuses a report whose SHA differs from the expected identity for the same run and attempt', () => {
    const only = attempt(100);
    const entry = report(9001, [row(only)]);
    const imposter = { ...entry, identity: { ...entry.identity, headSha: sha(7) } };
    refused(reduce(input([only], [imposter], { expectedReports: [entry.identity] })), 'unexpected-report-identity');
  });

  it.each([
    ['the string "true"', 'true'],
    ['the string "false"', 'false'],
    ['the number 1', 1],
    ['undefined', undefined],
  ])('refuses a report whose complete flag is %s instead of a boolean', (_name, flag) => {
    const only = attempt(100);
    refused(reduce(input([only], [report(9001, [row(only)], { complete: flag })])), 'report-shape-invalid');
  });

  it('matches SHAs case-insensitively in the inventory and in the receipts', () => {
    const upper = attempt(100, { headSha: 'ABCDEF' + '0'.repeat(34) });
    const lowerRow = { identity: { runId: '100', attempt: 1, headSha: 'abcdef' + '0'.repeat(34) }, status: 'present' };
    const result = reduce(input([upper], [report(9001, [lowerRow])]));
    expect(result.coverageComplete).toBe(true);
    expect(result.dispositions[0].identity.headSha).toBe('abcdef' + '0'.repeat(34));
    const lowerSource = attempt(101, { headSha: 'abcdef' + '1'.repeat(34) });
    const upperRow = { identity: { runId: '101', attempt: 1, headSha: 'ABCDEF' + '1'.repeat(34) }, status: 'present' };
    expect(reduce(input([lowerSource], [report(9002, [upperRow])])).coverageComplete).toBe(true);
  });

  it('refuses attempt number 0 and fractional attempt numbers', () => {
    refused(reduce(input([attempt(100, { attempt: 0 })], [])), 'attempt-identity-or-status-invalid');
    refused(reduce(input([attempt(100, { attempt: 1.5 })], [])), 'attempt-identity-or-status-invalid');
  });

  it('reports the most specific uncovered reason across reports: incomplete, then unavailable, then missing', () => {
    const source = attempt(100);
    const statuses = (...list) =>
      reduce(
        input(
          [source],
          list.map((status, index) => report(9001 + index, [row(source, status)]))
        )
      );
    expect(statuses('missing-trusted-record', 'unavailable', 'incomplete').nextUncovered[0].status).toBe('incomplete');
    expect(statuses('missing-trusted-record', 'unavailable').nextUncovered[0].status).toBe('unavailable');
    expect(statuses('missing-trusted-record').nextUncovered[0].status).toBe('missing-trusted-record');
  });
});

describe('window coverage page and limit edges', () => {
  const many = (count) => Array.from({ length: count }, (_, index) => attempt(100 + index));

  it('marks the page truncated only when more attempts are uncovered than the page holds', () => {
    const exact = reduce(input(many(5), [], { limit: 5 }));
    const over = reduce(input(many(6), [], { limit: 5 }));
    expect(exact).toMatchObject({ uncoveredCount: 5, nextUncoveredTruncated: false });
    expect(exact.nextUncovered).toHaveLength(5);
    expect(over).toMatchObject({ uncoveredCount: 6, nextUncoveredTruncated: true });
    expect(over.nextUncovered).toHaveLength(5);
  });

  it('returns a page of twenty when no page size is given, and refuses a page of zero or a fractional page', () => {
    const noLimit = input(many(30), []);
    delete noLimit.limit;
    expect(reduce(noLimit).nextUncovered).toHaveLength(20);
    refused(reduce(input(many(3), [], { limit: 0 })), 'uncovered-limit-invalid');
    refused(reduce(input(many(3), [], { limit: 1.5 })), 'uncovered-limit-invalid');
    refused(reduce(input(many(3), [], { limit: -1 })), 'uncovered-limit-invalid');
    expect(reduce(input(many(3), [], { limit: 1 })).nextUncovered).toHaveLength(1);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '5', true])(
    'treats %s as an invalid limit override, never as "unlimited" or "use the maximum"',
    (value) => {
      for (const name of Object.keys(RECONCILE_WINDOW_LIMITS)) {
        const limits = { ...RECONCILE_WINDOW_LIMITS, [name]: value };
        refused(reduce(input([], []), { limits }), 'fixture-limits-invalid');
        expect(parseReconciliationWindowFixture('{}', { limits })).toEqual({
          ok: false,
          reason: 'fixture-limits-invalid',
        });
      }
    }
  );

  it('keeps an unset or null override at the hard maximum', () => {
    const limits = { ...RECONCILE_WINDOW_LIMITS, attempts: null, reports: undefined };
    const result = reduce(input([attempt(100)], [report(9001, [row(attempt(100))])]), { limits });
    expect(result.coverageComplete).toBe(true);
  });

  it('accepts a completion time that is exactly as long as the lowered limit and refuses one character more', () => {
    const fractional = attempt(100, { completedAt: '2026-01-01T00:00:00.000Z' });
    const wholeSecond = attempt(101, { completedAt: '2026-01-01T00:00:00Z' });
    const at = (completedAtChars, source) =>
      reduce(input([source], [report(9001, [row(source)])]), {
        limits: { ...RECONCILE_WINDOW_LIMITS, completedAtChars },
      });
    expect(fractional.completedAt).toHaveLength(24);
    expect(at(24, fractional).coverageComplete).toBe(true);
    refused(at(23, fractional), 'attempt-identity-or-status-invalid');
    expect(wholeSecond.completedAt).toHaveLength(20);
    expect(at(20, wholeSecond).coverageComplete).toBe(true);
    refused(at(19, wholeSecond), 'attempt-identity-or-status-invalid');
  });
});

describe('window coverage fixture parser boundaries', () => {
  const emptyFixture = JSON.stringify({ attempts: [], expectedReports: [], reports: [] });

  it('accepts text of exactly the byte limit and refuses one byte more', () => {
    const limits = (reportBytes) => ({ ...RECONCILE_WINDOW_LIMITS, reportBytes });
    expect(parseReconciliationWindowFixture(emptyFixture, { limits: limits(emptyFixture.length) }).ok).toBe(true);
    expect(parseReconciliationWindowFixture(emptyFixture, { limits: limits(emptyFixture.length - 1) })).toEqual({
      ok: false,
      reason: 'fixture-byte-limit',
    });
  });

  it('measures the limit in UTF-8 bytes, not in characters', () => {
    const text = JSON.stringify({ attempts: [], expectedReports: [], reports: [], note: '\u00e9\u00e9\u00e9' });
    const bytes = Buffer.byteLength(text, 'utf8');
    expect(bytes).toBeGreaterThan(text.length);
    const limits = (reportBytes) => ({ ...RECONCILE_WINDOW_LIMITS, reportBytes });
    expect(parseReconciliationWindowFixture(text, { limits: limits(bytes) }).ok).toBe(true);
    expect(parseReconciliationWindowFixture(text, { limits: limits(bytes - 1) })).toEqual({
      ok: false,
      reason: 'fixture-byte-limit',
    });
  });

  it('accepts collections exactly at their limits and refuses one more of each kind', () => {
    const one = attempt(100);
    const entry = report(9001, [row(one)]);
    const fixture = (extra = {}) =>
      JSON.stringify({ attempts: [one], expectedReports: [entry.identity], reports: [entry], ...extra });
    const limits = { ...RECONCILE_WINDOW_LIMITS, attempts: 1, reports: 1, receipts: 1 };
    expect(parseReconciliationWindowFixture(fixture(), { limits }).ok).toBe(true);
    const over = (field, value) => parseReconciliationWindowFixture(fixture({ [field]: value }), { limits });
    expect(over('attempts', [one, attempt(101)])).toEqual({ ok: false, reason: 'fixture-count-limit' });
    expect(over('expectedReports', [entry.identity, reportId(9002)])).toEqual({
      ok: false,
      reason: 'fixture-count-limit',
    });
    expect(over('reports', [entry, report(9002)])).toEqual({ ok: false, reason: 'fixture-count-limit' });
    expect(over('reports', [report(9001, [row(one), row(attempt(101))])])).toEqual({
      ok: false,
      reason: 'fixture-receipt-limit',
    });
  });

  it('refuses a report entry that is not an object with an inspected array without throwing', () => {
    const shape = (reports) =>
      parseReconciliationWindowFixture(JSON.stringify({ attempts: [], expectedReports: [], reports }));
    const bad = { ok: false, reason: 'fixture-report-shape-invalid' };
    expect(shape([{ identity: reportId(9001) }])).toEqual(bad);
    expect(shape([{ identity: reportId(9001), inspected: 'none' }])).toEqual(bad);
    expect(shape([null])).toEqual(bad);
    expect(shape([[]])).toEqual(bad);
  });

  it('refuses a non-object fixture and a fixture without the three collections', () => {
    for (const text of ['[]', 'null', '5', '{"attempts":[],"expectedReports":[]}']) {
      expect(parseReconciliationWindowFixture(text)).toEqual({ ok: false, reason: 'fixture-shape-invalid' });
    }
  });
});
