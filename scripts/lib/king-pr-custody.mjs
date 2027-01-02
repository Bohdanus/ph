// PEWORK-2273: one writer at a time for an open PR, handed from its author to a reviewer who repairs the same PR
// and back. Pure: no API, Git, database or clock access. It plans; the caller runs the printed SQL and reads the row
// back. No schema and no new claim function: writers move through claim_work_item and transition_work_item_fenced.
//
// One custody card per repository, PR and scope, found by the handoff planner's `PR-Intake-Key:` line, so its
// ticket for the same scope is reused. Facts are lines appended to the body, and the last of each kind wins:
//   PR-Intake-Custody: {...}  a writer gave this exact head and tree back
//   PR-Intake-Claim: {...}    who took the writer since
//   PR-Intake-Review: {...}   an independent verdict on that head against one base
//   PR-Intake-Ready: {...}    who marks that head ready, or why it is held
// They start with PR-Intake- so handoffCardsSql() already returns them.
// Who may write comes from the card's state, owner and attempt, never from text. A record is a release only while
// the card is Proposed and unowned at the record's attempt, so an expired lease is not a handoff.
//
// The card cannot stop a push: Git and King are not one transaction, so every step compares the observed remote head.
// The base is the reviewer's, not the writer's: main moves while a PR waits, so a claim or a readiness action needs
// a verdict on the base observed now.
// Nothing here checks that a prerequisite is published (PEWORK-2222), and a plain claim_work_item by name still
// succeeds on these cards.
import { CODE, literal, SCOPE_ID, UUID } from './king-pr-handoff.mjs';
import { REPOSITORY } from './king-pr-intake.mjs';

/** A custodian silent this long may be replaced (PEDEC-46). */
export const CUSTODIAN_SILENCE_MS = 60 * 60_000;
export const CUSTODY_OPS = Object.freeze(['handoff', 'claim', 'push', 'release', 'review', 'ready', 'facts']);

const CUSTODY = 'PR-Intake-Custody: ';
const CLAIM = 'PR-Intake-Claim: ';
const REVIEW = 'PR-Intake-Review: ';
const READY = 'PR-Intake-Ready: ';
/** In evidence, where pickup() stops offering the card. */
const NOT_FOR_PICKUP = 'Not eligible for pickup: PR custody record, claimed only by name through --custody.';
const ACTIVE = new Set(['Claimed', 'In progress']);
const READINESS = new Set(['complete', 'incomplete', 'held']);
const LEASE = "interval '3 hours'";
const LOCK = "select pg_advisory_xact_lock(hashtextextended('king-work-item-create', 0));";
const SHA = /^[0-9a-f]{40}$/;

function invalid(label) {
  throw new TypeError('Invalid ' + label + '.');
}
const text = (value, label) => (typeof value === 'string' && value.trim() ? value : invalid(label));
const match = (pattern, value, label) => (pattern.test(value ?? '') ? value : invalid(label));
const count = (value, label) => (Number.isSafeInteger(value) && value >= 0 ? value : invalid(label));
const unique = (...lists) => [...new Set(lists.flat())];
const agentId = (value, label) => match(UUID, value, label).toLowerCase();
const uuids = (values, label) => {
  if (!Array.isArray(values)) invalid(label);
  return values.map((value) => agentId(value, label));
};
const pathList = (values, label) => {
  if (!Array.isArray(values)) invalid(label);
  return values.map((value) => text(value, label));
};
/** Equal, or one is a directory that holds the other. */
const overlaps = (a, b) =>
  a.some((x) => b.some((y) => x === y || x.startsWith(y.replace(/\/?$/, '/')) || y.startsWith(x.replace(/\/?$/, '/'))));

function lastRecord(body, prefix) {
  const line = body
    .split('\n')
    .filter((value) => value.startsWith(prefix))
    .at(-1);
  if (!line) return { line: null, record: null };
  try {
    return { line, record: JSON.parse(line.slice(prefix.length)) };
  } catch {
    return invalid(prefix.slice(0, -2) + ' line');
  }
}

