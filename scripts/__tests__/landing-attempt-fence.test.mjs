import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { landCas } from '../lib/landing/cas.mjs';
import {
  checkAfterLanding,
  confirmAdmission,
  createFenceHook,
  createGitReader,
  createKingReader,
  decideFence,
  FENCE_CODES,
  FenceRefusal,
  findHeldHits,
  kingSnapshotSql,
  normalizeClaim,
  normalizeSnapshot,
} from '../lib/landing/attempt-fence.mjs';

vi.setConfig({ testTimeout: 30_000 });

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const R = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TICKET = 'PEWORK-389';
const CHAT_ID = '123e4567-e89b-12d3-a456-426614174000';
const sha = (n) => n.toString(16).padStart(40, '0');
const ROOT = sha(1);
const INCOMING = sha(2);

/** An in-memory King: the work item row and its event stream, with deterministic interleaving points around `read`. */
class FakeKing {
  constructor(ticket = TICKET, { attempt = 0 } = {}) {
    this.item = { code: ticket, state: 'Proposed', owner_agent_id: null, attempt };
    this.events = [];
    this.nextId = 800;
    this.reads = 0;
    this.beforeRead = [];
    this.failWith = null;
  }
  emit(fromState, toState, fromOwner, toOwner, actor) {
    this.nextId += 1;
    this.events.push({
      id: this.nextId,
      event: 'state_change',
      from_state: fromState,
      to_state: toState,
      from_owner: fromOwner,
      to_owner: toOwner,
      actor_agent_id: actor,
      at: '2026-12-14T00:00:00Z',
    });
    return this.nextId;
  }
  claim(actor) {
    this.item = { ...this.item, state: 'Claimed', owner_agent_id: actor, attempt: this.item.attempt + 1 };
    return this.emit('Proposed', 'Claimed', null, actor, actor);
  }
  start(actor) {
    this.item.state = 'In progress';
    return this.emit('Claimed', 'In progress', actor, actor, actor);
  }
  review(actor) {
    this.item.state = 'Review';
    return this.emit('In progress', 'Review', actor, actor, actor);
  }
  relinquish(actor) {
    const owner = this.item.owner_agent_id;
    this.item = { ...this.item, state: 'Proposed', owner_agent_id: null };
    return this.emit('In progress', 'Proposed', owner, null, actor);
  }
  /** Claim and start as `actor` in one go; returns the claim event id (what the actor would pin). */
  take(actor) {
    const id = this.claim(actor);
    this.start(actor);
    return id;
  }
  async read() {
    this.reads += 1;
    const step = this.beforeRead.shift();
    if (step) await step(this);
    if (this.failWith === 'throw') throw new Error('King is down');
    if (this.failWith === 'null') return null;
    if (this.failWith === 'garbage') return normalizeSnapshot({ item: { code: 5 }, events: 'no' });
    return normalizeSnapshot(JSON.parse(JSON.stringify({ item: this.item, events: this.events })));
  }
  /** What the code under test is given: it can read, and nothing else. */
  readOnly() {
    return { read: () => this.read() };
  }
}

const claimOf = (king, actor, claimEventId, extra = {}) => ({
  ticket: TICKET,
  actor,
  attempt: king.item.attempt,
  claimEventId,
  incoming: INCOMING,
  repositoryRoot: ROOT,
  ...extra,
});
const snapshotOf = (king) => normalizeSnapshot(JSON.parse(JSON.stringify({ item: king.item, events: king.events })));
const decide = (king, claim, findings) =>
  decideFence({ claim: normalizeClaim(claim), snapshot: snapshotOf(king), findings });

describe('normalizeClaim', () => {
  const good = { ticket: TICKET, actor: A.toUpperCase(), attempt: 0, incoming: INCOMING, repositoryRoot: ROOT };

  it('accepts a complete claim, lower-cases the actor, and defaults the optional pins to null', () => {
    expect(normalizeClaim(good)).toEqual({
      ticket: TICKET,
      actor: A,
      attempt: 0,
      claimEventId: null,
      incoming: INCOMING,
      repositoryRoot: ROOT,
      expectedCandidate: null,
      handoff: null,
    });
  });

  it.each([
    [null, 'claim'],
    [{ ...good, ticket: 'pework-1' }, 'ticket'],
    [{ ...good, ticket: undefined }, 'ticket'],
    [{ ...good, actor: 'not-a-uuid' }, 'actor'],
    [{ ...good, actor: 'Dev <dev@example.com>' }, 'actor'],
    [{ ...good, attempt: -1 }, 'attempt'],
    [{ ...good, attempt: 1.5 }, 'attempt'],
    [{ ...good, attempt: '1' }, 'attempt'],
    [{ ...good, claimEventId: 0 }, 'claimEventId'],
    [{ ...good, claimEventId: '7' }, 'claimEventId'],
    [{ ...good, incoming: INCOMING.slice(0, 12) }, 'incoming'],
    [{ ...good, incoming: INCOMING.toUpperCase().replace(/0/g, 'A') }, 'incoming'],
    [{ ...good, repositoryRoot: undefined }, 'repositoryRoot'],
    [{ ...good, expectedCandidate: 'main' }, 'expectedCandidate'],
    [{ ...good, handoff: { from: A, actor: B, attempt: 1 } }, 'handoff.candidate'],
    [{ ...good, handoff: { from: 'x', actor: B, attempt: 1, candidate: INCOMING } }, 'handoff'],
    [{ ...good, handoff: { from: A, actor: B, attempt: 'one', candidate: INCOMING } }, 'handoff.attempt'],
  ])('refuses %j naming only the field %s', (raw, field) => {
    let caught;
    try {
      normalizeClaim(raw);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FenceRefusal);
    expect(caught.code).toBe(FENCE_CODES.claimInvalid);
    expect(caught.details).toEqual({ field });
    expect(caught.message).not.toContain('example.com');
  });

  it('keeps a well-formed handoff with lower-cased ids', () => {
    const claim = normalizeClaim({
      ...good,
      handoff: { from: A.toUpperCase(), actor: B, attempt: 2, candidate: INCOMING },
    });
    expect(claim.handoff).toEqual({ from: A, actor: B, attempt: 2, candidate: INCOMING });
  });
});

