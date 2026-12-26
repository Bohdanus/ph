import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  handoffCardsSql,
  handoffSql,
  planPullRequestHandoff,
  referencedPullRequests,
} from '../lib/king-pr-handoff.mjs';
import { run } from '../king-pr-intake.mjs';

const tip = 'a'.repeat(40);
const sha = (n) => n.toString(16).padStart(40, 'b');
const AGENT = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';
const NOW = Date.parse('2026-12-26T12:00:00Z');
const PARENT = 'PEWORK-1200';
const key = (n, scope) => 'bohdanus/ph#' + n + ':' + PARENT + (scope ? '/' + scope : '');

const pull = (n, extra = {}) => ({
  number: n,
  state: 'OPEN',
  isDraft: false,
  headRefOid: sha(n),
  baseRefOid: tip,
  baseRefName: 'main',
  updatedAt: '2026-12-26T11:00:00Z',
  author: { login: 'someone' },
  headRepository: { name: 'ph' },
  headRepositoryOwner: { login: 'Bohdanus' },
  ...extra,
});
const absent = (commit) => ({
  token: commit,
  commit,
  classification: 'on-branch-only',
  landedOn: [],
  checkedTip: tip,
});
const contained = (commit) => ({ token: commit, commit, classification: 'landed', landedOn: [tip] });
const pair = (commit, result) => ({
  headSha: commit,
  originTip: tip,
  mirrorTip: tip,
  origin: result(commit),
  mirror: result(commit),
});
const lead = (n, { head = sha(n), ...extra } = {}) => ({
  number: n,
  observedHeadSha: head,
  kind: 'implementation',
  ancestry: pair(head, absent),
  lead: {
    headSha: head,
    parentCode: PARENT,
    scope: "Keep the brush's preview after cancel",
    scopeVerified: true,
    sourceVerified: true,
    ownershipVerified: true,
    overlap: 'none',
    scopeReceipt: 'PEMSG-1',
    ownershipReceipt: 'PEMSG-2',
    changedPaths: ['src/brush.ts'],
    ...extra,
  },
});

/** King as the SQL treats it: a create is refused by an exact key line, a note by its marker, a message by its key. */
function mockKing(cards = [{ code: PARENT, state: 'Review', owner: null, body: 'Parent work.' }]) {
  const rows = cards.map((card) => ({ attempt: 1, title: '', body: '', evidence: '', ...card }));
  const messages = new Map();
  let next = 9000;
  return {
    rows,
    messages,
    acquire(extra = {}) {
      const result = rows.map((row) => ({
        code: row.code,
        state: row.state,
        attempt: row.attempt,
        owner: row.owner,
        text: [row.title, row.body, row.evidence].join('\n'),
      }));
      return {
        acquiredAt: new Date(NOW).toISOString(),
        originTip: tip,
        mirrorTip: tip,
        pullRequestLimit: 200,
        cards: result,
        cardTotal: result.length,
        evidence: [],
        ...extra,
      };
    },
    apply(actions) {
      const written = [];
      for (const action of actions) {
        const row = rows.find((candidate) => candidate.code === action.code);
        if (action.kind === 'create') {
          if (rows.some((r) => r.body.split('\n').includes('PR-Intake-Key: ' + action.key))) continue;
          const code = 'PEWORK-' + ++next;
          rows.push({ code, state: 'Proposed', owner: null, attempt: 0, evidence: '', ...action, code });
          written.push(code);
        } else if (action.kind === 'note') {
          if (row.evidence.split('\n').includes(action.marker)) continue;
          row.evidence += '\n\n' + action.text;
          written.push(row.code);
        } else if (!messages.has(action.dedupeKey)) {
          messages.set(action.dedupeKey, action);
          written.push(action.dedupeKey);
        }
      }
      return written;
    },
  };
}
const plan = (king, pulls, evidence = [], extra = {}) =>
  planPullRequestHandoff(king.acquire({ pullRequests: pulls, evidence, ...extra }), { now: NOW });
const kinds = (result) => result.actions.map((action) => (action.kind === 'note' ? action.note : action.kind));

