// PEWORK-1534: connects the PR recovery report to King's ordinary replenishment. Pure: no API, Git or database
// calls. The existing coordination loop gathers the input, reads the plan and runs the SQL with its own access.
// Nothing here claims, closes, reassigns or changes the state of a card.
//
// Input: {
//   acquiredAt, originTip, mirrorTip,
//   pullRequests: `gh pr list` objects (PULL_REQUEST_FIELDS), pullRequestLimit: the --limit used,
//   cards, cardTotal: the result of handoffCardsSql(),
//   evidence: the classifier's evidence rows, each may add `kind`, `lead.scopeId` and `lead.distinctFrom`,
//   priority?: 'P0'..'P3'
// }
// A ticket is recognised by the exact line `PR-Intake-Key: <key>`, never by its title. Any other card that names
// the PR, a ticket for another scope included, holds a new ticket back until the lead lists it in `distinctFrom`.
// Notes go into a card's body, and ticket markers are read only from there: commit ids in `evidence` make the
// dispatch check treat a card as delivered, which is why only the delivery note is written to it.
import { classifyOpenPullRequests, REPOSITORY } from './king-pr-intake.mjs';

export const MAX_SNAPSHOT_AGE_MS = 30 * 60_000;
export const PULL_REQUEST_FIELDS =
  'number,state,isDraft,headRefOid,baseRefOid,baseRefName,updatedAt,author,headRepository,headRepositoryOwner';

export const CODE = /^PEWORK-(?:[1-9][0-9]{0,15}|R7)$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SCOPE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const KEY = /^bohdanus\/ph#([1-9][0-9]{0,5}):PEWORK-(?:[1-9][0-9]{0,15}|R7)(?:\/[a-z0-9][a-z0-9-]{0,31})?$/;
const ACTIVE_STATES = new Set(['Claimed', 'In progress', 'Ready for publication']);
const MODES = { 'actionable-unowned-lead': 'deliver', 'actionable-draft-review-lead': 'review' };
const CREATE_LOCK = 'king-work-item-create';
// The words the documented picking query skips a card for (docs/SUPABASE-WORKFLOW.md).
const UNPICKABLE = /\bhold\b|not eligible|ineligible|withdrawn/i;
// Card references, spelled once for the card query and for the reader of its result. Over-matching only holds a
// ticket back. Postgres writes the start of a word \m, JavaScript \b. A dash joins numbers only when tight.
const PR_LINK = String.raw`(?:bohdanus/ph#|pull/)([0-9]{1,6})`;
// Markdown around the number (**, backticks, brackets) and "no." are part of the spelling.
const TICK = '`';
const PR_WORD = String.raw`(?:PRs?|pull[\s-]+requests?)[\s:#([*.` + TICK + String.raw`-]*(?:no\.?[\s#]*)?`;
const PR_GAP = String.raw`[\s#*` + TICK + ']*';
const PR_JOIN = String.raw`(?:[\s*` + TICK + String.raw`]*(?:[/,+&](?:\s*(?:and|or|&))?|and|or)|[-–])`;
const PR_LIST = String.raw`[0-9]{1,6}(?:` + PR_JOIN + PR_GAP + '(?:PRs?)?' + PR_GAP + '[0-9]{1,6})*';
const SQL_REFERENCE = PR_LINK.replace('([0-9]{1,6})', '[0-9]{1,6}') + '|' + String.raw`\m` + PR_WORD + PR_LIST;

function invalid(label) {
  throw new TypeError('Invalid ' + label + '.');
}
function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(label);
  return value;
}
function array(value, label) {
  if (!Array.isArray(value)) invalid(label);
  return value;
}

