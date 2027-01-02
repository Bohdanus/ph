import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';
import { classifyOpenPullRequests } from '../lib/king-pr-intake.mjs';
import {
  handoffCardsSql,
  handoffSql,
  planPullRequestHandoff,
  referencedPullRequests,
} from '../lib/king-pr-handoff.mjs';
import { USAGE, run } from '../king-pr-intake.mjs';

// An independent review of the PR ticket planner: the printed SQL is read back with a tokenizer written here (it
// shares nothing with the planner), the guards are applied by a small interpreter of the printed text, and the
// schema facts are those of the live King catalog (read-only catalog queries, 26-28 Dec 2026).

const TIP = 'a'.repeat(40);
const NOW = Date.parse('2026-12-26T12:00:00Z');
const AGENT = '00000000-0000-4000-8000-0000000000d0';
const OWNER = '00000000-0000-4000-8000-000000000001';
const PARENT = 'PEWORK-1200';
const headOf = (n) => (0xabc000 + n).toString(16).padStart(40, 'c');
const keyOf = (n, scope, parent = PARENT) => `bohdanus/ph#${n}:${parent}${scope ? '/' + scope : ''}`;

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
const absent = (c) => ({ token: c, commit: c, classification: 'on-branch-only', landedOn: [], checkedTip: TIP });
const contained = (c) => ({ token: c, commit: c, classification: 'landed', landedOn: [TIP] });
const pair = (c, result) => ({ headSha: c, originTip: TIP, mirrorTip: TIP, origin: result(c), mirror: result(c) });
const lead = (n, { head = headOf(n), parent = PARENT, ...extra } = {}) => ({
  number: n,
  observedHeadSha: head,
  kind: 'implementation',
  ancestry: pair(head, absent),
  lead: {
    headSha: head,
    parentCode: parent,
    scope: 'Keep the preview after cancel',
    scopeVerified: true,
    sourceVerified: true,
    ownershipVerified: true,
    overlap: 'none',
    scopeReceipt: 'PEMSG-1',
    ownershipReceipt: 'PEMSG-2',
    changedPaths: ['src/a.ts'],
    ...extra,
  },
});
const delivered = (n, scope, extra = {}) => ({
  ...lead(n, scope ? { scopeId: scope } : {}),
  delivery: {
    key: keyOf(n, scope),
    headSha: headOf(n),
    commitSha: headOf(n),
    kind: 'delivered',
    scopeVerified: true,
    pairedVerified: true,
    scopeReceipt: 's',
    reviewReceipt: 'r',
    ciReceipt: 'c',
    ancestry: pair(headOf(n), contained),
    ...extra,
  },
});
const parentCard = (extra = {}) => ({ code: PARENT, state: 'Review', attempt: 1, owner: null, text: '', ...extra });
const input = (cards, pulls, evidence, extra = {}) => ({
  acquiredAt: new Date(NOW).toISOString(),
  originTip: TIP,
  mirrorTip: TIP,
  pullRequestLimit: 200,
  pullRequests: pulls,
  cards,
  cardTotal: cards.length,
  evidence,
  ...extra,
});
const plan = (cards, pulls, evidence, extra = {}, now = NOW) =>
  planPullRequestHandoff(input(cards, pulls, evidence, extra), { now });
/** The marker lines a created ticket carries, as a card query would hand them back. */
const markerText = (action) =>
  action.body
    .split('\n')
    .filter((line) => line.startsWith('PR-Intake-'))
    .join('\n');
const ticketCard = (action, extra = {}) => ({
  code: 'PEWORK-9001',
  state: 'Proposed',
  attempt: 0,
  owner: null,
  text: markerText(action),
  ...extra,
});

// ---- A tokenizer for the statements the planner prints. It knows ordinary and E strings, words, numbers and a few
// operators, and it reports anything that would let text change the statement: comments, dollar quotes, quoted
// identifiers, unterminated strings and characters it does not know.
function tokenize(sql) {
  const tokens = [];
  const errors = [];
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const rest = sql.slice(i);
    if (/\s/.test(c)) {
      i += 1;
    } else if (rest.startsWith('--') || rest.startsWith('/*')) {
      errors.push('comment');
      i += 2;
    } else if (/^\$[A-Za-z_]*\$/.test(rest)) {
      errors.push('dollar quote');
      i += 1;
    } else if (c === '"') {
      errors.push('quoted identifier');
      i += 1;
    } else if (c === "'" || ((c === 'E' || c === 'e') && sql[i + 1] === "'")) {
      const escaped = c !== "'";
      let j = i + (escaped ? 2 : 1);
      let value = '';
      let closed = false;
      while (j < sql.length) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            value += "'";
            j += 2;
          } else {
            closed = true;
            j += 1;
            break;
          }
        } else if (escaped && sql[j] === '\\') {
          value += { n: '\n', t: '\t', r: '\r' }[sql[j + 1]] ?? sql[j + 1];
          j += 2;
        } else {
          value += sql[j];
          j += 1;
        }
      }
      if (!closed) errors.push('unterminated string');
      tokens.push({ type: escaped ? 'estring' : 'string', value });
      i = j;
    } else if (/^[A-Za-z_][A-Za-z0-9_.]*/.test(rest)) {
      const word = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(rest)[0];
      tokens.push({ type: 'word', value: word.toLowerCase() });
      i += word.length;
    } else if (/^[0-9]+/.test(rest)) {
      const number = /^[0-9]+/.exec(rest)[0];
      tokens.push({ type: 'number', value: number });
      i += number.length;
    } else if (/^(::|\|\||[(),;=*.[\]<>+/%^-])/.test(rest)) {
      const op = /^(::|\|\||[(),;=*.[\]<>+/%^-])/.exec(rest)[0];
      tokens.push({ type: 'op', value: op });
      i += op.length;
    } else {
      errors.push('unknown character ' + JSON.stringify(c));
      i += 1;
    }
  }
  return { tokens, errors };
}
const strings = (tokens) => tokens.filter((t) => t.type === 'string').map((t) => t.value);
const statements = (tokens) => {
  const out = [[]];
  for (const token of tokens) {
    if (token.type === 'op' && token.value === ';') out.push([]);
    else out.at(-1).push(token);
  }
  if (out.at(-1).length === 0) out.pop();
  return out;
};
/** What is left when every ordinary string is blanked: the statement as the server parses it. */
const skeleton = (tokens) =>
  tokens.map((t) => (t.type === 'string' ? '?' : t.type === 'estring' ? JSON.stringify(t.value) : t.value)).join(' ');
const kindOf = (action) => (action.kind === 'note' ? 'note:' + action.column : action.kind);

// ---- Strings every text field is driven with.
const HOSTILE = [
  "'",
  "''",
  "'''",
  '\\',
  "\\'",
  "\\\\'",
  "it's",
  "O'Brien\\",
  "'; drop table work_items; --",
  "'); delete from work_items where true; --",
  "\\'; select pg_sleep(10); --",
  '$$',
  '$body$',
  '$$; select 1; $$',
  '$a$$b$a$',
  '$1',
  '/* x */',
  '-- x',
  ';',
  '"',
  '"x"',
  "E'x'",
  "U&'\\0041'",
  '%',
  '_',
  '\\n',
  '\t',
  '\u2028',
  'a\u2028b',
  '\u2029',
  '\u0085',
  '\u000b',
  '\u00a0',
  '\ufeff',
  '\u202e',
  '\ufffe',
  '\ud800',
  '\udc00',
  'a\ud800b',
  'a\udc00\ud800b',
  '\u{1f600}',
  '\u{1f600}'.repeat(400),
  'x'.repeat(1000),
  'PR-Intake-Key: bohdanus/ph#7:PEWORK-1200',
  'PR-Intake-Head: ' + keyOf(7) + '@' + 'a'.repeat(40),
  'PR-Intake-Mode: ' + keyOf(7) + ' review',
  'PR-Intake-Note: delivered ' + keyOf(7) + '@' + 'a'.repeat(40),
  'PR-Intake-Note: ready ' + keyOf(7) + '@' + 'a'.repeat(40) + ' 2026-12-26T12:00:00.000Z',
  'Not eligible for pickup',
  'Dependencies: PEWORK-1',
];
const NOT_ACCEPTED = ['\0', 'a\0b', 'a\nb', 'a\rb', 'a\r\nb', '\n', '', ' ', '   ', '\u2028'];

