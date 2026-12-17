import { describe, expect, it } from 'vitest';
import { reconcileObligations, selectOldestUnseenHeaders } from '../lib/king-obligation-reconciliation.mjs';

const SENDER = '11111111-1111-4111-8111-111111111111';
const RECIPIENT = '22222222-2222-4222-8222-222222222222';
const REVIEWER = '33333333-3333-4333-8333-333333333333';
const AUTHORITY = '44444444-4444-4444-8444-444444444444';
const OTHER = '55555555-5555-4555-8555-555555555555';
const KEY = 'PEWORK-227:attempt-2:review-candidate';
const OTHER_KEY = 'PEWORK-227:attempt-2:review-ci-receipt';

function coverage(overrides = {}) {
  return {
    workItemsComplete: true,
    obligationsComplete: true,
    handoffsComplete: true,
    deliveryEvidenceComplete: true,
    dispositionsComplete: true,
    supersessionsComplete: true,
    ...overrides,
  };
}

function workItem(overrides = {}) {
  return {
    code: 'PEWORK-227',
    state: 'In progress',
    attempt: 2,
    ownerAgentId: RECIPIENT,
    ...overrides,
  };
}

function obligation(key = KEY, overrides = {}) {
  return {
    key,
    workItemCode: 'PEWORK-227',
    attempt: 2,
    evidenceRevision: 'revision-a',
    nextCheckpoint: 'Recheck the focused test result.',
    blockedRoute: 'route to the ticket owner',
    ...overrides,
  };
}

function handoff(id, key = KEY, overrides = {}) {
  return {
    id,
    code: `PEMSG-${id}`,
    obligationKey: key,
    workItemCode: 'PEWORK-227',
    attempt: overrides.attempt ?? 2,
    evidenceRevision: overrides.evidenceRevision ?? 'revision-a',
    senderAgentId: SENDER,
    recipientAgentId: RECIPIENT,
    createdAt: '2026-12-16T09:00:00.000000000Z',
    ...overrides,
  };
}