/** Everyone who took the writer after the last release. Any of them may have authored what the branch now holds. */
function claimantsSinceRelease(body) {
  const lines = body.split('\n');
  return lines
    .slice(lines.findLastIndex((line) => line.startsWith(CUSTODY)) + 1)
    .filter((line) => line.startsWith(CLAIM))
    .map((line) => lastRecord(line, CLAIM).record.agent);
}

function card(raw) {
  if (!raw || !CODE.test(raw.code ?? '')) invalid('card');
  // `text` is handoffCardsSql()'s column, empty for a parent that names nothing.
  const body = raw.body ?? raw.text;
  if (typeof body !== 'string') invalid('card body');
  // An expired lease that nobody has released yet is already no claim.
  const expired = ACTIVE.has(raw.state) && raw.live === false;
  return {
    code: raw.code,
    state: expired ? 'Proposed' : raw.state,
    owner: expired ? null : (raw.owner ?? null),
    attempt: count(raw.attempt, 'card attempt'),
    body,
    lines: new Set(body.split('\n')),
    claimants: claimantsSinceRelease(body),
    custody: lastRecord(body, CUSTODY),
    review: lastRecord(body, REVIEW),
    reviews: body
      .split('\n')
      .filter((line) => line.startsWith(REVIEW))
      .map((line) => lastRecord(line, REVIEW).record),
    ready: lastRecord(body, READY),
  };
}

const released = (entry) =>
  entry.state === 'Proposed' && entry.owner === null && entry.custody.record?.attempt === entry.attempt;

const prKeyPrefix = (number) => `PR-Intake-Key: ${REPOSITORY}#${number}:`;

const lastSql = (prefix, column) =>
  `(select u.line from unnest(string_to_array(${column}, E'\\n')) with ordinality u(line, n) where u.line like ${literal(prefix + '%')} order by u.n desc limit 1)`;
const hasPrefixSql = (prefix, column) => `position(E'\\n' || ${literal(prefix)} in E'\\n' || ${column}) > 0`;
const hasLineSql = (line, column) => `${literal(line)} = any(string_to_array(${column}, E'\\n'))`;
/** The row still ends with exactly the record that was read. */
const isLast = (prefix, line, column = 'body') =>
  `${lastSql(prefix, column)} is not distinct from ${line === null ? 'null' : literal(line)}`;
const readback = (where) =>
  `select code, state, attempt, owner_agent_id, claimed_until, ${lastSql(CUSTODY, 'body')} as custody from work_items where ${where} order by id;`;
const append = (lines) => `body = body || E'\\n\\n' || ${literal(lines.join('\n'))}, updated_at = now()`;

/** Read-only. The parent, every custody card of this PR and every claimed custody card, for the overlap check. */
export function custodyCardsSql(number, parentCode) {
  if (!(Number.isSafeInteger(number) && number > 0)) invalid('PR number');
  match(CODE, parentCode, 'parent code');
  return [
    'select code, state, attempt, owner_agent_id as owner, coalesce(claimed_until > now(), false) as live, body',
    'from work_items',
    `where code = ${literal(parentCode)}`,
    `  or ${hasPrefixSql(prKeyPrefix(number), 'body')}`,
    `  or (state in ('Claimed', 'In progress') and ${hasPrefixSql(CUSTODY, 'body')})`,
    'order by id;',
  ].join('\n');
}

