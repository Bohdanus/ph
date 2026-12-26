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

const unquote = (text) => text.replaceAll("''", "'");

/**
 * King as the printed SQL treats it. It reads each guard out of the statement, so a statement that lost its guard
 * writes twice here too, and it applies a note to the column the statement names.
 */
function mockKing(cards = [{ code: PARENT, state: 'Review', owner: null, body: 'Parent work.' }]) {
  const rows = cards.map((card) => ({ attempt: 1, title: '', body: '', evidence: '', ...card }));
  const messages = new Set();
  let next = 9000;
  const lines = (row, column) => row[column].split('\n');
  const guard = (sql, column) => {
    const found = new RegExp("'((?:[^']|'')*)' = any\\(string_to_array\\(coalesce\\(" + column + ',').exec(sql);
    return found && unquote(found[1]);
  };
  return {
    rows,
    messages,
    acquire(extra = {}) {
      const result = rows.map((row) => ({
        code: row.code,
        state: row.state,
        attempt: row.attempt,
        owner: row.owner,
        text: [
          row.title,
          ...row.evidence
            .split('\n')
            .filter((line) => !line.startsWith('PR-Intake-') || line.startsWith('PR-Intake-Note: delivered ')),
          row.body,
        ].join('\n'),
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
        const sql = handoffSql(action, AGENT);
        const row = rows.find((candidate) => candidate.code === action.code);
        if (action.kind === 'create') {
          // As the server's code trigger does: an insert that names a code is refused.
          assert.doesNotMatch(/insert into work_items \(([^)]*)\)/.exec(sql)[1], /\bcode\b/);
          const line = guard(sql, 'w\\.body');
          if (line && rows.some((r) => lines(r, 'body').includes(line))) continue;
          const state = new RegExp("'([^']+)', '" + AGENT + "'::uuid").exec(sql)[1];
          const code = 'PEWORK-' + ++next;
          rows.push({ code, state, owner: null, attempt: 0, title: action.title, body: action.body, evidence: '' });
          written.push(code);
        } else if (action.kind === 'note') {
          const column = /^update work_items set (\w+) = /.exec(sql)[1];
          const line = guard(sql, column);
          if (line && lines(row, column).includes(line)) continue;
          row[column] += '\n\n' + action.text;
          written.push(row.code);
        } else {
          const dedupe = unquote(/post_message_once\('((?:[^']|'')*)'/.exec(sql)[1]);
          if (messages.has(dedupe)) continue;
          messages.add(dedupe);
          written.push(dedupe);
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

  it('gives two scopes of one PR two tickets, only when the reviewer names the first one', () => {
    const king = mockKing();
    king.apply(plan(king, [pull(7)], [lead(7, { scopeId: 'brush' })]).actions);
    // Without the acknowledgement the second lead may be the same work under another name.
    const unstated = plan(king, [pull(7)], [lead(7, { scopeId: 'history' })]);
    assert.deepEqual([unstated.actions, unstated.held[0].cards], [[], ['PEWORK-9001']]);
    Object.assign(king.rows[1], { state: 'In progress', owner: OWNER });
    const second = plan(king, [pull(7)], [lead(7, { scopeId: 'history', distinctFrom: ['PEWORK-9001'] })]);
    assert.deepEqual(
      second.actions.map((action) => action.key),
      [key(7, 'history')]
    );
  });

  it('records a changed head once on the card and its owner, without touching claim, state or evidence', () => {
    const king = mockKing();
    king.apply(plan(king, [pull(7)], [lead(7)]).actions);
    Object.assign(king.rows[1], { state: 'In progress', owner: OWNER });
    const moved = [pull(7, { headRefOid: sha(8) })];
    const changed = plan(king, moved, [lead(7, { head: sha(8) })]);
    // The message first: a note that landed alone would hide that the owner was never told.
    assert.deepEqual(kinds(changed), ['route', 'head']);
    assert.equal(changed.actions[0].to, OWNER);
    assert.equal(changed.actions[0].dedupeKey, `pr-intake:head:${key(7)}@${sha(8)}`);
    assert.equal(king.apply(changed.actions).length, 2);
    assert.deepEqual(king.apply(changed.actions), []);
    assert.deepEqual(plan(king, moved, [lead(7, { head: sha(8) })]).actions, []);
    assert.deepEqual([king.rows[1].state, king.rows[1].owner, king.rows.length], ['In progress', OWNER, 2]);
    // A commit id in evidence would make the dispatch check read a waiting ticket as delivered.
    assert.equal(king.rows[1].evidence, '');
  });

  it('makes no competing ticket while the parent or an existing candidate has an active owner', () => {
    const active = mockKing([{ code: PARENT, state: 'In progress', owner: OWNER, body: 'Parent.' }]);
    assert.deepEqual(plan(active, [pull(7)], [lead(7)]).actions, []);

    const legacy = mockKing([
      { code: PARENT, state: 'Review', owner: null, body: 'Parent.' },
      { code: 'PEWORK-1300', state: 'Claimed', owner: OWNER, evidence: 'Recover pull request #7.' },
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

  it('notes a delivery only with exact proof, on the one scope it names, and only once', () => {
    const king = mockKing();
    king.apply(plan(king, [pull(7)], [lead(7, { scopeId: 'brush' })]).actions);
    king.apply(plan(king, [pull(7)], [lead(7, { scopeId: 'history', distinctFrom: ['PEWORK-9001'] })]).actions);
    const proof = (scope) => ({
      number: 7,
      observedHeadSha: sha(7),
      delivery: {
        key: key(7, scope),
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
    });
    // Another owner, on the sibling ticket or on a blocked card naming the PR, does not leave it on offer.
    const busy = mockKing([
      { code: PARENT, state: 'Review', owner: null, body: 'Parent.' },
      { code: 'PEWORK-1550', state: 'Blocked', owner: OWNER, body: 'PR7 notes' },
    ]);
    busy.apply(plan(busy, [pull(7)], [lead(7, { scopeId: 'brush', distinctFrom: ['PEWORK-1550'] })]).actions);
    const offered = plan(busy, [pull(7)], [proof('brush')]);
    assert.deepEqual(
      offered.actions.map((action) => [action.note, action.code]),
      [['delivered', 'PEWORK-9001']]
    );

    // A ticket with no recorded head has not been checked against the proven one, so it gets the head first.
    const headless = mockKing([
      { code: PARENT, state: 'Review', owner: null, body: 'Parent.' },
      { code: 'PEWORK-9100', state: 'Proposed', owner: null, body: `PR-Intake-Key: ${key(7, 'brush')}` },
    ]);
    assert.deepEqual(kinds(plan(headless, [pull(7)], [proof('brush')])), ['head']);

    // A proof for an older head says nothing about the one now open.
    const stale = plan(king, [pull(7, { headRefOid: sha(8) })], [proof('brush')]);
    assert.ok(!kinds(stale).includes('delivered'));

    const delivered = plan(king, [pull(7)], [proof('brush')]);
    assert.deepEqual(
      delivered.actions.map((action) => [action.note, action.column, action.code]),
      [['delivered', 'evidence', 'PEWORK-9001']]
    );
    // The picking query skips a card whose evidence says this, and the dispatch check reads the commit id.
    assert.match(delivered.actions[0].text, /^Not eligible for pickup: delivered by b{39}7 /m);
    assert.deepEqual(
      delivered.held.map((entry) => [entry.reason, entry.cards]),
      [['delivery-proof-names-another-scope', ['PEWORK-9002']]]
    );
    king.apply(delivered.actions);
    assert.deepEqual(king.apply(delivered.actions), []);
    assert.deepEqual(plan(king, [pull(7)], [proof('brush')]).actions, []);
    assert.equal(king.rows[1].state, 'Proposed');
    assert.match(king.rows[1].evidence, /Not eligible for pickup/);
    // A later head of a delivered scope is reported, not left parked in silence.
    const moved = [pull(7, { headRefOid: sha(8) })];
    const again = lead(7, { head: sha(8), scopeId: 'brush', distinctFrom: ['PEWORK-9002'] });
    king.apply(plan(king, moved, [again]).actions);
    const parked = plan(king, moved, [again]);
    assert.ok(parked.held.some((entry) => entry.reason === 'delivered-ticket-is-parked'));
    assert.ok(!parked.actions.some((action) => action.code === 'PEWORK-9001'));
    // And a delivered ticket is not told that its PR went back to draft.
    const drafted = plan(king, [pull(7, { headRefOid: sha(8), isDraft: true })], []);
    assert.ok(!drafted.actions.some((action) => action.code === 'PEWORK-9001'));

    // Delivered and then closed: nothing left to prove for that ticket.
    assert.deepEqual(
      plan(king, []).held.map((entry) => entry.cards),
      [['PEWORK-9002']]
    );
  });

  it('offers a draft for review only, then readies and unreadies the same ticket', () => {
    const king = mockKing();
    const asDraft = [pull(7, { isDraft: true })];
    const draft = plan(king, asDraft, [lead(7)]);
    assert.equal(draft.actions[0].mode, 'review');
    assert.match(draft.actions[0].body, /Draft: review only\. Do not land or publish it/);
    king.apply(draft.actions);
    assert.deepEqual(plan(king, asDraft, [lead(7)]).actions, []);

    const ready = plan(king, [pull(7)], [lead(7)]);
    assert.deepEqual(kinds(ready), ['ready']);
    assert.match(ready.actions[0].text, /replaces "review only" above/);
    king.apply(ready.actions);
    assert.deepEqual(plan(king, [pull(7)], [lead(7)]).actions, []);

    const back = plan(king, asDraft, []);
    assert.deepEqual(kinds(back), ['draft']);
    king.apply(back.actions);
    assert.deepEqual(plan(king, asDraft, []).actions, []);
    // Ready again is a new event, so an earlier note must not block it.
    const later = planPullRequestHandoff(
      king.acquire({
        pullRequests: [pull(7)],
        evidence: [lead(7)],
        acquiredAt: new Date(NOW + 60_000).toISOString(),
      }),
      { now: NOW + 60_000 }
    );
    assert.equal(king.apply(later.actions).length, 1);
    assert.equal(king.rows.length, 2);
  });

  it('holds a ready PR whose review ticket is already claimed or finished, and tells the owner of a new draft', () => {
    for (const state of ['In progress', 'Review', 'Done']) {
      const king = mockKing();
      king.apply(plan(king, [pull(7, { isDraft: true })], [lead(7)]).actions);
      Object.assign(king.rows[1], { state, owner: OWNER });
      const ready = plan(king, [pull(7)], [lead(7)]);
      assert.deepEqual([ready.actions, ready.held[0]?.reason], [[], 'ready-but-ticket-not-open'], state);
    }
    const king = mockKing();
    king.apply(plan(king, [pull(7)], [lead(7)]).actions);
    Object.assign(king.rows[1], { state: 'Claimed', owner: OWNER });
    assert.deepEqual(kinds(plan(king, [pull(7, { isDraft: true })], [])), ['route', 'draft']);
  });

  it('records a new head first and readies the ticket only on the following run', () => {
    const king = mockKing();
    king.apply(plan(king, [pull(7, { isDraft: true })], [lead(7)]).actions);
    const moved = [pull(7, { headRefOid: sha(8) })];
    const first = plan(king, moved, [lead(7, { head: sha(8) })]);
    assert.deepEqual(kinds(first), ['head']);
    king.apply(first.actions);
    assert.deepEqual(kinds(plan(king, moved, [lead(7, { head: sha(8) })])), ['ready']);
  });

  it('lets one ticket move on its own even when the PR has a second ticket', () => {
    const king = mockKing();
    const asDraft = [pull(7, { isDraft: true })];
    king.apply(plan(king, asDraft, [lead(7, { scopeId: 'brush' })]).actions);
    king.apply(plan(king, asDraft, [lead(7, { scopeId: 'history', distinctFrom: ['PEWORK-9001'] })]).actions);
    const ready = plan(king, [pull(7)], [lead(7, { scopeId: 'brush' })]);
    assert.deepEqual(
      ready.actions.map((action) => [action.note, action.code]),
      [['ready', 'PEWORK-9001']]
    );
  });

  it('ignores markers quoted in evidence, and never puts a ticket under a ticket of the same PR', () => {
    const king = mockKing();
    king.apply(plan(king, [pull(7)], [lead(7)]).actions);
    king.rows[1].evidence = `PR-Intake-Head: ${key(7)}@${sha(9)}`;
    assert.deepEqual(plan(king, [pull(7)], [lead(7)]).actions, []);
    const nested = plan(king, [pull(7)], [lead(7, { parentCode: 'PEWORK-9001' })]);
    assert.deepEqual([nested.actions, nested.held[0].reason], [[], 'parent-is-a-ticket-for-this-pr']);
  });

  it('leaves a finished ticket alone, and says when the two mains differ or the input is from the future', () => {
    const king = mockKing();
    king.apply(plan(king, [pull(7)], [lead(7)]).actions);
    Object.assign(king.rows[1], { state: 'Done', owner: OWNER });
    assert.deepEqual(plan(king, [pull(7, { isDraft: true })], []).actions, []);
    assert.deepEqual(plan(king, []).held, []);

    const differ = plan(mockKing(), [pull(7)], [lead(7)], { mirrorTip: 'c'.repeat(40) });
    assert.deepEqual([differ.status, differ.reasons, differ.actions], ['planned', ['main-tips-differ'], []]);
    const future = plan(mockKing(), [pull(7)], [lead(7)], { acquiredAt: new Date(NOW + 61_000).toISOString() });
    assert.deepEqual(future.reasons, ['snapshot-not-fresh']);
  });

  it('holds a ticket the picking query would hide, and refuses a PR number typed as text', () => {
    const king = mockKing();
    const held = plan(king, [pull(7)], [lead(7, { scope: 'Pan while you hold Space' })]);
    assert.deepEqual([held.actions, held.held[0].reason], [[], 'wording-would-hide-the-ticket']);
    assert.deepEqual(kinds(plan(king, [pull(7)], [lead(7, { scope: 'Keep held selections' })])), ['create']);
    assert.throws(() => plan(king, [pull(7)], [{ ...lead(7), number: '7' }]), /evidence number/);
    assert.throws(() => plan(king, [pull(7)], [lead(7, { scopeId: 'Not A Slug' })]), /scopeId/);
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

  it('reads every spelling of a PR number, and not ticket, run or date numbers', () => {
    const numbers = (text) => [...referencedPullRequests(text)].sort((a, b) => a - b);
    assert.deepEqual(
      numbers('PRs 39/\n40, PR #52 and PR-61 https://github.com/bohdanus/ph/pull/7'),
      [7, 39, 40, 52, 61]
    );
    assert.deepEqual(
      numbers('bohdanus/ph#8, Pull request #9, PR: 10, PR (#11) and PRs 12-15'),
      [8, 9, 10, 11, 12, 13, 14, 15]
    );
    assert.deepEqual(numbers('CI #740 PEWORK-1432 PE1432; PR57 - 2026-12-26, PR A 5'), [57]);
    assert.deepEqual(numbers('PRs 5, 6, and 7; PR **#8**; PR `#9`; PR no. 10'), [5, 6, 7, 8, 9, 10]);
  });

  // The loop runs these as printed, so each one is pinned whole.
  it('prints each write exactly, guarded and quoted', () => {
    const create = { kind: 'create', key: 'K', title: "t's", body: 'B' };
    assert.equal(
      handoffSql(create, AGENT),
      [
        "select pg_advisory_xact_lock(hashtextextended('king-work-item-create', 0));",
        'insert into work_items (title, body, state, created_by, lane)',
        `select 't''s', 'B', 'Proposed', '${AGENT}'::uuid, 'Orchestration / delivery'`,
        "where not exists (select 1 from work_items w where 'PR-Intake-Key: K' = any(string_to_array(coalesce(w.body, ''), E'\\n')))",
        'returning code;',
      ].join('\n')
    );
    for (const column of ['body', 'evidence']) {
      const note = { kind: 'note', column, code: PARENT, marker: "M'", text: "M'" };
      assert.equal(
        handoffSql(note, AGENT),
        [
          `update work_items set ${column} = coalesce(${column}, '') || E'\\n\\n' || 'M''', updated_at = now()`,
          `where code = 'PEWORK-1200' and not ('M''' = any(string_to_array(coalesce(${column}, ''), E'\\n')))`,
          'returning code;',
        ].join('\n')
      );
    }
    const route = { kind: 'route', code: PARENT, to: OWNER, dedupeKey: 'k', subject: 's', body: 'b' };
    assert.equal(
      handoffSql(route, AGENT),
      `select (post_message_once('k', '${AGENT}'::uuid, 'agent', '${OWNER}'::uuid, null, 'UPDATE', 's', 'b', 'PEWORK-1200', null, null)).code;`
    );
    assert.throws(() => handoffSql(create, "x'; drop table work_items; --"), /agent id/);
    assert.throws(() => handoffSql({ ...create, title: 'a\0b' }, AGENT), /text/);
    assert.throws(
      () => handoffSql({ kind: 'note', column: 'state', code: PARENT, marker: 'm', text: 't' }, AGENT),
      /column/
    );
  });

  it('prints the card query exactly, and refuses a bad parent code', () => {
    assert.deepEqual(handoffCardsSql().split('\n'), [
      "select json_build_object('cardTotal', count(*), 'cards', coalesce(json_agg(json_build_object(",
      "  'code', code, 'state', state, 'attempt', attempt, 'owner', owner_agent_id, 'text', text) order by id), '[]'::json))",
      "from (select id, code, state, attempt, owner_agent_id, concat_ws(E'\\n',",
      "    (select string_agg(m[1], E'\\n') from regexp_matches(whole, '(?:bohdanus/ph#|pull/)[0-9]{1,6}|\\m(?:PRs?|pull[\\s-]+requests?)[\\s:#([*.`-]*(?:no\\.?[\\s#]*)?[0-9]{1,6}(?:(?:[\\s*`]*(?:[/,+&](?:\\s*(?:and|or|&))?|and|or)|[-\u2013])[\\s#*`]*(?:PRs?)?[\\s#*`]*[0-9]{1,6})*', 'gi') m),",
      "    (select string_agg(line, E'\\n' order by n) from unnest(string_to_array(body, E'\\n'))",
      "       with ordinality u(line, n) where line like 'PR-Intake-%'),",
      "    (select string_agg(line, E'\\n') from unnest(string_to_array(coalesce(evidence, ''), E'\\n')) u(line)",
      "       where line like 'PR-Intake-Note: delivered %')) as text",
      "  from (select *, title || E'\\n' || body || E'\\n' || coalesce(evidence, '') as whole from work_items) w) c",
      "where text <> '';",
    ]);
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
