import { describe, expect, it } from 'vitest';
import {
  buildStaleHandoffReceipt,
  MAX_ROUTING_EVIDENCE_AGE_MS,
  OWNER_ACTIVITY_WINDOW_MS,
} from '../lib/king-stale-handoff-receipt.mjs';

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
    scope: { workItemCode: ITEM, attempt: 1, ownerAgentId: OWNER },
    relationship: null,
    observedAt: AS_OF,
    authorAgentId: AUTHOR,
    branchRef: 'refs/heads/task/pework-1107-held-candidate',
    patchRef: null,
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
      observedAt: AS_OF,
      evidenceRef: 'git:origin-main',
    },
    ...overrides,
  };
}

function hold(overrides = {}) {
  return {
    status: 'clear',
    scope: { workItemCode: ITEM, attempt: 1, ownerAgentId: OWNER },
    observedAt: AS_OF,
    reason: null,
    evidenceRef: 'PEMSG-1107-HOLD-CHECK',
    relatedPaths: [],
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return {
    version: 2,
    asOf: AS_OF,
    workItem: { workItemCode: ITEM, attempt: 1, ownerAgentId: OWNER, state: 'Review' },
    expectedIdentity: { workItemCode: ITEM, attempt: 1, ownerAgentId: OWNER },
    currentOwnerTenure: {
      workItemCode: ITEM,
      attempt: 1,
      ownerAgentId: OWNER,
      startedAt: '2026-12-20T23:59:00Z',
      evidenceRef: 'work-item-owner-event:current-tenure',
    },
    namedSuccessor: { agentId: SUCCESSOR, handle: 'successor-01' },
    ownerActivityComplete: true,
    activitySignals: [ownerSignal()],
    candidate: candidate(),
    hold: hold(),
    hostVisibility: 'available',
    ...overrides,
  };
}

describe('read-only stale-owner handoff receipt', () => {
  it('counts exact owner edits and prevents routing with a recent attributable heartbeat', () => {
    const edit = buildStaleHandoffReceipt(
      snapshot({
        activitySignals: [
          ownerSignal(),
          ownerSignal({ kind: 'heartbeat', createdAt: '2026-12-21T11:58:00Z' }),
          ownerSignal({ kind: 'ticket-edit', createdAt: '2026-12-21T11:59:00Z' }),
        ],
      })
    );
    expect(edit.status).toBe('owner-active');
    expect(edit.ownerActivity.lastOwnerActivityAt).toBe('2026-12-21T11:59:00Z');
    const heartbeat = buildStaleHandoffReceipt(
      snapshot({
        activitySignals: [ownerSignal(), ownerSignal({ kind: 'heartbeat', createdAt: '2026-12-21T11:59:00Z' })],
      })
    );
    expect(heartbeat.status).toBe('incomplete');
    expect(heartbeat.receiptText).toBeNull();
    expect(heartbeat.dispatchAllowed).toBe(false);
  });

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

  it('does not reuse owner activity from a previous same-attempt ownership tenure', () => {
    const result = buildStaleHandoffReceipt(
      snapshot({
        currentOwnerTenure: {
          workItemCode: ITEM,
          attempt: 1,
          ownerAgentId: OWNER,
          startedAt: '2026-12-21T11:59:00Z',
          evidenceRef: 'work-item-owner-event:owner-returned',
        },
        activitySignals: [ownerSignal({ createdAt: '2026-12-21T00:00:00Z' })],
      })
    );

    expect(result.ownerActivity.status).toBe('unknown');
    expect(result.ownerActivity.lastOwnerActivityAt).toBeNull();
    expect(result.currentOwnerTenure.startedAt).toBe('2026-12-21T11:59:00Z');
    expect(result.status).toBe('incomplete');
    expect(result.route).toBe('gather-missing-proof');
    expect(result.receiptText).toBeNull();
  });

  it('does not treat a timestamp tie as proof that an event followed the current tenure', () => {
    const result = buildStaleHandoffReceipt(
      snapshot({
        currentOwnerTenure: {
          workItemCode: ITEM,
          attempt: 1,
          ownerAgentId: OWNER,
          startedAt: '2026-12-21T00:00:00Z',
          evidenceRef: 'work-item-owner-event:owner-returned',
        },
        activitySignals: [ownerSignal({ createdAt: '2026-12-21T00:00:00Z' })],
      })
    );

    expect(result.ownerActivity.status).toBe('unknown');
    expect(result.status).toBe('incomplete');
    expect(result.route).toBe('gather-missing-proof');
    expect(result.receiptText).toBeNull();
  });

  it('requires current-owner tenure evidence for the exact ticket and attempt', () => {
    expect(() =>
      buildStaleHandoffReceipt(
        snapshot({
          currentOwnerTenure: {
            workItemCode: 'PEWORK-1108',
            attempt: 1,
            ownerAgentId: OWNER,
            startedAt: '2026-12-20T23:59:00Z',
            evidenceRef: 'work-item-owner-event:other-ticket',
          },
        })
      )
    ).toThrow(/current owner tenure does not match the ticket, attempt, and owner/);
  });

  it('returns incomplete when current-owner tenure evidence is missing', () => {
    const result = buildStaleHandoffReceipt(snapshot({ currentOwnerTenure: null }));

    expect(result.status).toBe('incomplete');
    expect(result.route).toBe('gather-missing-proof');
    expect(result.remainingProof.join(' ')).toMatch(/Record the current owner tenure/);
    expect(result.receiptText).toBeNull();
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
        currentOwnerTenure: {
          workItemCode: ITEM,
          attempt: 1,
          ownerAgentId: OWNER,
          startedAt: '2026-12-20T19:59:00Z',
          evidenceRef: 'work-item-owner-event:current-tenure',
        },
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

  it('requires candidate and hold evidence to match the exact ticket attempt', () => {
    const wrongCandidate = buildStaleHandoffReceipt(
      snapshot({ candidate: candidate({ scope: { workItemCode: ITEM, attempt: 2, ownerAgentId: OWNER } }) })
    );
    const wrongHold = buildStaleHandoffReceipt(
      snapshot({ hold: hold({ scope: { workItemCode: 'PEWORK-1108', attempt: 1, ownerAgentId: OWNER } }) })
    );
    const changedCandidateOwner = buildStaleHandoffReceipt(
      snapshot({
        candidate: candidate({ scope: { workItemCode: ITEM, attempt: 1, ownerAgentId: SUCCESSOR } }),
      })
    );
    const changedHoldOwner = buildStaleHandoffReceipt(
      snapshot({ hold: hold({ scope: { workItemCode: ITEM, attempt: 1, ownerAgentId: SUCCESSOR } }) })
    );

    expect(wrongCandidate.status).toBe('incomplete');
    expect(wrongCandidate.receiptText).toBeNull();
    expect(wrongCandidate.remainingProof.join(' ')).toMatch(/candidate does not match the current owner scope/);
    expect(wrongHold.status).toBe('incomplete');
    expect(wrongHold.receiptText).toBeNull();
    expect(wrongHold.remainingProof.join(' ')).toMatch(/hold evidence is not scoped/);
    expect(changedCandidateOwner.status).toBe('incomplete');
    expect(changedCandidateOwner.remainingProof.join(' ')).toMatch(/explicit predecessor relationship/);
    expect(changedHoldOwner.status).toBe('incomplete');
    expect(changedHoldOwner.remainingProof.join(' ')).toMatch(/non-active hold evidence is not scoped/);
  });

  it('accepts a prior-owner candidate only when its explicit relationship targets the current scope', () => {
    const result = buildStaleHandoffReceipt(
      snapshot({
        candidate: candidate({
          scope: { workItemCode: ITEM, attempt: 1, ownerAgentId: SUCCESSOR },
          relationship: {
            kind: 'explicit-owner-handoff',
            from: { workItemCode: ITEM, attempt: 1, ownerAgentId: SUCCESSOR },
            to: { workItemCode: ITEM, attempt: 1, ownerAgentId: OWNER },
            evidenceRef: 'PEMSG-EXPLICIT-CANDIDATE-CARRY-FORWARD',
          },
        }),
      })
    );

    expect(result.status).toBe('ready');
    expect(result.route).toBe('compare-candidate-before-edit');
  });

  it('requires explicit relation types for cross-ticket carry-forward and same-attempt owner change', () => {
    expect(() =>
      buildStaleHandoffReceipt(
        snapshot({
          candidate: candidate({
            scope: { workItemCode: ITEM, attempt: 1, ownerAgentId: SUCCESSOR },
            relationship: {
              kind: 'explicit-predecessor',
              from: { workItemCode: ITEM, attempt: 1, ownerAgentId: SUCCESSOR },
              to: { workItemCode: ITEM, attempt: 1, ownerAgentId: OWNER },
              evidenceRef: 'PEMSG-WRONG-RELATION-KIND',
            },
          }),
        })
      )
    ).toThrow(/same-attempt owner changes must use explicit-owner-handoff/);
    expect(() =>
      buildStaleHandoffReceipt(
        snapshot({
          candidate: candidate({
            scope: { workItemCode: ITEM, attempt: 1, ownerAgentId: null },
            relationship: {
              kind: 'explicit-owner-handoff',
              from: { workItemCode: ITEM, attempt: 1, ownerAgentId: null },
              to: { workItemCode: ITEM, attempt: 1, ownerAgentId: OWNER },
              evidenceRef: 'PEMSG-UNKNOWN-OWNER-HANDOFF',
            },
          }),
        })
      )
    ).toThrow(/same-attempt owner handoffs require identified owners/);

    const crossTicket = buildStaleHandoffReceipt(
      snapshot({
        candidate: candidate({
          scope: { workItemCode: 'PEWORK-1093', attempt: 1, ownerAgentId: SUCCESSOR },
          relationship: {
            kind: 'explicit-cross-ticket',
            from: { workItemCode: 'PEWORK-1093', attempt: 1, ownerAgentId: SUCCESSOR },
            to: { workItemCode: ITEM, attempt: 1, ownerAgentId: OWNER },
            evidenceRef: 'PEMSG-EXPLICIT-1093-TO-1107-CARRY',
          },
        }),
      })
    );

    expect(crossTicket.status).toBe('ready');
    expect(crossTicket.route).toBe('compare-candidate-before-edit');

    const priorAttempt = buildStaleHandoffReceipt(
      snapshot({
        workItem: { workItemCode: ITEM, attempt: 2, ownerAgentId: OWNER, state: 'Review' },
        expectedIdentity: { workItemCode: ITEM, attempt: 2, ownerAgentId: OWNER },
        currentOwnerTenure: {
          workItemCode: ITEM,
          attempt: 2,
          ownerAgentId: OWNER,
          startedAt: '2026-12-20T23:59:00Z',
          evidenceRef: 'work-item-owner-event:attempt-2-tenure',
        },
        activitySignals: [ownerSignal({ attempt: 2 })],
        hold: hold({ scope: { workItemCode: ITEM, attempt: 2, ownerAgentId: OWNER } }),
        candidate: candidate({
          scope: { workItemCode: ITEM, attempt: 1, ownerAgentId: SUCCESSOR },
          relationship: {
            kind: 'explicit-predecessor',
            from: { workItemCode: ITEM, attempt: 1, ownerAgentId: SUCCESSOR },
            to: { workItemCode: ITEM, attempt: 2, ownerAgentId: OWNER },
            evidenceRef: 'PEMSG-EXPLICIT-ATTEMPT-1-TO-2-CARRY',
          },
        }),
      })
    );

    expect(priorAttempt.status).toBe('ready');
    expect(priorAttempt.route).toBe('compare-candidate-before-edit');
  });

  it('rejects stale routing evidence and future candidate or main observations', () => {
    const boundaryAt = new Date(Date.parse(AS_OF) - MAX_ROUTING_EVIDENCE_AGE_MS).toISOString();
    const staleHold = buildStaleHandoffReceipt(
      snapshot({
        hold: hold({ observedAt: new Date(Date.parse(AS_OF) - MAX_ROUTING_EVIDENCE_AGE_MS - 1).toISOString() }),
      })
    );
    const justPastBoundary = buildStaleHandoffReceipt(
      snapshot({ hold: hold({ observedAt: '2026-12-21T11:29:59.999999999Z' }) })
    );
    const candidateJustPastBoundary = buildStaleHandoffReceipt(
      snapshot({ candidate: candidate({ observedAt: '2026-12-21T11:29:59.999999999Z' }) })
    );
    const staleCandidate = buildStaleHandoffReceipt(
      snapshot({
        candidate: candidate({
          observedAt: new Date(Date.parse(AS_OF) - MAX_ROUTING_EVIDENCE_AGE_MS - 1).toISOString(),
        }),
      })
    );
    const staleMain = buildStaleHandoffReceipt(
      snapshot({
        candidate: candidate({
          currentMain: {
            accessible: true,
            sha: MAIN,
            containsCandidate: false,
            observedAt: new Date(Date.parse(AS_OF) - MAX_ROUTING_EVIDENCE_AGE_MS - 1).toISOString(),
            evidenceRef: 'git:origin-main',
          },
        }),
      })
    );
    const atFreshnessBoundary = buildStaleHandoffReceipt(
      snapshot({
        candidate: candidate({
          observedAt: boundaryAt,
          currentMain: {
            accessible: true,
            sha: MAIN,
            containsCandidate: false,
            observedAt: boundaryAt,
            evidenceRef: 'git:origin-main',
          },
        }),
        hold: hold({ observedAt: boundaryAt }),
      })
    );

    expect(staleHold.status).toBe('incomplete');
    expect(staleHold.remainingProof.join(' ')).toMatch(/clear-hold evidence is stale/);
    expect(justPastBoundary.status).toBe('incomplete');
    expect(justPastBoundary.remainingProof.join(' ')).toMatch(/clear-hold evidence is stale/);
    expect(candidateJustPastBoundary.status).toBe('incomplete');
    expect(candidateJustPastBoundary.remainingProof.join(' ')).toMatch(/candidate evidence is stale/);
    expect(staleCandidate.status).toBe('incomplete');
    expect(staleCandidate.remainingProof.join(' ')).toMatch(/candidate evidence is stale/);
    expect(staleMain.status).toBe('incomplete');
    expect(staleMain.remainingProof.join(' ')).toMatch(/current-main comparison is stale/);
    expect(atFreshnessBoundary.status).toBe('ready');
    expect(() => JSON.stringify(atFreshnessBoundary)).not.toThrow();
    expect(() =>
      buildStaleHandoffReceipt(snapshot({ candidate: candidate({ observedAt: '2026-12-21T12:01:00Z' }) }))
    ).toThrow(/candidate is observed after/);
    expect(() =>
      buildStaleHandoffReceipt(
        snapshot({
          candidate: candidate({
            currentMain: {
              accessible: true,
              sha: MAIN,
              containsCandidate: false,
              observedAt: '2026-12-21T12:01:00Z',
              evidenceRef: 'git:origin-main',
            },
          }),
        })
      )
    ).toThrow(/currentMain is observed after/);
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
          scope: { workItemCode: ITEM, attempt: 1, ownerAgentId: OWNER },
          observedAt: AS_OF,
          authorAgentId: null,
          branchRef: null,
          patchRef: null,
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
            observedAt: AS_OF,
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
        currentOwnerTenure: null,
        namedSuccessor: { agentId: OWNER, handle: 'current-owner' },
        candidate: candidate({
          currentMain: {
            accessible: true,
            sha: MAIN,
            containsCandidate: true,
            observedAt: AS_OF,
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
                observedAt: AS_OF,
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
            observedAt: AS_OF,
            evidenceRef: 'git:origin-main-contains-exact-sha',
          },
        }),
      },
      {
        candidate: candidate({
          scope: { workItemCode: 'PEWORK-1108', attempt: 1, ownerAgentId: OWNER },
        }),
        namedSuccessor: { agentId: OWNER, handle: 'current-owner' },
      },
      { workItem: { workItemCode: ITEM, attempt: 1, ownerAgentId: OWNER, state: 'Done' } },
    ]) {
      const result = buildStaleHandoffReceipt(
        snapshot({
          ...overrides,
          hold: hold({
            status: 'active',
            reason: 'Explicit HOLD: preserve candidate pending coordinator disposition.',
            evidenceRef: 'PEMSG-HOLD-1',
          }),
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
        hold: hold({ status: 'unknown', reason: null, evidenceRef: null }),
      })
    );

    expect(result.status).toBe('incomplete');
    expect(result.route).toBe('gather-missing-proof');
    expect(result.receiptText).toBeNull();
    expect(result.dispatchAllowed).toBe(false);
  });

  it('routes an unowned Done ticket to delivery proof without owner-tenure evidence', () => {
    const result = buildStaleHandoffReceipt(
      snapshot({
        workItem: { workItemCode: ITEM, attempt: 1, ownerAgentId: null, state: 'Done' },
        expectedIdentity: { workItemCode: ITEM, attempt: 1, ownerAgentId: null },
        currentOwnerTenure: null,
        candidate: candidate({ scope: { workItemCode: ITEM, attempt: 1, ownerAgentId: null } }),
        hold: hold({ scope: { workItemCode: ITEM, attempt: 1, ownerAgentId: null } }),
      })
    );

    expect(result.status).toBe('proof-required');
    expect(result.route).toBe('verify-delivery-or-close');
    expect(result.sufficientForHumanRouting).toBe(true);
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
            observedAt: AS_OF,
            evidenceRef: 'git:origin-main',
          },
        }),
      })
    );

    expect(result.status).toBe('incomplete');
    expect(result.remainingProof.join(' ')).toMatch(/exact uncommitted tree or patch identity/);
    expect(result.receiptText).toBeNull();
  });

  it('keeps an exact uncommitted candidate on compare-before-edit until its tree is checked', () => {
    const result = buildStaleHandoffReceipt(
      snapshot({
        candidate: candidate({
          commitSha: null,
          treeSha: TREE,
          currentMain: {
            accessible: true,
            sha: MAIN,
            containsCandidate: null,
            observedAt: AS_OF,
            evidenceRef: 'git:origin-main',
          },
        }),
      })
    );

    expect(result.status).toBe('ready');
    expect(result.route).toBe('compare-candidate-before-edit');
    expect(result.receiptText).toContain(`uncommitted tree ${TREE}`);
    expect(result.receiptText).toContain('/work/pework-1107');
    expect(result.remainingProof.join(' ')).toMatch(/Compare the exact uncommitted tree or patch/);
    expect(result.remainingProof.join(' ')).not.toMatch(/Verify exact review, publication, and CI/);
  });

  it('does not use a committed branch ref as the locator for an uncommitted tree', () => {
    const result = buildStaleHandoffReceipt(
      snapshot({
        candidate: candidate({
          commitSha: null,
          treeSha: TREE,
          patchRef: null,
          worktreePath: null,
          currentMain: {
            accessible: true,
            sha: MAIN,
            containsCandidate: null,
            observedAt: AS_OF,
            evidenceRef: 'git:origin-main',
          },
        }),
      })
    );

    expect(result.status).toBe('incomplete');
    expect(result.remainingProof.join(' ')).toMatch(/branch ref does not identify its dirty tree/);
    expect(result.receiptText).toBeNull();
  });

  it('rejects a host-unavailable path-only candidate and accepts an independent branch locator', () => {
    const pathOnly = buildStaleHandoffReceipt(
      snapshot({
        hostVisibility: 'unavailable',
        candidate: candidate({ branchRef: null, patchRef: null }),
      })
    );
    const branchVisible = buildStaleHandoffReceipt(
      snapshot({
        hostVisibility: 'unavailable',
        candidate: candidate({ branchRef: 'refs/heads/task/pework-1107-held-candidate' }),
      })
    );
    const uncommittedBranchOnly = buildStaleHandoffReceipt(
      snapshot({
        hostVisibility: 'unavailable',
        candidate: candidate({
          commitSha: null,
          treeSha: TREE,
          currentMain: {
            accessible: true,
            sha: MAIN,
            containsCandidate: null,
            observedAt: AS_OF,
            evidenceRef: 'git:origin-main',
          },
        }),
      })
    );
    const uncommittedPatchVisible = buildStaleHandoffReceipt(
      snapshot({
        hostVisibility: 'unavailable',
        candidate: candidate({
          commitSha: null,
          treeSha: TREE,
          branchRef: 'refs/heads/task/pework-1107-held-candidate',
          patchRef: 'PEPATCH-1107-1',
          currentMain: {
            accessible: true,
            sha: MAIN,
            containsCandidate: null,
            observedAt: AS_OF,
            evidenceRef: 'git:origin-main',
          },
        }),
      })
    );

    expect(pathOnly.status).toBe('incomplete');
    expect(pathOnly.remainingProof.join(' ')).toMatch(/no independently accessible branch or patch locator/);
    expect(branchVisible.status).toBe('ready');
    expect(uncommittedBranchOnly.status).toBe('incomplete');
    expect(uncommittedBranchOnly.remainingProof.join(' ')).toMatch(/independently accessible branch or patch locator/);
    expect(uncommittedPatchVisible.status).toBe('ready');
    expect(uncommittedPatchVisible.receiptText).toContain('PEPATCH-1107-1');
    expect(uncommittedPatchVisible.receiptText).not.toContain('refs/heads/task/pework-1107-held-candidate');
  });

  it('routes equal candidate and main SHAs to delivery proof and rejects contradictory evidence', () => {
    const landed = buildStaleHandoffReceipt(
      snapshot({
        candidate: candidate({
          currentMain: {
            accessible: true,
            sha: COMMIT,
            containsCandidate: null,
            observedAt: AS_OF,
            evidenceRef: 'git:origin-main-at-candidate',
          },
        }),
      })
    );

    expect(landed.status).toBe('proof-required');
    expect(landed.route).toBe('verify-delivery-or-close');
    expect(landed.candidate.currentMain.containsCandidate).toBe(true);
    expect(() =>
      buildStaleHandoffReceipt(
        snapshot({
          candidate: candidate({
            currentMain: {
              accessible: true,
              sha: COMMIT,
              containsCandidate: false,
              observedAt: AS_OF,
              evidenceRef: 'git:origin-main-at-candidate',
            },
          }),
        })
      )
    ).toThrow(/equals current main but containsCandidate is false/);
  });

  it('refuses to address a stale-owner handoff back to the same owner', () => {
    const result = buildStaleHandoffReceipt(snapshot({ namedSuccessor: { agentId: OWNER, handle: 'current-owner' } }));

    expect(result.status).toBe('incomplete');
    expect(result.route).toBe('gather-missing-proof');
    expect(result.receiptText).toBeNull();
    expect(result.remainingProof.join(' ')).toMatch(/must differ from the current owner/);
  });

  it('keeps an active owner and an explicit hold out of dispatch', () => {
    const activeOwner = buildStaleHandoffReceipt(
      snapshot({
        activitySignals: [ownerSignal({ createdAt: '2026-12-21T11:59:00Z' })],
      })
    );
    const held = buildStaleHandoffReceipt(
      snapshot({
        hold: hold({
          status: 'active',
          reason: 'Explicit HOLD: preserve candidate pending coordinator disposition.',
          evidenceRef: 'PEMSG-HOLD-1',
          relatedPaths: ['scripts/lib/held-candidate.mjs'],
        }),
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
