import { describe, expect, it } from 'vitest';
import { chooseNextWork, projectReviewQueue } from '../lib/king-pr-queue.mjs';

const MAIN = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const OTHER_HEAD = 'c'.repeat(40);
const NOW = Date.parse('2027-01-02T12:00:00Z');
const ACQUIRED_AT = '2027-01-02T12:00:00Z';

const pull = (number = 42, overrides = {}) => ({
  number,
  state: 'OPEN',
  isDraft: false,
  headRefOid: overrides.headSha ?? HEAD,
  baseRefOid: overrides.baseSha ?? MAIN,
  baseRefName: 'main',
  updatedAt: '2027-01-02T11:00:00Z',
  author: { login: 'author' },
  headRepository: { name: 'ph' },
  headRepositoryOwner: { login: 'Bohdanus' },
  mergeable: 'MERGEABLE',
  statusCheckRollup: [],
});

const snapshot = (overrides = {}) => ({
  acquiredAt: ACQUIRED_AT,
  originTip: MAIN,
  mirrorTip: MAIN,
  pullRequests: [pull()],
  pullRequestLimit: 100,
  cards: [],
  cardTotal: 0,
  evidence: [],
  ...overrides,
});

const readRangeFor = (pr, overrides = {}) => ({
  repository: 'Bohdanus/ph',
  number: pr.number,
  headSha: pr.headRefOid,
  baseSha: pr.baseRefOid,
  complete: true,
  ...overrides,
});

const receiptFor = (pr, overrides = {}) => ({
  id: 'king-evidence-read:' + pr.number,
  readRange: readRangeFor(pr),
  ...overrides,
});

const coverageFor = (pr, overrides = {}) => ({
  repository: 'Bohdanus/ph',
  number: pr.number,
  headSha: pr.headRefOid,
  baseSha: pr.baseRefOid,
  acquiredAt: ACQUIRED_AT,
  outcome: 'complete',
  receipt: receiptFor(pr),
  ...overrides,
});

const evidenceFor = (pr, facts = {}, coverage = coverageFor(pr)) => ({
  number: pr.number,
  coverage,
  ...facts,
});

const implementation = [{ code: 'PEWORK-9', attempt: 1, priority: 'P1', ageMinutes: 0, eligible: true }];