describe('normalizeSnapshot', () => {
  const event = (id, extra = {}) => ({
    id,
    event: 'state_change',
    from_state: 'Proposed',
    to_state: 'Claimed',
    from_owner: null,
    to_owner: A,
    actor_agent_id: A,
    ...extra,
  });
  const item = { code: TICKET, state: 'In progress', owner_agent_id: A, attempt: 1 };

  it('canonicalizes a good snapshot and orders events by id', () => {
    const snapshot = normalizeSnapshot({ item, events: [event(9), event(3, { to_owner: A.toUpperCase() })] });
    expect(snapshot.item).toEqual({ code: TICKET, state: 'In progress', owner: A, attempt: 1 });
    expect(snapshot.events.map((e) => e.id)).toEqual([3, 9]);
    expect(snapshot.events[0]).toMatchObject({
      fromState: 'Proposed',
      toState: 'Claimed',
      toOwner: A,
      actor: A,
      fromOwner: null,
    });
  });

  it('lower-cases the item owner so ids compare equal whatever case King used', () => {
    expect(normalizeSnapshot({ item: { ...item, owner_agent_id: A.toUpperCase() }, events: [] }).item.owner).toBe(A);
  });

  it('an item with no owner is fine (it is a released one)', () => {
    expect(
      normalizeSnapshot({ item: { ...item, state: 'Proposed', owner_agent_id: null }, events: [] }).item.owner
    ).toBeNull();
  });

  it.each([
    ['no object', null],
    ['no item', { events: [] }],
    ['item not an object', { item: 'x', events: [] }],
    ['numeric code', { item: { ...item, code: 5 }, events: [] }],
    ['missing state', { item: { ...item, state: undefined }, events: [] }],
    ['negative attempt', { item: { ...item, attempt: -1 }, events: [] }],
    ['fractional attempt', { item: { ...item, attempt: 0.5 }, events: [] }],
    ['owner not a uuid', { item: { ...item, owner_agent_id: 'me' }, events: [] }],
    ['events not an array', { item, events: 'none' }],
    ['event not an object', { item, events: [7] }],
    ['event id zero', { item, events: [event(0)] }],
    ['event id a string', { item, events: [event('7')] }],
    ['duplicate event ids', { item, events: [event(4), event(4)] }],
    ['event kind missing', { item, events: [event(4, { event: undefined })] }],
    ['state not text', { item, events: [event(4, { to_state: 7 })] }],
    ['event actor not a uuid', { item, events: [event(4, { actor_agent_id: 'x' })] }],
    ['event owner not a uuid', { item, events: [event(4, { to_owner: 'x' })] }],
  ])('cannot be trusted: %s', (_name, raw) => {
    expect(normalizeSnapshot(raw)).toBeNull();
  });
});

describe('decideFence: who may land', () => {
  it('admits the owner of the current attempt in progress and returns the token that confirmAdmission later checks', () => {
    const king = new FakeKing();
    const pin = king.take(A);
    const decision = decide(king, claimOf(king, A, pin));
    expect(decision).toEqual({
      admit: true,
      token: {
        ticket: TICKET,
        actor: A,
        attempt: 1,
        owner: A,
        state: 'In progress',
        claimEventId: pin,
        lastEventId: pin + 1,
      },
    });
  });

  it('an unreadable or untrusted King is authority-unavailable, never an admission', () => {
    const decision = decideFence({ claim: normalizeClaim(claimOf(new FakeKing(), A, 1)), snapshot: null });
    expect(decision).toMatchObject({ admit: false, code: 'authority-unavailable' });
    expect(decideFence({ claim: normalizeClaim(claimOf(new FakeKing(), A, 1)), snapshot: undefined }).code).toBe(
      'authority-unavailable'
    );
  });

  it('a snapshot about another ticket is refused', () => {
    const king = new FakeKing('PEWORK-1');
    king.take(A);
    expect(decide(king, claimOf(king, A, 801)).code).toBe('ticket-mismatch');
  });

  it('attempt 1 relinquished: the released ticket is refused as released', () => {
    const king = new FakeKing();
    const pin = king.take(A);
    const claim = claimOf(king, A, pin);
    king.relinquish(A);
    expect(decide(king, claim)).toMatchObject({ admit: false, code: 'released', details: { state: 'Proposed' } });
  });

  it('attempt 1 relinquished and attempt 2 claimed by B: A is stale-attempt, B is admitted', () => {
    const king = new FakeKing();
    const pinA = king.take(A);
    const claimA = claimOf(king, A, pinA);
    king.relinquish(A);
    const pinB = king.take(B);
    expect(decide(king, claimA)).toMatchObject({
      admit: false,
      code: 'stale-attempt',
      details: { claimedAttempt: 1, currentAttempt: 2 },
    });
    expect(decide(king, claimOf(king, B, pinB)).admit).toBe(true);
  });

  it('the SAME actor with a stale attempt is refused: releasing and reclaiming does not revive the old landing', () => {
    const king = new FakeKing();
    const old = king.take(A);
    const claimOld = claimOf(king, A, old);
    king.relinquish(A);
    const fresh = king.take(A);
    expect(decide(king, claimOld)).toMatchObject({ admit: false, code: 'stale-attempt' });
    expect(decide(king, claimOf(king, A, fresh)).admit).toBe(true);
  });

  it('legacy rows whose attempt counter did not move are still fenced by the claim event the actor pinned', () => {
    const king = new FakeKing(TICKET, { attempt: 0 });
    const old = king.emit('Proposed', 'Claimed', null, A, A);
    king.item = { ...king.item, state: 'In progress', owner_agent_id: A, attempt: 0 };
    const claimOld = { ...claimOf(king, A, old), attempt: 0 };
    expect(decide(king, claimOld).admit).toBe(true);
    // released and re-taken by B without the counter moving
    king.emit('In progress', 'Proposed', A, null, A);
    const next = king.emit('Proposed', 'Claimed', null, B, B);
    king.item = { ...king.item, state: 'In progress', owner_agent_id: B, attempt: 0 };
    expect(decide(king, claimOld)).toMatchObject({
      admit: false,
      code: 'stale-claim',
      details: { claimedEvent: old, currentClaimEvent: next },
    });
    expect(decide(king, { ...claimOf(king, B, next), attempt: 0 }).admit).toBe(true);
  });

  it('a pinned claim that King has no record of is stale-claim, not admitted', () => {
    const king = new FakeKing();
    king.take(A);
    expect(decide(king, claimOf(king, A, 9999))).toMatchObject({
      admit: false,
      code: 'stale-claim',
      details: { claimedEvent: 9999 },
    });
  });

  it('without a pinned claim the check falls back to attempt and owner, and still refuses a non-owner', () => {
    const king = new FakeKing();
    king.take(A);
    expect(decide(king, claimOf(king, A, null)).admit).toBe(true);
    expect(decide(king, claimOf(king, B, null))).toMatchObject({
      admit: false,
      code: 'not-owner',
      details: { owner: A },
    });
  });

  it('an owner changed after the claim event is stale-claim even when the pin matches', () => {
    const king = new FakeKing();
    const pin = king.take(A);
    king.item = { ...king.item, owner_agent_id: B };
    expect(decide(king, claimOf(king, A, pin))).toMatchObject({ admit: false, code: 'stale-claim' });
  });

  it.each(['Claimed', 'Blocked', 'Done', 'Archived'])('a ticket in %s is not landable', (state) => {
    const king = new FakeKing();
    const pin = king.take(A);
    king.item.state = state;
    expect(decide(king, claimOf(king, A, pin))).toMatchObject({
      admit: false,
      code: 'state-not-landable',
      details: { state },
    });
  });
});

