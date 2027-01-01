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
const pass = (extra = {}) => ({
  headSha: head,
  baseSha: tip,
  verdict: 'pass',
  reviewer: 'reviewer-1',
  receipt: 'PEMSG-1',
  ...extra,
});
const green = (extra = {}) => ({ headSha: head, baseSha: tip, state: 'green', receipt: 'run 1', ...extra });
const input = (extra = {}) => ({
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
const project = (value) => projectReviewQueue(value, { now: NOW });
/** One PR at `head` with the given facts. */
const row = (facts, pr = {}, extra = {}) =>
  project(input({ pullRequests: [pull(1, pr)], evidence: facts ? [{ number: 1, ...facts }] : [], ...extra })).rows[0];
const lane = (...args) => {
  const { lane: name, reason } = row(...args);
  return name + ':' + reason;
};
const ready = { handoff: handoff(), review: pass(), ci: green() };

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
      { handoff: handoff(), finding: { headSha: head, receipt: 'r' } },
      {},
      'needs-repair:confirmed-finding',
    ],
    [
      'reviewer asked for changes',
      { ...ready, review: pass({ verdict: 'changes' }) },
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
      { handoff: handoff(), finding: { headSha: head, receipt: 'r' } },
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

  it('keeps one row per PR, and never counts an incomplete acquisition', () => {
    const duplicate = project(input({ pullRequests: [pull(), pull()] }));
    assert.equal(duplicate.rows.length, 1);
    assert.equal(duplicate.inventoryComplete, true);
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
    assert.equal(next(turn), 'review');
    const both = [work('P1', 5), work('P2', 500)];
    const back = { reviews: [review('P1', 90)], implementations: both, lastLane: 'review', consecutive: 2 };
    assert.equal(next(back), 'implementation');
    assert.equal(next({ reviews: [review('P1', 30)] }), 'implementation');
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
    // Never review work, whatever GitHub answers.
    assert.equal(next({ reviews: [hidden(null, 900, 'mergeability-unknown')] }), 'implementation');
    assert.equal(next({ reviews: [hidden(null, 900, 'mergeability-unknown')], implementations: [] }), 'idle');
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
      number: 8,
    });
    assert.equal(pick([numbered(3, 'P1', 5), numbered(8, 'P2', 500)], 'P1').number, 3);
    assert.equal(pick([numbered(3, 'P3', 1), numbered(8, 'P1', 1)], 'P2').number, 8);
    assert.equal(pick([numbered(3, 'P3', 1)], 'P1').number, undefined);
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
    assert.match(table.stdout, /^next: review PR 1 \(no-eligible-implementation\)$/m);
    assert.match(table.stdout, /^needs-review \| 1 \| bbbbbbbbbbbb \| P0 \| 60 \| passed \| review$/m);
    const json = invoke(['--queue', '-', '--json'], JSON.stringify(value));
    assert.equal(JSON.parse(json.stdout).rows[0].lane, 'needs-review');
    const waiting = input({ pullRequests: [pull(1), pull(2, { isDraft: true }), pull(3)] });
    assert.match(
      invoke(['--queue', '-'], JSON.stringify(waiting)).stdout,
      /^blocked-draft \| no-handoff-record \| 2: 1 3\nblocked-draft \| draft-without-handoff \| 1: 2$/m
    );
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
});