/** What the review queue (PEWORK-2250) reads as handoff and review facts: one row per PR with one custody card. */
export function custodyEvidence(cards) {
  const byNumber = new Map();
  for (const entry of cards.map(card)) {
    const { record } = entry.custody;
    if (record) byNumber.set(record.number, [...(byNumber.get(record.number) ?? []), entry]);
  }
  return [...byNumber]
    .filter(([, entries]) => entries.length === 1)
    .map(([number, [entry]]) => {
      const { record } = entry.custody;
      const review = entry.review.record;
      return {
        number,
        handoff: {
          headSha: record.head,
          at: record.at,
          writer: released(entry) ? 'released' : ACTIVE.has(entry.state) ? 'active' : 'unknown',
          deltaAuthors: record.deltaAuthors,
          scope: record.scope,
        },
        ...(review?.head === record.head && {
          review: {
            headSha: review.head,
            baseSha: review.base,
            scope: review.scope,
            verdict: review.verdict,
            reviewer: review.reviewer,
            receipt: review.receipt,
          },
        }),
      };
    });
}

function observation(raw) {
  if (!raw || typeof raw !== 'object') invalid('observed');
  return {
    headRepository: String(raw.headRepository ?? '').toLowerCase(),
    branch: text(raw.branch, 'observed branch'),
    head: match(SHA, raw.headSha, 'observed head'),
    base: match(SHA, raw.baseSha, 'observed base'),
    tree: match(SHA, raw.treeSha, 'observed tree'),
    remoteHead: match(SHA, raw.remoteHead, 'observed remote head'),
    fastForward: raw.fastForward === true,
    draft: raw.isDraft,
  };
}

/** Why the observed PR is not the candidate the record names. The base is judged against the review. */
function differences(seen, record) {
  const reasons = [];
  if (seen.headRepository !== REPOSITORY) reasons.push('wrong-repository');
  if (seen.branch !== record.branch) reasons.push('wrong-branch');
  if (seen.head !== record.head || seen.remoteHead !== record.head) reasons.push('head-moved');
  if (seen.tree !== record.tree) reasons.push('tree-differs');
  return reasons;
}

const refused = (...reasons) => ({ status: 'refused', reasons });
const done = (code, expect) => ({ status: 'done', reasons: [], code, ...(expect && { expect }) });
const planned = (code, expect, statements, extra = {}) => ({
  status: 'planned',
  reasons: [],
  ...(code && { code }),
  expect,
  sql: statements.join('\n'),
  ...extra,
});