describe('decideFence: Review handoff', () => {
  const inReview = () => {
    const king = new FakeKing();
    const pin = king.take(A);
    king.review(A);
    return { king, pin };
  };
  const handoff = (extra = {}) => ({ from: A, actor: R, attempt: 1, candidate: INCOMING, ...extra });

  it('the owner who moved the ticket into Review may land it', () => {
    const { king, pin } = inReview();
    expect(decide(king, claimOf(king, A, pin)).admit).toBe(true);
  });

  it('a non-owner lands from Review only under a handoff naming the owner, actor, attempt and candidate', () => {
    const { king, pin } = inReview();
    expect(decide(king, claimOf(king, R, pin, { handoff: handoff() })).admit).toBe(true);
    expect(decide(king, claimOf(king, R, pin))).toMatchObject({ admit: false, code: 'review-handoff-unauthorized' });
    for (const wrong of [{ from: B }, { actor: B }, { attempt: 2 }, { candidate: sha(77) }]) {
      expect(decide(king, claimOf(king, R, pin, { handoff: handoff(wrong) })).code).toBe('review-handoff-unauthorized');
    }
  });

  it('a Review that the owner did not enter is not a handoff, whatever the paperwork says', () => {
    const { king, pin } = inReview();
    king.events[king.events.length - 1].actor_agent_id = B;
    expect(decide(king, claimOf(king, A, pin))).toMatchObject({ admit: false, code: 'review-handoff-unauthorized' });
    expect(decide(king, claimOf(king, R, pin, { handoff: handoff() })).code).toBe('review-handoff-unauthorized');
  });

  it('a Review entry from before the current claim does not count, even when the same owner made it', () => {
    const king = new FakeKing();
    king.take(A);
    king.review(A);
    king.relinquish(A);
    const pin = king.take(A);
    king.item.state = 'Review';
    expect(decide(king, claimOf(king, A, pin))).toMatchObject({ admit: false, code: 'review-handoff-unauthorized' });
    king.review(A);
    expect(decide(king, claimOf(king, A, pin)).admit).toBe(true);
  });
});

describe('decideFence: the commit side', () => {
  const owned = () => {
    const king = new FakeKing();
    const pin = king.take(A);
    return { king, pin };
  };

  it('a candidate that is not the one the attempt reviewed is refused', () => {
    const { king, pin } = owned();
    expect(decide(king, claimOf(king, A, pin), { candidateMatches: false })).toMatchObject({
      admit: false,
      code: 'candidate-mismatch',
    });
    expect(decide(king, claimOf(king, A, pin, { expectedCandidate: sha(9) }))).toMatchObject({
      admit: false,
      code: 'candidate-mismatch',
      details: { expectedCandidate: sha(9), incoming: INCOMING },
    });
    expect(decide(king, claimOf(king, A, pin, { expectedCandidate: INCOMING })).admit).toBe(true);
  });

  it('a claim for another repository is refused', () => {
    const { king, pin } = owned();
    expect(decide(king, claimOf(king, A, pin), { repositoryMatches: false }).code).toBe('wrong-repository');
  });

  it('held ancestors are refused with each held commit named', () => {
    const { king, pin } = owned();
    const decision = decide(king, claimOf(king, A, pin), {
      heldHits: [{ sha: sha(5), reason: 'attempt 1 withdrawn' }, { sha: sha(6) }],
    });
    expect(decision).toMatchObject({
      admit: false,
      code: 'held-ancestor',
      details: {
        held: [
          { sha: sha(5), reason: 'attempt 1 withdrawn' },
          { sha: sha(6), reason: null },
        ],
      },
    });
  });

  it('authority outranks the commit side: a released attempt is released even when the commit is also held', () => {
    const king = new FakeKing();
    const pin = king.take(A);
    const claim = claimOf(king, A, pin);
    king.relinquish(A);
    expect(decide(king, claim, { heldHits: [{ sha: sha(5) }], candidateMatches: false }).code).toBe('released');
  });
});

describe('the PEWORK-340 incident, replayed from the events King recorded', () => {
  // Event ids, states and order are as recorded (803..889); the two agent ids are replaced by A (attempt 1) and B (attempt 2).
  const events = [
    {
      id: 803,
      event: 'created',
      from_state: null,
      to_state: 'Proposed',
      from_owner: null,
      to_owner: null,
      actor_agent_id: R,
    },
    {
      id: 863,
      event: 'state_change',
      from_state: 'Proposed',
      to_state: 'Claimed',
      from_owner: null,
      to_owner: A,
      actor_agent_id: A,
    },
    {
      id: 864,
      event: 'state_change',
      from_state: 'Claimed',
      to_state: 'In progress',
      from_owner: A,
      to_owner: A,
      actor_agent_id: A,
    },
    {
      id: 873,
      event: 'state_change',
      from_state: 'In progress',
      to_state: 'Proposed',
      from_owner: A,
      to_owner: null,
      actor_agent_id: A,
    },
    {
      id: 883,
      event: 'state_change',
      from_state: 'Proposed',
      to_state: 'Claimed',
      from_owner: null,
      to_owner: B,
      actor_agent_id: B,
    },
    {
      id: 888,
      event: 'state_change',
      from_state: 'Claimed',
      to_state: 'In progress',
      from_owner: B,
      to_owner: B,
      actor_agent_id: B,
    },
    {
      id: 889,
      event: 'state_change',
      from_state: 'In progress',
      to_state: 'Review',
      from_owner: B,
      to_owner: B,
      actor_agent_id: B,
    },
  ];
  const at = (lastId, item) =>
    normalizeSnapshot({ item: { code: 'PEWORK-340', ...item }, events: events.filter((event) => event.id <= lastId) });
  const claim = (actor, attempt, claimEventId) =>
    normalizeClaim({ ticket: 'PEWORK-340', actor, attempt, claimEventId, incoming: INCOMING, repositoryRoot: ROOT });

  it('after 873 the ticket is released and attempt 1 may not land', () => {
    const snapshot = at(873, { state: 'Proposed', owner_agent_id: null, attempt: 1 });
    expect(decideFence({ claim: claim(A, 1, 863), snapshot })).toMatchObject({ admit: false, code: 'released' });
  });

  it('after 883 and 888 attempt 2 holds it: attempt 1 is stale, attempt 2 lands', () => {
    const snapshot = at(888, { state: 'In progress', owner_agent_id: B, attempt: 2 });
    expect(decideFence({ claim: claim(A, 1, 863), snapshot })).toMatchObject({ admit: false, code: 'stale-attempt' });
    expect(decideFence({ claim: claim(A, 2, 863), snapshot })).toMatchObject({ admit: false, code: 'stale-claim' });
    expect(decideFence({ claim: claim(B, 2, 883), snapshot })).toMatchObject({
      admit: true,
      token: { claimEventId: 883, lastEventId: 888 },
    });
  });

  it('at 889 attempt 2 is in Review, entered by its owner: B may land it, A still may not', () => {
    const snapshot = at(889, { state: 'Review', owner_agent_id: B, attempt: 2 });
    expect(decideFence({ claim: claim(B, 2, 883), snapshot }).admit).toBe(true);
    expect(decideFence({ claim: claim(A, 1, 863), snapshot })).toMatchObject({ admit: false, code: 'stale-attempt' });
    expect(decideFence({ claim: claim(A, 2, 883), snapshot })).toMatchObject({
      admit: false,
      code: 'review-handoff-unauthorized',
    });
  });
});

