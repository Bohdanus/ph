import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { handoffSql, planPullRequestHandoff } from '../lib/king-pr-handoff.mjs';

// Defects of the PR ticket planner that are still open. Each test states the behaviour that is wanted and is marked
// as expected to fail: when the defect is fixed the test starts to fail, and its `.fails` is then removed.

const TIP = 'a'.repeat(40);
const NOW = Date.parse('2026-12-26T12:00:00Z');
const AGENT = '00000000-0000-4000-8000-0000000000d0';
const OWNER = '00000000-0000-4000-8000-000000000001';
const PARENT = 'PEWORK-1200';
const headOf = (n) => (0xabc000 + n).toString(16).padStart(40, 'c');

const pull = (n, extra = {}) => ({
  number: n,
  state: 'OPEN',
  isDraft: false,
  headRefOid: headOf(n),
  baseRefOid: TIP,
  baseRefName: 'main',
  updatedAt: '2026-12-26T11:00:00Z',
  author: { login: 'human' },
  headRepository: { name: 'ph' },
  headRepositoryOwner: { login: 'Bohdanus' },
  ...extra,
});
const lead = (n, head = headOf(n)) => ({
  number: n,
  observedHeadSha: head,
  kind: 'implementation',
  ancestry: {
    headSha: head,
    originTip: TIP,
    mirrorTip: TIP,
    origin: { token: head, commit: head, classification: 'on-branch-only', landedOn: [], checkedTip: TIP },
    mirror: { token: head, commit: head, classification: 'on-branch-only', landedOn: [], checkedTip: TIP },
  },
  lead: {
    headSha: head,
    parentCode: PARENT,
    scope: 'Keep the preview after cancel',
    scopeVerified: true,
    sourceVerified: true,
    ownershipVerified: true,
    overlap: 'none',
    scopeReceipt: 'PEMSG-1',
    ownershipReceipt: 'PEMSG-2',
    changedPaths: ['src/a.ts'],
  },
});
const parentCard = () => ({ code: PARENT, state: 'Review', attempt: 1, owner: null, text: '' });
const plan = (cards, pulls, evidence, now = NOW) =>
  planPullRequestHandoff(
    {
      acquiredAt: new Date(now).toISOString(),
      originTip: TIP,
      mirrorTip: TIP,
      pullRequestLimit: 200,
      pullRequests: pulls,
      cards,
      cardTotal: cards.length,
      evidence,
    },
    { now }
  );
const markerLines = (action) => action.body.split('\n').filter((line) => line.startsWith('PR-Intake-'));

describe('open defects of the PR ticket planner (review of PEWORK-1534)', () => {
  // The live trigger king_assign_code refuses an insert that names a code ("codes are assigned by the server; omit
  // the column"), so a create that lists one is refused whole. The fix is published only when the insert stops
  // naming it.
  it.fails('inserts a ticket without naming a code', () => {
    const made = plan([parentCard()], [pull(7)], [lead(7)]).actions[0];
    const sql = handoffSql(made, AGENT);
    const insert = /insert into work_items \(([^)]*)\)/.exec(sql);
    assert.ok(insert, 'an insert into work_items');
    assert.doesNotMatch(insert[1], /\bcode\b/);
  });

  // Two runs that read the same board at different times each plan a note whose marker carries their own stamp,
  // and the statement only refuses a marker line that is already there.
  it.fails('appends one note when two runs plan from the same board a few minutes apart', () => {
    const draft = plan([parentCard()], [pull(7, { isDraft: true })], [lead(7)]).actions[0];
    const ticket = {
      code: 'PEWORK-9001',
      state: 'Proposed',
      attempt: 0,
      owner: null,
      text: markerLines(draft).join('\n'),
    };
    const first = plan([parentCard(), ticket], [pull(7)], [lead(7)], NOW);
    const second = plan([parentCard(), ticket], [pull(7)], [lead(7)], NOW + 120_000);
    let body = draft.body;
    // The statement appends its text unless the body already holds the marker as a line.
    for (const action of [...first.actions, ...second.actions]) {
      if (action.kind !== 'note' || action.column !== 'body') continue;
      if (!body.split('\n').includes(action.marker)) body += '\n\n' + action.text;
    }
    assert.equal(body.split('\n').filter((line) => line.startsWith('PR-Intake-Note: ready ')).length, 1);
  });

  // The two regular expressions that read pull request numbers backtrack quadratically on a long run of separators
  // after a number, and every body line that starts with the planner's prefix reaches them whole.
  it.fails('reads a long marker line in time that does not grow with its square', () => {
    const text = 'PR-Intake-x: PR 1/' + '#'.repeat(40_000) + 'x';
    const card = { code: 'PEWORK-1300', state: 'Review', attempt: 1, owner: OWNER, text };
    const start = performance.now();
    plan([parentCard(), card], [pull(7)], [lead(7)]);
    assert.ok(performance.now() - start < 150, 'took ' + Math.round(performance.now() - start) + ' ms');
  });

  // A ticket is any card whose body has the key line, so a card that only quotes the marker lines (a pull request
  // description pasted into it, say) is written to and its owner is messaged.
  it.fails('leaves a card alone that only quotes the marker lines of a ticket', () => {
    const made = plan([parentCard()], [pull(7)], [lead(7)]).actions[0];
    const quoted = markerLines(made).join('\n').replace(headOf(7), headOf(1));
    const other = { code: 'PEWORK-1300', state: 'In progress', attempt: 1, owner: OWNER, text: quoted };
    const result = plan([parentCard(), other], [pull(7)], [lead(7)]);
    assert.deepEqual(
      result.actions.filter((action) => action.code === 'PEWORK-1300'),
      []
    );
  });
});