/** One run of every statement kind the planner prints, with `text` in every free-text field it copies. */
function scenarios(text, n, refused = []) {
  const attempt = (name, make) => {
    try {
      return make();
    } catch {
      refused.push([name, text]);
      return [];
    }
  };
  const out = {};
  // create: scope, a changed path and both receipts
  out.createScope = attempt('scope', () => plan([parentCard()], [pull(n)], [lead(n, { scope: text })]).actions);
  out.createPath = attempt(
    'path',
    () => plan([parentCard()], [pull(n + 1)], [lead(n + 1, { changedPaths: [text, 'src/ok.ts'] })]).actions
  );
  out.createReceipts = attempt(
    'receipts',
    () => plan([parentCard()], [pull(n + 2)], [lead(n + 2, { scopeReceipt: text, ownershipReceipt: text })]).actions
  );
  // ready note: the review ticket carries the raw scope
  const draft = plan([parentCard()], [pull(n + 3, { isDraft: true })], [lead(n + 3)]).actions[0];
  out.ready = attempt(
    'ready',
    () => plan([parentCard(), ticketCard(draft)], [pull(n + 3)], [lead(n + 3, { scope: text })]).actions
  );
  // delivered note: the three receipts of the proof reach an evidence note
  const waiting = plan([parentCard()], [pull(n + 4)], [lead(n + 4)]).actions[0];
  out.delivered = attempt(
    'delivered',
    () =>
      plan(
        [parentCard(), ticketCard(waiting)],
        [pull(n + 4)],
        [delivered(n + 4, null, { scopeReceipt: text, reviewReceipt: text, ciReceipt: text })]
      ).actions
  );
  return out;
}
const baseline = scenarios('Keep the preview after cancel', 5000);
// head note and message to the owner of a claimed ticket
const claimed = plan([parentCard()], [pull(5100)], [lead(5100)]).actions[0];
baseline.route = plan(
  [parentCard(), ticketCard(claimed, { state: 'Claimed', owner: OWNER, attempt: 1 })],
  [pull(5100, { headRefOid: headOf(5101) })],
  [lead(5100, { head: headOf(5101) })]
).actions;

describe('PR handoff SQL against hostile text (independent review of PEWORK-1534)', () => {
  it('has a baseline that covers every statement kind the planner prints', () => {
    assert.deepEqual(
      [...new Set(Object.values(baseline).flat().map(kindOf))].sort(),
      ['create', 'note:body', 'note:evidence', 'route'].sort()
    );
    for (const [name, actions] of Object.entries(baseline)) assert.ok(actions.length > 0, name);
  });

  it('prints the same statements whatever the text says: no comment, dollar quote or early end of a string', () => {
    const shapeOf = new Map();
    for (const actions of Object.values(baseline))
      for (const action of actions) {
        const { tokens, errors } = tokenize(handoffSql(action, AGENT));
        assert.deepEqual(errors, [], kindOf(action));
        shapeOf.set(kindOf(action), {
          count: statements(tokens).length,
          skeleton: skeleton(tokens),
          strings: strings(tokens).length,
        });
      }
    let planned = 0;
    const refused = [];
    for (const [index, text] of HOSTILE.entries()) {
      const found = scenarios(text, 10_000 + index * 10, refused);
      for (const [name, actions] of Object.entries(found)) {
        for (const action of actions) {
          planned += 1;
          const sql = handoffSql(action, AGENT);
          const { tokens, errors } = tokenize(sql);
          const label = `${name} ${JSON.stringify(text.slice(0, 30))}`;
          assert.deepEqual(errors, [], label);
          const want = shapeOf.get(kindOf(action));
          assert.equal(statements(tokens).length, want.count, label);
          assert.equal(skeleton(tokens), want.skeleton, label);
          assert.equal(strings(tokens).length, want.strings, label);
          // The text comes back out of the quoting byte for byte.
          const literals = strings(tokens);
          const given =
            action.kind === 'create'
              ? [action.title, action.body, 'PR-Intake-Key: ' + action.key]
              : action.kind === 'note'
                ? [action.text, action.code, action.marker]
                : [action.dedupeKey, action.subject, action.body, action.to, action.code];
          for (const value of given)
            assert.ok(literals.includes(value), label + ' lost ' + JSON.stringify(value.slice(0, 40)));
        }
      }
    }
    assert.ok(planned > 150, 'too few statements were driven: ' + planned);
    // Only a blank, or a text longer than the classifier allows a scope or path, is refused before any SQL exists.
    for (const [name, text] of refused)
      assert.ok(text.trim() === '' || text.length > 512, name + ' ' + JSON.stringify(text.slice(0, 20)));
  });

  it('refuses a NUL, a line break and a blank in every free-text field instead of printing it', () => {
    for (const text of NOT_ACCEPTED) {
      for (const field of ['scope', 'path']) {
        const evidence = lead(7, field === 'path' ? { changedPaths: [text] } : { scope: text });
        assert.throws(() => plan([parentCard()], [pull(7)], [evidence]), /Invalid/, `${field} ${JSON.stringify(text)}`);
      }
      // A receipt that is not one line of text leaves the lead unproved: nothing is offered, nothing is printed.
      for (const field of ['scopeReceipt', 'ownershipReceipt']) {
        const result = plan([parentCard()], [pull(7)], [lead(7, { [field]: text })]);
        assert.deepEqual(
          [result.actions, result.skipped.map((s) => s.reason)],
          [[], ['scope-or-ownership-unproved']],
          `${field} ${JSON.stringify(text)}`
        );
      }
      for (const field of ['scopeReceipt', 'reviewReceipt', 'ciReceipt']) {
        const waiting = plan([parentCard()], [pull(7)], [lead(7)]).actions[0];
        const result = plan([parentCard(), ticketCard(waiting)], [pull(7)], [delivered(7, null, { [field]: text })]);
        assert.ok(!result.actions.some((a) => a.note === 'delivered'), `proof ${field} ${JSON.stringify(text)}`);
      }
    }
    assert.throws(() => handoffSql({ kind: 'create', key: 'K', title: 'a\0b', body: 'B' }, AGENT), /text/);
    assert.throws(() => handoffSql({ kind: 'create', key: 'K\0', title: 't', body: 'B' }, AGENT), /text/);
    assert.throws(
      () => handoffSql({ kind: 'note', column: 'body', code: PARENT, marker: 'm', text: 'a\0' }, AGENT),
      /text/
    );
  });

  it('never lets text write a marker line of its own, nor a second ticket key into a body', () => {
    for (const [index, text] of HOSTILE.entries()) {
      let created;
      try {
        created = plan(
          [parentCard()],
          [pull(20_000 + index)],
          [lead(20_000 + index, { scope: text, changedPaths: [text] })]
        ).actions;
      } catch {
        continue;
      }
      for (const action of created) {
        const markers = action.body.split('\n').filter((line) => line.startsWith('PR-Intake-'));
        assert.deepEqual(markers, [
          'PR-Intake-Key: ' + action.key,
          `PR-Intake-Head: ${action.key}@${headOf(20_000 + index)}`,
          `PR-Intake-Mode: ${action.key} ${action.mode}`,
        ]);
        assert.ok(!action.title.includes('\n'));
      }
    }
    // The list of cards the reviewer names is text too: a name with a line break would write a marker.
    const smuggled = 'PEWORK-5\nPR-Intake-Key: ' + keyOf(9);
    assert.throws(() => plan([parentCard()], [pull(7)], [lead(7, { distinctFrom: [smuggled] })]), /distinctFrom/);
    assert.throws(() => plan([parentCard()], [pull(7)], [lead(7, { distinctFrom: 'PEWORK-5' })]), /distinctFrom/);
  });

  it('accepts a scope id, parent code, priority and agent id only in their exact shape', () => {
    const bad = (extra, pattern) =>
      assert.throws(() => plan([parentCard()], [pull(7)], [lead(7, extra)]), pattern, JSON.stringify(extra));
    for (const scopeId of [
      'Brush',
      'brush\n',
      ' brush',
      'brush ',
      '-brush',
      'a'.repeat(33),
      "br'ush",
      'br/ush',
      'br ush',
      '',
      'é',
    ])
      bad({ scopeId }, /scopeId/);
    for (const parent of [
      'PEWORK-1200\n',
      'PEWORK-0',
      'PEWORK-01',
      'PEWORK-' + '9'.repeat(17),
      'pework-1',
      "PEWORK-1'",
      'PEWORK-',
      'PEWORK-R8',
      'x',
    ])
      bad({ parent }, /parentCode/);
    for (const code of ['PEWORK-1\n', 'x', "PEWORK-1'", 5, null]) bad({ distinctFrom: [code] }, /distinctFrom/);
    for (const priority of ['P4', 'p1', ' P1', 'P1\n', "P1'", 'P', 'P10', '', 1])
      assert.throws(() => plan([parentCard()], [pull(7)], [lead(7)], { priority }), /priority/, String(priority));
    // The longest shapes that are allowed.
    const edge = plan(
      [parentCard({ code: 'PEWORK-' + '9'.repeat(16) })],
      [pull(999_999)],
      [lead(999_999, { parent: 'PEWORK-' + '9'.repeat(16), scopeId: 'a'.repeat(32) })]
    );
    assert.equal(edge.actions[0].key, keyOf(999_999, 'a'.repeat(32), 'PEWORK-' + '9'.repeat(16)));
    assert.equal(
      plan([parentCard({ code: 'PEWORK-R7' })], [pull(7)], [lead(7, { parent: 'PEWORK-R7' })]).actions.length,
      1
    );
    for (const priority of ['P0', 'P1', 'P2', 'P3'])
      assert.match(
        plan([parentCard()], [pull(7)], [lead(7)], { priority }).actions[0].body,
        new RegExp('^' + priority + ' \\| ')
      );
    for (const agent of [
      "x'; drop table work_items; --",
      AGENT + '\n',
      AGENT.slice(1),
      AGENT + "'",
      '',
      null,
      undefined,
      5,
    ])
      assert.throws(() => handoffSql(baseline.createScope[0], agent), /agent id/, String(agent));
    assert.ok(handoffSql(baseline.createScope[0], AGENT.toUpperCase()));
  });

  it('refuses a PR number that is not a positive safe integer, in the list and in the evidence', () => {
    for (const bad of ['7', 7.5, 0, -1, NaN, Infinity, 1e21, null, undefined, [7]])
      assert.throws(() => plan([parentCard()], [pull(bad)], [lead(7)]), /Invalid/, 'pull ' + String(bad));
    for (const bad of ['7', 7.5, 0, -1, NaN, 1e21, null, undefined])
      assert.throws(
        () => plan([parentCard()], [pull(7)], [{ ...lead(7), number: bad }]),
        /evidence number/,
        'evidence ' + String(bad)
      );
    // 7.0 is the same number in JSON, so it is the same PR.
    assert.equal(plan([parentCard()], [pull(JSON.parse('7.0'))], [lead(7)]).actions.length, 1);
  });
});