describe('checkAfterLanding', () => {
  const admitted = (king, actor, pin) => decide(king, claimOf(king, actor, pin)).token;

  it('confirms when nothing relevant moved, including the owner moving the ticket on to Review', () => {
    const king = new FakeKing();
    const pin = king.take(A);
    const token = admitted(king, A, pin);
    expect(checkAfterLanding({ token, snapshot: snapshotOf(king) })).toEqual({ status: 'confirmed' });
    king.review(A);
    expect(checkAfterLanding({ token, snapshot: snapshotOf(king) })).toEqual({ status: 'confirmed' });
  });

  it.each([
    ['released', (king) => king.relinquish(A)],
    ['released and reassigned', (king) => (king.relinquish(A), king.take(B))],
    ['released and reclaimed by the same actor', (king) => (king.relinquish(A), king.take(A))],
  ])('reports raced-after-admission when the attempt was %s', (_name, mutate) => {
    const king = new FakeKing();
    const pin = king.take(A);
    const token = admitted(king, A, pin);
    mutate(king);
    const result = checkAfterLanding({ token, snapshot: snapshotOf(king) });
    expect(result).toMatchObject({ status: 'raced', code: 'raced-after-admission' });
    expect(result.details.admittedAttempt).toBe(1);
    expect(result.details.laterEvents.length).toBeGreaterThan(0);
  });

  it('an owner change with no release event is still raced', () => {
    const king = new FakeKing();
    const pin = king.take(A);
    const token = admitted(king, A, pin);
    king.item = { ...king.item, owner_agent_id: B };
    king.emit('In progress', 'In progress', A, B, R);
    expect(checkAfterLanding({ token, snapshot: snapshotOf(king) }).status).toBe('raced');
  });

  describe('each detector on its own', () => {
    const base = () => {
      const king = new FakeKing();
      const pin = king.take(A);
      return { king, token: admitted(king, A, pin) };
    };
    const after = (king, token) => checkAfterLanding({ token, snapshot: snapshotOf(king) });

    it('a later release event, with the row looking unchanged', () => {
      const { king, token } = base();
      king.emit('In progress', 'Proposed', A, null, A);
      expect(after(king, token)).toMatchObject({ status: 'raced', details: { laterEvents: [token.lastEventId + 1] } });
    });

    it('a later event naming another owner, with the row looking unchanged', () => {
      const { king, token } = base();
      king.emit('In progress', 'In progress', A, B, R);
      expect(after(king, token).status).toBe('raced');
    });

    it('a later event that keeps the same owner is not a change', () => {
      const { king, token } = base();
      king.emit('In progress', 'In progress', A, A, A);
      expect(after(king, token)).toEqual({ status: 'confirmed' });
    });

    it('only the row: another owner', () => {
      const { king, token } = base();
      king.item = { ...king.item, owner_agent_id: B };
      expect(after(king, token).status).toBe('raced');
    });

    it('only the row: another attempt', () => {
      const { king, token } = base();
      king.item = { ...king.item, attempt: 2 };
      expect(after(king, token).status).toBe('raced');
    });

    it('only the row: back to Proposed', () => {
      const { king, token } = base();
      king.item = { ...king.item, state: 'Proposed' };
      expect(after(king, token).status).toBe('raced');
    });

    it('only the claim: a newer claim event by the same owner on the same attempt', () => {
      const { king, token } = base();
      king.emit('Proposed', 'Claimed', null, A, A);
      expect(after(king, token).status).toBe('raced');
    });

    it('history from before admission is never counted as later: the recorded incident, confirmed for the second attempt', () => {
      const king = new FakeKing();
      king.take(A);
      king.relinquish(A);
      const pin = king.take(B);
      const token = admitted(king, B, pin);
      king.review(B);
      expect(after(king, token)).toEqual({ status: 'confirmed' });
    });
  });

  it('an unreadable King is unconfirmed, not confirmed', () => {
    const token = {
      ticket: TICKET,
      actor: A,
      attempt: 1,
      owner: A,
      state: 'In progress',
      claimEventId: 1,
      lastEventId: 1,
    };
    expect(checkAfterLanding({ token, snapshot: null })).toEqual({
      status: 'unconfirmed',
      code: 'authority-unavailable',
    });
  });
});

describe('the King reader', () => {
  it('asks for one read-only statement, about one validated ticket', () => {
    const sql = kingSnapshotSql(TICKET);
    expect(sql.startsWith('select ')).toBe(true);
    expect(sql.match(/;/g)).toHaveLength(1);
    expect(sql.endsWith(';')).toBe(true);
    expect(sql).not.toMatch(/\b(insert|update|delete|truncate|drop|alter|create|grant)\b/i);
    expect(sql).toContain(`'${TICKET}'`);
    expect(sql.split(`'${TICKET}'`)).toHaveLength(3);
    expect(sql).toContain('join work_items w on w.id = e.work_item_id where w.code');
  });

  it.each(["PEWORK-1'; drop table work_items; --", 'pework-1', '', 'PEWORK-', 'PEWORK-1 or 1=1', null, 12])(
    'refuses the ticket %j',
    (ticket) => {
      expect(() => kingSnapshotSql(ticket)).toThrow(/ticket/);
    }
  );

  it('returns a normalized snapshot from an object or a JSON string, and null for anything it cannot trust', async () => {
    const payload = { item: { code: TICKET, state: 'In progress', owner_agent_id: A, attempt: 1 }, events: [] };
    const read = (rows) => createKingReader({ select: async () => rows }).read(TICKET);
    expect((await read([{ snapshot: payload }])).item.owner).toBe(A);
    expect((await read([{ snapshot: JSON.stringify(payload) }])).item.attempt).toBe(1);
    for (const rows of [[], [{}], [{ snapshot: '{nope' }], [{ snapshot: { item: null, events: [] } }], null, 'rows']) {
      expect(await read(rows)).toBeNull();
    }
  });

  it('lets a transport failure surface so the hook can fail closed, and requires a select function', async () => {
    const reader = createKingReader({
      select: async () => {
        throw new Error('network');
      },
    });
    await expect(reader.read(TICKET)).rejects.toThrow('network');
    expect(() => createKingReader({})).toThrow(/select/);
  });
});