describe('PR handoff to King replenishment (PEWORK-1534)', () => {
  it('creates one eligible ticket for a new PR, and neither a rerun nor a resent action makes a second', () => {
    const king = mockKing();
    const first = plan(king, [pull(7)], [lead(7)]);
    assert.deepEqual(kinds(first), ['create']);
    assert.equal(first.actions[0].key, key(7));
    assert.match(first.actions[0].body, /^P2 \| Deliver one bounded scope of PR7 /);
    assert.equal(king.apply(first.actions).length, 1);

    // The reply was lost and the same action is sent again.
    assert.deepEqual(king.apply(first.actions), []);
    const again = plan(king, [pull(7)], [lead(7)]);
    assert.deepEqual(again.actions, []);
    assert.equal(again.skipped[0].disposition, 'ticket-exists');
    assert.equal(king.rows.length, 2);
    assert.deepEqual([king.rows[1].state, king.rows[1].owner], ['Proposed', null]);
  });

  it('gives two scopes of one PR two tickets', () => {
    const king = mockKing();
    king.apply(plan(king, [pull(7)], [lead(7, { scopeId: 'brush' })]).actions);
    const second = plan(king, [pull(7)], [lead(7, { scopeId: 'history' })]);
    assert.deepEqual(
      second.actions.map((action) => action.key),
      [key(7, 'history')]
    );
  });

  it('records a changed head once on the card and its owner, without touching claim or state', () => {
    const king = mockKing();
    king.apply(plan(king, [pull(7)], [lead(7)]).actions);
    Object.assign(king.rows[1], { state: 'In progress', owner: OWNER });
    const moved = [pull(7, { headRefOid: sha(8) })];
    const changed = plan(king, moved, [lead(7, { head: sha(8) })]);
    assert.deepEqual(kinds(changed), ['head', 'route']);
    assert.equal(changed.actions[1].to, OWNER);
    assert.equal(king.apply(changed.actions).length, 2);
    assert.deepEqual(king.apply(changed.actions), []);
    assert.deepEqual(plan(king, moved, [lead(7, { head: sha(8) })]).actions, []);
    assert.deepEqual([king.rows[1].state, king.rows[1].owner, king.rows.length], ['In progress', OWNER, 2]);
  });

  it('makes no competing ticket while the parent or an existing candidate has an active owner', () => {
    const active = mockKing([{ code: PARENT, state: 'In progress', owner: OWNER, body: 'Parent.' }]);
    assert.deepEqual(plan(active, [pull(7)], [lead(7)]).actions, []);

    const legacy = mockKing([
      { code: PARENT, state: 'Review', owner: null, body: 'Parent.' },
      { code: 'PEWORK-1300', state: 'Claimed', owner: OWNER, body: 'Recover PR7.' },
    ]);
    const result = plan(legacy, [pull(7)], [lead(7, { distinctFrom: ['PEWORK-1300'] })]);
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.held[0], {
      number: 7,
      key: key(7),
      reason: 'unreviewed-reference',
      cards: ['PEWORK-1300'],
    });
  });

  it('holds a lead back while another card names the PR, until the reviewer says it is a different scope', () => {
    const king = mockKing([
      { code: PARENT, state: 'Review', owner: null, body: 'Parent.' },
      { code: 'PEWORK-1513', state: 'Review', owner: OWNER, title: '[PR45-DELIVERY1] Qualify', body: 'x' },
      {
        code: 'PEWORK-1522',
        state: 'Review',
        owner: OWNER,
        body: 'https://github.com/Bohdanus/ph/pull/55 and PR55/57',
      },
    ]);
    const handled = plan(king, [pull(45), pull(57)], [lead(45), lead(57)]);
    assert.deepEqual(handled.actions, []);
    assert.deepEqual(
      handled.held.map((entry) => [entry.number, entry.reason, entry.cards]),
      [
        [45, 'unreviewed-reference', ['PEWORK-1513']],
        [57, 'unreviewed-reference', ['PEWORK-1522']],
      ]
    );
    const distinct = plan(king, [pull(45)], [lead(45, { distinctFrom: ['PEWORK-1513'] })]);
    assert.deepEqual(kinds(distinct), ['create']);
    assert.match(distinct.actions[0].body, /^Reviewed as distinct from: PEWORK-1513$/m);
  });

  it('reports a closed PR and asks for proof instead of changing anything', () => {
    const king = mockKing();
    king.apply(plan(king, [pull(7)], [lead(7)]).actions);
    const result = plan(king, []);
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.held, [{ number: 7, key: key(7), reason: 'pr-not-open', cards: ['PEWORK-9001'] }]);
  });

  it('notes a delivery only with exact proof on both mains, and only once', () => {
    const king = mockKing();
    king.apply(plan(king, [pull(7)], [lead(7)]).actions);
    const proof = {
      number: 7,
      observedHeadSha: sha(7),
      delivery: {
        headSha: sha(7),
        commitSha: sha(7),
        kind: 'delivered',
        scopeVerified: true,
        pairedVerified: true,
        scopeReceipt: 's',
        reviewReceipt: 'r',
        ciReceipt: 'c',
        ancestry: pair(sha(7), contained),
      },
    };
    const delivered = plan(king, [pull(7)], [proof]);
    assert.deepEqual(kinds(delivered), ['delivered']);
    king.apply(delivered.actions);
    assert.deepEqual(plan(king, [pull(7)], [proof]).actions, []);
    assert.equal(king.rows[1].state, 'Proposed');
  });

  it('offers a draft for review only, then readies the same ticket instead of opening another', () => {
    const king = mockKing();
    const draft = plan(king, [pull(7, { isDraft: true })], [lead(7)]);
    assert.equal(draft.actions[0].mode, 'review');
    assert.match(draft.actions[0].body, /Draft: review only\. Do not land or publish it/);
    king.apply(draft.actions);
    assert.deepEqual(plan(king, [pull(7, { isDraft: true })], [lead(7)]).actions, []);
    const ready = plan(king, [pull(7)], [lead(7)]);
    assert.deepEqual(kinds(ready), ['promote']);
    king.apply(ready.actions);
    assert.deepEqual(plan(king, [pull(7)], [lead(7)]).actions, []);
    assert.equal(king.rows.length, 2);
  });

  it('never infers a kind from a title, and keeps bot updates apart', () => {
    const king = mockKing();
    const unstated = lead(7);
    delete unstated.kind;
    const result = plan(
      king,
      [pull(7, { title: 'feat: implementation' }), pull(8, { author: { login: 'app/dependabot' } })],
      [unstated, lead(8)]
    );
    assert.deepEqual(result.actions, []);
    assert.deepEqual(
      result.skipped.map((entry) => entry.reason),
      ['kind-unknown', 'dependency']
    );
  });

  it('plans nothing from a truncated, incomplete, stale or unpinned input', () => {
    const king = mockKing();
    for (const [extra, reason] of [
      [{ pullRequestLimit: 1 }, 'pull-request-list-may-be-truncated'],
      [{ cardTotal: 2 }, 'card-list-incomplete'],
      [{ acquiredAt: new Date(NOW - 31 * 60_000).toISOString() }, 'snapshot-not-fresh'],
      [{ originTip: null }, 'main-tip-unavailable'],
    ]) {
      const result = plan(king, [pull(7)], [lead(7)], extra);
      assert.deepEqual([result.status, result.reasons, result.actions], ['unknown', [reason], []]);
    }
    const conflicting = plan(king, [pull(7), pull(7, { headRefOid: sha(9) })], [lead(7)]);
    assert.deepEqual([conflicting.status, conflicting.actions], ['unknown', []]);
  });

  it('holds a PR that a blocked card names until acknowledged, and a lead whose parent is absent', () => {
    const blocked = mockKing([
      { code: PARENT, state: 'Review', owner: null, body: 'Parent.' },
      { code: 'PEWORK-1552', state: 'Blocked', owner: OWNER, body: 'PR7 characterization' },
    ]);
    assert.deepEqual(plan(blocked, [pull(7)], [lead(7)]).held[0].cards, ['PEWORK-1552']);
    assert.deepEqual(kinds(plan(blocked, [pull(7)], [lead(7, { distinctFrom: ['PEWORK-1552'] })])), ['create']);
    const orphan = plan(mockKing([]), [pull(7)], [lead(7)]);
    assert.equal(orphan.held[0].reason, 'parent-card-missing');
  });

  it('reads PR numbers from links and compact lists only', () => {
    const text = 'PRs 39/40, PR #52 and PR-61 https://github.com/bohdanus/ph/pull/7 CI #740 PEWORK-1432 PE1432';
    assert.deepEqual(
      [...referencedPullRequests(text)].sort((a, b) => a - b),
      [7, 39, 40, 52, 61]
    );
  });

  it('prints guarded SQL with quoted values, and refuses a bad agent or parent code', () => {
    const king = mockKing();
    const [create] = plan(king, [pull(7)], [lead(7)]).actions;
    const sql = handoffSql(create, AGENT);
    assert.match(sql, /^select pg_advisory_xact_lock\(/);
    assert.ok(sql.includes("Keep the brush''s preview"));
    assert.ok(
      sql.includes("having not exists (select 1 from work_items w where 'PR-Intake-Key: " + key(7) + "' = any(")
    );
    assert.throws(() => handoffSql(create, "x'; drop table work_items; --"), /agent id/);
    assert.throws(() => handoffSql({ ...create, title: 'a\0b' }, AGENT), /text/);
    assert.throws(() => handoffCardsSql(["PEWORK-1' or true --"]), /parent code/);
    assert.match(handoffCardsSql([PARENT]), /or code in \('PEWORK-1200'\);$/);
  });

  it('runs from the command line with distinct exit codes', () => {
    const input = mockKing().acquire({ pullRequests: [pull(7)], evidence: [lead(7)] });
    const call = (argv, value) => {
      let out = '';
      const status = run(argv, {
        stdout: { write: (text) => (out += text) },
        stderr: { write() {} },
        readInput: () => JSON.stringify(value),
        now: () => NOW,
      });
      return { status, out };
    };
    const planned = call(['--handoff', AGENT, '-'], input);
    assert.equal(planned.status, 0);
    assert.match(JSON.parse(planned.out).actions[0].sql, /insert into work_items/);
    assert.equal(call(['--handoff', AGENT, '-'], { ...input, cardTotal: 5 }).status, 3);
    assert.equal(call(['--handoff', 'nobody', '-'], input).status, 2);
    assert.equal(call(['--cards-sql'], null).status, 0);
    assert.equal(call(['--cards-sql', 'nope'], null).status, 2);
  });
});