describe('PR handoff refuses a stale or incomplete acquisition (independent review of PEWORK-1534)', () => {
  const ok = () => plan([parentCard()], [pull(7)], [lead(7)]);
  const unknown = (result, reasons) =>
    assert.deepEqual(
      [result.status, result.reasons, result.actions, result.held, result.skipped],
      ['unknown', reasons, [], [], []]
    );

  it('plans the same input when every check passes', () => {
    assert.deepEqual([ok().status, ok().reasons, ok().actions.length], ['planned', [], 1]);
  });

  it('names a possibly truncated pull request list, at its exact edge', () => {
    const one = [pull(7)];
    assert.equal(plan([parentCard()], one, [lead(7)], { pullRequestLimit: 2 }).status, 'planned');
    unknown(plan([parentCard()], one, [lead(7)], { pullRequestLimit: 1 }), ['pull-request-list-may-be-truncated']);
    unknown(plan([parentCard()], [], [], { pullRequestLimit: 0 }), ['pull-request-list-may-be-truncated']);
    for (const limit of [200.5, '200', null, undefined, NaN, Infinity, -1])
      unknown(plan([parentCard()], one, [lead(7)], { pullRequestLimit: limit }), [
        'pull-request-list-may-be-truncated',
      ]);
  });

  it('names an incomplete card list, whichever way the total is wrong', () => {
    for (const total of [0, 2, 5, '1', null, undefined, 1.5])
      unknown(plan([parentCard()], [pull(7)], [lead(7)], { cardTotal: total }), ['card-list-incomplete']);
    assert.equal(plan([parentCard()], [pull(7)], [lead(7)], { cardTotal: 1 }).status, 'planned');
  });

  it('names a snapshot that is too old or from the future, at the exact millisecond', () => {
    const at = (ms) => ({ acquiredAt: new Date(NOW + ms).toISOString() });
    const minute = 60_000;
    assert.equal(plan([parentCard()], [pull(7)], [lead(7)], at(-30 * minute)).status, 'planned');
    unknown(plan([parentCard()], [pull(7)], [lead(7)], at(-30 * minute - 1)), ['snapshot-not-fresh']);
    assert.equal(plan([parentCard()], [pull(7)], [lead(7)], at(-29 * minute - 30_000)).status, 'planned');
    assert.equal(plan([parentCard()], [pull(7)], [lead(7)], at(60_000)).status, 'planned');
    unknown(plan([parentCard()], [pull(7)], [lead(7)], at(60_001)), ['snapshot-not-fresh']);
    for (const value of ['garbage', '', null, undefined, 'Infinity', '2026-13-45T00:00:00Z'])
      unknown(plan([parentCard()], [pull(7)], [lead(7)], { acquiredAt: value }), ['snapshot-not-fresh']);
  });

  it('names a missing origin or mirror tip, each on its own', () => {
    for (const field of ['originTip', 'mirrorTip'])
      for (const value of [null, '', undefined])
        unknown(plan([parentCard()], [pull(7)], [lead(7)], { [field]: value }), ['main-tip-unavailable']);
  });

  it('lists every failed check together, in a fixed order, and plans nothing', () => {
    const result = plan([parentCard()], [pull(7)], [lead(7)], {
      pullRequestLimit: 1,
      cardTotal: 9,
      acquiredAt: 'garbage',
      originTip: null,
    });
    unknown(result, [
      'pull-request-list-may-be-truncated',
      'card-list-incomplete',
      'snapshot-not-fresh',
      'main-tip-unavailable',
    ]);
  });

  it('stops at two different records of one pull request, and at a repeated card or evidence row', () => {
    const conflicting = plan([parentCard()], [pull(7), pull(7, { headRefOid: headOf(9) })], [lead(7)]);
    unknown(conflicting, ['conflicting-pull-request-records']);
    assert.equal(plan([parentCard()], [pull(7), pull(7)], [lead(7)]).status, 'planned');
    assert.throws(() => plan([parentCard(), parentCard()], [pull(7)], [lead(7)]), /duplicate code/);
    assert.throws(() => plan([parentCard()], [pull(7)], [lead(7), lead(7)]), /one row per pull request/);
  });

  it('plans only open pull requests, and says so when the two mains differ', () => {
    assert.throws(() => plan([parentCard()], [pull(7, { state: 'MERGED' })], [lead(7)]), /open pull request/);
    assert.throws(() => plan([parentCard()], [pull(7, { state: 'CLOSED' })], [lead(7)]), /open pull request/);
    const differ = plan([parentCard()], [pull(7)], [lead(7)], { mirrorTip: 'c'.repeat(40) });
    assert.deepEqual([differ.status, differ.reasons, differ.actions], ['planned', ['main-tips-differ'], []]);
  });
});