/** PR numbers a card names, lists such as "PR55/57" and ranges such as "PRs 6-9" included. */
export function referencedPullRequests(text) {
  const found = new Set();
  for (const match of text.matchAll(new RegExp(PR_LINK, 'gi'))) found.add(Number(match[1]));
  for (const match of text.matchAll(new RegExp(String.raw`\b` + PR_WORD + '(' + PR_LIST + ')', 'gi'))) {
    for (const digits of match[1].match(/[0-9]+/g)) found.add(Number(digits));
    if (!/^(?:PRs|pull[\s-]+requests)/i.test(match[0])) continue;
    for (const [, low, high] of match[1].matchAll(/([0-9]+)[-–]#?([0-9]+)/g)) {
      for (let n = Number(low) + 1; n < Number(high) && Number(high) - Number(low) <= 50; n += 1) found.add(n);
    }
  }
  return found;
}

/** The marker lines this planner wrote into a card. Later lines win, so evidence overrides the body. */
function markers(text) {
  const keys = new Map();
  const at = (key) => {
    if (!keys.has(key)) keys.set(key, { number: Number(KEY.exec(key)[1]), ticket: false, head: null, mode: null });
    return keys.get(key);
  };
  for (const line of text.split('\n').map((value) => value.replace(/\r$/, ''))) {
    let match;
    if ((match = /^PR-Intake-Key: (\S+)$/.exec(line)) && KEY.test(match[1])) at(match[1]).ticket = true;
    else if ((match = /^PR-Intake-Head: (\S+)@([0-9a-f]{40})$/.exec(line)) && KEY.test(match[1]))
      at(match[1]).head = match[2];
    else if ((match = /^PR-Intake-Mode: (\S+) (review|deliver)$/.exec(line)) && KEY.test(match[1]))
      at(match[1]).mode = match[2];
  }
  for (const [key, entry] of keys) if (!entry.ticket) keys.delete(key);
  return keys;
}

function normalizeCard(raw) {
  const card = record(raw, 'card');
  if (!CODE.test(card.code ?? '') || typeof card.text !== 'string') invalid('card');
  const owner = card.owner ?? null;
  const keys = markers(card.text);
  const refs = referencedPullRequests(card.text);
  for (const entry of keys.values()) refs.add(entry.number);
  // A blocked card's custody cannot be read from its row, so it stays unknown and holds its PR.
  const custody =
    owner === null ? 'unowned' : ACTIVE_STATES.has(card.state) ? 'active' : card.state === 'Blocked' ? 'unknown' : null;
  return {
    code: card.code,
    state: card.state,
    attempt: card.attempt,
    owner,
    custody: custody ?? 'released',
    text: card.text,
    lines: new Set(card.text.split('\n').map((value) => value.replace(/\r$/, ''))),
    keys,
    refs,
  };
}

function pullRequest(raw, kinds) {
  const pr = record(raw, 'pull request');
  const owner = pr.headRepositoryOwner?.login;
  const name = pr.headRepository?.name;
  const dependency = /^(?:app\/)?dependabot(?:\[bot\])?$/.test(pr.author?.login ?? '');
  return {
    repository: REPOSITORY,
    number: pr.number,
    state: String(pr.state ?? '').toLowerCase(),
    headSha: pr.headRefOid,
    headRepository: owner && name ? owner + '/' + name : null,
    baseSha: pr.baseRefOid,
    baseRef: pr.baseRefName,
    draft: pr.isDraft,
    updatedAt: pr.updatedAt,
    // Only the bot's identity or a reviewer's explicit statement gives a kind; a title never does.
    kind: dependency ? 'dependency' : (kinds.get(pr.number) ?? 'unknown'),
  };
}

/** The heads a ticket has been noted as delivered at. */
function deliveredHeads(card, key) {
  const prefix = `PR-Intake-Note: delivered ${key}@`;
  return [...card.lines].filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));
}

function leadDetails(number, lead) {
  const scopeId = lead.scopeId ?? null;
  if (scopeId !== null && !SCOPE_ID.test(scopeId)) invalid('lead scopeId');
  if (!CODE.test(lead.parentCode ?? '')) invalid('lead parentCode');
  const distinct = new Set(array(lead.distinctFrom ?? [], 'lead distinctFrom'));
  for (const code of distinct) if (!CODE.test(code)) invalid('lead distinctFrom');
  return {
    parentCode: lead.parentCode,
    distinct,
    key: REPOSITORY + '#' + number + ':' + lead.parentCode + (scopeId ? '/' + scopeId : ''),
  };
}

