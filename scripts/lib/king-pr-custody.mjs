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
// Scopes of one PR share its branch, so the candidate is the newest record on any of its cards, everyone who authored
// any of them is an author, and readiness needs every open scope reviewed. A verdict is each reviewer's latest one,
// and one standing `changes` outweighs every pass.
// Who may write comes from the card's state, owner and attempt, never from text. A record is a release only while
// the card is Proposed and unowned at the record's attempt, so an expired lease is not a handoff.
//
// The card cannot stop a push: Git and King are not one transaction, so every step compares the observed remote head.
// The base is the reviewer's, not the writer's: main moves while a PR waits, so a claim or a readiness action needs
// a verdict on the base observed now.
// Recovering an expired lease does not prove the hour of silence PEDEC-46 asks for: the cards read here show no time
// of the holder's last activity. The caller establishes that and says so in `recovery`.
// Nothing here checks that a prerequisite is published (PEWORK-2222), and a plain claim_work_item by name still
// succeeds on these cards.
import { createHash } from 'node:crypto';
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

/** A record's path array inside its JSON line. Read as text: a cast would let one damaged line fail every claim. */
const PATH_ARRAY = String.raw`"paths":(\[(?:"(?:[^"\\]|\\.)*",?)*\])`;
/** overlaps() for SQL: pieces of another record's array that mean one of its paths is, holds or is inside `paths`. */
const overlapNeedles = (paths) =>
  unique(
    ...paths.map((path) => {
      const parts = path.replace(/\/$/, '').split('/');
      const own = parts.join('/');
      const holders = parts.slice(1).map((_, index) => parts.slice(0, index + 1).join('/'));
      return [
        JSON.stringify(own),
        // Open-ended: the directory itself written with a slash, and everything inside it.
        JSON.stringify(own + '/').slice(0, -1),
        ...holders.flatMap((holder) => [JSON.stringify(holder), JSON.stringify(holder + '/')]),
      ];
    })
  );