function handoff({ input, agent, now, key, number, scope, parent, entry }) {
  const seen = observation(input.observed);
  const parentAttempt = count(input.parentAttempt, 'parent attempt');
  if (!parent) return refused('parent-card-missing');
  if (parent.owner !== agent || parent.attempt !== parentAttempt || !['In progress', 'Review'].includes(parent.state))
    return refused('not-the-author');
  // A candidate that is not on the remote is never offered.
  if (seen.headRepository !== REPOSITORY) return refused('wrong-repository');
  if (seen.remoteHead !== seen.head) return refused('push-not-verified');
  // The commit the author pushed, named by the author: a head someone else moved is not theirs to hand off.
  if (match(SHA, input.pushedSha, 'pushed head') !== seen.head) return refused('head-moved');
  if (!READINESS.has(input.readiness)) invalid('readiness');
  if (entry && ACTIVE.has(entry.state)) return refused('writer-active');
  if (entry && entry.state !== 'Proposed') return refused('record-closed');

  const previous = entry?.custody.record;
  const moved = previous && (previous.head !== seen.head || previous.tree !== seen.tree);
  if (
    previous &&
    !moved &&
    parent.state === 'Review' &&
    released(entry) &&
    previous.actor === agent &&
    previous.actorAttempt === parentAttempt &&
    previous.base === seen.base &&
    previous.branch === seen.branch &&
    previous.readiness === input.readiness
  )
    return done(entry.code);
  // Only a writer changes the head: the author by holding the parent again, anyone else by claiming.
  if (moved && parent.state !== 'In progress') return refused('claim-first');
  if (moved && !seen.fastForward) return refused('not-fast-forward');

  const paths = unique(previous?.paths ?? [], pathList(input.paths, 'paths'));
  if (!paths.length) invalid('paths');
  const record = {
    repo: REPOSITORY,
    number,
    scope,
    parent: parent.code,
    branch: seen.branch,
    head: seen.head,
    base: seen.base,
    tree: seen.tree,
    paths,
    acceptance: text(input.acceptance, 'acceptance'),
    proof: text(input.proof, 'proof'),
    limitations: text(input.limitations, 'limitations'),
    readiness: input.readiness,
    writer: 'released',
    actor: agent,
    actorAttempt: parentAttempt,
    attempt: entry?.attempt ?? 0,
    deltaAuthors: unique(
      previous?.deltaAuthors ?? [],
      !previous ? [agent] : [],
      moved ? [agent, ...entry.claimants] : [],
      uuids(input.coAuthors ?? [], 'co-authors')
    ),
    at: new Date(now).toISOString(),
  };
  const line = CUSTODY + JSON.stringify(record);
  const about = text(input.about, 'about').replace(/\s+/g, ' ').trim();
  const keyLine = 'PR-Intake-Key: ' + key;
  const parentHeld = `exists (select 1 from work_items p where p.code = ${literal(parent.code)} and p.owner_agent_id = ${literal(agent)}::uuid and p.attempt = ${parentAttempt} and p.state in ('In progress', 'Review'))`;
  const head = `PR-Intake-Head: ${key}@${seen.head}`;

  let write;
  if (entry) {
    write = [
      // A custody card whose lease ran out is still stored as claimed until somebody releases it.
      'select release_expired_leases();',
      `update work_items set ${append([head, line])},`,
      `  evidence = case when ${hasLineSql(NOT_FOR_PICKUP, "coalesce(evidence, '')")} then evidence else concat_ws(E'\\n', evidence, ${literal(NOT_FOR_PICKUP)}) end`,
      `where code = ${literal(entry.code)} and state = 'Proposed' and attempt = ${entry.attempt} and ${isLast(CUSTODY, entry.custody.line)} and ${parentHeld};`,
    ];
  } else {
    const priority = input.priority ?? 'P2';
    if (!/^P[0-3]$/.test(priority)) invalid('priority');
    const title = Array.from(`[PR${number}-CUSTODY] ${about}`).slice(0, 120).join('');
    const body = [
      `${priority} | Writer custody of PR${number}, parent ${parent.code}. Claim it only through --custody claim.`,
      '',
      'Scope: ' + about,
      '',
      keyLine,
      head,
      `PR-Intake-Mode: ${key} review`,
      line,
    ].join('\n');
    write = [
      'insert into work_items (title, body, evidence, state, created_by, lane)',
      `select ${literal(title)}, ${literal(body)}, ${literal(NOT_FOR_PICKUP)}, 'Proposed', ${literal(agent)}::uuid, 'Orchestration / delivery'`,
      `where ${parentHeld} and not exists (select 1 from work_items w where ${hasLineSql(keyLine, 'w.body')});`,
    ];
  }
  return planned(entry?.code, { custody: line, parentState: 'Review' }, [
    LOCK,
    ...write,
    // The author stops writing only once the record is there. An expired parent lease fails the whole request.
    `select (transition_work_item_fenced(code, ${literal(agent)}::uuid, 'Review', attempt)).state from work_items`,
    `where code = ${literal(parent.code)} and owner_agent_id = ${literal(agent)}::uuid and attempt = ${parentAttempt} and state = 'In progress'`,
    `  and exists (select 1 from work_items c where ${hasLineSql(keyLine, 'c.body')} and ${isLast(CUSTODY, line, 'c.body')});`,
    readback(`code = ${literal(parent.code)} or ${hasLineSql(keyLine, 'body')}`),
  ]);
}