function ticket({ number, row, lead, key, mode, distinct, priority }) {
  const verb = mode === 'review' ? 'Review and qualify' : 'Deliver';
  const scope = lead.scope.replace(/\s+/g, ' ').trim();
  const title = `[PR${number}-INTAKE] ${verb} ${scope}`;
  const body = [
    `${priority} | ${verb} one bounded scope of PR${number} ${row.url} at ${row.headSha}, parent ${lead.parentCode}.`,
    ...(mode === 'review'
      ? [
          'Draft: review only. Do not land or publish it. An incomplete or held draft stays a draft; a reviewed, complete',
          'head is marked ready only by the custodian that `--custody` records.',
        ]
      : []),
    '',
    'Scope: ' + scope,
    ...(lead.changedPaths
      ? ['Changed paths:', ...lead.changedPaths.map((path) => '- ' + path)]
      : ['Changed paths: not recorded; derive them from the exact head before claiming.']),
    `Receipts: scope ${lead.scopeReceipt}; ownership ${lead.ownershipReceipt}`,
    ...(distinct.size ? ['Reviewed as distinct from: ' + [...distinct].sort().join(', ')] : []),
    '',
    'Required evidence:',
    ...lead.requiredEvidence.map((line) => '- ' + line),
    '',
    'PR-Intake-Key: ' + key,
    `PR-Intake-Head: ${key}@${row.headSha}`,
    `PR-Intake-Mode: ${key} ${mode}`,
  ].join('\n');
  const points = Array.from(title);
  return {
    kind: 'create',
    number,
    key,
    mode,
    title: points.length > 120 ? points.slice(0, 117).join('').trimEnd() + '...' : title,
    body,
  };
}