// ---- The planner's SQL, read the way the server reads it.
const WORK_ITEM_COLUMNS = new Set([
  'id',
  'code',
  'title',
  'body',
  'state',
  'owner_agent_id',
  'claimed_until',
  'created_by',
  'source',
  'legacy_notion_id',
  'created_at',
  'updated_at',
  'search',
  'lane',
  'attempt',
  'dependencies',
  'evidence',
  'last_owner_response',
  'status_requested_at',
  'legacy_url',
]);
const UNSET_AT_CREATE = [
  'owner_agent_id',
  'claimed_until',
  'attempt',
  'evidence',
  'dependencies',
  'source',
  'legacy_notion_id',
  'id',
];
const MESSAGE_KINDS = ['UPDATE', 'REQUEST', 'BLOCKER', 'PROPOSAL', 'HANDOFF', 'DISCOVERY'];

/** The text of the arguments of the first call after `name (`, split at the top level. */
function callArguments(tokens, name) {
  const at = tokens.findIndex((t) => t.type === 'word' && t.value === name);
  assert.ok(at >= 0, name);
  assert.equal(tokens[at + 1].value, '(');
  const args = [[]];
  let depth = 0;
  for (let i = at + 2; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'op' && token.value === '(') depth += 1;
    if (token.type === 'op' && token.value === ')') {
      if (depth === 0) break;
      depth -= 1;
    }
    if (depth === 0 && token.type === 'op' && token.value === ',') args.push([]);
    else args.at(-1).push(token);
  }
  return args;
}