function claim({ input, agent, number, parent, entry, others }) {
  const seen = observation(input.observed);
  const { record, line } = entry.custody;
  if (ACTIVE.has(entry.state)) {
    return entry.owner === agent
      ? done(entry.code, { state: entry.state, owner: agent, attempt: entry.attempt })
      : refused('writer-active');
  }
  if (entry.state !== 'Proposed') return refused('record-closed');
  const wrong = differences(seen, record);
  if (wrong.length) return refused(...wrong);
  // After a lost lease the recorded head is still preserved, but taking it over has to be said and explained.
  const recovery = input.recovery === undefined ? null : text(input.recovery, 'recovery');
  if (!released(entry) && !recovery) return refused('custody-unknown');
  const review = entry.review.record;
  if (!(review?.verdict === 'changes' && review.head === record.head)) return refused('no-confirmed-finding');
  if (review.base !== seen.base) return refused('base-moved');
  if (parent && ACTIVE.has(parent.state)) return refused('writer-active');
  const samePr = prKeyPrefix(number);
  const clash = others.find(
    (other) =>
      ACTIVE.has(other.state) &&
      ([...other.lines].some((value) => value.startsWith(samePr)) ||
        overlaps(other.custody.record?.paths ?? [], record.paths))
  );
  if (clash) return refused('overlapping-writer');
  if (overlaps(pathList(input.reservedPaths ?? [], 'reserved paths'), record.paths)) return refused('reserved-path');

  // Repeated in the statement, so a claim made since the read still refuses. There paths match exactly, not by prefix.
  const code = literal(entry.code);
  const who = literal(agent) + '::uuid';
  const taken =
    CLAIM + JSON.stringify({ agent, attempt: entry.attempt + 1, head: record.head, ...(recovery && { recovery }) });
  return planned(entry.code, { state: 'In progress', owner: agent, attempt: entry.attempt + 1 }, [
    LOCK,
    'select release_expired_leases();',
    `select (claim_work_item(w.code, ${who}, ${LEASE})).code from work_items w`,
    `where w.code = ${code} and w.state = 'Proposed' and w.attempt = ${entry.attempt}`,
    `  and ${isLast(CUSTODY, line, 'w.body')} and ${isLast(REVIEW, entry.review.line, 'w.body')}`,
    `  and not exists (select 1 from work_items o where o.code <> w.code and o.state in ('Claimed', 'In progress') and o.claimed_until > now()`,
    `    and (o.code = ${literal(record.parent)} or ${hasPrefixSql(samePr, 'o.body')}`,
    `      or substr(${lastSql(CUSTODY, 'o.body')}, ${CUSTODY.length + 1})::jsonb -> 'paths' ?| array[${record.paths.map(literal).join(', ')}]));`,
    `update work_items set ${append([taken])}`,
    `where code = ${code} and state = 'Claimed' and owner_agent_id = ${who} and attempt = ${entry.attempt + 1};`,
    `select (transition_work_item_fenced(code, ${who}, 'In progress', attempt, ${LEASE})).state from work_items`,
    `where code = ${code} and state = 'Claimed' and owner_agent_id = ${who} and attempt = ${entry.attempt + 1};`,
    readback(`code = ${code}`),
  ]);
}

const holds = (entry, agent, attempt) => ACTIVE.has(entry.state) && entry.owner === agent && entry.attempt === attempt;

/** Run this on a fresh read immediately before an ordinary, non-force push. */
function push({ input, agent, parent, entry }) {
  if (!holds(entry, agent, count(input.attempt, 'attempt'))) return refused('not-the-writer');
  // The author can take the parent back without asking the custody card.
  if (parent && ACTIVE.has(parent.state)) return refused('writer-active');
  const remote = match(SHA, input.observed?.remoteHead, 'observed remote head');
  return remote === entry.custody.record.head
    ? { status: 'clear', reasons: [], code: entry.code }
    : refused('head-moved');
}