/** Turn one complete, fresh acquisition into King actions. Anything incomplete or stale plans nothing. */
export function planPullRequestHandoff(input, { now = Date.now() } = {}) {
  record(input, 'input');
  const priority = input.priority ?? 'P2';
  if (!/^P[0-3]$/.test(priority)) invalid('priority');
  const pulls = array(input.pullRequests, 'pullRequests');
  const cards = array(input.cards, 'cards').map(normalizeCard);
  const evidence = new Map();
  for (const row of array(input.evidence, 'evidence')) {
    record(row, 'evidence row');
    // A number typed as text would otherwise match no pull request and be dropped without a word.
    if (!Number.isSafeInteger(row.number) || row.number <= 0) invalid('evidence number');
    evidence.set(row.number, row);
  }
  if (evidence.size !== input.evidence.length) invalid('evidence: one row per pull request');
  const acquiredAt = Date.parse(input.acquiredAt);
  const reasons = [];
  if (!Number.isSafeInteger(input.pullRequestLimit) || pulls.length >= input.pullRequestLimit)
    reasons.push('pull-request-list-may-be-truncated');
  if (input.cardTotal !== cards.length) reasons.push('card-list-incomplete');
  if (!(acquiredAt <= now + 60_000 && now - acquiredAt <= MAX_SNAPSHOT_AGE_MS)) reasons.push('snapshot-not-fresh');
  if (!input.originTip || !input.mirrorTip) reasons.push('main-tip-unavailable');
  const nothing = { status: 'unknown', reasons, actions: [], held: [], skipped: [] };
  if (reasons.length) return nothing;

  const kinds = new Map([...evidence.values()].map((row) => [row.number, row.kind]).filter(([, kind]) => kind));
  const prs = pulls.map((raw) => pullRequest(raw, kinds));
  const open = new Set(prs.map((pr) => pr.number));
  const byCode = new Map(cards.map((card) => [card.code, card]));
  if (byCode.size !== cards.length) invalid('cards: duplicate code');

  const mappingsFor = (number, withheld = new Set()) => {
    const parent = evidence.get(number)?.lead?.parentCode;
    return cards
      .filter((card) => !withheld.has(card.code) && (card.refs.has(number) || card.code === parent))
      .map((card) => {
        const own = [...card.keys.values()].find((entry) => entry.number === number);
        return { number, code: card.code, role: card.code === parent ? 'parent' : 'child', headSha: own?.head ?? null };
      });
  };
  const classify = (subset, mappings) => {
    const mapped = new Set(mappings.map((mapping) => mapping.code));
    return classifyOpenPullRequests({
      repository: REPOSITORY,
      prInventoryComplete: true,
      kingInventoryComplete: true,
      mappingInventoryComplete: true,
      originTip: input.originTip,
      mirrorTip: input.mirrorTip,
      prs: subset,
      cards: cards
        .filter((card) => mapped.has(card.code))
        .map(({ code, state, attempt, owner, custody }) => ({ code, state, attempt, owner, custody })),
      mappings,
      evidence: [...new Set(subset.map((pr) => pr.number))].map((n) => evidence.get(n)).filter(Boolean),
    });
  };
  // A list that repeats a number is judged by the classifier, so map each number once.
  const report = classify(
    prs,
    [...open].flatMap((number) => mappingsFor(number))
  );
  if (!report.inventoryComplete) return { ...nothing, reasons: ['conflicting-pull-request-records'] };

  const actions = [];
  const held = [];
  const skipped = [];
  const stamp = new Date(acquiredAt).toISOString();
  const noted = (card, type, key, headSha, lines, { message, once = false, column = 'body' } = {}) => {
    const marker = `PR-Intake-Note: ${type} ${key}@${headSha}` + (once ? '' : ' ' + stamp);
    if (card.lines.has(marker)) return;
    // The message goes first: if only one of the two lands, the next run still sees what is left to do.
    if (message && UUID.test(card.owner ?? ''))
      actions.push({
        kind: 'route',
        code: card.code,
        to: card.owner,
        dedupeKey: `pr-intake:${type}:${key}@${headSha}`,
        subject: message + ' under ' + card.code,
        body: lines.join('\n') + '\nNo claim or state was changed.',
      });
    actions.push({
      kind: 'note',
      note: type,
      column,
      code: card.code,
      key,
      marker,
      text: [marker, ...lines].join('\n'),
    });
  };
  for (const row of report.rows) {
    const { number, headSha } = row;
    for (const card of cards) {
      for (const [key, entry] of card.keys) {
        if (entry.number !== number) continue;
        if (entry.head !== headSha) {
          noted(
            card,
            'head',
            key,
            headSha,
            [
              `PR${number} moved from ${entry.head} to ${headSha}. Review, test and readiness evidence recorded for the old head does not cover the new one.`,
              `PR-Intake-Head: ${key}@${headSha}`,
            ],
            { message: `PR${number} head changed` }
          );
        }
        const finished = card.state === 'Done' || deliveredHeads(card, key).length > 0;
        if (entry.mode === 'deliver' && row.draft === true && !finished) {
          noted(
            card,
            'draft',
            key,
            headSha,
            [
              `PR${number} is a draft again. This replaces "deliver" above: review only, and do not land or publish it.`,
              `PR-Intake-Mode: ${key} review`,
            ],
            { message: `PR${number} is a draft again` }
          );
        }
        // Judged alone: another card's owner or block must not leave a delivered ticket on offer.
        const proof = evidence.get(number)?.delivery;
        if (proof && entry.head === headSha) {
          const alone = classify(
            prs.filter((pr) => pr.number === number),
            mappingsFor(number, new Set(cards.filter((other) => other !== card).map((other) => other.code)))
          ).rows[0];
          if (alone.disposition !== 'known-delivered-or-superseded') continue;
          // One PR can carry several scopes, so a proof counts only for the ticket it names.
          if (proof.key !== key) {
            held.push({ number, key, reason: 'delivery-proof-names-another-scope', cards: [card.code] });
            continue;
          }
          const { kind, commitSha, scopeReceipt, reviewReceipt, ciReceipt } = alone.delivery;
          noted(
            card,
            'delivered',
            key,
            headSha,
            [
              `Not eligible for pickup: ${kind} by ${commitSha} on both mains. Scope ${scopeReceipt}; review ${reviewReceipt}; CI ${ciReceipt}. The card owner decides its state.`,
            ],
            // In evidence, where the picking query and the dispatch check both stop offering the card.
            { once: true, column: 'evidence' }
          );
        }
      }
    }

    const offered = evidence.get(number)?.lead;
    if (!offered) {
      skipped.push({
        number,
        disposition: row.disposition,
        reason: row.reason,
        cards: row.mappings.map((m) => m.code),
      });
      continue;
    }
    const { key, distinct, parentCode } = leadDetails(number, offered);
    const parent = byCode.get(parentCode);
    const ticketOfThisPr = (card) => [...card.keys.values()].some((entry) => entry.number === number);
    if (!parent) {
      held.push({ number, key, reason: 'parent-card-missing', cards: [parentCode] });
      continue;
    }
    if (ticketOfThisPr(parent)) {
      // A ticket under a ticket of the same PR would be the same work twice.
      held.push({ number, key, reason: 'parent-is-a-ticket-for-this-pr', cards: [parentCode] });
      continue;
    }
    const existing = cards.find((card) => card.keys.has(key));
    // Cards the reviewer named as another scope. A card someone is working cannot be named away unless it is a
    // ticket of this planner's, whose key already says which scope it holds.
    const withheld = new Set(
      cards
        .filter(
          (card) =>
            card.code !== parentCode &&
            // An existing ticket is judged on its own: the other tickets of its PR do not stand in its way.
            ((existing && ticketOfThisPr(card)) ||
              (distinct.has(card.code) && (card.custody !== 'active' || ticketOfThisPr(card))))
        )
        .map((card) => card.code)
    );
    const unreviewed = cards
      .filter((card) => card.code !== parentCode && card.refs.has(number) && !withheld.has(card.code))
      .map((card) => card.code);
    if (!existing && unreviewed.length) {
      held.push({ number, key, reason: 'unreviewed-reference', cards: unreviewed });
      continue;
    }
    if (existing && deliveredHeads(existing, key).some((head) => head !== headSha)) {
      // Its evidence keeps it unpickable, so a later head would otherwise wait forever without a word.
      held.push({ number, key, reason: 'delivered-ticket-is-parked', cards: [existing.code] });
      continue;
    }
    const probe = classify(
      prs.filter((pr) => pr.number === number),
      mappingsFor(number, withheld)
    ).rows[0];
    const mode = MODES[probe.disposition];
    const lead = probe.lead ?? probe.reviewLead;
    if (!mode) {
      skipped.push({
        number,
        disposition: existing ? 'ticket-exists' : probe.disposition,
        reason: probe.reason,
        cards: [...withheld],
      });
      continue;
    }
    const action = ticket({ number, row, lead, key, mode, distinct, priority });
    if (UNPICKABLE.test(action.body)) {
      // The picking query would skip the ticket forever, so say so instead of creating it.
      held.push({ number, key, reason: 'wording-would-hide-the-ticket', cards: [] });
    } else if (!existing) {
      actions.push(action);
    } else {
      const entry = existing.keys.get(key);
      if (!(mode === 'deliver' && entry.mode === 'review' && entry.head === headSha)) {
        skipped.push({ number, disposition: 'ticket-exists', reason: probe.reason, cards: [existing.code] });
      } else if (existing.state !== 'Proposed' || existing.custody !== 'unowned') {
        // A claimed or finished review ticket cannot be handed out again from here, and a second one would be a copy.
        held.push({ number, key, reason: 'ready-but-ticket-not-open', cards: [existing.code] });
      } else {
        noted(existing, 'ready', key, headSha, [
          `PR${number} is no longer a draft. This replaces "review only" above: deliver this scope at ${headSha}: ${lead.scope}`,
          `PR-Intake-Mode: ${key} deliver`,
        ]);
      }
    }
  }
  for (const card of cards) {
    for (const [key, entry] of card.keys) {
      // Closed is not proof of delivery or replacement, so this only asks for that proof.
      const settled = card.state === 'Done' || deliveredHeads(card, key).length > 0;
      if (!open.has(entry.number) && !settled)
        held.push({ number: entry.number, key, reason: 'pr-not-open', cards: [card.code] });
    }
  }
  return { status: 'planned', reasons: report.refsPaired ? [] : ['main-tips-differ'], actions, held, skipped };
}

