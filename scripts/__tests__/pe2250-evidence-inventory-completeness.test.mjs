import { describe, expect, it } from 'vitest';
import { chooseNextWork, projectReviewQueue } from '../lib/king-pr-queue.mjs';

const MAIN = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const NOW = Date.parse('2027-01-02T12:00:00Z');

const pull = {
  number: 42,
  state: 'OPEN',
  isDraft: false,
  headRefOid: HEAD,
  baseRefOid: MAIN,
  baseRefName: 'main',
  updatedAt: '2027-01-02T11:00:00Z',
  author: { login: 'author' },
  headRepository: { name: 'ph' },
  headRepositoryOwner: { login: 'Bohdanus' },
  mergeable: 'MERGEABLE',
  statusCheckRollup: [],
};

const snapshot = (overrides = {}) => ({
  acquiredAt: '2027-01-02T12:00:00Z',
  originTip: MAIN,
  mirrorTip: MAIN,
  pullRequests: [pull],
  pullRequestLimit: 100,
  cards: [],
  cardTotal: 0,
  evidence: [],
  ...overrides,
});

const implementation = [{ code: 'PEWORK-9', attempt: 1, priority: 'P1', ageMinutes: 0, eligible: true }];

describe('PEWORK-2250 evidence inventory completeness', () => {
  it('does not call an absent evidence inventory complete', () => {
    const report = projectReviewQueue(snapshot(), { now: NOW });

    expect(report.inventoryComplete).toBe(false);
    expect(report.reasons).toContain('evidence-inventory-incomplete');
  });

  it('does not trust a complete flag when an open PR has no evidence row', () => {
    const report = projectReviewQueue(
      snapshot({ evidenceInventoryComplete: true, evidence: [] }),
      { now: NOW }
    );

    expect(report.inventoryComplete).toBe(false);
    expect(report.reasons).toContain('evidence-coverage-incomplete');
  });

  it('does not route implementation when a partial evidence snapshot is supplied', () => {
    const report = projectReviewQueue(
      snapshot({
        evidenceInventoryComplete: false,
        evidence: [{ number: 42 }],
      }),
      { now: NOW }
    );

    const next = chooseNextWork({
      reviews: report.rows,
      implementations: implementation,
      inventoryComplete: report.inventoryComplete,
    });

    expect(report.inventoryComplete).toBe(false);
    expect(next).toMatchObject({ next: 'unknown', reason: 'review-queue-unknown' });
  });

  it('still permits a complete inventory to report a PR with no handoff', () => {
    const report = projectReviewQueue(
      snapshot({
        evidenceInventoryComplete: true,
        evidence: [{ number: 42, handoff: null }],
      }),
      { now: NOW }
    );

    expect(report.inventoryComplete).toBe(true);
    expect(report.rows[0]).toMatchObject({ lane: 'blocked-draft', reason: 'no-handoff-record' });
    expect(
      chooseNextWork({
        reviews: report.rows,
        implementations: implementation,
        inventoryComplete: report.inventoryComplete,
      })
    ).toMatchObject({ next: 'implementation', reason: 'no-actionable-review' });
  });
});
