import { describe, expect, it } from 'vitest';
import { trialClosure } from '../lib/closure-trial.mjs';
import { buildDeliveryReceipt } from '../lib/delivery-receipt.mjs';
import { reconcileRows } from '../lib/reconcile-report.mjs';

const candidate = 'a'.repeat(40);
const ticket = 'PEWORK-123';
const review = (patch = {}) => ({
  id: 'review-1',
  ticket,
  attempt: 2,
  candidate,
  actor: 'reviewer',
  authority: 'verified',
  sequence: 1,
  decision: 'approved',
  ...patch,
});
const delivery = () =>
  buildDeliveryReceipt({
    ticket,
    attempt: 2,
    candidate,
    observed: { origin: { sha: candidate }, mirror: { sha: candidate } },
    isAncestor: () => false,
    ci: {
      access: 'direct',
      required: ['focused'],
      runs: [
        {
          name: 'focused',
          conclusion: 'success',
          status: 'completed',
          headSha: candidate,
          id: '123',
          attempt: 1,
          jobs: [{ name: 'focused', status: 'completed', conclusion: 'success' }],
        },
      ],
    },
  });
const observation = (patch = {}) => ({
  author: 'author',
  risk: 'C',
  riskCoverage: { id: 'coverage-1', authority: 'verified', ticket, attempt: 2, candidate, checks: ['focused'] },
  attempt: 2,
  currentAttempt: 2,
  candidate,
  currentCandidate: candidate,
  reviews: [review()],
  delivery: delivery(),
  ...patch,
});

describe('closure trial, report only', () => {
  it('keeps missing history unknown and rejects superseded attempts', () => {
    expect(trialClosure(ticket, null).status).toBe('unknown');
    expect(trialClosure(ticket, observation({ currentAttempt: 3 })).status).toBe('superseded');
    expect(trialClosure(ticket, observation({ currentAttempt: 1 })).status).toBe('unknown');
    expect(trialClosure(ticket, observation({ currentAttempt: null })).status).toBe('unknown');
    expect(trialClosure(ticket, observation({ currentCandidate: 'b'.repeat(40) })).status).toBe('superseded');
  });

  it('requires attributable, matching review receipts', () => {
    for (const patch of [
      { ticket: 'PEWORK-4' },
      { attempt: 1 },
      { candidate: 'b'.repeat(40) },
      { actor: '' },
      { authority: 'unverified' },
      { sequence: 0 },
    ]) {
      expect(trialClosure(ticket, observation({ reviews: [review(patch)] })).status).toBe('unknown');
    }
    expect(trialClosure(ticket, observation({ reviews: [review({ actor: 'author' })] })).status).toBe('unknown');
    expect(trialClosure(ticket, observation({ risk: null })).status).toBe('unknown');
    expect(trialClosure(ticket, observation({ riskCoverage: null })).status).toBe('unknown');
    expect(trialClosure(ticket, observation({ riskCoverage: 'verified' })).status).toBe('unknown');
    const coverage = observation().riskCoverage;
    expect(trialClosure(ticket, observation({ riskCoverage: { ...coverage, attempt: 1 } })).status).toBe('unknown');
    expect(trialClosure(ticket, observation({ riskCoverage: { ...coverage, checks: ['unrelated'] } })).status).toBe(
      'unknown'
    );
    expect(trialClosure(ticket, observation({ risk: 'A', reviews: [review({ actor: 'author' })] })).status).toBe(
      'observed-complete'
    );
  });

  it('withdrawal outranks the old approval until explicitly superseded by a later decision', () => {
    const withdrawn = review({ id: 'withdrawal-1', sequence: 2, decision: 'withdrawn' });
    expect(trialClosure(ticket, observation({ reviews: [review(), withdrawn] }))).toMatchObject({
      status: 'withdrawn',
      receipts: ['withdrawal-1'],
      reportOnly: true,
    });
    expect(trialClosure(ticket, observation({ reviews: [review(), withdrawn], riskCoverage: null })).status).toBe(
      'withdrawn'
    );
    const stale = review({ id: 'review-2', sequence: 1, supersedes: ['withdrawal-1'] });
    expect(trialClosure(ticket, observation({ reviews: [stale, withdrawn] })).status).toBe('withdrawn');
    const fresh = review({ id: 'review-3', sequence: 3, supersedes: ['withdrawal-1'] });
    expect(trialClosure(ticket, observation({ reviews: [review(), withdrawn, fresh] }))).toMatchObject({
      status: 'observed-complete',
      receipts: ['withdrawal-1', 'coverage-1', 'review-3'],
    });
  });

  it('requires matching delivery and named CI evidence, while ignoring unrelated red results', () => {
    expect(trialClosure(ticket, observation({ delivery: null })).status).toBe('unknown');
    expect(trialClosure(ticket, observation({ delivery: { ...delivery(), candidate: 'b'.repeat(40) } })).status).toBe(
      'unknown'
    );
    const incomplete = { ...delivery(), proof: 'incomplete', missing: [{ next: 'verify mirror' }] };
    expect(trialClosure(ticket, observation({ delivery: incomplete }))).toMatchObject({
      status: 'incomplete',
      next: 'verify mirror',
    });
    const complete = delivery();
    expect(trialClosure(ticket, observation({ delivery: { ...complete, ci: { results: [null] } } })).status).toBe(
      'incomplete'
    );
    expect(complete.proof).toBe('delivered-and-proven');
    expect(trialClosure(ticket, observation({ delivery: { ...complete, unrelatedCI: 'failed' } })).status).toBe(
      'observed-complete'
    );
    const newerFailure = {
      ...complete,
      ci: { ...complete.ci, results: [{ ...complete.ci.results[0], newerFailedRun: { runId: '124' } }] },
    };
    expect(trialClosure(ticket, observation({ delivery: newerFailure }))).toMatchObject({
      status: 'unknown',
      next: expect.stringContaining('newer failure'),
    });
  });

  it('does not replace conflicting receipt identities with mutable card evidence', () => {
    const conflicting = review({ decision: 'withdrawn', sequence: 2 });
    expect(trialClosure(ticket, observation({ reviews: [review(), conflicting], evidence: 'approved' }))).toMatchObject(
      {
        status: 'unknown',
        next: expect.stringContaining('conflicting'),
      }
    );
    const unverifiedWithdrawal = review({
      id: 'withdrawal',
      decision: 'withdrawn',
      authority: 'unverified',
      sequence: 2,
    });
    expect(trialClosure(ticket, observation({ reviews: [review(), unverifiedWithdrawal] })).status).toBe('unknown');
  });

  it('adds an optional assessment without changing the existing reconciliation verdict', () => {
    const git = (args) => ({
      status: args[0] === 'rev-parse' && args[1] === '--is-shallow-repository' ? 0 : 1,
      stdout: 'true',
    });
    const plain = reconcileRows({ rows: [{ code: ticket, state: 'Review' }] }, git);
    const trial = reconcileRows({ rows: [{ code: ticket, state: 'Review', closureTrial: observation() }] }, git);
    const { closureTrial, ...rest } = trial.rows[0];
    expect(rest).toEqual(plain.rows[0]);
    expect(closureTrial.status).toBe('observed-complete');
  });
});