/** One statement, so the count and the rows cannot disagree unless the reply was cut short. */
export function handoffCardsSql(parentCodes = []) {
  for (const code of parentCodes) if (!CODE.test(code)) invalid('parent code');
  const parents = parentCodes.map((code) => literal(code)).join(', ');
  return [
    "select json_build_object('cardTotal', count(*), 'cards', coalesce(json_agg(json_build_object(",
    "  'code', code, 'state', state, 'attempt', attempt, 'owner', owner_agent_id, 'text', text) order by id), '[]'::json))",
    "from (select id, code, state, attempt, owner_agent_id, concat_ws(E'\\n',",
    `    (select string_agg(m[1], E'\\n') from regexp_matches(whole, ${literal(SQL_REFERENCE)}, 'gi') m),`,
    "    (select string_agg(line, E'\\n' order by n) from unnest(string_to_array(body, E'\\n'))",
    "       with ordinality u(line, n) where line like 'PR-Intake-%'),",
    "    (select string_agg(line, E'\\n') from unnest(string_to_array(coalesce(evidence, ''), E'\\n')) u(line)",
    "       where line like 'PR-Intake-Note: delivered %')) as text",
    "  from (select *, title || E'\\n' || body || E'\\n' || coalesce(evidence, '') as whole from work_items) w) c",
    "where text <> ''" + (parents ? ' or code in (' + parents + ')' : '') + ';',
  ].join('\n');
}

