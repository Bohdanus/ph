import { describe, expect, it } from 'vitest';
import { buildStaleHandoffReceipt, OWNER_ACTIVITY_WINDOW_MS } from '../lib/king-stale-handoff-receipt.mjs';

const OWNER = '11111111-1111-4111-8111-111111111111';
const SUCCESSOR = '22222222-2222-4222-8222-222222222222';
const AUTHOR = '33333333-3333-4333-8333-333333333333';
const COORDINATOR = '44444444-4444-4444-8444-444444444444';
const ITEM = 'PEWORK-1107';
const AS_OF = '2026-12-21T12:00:00.000000000Z';
const COMMIT = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const BASE = 'c'.repeat(40);
const MAIN = 'd'.repeat(40);

function ownerSignal(overrides = {}) {
  return {
    kind: 'owner-event',
    workItemCode: ITEM,
    attempt: 1,
    ownerAgentId: OWNER,
    actorAgentId: OWNER,
    createdAt: '2026-12-21T00:00:00.000000000Z',
    sourceRef: 'PEMSG-1107',
    ...overrides,
  };
}

function candidate(overrides = {}) {
  return {
    status: 'preserved',
    authorAgentId: AUTHOR,
    branchRef: 'refs/heads/task/pework-1107-held-candidate',
    worktreePath: '/work/pework-1107',
    commitSha: COMMIT,
    treeSha: TREE,
    baseSha: BASE,
    evidenceRef: 'PEMSG-1107',
    accessible: true,
    currentMain: {
      accessible: true,
      sha: MAIN,
      containsCandidate: false,
      evidenceRef: 'git:origin-main',
    },
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return {
    version: 1,
    asOf: AS_OF,
    workItem: { workItemCode: ITEM, attempt: 1, ownerAgentId: OWNER, state: 'Review' },
    expectedIdentity: { workItemCode: ITEM, attempt: 1, ownerAgentId: OWNER },
    namedSuccessor: { agentId: SUCCESSOR, handle: 'successor-01' },
    ownerActivityComplete: true,
    activitySignals: [ownerSignal()],
    candidate: candidate(),
    hold: { status: 'clear', reason: null, evidenceRef: 'PEMSG-1107-HOLD-CHECK', relatedPaths: [] },
    hostVisibility: 'available',
    ...overrides,
  };
}

describe('read-only stale-owner handoff receipt', () => {
  it('uses a new owner receipt instead of an old heartbeat and keeps 11h59m inside the window', () => {
    const result = buildStaleHandoffReceipt(
      snapshot({
        activitySignals: [
          ownerSignal({ kind: 'heartbeat', createdAt: '2026-12-20T12:00:00Z', sourceRef: 'heartbeat:old' }),
          ownerSignal({
            kind: 'owner-receipt',
            createdAt: '2026-12-21T00:01:00Z',
            sourceRef: 'PEMSG-NEW-OWNER-RECEIPT',
          }),
        ],
      })
    );

    expect(result.ownerActivity.ageMs).toBe(11 * 60 * 60 * 1_000 + 59 * 60 * 1_000);
    expect(result.ownerActivity.lastOwnerActivityAt).toBe('2026-12-21T00:01:00Z');
    expect(result.status).toBe('owner-active');
    expect(result.route).toBe('keep-current-owner');
    expect(result.sufficientForHumanRouting).toBe(false);
    expect(result.receiptText).toBeNull();
    expect(result.dispatchAllowed).toBe(false);
    expect(result.transferCompleted).toBe(false);
  });

  it('routes an exactly 12-hour owner to candidate comparison, not further edits', () => {
    const result = buildStaleHandoffReceipt(snapshot());

    expect(OWNER_ACTIVITY_WINDOW_MS).toBe(12 * 60 * 60 * 1_000);
    expect(result.ownerActivity.ageMs).toBe(OWNER_ACTIVITY_WINDOW_MS);
    expect(result.status).toBe('ready');
    expect(result.route).toBe('compare-candidate-before-edit');
    expect(result.sufficientForHumanRouting).toBe(true);
    expect(result.receiptText).toContain('successor-01');
    expect(result.receiptText).toContain(AUTHOR);
    expect(result.receiptText).toContain(COMMIT);
    expect(result.receiptText).toContain('does not change ownership');
    expect(result.dispatchAllowed).toBe(false);
    expect(result.transferCompleted).toBe(false);
  });

  it('does not let coordinator reminders or other-actor ticket edits reset owner time', () => {
    const result = buildStaleHandoffReceipt(
      snapshot({
        activitySignals: [
          ownerSignal({ createdAt: '2026-12-20T20:00:00Z', sourceRef: 'PEMSG-OWNER' }),
          {
            kind: 'coordinator-reminder',
            workItemCode: ITEM,
            attempt: 1,
            ownerAgentId: OWNER,
            actorAgentId: COORDINATOR,
            createdAt: '2026-12-21T11:50:00Z',
            sourceRef: 'PEMSG-REMINDER',
          },
          {
            kind: 'ticket-edit',
            workItemCode: ITEM,
            attempt: 1,
            ownerAgentId: OWNER,
            actorAgentId: SUCCESSOR,
            createdAt: '2026-12-21T11:59:00Z',
            sourceRef: 'work-item-edit:9',
          },
        ],
      })
    );

    expect(result.ownerActivity.lastOwnerActivityAt).toBe('2026-12-20T20:00:00Z');
    expect(result.ownerActivity.ageMs).toBe(16 * 60 * 60 * 1_000);
    expect(result.route).toBe('compare-candidate-before-edit');
    expect(result.dispatchAllowed).toBe(false);
  });

  it('returns incomplete for missing evidence and rejects malformed or future evidence', () => {
    const incomplete = buildStaleHandoffReceipt(snapshot({ ownerActivityComplete: false }));

    expect(incomplete.status).toBe('incomplete');
    expect(incomplete.transferCompleted).toBe(false);
    expect(incomplete.dispatchAllowed).toBe(false);
    expect(incomplete.receiptText).toBeNull();
    expect(() =>
      buildStaleHandoffReceipt(
        snapshot({
          activitySignals: [ownerSignal({ createdAt: '2026-12-21T12:01:00Z' })],
        })
      )
    ).toThrow(/after the report as-of time/);
  });

  it('invalidates a receipt when the expected owner or attempt changed', () => {
    const changedOwner = buildStaleHandoffReceipt(
      snapshot({
        expectedIdentity: { workItemCode: ITEM, attempt: 1, ownerAgentId: SUCCESSOR },
      })
    );
    const changedAttempt = buildStaleHandoffReceipt(
      snapshot({
        expectedIdentity: { workItemCode: ITEM, attempt: 2, ownerAgentId: OWNER },
      })
    );

    for (const result of [changedOwner, changedAttempt]) {
      expect(result.status).toBe('invalidated');
      expect(result.route).toBe('refresh-owner-and-attempt');
      expect(result.receiptText).toBeNull();
      expect(result.dispatchAllowed).toBe(false);
      expect(result.transferCompleted).toBe(false);
    }
  });

  it('keeps an accessible branch candidate actionable for comparison while host visibility stays explicit', () => {
    const result = buildStaleHandoffReceipt(snapshot({ hostVisibility: 'unavailable' }));

    expect(result.status).toBe('ready');
    expect(result.route).toBe('compare-candidate-before-edit');
    expect(result.candidate.authorAgentId).toBe(AUTHOR);
    expect(result.hostVisibility).toBe('unavailable');
    expect(result.remainingProof.join(' ')).toMatch(/does not prove there are no uncommitted owner changes/);
    expect(result.receiptText).toMatch(/does not prove the worktree is absent or clean/);
    expect(result.transferCompleted).toBe(false);
  });

  it('requires host evidence before treating a missing candidate as absent', () => {
    const result = buildStaleHandoffReceipt(
      snapshot({
        candidate: {
          status: 'none',
          authorAgentId: null,
          branchRef: null,
          worktreePath: null,
          commitSha: null,
          treeSha: null,
          baseSha: null,
          evidenceRef: 'host-snapshot:missing-worktree',
          accessible: false,
          currentMain: {
            accessible: true,
            sha: MAIN,
            containsCandidate: null,
            evidenceRef: 'git:origin-main',
          },
        },
        hostVisibility: 'unavailable',
      })
    );

    expect(result.status).toBe('incomplete');
    expect(result.remainingProof.join(' ')).toMatch(/Host is unavailable/);
    expect(result.receiptText).toBeNull();
    expect(result.dispatchAllowed).toBe(false);
  });

  it('routes a candidate already in current main to delivery proof and closure', () => {
    const result = buildStaleHandoffReceipt(
      snapshot({
        candidate: candidate({
          currentMain: {
            accessible: true,
            sha: MAIN,
            containsCandidate: true,
            evidenceRef: 'git:origin-main-contains-exact-sha',
          },
        }),
      })
    );

    expect(result.status).toBe('proof-required');
    expect(result.route).toBe('verify-delivery-or-close');
    expect(result.receiptText).toContain('verification route');
    expect(result.receiptText).toContain('Verify review and CI receipts');
    expect(result.route).not.toContain('implement');
    expect(result.dispatchAllowed).toBe(false);
  });

  it('rejects a landed-candidate proof receipt without candidate author or source attribution', () => {
    for (const overrides of [{ authorAgentId: null }, { evidenceRef: null }]) {
      expect(() =>
        buildStaleHandoffReceipt(
          snapshot({
            candidate: candidate({
              ...overrides,
              currentMain: {
                accessible: true,
                sha: MAIN,
                containsCandidate: true,
                evidenceRef: 'git:origin-main-contains-exact-sha',
              },
            }),
          })
        )
      ).toThrow(/candidate attribution/);
    }
  });

  it('preserves an explicit hold ahead of current-main proof or a Done ticket', () => {
    for (const overrides of [
      {
        candidate: candidate({
          currentMain: {
            accessible: true,
            sha: MAIN,
            containsCandidate: true,
            evidenceRef: 'git:origin-main-contains-exact-sha',
          },
        }),
      },
      { workItem: { workItemCode: ITEM, attempt: 1, ownerAgentId: OWNER, state: 'Done' } },
    ]) {
      const result = buildStaleHandoffReceipt(
        snapshot({
          ...overrides,
          hold: {
            status: 'active',
            reason: 'Explicit HOLD: preserve candidate pending coordinator disposition.',
            evidenceRef: 'PEMSG-HOLD-1',
            relatedPaths: [],
          },
        })
      );

      expect(result.status).toBe('held');
      expect(result.route).toBe('preserve-explicit-hold');
      expect(result.receiptText).toBeNull();
      expect(result.dispatchAllowed).toBe(false);
    }
  });

  it('requires a hold disposition before routing a Done ticket to proof or closure', () => {
    const result = buildStaleHandoffReceipt(
      snapshot({
        workItem: { workItemCode: ITEM, attempt: 1, ownerAgentId: OWNER, state: 'Done' },
        hold: { status: 'unknown', reason: null, evidenceRef: null, relatedPaths: [] },
      })
    );

    expect(result.status).toBe('incomplete');
    expect(result.route).toBe('gather-missing-proof');
    expect(result.receiptText).toBeNull();
    expect(result.dispatchAllowed).toBe(false);
  });

  it('requires an exact tree identity for an uncommitted candidate', () => {
    const result = buildStaleHandoffReceipt(
      snapshot({
        candidate: candidate({
          commitSha: null,
          treeSha: null,
          currentMain: {
            accessible: true,
            sha: MAIN,
            containsCandidate: null,
            evidenceRef: 'git:origin-main',
          },
        }),
      })
    );

    expect(result.status).toBe('incomplete');
    expect(result.remainingProof.join(' ')).toMatch(/exact uncommitted tree or patch identity/);
    expect(result.receiptText).toBeNull();
  });

  it('keeps an active owner and an explicit hold out of dispatch', () => {
    const activeOwner = buildStaleHandoffReceipt(
      snapshot({
        activitySignals: [ownerSignal({ createdAt: '2026-12-21T11:59:00Z' })],
      })
    );
    const held = buildStaleHandoffReceipt(
      snapshot({
        hold: {
          status: 'active',
          reason: 'Explicit HOLD: preserve candidate pending coordinator disposition.',
          evidenceRef: 'PEMSG-HOLD-1',
          relatedPaths: ['scripts/lib/held-candidate.mjs'],
        },
      })
    );

    expect(activeOwner.route).toBe('keep-current-owner');
    expect(activeOwner.dispatchAllowed).toBe(false);
    expect(held.status).toBe('held');
    expect(held.route).toBe('preserve-explicit-hold');
    expect(held.remainingProof).toContain('scripts/lib/held-candidate.mjs');
    expect(held.receiptText).toBeNull();
    expect(held.dispatchAllowed).toBe(false);
    expect(held.transferCompleted).toBe(false);
  });
});