describe('createGitReader against a stubbed git', () => {
  const stub = (answers) => {
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      const answer = answers[args[0]] ?? { status: 0, stdout: '' };
      return typeof answer === 'function' ? answer(args) : answer;
    };
    return { spawn, calls };
  };

  it('runs git with an argv array, no shell, the given cwd, and trimmed output', () => {
    const { spawn, calls } = stub({ 'rev-list': { status: 0, stdout: `${sha(3)} ${sha(1)} ${sha(2)}\n` } });
    const reader = createGitReader({ cwd: '/work', spawn, env: { PATH: '/bin' } });
    expect(reader.parentsOf(sha(3))).toEqual([sha(1), sha(2)]);
    expect(calls[0]).toMatchObject({ command: 'git', args: ['rev-list', '--parents', '-n', '1', sha(3)] });
    expect(calls[0].options).toMatchObject({ cwd: '/work', shell: false, env: { PATH: '/bin' } });
  });

  it('roots: empty output is no roots, and several roots are all listed', () => {
    expect(createGitReader({ spawn: stub({ 'rev-list': { status: 0, stdout: '' } }).spawn }).rootsOf(sha(3))).toEqual(
      []
    );
    expect(
      createGitReader({ spawn: stub({ 'rev-list': { status: 0, stdout: `${sha(1)}\n${sha(2)}` } }).spawn }).rootsOf(
        sha(3)
      )
    ).toEqual([sha(1), sha(2)]);
  });

  it('a git failure is an error, not an empty answer: rev-list, a spawn error, and a missing exit status', () => {
    const failing = createGitReader({ spawn: stub({ 'rev-list': { status: 128, stdout: '' } }).spawn });
    expect(() => failing.parentsOf(sha(3))).toThrow(/rev-list failed/);
    expect(() => failing.rootsOf(sha(3))).toThrow(/rev-list --max-parents=0 failed/);
    const broken = createGitReader({ spawn: () => ({ error: new Error('spawn git ENOENT') }) });
    expect(() => broken.parentsOf(sha(3))).toThrow(/ENOENT/);
    const silent = createGitReader({ spawn: () => ({ status: null, stdout: '' }) });
    expect(() => silent.parentsOf(sha(3))).toThrow(/rev-list failed/);
  });

  it.each([
    ['', /history/],
    [sha(2) + ' ' + sha(1), /history/],
    [sha(2) + '\n' + sha(2), /history/],
    [sha(2) + ' not-an-oid', /history/],
  ])('strict reader rejects incomplete or malformed traversal %j', (stdout, reason) => {
    const spawn = (_command, args) =>
      args.includes('--is-shallow-repository') ? { status: 0, stdout: 'false' } : { status: 0, stdout };
    expect(() => createGitReader({ spawn, requireHeldObjects: true }).isAncestor(sha(7), sha(2))).toThrow(reason);
  });

  it('strict reader bounds output and rejects a failed traversal rather than treating it as absence', () => {
    const spawn = vi.fn((_command, args) =>
      args.includes('--is-shallow-repository')
        ? { status: 0, stdout: 'false' }
        : { error: new Error('maxBuffer exceeded') }
    );
    expect(() => createGitReader({ spawn, requireHeldObjects: true }).isAncestor(sha(7), sha(2))).toThrow(/maxBuffer/);
    const call = spawn.mock.calls.find(([, args]) => args.includes('--parents'));
    expect(call[1]).toContain('--max-count=100001');
  });

  it('strict reader rejects the explicit commit-count truncation sentinel', () => {
    const stdout = Array.from({ length: 100_001 }, (_, index) => sha(index + 1)).join('\n');
    const spawn = (_command, args) =>
      args.includes('--is-shallow-repository') ? { status: 0, stdout: 'false' } : { status: 0, stdout };
    expect(() => createGitReader({ spawn, requireHeldObjects: true }).isAncestor(sha(7), sha(2))).toThrow(/budget/);
  });

  it('strict reader uses one completed immutable history per descendant and disables graph substitutions', () => {
    const spawn = vi.fn((_command, args) =>
      args.includes('--is-shallow-repository')
        ? { status: 0, stdout: 'false' }
        : { status: 0, stdout: sha(2) + ' ' + sha(1) + '\n' + sha(1) }
    );
    const reader = createGitReader({
      spawn,
      requireHeldObjects: true,
      env: {
        GIT_NO_REPLACE_OBJECTS: '0',
        GIT_GRAFT_FILE: '/old/grafts',
        gIt_AlLoW_PrOtOcOl: 'https',
        git_no_lazy_fetch: '0',
      },
    });
    expect(reader.rootsOf(sha(2))).toEqual([sha(1)]);
    expect(reader.isAncestor(sha(1), sha(2))).toBe(true);
    expect(reader.isAncestor(sha(9), sha(2))).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls[1][1].slice(0, 2)).toEqual(['-c', 'core.commitGraph=false']);
    expect(spawn.mock.calls[1][2]).toMatchObject({
      maxBuffer: 16 * 1024 * 1024,
      timeout: 60_000,
      env: { GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' },
    });
    expect(spawn.mock.calls[1][2].env).not.toHaveProperty('gIt_AlLoW_PrOtOcOl');
    expect(spawn.mock.calls[1][2].env).not.toHaveProperty('git_no_lazy_fetch');
  });

  it.each(['shallow', 'missing-parent'])(
    'proves complete incoming history even when the hold list is empty (%s)',
    async (mode) => {
      const spawn = (_command, args) =>
        args.includes('--is-shallow-repository')
          ? { status: 0, stdout: mode === 'shallow' ? 'true' : 'false' }
          : { status: 0, stdout: sha(2) + ' ' + sha(1) };
      const git = createGitReader({ spawn, requireHeldObjects: true });
      await expect(findHeldHits({ git, held: [], base: sha(1), incoming: sha(2) })).rejects.toThrow(/history/);
    }
  );

  it('refuses inherited strict repository routing and malformed parent records', () => {
    const spawn = vi.fn(() => ({ status: 0, stdout: sha(9) + ' ' + sha(1) }));
    expect(() => createGitReader({ spawn, requireHeldObjects: true, env: { git_index_file: '/old/index' } })).toThrow(
      /routing/
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(() => createGitReader({ spawn, requireHeldObjects: true }).parentsOf(sha(2))).toThrow(/malformed/);
  });

  it('isAncestor: an absent object is false, exit 0 is true, exit 1 is false, and anything else throws', () => {
    const answer = (cat, base) =>
      createGitReader({
        spawn: stub({ 'cat-file': { status: cat }, 'merge-base': { status: base } }).spawn,
      }).isAncestor(sha(1), sha(2));
    expect(answer(1, 0)).toBe(false);
    expect(answer(0, 0)).toBe(true);
    expect(answer(0, 1)).toBe(false);
    expect(() => answer(0, 128)).toThrow(/is-ancestor failed \(128\)/);
    expect(() => answer(0, 2)).toThrow(/failed/);
  });
});