export function literal(value) {
  if (typeof value !== 'string' || value.includes('\0')) invalid('text');
  return "'" + value.replaceAll("'", "''") + "'";
}
const hasLine = (column, line) => `${literal(line)} = any(string_to_array(coalesce(${column}, ''), E'\\n'))`;

/**
 * Each statement is safe to send again after a lost reply: a create returns no row once its key exists, a note is
 * appended once, and a message is deduplicated. The create lock serialises callers that use this SQL, so two of them
 * cannot both pass the duplicate check.
 */
export function handoffSql(action, agentId) {
  if (!UUID.test(agentId ?? '')) invalid('agent id');
  const agent = literal(agentId) + '::uuid';
  if (action.kind === 'create') {
    return [
      `select pg_advisory_xact_lock(hashtextextended(${literal(CREATE_LOCK)}, 0));`,
      // No code column: the server assigns codes and refuses an insert that names one.
      'insert into work_items (title, body, state, created_by, lane)',
      `select ${literal(action.title)}, ${literal(action.body)}, 'Proposed', ${agent}, 'Orchestration / delivery'`,
      `where not exists (select 1 from work_items w where ${hasLine('w.body', 'PR-Intake-Key: ' + action.key)})`,
      'returning code;',
    ].join('\n');
  }
  if (action.kind === 'note') {
    if (action.column !== 'body' && action.column !== 'evidence') invalid('note column');
    return [
      `update work_items set ${action.column} = coalesce(${action.column}, '') || E'\\n\\n' || ${literal(action.text)}, updated_at = now()`,
      `where code = ${literal(action.code)} and not (${hasLine(action.column, action.marker)})`,
      'returning code;',
    ].join('\n');
  }
  if (action.kind === 'route') {
    return (
      `select (post_message_once(${literal(action.dedupeKey)}, ${agent}, 'agent', ${literal(action.to)}::uuid, null, ` +
      `'UPDATE', ${literal(action.subject)}, ${literal(action.body)}, ${literal(action.code)}, null, null)).code;`
    );
  }
  return invalid('action');
}
