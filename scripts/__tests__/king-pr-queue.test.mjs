import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { chooseNextWork, observedChecks, projectReviewQueue } from '../lib/king-pr-queue.mjs';
import { run } from '../king-pr-intake.mjs';

const tip = 'a'.repeat(40);
const sha = (n) => n.toString(16).padStart(40, 'b');
const head = sha(1);
const NOW = Date.parse('2027-01-02T12:00:00Z');
const OK = [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const RED = [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' }];

const pull = (n = 1, extra = {}) => ({
  number: n,
  state: 'OPEN',
  isDraft: false,
  headRefOid: sha(n),
  baseRefOid: tip,
  baseRefName: 'main',
  updatedAt: '2027-01-02T11:00:00Z',
  author: { login: 'someone' },
  headRepository: { name: 'ph' },
  headRepositoryOwner: { login: 'Bohdanus' },
  mergeable: 'MERGEABLE',
  statusCheckRollup: OK,
  ...extra,
});
const handoff = (extra = {}) => ({
  headSha: head,
  at: '2027-01-02T11:00:00Z',
  writer: 'released',
  deltaAuthors: ['author-1'],
  ...extra,
});
const tree = 'd'.repeat(40);
const pass = (extra = {}) => ({
  headSha: head,
  baseSha: tip,
  verdict: 'pass',
  reviewer: 'reviewer-1',
  receipt: 'PEMSG-1',
  ...extra,
});
const green = (extra = {}) => ({
  headSha: head,
  baseSha: tip,
  state: 'green',
  receipt: 'run 1',
  mergeTree: tree,
  ...extra,
});
/** The input as given, with no coverage added. */
const bare = (extra = {}) => ({
  acquiredAt: '2027-01-02T12:00:00Z',
  originTip: tip,
  mirrorTip: tip,
  pullRequests: [pull()],
  pullRequestLimit: 100,
  cards: [],
  cardTotal: 0,
  evidence: [],
  ...extra,
});
const identityOf = (pr) => ({
  repository: 'Bohdanus/ph',
  number: pr.number,
  headSha: pr.headRefOid,
  baseSha: pr.baseRefOid,
});
const coverageOf = (pr, handedOff, extra = {}) => ({
  ...identityOf(pr),
  acquiredAt: '2027-01-02T12:00:00Z',
  outcome: handedOff ? 'complete' : 'no-handoff',
  receipt: { id: 'PEMSG-2', readRange: { ...identityOf(pr), complete: true } },
  ...extra,
});
/** An input whose evidence source read every open PR. */
const input = (extra = {}) => {
  const value = bare({ evidenceInventoryComplete: true, ...extra });
  const pulls = new Map(value.pullRequests.map((pr) => [pr.number, pr]));
  const rows = value.evidence.map((item) =>
    pulls.has(item.number) ? { coverage: coverageOf(pulls.get(item.number), item.handoff), ...item } : item
  );
  const listed = new Set(value.evidence.map((item) => item.number));
  const none = [...pulls.values()]
    .filter((pr) => !listed.has(pr.number))
    .map((pr) => ({ number: pr.number, coverage: coverageOf(pr, false) }));
  return { ...value, evidence: [...rows, ...none] };
};
const project = (value) => projectReviewQueue(value, { now: NOW });
/** One PR at `head` with the given facts. */
const row = (facts, pr = {}, extra = {}) =>
  project(input({ pullRequests: [pull(1, pr)], evidence: facts ? [{ number: 1, ...facts }] : [], ...extra })).rows[0];
const lane = (...args) => {
  const { lane: name, reason } = row(...args);
  return name + ':' + reason;
};
const ready = { handoff: handoff({ scope: 's1' }), review: pass({ scope: 's1' }), ci: green() };
const finished = { handoff: handoff({ scope: 's1', finished: true }), review: pass({ scope: 's1' }) };

describe('PR review queue lanes', () => {
  const cases = [
    ['no handoff is not review demand', null, {}, 'blocked-draft:no-handoff-record'],
    ['a draft without handoff', null, { isDraft: true }, 'blocked-draft:draft-without-handoff'],
    [
      'handed off, CI still running',
      { handoff: handoff() },
      { statusCheckRollup: [{ status: 'QUEUED' }] },
      'needs-review:review',
    ],
    [
      'confirmed finding before review',
      { handoff: handoff(), finding: { headSha: head, baseSha: tip, receipt: 'r' } },
      {},
      'needs-repair:confirmed-finding',
    ],
    [
      'reviewer asked for changes',
      { ...ready, review: pass({ verdict: 'changes', scope: 's1' }) },
      {},
      'needs-repair:review-changes',
    ],
    [
      'attributable red before review',
      { handoff: handoff(), ci: green({ state: 'attributable-red' }) },
      {},
      'needs-repair:attributable-ci-failure',
    ],
    ['unattributed red is not repair work', { handoff: handoff() }, { statusCheckRollup: RED }, 'needs-review:review'],
    [
      'unattributed red after review',
      { handoff: handoff(), review: pass() },
      { statusCheckRollup: RED },
      'ci-waiting:ci-red-unattributed',
    ],
    ['shared infrastructure red', { ...ready, ci: green({ state: 'infra-red' }) }, {}, 'ci-waiting:ci-infra-red'],
    ['rollup success alone is not required green', { ...ready, ci: undefined }, {}, 'ci-waiting:ci-receipt-missing'],
    ['green receipt of an old head', { ...ready, ci: green({ headSha: sha(2) }) }, {}, 'ci-waiting:ci-receipt-missing'],
    [
      'green receipt of an old base',
      { ...ready, ci: green({ baseSha: sha(2) }) },
      {},
      'ci-waiting:ci-receipt-for-another-base',
    ],
    ['rollup contradicts the receipt', ready, { statusCheckRollup: RED }, 'ci-waiting:ci-checks-not-observed-passing'],
    ['mergeability not known', ready, { mergeable: 'UNKNOWN' }, 'unknown:mergeability-unknown'],
    ['merge conflict', ready, { mergeable: 'CONFLICTING' }, 'blocked-draft:merge-conflict'],
    ['reviewed and green', ready, {}, 'publish-ready:reviewed-and-green'],
    ['reviewed draft is not ready', ready, { isDraft: true }, 'blocked-draft:draft-ready-check'],
    ['reviewed finished draft needs no CI run', finished, { isDraft: true }, 'ready-handoff:reviewed-finished-draft'],
    ['finished draft still needs its review', { handoff: finished.handoff }, { isDraft: true }, 'needs-review:review'],
    [
      'finished draft that is held',
      { ...finished, blocked: 'root owner holds it' },
      { isDraft: true },
      'blocked-draft:blocked',
    ],
    [
      'finished draft stacked on a parent branch',
      finished,
      { isDraft: true, baseRefName: 'task/parent' },
      'blocked-draft:base-not-main',
    ],
    [
      'finished draft without a scope',
      { handoff: handoff({ finished: true }), review: pass() },
      { isDraft: true },
      'blocked-draft:handoff-scope-missing',
    ],
    [
      'publication without a scope',
      { handoff: handoff(), review: pass(), ci: green() },
      {},
      'blocked-draft:handoff-scope-missing',
    ],
    [
      'publication without the checked tree',
      { ...ready, ci: green({ mergeTree: undefined }) },
      {},
      'ci-waiting:ci-merge-tree-missing',
    ],
    [
      'review of an old head',
      { handoff: handoff(), review: pass({ headSha: sha(2) }) },
      {},
      'needs-review:delta-review',
    ],
    [
      'reviewer authored an earlier delta',
      { handoff: handoff({ deltaAuthors: ['Reviewer-1', 'author-2'] }), review: pass() },
      {},
      'needs-review:delta-review',
    ],
    [
      'reviewer is an author under padding and case',
      { handoff: handoff(), review: pass({ reviewer: ' Author-1 ' }) },
      {},
      'needs-review:delta-review',
    ],
    [
      'author id is padded',
      { handoff: handoff({ deltaAuthors: ['reviewer-1 '] }), review: pass() },
      {},
      'needs-review:delta-review',
    ],
    [
      'finding about another scope',
      { handoff: handoff(), finding: { headSha: head, scope: 's2', receipt: 'r' } },
      {},
      'needs-review:review',
    ],
    [
      'finding tied to another base',
      { handoff: handoff(), finding: { headSha: head, baseSha: sha(2), receipt: 'r' } },
      {},
      'needs-review:review',
    ],
    [
      'finding that names no base',
      { handoff: handoff(), finding: { headSha: head, receipt: 'r' } },
      {},
      'needs-review:review',
    ],
    [
      'reviewed and green with a finding that names no base',
      { ...ready, finding: { headSha: head, scope: 's1', receipt: 'r' } },
      {},
      'unknown:finding-incomplete',
    ],
    [
      'reviewed and green with a finding without a receipt',
      { ...ready, finding: { headSha: head, baseSha: tip, scope: 's1' } },
      {},
      'unknown:finding-incomplete',
    ],
    [
      'reviewed and green with a finding without the handoff scope',
      { ...ready, finding: { headSha: head, baseSha: tip, receipt: 'r' } },
      {},
      'unknown:finding-incomplete',
    ],
    [
      'reviewed and green with a finding that names no head',
      { ...ready, finding: { baseSha: tip, scope: 's1', receipt: 'r' } },
      {},
      'unknown:finding-incomplete',
    ],
    [
      'reviewed and green with a finding from an earlier base',
      { ...ready, finding: { headSha: head, baseSha: sha(2), scope: 's1', receipt: 'r' } },
      {},
      'unknown:finding-for-another-base',
    ],
    [
      'finished draft with a finding from an earlier base',
      { ...finished, finding: { headSha: head, baseSha: sha(2), scope: 's1', receipt: 'r' } },
      { isDraft: true },
      'unknown:finding-for-another-base',
    ],
    [
      'reviewed and green with a finding about an earlier head',
      { ...ready, finding: { headSha: sha(2), baseSha: tip, scope: 's1', receipt: 'r' } },
      {},
      'publish-ready:reviewed-and-green',
    ],
    [
      'reviewed and green with a finding about another scope',
      { ...ready, finding: { headSha: head, scope: 's2' } },
      {},
      'publish-ready:reviewed-and-green',
    ],
    [
      'finding about this head and base',
      { handoff: handoff(), finding: { headSha: head, baseSha: tip, receipt: 'r' } },
      {},
      'needs-repair:confirmed-finding',
    ],
    [
      'attributable red of an old base is stale',
      { handoff: handoff(), ci: green({ state: 'attributable-red', baseSha: sha(2) }) },
      {},
      'needs-review:review',
    ],
    [
      'old red after review only needs a new run',
      { ...ready, ci: green({ state: 'attributable-red', baseSha: sha(2) }) },
      {},
      'ci-waiting:ci-receipt-for-another-base',
    ],
    [
      'an author asking for changes is not an independent review',
      { handoff: handoff(), review: pass({ verdict: 'changes', reviewer: 'author-1' }) },
      {},
      'needs-review:delta-review',
    ],
    [
      'changes asked against another base',
      { handoff: handoff(), review: pass({ verdict: 'changes', baseSha: sha(2) }) },
      {},
      'needs-review:review',
    ],
    ['scope that is not a scope id', { handoff: handoff({ scope: 'a\nb' }) }, {}, 'unknown:handoff-incomplete'],
    ['review of another scope', { handoff: handoff({ scope: 's1' }), review: pass() }, {}, 'needs-review:review'],
    [
      'review against another base',
      { handoff: handoff(), review: pass({ baseSha: sha(2) }) },
      {},
      'needs-review:review',
    ],
    ['review without receipt', { handoff: handoff(), review: pass({ receipt: '' }) }, {}, 'needs-review:review'],
    [
      'head moved after handoff',
      { handoff: handoff({ headSha: sha(2) }) },
      {},
      'blocked-draft:head-moved-since-handoff',
    ],
    ['writer still active', { handoff: handoff({ writer: 'active' }) }, {}, 'blocked-draft:writer-active'],
    ['writer not stated', { handoff: handoff({ writer: undefined }) }, {}, 'unknown:writer-custody-unknown'],
    ['author not stated', { handoff: handoff({ deltaAuthors: [] }) }, {}, 'unknown:handoff-author-unknown'],
    ['handoff time not stated', { handoff: handoff({ at: undefined }) }, {}, 'unknown:handoff-time-unknown'],
    [
      'handoff from the future',
      { handoff: handoff({ at: '2027-01-03T00:00:00Z' }) },
      {},
      'unknown:handoff-time-unknown',
    ],
    ['held by the caller', { ...ready, blocked: 'overlaps root' }, {}, 'blocked-draft:blocked'],
    [
      'repair cannot be pushed to a fork',
      { handoff: handoff(), finding: { headSha: head, baseSha: tip, receipt: 'r' } },
      { headRepositoryOwner: { login: 'contributor' } },
      'blocked-draft:repair-head-in-fork',
    ],
  ];
  for (const [name, facts, pr, expected] of cases) {
    it(name, () => assert.equal(lane(facts, pr), expected));
  }

  const marker = (state, owner) => ({
    code: 'PEWORK-9',
    state,
    attempt: 1,
    owner,
    text: `PR-Intake-Key: bohdanus/ph#1:PEWORK-8\nPR-Intake-Head: bohdanus/ph#1:PEWORK-8@${head}`,
  });

  it('takes the writer claim from the PR ticket, and needs the whole card list', () => {
    const facts = { handoff: handoff() };
    const withCard = (card) => lane(facts, {}, { cards: [card], cardTotal: 1 });
    assert.equal(withCard(marker('In progress', 'x')), 'blocked-draft:writer-active');
    assert.equal(withCard(marker('Blocked', 'x')), 'unknown:writer-custody-unknown');
    assert.equal(withCard(marker('Review', 'x')), 'needs-review:review');
    assert.equal(lane(facts, {}, { cardTotal: 1 }), 'unknown:card-inventory-incomplete');
    assert.equal(lane(facts, {}, { cards: undefined }), 'unknown:card-inventory-incomplete');
  });

  it('reports delivery only with the exact paired proof', () => {
    const landed = { token: head, commit: head, classification: 'landed', landedOn: [tip] };
    const delivery = {
      headSha: head,
      commitSha: head,
      kind: 'delivered',
      scopeVerified: true,
      pairedVerified: true,
      scopeReceipt: 'a',
      reviewReceipt: 'b',
      ciReceipt: 'c',
      ancestry: { headSha: head, originTip: tip, mirrorTip: tip, origin: landed, mirror: landed },
    };
    assert.equal(lane({ ...ready, delivery }), 'superseded-delivered:delivered');
    assert.equal(lane({ ...ready, delivery: { ...delivery, ciReceipt: '' } }), 'unknown:delivery-proof-incomplete');
    assert.equal(lane({ ...ready, delivery: { ...delivery, headSha: sha(2) } }), 'publish-ready:reviewed-and-green');
  });

  it('is publish-ready only on the current base of two equal mains', () => {
    const behind = { originTip: sha(9), mirrorTip: sha(9) };
    assert.equal(lane(ready, {}, behind), 'ci-waiting:base-behind-main');
    assert.equal(lane(ready, {}, { originTip: null, mirrorTip: null }), 'unknown:main-tip-unavailable');
    assert.equal(lane(ready, {}, { mirrorTip: undefined }), 'unknown:main-tip-unavailable');
    assert.equal(lane(ready, {}, { mirrorTip: sha(9) }), 'unknown:main-tips-differ');
    // Mains known to differ rule publication out; a tip nobody read does not.
    for (const [tips, next] of [
      [{ originTip: null }, 'unknown'],
      [{ mirrorTip: sha(9) }, 'idle'],
    ]) {
      const rows = project(input({ evidence: [{ number: 1, ...ready }], ...tips })).rows;
      const advice = chooseNextWork({ reviews: rows, implementations: [], inventoryComplete: true });
      assert.equal(advice.next, next);
    }
  });

  it('refuses a card list that repeats a card', () => {
    const twice = [marker('Review', 'x'), marker('Review', 'x')];
    assert.throws(() => project(input({ cards: twice, cardTotal: 2 })));
  });

  it('keeps one row per PR, and never counts an incomplete acquisition', () => {
    const duplicate = project(input({ pullRequests: [pull(), pull()] }));
    assert.equal(duplicate.rows.length, 1);
    assert.equal(duplicate.inventoryComplete, false);
    const conflict = project(input({ pullRequests: [pull(), pull(1, { headRefOid: sha(2) })] }));
    assert.equal(conflict.rows.length, 1);
    assert.equal(conflict.rows[0].lane, 'unknown');
    assert.equal(conflict.rows[0].headSha, null);
    assert.equal(conflict.counts, null);
    const truncated = project(
      input({ pullRequestLimit: 1, evidence: [{ number: 1, handoff: handoff() }, { number: 7 }] })
    );
    assert.deepEqual(truncated.reasons, ['pull-request-list-may-be-truncated']);
    assert.equal(truncated.counts, null);
    assert.equal(truncated.oldestActionableAgeMinutes, null);
    assert.deepEqual(truncated.evidenceWithoutOpenPr, [7]);
    const stale = projectReviewQueue(input(), { now: NOW + 31 * 60_000 });
    assert.equal(stale.rows[0].reason, 'snapshot-not-fresh');
    assert.equal(stale.counts, null);
    assert.throws(() => project(input({ evidence: [{ number: 1 }, { number: 1 }] })));
    assert.throws(() => project(input({ evidence: [{ number: '1' }] })));
  });

  it('sorts by priority then age, without treating unknown priority as P0, and counts what is actionable', () => {
    const pulls = [1, 2, 3].map((n) => pull(n));
    const evidence = [
      { number: 1, handoff: handoff({ at: '2027-01-02T09:00:00Z' }) },
      { number: 2, priority: 'P2', handoff: handoff({ headSha: sha(2) }) },
      { number: 3, priority: 'P0', handoff: handoff({ headSha: sha(3), at: '2027-01-02T11:50:00Z' }) },
    ];
    const value = input({ pullRequests: pulls, evidence });
    const report = project(value);
    assert.deepEqual(
      report.rows.map((item) => [item.number, item.priority, item.ageMinutes]),
      [
        [3, 'P0', 10],
        [2, 'P2', 60],
        [1, null, 180],
      ]
    );
    assert.equal(report.counts.lanes['needs-review'], 3);
    assert.deepEqual(report.counts.actionableByPriority, { P0: 1, P1: 0, P2: 1, P3: 0, unknown: 1 });
    assert.equal(report.oldestActionableAgeMinutes, 180);
    const reversed = input({ pullRequests: [...pulls].reverse(), evidence: [...evidence].reverse() });
    assert.deepEqual(project(reversed), report);
  });

  it('reads check rollups without calling an unrecognised state a pass', () => {
    assert.equal(observedChecks(undefined), 'unknown');
    assert.equal(observedChecks([]), 'none');
    assert.equal(observedChecks(OK), 'passed');
    assert.equal(observedChecks([{ __typename: 'StatusContext', state: 'PENDING' }, ...OK]), 'pending');
    assert.equal(observedChecks([{ status: 'IN_PROGRESS', conclusion: '' }, ...RED]), 'failed');
    assert.equal(observedChecks([{ status: 'COMPLETED', conclusion: 'CANCELLED' }]), 'unknown');
  });
});

describe('demand rule', () => {
  const review = (priority = 'P1', ageMinutes = 5) => ({ lane: 'needs-review', priority, ageMinutes });
  const work = (priority = 'P1', ageMinutes = 5, extra = {}) => ({ priority, ageMinutes, eligible: true, ...extra });
  const base = { implementations: [work()], freeAgents: 3, inventoryComplete: true };
  const next = (extra) => chooseNextWork({ reviews: [review()], ...base, ...extra }).next;

  it('follows priority, then root, fairness, capacity and age', () => {
    assert.equal(next({}), 'implementation');
    assert.equal(next({ implementations: [] }), 'review');
    assert.equal(next({ reviews: [] }), 'implementation');
    assert.equal(next({ reviews: [review('P0')] }), 'review');
    assert.equal(next({ reviews: [review('P1', 500)], implementations: [work('P0')] }), 'implementation');
    assert.equal(next({ reviews: [review('P1', 31)] }), 'review');
    assert.equal(next({ freeAgents: 1 }), 'review');
    assert.equal(
      next({ reviews: [review('P0', 90)], implementations: [work('P0', 5, { root: true })], rootUnstaffed: true }),
      'implementation'
    );
    const aged = { reviews: [review('P1', 90)], implementations: [work('P1', 40)] };
    assert.equal(next({ ...aged, lastLane: 'review', consecutive: 2 }), 'implementation');
    assert.equal(next({ ...aged, lastLane: 'implementation', consecutive: 2 }), 'review');
  });

  it('keeps unknown inputs from creating pressure, eligibility or idleness', () => {
    assert.equal(next({ reviews: [review('P1', 90)], freeAgents: 0, inventoryComplete: false }), 'implementation');
    assert.equal(next({ freeAgents: null }), 'implementation');
    assert.equal(next({ reviews: [review('P1', null)] }), 'implementation');
    assert.equal(next({ reviews: [review(null, 5)] }), 'implementation');
    assert.equal(next({ implementations: null }), 'unknown');
    assert.equal(next({ implementations: null, reviews: [review('P0')] }), 'review');
    assert.equal(next({ implementations: null, reviews: [] }), 'unknown');
    assert.equal(next({ reviews: [], implementations: [] }), 'idle');
    assert.equal(next({ reviews: [], implementations: [], inventoryComplete: false }), 'unknown');
    assert.equal(next({ reviews: [{ lane: 'unknown' }], implementations: [] }), 'unknown');
    assert.equal(next({ implementations: [{ priority: 'P0', ageMinutes: 90 }] }), 'review');
    assert.equal(next({ reviews: [{ lane: 'ci-waiting', priority: 'P0', ageMinutes: 90 }] }), 'implementation');
  });
});

describe('demand rule pressure and unknown queues', () => {
  const review = (priority, ageMinutes) => ({ lane: 'needs-review', priority, ageMinutes });
  const work = (priority, ageMinutes = 5) => ({ priority, ageMinutes, eligible: true });
  const next = (extra) =>
    chooseNextWork({ implementations: [work('P1')], freeAgents: 5, inventoryComplete: true, ...extra }).next;

  it('does not send a worker to implementation past a review queue it cannot see', () => {
    assert.equal(next({ reviews: [], inventoryComplete: false }), 'unknown');
    assert.equal(next({ reviews: [{ lane: 'unknown', priority: 'P0', ageMinutes: 100 }] }), 'unknown');
    assert.equal(next({ reviews: [{ lane: 'unknown' }], inventoryComplete: false }), 'unknown');
  });

  it('measures age pressure on the oldest actionable item, strictly over 30 minutes', () => {
    const reviews = [review('P1', 5), review('P2', 500)];
    assert.equal(next({ reviews }), 'review');
    const turn = { reviews, lastLane: 'implementation', consecutive: 2, inventoryComplete: false };
    assert.equal(next(turn), 'implementation');
    const both = [work('P1', 5), work('P2', 500)];
    const back = { reviews: [review('P1', 90)], implementations: both, lastLane: 'review', consecutive: 2 };
    assert.equal(next(back), 'review');
    assert.equal(next({ reviews: [review('P1', 30)] }), 'implementation');
  });

  it('gives a turn only for a wait in the chosen tier, and presses on any actionable wait', () => {
    const turn = (lastLane, reviews, implementations) =>
      chooseNextWork({ reviews, implementations, lastLane, consecutive: 2, inventoryComplete: false }).reason;
    const aged = [review('P1', 40)];
    const fresh = [work('P1', 5), work('P2', 500)];
    assert.equal(turn('review', aged, fresh), 'normal-next-implementation');
    assert.equal(turn('review', aged, [work('P1', 40)]), 'aged-implementation-turn');
    assert.equal(
      turn('implementation', [review('P1', 5), review('P2', 500)], [work('P1')]),
      'normal-next-implementation'
    );
    assert.equal(turn('implementation', aged, [work('P1')]), 'aged-review-turn');
    assert.equal(next({ reviews: [review('P1', 5), review('P2', 500)] }), 'review');
  });

  it('applies pressure when priority is unknown, keeps P0 first, and keeps known tiers in order', () => {
    const unknown = [1, 2, 3, 4, 5].map(() => review(null, 900));
    assert.equal(next({ reviews: unknown, implementations: [work('P3')], freeAgents: 1 }), 'review');
    assert.equal(next({ reviews: [review('P3', 1), review(null, 900)], implementations: [work('P2')] }), 'review');
    assert.equal(next({ reviews: unknown, implementations: [work('P0')], freeAgents: 1 }), 'implementation');
    assert.equal(next({ reviews: [review('P2', 900)], freeAgents: 1 }), 'implementation');
    assert.equal(next({ reviews: [review('P1', 5)], implementations: [work('P2')] }), 'review');
    assert.equal(next({ reviews: [review('P0', 5)], implementations: [work(null)] }), 'review');
  });

  it('lets a known review priority win over an implementation of unknown priority', () => {
    for (const priority of ['P1', 'P2', 'P3']) {
      assert.equal(next({ reviews: [review(priority, 5)], implementations: [work(null)] }), 'review');
    }
    assert.equal(next({ reviews: [review(null, 5)], implementations: [work(null)] }), 'implementation');
  });

  const hidden = (priority, ageMinutes = 5, reason = 'writer-custody-unknown') => ({
    lane: 'unknown',
    priority,
    ageMinutes,
    reason,
  });

  it('is unknown only when a row it cannot judge could change the answer', () => {
    // No publication while the mains differ, whatever else is true of the row.
    assert.equal(next({ reviews: [hidden(null, 900, 'main-tips-differ')] }), 'implementation');
    assert.equal(next({ reviews: [hidden(null, 900, 'main-tips-differ')], implementations: [] }), 'idle');
    // A reviewed, green PR may still be a publish handoff once GitHub answers.
    assert.equal(next({ reviews: [hidden('P0', 5, 'mergeability-unknown')] }), 'unknown');
    assert.equal(next({ reviews: [hidden(null, 900, 'mergeability-unknown')], implementations: [] }), 'unknown');
    // Too low or too fresh to outweigh the implementation.
    assert.equal(next({ reviews: [hidden('P3', 900)] }), 'implementation');
    assert.equal(next({ reviews: [hidden('P1', 5)] }), 'implementation');
    // It could be aged or higher-priority work.
    assert.equal(next({ reviews: [hidden('P1', 900)] }), 'unknown');
    assert.equal(next({ reviews: [hidden('P1', null)] }), 'unknown');
    assert.equal(next({ reviews: [hidden('P0', 900), review('P3', 1)] }), 'unknown');
    assert.equal(next({ reviews: [hidden('P1', 900), review('P1', 5)] }), 'unknown');
    // It cannot take back review advice.
    assert.equal(next({ reviews: [hidden('P0', 900), review('P1', 90)] }), 'review');
  });

  it('lets a P0 implementation through whatever the queue hides', () => {
    const root = { ...work('P0'), root: true };
    const extra = { implementations: [root], rootUnstaffed: true };
    assert.equal(next({ ...extra, reviews: [hidden(null)] }), 'implementation');
    assert.equal(next({ ...extra, reviews: [hidden('P0', 900), review('P3', 1)] }), 'implementation');
    assert.equal(next({ reviews: [], implementations: [work('P0')], inventoryComplete: false }), 'implementation');
    assert.equal(next({ reviews: [hidden('P0')], implementations: [work('P0')] }), 'implementation');
  });

  it('names the review to take, which is the one that presses', () => {
    const numbered = (number, priority, ageMinutes) => ({ ...review(priority, ageMinutes), number });
    const pick = (reviews, priority) =>
      chooseNextWork({ reviews, implementations: [work(priority)], freeAgents: 5, inventoryComplete: true });
    assert.deepEqual(pick([numbered(3, 'P3', 1), numbered(8, null, 900)], 'P2'), {
      next: 'review',
      reason: 'oldest-review-aged',
      item: { number: 8, lane: 'needs-review', priority: null },
    });
    assert.equal(pick([numbered(3, 'P1', 5), numbered(8, 'P2', 500)], 'P1').item.number, 3);
    assert.equal(pick([numbered(3, 'P3', 1), numbered(8, 'P1', 1)], 'P2').item.number, 8);
    assert.equal(pick([numbered(3, 'P3', 1)], 'P1').item.number, undefined);
  });

  it('names the exact implementation, and an unstaffed root ahead of an older P0', () => {
    const older = { ...work('P0', 50), code: 'PEWORK-7' };
    const root = { ...work('P0', 5), code: 'PEWORK-8', attempt: 2, root: true };
    const value = { reviews: [review('P0', 90)], implementations: [older, root], inventoryComplete: true };
    assert.deepEqual(chooseNextWork({ ...value, rootUnstaffed: true }), {
      next: 'implementation',
      reason: 'root-unstaffed',
      item: { code: 'PEWORK-8', attempt: 2, priority: 'P0' },
    });
    const staffed = chooseNextWork({ ...value, reviews: [] });
    assert.equal(staffed.item.code, 'PEWORK-7');
  });

  it('picks the same item whatever order the input came in', () => {
    const numbered = (number) => ({ ...review('P1', 60), number });
    const coded = (number) => ({ ...work('P1', 60), code: 'PEWORK-' + number });
    for (const reviews of [
      [numbered(5), numbered(7)],
      [numbered(7), numbered(5)],
    ]) {
      assert.equal(chooseNextWork({ reviews, implementations: [] }).item.number, 5);
    }
    for (const implementations of [
      [coded(9), coded(10)],
      [coded(10), coded(9)],
    ]) {
      const advice = chooseNextWork({ reviews: [], implementations, inventoryComplete: true });
      assert.equal(advice.item.code, 'PEWORK-9');
    }
  });

  it('is not idle while an implementation has unknown eligibility', () => {
    assert.equal(next({ reviews: [], implementations: [{ priority: 'P0', ageMinutes: 9 }] }), 'unknown');
    assert.equal(next({ reviews: [], implementations: [{ priority: 'P0', eligible: false }] }), 'idle');
  });
});

describe('--queue', () => {
  const invoke = (argv, value) => {
    let stdout = '';
    let stderr = '';
    const status = run(argv, {
      readInput: () => value,
      now: () => NOW,
      stdout: { write: (chunk) => (stdout += chunk) },
      stderr: { write: (chunk) => (stderr += chunk) },
    });
    return { status, stdout, stderr };
  };

  it('prints a compact table or JSON, and says when it cannot count', () => {
    const value = input({
      evidence: [{ number: 1, priority: 'P0', handoff: handoff() }],
      demand: { implementations: [] },
    });
    const table = invoke(['--queue', '-'], JSON.stringify(value));
    assert.equal(table.status, 0);
    assert.match(table.stdout, /^next: review \(no-eligible-implementation\)$/m);
    const take = `take: PR 1 | needs-review | review | P0 | 60m | head ${head} | base ${tip} | scope -`;
    assert.ok(table.stdout.split('\n').includes(take), table.stdout);
    const json = invoke(['--queue', '-', '--json'], JSON.stringify(value));
    assert.equal(JSON.parse(json.stdout).rows[0].lane, 'needs-review');
    const stale = input({ acquiredAt: '2027-01-02T11:29:00Z', demand: { implementations: [] } });
    assert.match(invoke(['--queue', '-'], JSON.stringify(stale)).stdout, /^next: unknown \(review-queue-unknown\)$/m);
    const partial = invoke(['--queue', '-'], JSON.stringify(input({ cards: undefined })));
    assert.equal(partial.status, 3);
    assert.match(partial.stdout, /^counts: unknown \(card-list-incomplete\)$/m);
    const bad = invoke(['--queue', '-'], 'bad JSON');
    assert.equal(bad.status, 2);
    assert.equal(bad.stdout, '');
    assert.equal(invoke(['--queue', '-', '--other'], '{}').status, 2);
  });

  it('keeps the worker text bounded on a large queue, with the whole of it in --json', () => {
    const count = 160;
    const pulls = Array.from({ length: count }, (_, i) => pull(i + 1, i >= 100 ? { isDraft: true } : {}));
    // 1-6 are known P3 reviews, 7 is an aged review of unknown priority, 8-57 wait for CI, 58-60 are unknown.
    const evidence = Array.from({ length: 60 }, (_, i) => {
      const n = i + 1;
      const own = { headSha: sha(n) };
      const handed = handoff({ ...own, at: n === 7 ? '2027-01-02T00:00:00Z' : '2027-01-02T11:59:00Z' });
      if (n <= 6) return { number: n, priority: 'P3', handoff: handed };
      if (n === 7) return { number: n, handoff: handed };
      if (n <= 57) return { number: n, handoff: handed, review: pass(own), ci: green({ ...own, state: 'pending' }) };
      return { number: n, handoff: { ...handed, writer: 'unknown' } };
    });
    const implementations = [{ code: 'PEWORK-5', priority: 'P2', ageMinutes: 5, eligible: true }];
    const value = input({ pullRequests: pulls, pullRequestLimit: 500, evidence, demand: { implementations } });
    const text = invoke(['--queue', '-'], JSON.stringify(value)).stdout;
    const json = JSON.parse(invoke(['--queue', '-', '--json'], JSON.stringify(value)).stdout);
    assert.equal(json.rows.length, count);
    assert.equal(json.next.item.number, 7);
    assert.equal(json.next.item.headSha, sha(7));
    assert.equal(json.next.item.baseSha, tip);
    assert.equal(json.next.item.scope, null);
    const lines = text.trimEnd().split('\n');
    assert.ok(lines.length <= 12 && text.length < 1800, String(text.length));
    assert.match(text, new RegExp(`^take: PR 7 \\| needs-review \\| review \\| \\? \\| 720m \\| head ${sha(7)} `, 'm'));
    assert.equal(lines.filter((line) => line.startsWith('also: ')).length, 4);
    assert.match(text, /^2 more actionable; --full or --json lists every row$/m);
    assert.match(text, /^rows seen: 160: .*ci-waiting\/ci-pending=50.*unknown\/writer-custody-unknown=3/m);
    assert.doesNotMatch(text, /PR (8|58|101)\b/);
    assert.match(text, /^not listed: small changes published locally without a PR,/m);
    // The full view adds rows and changes nothing else: same selection, and the JSON is the report itself.
    const full = invoke(['--queue', '-', '--full'], JSON.stringify(value)).stdout.trimEnd().split('\n');
    const head_ = lines.filter((line) => !/^(also: |\d+ more )/.test(line));
    assert.deepEqual(full.slice(0, head_.length), head_);
    const listed = full.slice(head_.length).map((line) => Number(/^row: PR (\d+) \|/.exec(line)?.[1]));
    assert.deepEqual(
      listed,
      json.rows.map((item) => item.number)
    );
    const report = project(value);
    const advice = chooseNextWork({ implementations, reviews: report.rows, inventoryComplete: true });
    assert.deepEqual(json, { ...report, next: advice });
  });

  it('says there is nothing to take rather than naming a row', () => {
    const value = input({ demand: { implementations: [] } });
    const text = invoke(['--queue', '-'], JSON.stringify(value)).stdout;
    assert.match(text, /^next: idle \(nothing-eligible\)$/m);
    assert.doesNotMatch(text, /^(take|also|actionable): /m);
    assert.match(text, /^not listed: small changes published locally without a PR,/m);
  });

  it('does not show an incomplete inventory as an empty one', () => {
    const value = input({ pullRequests: [], cards: undefined });
    for (const argv of [
      ['--queue', '-'],
      ['--queue', '-', '--full'],
    ]) {
      const { status, stdout } = invoke(argv, JSON.stringify(value));
      assert.equal(status, 3);
      assert.match(stdout, /^counts: unknown \(card-list-incomplete\)$/m);
      assert.match(stdout, /^rows seen: 0 \(inventory incomplete\): $/m);
      assert.doesNotMatch(stdout, /=0\b/);
    }
  });

  it('names the implementation to take with the attempt a claim is fenced on', () => {
    const implementations = [{ code: 'PEWORK-5', attempt: 3, priority: 'P0', eligible: true }];
    const value = input({ demand: { implementations } });
    const { stdout } = invoke(['--queue', '-'], JSON.stringify(value));
    assert.match(stdout, /^take: PEWORK-5 \| attempt 3 \| P0$/m);
  });
});

// The first six cases are adapted from the evidence witness in PR 510 (Bohdanus/ph).
describe('evidence completeness', () => {
  const implementations = [{ code: 'PEWORK-9', attempt: 1, priority: 'P1', ageMinutes: 0, eligible: true }];
  const advise = (report, extra = {}) =>
    chooseNextWork({
      reviews: report.rows,
      implementations,
      inventoryComplete: report.inventoryComplete,
      ...extra,
    });
  const unknownAdvice = { next: 'unknown', reason: 'review-queue-unknown' };
  const two = [pull(1), pull(2)];
  const covered = (pr, facts = {}, extra = {}) => ({
    number: pr.number,
    coverage: coverageOf(pr, facts.handoff, extra),
    ...facts,
  });
  const repairFacts = (pr) => ({
    priority: 'P0',
    handoff: handoff({ headSha: pr.headRefOid, scope: 's1' }),
    finding: { headSha: pr.headRefOid, baseSha: tip, scope: 's1', receipt: 'PEMSG-3' },
  });

  it('does not take an empty evidence list for a complete one', () => {
    const report = project(bare());
    assert.deepEqual(report.reasons, ['evidence-inventory-incomplete', 'evidence-coverage-incomplete']);
    assert.equal(report.counts, null);
    assert.equal(report.oldestActionableAgeMinutes, null);
    assert.deepEqual([report.rows[0].lane, report.rows[0].reason], ['unknown', 'evidence-not-covered']);
    assert.deepEqual(advise(report), unknownAdvice);
    assert.deepEqual(advise(report, { implementations: [] }), unknownAdvice);
  });

  it('needs the source to say it finished, even with no open PR', () => {
    const report = project(bare({ pullRequests: [] }));
    assert.deepEqual(report.reasons, ['evidence-inventory-incomplete']);
    assert.deepEqual(advise(report, { implementations: [] }), unknownAdvice);
    assert.equal(project(bare({ pullRequests: [], evidenceInventoryComplete: true })).inventoryComplete, true);
  });

  it('does not trust the complete flag for a PR without its own record', () => {
    for (const evidence of [[], [covered(two[0])], [covered(two[0]), { number: 2 }]]) {
      const report = project(bare({ pullRequests: two, evidenceInventoryComplete: true, evidence }));
      assert.deepEqual(report.reasons, ['evidence-coverage-incomplete']);
      assert.deepEqual(advise(report), unknownAdvice);
    }
  });

  const other = 'c'.repeat(40);
  const range = (extra) => ({ receipt: { id: 'r', readRange: { ...identityOf(pull()), complete: true, ...extra } } });
  it.each([
    ['repository', { repository: 'someone-else/ph' }],
    ['PR number', { number: 2 }],
    ['head', { headSha: other }],
    ['base', { baseSha: other }],
    ['acquisition time', { acquiredAt: '2027-01-02T11:00:00Z' }],
    ['outcome', { outcome: 'incomplete' }],
    ['outcome claiming a handoff the row lacks', { outcome: 'complete' }],
    ['receipt id', { receipt: { id: '', readRange: { ...identityOf(pull()), complete: true } } }],
    ['receipt range repository', range({ repository: 'someone-else/ph' })],
    ['receipt range number', range({ number: 2 })],
    ['receipt range head', range({ headSha: other })],
    ['receipt range base', range({ baseSha: other })],
    ['receipt range completeness', range({ complete: false })],
  ])('refuses a record with the wrong %s', (_label, mismatch) => {
    const evidence = [covered(pull(), {}, mismatch)];
    const report = project(bare({ evidenceInventoryComplete: true, evidence }));
    assert.deepEqual(report.reasons, ['evidence-coverage-incomplete']);
    assert.deepEqual(advise(report), unknownAdvice);
  });

  it('refuses no-handoff for a row that carries one, and uses none of its facts', () => {
    const evidence = [covered(pull(), repairFacts(pull()), { outcome: 'no-handoff' })];
    const [item] = project(bare({ evidenceInventoryComplete: true, evidence })).rows;
    assert.deepEqual(
      [item.lane, item.reason, item.priority, item.ageMinutes, item.scope],
      ['unknown', 'evidence-not-covered', null, null, null]
    );
  });

  it('counts a genuine zero when every open PR was observed without a handoff', () => {
    const evidence = two.map((pr) => covered(pr));
    const report = project(bare({ pullRequests: two, evidenceInventoryComplete: true, evidence }));
    assert.equal(report.inventoryComplete, true);
    assert.equal(report.counts.lanes['blocked-draft'], 2);
    assert.deepEqual(advise(report).reason, 'no-actionable-review');
    assert.equal(advise(report, { implementations: [] }).next, 'idle');
  });

  it('still names a verified repair while another PR is unread', () => {
    const evidence = [covered(two[0], repairFacts(two[0]))];
    const report = project(bare({ pullRequests: two, evidenceInventoryComplete: true, evidence }));
    assert.equal(report.counts, null);
    const advice = advise(report);
    assert.deepEqual([advice.next, advice.item.number, advice.item.lane], ['review', 1, 'needs-repair']);
  });

  it('takes a truncated PR list as possibly hiding P0 work, but not one that is merely uncounted', () => {
    const evidence = [{ number: 1, priority: 'P3', handoff: handoff() }];
    for (const pullRequestLimit of [1, undefined]) {
      const report = project(input({ evidence, pullRequestLimit }));
      assert.equal(report.unlistedPullRequestsPossible, true);
      const unlisted = { unlistedPossible: report.unlistedPullRequestsPossible };
      assert.deepEqual(advise(report, unlisted), unknownAdvice);
      assert.deepEqual(advise(report, { ...unlisted, implementations: [] }).next, 'review');
      const urgent = [{ ...implementations[0], priority: 'P0' }];
      assert.equal(advise(report, { ...unlisted, implementations: urgent }).next, 'implementation');
      let stdout = '';
      const value = input({ evidence, pullRequestLimit, demand: { implementations, unlistedPossible: false } });
      run(['--queue', '-'], {
        readInput: () => JSON.stringify(value),
        now: () => NOW,
        stdout: { write: (chunk) => (stdout += chunk) },
        stderr: { write: () => {} },
      });
      assert.match(stdout, /^next: unknown \(review-queue-unknown\)$/m);
    }
    const uncounted = project(input({ evidence, cards: undefined }));
    assert.equal(uncounted.unlistedPullRequestsPossible, false);
    assert.equal(uncounted.inventoryComplete, false);
  });

  it.each([
    ['false', { handoff: false }],
    ['zero', { handoff: 0 }],
    ['empty text', { handoff: '' }],
    ['under a misspelled key', { handof: handoff() }],
  ])('does not take a handoff sent as %s for an observed absence', (_label, facts) => {
    for (const outcome of ['no-handoff', 'complete']) {
      const evidence = [covered(pull(), facts, { outcome })];
      const report = project(bare({ evidenceInventoryComplete: true, evidence }));
      assert.equal(report.rows[0].reason, 'evidence-not-covered');
      assert.deepEqual(advise(report), unknownAdvice);
    }
  });

  it('takes a null handoff and the classifier fields of a shared input', () => {
    const facts = { handoff: null, observedHeadSha: head, kind: 'implementation' };
    const evidence = [covered(pull(), facts, { outcome: 'no-handoff' })];
    assert.equal(project(bare({ evidenceInventoryComplete: true, evidence })).inventoryComplete, true);
  });

  it('takes a PR with conflicting records as possible P0 work', () => {
    const evidence = [{ number: 2, priority: 'P3', handoff: handoff({ headSha: sha(2) }) }];
    const pulls = [pull(1), pull(1, { headRefOid: other }), pull(2)];
    assert.deepEqual(advise(project(input({ pullRequests: pulls, evidence }))), unknownAdvice);
  });

  it('counts two distinct covered PRs exactly', () => {
    const report = project(input({ pullRequests: two }));
    assert.deepEqual(report.reasons, []);
    assert.equal(report.unlistedPullRequestsPossible, false);
    assert.equal(report.counts.lanes['blocked-draft'], 2);
    assert.equal(advise(report).next, 'implementation');
  });

  const reviewable = (priority) => [{ number: 1, priority, handoff: handoff() }];
  it.each([
    ['twice in one page', [pull(1), pull(1), pull(2)]],
    ['again on a later page', [pull(1), pull(2), pull(1)]],
  ])('never calls a list complete that names a PR %s', (_label, pullRequests) => {
    const report = project(input({ pullRequests }));
    assert.deepEqual(report.reasons, ['pull-request-records-repeated']);
    assert.equal(report.inventoryComplete, false);
    assert.equal(report.counts, null);
    assert.equal(report.oldestActionableAgeMinutes, null);
    assert.equal(report.rows.length, 2);
    const unlisted = { unlistedPossible: report.unlistedPullRequestsPossible };
    assert.deepEqual(advise(report, unlisted), unknownAdvice);
    assert.deepEqual(advise(report, { ...unlisted, implementations: [] }), unknownAdvice);

    // The unique rows stay usable: a known P0 review is still named, and a lower one does not become a zero.
    const urgent = project(input({ pullRequests, evidence: reviewable('P0') }));
    assert.equal(urgent.counts, null);
    assert.equal(urgent.oldestActionableAgeMinutes, null);
    const advice = advise(urgent, unlisted);
    assert.deepEqual([advice.next, advice.item.number, advice.item.headSha], ['review', 1, head]);
    const low = project(input({ pullRequests, evidence: reviewable('P2') }));
    assert.deepEqual(advise(low, unlisted), unknownAdvice);
  });

  it('keeps conflicting records of one PR unknown and the other rows usable', () => {
    const pullRequests = [pull(1), pull(2), pull(1, { headRefOid: other })];
    const evidence = [{ number: 2, priority: 'P0', handoff: handoff({ headSha: sha(2) }) }];
    const report = project(input({ pullRequests, evidence }));
    assert.deepEqual(report.reasons, ['pull-request-records-repeated', 'conflicting-pull-request-records']);
    assert.equal(report.counts, null);
    assert.deepEqual(
      report.rows.map((item) => [item.number, item.lane, item.reason]),
      [
        [2, 'needs-review', 'review'],
        [1, 'unknown', 'conflicting-pr-records'],
      ]
    );
    assert.equal(advise(report, { unlistedPossible: true }).item.number, 2);
  });

  it('does not prefer implementation over a lower verified review while a PR is unread', () => {
    const evidence = [covered(two[0], { priority: 'P3', handoff: handoff() })];
    const report = project(bare({ pullRequests: two, evidenceInventoryComplete: true, evidence }));
    assert.deepEqual(advise(report), unknownAdvice);
    const urgent = [{ ...implementations[0], priority: 'P0' }];
    assert.equal(advise(report, { implementations: urgent }).next, 'implementation');
  });
});

describe('handoff actions', () => {
  const implementations = (priority) => [{ code: 'PEWORK-9', priority, ageMinutes: 5, eligible: true }];
  const queue = (facts, pr = {}) =>
    project(input({ pullRequests: [pull(1, pr)], evidence: [{ number: 1, ...facts }] })).rows;
  const advise = (reviews, priority, extra = {}) =>
    chooseNextWork({
      reviews,
      implementations: priority ? implementations(priority) : [],
      freeAgents: 5,
      inventoryComplete: true,
      ...extra,
    });
  const p0 = { ...ready, priority: 'P0' };
  const aged = { ...ready, priority: 'P1', ci: green() };

  it('names a publish handoff with the exact head, base, scope and tree', () => {
    for (const priority of ['P1', null]) {
      const advice = advise(queue(p0), priority);
      assert.equal(advice.next, 'publish-handoff');
      assert.deepEqual(advice.item, {
        number: 1,
        lane: 'publish-ready',
        priority: 'P0',
        headSha: head,
        baseSha: tip,
        scope: 's1',
        tree,
      });
    }
    assert.equal(advise(queue(p0), 'P2', { implementations: null }).next, 'publish-handoff');
  });

  it('names a ready handoff for a finished reviewed draft, and nothing for an unfinished one', () => {
    const draft = { isDraft: true };
    const advice = advise(queue(finished, draft), null);
    assert.deepEqual([advice.next, advice.item.lane], ['ready-handoff', 'ready-handoff']);
    const unfinished = { ...finished, handoff: handoff({ scope: 's1' }) };
    assert.equal(advise(queue(unfinished, draft), null).next, 'idle');
  });

  it('gives an aged handoff its turn after two implementation picks', () => {
    const turn = { lastLane: 'implementation', consecutive: 2, inventoryComplete: false };
    const advice = advise(queue(aged), 'P1', turn);
    assert.deepEqual([advice.next, advice.reason], ['publish-handoff', 'aged-review-turn']);
    const back = advise(queue(aged), 'P1', {
      lastLane: 'publish-handoff',
      consecutive: 2,
      implementations: [{ priority: 'P1', ageMinutes: 40, eligible: true }],
    });
    assert.equal(back.reason, 'aged-implementation-turn');
  });

  it('prints the handoff with its tree and says it grants nothing', () => {
    let stdout = '';
    const value = input({ evidence: [{ number: 1, ...p0 }], demand: { implementations: [] } });
    run(['--queue', '-'], {
      readInput: () => JSON.stringify(value),
      now: () => NOW,
      stdout: { write: (chunk) => (stdout += chunk) },
      stderr: { write: () => {} },
    });
    assert.match(stdout, /^next: publish-handoff \(no-eligible-implementation\)$/m);
    assert.match(stdout, new RegExp(`^take: PR 1 \\| publish-ready .*\\| scope s1 \\| tree ${tree}$`, 'm'));
    assert.match(stdout, /^handoff only: gives no permission to mark ready, merge or publish;/m);
  });
});