describe('PEWORK-2250 evidence inventory completeness', () => {
  it('does not call an absent evidence inventory complete', () => {
    const report = projectReviewQueue(snapshot(), { now: NOW });

    expect(report.inventoryComplete).toBe(false);
    expect(report.reasons).toContain('evidence-inventory-incomplete');
  });

  it('does not trust a global complete flag when an open PR has no evidence row', () => {
    const report = projectReviewQueue(
      snapshot({ evidenceInventoryComplete: true, evidence: [] }),
      { now: NOW }
    );

    expect(report.inventoryComplete).toBe(false);
    expect(report.reasons).toContain('evidence-coverage-incomplete');
  });

  it('does not treat one covered PR as complete coverage for two open PRs', () => {
    const first = pull(42);
    const second = pull(43, { headSha: OTHER_HEAD });
    const report = projectReviewQueue(
      snapshot({
        pullRequests: [first, second],
        evidenceInventoryComplete: true,
        evidence: [evidenceFor(first, {}, coverageFor(first, { outcome: 'no-handoff' }))],
      }),
      { now: NOW }
    );

    const next = chooseNextWork({
      reviews: report.rows,
      implementations: implementation,
      inventoryComplete: report.inventoryComplete,
    });

    expect(report.inventoryComplete).toBe(false);
    expect(report.reasons).toContain('evidence-coverage-incomplete');
    expect(next).toMatchObject({ next: 'unknown', reason: 'review-queue-unknown' });
  });

  it.each([
    ['repository', { repository: 'someone-else/ph' }],
    ['PR number', { number: 43 }],
    ['head', { headSha: OTHER_HEAD }],
    ['base', { baseSha: 'd'.repeat(40) }],
    ['stale acquisition', { acquiredAt: '2027-01-02T11:00:00Z' }],
    ['empty receipt ID', (pr) => ({ receipt: receiptFor(pr, { id: '' }) })],
    [
      'receipt repository range',
      (pr) => ({ receipt: receiptFor(pr, { readRange: readRangeFor(pr, { repository: 'someone-else/ph' }) }) }),
    ],
    [
      'receipt PR-number range',
      (pr) => ({ receipt: receiptFor(pr, { readRange: readRangeFor(pr, { number: 43 }) }) }),
    ],
    [
      'receipt head range',
      (pr) => ({ receipt: receiptFor(pr, { readRange: readRangeFor(pr, { headSha: OTHER_HEAD }) }) }),
    ],
    [
      'receipt base range',
      (pr) => ({ receipt: receiptFor(pr, { readRange: readRangeFor(pr, { baseSha: 'd'.repeat(40) }) }) }),
    ],
    [
      'incomplete receipt range',
      (pr) => ({ receipt: receiptFor(pr, { readRange: readRangeFor(pr, { complete: false }) }) }),
    ],
    ['outcome', { outcome: 'incomplete' }],
  ])('does not accept an evidence read pinned to the wrong or incomplete %s', (_label, mismatchFor) => {
    const pr = pull();
    const mismatch = typeof mismatchFor === 'function' ? mismatchFor(pr) : mismatchFor;
    const report = projectReviewQueue(
      snapshot({
        evidenceInventoryComplete: true,
        evidence: [evidenceFor(pr, {}, coverageFor(pr, { outcome: 'no-handoff', ...mismatch }))],
      }),
      { now: NOW }
    );

    expect(report.inventoryComplete).toBe(false);
    expect(report.reasons).toContain('evidence-coverage-incomplete');
    expect(
      chooseNextWork({
        reviews: report.rows,
        implementations: implementation,
        inventoryComplete: report.inventoryComplete,
      })
    ).toMatchObject({ next: 'unknown', reason: 'review-queue-unknown' });
  });

  it('recognizes genuine zero only when every open PR has a matching no-handoff observation', () => {
    const first = pull(42);
    const second = pull(43, { headSha: OTHER_HEAD });
    const report = projectReviewQueue(
      snapshot({
        pullRequests: [first, second],
        evidenceInventoryComplete: true,
        evidence: [
          evidenceFor(first, {}, coverageFor(first, { outcome: 'no-handoff' })),
          evidenceFor(second, {}, coverageFor(second, { outcome: 'no-handoff' })),
        ],
      }),
      { now: NOW }
    );

    expect(report.inventoryComplete).toBe(true);
    expect(report.reasons).toEqual([]);
    expect(report.rows).toHaveLength(2);
    expect(report.rows.every((row) => row.reason === 'no-handoff-record')).toBe(true);
    expect(
      chooseNextWork({
        reviews: report.rows,
        implementations: implementation,
        inventoryComplete: report.inventoryComplete,
      })
    ).toMatchObject({ next: 'implementation', reason: 'no-actionable-review' });
  });

  it('keeps an exact covered repair actionable when another PR evidence row is missing', () => {
    const known = pull(42);
    const unknown = pull(43, { headSha: OTHER_HEAD });
    const report = projectReviewQueue(
      snapshot({
        pullRequests: [known, unknown],
        evidenceInventoryComplete: true,
        evidence: [
          evidenceFor(
            known,
            {
              priority: 'P0',
              handoff: {
                headSha: known.headRefOid,
                at: '2027-01-02T11:00:00Z',
                writer: 'released',
                deltaAuthors: ['author'],
                scope: 's1',
              },
              finding: {
                headSha: known.headRefOid,
                baseSha: known.baseRefOid,
                scope: 's1',
                receipt: 'finding:exact-head-base-scope',
              },
            },
            coverageFor(known)
          ),
        ],
      }),
      { now: NOW }
    );

    const next = chooseNextWork({
      reviews: report.rows,
      implementations: implementation,
      inventoryComplete: report.inventoryComplete,
    });

    expect(report.inventoryComplete).toBe(false);
    expect(report.counts).toBeNull();
    expect(report.rows.find((row) => row.number === 42)).toMatchObject({ lane: 'needs-repair' });
    expect(next).toMatchObject({
      next: 'review',
      reason: 'higher-priority',
      item: { number: 42, lane: 'needs-repair', priority: 'P0' },
    });
  });
});

describe('PEWORK-2250 finding attribution', () => {
  const reportForFinding = (finding) => {
    const pr = pull();
    return projectReviewQueue(
      snapshot({
        evidenceInventoryComplete: true,
        evidence: [
          evidenceFor(
            pr,
            {
              handoff: {
                headSha: pr.headRefOid,
                at: '2027-01-02T11:00:00Z',
                writer: 'released',
                deltaAuthors: ['author'],
                scope: 's1',
              },
              finding,
            },
            coverageFor(pr)
          ),
        ],
      }),
      { now: NOW }
    );
  };

  it.each([
    ['missing', { headSha: HEAD, scope: 's1', receipt: 'finding:missing-base' }],
    ['null', { headSha: HEAD, baseSha: null, scope: 's1', receipt: 'finding:null-base' }],
    ['stale', { headSha: HEAD, baseSha: 'd'.repeat(40), scope: 's1', receipt: 'finding:stale-base' }],
    ['exact', { headSha: HEAD, baseSha: MAIN, scope: 's1', receipt: 'finding:exact-base' }],
  ])('requires an explicit exact PR base for a %s-base finding', (kind, finding) => {
    const report = reportForFinding(finding);

    expect(report.rows[0].lane).toBe(kind === 'exact' ? 'needs-repair' : 'needs-review');
    expect(report.rows[0].reason).toBe(kind === 'exact' ? 'confirmed-finding' : 'review');
  });

  it.each([
    ['stale head', { headSha: OTHER_HEAD, baseSha: MAIN, scope: 's1', receipt: 'finding:stale-head' }],
    ['stale scope', { headSha: HEAD, baseSha: MAIN, scope: 's2', receipt: 'finding:stale-scope' }],
  ])('does not attribute a finding with a %s', (_kind, finding) => {
    expect(reportForFinding(finding).rows[0].lane).toBe('needs-review');
  });
});