describe('createFenceHook', () => {
  it('validates the claim when it is created, before any landing starts', () => {
    expect(() =>
      createFenceHook({ claim: { ticket: TICKET }, king: new FakeKing(), git: createGitReader({ cwd: '.' }) })
    ).toThrow(FenceRefusal);
  });

  it('requires a King reader and a git reader', () => {
    const claim = { ticket: TICKET, actor: A, attempt: 1, incoming: INCOMING, repositoryRoot: ROOT };
    expect(() => createFenceHook({ claim, git: createGitReader({ cwd: '.' }) })).toThrow(/king/);
    expect(() => createFenceHook({ claim, king: new FakeKing() })).toThrow(/git/);
  });

  it('findHeldHits refuses a malformed held entry instead of ignoring it', async () => {
    const git = { isAncestor: () => false };
    await expect(findHeldHits({ git, held: ['main'], base: sha(1), incoming: sha(2) })).rejects.toThrow(
      /exact full SHA/
    );
    await expect(findHeldHits({ git, held: [{ reason: 'x' }], base: sha(1), incoming: sha(2) })).rejects.toThrow(
      /exact full SHA/
    );
    await expect(findHeldHits({ git, held: undefined, base: sha(1), incoming: sha(2) })).resolves.toEqual([]);
  });

  it('a held list may be a function, and is asked at the time of the landing', async () => {
    const present = new Set([sha(5)]);
    const git = { isAncestor: (a, b) => (b === sha(2) ? present.has(a) : false) };
    const held = vi.fn(async () => [{ sha: sha(5), reason: 'withdrawn' }]);
    await expect(findHeldHits({ git, held, base: sha(1), incoming: sha(2) })).resolves.toEqual([
      { sha: sha(5), reason: 'withdrawn' },
    ]);
    expect(held).toHaveBeenCalledTimes(1);
    await expect(findHeldHits({ git, held: [sha(5)], base: sha(1), incoming: sha(2) })).resolves.toEqual([
      { sha: sha(5), reason: null },
    ]);
  });

  it('confirmAdmission reports an unreadable King as unconfirmed, whether it throws or answers nothing', async () => {
    const king = new FakeKing();
    const pin = king.take(A);
    const decision = decide(king, claimOf(king, A, pin));
    for (const failWith of ['throw', 'null']) {
      king.failWith = failWith;
      expect(await confirmAdmission({ decision, king: king.readOnly() })).toEqual({
        status: 'unconfirmed',
        code: 'authority-unavailable',
      });
    }
  });

  it('confirmAdmission refuses to confirm a refusal', async () => {
    await expect(confirmAdmission({ decision: { admit: false }, king: new FakeKing() })).rejects.toThrow(/admitted/);
  });
});