function release({ input, agent, now, key, entry }) {
  const seen = observation(input.observed);
  const attempt = count(input.attempt, 'attempt');
  const { record: previous, line: before } = entry.custody;
  if (!holds(entry, agent, attempt)) {
    return released(entry) && previous.actor === agent && previous.attempt === attempt && previous.head === seen.head
      ? done(entry.code, { state: 'Proposed', owner: null, attempt })
      : refused('not-the-writer');
  }
  if (seen.headRepository !== REPOSITORY) return refused('wrong-repository');
  if (seen.branch !== previous.branch) return refused('wrong-branch');
  if (seen.remoteHead !== seen.head) return refused('push-not-verified');
  // What the holder pushed, or the recorded head when giving the work back unchanged. Anything else moved under them.
  if (match(SHA, input.pushedSha ?? previous.head, 'pushed head') !== seen.head) return refused('head-moved');
  const moved = seen.head !== previous.head;
  if (moved && !seen.fastForward) return refused('not-fast-forward');
  if (!moved && seen.tree !== previous.tree) return refused('tree-differs');
  if (!READINESS.has(input.readiness)) invalid('readiness');
  const record = {
    ...previous,
    head: seen.head,
    base: seen.base,
    tree: seen.tree,
    paths: unique(previous.paths, pathList(input.paths ?? [], 'paths')),
    disposition: text(input.disposition, 'disposition'),
    proof: text(input.proof, 'proof'),
    limitations: text(input.limitations, 'limitations'),
    readiness: input.readiness,
    actor: agent,
    actorAttempt: attempt,
    attempt,
    deltaAuthors: unique(
      previous.deltaAuthors,
      moved ? [agent, ...entry.claimants] : [],
      uuids(input.coAuthors ?? [], 'co-authors')
    ),
    at: new Date(now).toISOString(),
  };
  const line = CUSTODY + JSON.stringify(record);
  const mine = `code = ${literal(entry.code)} and owner_agent_id = ${literal(agent)}::uuid and attempt = ${attempt} and state in ('Claimed', 'In progress')`;
  return planned(entry.code, { state: 'Proposed', owner: null, attempt, custody: line }, [
    LOCK,
    `update work_items set ${append([`PR-Intake-Head: ${key}@${seen.head}`, line])}`,
    `where ${mine} and claimed_until > now() and ${isLast(CUSTODY, before)};`,
    `select (transition_work_item_fenced(code, ${literal(agent)}::uuid, 'Proposed', attempt)).state from work_items`,
    `where ${mine} and ${isLast(CUSTODY, line)};`,
    readback(`code = ${literal(entry.code)}`),
  ]);
}

/** Append a review or readiness line while the released record and the line it replaces are unchanged. */
function noteOnRelease(entry, prefix, previousLine, value) {
  const line = prefix + JSON.stringify(value);
  return planned(entry.code, { line }, [
    LOCK,
    `update work_items set ${append([line])}`,
    `where code = ${literal(entry.code)} and state = 'Proposed' and attempt = ${entry.attempt}`,
    `  and ${isLast(CUSTODY, entry.custody.line)} and ${isLast(prefix, previousLine)};`,
    `select code, ${lastSql(prefix, 'body')} as line from work_items where code = ${literal(entry.code)};`,
  ]);
}

function review({ input, agent, now, entry }) {
  const seen = observation(input.observed);
  const { record } = entry.custody;
  if (!released(entry)) return refused(ACTIVE.has(entry.state) ? 'writer-active' : 'custody-unknown');
  const wrong = differences(seen, record);
  if (wrong.length) return refused(...wrong);
  if (record.deltaAuthors.includes(agent)) return refused('self-review');
  if (input.verdict !== 'pass' && input.verdict !== 'changes') invalid('verdict');
  const value = {
    head: record.head,
    base: seen.base,
    scope: record.scope,
    verdict: input.verdict,
    reviewer: agent,
    receipt: text(input.receipt, 'receipt'),
    at: new Date(now).toISOString(),
  };
  const last = entry.review.record;
  if (last && ['head', 'base', 'reviewer', 'verdict', 'receipt'].every((field) => last[field] === value[field]))
    return done(entry.code);
  // Another reviewer's finding is answered by a new head or withdrawn by its author, not outvoted.
  const standing = new Map(
    entry.reviews.filter((one) => one.head === value.head).map((one) => [one.reviewer, one.verdict])
  );
  if (
    value.verdict === 'pass' &&
    [...standing].some(([reviewer, verdict]) => reviewer !== agent && verdict === 'changes')
  )
    return refused('unresolved-finding');
  return noteOnRelease(entry, REVIEW, entry.review.line, value);
}