function disposition(id, target, overrides = {}) {
  return {
    id,
    code: `PEMSG-${id}`,
    replyToId: target.id,
    replyToCode: target.code,
    workItemCode: target.workItemCode,
    attempt: target.attempt,
    evidenceRevision: target.evidenceRevision,
    fromAgentId: target.recipientAgentId,
    toAgentId: target.senderAgentId,
    contentDisposition: 'acknowledged',
    contentVerified: true,
    verifiedByAgentId: REVIEWER,
    createdAt: '2026-12-16T10:00:00.000000000Z',
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return {
    access: 'trusted',
    asOf: '2026-12-16T11:00:00.000000000Z',
    coverage: coverage(),
    workItems: [workItem()],
    obligations: [obligation()],
    handoffs: [handoff(1)],
    deliveryEvidence: [],
    dispositions: [],
    supersessions: [],
    authorizedSupersessionAgentIds: [AUTHORITY],
    ...overrides,
  };
}

function header(id, createdAt, overrides = {}) {
  return {
    id,
    code: `PEMSG-${id}`,
    createdAt,
    fromAgentId: SENDER,
    toKind: 'agent',
    toAgentId: RECIPIENT,
    eligibleForAgentId: RECIPIENT,
    ...overrides,
  };
}

function exactSupersession(fromKey = KEY, toKey = OTHER_KEY, overrides = {}) {
  return {
    fromKey,
    toKey,
    sourceMessageId: 90,
    sourceMessageCode: 'PEMSG-90',
    sourceSenderAgentId: AUTHORITY,
    sourceCreatedAt: '2026-12-16T10:30:00.000000000Z',
    sourceFromKey: fromKey,
    sourceToKey: toKey,
    sourceAction: 'supersede',
    sourceReadable: true,
    sourceVerified: true,
    authorityAgentId: AUTHORITY,
    verifiedByAgentId: REVIEWER,
    explicit: true,
    createdAt: '2026-12-16T10:31:00.000000000Z',
    ...overrides,
  };
}

describe('read-only oldest inbox header selection', () => {
  it('surfaces the oldest direct item ahead of a recent flood and uses exact seen IDs', () => {
    const recent = Array.from({ length: 25 }, (_, index) =>
      header(2_000 + index, `2026-12-16T10:${String(index).padStart(2, '0')}:00.000000Z`)
    );
    const rows = [...recent, header(7, '2026-12-15T08:00:00.000000Z'), header(1_999, '2026-12-15T08:00:00.000001Z')];
    const result = selectOldestUnseenHeaders({
      access: 'trusted',
      coverageComplete: true,
      actorAgentId: RECIPIENT,
      lane: 'direct',
      seenMessageIds: [4_000],
      limit: 3,
      rows,
    });

    expect(result.rows.map((row) => row.id)).toEqual([7, 1_999, 2_000]);
    expect(result.remaining).toBe(24);
    expect(result.returnedIds).not.toContain(4_000);
  });

  it('rejects rows outside the exact direct actor scope and own broadcast messages', () => {
    expect(() =>
      selectOldestUnseenHeaders({
        access: 'trusted',
        coverageComplete: true,
        actorAgentId: RECIPIENT,
        lane: 'direct',
        seenMessageIds: [],
        limit: 5,
        rows: [header(1, '2026-12-16T09:00:00Z', { toAgentId: OTHER })],
      })
    ).toThrow(/not a direct message/);

    expect(() =>
      selectOldestUnseenHeaders({
        access: 'trusted',
        coverageComplete: true,
        actorAgentId: RECIPIENT,
        lane: 'broadcast',
        seenMessageIds: [],
        limit: 5,
        rows: [header(2, '2026-12-16T09:00:00Z', { toKind: 'broadcast', fromAgentId: RECIPIENT })],
      })
    ).toThrow(/not an eligible broadcast/);
  });

  it('rejects duplicate message codes even when their numeric IDs differ', () => {
    expect(() =>
      selectOldestUnseenHeaders({
        access: 'trusted',
        coverageComplete: true,
        actorAgentId: RECIPIENT,
        lane: 'direct',
        seenMessageIds: [],
        limit: 5,
        rows: [
          header(1, '2026-12-16T09:00:00Z', { code: 'PEMSG-9' }),
          header(2, '2026-12-16T09:01:00Z', { code: 'PEMSG-9' }),
        ],
      })
    ).toThrow(/duplicate message identity/);
  });

  it('surfaces a late lower-ID direct message once while broadcasts continue and another direct remains unread', () => {
    let seen = [];
    const direct = (rows, limit) =>
      selectOldestUnseenHeaders({
        access: 'trusted',
        coverageComplete: true,
        actorAgentId: RECIPIENT,
        lane: 'direct',
        seenMessageIds: seen,
        limit,
        rows: rows.filter((row) => !seen.includes(row.id)),
      });
    const first = direct([header(100, '2026-12-16T09:00:00Z'), header(101, '2026-12-16T09:01:00Z')], 1);
    seen = [...seen, ...first.returnedIds];
    const visible = [
      header(90, '2026-12-16T08:59:00Z'),
      header(100, '2026-12-16T09:00:00Z'),
      header(101, '2026-12-16T09:01:00Z'),
    ];
    const late = direct(visible, 1);
    seen = [...seen, ...late.returnedIds];
    const remaining = direct(visible, 1);
    const broadcasts = selectOldestUnseenHeaders({
      access: 'trusted',
      coverageComplete: true,
      actorAgentId: RECIPIENT,
      lane: 'broadcast',
      seenMessageIds: [],
      limit: 1,
      rows: [header(200, '2026-12-16T09:02:00Z', { toKind: 'broadcast' })],
    });
    expect([first.returnedIds, late.returnedIds, remaining.returnedIds]).toEqual([[100], [90], [101]]);
    expect(broadcasts.returnedIds).toEqual([200]);
    expect(seen).toEqual([100, 90]);
  });

  it('returns unknown rather than reading an unauthorized or unreadable lane', () => {
    expect(selectOldestUnseenHeaders({ access: 'unauthorized' })).toMatchObject({
      status: 'unknown',
      reason: 'source-unauthorized',
    });
    expect(selectOldestUnseenHeaders({ access: 'unreadable' })).toMatchObject({
      status: 'unknown',
      reason: 'source-unreadable',
    });
  });
});

describe('shadow obligation reconciliation', () => {
  it('coalesces repeated handoff reports by obligation key without resetting the original age', () => {
    const first = handoff(1, KEY, { createdAt: '2026-12-16T09:00:00.000000000Z' });
    const latest = handoff(2, KEY, { createdAt: '2026-12-16T10:00:00.000000000Z' });
    const result = reconcileObligations(snapshot({ handoffs: [latest, first] }));

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      key: KEY,
      openedAt: first.createdAt,
      ageNanoseconds: '7200000000000',
      latestHandoff: { id: 2, code: 'PEMSG-2' },
      liveHandoff: { id: 2, code: 'PEMSG-2' },
      state: 'open',
    });
  });

  it('keeps distinct obligations for the same work item as separate rows', () => {
    const result = reconcileObligations(
      snapshot({
        obligations: [obligation(KEY), obligation(OTHER_KEY)],
        handoffs: [handoff(1, KEY), handoff(2, OTHER_KEY)],
      })
    );

    expect(result.rows.map((row) => row.key).sort()).toEqual([KEY, OTHER_KEY].sort());
    expect(result.outstandingCount).toBe(2);
  });

  it('accepts an exact verified content ACK without a separate delivery receipt', () => {
    const target = handoff(1);
    const result = reconcileObligations(
      snapshot({
        coverage: coverage({ deliveryEvidenceComplete: false }),
        dispositions: [disposition(2, target)],
      })
    );

    expect(result.status).toBe('incomplete');
    expect(result.rows[0]).toMatchObject({
      state: 'acknowledged',
      disposition: 'acknowledged',
      deliveryState: 'confirmed-by-reply',
      liveHandoff: null,
      outstanding: false,
    });
  });

  it.each([
    ['wrong recipient', { fromAgentId: OTHER }],
    ['wrong reply recipient', { toAgentId: OTHER }],
    ['wrong work item attempt', { attempt: 1 }],
    ['wrong evidence revision', { evidenceRevision: 'old-revision' }],
    ['unverified content', { contentVerified: false }],
    ['self verification by the recipient', { verifiedByAgentId: RECIPIENT }],
    ['a reply timestamped before its handoff', { createdAt: '2026-12-16T08:00:00.000000000Z' }],
  ])('does not clear a handoff for %s', (_label, overrides) => {
    const target = handoff(1);
    const result = reconcileObligations(snapshot({ dispositions: [disposition(2, target, overrides)] }));

    expect(result.rows[0]).toMatchObject({ state: 'open', outstanding: true, liveHandoff: { id: 1 } });
  });

  it('does not let an exact reply to an old evidence revision clear the latest handoff', () => {
    const old = handoff(1, KEY, { evidenceRevision: 'revision-old', createdAt: '2026-12-16T09:00:00Z' });
    const current = handoff(2, KEY, { evidenceRevision: 'revision-current', createdAt: '2026-12-16T10:00:00Z' });
    const result = reconcileObligations(
      snapshot({
        obligations: [obligation(KEY, { evidenceRevision: 'revision-current' })],
        handoffs: [old, current],
        dispositions: [disposition(3, old, { evidenceRevision: 'revision-old' })],
      })
    );

    expect(result.rows[0]).toMatchObject({ state: 'open', latestHandoff: { id: 2 }, liveHandoff: { id: 2 } });
  });

  it('keeps a current obligation open when its latest handoff carries stale evidence', () => {
    const stale = handoff(1, KEY, { evidenceRevision: 'revision-old' });
    const result = reconcileObligations(
      snapshot({
        obligations: [obligation(KEY, { evidenceRevision: 'revision-current' })],
        handoffs: [stale],
        dispositions: [disposition(2, stale, { evidenceRevision: 'revision-old' })],
      })
    );

    expect(result.rows[0]).toMatchObject({
      state: 'open',
      reason: 'current-evidence-not-handed-off',
      liveHandoff: null,
      outstanding: true,
    });
  });

  it('preserves the executor candidate and same attempt when a locate request becomes review work', () => {
    const locate = handoff(2260, KEY, {
      workItemCode: 'PEWORK-227',
      attempt: 1,
      evidenceRevision: 'locate-preserve-v1',
      createdAt: '2026-12-16T09:00:00Z',
    });
    const executorReply = disposition(2271, locate, {
      evidenceRevision: 'locate-preserve-v1',
      contentDisposition: 'other',
      verifiedByAgentId: null,
      createdAt: '2026-12-16T09:10:00Z',
    });
    const result = reconcileObligations(
      snapshot({
        workItems: [workItem({ attempt: 1 })],
        obligations: [
          obligation(KEY, {
            attempt: 1,
            evidenceRevision: 'review-lawful-disposition-v2',
            preservedEvidenceRef: 'candidate:c5ce4a3e',
            nextCheckpoint: 'Review the preserved candidate and decide lawful disposition.',
            blockedRoute: 'The current owner must review the candidate before routing.',
          }),
        ],
        handoffs: [locate],
        dispositions: [executorReply],
      })
    );

    expect(result.rows[0]).toMatchObject({
      attempt: 1,
      currentAttempt: 1,
      ownerAgentId: RECIPIENT,
      preservedEvidenceRef: 'candidate:c5ce4a3e',
      openedAt: locate.createdAt,
      state: 'open',
      reason: 'current-evidence-not-handed-off',
      outstanding: true,
      latestHandoff: { id: 2260, code: 'PEMSG-2260' },
      liveHandoff: null,
      nextCheckpoint: 'Review the preserved candidate and decide lawful disposition.',
      blockedRoute: 'The current owner must review the candidate before routing.',
    });
  });

  it('preserves a blocked reply as outstanding and carries its route and checkpoint', () => {
    const target = handoff(1);
    const result = reconcileObligations(
      snapshot({
        dispositions: [
          disposition(2, target, {
            contentDisposition: 'blocked',
            blockedRoute: 'Dot must resolve the runner owner.',
            nextCheckpoint: 'Check the exact run after owner response.',
          }),
        ],
      })
    );

    expect(result.rows[0]).toMatchObject({
      state: 'blocked',
      disposition: 'blocked',
      outstanding: true,
      deliveryState: 'confirmed-by-reply',
      liveHandoff: null,
      blockedRoute: 'Dot must resolve the runner owner.',
      nextCheckpoint: 'Check the exact run after owner response.',
    });
  });

  it('clears only an explicit supersession from a listed authority with an independent verifier', () => {
    const result = reconcileObligations(
      snapshot({
        obligations: [obligation(KEY), obligation(OTHER_KEY)],
        handoffs: [handoff(1, KEY), handoff(2, OTHER_KEY)],
        supersessions: [exactSupersession()],
      })
    );

    expect(result.rows.find((row) => row.key === KEY)).toMatchObject({
      state: 'superseded',
      outstanding: false,
      supersededBy: OTHER_KEY,
      liveHandoff: null,
    });
  });

  it('does not clear or expose a live handoff with incomplete handoff history', () => {
    const target = handoff(1);
    const result = reconcileObligations(
      snapshot({
        coverage: coverage({ handoffsComplete: false }),
        obligations: [obligation(KEY), obligation(OTHER_KEY)],
        handoffs: [target, handoff(2, OTHER_KEY)],
        dispositions: [disposition(3, target)],
        supersessions: [exactSupersession()],
      })
    );

    expect(result.rows.find((row) => row.key === KEY)).toMatchObject({
      state: 'unknown',
      outstanding: true,
      liveHandoff: null,
      ageStatus: 'unknown',
    });
  });

  it('does not let a same-time earlier source supersede a later ordered handoff', () => {
    const time = '2026-12-16T10:30:00Z';
    const result = reconcileObligations(
      snapshot({
        obligations: [obligation(KEY), obligation(OTHER_KEY)],
        handoffs: [handoff(100, KEY, { createdAt: time }), handoff(2, OTHER_KEY)],
        supersessions: [
          exactSupersession(KEY, OTHER_KEY, {
            sourceCreatedAt: time,
            createdAt: time,
          }),
        ],
      })
    );

    expect(result.rows.find((row) => row.key === KEY)).toMatchObject({
      state: 'open',
      outstanding: true,
      reason: 'supersession-not-verified',
    });
  });

  it('lets an explicit new-attempt supersession close the old attempt only', () => {
    const oldKey = 'PEWORK-227:attempt-1:preserve-candidate';
    const newKey = 'PEWORK-227:attempt-2:review-candidate';
    const result = reconcileObligations(
      snapshot({
        workItems: [workItem({ attempt: 2 })],
        obligations: [
          obligation(oldKey, { attempt: 1, evidenceRevision: 'preserve-v1' }),
          obligation(newKey, { attempt: 2, evidenceRevision: 'review-v2' }),
        ],
        handoffs: [
          handoff(1, oldKey, { attempt: 1, evidenceRevision: 'preserve-v1' }),
          handoff(2, newKey, { attempt: 2, evidenceRevision: 'review-v2' }),
        ],
        supersessions: [exactSupersession(oldKey, newKey)],
      })
    );

    expect(result.rows.find((row) => row.key === oldKey)).toMatchObject({
      state: 'superseded',
      outstanding: false,
      supersededBy: newKey,
    });
    expect(result.rows.find((row) => row.key === newKey)).toMatchObject({
      state: 'open',
      outstanding: true,
      attempt: 2,
    });
  });

  it.each([
    ['unauthorized source', { authorityAgentId: OTHER, sourceSenderAgentId: OTHER }],
    ['unreadable source', { sourceReadable: false }],
    ['missing exact source action', { sourceAction: 'close' }],
    ['unverified source text', { sourceVerified: false }],
    ['wrong source target', { sourceToKey: KEY }],
    ['same authority and verifier', { verifiedByAgentId: AUTHORITY }],
  ])('does not treat %s as a supersession', (_label, overrides) => {
    const result = reconcileObligations(
      snapshot({
        obligations: [obligation(KEY), obligation(OTHER_KEY)],
        handoffs: [handoff(1, KEY), handoff(2, OTHER_KEY)],
        supersessions: [exactSupersession(KEY, OTHER_KEY, overrides)],
      })
    );

    expect(result.rows.find((row) => row.key === KEY)).toMatchObject({
      state: 'open',
      outstanding: true,
      reason: 'supersession-not-verified',
    });
  });

  it('does not let incomplete supersession coverage suppress an exact ACK', () => {
    const target = handoff(1);
    const result = reconcileObligations(
      snapshot({
        coverage: coverage({ supersessionsComplete: false }),
        dispositions: [disposition(2, target)],
      })
    );

    expect(result.status).toBe('incomplete');
    expect(result.rows[0]).toMatchObject({ state: 'acknowledged', outstanding: false });
  });

  it('does not clear contradictory same-time replies or later failed-delivery evidence', () => {
    const target = handoff(1);
    const sameTime = '2026-12-16T10:00:00.000000000Z';
    const conflictingReplies = reconcileObligations(
      snapshot({
        dispositions: [
          disposition(2, target, { createdAt: sameTime }),
          disposition(3, target, { createdAt: sameTime, contentDisposition: 'blocked' }),
        ],
      })
    );
    expect(conflictingReplies.rows[0]).toMatchObject({
      state: 'unknown',
      reason: 'conflicting-exact-replies',
      outstanding: true,
    });

    const laterFailure = reconcileObligations(
      snapshot({
        dispositions: [disposition(2, target)],
        deliveryEvidence: [
          { handoffId: 1, handoffCode: 'PEMSG-1', state: 'failed', observedAt: '2026-12-16T10:01:00Z' },
        ],
      })
    );
    expect(laterFailure.rows[0]).toMatchObject({
      state: 'unknown',
      reason: 'reply-conflicts-with-delivery-evidence',
      outstanding: true,
    });
  });

  it('lets a reply supersede earlier failed-delivery evidence', () => {
    const target = handoff(1);
    const result = reconcileObligations(
      snapshot({
        dispositions: [disposition(2, target)],
        deliveryEvidence: [
          { handoffId: 1, handoffCode: 'PEMSG-1', state: 'failed', observedAt: '2026-12-16T09:30:00Z' },
        ],
      })
    );

    expect(result.rows[0]).toMatchObject({
      state: 'acknowledged',
      deliveryState: 'confirmed-by-reply',
      outstanding: false,
    });
  });

  it('preserves unknown status for unreadable, unauthorized, or incomplete sources', () => {
    expect(reconcileObligations({ access: 'unauthorized' })).toMatchObject({
      status: 'unknown',
      reason: 'source-unauthorized',
      outstandingCount: null,
    });
    expect(reconcileObligations({ access: 'unreadable' })).toMatchObject({
      status: 'unknown',
      reason: 'source-unreadable',
      outstandingCount: null,
    });

    const incomplete = reconcileObligations(
      snapshot({
        coverage: coverage({ dispositionsComplete: false }),
      })
    );
    expect(incomplete.status).toBe('incomplete');
    expect(incomplete.rows[0]).toMatchObject({
      state: 'unknown',
      reason: 'disposition-coverage-incomplete',
      outstanding: true,
    });
    expect(incomplete.outstandingCount).toBe(1);
  });

  it('rejects duplicate message identities and future evidence', () => {
    expect(() =>
      reconcileObligations(snapshot({ handoffs: [handoff(1), handoff(1, KEY, { code: 'PEMSG-2' })] }))
    ).toThrow(/duplicate message identity/);

    expect(() =>
      reconcileObligations(snapshot({ handoffs: [handoff(1, KEY, { createdAt: '2026-12-16T11:00:00.000000001Z' })] }))
    ).toThrow(/after the report as-of time/);
  });

  it('uses sub-millisecond chronology to keep age and oldest-first ordering exact', () => {
    const result = reconcileObligations(
      snapshot({
        obligations: [obligation(KEY), obligation(OTHER_KEY)],
        handoffs: [
          handoff(1, KEY, { createdAt: '2026-12-16T09:00:00.000000001Z' }),
          handoff(2, OTHER_KEY, { createdAt: '2026-12-16T09:00:00.000000002Z' }),
        ],
      })
    );

    expect(result.rows[0].key).toBe(KEY);
    expect(result.rows[0].ageNanoseconds).toBe('7199999999999');
    expect(result.rows[1].ageNanoseconds).toBe('7199999999998');
  });
});