describe.skipIf(process.platform === 'win32')(
  'the fence at the real landing boundary (landCas, disposable repository)',
  () => {
    const roots = [];
    afterEach(() => {
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    });

    function createRepo() {
      const root = mkdtempSync(join(tmpdir(), 'ph-attempt-fence-'));
      roots.push(root);
      const git = (...args) =>
        execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      git('init', '-q', '-b', 'main');
      git('config', 'user.name', 'Fence Test');
      git('config', 'user.email', 'fence-test@example.invalid');
      writeFileSync(join(root, '.gitignore'), '.kilo/\n');
      writeFileSync(join(root, 'README.md'), 'base\n');
      git('add', '.gitignore', 'README.md');
      git('commit', '-qm', 'base');
      const repositoryRoot = git('rev-parse', 'refs/heads/main');
      const commitOn = (branch, file, text, { from = 'main', merge = [] } = {}) => {
        git('checkout', '-q', '-B', branch, from);
        for (const other of merge) git('merge', '--quiet', '--no-ff', '--no-edit', other);
        writeFileSync(join(root, file), text);
        git('add', file);
        git('commit', '-qm', `${branch}: ${file}`);
        const tip = git('rev-parse', 'HEAD');
        git('checkout', '-q', 'main');
        return tip;
      };
      const pinsFor = (branch) => {
        const mainSha = git('rev-parse', 'refs/heads/main');
        const incomingSha = git('rev-parse', `refs/heads/${branch}`);
        const treeSha = git('merge-tree', '--write-tree', `--merge-base=${mainSha}`, mainSha, incomingSha).split(
          /\s+/
        )[0];
        return { mainSha, incomingSha, treeSha, branch, chatId: CHAT_ID };
      };
      return {
        root,
        git,
        repositoryRoot,
        commitOn,
        pinsFor,
        commonDir: resolve(root, git('rev-parse', '--git-common-dir')),
      };
    }

    const land = (repo, pins, hook) =>
      landCas({
        cwd: repo.root,
        commonDir: repo.commonDir,
        pins,
        beforeCompareAndSwap: hook,
        write: () => {},
        error: () => {},
      });

    /** A hook for `claimant` against `king`, with git calls and King reads logged in the order they happen. */
    function setup({ held = [], handoff, expectedCandidate } = {}) {
      const repo = createRepo();
      const tip = repo.commitOn('task/attempt', 'feature.txt', 'feature\n');
      const pins = repo.pinsFor('task/attempt');
      const log = [];
      const gitReader = createGitReader({ cwd: repo.root });
      const loggedGit = {
        parentsOf: (c) => (log.push('git:parentsOf'), gitReader.parentsOf(c)),
        rootsOf: (c) => (log.push('git:rootsOf'), gitReader.rootsOf(c)),
        isAncestor: (a, b) => (log.push('git:isAncestor'), gitReader.isAncestor(a, b)),
      };
      const king = new FakeKing();
      const loggedKing = {
        read: async (ticket) => (log.push('king:read'), king.read(ticket)),
      };
      const hookFor = (actor, claimEventId, extra = {}, hookExtra = {}) =>
        createFenceHook({
          claim: {
            ...claimOf(king, actor, claimEventId, { incoming: tip, repositoryRoot: repo.repositoryRoot, ...extra }),
          },
          king: loggedKing,
          git: loggedGit,
          held,
          ...hookExtra,
        });
      return { repo, tip, pins, king, log, hookFor };
    }

    const mainOf = (repo) => repo.git('rev-parse', 'refs/heads/main');

    it('lands for the owner of the current attempt, binds the landed commit to the claim, and confirms afterwards', async () => {
      const { repo, tip, pins, king, hookFor } = setup();
      const pin = king.take(A);
      let decision;
      const result = await land(repo, pins, hookFor(A, pin, {}, { onDecision: (d) => (decision = d) }));
      expect(result).toMatchObject({ exitCode: 0, status: 'landed' });
      expect(repo.git('rev-list', '--parents', '-n', '1', 'refs/heads/main').split(' ').slice(1)).toEqual([
        pins.mainSha,
        tip,
      ]);
      expect(decision.admit).toBe(true);
      expect(await confirmAdmission({ decision, king: king.readOnly() })).toEqual({ status: 'confirmed' });
    });

    it('A relinquishes attempt 1 and B claims attempt 2: A is rejected with the ref untouched, then B lands the same candidate', async () => {
      const { repo, pins, king, hookFor } = setup();
      const pinA = king.take(A);
      const hookA = hookFor(A, pinA);
      king.relinquish(A);
      const pinB = king.take(B);
      const before = mainOf(repo);

      const refused = await land(repo, pins, hookA);
      expect(refused).toMatchObject({ exitCode: 2, status: 'failed', reason: 'cas-error' });
      expect(refused.message).toContain('stale-attempt');
      expect(mainOf(repo)).toBe(before);

      const landed = await land(repo, pins, hookFor(B, pinB));
      expect(landed).toMatchObject({ exitCode: 0, status: 'landed' });
      expect(mainOf(repo)).not.toBe(before);
    });

    it('the same actor with a stale attempt is rejected with the ref untouched', async () => {
      const { repo, pins, king, hookFor } = setup();
      const old = king.take(A);
      const hookOld = hookFor(A, old);
      king.relinquish(A);
      king.take(A);
      const before = mainOf(repo);
      const refused = await land(repo, pins, hookOld);
      expect(refused.message).toContain('stale-attempt');
      expect(mainOf(repo)).toBe(before);
    });

    it('controlled interleaving: a preflight that admitted A goes stale before the final check, and the final check refuses', async () => {
      const { repo, pins, king, hookFor } = setup();
      const pin = king.take(A);
      const claimA = normalizeClaim(claimOf(king, A, pin));
      // read 1: an early check, as a preflight at the start of a landing command would make it
      expect(decideFence({ claim: claimA, snapshot: await king.read() }).admit).toBe(true);
      // between the preflight and the final check, King moves on
      king.beforeRead.push(async () => {
        king.relinquish(A);
        king.take(B);
      });
      const before = mainOf(repo);
      const refused = await land(repo, pins, hookFor(A, pin));
      expect(king.reads).toBe(2);
      expect(refused.message).toContain('stale-attempt');
      expect(mainOf(repo)).toBe(before);
    });

    it('the residual window is real and is reported, not hidden: a release after the final read lands, and is raced-after-admission', async () => {
      const { repo, pins, king, hookFor } = setup();
      const pin = king.take(A);
      let decision;
      const hook = hookFor(
        A,
        pin,
        {},
        {
          // runs after the final King read and before update-ref: the one gap a King read plus a Git ref update cannot close
          onDecision: async (d) => {
            decision = d;
            king.relinquish(A);
            king.take(B);
          },
        }
      );
      const before = mainOf(repo);
      const landed = await land(repo, pins, hook);
      expect(landed).toMatchObject({ exitCode: 0, status: 'landed' });
      expect(mainOf(repo)).not.toBe(before);
      const confirmation = await confirmAdmission({ decision, king: king.readOnly() });
      expect(confirmation).toMatchObject({ status: 'raced', code: 'raced-after-admission' });
      expect(confirmation.details).toMatchObject({
        admittedAttempt: 1,
        currentAttempt: 2,
        admittedOwner: A,
        currentOwner: B,
      });
    });

    it.each([
      ['King throws', 'throw'],
      ['King returns nothing', 'null'],
      ['King returns a snapshot that cannot be trusted', 'garbage'],
    ])('fails closed when the authority is unavailable: %s', async (_name, mode) => {
      const { repo, pins, king, hookFor } = setup();
      const pin = king.take(A);
      king.failWith = mode;
      const before = mainOf(repo);
      const refused = await land(repo, pins, hookFor(A, pin));
      expect(refused).toMatchObject({ exitCode: 2, reason: 'cas-error' });
      expect(refused.message).toContain('authority-unavailable');
      expect(mainOf(repo)).toBe(before);
    });

    it('a candidate that is not the reviewed one is refused: the claim names another commit, or another was reviewed', async () => {
      const { repo, tip, pins, king, hookFor } = setup();
      const pin = king.take(A);
      const before = mainOf(repo);
      const other = sha(0xabc);
      const wrongIncoming = await land(repo, pins, hookFor(A, pin, { incoming: other }));
      expect(wrongIncoming.message).toContain('candidate-mismatch');
      const wrongReviewed = await land(repo, pins, hookFor(A, pin, { expectedCandidate: other }));
      expect(wrongReviewed.message).toContain('candidate-mismatch');
      expect(mainOf(repo)).toBe(before);
      const right = await land(repo, pins, hookFor(A, pin, { expectedCandidate: tip }));
      expect(right.status).toBe('landed');
    });

    it('a stale base is still refused by landCas itself before the fence is consulted, and the fence does not mask it', async () => {
      const { repo, pins, king, hookFor, log } = setup();
      const pin = king.take(A);
      repo.commitOn('other', 'other.txt', 'x\n');
      repo.git('merge', '--quiet', '--no-ff', '--no-edit', 'other');
      const refused = await land(repo, pins, hookFor(A, pin));
      expect(refused).toMatchObject({ reason: 'main-moved' });
      expect(king.reads).toBe(0);
      expect(log).toEqual([]);
    });

    it('a claim for another repository is refused', async () => {
      const { repo, pins, king, hookFor } = setup();
      const pin = king.take(A);
      const refused = await land(repo, pins, hookFor(A, pin, { repositoryRoot: sha(0xdead) }));
      expect(refused.message).toContain('wrong-repository');
    });

    describe('held ancestors', () => {
      it('a mixed merge that carries a held ancestor of a withdrawn attempt is refused, and the held commit is named', async () => {
        const repo = createRepo();
        const heldTip = repo.commitOn('task/attempt-1', 'one.txt', 'withdrawn attempt 1\n');
        const incoming = repo.commitOn('task/attempt-2', 'two.txt', 'attempt 2\n', { merge: ['task/attempt-1'] });
        const pins = repo.pinsFor('task/attempt-2');
        const king = new FakeKing();
        const pin = king.take(B);
        const hook = createFenceHook({
          claim: claimOf(king, B, pin, { incoming, repositoryRoot: repo.repositoryRoot }),
          king: king.readOnly(),
          git: createGitReader({ cwd: repo.root, requireHeldObjects: true }),
          held: [{ sha: heldTip, reason: 'attempt 1 withdrawn' }],
        });
        const before = mainOf(repo);
        const refused = await land(repo, pins, hook);
        expect(refused.message).toContain('held-ancestor');
        expect(mainOf(repo)).toBe(before);
      });

      it('does not refuse a held commit that main already has, one the clone has never seen, or one outside the incoming history', async () => {
        const repo = createRepo();
        const landedEarlier = repo.commitOn('task/earlier', 'earlier.txt', 'x\n');
        repo.git('merge', '--quiet', '--ff-only', 'task/earlier');
        const sideTip = repo.commitOn('task/side', 'side.txt', 'unrelated\n');
        const incoming = repo.commitOn('task/attempt-2', 'two.txt', 'attempt 2\n');
        const pins = repo.pinsFor('task/attempt-2');
        const king = new FakeKing();
        const pin = king.take(B);
        const hook = createFenceHook({
          claim: claimOf(king, B, pin, { incoming, repositoryRoot: repo.repositoryRoot }),
          king: king.readOnly(),
          git: createGitReader({ cwd: repo.root, requireHeldObjects: true }),
          held: [landedEarlier, sideTip, sha(0x5eed)],
        });
        const landed = await land(repo, pins, hook);
        expect(landed.status).toBe('landed');
      });
      it('proves an unrelated held object is absent from a complete independent clone, but refuses shallow history', async () => {
        const repo = createRepo();
        const unrelated = repo.commitOn('task/side', 'side.txt', 'unrelated\n');
        const incoming = repo.commitOn('task/reviewed', 'reviewed.txt', 'reviewed\n');
        const scratch = mkdtempSync(join(tmpdir(), 'ph-held-history-'));
        roots.push(scratch);
        const clone = join(scratch, 'recovery');
        repo.git('clone', '-q', '--no-local', '--single-branch', '--branch', 'task/reviewed', repo.root, clone);
        expect(() => repo.git('-C', clone, 'cat-file', '-e', unrelated + '^{commit}')).toThrow();
        const complete = createGitReader({ cwd: clone, requireHeldObjects: true });
        await expect(
          findHeldHits({ git: complete, held: [unrelated], base: repo.repositoryRoot, incoming })
        ).resolves.toEqual([]);

        const shallow = join(scratch, 'shallow');
        repo.git(
          'clone',
          '-q',
          '--no-local',
          '--depth=1',
          '--single-branch',
          '--branch',
          'task/reviewed',
          repo.root,
          shallow
        );
        const incomplete = createGitReader({ cwd: shallow, requireHeldObjects: true });
        expect(() => incomplete.isAncestor(unrelated, incoming)).toThrow(/shallow/);
      });

      it('does not trust an incomplete object graph or replacement/graft history', () => {
        const repo = createRepo();
        const held = repo.commitOn('task/held', 'held.txt', 'held\n');
        const incoming = repo.commitOn('task/reviewed', 'reviewed.txt', 'reviewed\n', { merge: ['task/held'] });
        const alternative = repo.git(
          'commit-tree',
          repo.git('rev-parse', incoming + '^{tree}'),
          '-p',
          repo.repositoryRoot,
          '-m',
          'hide held parent'
        );
        repo.git('replace', incoming, alternative);
        writeFileSync(join(repo.commonDir, 'info', 'grafts'), incoming + ' ' + repo.repositoryRoot + '\n');
        const strict = createGitReader({ cwd: repo.root, requireHeldObjects: true });
        expect(strict.isAncestor(held, incoming)).toBe(true);
        // A missing physical parent must not become a negative ancestry answer.
        rmSync(join(repo.commonDir, 'objects', held.slice(0, 2), held.slice(2)), { force: true });
        const incomplete = createGitReader({ cwd: repo.root, requireHeldObjects: true });
        expect(() => incomplete.isAncestor(sha(999), incoming)).toThrow(/history|rev-list/);
      });
    });

    describe('Review handoff at the boundary', () => {
      it('lands from Review under an authorized handoff and refuses without one', async () => {
        const { repo, tip, pins, king, hookFor } = setup();
        const pin = king.take(A);
        king.review(A);
        const before = mainOf(repo);
        const refused = await land(repo, pins, hookFor(R, pin));
        expect(refused.message).toContain('review-handoff-unauthorized');
        expect(mainOf(repo)).toBe(before);
        const landed = await land(
          repo,
          pins,
          hookFor(R, pin, { handoff: { from: A, actor: R, attempt: 1, candidate: tip } })
        );
        expect(landed.status).toBe('landed');
      });
    });

    describe('the shape of the commit being written', () => {
      it('is refused unless its parents are exactly [main, incoming], in that order', async () => {
        const repo = createRepo();
        const incoming = repo.commitOn('task/attempt', 'feature.txt', 'feature\n');
        const other = repo.commitOn('task/other', 'other.txt', 'other\n');
        const main = repo.git('rev-parse', 'refs/heads/main');
        const tree = repo.git('rev-parse', `${main}^{tree}`);
        const king = new FakeKing();
        const pin = king.take(A);
        const commitWith = (...parents) =>
          repo.git('commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent]), '-m', 'shape');
        const hook = createFenceHook({
          claim: claimOf(king, A, pin, { incoming, repositoryRoot: repo.repositoryRoot }),
          king: king.readOnly(),
          git: createGitReader({ cwd: repo.root }),
        });
        await expect(hook({ newCommit: commitWith(main, incoming), oldCommit: main })).resolves.toMatchObject({
          admit: true,
        });
        for (const [name, parents] of [
          ['parents swapped', [incoming, main]],
          ['only the incoming parent', [incoming]],
          ['only the main parent', [main]],
          ['an extra parent', [main, incoming, other]],
          ['another incoming', [main, other]],
          ['a first parent that is not the main being replaced', [other, incoming]],
        ]) {
          await expect(hook({ newCommit: commitWith(...parents), oldCommit: main }), name).rejects.toMatchObject({
            code: 'candidate-mismatch',
          });
        }
      });
    });

    it('reads King once, after every Git check, and only through a reader that cannot write', async () => {
      const { repo, pins, king, hookFor, log } = setup({ held: [sha(0x77)] });
      const pin = king.take(A);
      await land(repo, pins, hookFor(A, pin));
      expect(log.filter((entry) => entry === 'king:read')).toHaveLength(1);
      expect(log[log.length - 1]).toBe('king:read');
      expect(log.slice(0, -1).every((entry) => entry.startsWith('git:'))).toBe(true);
      expect(log).toContain('git:parentsOf');
      expect(log).toContain('git:rootsOf');
      expect(log).toContain('git:isAncestor');
      expect(Object.keys(king.readOnly())).toEqual(['read']);
    });

    it('a git failure while examining the commit is a refusal naming ancestry-unavailable, never an admission', async () => {
      const { repo, pins, king, tip } = setup();
      const pin = king.take(A);
      const hook = createFenceHook({
        claim: claimOf(king, A, pin, { incoming: tip, repositoryRoot: repo.repositoryRoot }),
        king: king.readOnly(),
        git: {
          parentsOf: () => {
            throw new Error('git exploded');
          },
          rootsOf: () => [],
          isAncestor: () => false,
        },
      });
      const refused = await land(repo, pins, hook);
      expect(refused.message).toContain('ancestry-unavailable');
      expect(king.reads).toBe(0);
    });
  }
);