describe('PR handoff SQL against the King schema (independent review of PEWORK-1534)', () => {
  const create = baseline.createScope[0];
  const noteBody = baseline.ready[0];
  const noteEvidence = baseline.delivered[0];
  const route = baseline.route[0];

  it('creates a Proposed, unowned, unclaimed card and names only columns that exist', () => {
    const { tokens } = tokenize(handoffSql(create, AGENT));
    const [lock, insert] = statements(tokens);
    assert.deepEqual(
      lock.slice(0, 2).map((t) => t.value),
      ['select', 'pg_advisory_xact_lock']
    );
    assert.deepEqual(
      insert.slice(0, 3).map((t) => t.value),
      ['insert', 'into', 'work_items']
    );
    const columns = callArguments(insert.slice(2), 'work_items').map((part) => part.map((t) => t.value).join(''));
    for (const column of columns) assert.ok(WORK_ITEM_COLUMNS.has(column), 'no such column ' + column);
    for (const column of UNSET_AT_CREATE)
      assert.ok(!columns.includes(column), 'creation must leave ' + column + ' to its default');
    for (const required of ['title', 'body', 'state', 'created_by']) assert.ok(columns.includes(required), required);
    assert.ok(strings(tokens).includes('Proposed'));
    const words = insert.filter((t) => t.type === 'word').map((t) => t.value);
    assert.ok(words.includes('not') && words.includes('exists'), 'the insert must be guarded by a duplicate check');
    assert.deepEqual(
      insert.slice(-2).map((t) => t.value),
      ['returning', 'code']
    );
  });

  // The live trigger king_assign_code refuses an insert that names a code ("codes are assigned by the server; omit the
  // column"), so a create that lists one is refused whole. This reads the column list of the printed insert with a
  // plain pattern, apart from the tokenizer above and from the exact-text test of the planner's own suite, so a change
  // to either reader cannot hide a code column. It was written as an expected failure while the planner named a code.
  it('inserts a ticket without naming a code', () => {
    const made = plan([parentCard()], [pull(7)], [lead(7)]).actions[0];
    assert.equal(made.kind, 'create');
    const insert = /insert into work_items \(([^)]*)\)/.exec(handoffSql(made, AGENT));
    assert.ok(insert, 'an insert into work_items');
    assert.doesNotMatch(insert[1], /\bcode\b/);
  });

  it('takes the transaction lock first, in one text with the insert, so a split call cannot lose it', () => {
    const sql = handoffSql(create, AGENT);
    const { tokens } = tokenize(sql);
    assert.equal(statements(tokens).length, 2);
    assert.equal(strings(tokens)[0], 'king-work-item-create');
    assert.match(sql, /^select pg_advisory_xact_lock\(/);
    assert.doesNotMatch(sql, /pg_advisory_lock\(|pg_try_advisory/);
  });

  it('appends to body or evidence only, touches no other column, and guards on the exact line', () => {
    for (const [action, column] of [
      [noteBody, 'body'],
      [noteEvidence, 'evidence'],
    ]) {
      const { tokens } = tokenize(handoffSql(action, AGENT));
      const [statement] = statements(tokens);
      const set = statement.findIndex((t) => t.value === 'set');
      const where = statement.findIndex((t) => t.value === 'where');
      const targets = statement
        .slice(set + 1, where)
        .map((t, i, all) => (t.type === 'word' && all[i + 1]?.value === '=' ? t.value : null))
        .filter(Boolean);
      assert.deepEqual(targets, [column, 'updated_at']);
      for (const forbidden of [
        'state',
        'owner_agent_id',
        'attempt',
        'claimed_until',
        'code',
        'title',
        'dependencies',
        'lane',
      ])
        assert.ok(!targets.includes(forbidden));
      assert.equal(statement.at(-1).value, 'code');
      // The line it will not repeat is the marker, and it is looked for in the column it writes.
      const guard = statement.findIndex(
        (t, i) => t.type === 'string' && statement[i + 1]?.value === '=' && statement[i + 2]?.value === 'any'
      );
      assert.equal(statement[guard].value, action.marker);
      assert.ok(statement.slice(guard).some((t) => t.type === 'word' && t.value === column));
      assert.ok(action.text.startsWith(action.marker));
    }
  });

  it('posts one UPDATE to an agent, with a dedupe key and a subject the messages table accepts', () => {
    const { tokens } = tokenize(handoffSql(route, AGENT));
    const args = callArguments(tokens, 'post_message_once');
    assert.equal(args.length, 11);
    const value = (i) => args[i].map((t) => t.value).join('');
    assert.equal(value(2), 'agent');
    assert.equal(args[3][0].value, OWNER);
    assert.equal(value(4), 'null');
    assert.ok(MESSAGE_KINDS.includes(value(5)));
    assert.equal(value(8), route.code);
    assert.equal(value(9) + value(10), 'nullnull');
    assert.ok(args[1].some((t) => t.value === 'uuid') && args[3].some((t) => t.value === 'uuid'));
  });

  it('keeps titles, subjects and dedupe keys inside the limits of the table, at the longest inputs', () => {
    const parent = 'PEWORK-' + '9'.repeat(16);
    const scopeId = 'a'.repeat(32);
    const made = plan(
      [parentCard({ code: parent })],
      [pull(999_999)],
      [lead(999_999, { parent, scopeId, scope: '\u{1f600}'.repeat(500) })]
    );
    const title = made.actions[0].title;
    assert.ok(Array.from(title).length >= 1 && Array.from(title).length <= 300);
    assert.ok(Array.from(title).length <= 120);
    // A claimed ticket whose PR moves, then goes back to draft, under the longest key.
    const key = keyOf(999_999, scopeId, parent);
    const body = made.actions[0].body;
    const card = {
      code: 'PEWORK-9001',
      state: 'Claimed',
      attempt: 1,
      owner: OWNER,
      text: body
        .split('\n')
        .filter((l) => l.startsWith('PR-Intake-'))
        .join('\n'),
    };
    const moved = plan(
      [parentCard({ code: parent }), card],
      [pull(999_999, { headRefOid: headOf(1), isDraft: true })],
      [lead(999_999, { parent, scopeId, head: headOf(1) })]
    );
    const messages = moved.actions.filter((a) => a.kind === 'route');
    assert.ok(messages.length >= 1);
    for (const message of messages) {
      assert.ok(message.dedupeKey.length >= 8 && message.dedupeKey.length <= 200, message.dedupeKey.length);
      assert.ok(message.subject.length >= 1 && message.subject.length <= 300);
      assert.ok(message.dedupeKey.includes(key));
    }
  });
});

// ---- Applying the printed statements twice, with the second acquisition read back from what the first one wrote.
function king(initial) {
  const rows = initial.map((row) => ({ title: '', body: '', evidence: '', attempt: 1, owner: null, ...row }));
  const messages = new Set();
  let next = 9000;
  const lines = (value) => (value ?? '').split('\n');
  const guardLiteral = (statement) => {
    const at = statement.findIndex(
      (t, i) => t.type === 'string' && statement[i + 1]?.value === '=' && statement[i + 2]?.value === 'any'
    );
    return at < 0 ? null : statement[at].value;
  };
  return {
    rows,
    messages,
    /** The card query hands back the title, the body's marker lines and the delivered notes of the evidence. */
    cards() {
      return rows.map((row) => ({
        code: row.code,
        state: row.state,
        attempt: row.attempt,
        owner: row.owner,
        text: [
          // What the query's pattern reads out of the title, body and evidence: a line per pull request named.
          ...[...referencedPullRequests([row.title, row.body, row.evidence].join('\n'))].map((n) => 'PR' + n),
          ...lines(row.body).filter((line) => line.startsWith('PR-Intake-')),
          ...lines(row.evidence).filter((line) => line.startsWith('PR-Intake-Note: delivered ')),
        ].join('\n'),
      }));
    },
    apply(actions) {
      let changed = 0;
      for (const action of actions) {
        const { tokens, errors } = tokenize(handoffSql(action, AGENT));
        assert.deepEqual(errors, []);
        for (const statement of statements(tokens)) {
          const head = statement[0].value;
          if (head === 'select' && statement[1].value === 'pg_advisory_xact_lock') continue;
          if (head === 'insert') {
            const key = guardLiteral(statement);
            assert.equal(key, 'PR-Intake-Key: ' + action.key);
            if (rows.some((row) => lines(row.body).includes(key))) continue;
            rows.push({
              code: 'PEWORK-' + ++next,
              title: action.title,
              body: action.body,
              evidence: '',
              state: 'Proposed',
              owner: null,
              attempt: 0,
            });
            changed += 1;
          } else if (head === 'update') {
            const column = statement[3].value;
            const code = statement.find(
              (t, i) => t.type === 'string' && statement[i - 1]?.value === '=' && statement[i - 2]?.value === 'code'
            ).value;
            const row = rows.find((r) => r.code === code);
            assert.ok(row, code);
            const marker = guardLiteral(statement);
            if (lines(row[column]).includes(marker)) continue;
            row[column] = (row[column] ?? '') + '\n\n' + action.text;
            changed += 1;
          } else {
            const dedupe = statement.find((t) => t.type === 'string').value;
            if (messages.has(dedupe)) continue;
            messages.add(dedupe);
            changed += 1;
          }
        }
      }
      return changed;
    },
  };
}
const replan = (board, pulls, evidence, now = NOW) =>
  planPullRequestHandoff(
    {
      acquiredAt: new Date(now).toISOString(),
      originTip: TIP,
      mirrorTip: TIP,
      pullRequestLimit: 200,
      pullRequests: pulls,
      cards: board.cards(),
      cardTotal: board.rows.length,
      evidence,
    },
    { now }
  );

describe('PR handoff statements are safe to send again (independent review of PEWORK-1534)', () => {
  const start = () => king([{ code: PARENT, state: 'Review', owner: OWNER, body: 'Parent.' }]);
  const states = (board) => board.rows.map((r) => [r.code, r.state, r.owner, r.attempt]);

  it('creates one ticket; the same text sent again, or planned again after its effects, adds nothing', () => {
    const board = start();
    const first = replan(board, [pull(7)], [lead(7)]);
    assert.equal(first.actions.length, 1);
    assert.equal(board.apply(first.actions), 1);
    assert.equal(board.apply(first.actions), 0);
    const second = replan(board, [pull(7)], [lead(7)]);
    assert.deepEqual([second.actions, second.skipped.map((s) => s.disposition)], [[], ['ticket-exists']]);
    assert.equal(board.rows.length, 2);
    assert.deepEqual([board.rows[1].state, board.rows[1].owner, board.rows[1].evidence], ['Proposed', null, '']);
  });

  it('notes a moved head once, tells the owner once, and changes neither claim nor state', () => {
    const board = start();
    board.apply(replan(board, [pull(7)], [lead(7)]).actions);
    Object.assign(board.rows[1], { state: 'Claimed', owner: OWNER, attempt: 1 });
    const before = states(board);
    const moved = [pull(7, { headRefOid: headOf(8) })];
    const evidence = [lead(7, { head: headOf(8) })];
    const first = replan(board, moved, evidence);
    // A second runner read the same board before the first one wrote.
    const second = replan(board, moved, evidence);
    assert.deepEqual(
      first.actions.map((a) => a.kind),
      ['route', 'note']
    );
    assert.equal(board.apply(first.actions), 2);
    // The reply was lost and the same two statements are sent again, or the second runner's copy arrives.
    assert.equal(board.apply(first.actions), 0);
    assert.equal(board.apply(second.actions), 0);
    assert.deepEqual(replan(board, moved, evidence).actions, []);
    assert.deepEqual(states(board), before);
    assert.equal(board.messages.size, 1);
    assert.equal(board.rows[1].body.split('\n').filter((l) => l.startsWith('PR-Intake-Note: head ')).length, 1);
  });

  it('writes a delivery note once, to the evidence, and not again however much later the next run is', () => {
    const board = start();
    board.apply(replan(board, [pull(7)], [lead(7)]).actions);
    const later = NOW + 20 * 60_000;
    const first = replan(board, [pull(7)], [delivered(7)]);
    assert.deepEqual(
      first.actions.map((a) => [a.note, a.column]),
      [['delivered', 'evidence']]
    );
    assert.equal(board.apply(first.actions), 1);
    assert.equal(board.apply(first.actions), 0);
    assert.deepEqual(replan(board, [pull(7)], [delivered(7)], later).actions, []);
    assert.match(board.rows[1].evidence, /^\n\nPR-Intake-Note: delivered /);
    assert.equal(board.rows[1].state, 'Proposed');
  });

  it('writes nothing to a card that only names the PR, even when a delivery is proved', () => {
    const board = king([
      { code: PARENT, state: 'Review', owner: OWNER, body: 'Parent.' },
      { code: 'PEWORK-1300', state: 'Review', owner: OWNER, body: 'Recover PR7 for the same scope.' },
    ]);
    const result = replan(board, [pull(7)], [delivered(7)]);
    assert.deepEqual(result.actions, []);
    assert.deepEqual(
      result.held.map((h) => [h.reason, h.cards]),
      [['unreviewed-reference', ['PEWORK-1300']]]
    );
  });
});

// ---- The command line: the report it printed before the handoff is the report it prints now.
describe('PR intake command line after the handoff flags (independent review of PEWORK-1534)', () => {
  const snapshot = {
    repository: 'bohdanus/ph',
    prInventoryComplete: true,
    kingInventoryComplete: true,
    mappingInventoryComplete: true,
    originTip: TIP,
    mirrorTip: TIP,
    prs: [
      {
        repository: 'bohdanus/ph',
        number: 7,
        state: 'open',
        headSha: headOf(7),
        headRepository: 'bohdanus/ph',
        baseSha: TIP,
        baseRef: 'main',
        draft: false,
        updatedAt: '2026-12-26T11:00:00Z',
        kind: 'implementation',
      },
    ],
    cards: [],
    mappings: [],
    evidence: [],
  };
  const call = (argv, value) => {
    let out = '';
    let err = '';
    const status = run(argv, {
      stdout: { write: (text) => (out += text) },
      stderr: { write: (text) => (err += text) },
      readInput: () => {
        if (value instanceof Error) throw value;
        return typeof value === 'string' ? value : JSON.stringify(value);
      },
      now: () => NOW,
    });
    return { status, out, err };
  };

  it('prints the unchanged report for a snapshot, with the unchanged exit codes and messages', () => {
    const report = call(['-'], snapshot);
    assert.equal(report.status, 0);
    assert.equal(report.out, JSON.stringify(classifyOpenPullRequests(snapshot), null, 2) + '\n');
    assert.equal(report.err, '');
    const complete = { ...snapshot, prs: [] };
    assert.deepEqual(
      [call(['SNAPSHOT.json'], complete).status, call(['-'], { ...complete, mirrorTip: 'c'.repeat(40) }).status],
      [0, 3]
    );
    assert.equal(call(['-'], { ...complete, prInventoryComplete: false }).status, 3);
    for (const bad of ['{nope', '{}', '[]', 'null', new Error('unreadable')]) {
      const refused = call(['-'], bad);
      assert.deepEqual(
        [refused.status, refused.out, refused.err],
        [2, '', 'Invalid or oversized PR inventory snapshot.\n'],
        String(bad)
      );
    }
  });

  it('prints the usage for no argument, an unknown option or too many arguments, and stays quiet on stdout', () => {
    for (const argv of [
      [],
      ['--bogus'],
      ['-x'],
      [''],
      ['a', 'b'],
      ['--help', 'x'],
      ['--cards-sql', 'a', 'b'],
      ['--cards-sql', PARENT, 'extra'],
      ['--handoff'],
      ['--handoff', AGENT],
      ['--handoff', AGENT, '-', 'x'],
    ]) {
      const result = call(argv, snapshot);
      assert.deepEqual([result.status, result.out, result.err], [2, '', USAGE], JSON.stringify(argv));
    }
    for (const flag of ['--help', '-h']) {
      const help = call([flag]);
      assert.deepEqual([help.status, help.out, help.err], [0, USAGE, '']);
    }
    assert.match(USAGE, /^Usage: node scripts\/king-pr-intake\.mjs SNAPSHOT\.json\|-\n/);
  });

  it('prints each planned statement exactly as the library prints it, and the card query as a query', () => {
    const board = king([{ code: PARENT, state: 'Review', owner: OWNER, body: 'Parent.' }]);
    const request = {
      acquiredAt: new Date(NOW).toISOString(),
      originTip: TIP,
      mirrorTip: TIP,
      pullRequestLimit: 200,
      pullRequests: [pull(7)],
      cards: board.cards(),
      cardTotal: 1,
      evidence: [lead(7)],
    };
    const planned = call(['--handoff', AGENT, '-'], request);
    assert.equal(planned.status, 0);
    const printed = JSON.parse(planned.out);
    const direct = planPullRequestHandoff(request, { now: NOW });
    assert.deepEqual(
      printed.actions.map(({ sql, ...action }) => action),
      JSON.parse(JSON.stringify(direct.actions))
    );
    assert.equal(
      planned.out,
      JSON.stringify(
        { ...direct, actions: direct.actions.map((a) => ({ ...a, sql: handoffSql(a, AGENT) })) },
        null,
        2
      ) + '\n'
    );
    for (const [i, action] of direct.actions.entries()) assert.equal(printed.actions[i].sql, handoffSql(action, AGENT));
    // An input the planner refuses prints the refusal and no statement, with the exit code that says so.
    const refused = call(['--handoff', AGENT, '-'], { ...request, cardTotal: 3 });
    assert.deepEqual(
      [refused.status, JSON.parse(refused.out).actions, JSON.parse(refused.out).reasons],
      [3, [], ['card-list-incomplete']]
    );
    // A bad agent id or an unreadable input prints nothing at all.
    for (const [argv, value] of [
      [['--handoff', 'nobody', '-'], request],
      [['--handoff', AGENT, '-'], new Error('unreadable')],
      [['--handoff', AGENT, '-'], '{nope'],
    ]) {
      const failed = call(argv, value);
      assert.deepEqual([failed.status, failed.out], [2, ''], JSON.stringify(argv));
    }
    const cards = call(['--cards-sql'], null);
    assert.deepEqual([cards.status, cards.out], [0, handoffCardsSql() + '\n']);
    assert.equal(call(['--cards-sql', PARENT], null).out, handoffCardsSql([PARENT]) + '\n');
    for (const bad of ['PEWORK-1,', 'pework-1', "PEWORK-1'", ','])
      assert.equal(call(['--cards-sql', bad], null).status, 2, bad);
  });

  it('keeps the planner to its own module and the report: no process, network or file module is imported', () => {
    const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
    const imports = (source) => [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    assert.deepEqual(imports(read('../lib/king-pr-handoff.mjs')), ['./king-pr-intake.mjs']);
    // The custody planner the same CLI runs is pure too.
    assert.deepEqual(imports(read('../lib/king-pr-custody.mjs')), [
      'node:crypto',
      './king-pr-handoff.mjs',
      './king-pr-intake.mjs',
    ]);
    assert.deepEqual(imports(read('../king-pr-intake.mjs')).sort(), [
      './lib/entrypoint.mjs',
      './lib/king-card-size.mjs',
      './lib/king-pr-custody.mjs',
      './lib/king-pr-handoff.mjs',
      './lib/king-pr-intake.mjs',
      'node:fs',
      'node:util',
    ]);
  });
});

// ---- Guards of the planner that the first four rounds of tests leave to chance.
describe('PR handoff guards (independent review of PEWORK-1534)', () => {
  const legacy = (extra = {}) => ({
    code: 'PEWORK-1300',
    state: 'Review',
    attempt: 1,
    owner: OWNER,
    text: 'Recover PR7.',
    ...extra,
  });
  const created = (n, extra = {}) => plan([parentCard()], [pull(n)], [lead(n, extra)]).actions[0];

  it('names the active card that already holds a PR when no lead is offered', () => {
    const result = plan([parentCard(), legacy({ state: 'In progress' })], [pull(7)], []);
    assert.deepEqual(
      result.skipped.map((s) => [s.number, s.disposition, s.reason, s.cards]),
      [[7, 'tracked', 'active-owner', ['PEWORK-1300']]]
    );
  });

  it('offers nothing under a parent whose custody cannot be read from its row', () => {
    for (const state of ['Blocked']) {
      const result = plan([parentCard({ state, owner: OWNER })], [pull(7)], [lead(7)]);
      assert.deepEqual(
        [result.actions, result.skipped.map((s) => [s.disposition, s.reason])],
        [[], [['needs-evidence', 'unknown-card-custody']]]
      );
    }
    // A parent that is being worked, in any of the three working states, is not a place for a competing ticket.
    for (const state of ['Claimed', 'In progress', 'Ready for publication']) {
      const result = plan([parentCard({ state, owner: OWNER })], [pull(7)], [lead(7)]);
      assert.deepEqual([result.actions, result.skipped.map((s) => s.reason)], [[], ['active-owner']], state);
    }
  });

  it('cannot name a card in any working state away, whichever it is', () => {
    for (const state of ['Claimed', 'In progress', 'Ready for publication']) {
      const result = plan([parentCard(), legacy({ state })], [pull(7)], [lead(7, { distinctFrom: ['PEWORK-1300'] })]);
      assert.deepEqual(
        [result.actions, result.held.map((h) => [h.reason, h.cards])],
        [[], [['unreviewed-reference', ['PEWORK-1300']]]],
        state
      );
    }
    for (const state of ['Review', 'Done', 'Blocked']) {
      const result = plan([parentCard(), legacy({ state })], [pull(7)], [lead(7, { distinctFrom: ['PEWORK-1300'] })]);
      assert.deepEqual(
        result.actions.map((a) => a.kind),
        ['create'],
        state
      );
    }
  });

  it('does not hold the follow-up of an existing ticket for a card that was never reviewed', () => {
    const draft = created(7, {}); // a ticket made while no other card named the PR
    const result = plan([parentCard(), ticketCard(draft), legacy()], [pull(7)], [lead(7)]);
    assert.deepEqual([result.actions, result.held], [[], []]);
    assert.deepEqual(
      result.skipped.map((s) => s.disposition),
      ['ticket-exists']
    );
  });

  it('refuses to hide a ticket behind a word the picking query skips, and only that word', () => {
    const hidden = [
      'hold',
      'Hold',
      'HOLD',
      'on hold',
      'not eligible',
      'Not Eligible',
      'ineligible',
      'Ineligible',
      'withdrawn',
      'WITHDRAWN',
      'is withdrawn.',
      'src/hold/x.ts',
    ];
    for (const word of hidden) {
      const inScope = plan([parentCard()], [pull(7)], [lead(7, { scope: `Keep ${word} state` })]);
      const inPath = plan(
        [parentCard()],
        [pull(7)],
        [lead(7, { changedPaths: [word.includes('/') ? word : `src/${word}.ts`] })]
      );
      for (const result of [inScope, inPath])
        assert.deepEqual(
          [result.actions, result.held.map((h) => h.reason)],
          [[], ['wording-would-hide-the-ticket']],
          word
        );
    }
    for (const word of [
      'household',
      'holder',
      'threshold',
      'withhold',
      'eligible',
      'elig ible',
      'withdraw',
      'drawn',
      'hol d',
    ])
      assert.equal(plan([parentCard()], [pull(7)], [lead(7, { scope: `Keep ${word} state` })]).actions.length, 1, word);
  });

  it('reads a ticket marker only as a whole line, with or without a carriage return', () => {
    const made = created(7);
    const lines = made.body.split('\n').filter((l) => l.startsWith('PR-Intake-'));
    const known = (text) =>
      plan(
        [parentCard(), { code: 'PEWORK-9001', state: 'Proposed', attempt: 0, owner: null, text }],
        [pull(7)],
        [lead(7)]
      );
    assert.deepEqual(known(lines.join('\n')).held, []);
    assert.deepEqual(known(lines.join('\r\n') + '\r\n').actions, []);
    assert.deepEqual(known(lines.join('\r\n') + '\r\n').held, []);
    // A line that carries more than the key is not the planner's marker, so the card is just a card that names the PR.
    const trailing = known(lines.map((l, i) => (i === 0 ? l + ' and more' : l)).join('\n'));
    assert.deepEqual([trailing.actions, trailing.held.map((h) => h.reason)], [[], ['unreviewed-reference']]);
    const prefixed = known(lines.map((l) => 'x' + l).join('\n'));
    assert.deepEqual([prefixed.actions, prefixed.held.map((h) => h.reason)], [[], ['unreviewed-reference']]);
  });

  it('counts a delivery note written with a carriage return as the note it is', () => {
    const made = created(7);
    const text =
      made.body
        .split('\n')
        .filter((l) => l.startsWith('PR-Intake-'))
        .join('\r\n') + `\r\nPR-Intake-Note: delivered ${made.key}@${headOf(7)}\r\n`;
    const card = { code: 'PEWORK-9001', state: 'Proposed', attempt: 0, owner: null, text };
    assert.deepEqual(plan([parentCard(), card], [pull(7)], [delivered(7)]).actions, []);
    // The same PR at a later head is reported, not left silent.
    const later = plan([parentCard(), card], [pull(7, { headRefOid: headOf(8) })], [lead(7, { head: headOf(8) })]);
    assert.deepEqual(
      later.held.map((h) => h.reason),
      ['delivered-ticket-is-parked']
    );
  });

  it('keeps bot updates apart whatever the way the bot is spelled, and nobody else', () => {
    for (const login of ['app/dependabot', 'dependabot[bot]', 'app/dependabot[bot]', 'dependabot']) {
      const result = plan([parentCard()], [pull(7, { author: { login } })], [lead(7)]);
      assert.deepEqual([result.actions, result.skipped.map((s) => s.reason)], [[], ['dependency']], login);
    }
    for (const login of [
      'Dependabot',
      'dependabot-preview',
      'notdependabot',
      'dependabot[bot]x',
      'app/dependabot[bot',
      'someone',
      '',
    ]) {
      const result = plan([parentCard()], [pull(7, { author: { login } })], [lead(7)]);
      assert.deepEqual(
        result.actions.map((a) => a.kind),
        ['create'],
        login
      );
    }
  });

  it('cuts a long title at the hundred and twentieth point, never inside a character', () => {
    const prefix = '[PR7-INTAKE] Deliver ';
    const titleFor = (scope) => created(7, { scope }).title;
    assert.equal(Array.from(titleFor('a'.repeat(99))).length, 120);
    assert.equal(titleFor('a'.repeat(99)), prefix + 'a'.repeat(99));
    const cut = titleFor('a'.repeat(100));
    assert.equal(cut, (prefix + 'a'.repeat(100)).slice(0, 117) + '...');
    assert.equal(Array.from(cut).length, 120);
    // Points, not code units: a pair is kept whole or dropped whole.
    const emoji = titleFor('\u{1f600}'.repeat(100));
    assert.equal(Array.from(emoji).length, 120);
    assert.equal(emoji, prefix + '\u{1f600}'.repeat(96) + '...');
    assert.ok(emoji.isWellFormed());
    // A blank left at the cut is not kept in front of the dots.
    assert.equal(titleFor('a'.repeat(95) + ' ' + 'b'.repeat(30)), prefix + 'a'.repeat(95) + '...');
    // The scope is one line in the title, however it was spaced.
    assert.equal(titleFor('Keep   the\tpreview \u00a0 here'), prefix + 'Keep the preview here');
  });

  it('writes the pull request, its head, its parent and its key the same way in every place', () => {
    const made = created(7, { scopeId: 'brush', distinctFrom: ['PEWORK-5', 'PEWORK-3'] });
    const key = keyOf(7, 'brush');
    assert.equal(made.key, key);
    const [first, ...rest] = made.body.split('\n');
    assert.equal(
      first,
      `P2 | Deliver one bounded scope of PR7 https://github.com/bohdanus/ph/pull/7 at ${headOf(7)}, parent ${PARENT}.`
    );
    assert.ok(rest.includes('Reviewed as distinct from: PEWORK-3, PEWORK-5'));
    assert.deepEqual(
      rest.filter((l) => l.startsWith('PR-Intake-')),
      [`PR-Intake-Key: ${key}`, `PR-Intake-Head: ${key}@${headOf(7)}`, `PR-Intake-Mode: ${key} deliver`]
    );
    assert.ok(rest.includes('Scope: Keep the preview after cancel'));
    assert.ok(rest.includes('- src/a.ts'));
    assert.ok(rest.includes('Receipts: scope PEMSG-1; ownership PEMSG-2'));
    const noPaths = created(8, { changedPaths: null });
    assert.ok(noPaths.body.includes('Changed paths: not recorded; derive them from the exact head before claiming.'));
  });

  it('stamps each note with the time of its acquisition, so the same acquisition prints the same text', () => {
    const made = created(7);
    const card = ticketCard(made, { state: 'Claimed', owner: OWNER, attempt: 1 });
    const at = (t) => ({ acquiredAt: new Date(t).toISOString() });
    const moved = (t) =>
      plan([parentCard(), card], [pull(7, { headRefOid: headOf(8) })], [lead(7, { head: headOf(8) })], at(t), t)
        .actions;
    const [route, note] = moved(NOW);
    assert.ok(note.marker.endsWith(' ' + new Date(NOW).toISOString()), note.marker);
    assert.deepEqual(moved(NOW), moved(NOW));
    const [laterRoute, laterNote] = moved(NOW + 120_000);
    assert.ok(laterNote.marker.endsWith(' ' + new Date(NOW + 120_000).toISOString()));
    // The message is told once per head, whatever the time of the run.
    assert.equal(route.dedupeKey, laterRoute.dedupeKey);
  });

  it('lets a pull request ticket sit under the ticket of another pull request, but never under its own', () => {
    const other = created(9);
    const result = plan([parentCard(), ticketCard(other)], [pull(7), pull(9)], [lead(7, { parent: 'PEWORK-9001' })]);
    assert.deepEqual(
      result.actions.map((a) => [a.kind, a.key]),
      [['create', keyOf(7, null, 'PEWORK-9001')]]
    );
    assert.deepEqual(result.held, []);
  });

  it('plans the same actions whatever the order of the pull request list', () => {
    const numbers = [11, 7, 9, 8];
    const forward = plan(
      [parentCard()],
      numbers.map((n) => pull(n)),
      numbers.map((n) => lead(n))
    );
    const reverse = plan(
      [parentCard()],
      [...numbers].reverse().map((n) => pull(n)),
      [...numbers].reverse().map((n) => lead(n))
    );
    assert.deepEqual(forward.actions, reverse.actions);
    assert.deepEqual(
      forward.actions.map((a) => a.number),
      [7, 8, 9, 11]
    );
    assert.equal(new Set(forward.actions.map((a) => a.key)).size, 4);
  });

  it('reads PR ranges up to fifty numbers wide, and no wider', () => {
    const numbers = (text) => [...referencedPullRequests(text)].sort((a, b) => a - b);
    assert.equal(numbers('PRs 1-51').length, 51);
    assert.deepEqual(numbers('PRs 1-52'), [1, 52]);
    assert.deepEqual(numbers('PRs 1-100'), [1, 100]);
    assert.deepEqual(numbers('PR 1-3'), [1, 3]);
    assert.deepEqual(numbers('PRs 3-3'), [3]);
    assert.deepEqual(numbers('PRs 9-7'), [7, 9]);
  });
});

// ---- A seeded walk over what a board and a pull request list can do, applying every plan to the board.
const SEEDS = Number(process.env.PR_HANDOFF_WALK_SEEDS ?? 40);

function walk(seed, tally) {
  let state = (seed * 2654435761) >>> 0;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const pick = (list) => list[Math.floor(random() * list.length)];
  const board = king([{ code: PARENT, state: 'Review', owner: OWNER, body: 'Parent.' }]);
  const open = new Map();
  const proved = new Set();
  const legacy = new Set();
  let clock = NOW;
  const evidence = () =>
    [...open].map(([n, pr]) => {
      const head = headOf(n * 100 + pr.rev);
      const row = lead(n, { head });
      if (proved.has(n))
        row.delivery = delivered(n, null, { headSha: head, commitSha: head, ancestry: pair(head, contained) }).delivery;
      return row;
    });
  const pulls = () => [...open].map(([n, pr]) => pull(n, { headRefOid: headOf(n * 100 + pr.rev), isDraft: pr.draft }));
  const tickets = () => board.rows.filter((row) => (row.body ?? '').includes('PR-Intake-Key: '));
  const log = [];
  for (let step = 0; step < 14; step += 1) {
    const event = pick([
      'open',
      'open',
      'push',
      'draft',
      'close',
      'claim',
      'release',
      'finish',
      'legacy',
      'proof',
      'wait',
    ]);
    log.push(event);
    const n = pick([3, 4, 5, 6]);
    if (event === 'open' && !open.has(n)) open.set(n, { rev: 0, draft: random() < 0.4 });
    else if (event === 'push' && open.has(n)) open.get(n).rev += 1;
    else if (event === 'draft' && open.has(n)) open.get(n).draft = !open.get(n).draft;
    else if (event === 'close') open.delete(n);
    else if (event === 'claim') {
      const row = pick(tickets().filter((r) => r.state === 'Proposed') || []);
      if (row) Object.assign(row, { state: 'Claimed', owner: OWNER, attempt: (row.attempt ?? 0) + 1 });
    } else if (event === 'release') {
      const row = pick(tickets().filter((r) => r.state === 'Claimed'));
      if (row) Object.assign(row, { state: 'Proposed', owner: null });
    } else if (event === 'finish') {
      const row = pick(tickets().filter((r) => r.state === 'Claimed'));
      if (row) row.state = 'Done';
    } else if (event === 'legacy' && !legacy.has(n)) {
      legacy.add(n);
      board.rows.push({
        code: 'PEWORK-' + (1300 + n),
        state: 'Review',
        owner: OWNER,
        title: '',
        body: `PR${n} follow-up`,
        attempt: 1,
      });
    } else if (event === 'proof' && open.has(n)) proved.add(n);
    else if (event === 'wait') clock += (5 + Math.floor(random() * 30)) * 60_000;

    for (let round = 0; ; round += 1) {
      const result = replan(board, pulls(), evidence(), clock);
      if (result.actions.length === 0) break;
      assert.ok(round < 4, `no rest after ${round} rounds, seed ${seed}: ${log.join(',')}`);
      const before = new Map(
        board.rows.map((r) => [r.code, [r.state, r.owner, r.attempt, r.body ?? '', r.evidence ?? '']])
      );
      const keyed = new Set(tickets().map((r) => r.code));
      for (const action of result.actions) {
        assert.ok(
          action.kind === 'create' || keyed.has(action.code),
          `a write to ${action.code}, seed ${seed}: ${log.join(',')}`
        );
        assert.deepEqual(tokenize(handoffSql(action, AGENT)).errors, []);
      }
      for (const action of result.actions) {
        const name = action.kind === 'note' ? action.note : action.kind;
        tally[name] = (tally[name] ?? 0) + 1;
      }
      board.apply(result.actions);
      for (const [code, [st, owner, attempt, body, evidenceText]] of before) {
        const row = board.rows.find((r) => r.code === code);
        assert.deepEqual(
          [row.state, row.owner, row.attempt],
          [st, owner, attempt],
          `${code} changed hands, seed ${seed}`
        );
        assert.ok((row.body ?? '').startsWith(body), `${code} body was rewritten, seed ${seed}`);
        assert.ok((row.evidence ?? '').startsWith(evidenceText), `${code} evidence was rewritten, seed ${seed}`);
        const added = (row.evidence ?? '').slice(evidenceText.length);
        assert.ok(
          added === '' || /^\n\nPR-Intake-Note: delivered /.test(added),
          `${code} evidence got more than a delivery note, seed ${seed}`
        );
      }
      const keys = tickets().flatMap((r) => r.body.split('\n').filter((l) => l.startsWith('PR-Intake-Key: ')));
      assert.equal(new Set(keys).size, keys.length, `two tickets for one key, seed ${seed}: ${log.join(',')}`);
    }
  }
  return log.length;
}

describe('PR handoff over a seeded walk of board and pull request changes (independent review of PEWORK-1534)', () => {
  it(`rests within four rounds, writes only to its own tickets and never changes a claim (${SEEDS} seeds)`, () => {
    let steps = 0;
    const tally = {};
    for (let seed = 1; seed <= SEEDS; seed += 1) steps += walk(seed, tally);
    assert.equal(steps, SEEDS * 14);
    // The walk reaches every kind of write, so resting is not resting for lack of work.
    if (SEEDS >= 20)
      for (const name of ['create', 'head', 'draft', 'ready', 'delivered', 'route'])
        assert.ok(tally[name] > 0, name + ' ' + JSON.stringify(tally));
  });
});