function ready({ input, agent, now, number, entry }) {
  const seen = observation(input.observed);
  const { record } = entry.custody;
  if (!released(entry)) return refused(ACTIVE.has(entry.state) ? 'writer-active' : 'custody-unknown');
  const wrong = differences(seen, record);
  if (wrong.length) return refused(...wrong);
  const last = entry.ready.record?.head === record.head ? entry.ready.record : null;
  const value = { head: record.head, base: seen.base, custodian: agent, at: new Date(now).toISOString() };
  // A hold stays until whoever placed it writes again, or the head changes.
  if (last?.hold && last.custodian !== agent) return refused('intentionally-unready');
  if (input.hold !== undefined) {
    return noteOnRelease(entry, READY, entry.ready.line, { ...value, hold: text(input.hold, 'hold') });
  }
  if (record.readiness !== 'complete') return refused('intentionally-unready');
  const verdict = entry.review.record;
  if (!(verdict?.verdict === 'pass' && verdict.head === record.head)) return refused('review-missing');
  if (verdict.base !== seen.base) return refused('base-moved');
  if (typeof seen.draft !== 'boolean') invalid('observed draft');
  // Someone's toggle landed, whatever reply was lost: nothing left to do.
  if (!seen.draft) return done(entry.code);
  const toggle = `gh pr ready ${number} -R Bohdanus/ph`;
  if (last && !last.hold && last.base === seen.base) {
    if (last.custodian === agent) {
      return planned(entry.code, { line: entry.ready.line }, [readback(`code = ${literal(entry.code)}`)], { toggle });
    }
    if (now - Date.parse(last.at) < CUSTODIAN_SILENCE_MS) return refused('another-custodian');
  }
  // Run the toggle only after the readback shows this line: of two workers, one write lands.
  return { ...noteOnRelease(entry, READY, entry.ready.line, value), toggle };
}

const OPERATIONS = { handoff, claim, push, release, review, ready };

/**
 * One step for one agent. INPUT is {op, number, parentCode, scopeId?, observed, cards, ...}; cards are the rows of
 * custodyCardsSql() and observed is {headRepository, branch, headSha, baseSha, treeSha, remoteHead, fastForward,
 * isDraft}, read from the PR and Git just before. Returns planned (run sql, compare expect), done, clear or refused.
 */
export function planCustody(input, agent, { now = Date.now() } = {}) {
  if (!input || !CUSTODY_OPS.includes(input.op) || !Array.isArray(input.cards)) invalid('custody input');
  if (input.op === 'facts') return { status: 'done', reasons: [], evidence: custodyEvidence(input.cards) };
  const writer = agentId(agent, 'agent id');
  const { number } = input;
  if (!(Number.isSafeInteger(number) && number > 0)) invalid('PR number');
  const parentCode = match(CODE, input.parentCode, 'parent code');
  const scope = input.scopeId == null ? null : match(SCOPE_ID, input.scopeId, 'scope id');
  const key = `${REPOSITORY}#${number}:${parentCode}${scope ? '/' + scope : ''}`;
  const cards = input.cards.map(card);
  const matching = cards.filter((entry) => entry.lines.has('PR-Intake-Key: ' + key));
  if (matching.length > 1) return refused('duplicate-record');
  const [entry] = matching;
  if (input.op !== 'handoff' && !entry?.custody.record) return refused('no-handoff-record');
  return OPERATIONS[input.op]({
    input,
    agent: writer,
    now,
    key,
    number,
    scope,
    parent: cards.find((value) => value.code === parentCode),
    entry,
    others: cards.filter((value) => value !== entry),
  });
}