/** The JSON object after `prefix`, or null for a line that only quotes the prefix or was damaged. */
function parse(line, prefix) {
  try {
    const value = JSON.parse(line.slice(prefix.length));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

const isRecord = (value) =>
  Array.isArray(value.paths) && Array.isArray(value.deltaAuthors) && SHA.test(value.head) && CODE.test(value.parent);

function card(raw) {
  if (!raw || !CODE.test(raw.code ?? '')) invalid('card');
  // `text` is handoffCardsSql()'s column, empty for a parent that names nothing.
  const body = raw.body ?? raw.text;
  if (typeof body !== 'string') invalid('card body');
  // An expired lease that nobody has released yet is already no claim.
  const expired = ACTIVE.has(raw.state) && raw.live === false;
  const lines = body.split('\n');
  const found = (prefix, from = 0) =>
    lines
      .slice(from)
      .filter((line) => line.startsWith(prefix))
      .map((line) => ({ line, record: parse(line, prefix) }));
  const custodies = found(CUSTODY);
  // Claims since the last release: any of these agents may have authored what the branch now holds.
  const claims = found(CLAIM, lines.findLastIndex((line) => line.startsWith(CUSTODY)) + 1);
  const reviews = found(REVIEW);
  const ready = found(READY);
  const none = { line: null, record: null };
  return {
    code: raw.code,
    state: expired ? 'Proposed' : raw.state,
    owner: expired ? null : (raw.owner ?? null),
    attempt: count(raw.attempt, 'card attempt'),
    lines,
    // Only a card with a key is a custody card: elsewhere a record line is prose.
    keyed: lines.some((line) => line.startsWith('PR-Intake-Key: ')),
    // Judged only for this PR's cards, so one damaged card does not stop every other PR.
    unreadable:
      [...custodies, ...claims, ...reviews, ...ready].some((entry) => !entry.record) ||
      custodies.some((entry) => entry.record && !isRecord(entry.record)),
    custody: custodies.at(-1) ?? none,
    priorRecord: custodies.at(-2)?.record,
    claims: claims.map((entry) => entry.record).filter(Boolean),
    reviews: reviews.map((entry) => entry.record).filter(Boolean),
    ready: ready.at(-1) ?? none,
  };
}

/** Each reviewer's latest verdict on one head, oldest first. */
function standing(entry, head) {
  const latest = new Map();
  for (const review of entry.reviews.filter((one) => one.head === head)) {
    latest.delete(review.reviewer);
    latest.set(review.reviewer, review);
  }
  const verdicts = [...latest.values()];
  return {
    changes: verdicts.filter((one) => one.verdict === 'changes'),
    passes: verdicts.filter((one) => one.verdict === 'pass'),
  };
}

/** Everyone who may have authored `head`: a claim made at that same head added nothing to it. */
const authorsAt = (entries, head) =>
  unique(
    ...entries.map((entry) => [
      ...(entry.custody.record?.deltaAuthors ?? []),
      ...entry.claims.filter((claim) => claim.head !== head).map((claim) => claim.agent),
    ])
  );

/** The PR's cards across its scopes: their parents and the newest head any of them was handed. */
function pullRequestCards(cards, number) {
  const prefix = prKeyPrefix(number);
  const entries = cards.filter((entry) => entry.lines.some((line) => line.startsWith(prefix)));
  const handed = entries.filter((entry) => entry.custody.record);
  const newest = [...handed].sort((a, b) =>
    `${a.custody.record.at} ${a.code}`.localeCompare(`${b.custody.record.at} ${b.code}`)
  );
  const codes = unique(handed.map((entry) => entry.custody.record.parent));
  const parents = codes.map((code) => cards.find((entry) => entry.code === code));
  return {
    prefix,
    entries,
    handed,
    candidate: newest.at(-1)?.custody.record,
    codes,
    parentMissing: parents.includes(undefined),
    parentActive: parents.some((entry) => entry && ACTIVE.has(entry.state)),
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
const storedState = (alias) =>
  `case when ${alias}.state in ('Claimed', 'In progress') and ${alias}.claimed_until <= now() then 'Proposed' else ${alias}.state end`;
/** What the plan read of the PR's cards: code, state, attempt and every PR-Intake- line. Must match printsSql(). */
const prints = (entries) =>
  createHash('md5')
    .update(
      [...entries]
        .sort((a, b) => (a.code < b.code ? -1 : 1))
        .map(
          (entry) =>
            `${entry.code} ${entry.state} ${entry.attempt}\n` +
            entry.lines.filter((line) => line.startsWith('PR-Intake-')).join('\n')
        )
        .join('\n'),
      'utf8'
    )
    .digest('hex');
/** True while the PR's cards are still exactly those. */
const printsSql = (prefix, entries) =>
  [
    `(select md5(coalesce(string_agg(w.code || ' ' || ${storedState('w')} || ' ' || w.attempt || E'\\n' ||`,
    `    coalesce((select string_agg(u.line, E'\\n' order by u.n) from unnest(string_to_array(w.body, E'\\n')) with ordinality u(line, n) where u.line like 'PR-Intake-%'), ''),`,
    `    E'\\n' order by w.code collate "C"), '')) from work_items w where ${hasPrefixSql(prefix, 'w.body')}) = ${literal(prints(entries))}`,
  ].join('\n');
const noActiveParentSql = (codes) =>
  `not exists (select 1 from work_items p where p.code in (${codes.map(literal).join(', ')}) and p.state in ('Claimed', 'In progress') and p.claimed_until > now())`;
const append = (lines) => `body = body || E'\\n\\n' || ${literal(lines.join('\n'))}, updated_at = now()`;

/** Read-only. Every card of this PR, their parents, and every claimed custody card, for the overlap check. */
export function custodyCardsSql(number, parentCode) {
  if (!(Number.isSafeInteger(number) && number > 0)) invalid('PR number');
  match(CODE, parentCode, 'parent code');
  const parents = `${prKeyPrefix(number)}(PEWORK-(?:R7|[0-9]+))`;
  return [
    'select code, state, attempt, owner_agent_id as owner, coalesce(claimed_until > now(), false) as live, body',
    'from work_items',
    `where code = ${literal(parentCode)}`,
    `  or ${hasPrefixSql(prKeyPrefix(number), 'body')}`,
    `  or code in (select m[1] from work_items k, regexp_matches(k.body, ${literal(parents)}, 'g') m)`,
    `  or (state in ('Claimed', 'In progress') and ${hasPrefixSql(CUSTODY, 'body')} and ${hasPrefixSql('PR-Intake-Key: ', 'body')})`,
    'order by id;',
  ].join('\n');
}

/** What the review queue (PEWORK-2250) reads as handoff and review facts: one row per PR with one custody card. */
export function custodyEvidence(cards) {
  const byNumber = new Map();
  for (const entry of cards.map(card).filter((one) => one.keyed)) {
    const { record } = entry.custody;
    if (record) byNumber.set(record.number, [...(byNumber.get(record.number) ?? []), entry]);
  }
  return [...byNumber]
    .filter(([, entries]) => entries.length === 1 && !entries[0].unreadable)
    .map(([number, [entry]]) => {
      const { record } = entry.custody;
      const verdicts = standing(entry, record.head);
      const authors = authorsAt([entry], record.head);
      const review = verdicts.changes.at(-1) ?? verdicts.passes.filter((one) => !authors.includes(one.reviewer)).at(-1);
      return {
        number,
        handoff: {
          headSha: record.head,
          at: record.at,
          writer: released(entry) ? 'released' : ACTIVE.has(entry.state) ? 'active' : 'unknown',
          deltaAuthors: record.deltaAuthors,
          scope: record.scope,
        },
        ...(review && {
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
/** A finished card keeps its key, so say what the legal ways on are. */
const closed = () => ({
  ...refused('record-closed'),
  hint: 'Use a new scopeId. A card in Review can instead be given back by its holder: In progress, then Proposed.',
});
const done = (code, expect) => ({ status: 'done', reasons: [], code, ...(expect && { expect }) });
const planned = (code, expect, statements, extra = {}) => ({
  status: 'planned',
  reasons: [],
  ...(code && { code }),
  expect,
  sql: statements.join('\n'),
  ...extra,
});

/** The handoff that wrote the card's latest record, sent again: every fact it names is the one recorded. */
function repeats(entry, { input, agent, attempt, seen, scope, recovery }) {
  const { record } = entry.custody;
  const paths = unique(entry.priorRecord?.paths ?? [], pathList(input.paths, 'paths'));
  const facts = {
    actor: agent,
    actorAttempt: attempt,
    head: seen.head,
    base: seen.base,
    tree: seen.tree,
    branch: seen.branch,
    scope,
    readiness: input.readiness,
    acceptance: input.acceptance,
    proof: input.proof,
    limitations: input.limitations,
  };
  return (
    // Only a release has a disposition.
    record.disposition === undefined &&
    Object.entries(facts).every(([field, value]) => record[field] === value) &&
    (record.recovery ?? null) === recovery &&
    paths.length === record.paths.length &&
    paths.every((path) => record.paths.includes(path)) &&
    uuids(input.coAuthors ?? [], 'co-authors').every((id) => record.deltaAuthors.includes(id))
  );
}

function handoff({ input, agent, now, key, number, scope, parent, entry, pr }) {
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
  if (entry && entry.state !== 'Proposed') return closed();

  const previous = entry?.custody.record;
  // An expired claim is not cleared by asking again: it takes the same explanation as a recovery claim.
  const recovery = input.recovery === undefined ? null : text(input.recovery, 'recovery');
  if (previous && !released(entry) && !recovery) return refused('custody-unknown');
  const moved = previous && (previous.head !== seen.head || previous.tree !== seen.tree);
  // A parent in Review says who wrote, not who may write. It can be told that its handoff landed; anything else
  // takes the parent back, or a stated recovery of the author's own unreleased work.
  const fromReview = parent.state === 'Review';
  if (fromReview) {
    const back = previous && released(entry);
    if (back && repeats(entry, { input, agent, attempt: parentAttempt, seen, scope, recovery }))
      return done(entry.code);
    if (back || !recovery || (previous && previous.actor !== agent)) return refused('claim-first');
    // The record gives the PR's branch back, so no scope may have a writer or a head that nobody has recorded.
    if (pr.parentActive || pr.entries.some((one) => ACTIVE.has(one.state))) return refused('writer-active');
    const { candidate } = pr;
    if (candidate && (candidate.head !== seen.head || candidate.tree !== seen.tree)) return refused('claim-first');
  }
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
      moved ? [agent, ...entry.claims.map((claim) => claim.agent)] : [],
      uuids(input.coAuthors ?? [], 'co-authors')
    ),
    ...(recovery && { recovery }),
    at: new Date(now).toISOString(),
  };
  const line = CUSTODY + JSON.stringify(record);
  const about = text(input.about, 'about').replace(/\s+/g, ' ').trim();
  const keyLine = 'PR-Intake-Key: ' + key;
  // The state planned from, rechecked under the lock: a plan made while holding the parent does not outlive that.
  // A recovery from Review holds no lease, so the PR's cards and other parents must also still be as read.
  const held = `p.code = ${literal(parent.code)} and p.owner_agent_id = ${literal(agent)}::uuid and p.attempt = ${parentAttempt} and p.state = ${literal(parent.state)}`;
  const parentHeld = [
    `exists (select 1 from work_items p where ${held}${fromReview ? '' : ' and p.claimed_until > now()'})`,
    ...(fromReview ? [printsSql(pr.prefix, pr.entries)] : []),
    ...(fromReview && pr.codes.length ? [noActiveParentSql(pr.codes)] : []),
  ].join('\n  and ');
  const head = `PR-Intake-Head: ${key}@${seen.head}`;

  let write;
  if (entry) {
    write = [
      `update work_items set ${append([head, line])},`,
      `  evidence = case when ${hasLineSql(NOT_FOR_PICKUP, "coalesce(evidence, '')")} then evidence else concat_ws(E'\\n', evidence, ${literal(NOT_FOR_PICKUP)}) end`,
      `where code = ${literal(entry.code)} and state = 'Proposed' and attempt = ${entry.attempt} and ${isLast(CUSTODY, entry.custody.line)} and ${parentHeld}`,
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
      `where ${parentHeld} and not exists (select 1 from work_items w where ${hasLineSql(keyLine, 'w.body')})`,
    ];
  }
  // The author stops writing only in the statement that writes the record. Replayed, after the parent was taken back
  // too, it writes nothing and so moves nothing. A parent planned from Review is not moved at all.
  const stored = fromReview
    ? [...write, ';']
    : [
        'with written as (',
        ...write,
        'returning code)',
        `select (transition_work_item_fenced(p.code, ${literal(agent)}::uuid, 'Review', p.attempt)).state`,
        `from work_items p, written where ${held};`,
      ];
  return planned(entry?.code, { custody: line, parentState: 'Review' }, [
    LOCK,
    // A custody card whose lease ran out is still stored as claimed until somebody releases it.
    ...(entry ? ['select release_expired_leases();'] : []),
    ...stored,
    readback(`code = ${literal(parent.code)} or ${hasLineSql(keyLine, 'body')}`),
  ]);
}

function claim({ input, agent, entry, pr, others }) {
  const seen = observation(input.observed);
  if (ACTIVE.has(entry.state)) {
    return entry.owner === agent
      ? done(entry.code, { state: entry.state, owner: agent, attempt: entry.attempt })
      : refused('writer-active');
  }
  if (entry.state !== 'Proposed') return closed();
  // After a lost lease, taking the writer over has to be said and explained.
  const recovery = input.recovery === undefined ? null : text(input.recovery, 'recovery');
  // The branch shows what was pushed, not who pushed it. Only the holder who lost the lease can vouch for a head
  // past the one claimed, by naming the commit it pushed; anyone else would put an unknown author up for review.
  const lapsed = entry.claims.at(-1);
  const ownPush =
    recovery !== null &&
    !released(entry) &&
    lapsed?.agent === agent &&
    seen.head !== lapsed.head &&
    input.pushedSha === seen.head &&
    seen.fastForward;
  const wrong = differences(seen, ownPush ? { ...pr.candidate, head: seen.head, tree: seen.tree } : pr.candidate);
  if (wrong.length) return refused(...wrong);
  if (!released(entry) && !recovery) return refused('custody-unknown');
  const from = ownPush ? lapsed.head : pr.candidate.head;
  const findings = standing(entry, from).changes;
  if (!findings.length) return refused('no-confirmed-finding');
  if (!ownPush && !findings.some((finding) => finding.base === seen.base)) return refused('base-moved');
  if (pr.parentMissing) return refused('parent-card-missing');
  if (pr.parentActive) return refused('writer-active');
  const { paths } = entry.custody.record;
  const clash = others.find(
    (other) =>
      ACTIVE.has(other.state) &&
      other.keyed &&
      (pr.entries.includes(other) || overlaps(other.custody.record?.paths ?? [], paths))
  );
  if (clash) return refused('overlapping-writer');
  if (overlaps(pathList(input.reservedPaths ?? [], 'reserved paths'), paths)) return refused('reserved-path');

  // Repeated in the statement, so a change made since the read still refuses.
  const code = literal(entry.code);
  const who = literal(agent) + '::uuid';
  const taken =
    CLAIM + JSON.stringify({ agent, attempt: entry.attempt + 1, head: from, ...(recovery && { recovery }) });
  const needles = overlapNeedles(paths).map(literal).join(', ');
  return planned(entry.code, { state: 'In progress', owner: agent, attempt: entry.attempt + 1 }, [
    LOCK,
    'select release_expired_leases();',
    `select (claim_work_item(w.code, ${who}, ${LEASE})).code from work_items w`,
    `where w.code = ${code} and w.state = 'Proposed' and w.attempt = ${entry.attempt}`,
    `  and ${printsSql(pr.prefix, pr.entries)}`,
    `  and ${noActiveParentSql(pr.codes)}`,
    `  and not exists (select 1 from work_items o where o.code <> w.code and o.state in ('Claimed', 'In progress') and o.claimed_until > now()`,
    `    and ${hasPrefixSql('PR-Intake-Key: ', 'o.body')} and (${hasPrefixSql(pr.prefix, 'o.body')}`,
    `      or exists (select 1 from unnest(array[${needles}]) q(needle)`,
    `        where position(q.needle in substring(${lastSql(CUSTODY, 'o.body')} from ${literal(PATH_ARRAY)})) > 0)));`,
    `update work_items set ${append([taken])}`,
    `where code = ${code} and state = 'Claimed' and owner_agent_id = ${who} and attempt = ${entry.attempt + 1};`,
    `select (transition_work_item_fenced(code, ${who}, 'In progress', attempt, ${LEASE})).state from work_items`,
    `where code = ${code} and state = 'Claimed' and owner_agent_id = ${who} and attempt = ${entry.attempt + 1};`,
    readback(`code = ${code}`),
  ]);
}

const holds = (entry, agent, attempt) => ACTIVE.has(entry.state) && entry.owner === agent && entry.attempt === attempt;
/** The head the holder started from. */
const claimedHead = (entry) => entry.claims.at(-1)?.head ?? entry.custody.record.head;

/** Run this on a fresh read immediately before an ordinary, non-force push. */
function push({ input, agent, entry, pr }) {
  if (!holds(entry, agent, count(input.attempt, 'attempt'))) return refused('not-the-writer');
  if (pr.parentMissing) return refused('parent-card-missing');
  // The author can take a parent back without asking the custody card, and another scope shares the branch.
  if (pr.parentActive || pr.entries.some((other) => other !== entry && ACTIVE.has(other.state)))
    return refused('writer-active');
  const remote = match(SHA, input.observed?.remoteHead, 'observed remote head');
  // `pushedSha` is the holder's own earlier push under this claim.
  return remote === match(SHA, input.pushedSha ?? claimedHead(entry), 'pushed head')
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
  // What the holder pushed, or the head claimed when giving the work back unchanged. Anything else moved under them.
  const claimed = claimedHead(entry);
  if (match(SHA, input.pushedSha ?? claimed, 'pushed head') !== seen.head) return refused('head-moved');
  const moved = seen.head !== claimed;
  if (moved && !seen.fastForward) return refused('not-fast-forward');
  if (seen.head === previous.head && seen.tree !== previous.tree) return refused('tree-differs');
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
      moved ? [agent, ...entry.claims.map((claim) => claim.agent)] : [],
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

/** Append a review or readiness line to a released card while the PR's cards are as they were read. */
function note(entry, pr, prefix, value, { writerGuard } = {}) {
  const line = prefix + JSON.stringify(value);
  const code = literal(entry.code);
  const after = pr.entries.map((one) => (one === entry ? { ...one, lines: [...one.lines, line] } : one));
  // A readiness line is returned only while nothing has changed since, so a replay cannot toggle on a stale plan.
  const still = writerGuard
    ? `${printsSql(pr.prefix, after)} and ${noActiveParentSql(pr.codes)}`
    : hasLineSql(line, 'body');
  return planned(entry.code, { line }, [
    LOCK,
    `update work_items set ${append([line])}`,
    `where code = ${code} and state = 'Proposed' and attempt = ${entry.attempt}`,
    `  and ${printsSql(pr.prefix, pr.entries)}${writerGuard ? ` and ${noActiveParentSql(pr.codes)}` : ''};`,
    `select code, case when ${still}`,
    `  then ${literal(line)} end as line from work_items where code = ${code} and ${hasLineSql(line, 'body')};`,
  ]);
}

function review({ input, agent, now, entry, pr }) {
  const seen = observation(input.observed);
  if (!released(entry)) return refused(ACTIVE.has(entry.state) ? 'writer-active' : 'custody-unknown');
  const wrong = differences(seen, pr.candidate);
  if (wrong.length) return refused(...wrong);
  const { head } = pr.candidate;
  if (authorsAt(pr.entries, head).includes(agent)) return refused('self-review');
  if (input.verdict !== 'pass' && input.verdict !== 'changes') invalid('verdict');
  const value = {
    head,
    base: seen.base,
    scope: entry.custody.record.scope,
    verdict: input.verdict,
    reviewer: agent,
    receipt: text(input.receipt, 'receipt'),
    at: new Date(now).toISOString(),
  };
  const mine = entry.reviews.filter((one) => one.head === head && one.reviewer === agent).at(-1);
  if (mine && ['base', 'verdict', 'receipt'].every((field) => mine[field] === value[field])) return done(entry.code);
  return note(entry, pr, REVIEW, value);
}

function ready({ input, agent, now, number, entry, pr }) {
  const seen = observation(input.observed);
  if (!released(entry)) return refused(ACTIVE.has(entry.state) ? 'writer-active' : 'custody-unknown');
  const wrong = differences(seen, pr.candidate);
  if (wrong.length) return refused(...wrong);
  const { head } = pr.candidate;
  const own = entry.ready.record;
  const value = { head, base: seen.base, custodian: agent, at: new Date(now).toISOString() };
  // A hold stays until whoever placed it writes again, or that scope's head changes.
  const heldBySomeone = (one) => {
    const last = one.ready.record;
    return Boolean(last?.hold) && (last.head === one.custody.record.head || last.head === head);
  };
  if (heldBySomeone(entry) && own.custodian !== agent) return refused('intentionally-unready');
  if (input.hold !== undefined) {
    return note(entry, pr, READY, { ...value, hold: text(input.hold, 'hold') }, { writerGuard: true });
  }
  // Lifting one's own hold asks nothing of the other scopes, or two held scopes could never be lifted. It is not an
  // intent to mark the PR ready: that is the next call, which checks every scope.
  if (heldBySomeone(entry)) return note(entry, pr, READY, { ...value, lifted: true });
  // Every open scope of the PR, not only this one: they all become ready together.
  const open = pr.handed.filter((one) => one.state !== 'Done');
  if (pr.parentMissing) return refused('parent-card-missing');
  if (pr.parentActive || pr.entries.some((one) => ACTIVE.has(one.state))) return refused('writer-active');
  if (!open.every(released)) return refused('custody-unknown');
  if (open.some((one) => one !== entry && heldBySomeone(one))) return refused('intentionally-unready');
  if (open.some((one) => one.custody.record.readiness !== 'complete')) return refused('intentionally-unready');
  const authors = authorsAt(pr.entries, head);
  const verdicts = open.map((one) => standing(one, head));
  if (verdicts.some((one) => one.changes.length)) return refused('unresolved-finding');
  const passes = verdicts.map((one) => one.passes.filter((pass) => !authors.includes(pass.reviewer)));
  if (passes.some((one) => !one.length)) return refused('review-missing');
  if (passes.some((one) => !one.some((pass) => pass.base === seen.base))) return refused('base-moved');
  if (typeof seen.draft !== 'boolean') invalid('observed draft');
  // Someone's toggle landed, whatever reply was lost: nothing left to do.
  if (!seen.draft) return done(entry.code);
  const toggle = `gh pr ready ${number} -R Bohdanus/ph`;
  const intends = (last) => last && !last.hold && !last.lifted && last.head === head && last.base === seen.base;
  const waiting = open
    .map((one) => one.ready.record)
    .some((last) => intends(last) && last.custodian !== agent && now - Date.parse(last.at) < CUSTODIAN_SILENCE_MS);
  if (waiting) return refused('another-custodian');
  if (intends(own) && own.custodian === agent) {
    const { line } = entry.ready;
    const still = `${printsSql(pr.prefix, pr.entries)} and ${noActiveParentSql(pr.codes)}`;
    return planned(
      entry.code,
      { line },
      [
        `select code, case when ${still}`,
        `  then ${lastSql(READY, 'body')} end as line from work_items where code = ${literal(entry.code)};`,
      ],
      { toggle }
    );
  }
  // Run the toggle only after the readback shows this line: of two workers, one write lands.
  return { ...note(entry, pr, READY, value, { writerGuard: true }), toggle };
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
  const matching = cards.filter((entry) => entry.lines.includes('PR-Intake-Key: ' + key));
  if (matching.length > 1) return refused('duplicate-record');
  const [entry] = matching;
  const pr = pullRequestCards(cards, number);
  if (pr.entries.some((one) => one.unreadable)) return refused('record-unreadable');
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
    pr,
    others: cards.filter((value) => value !== entry),
  });
}
