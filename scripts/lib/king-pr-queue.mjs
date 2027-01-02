// PEWORK-2250: which open PRs need a reviewer, a repair or a handoff now, and whether the next free worker should
// take one.
// Pure: no API, Git, database or clock access. It claims and writes nothing.
//
// Input: the --handoff input (see lib/king-pr-handoff.mjs), with pullRequests acquired with
// QUEUE_PULL_REQUEST_FIELDS. cards/cardTotal are needed for any row to become actionable.
//
// Evidence must be shown to be complete, never assumed: evidenceInventoryComplete: true says the source read to
// its last page, and every open PR, one with nothing to report included, has an evidence row with
//   coverage: {repository, number, headSha, baseSha, acquiredAt, outcome: 'complete'|'no-handoff',
//     receipt: {id, readRange: {repository, number, headSha, baseSha, complete: true}}}
// naming this exact head and base and this acquisition. 'no-handoff' says none was observed and goes with a row
// without one; 'complete' goes with a row that has one. A handoff that is neither absent, null nor an object, or a
// field this module and the classifier do not know, is no observation either. Any other PR is unknown and none of
// its facts count. An input whose PR list may be truncated, or names a PR twice, can hide a PR of any priority.
//
// A covered row may also carry these caller-checked facts about its PR:
//   priority: 'P0'..'P3'
//   handoff: {headSha, at, writer: 'released'|'active'|'unknown', deltaAuthors: [id, ...], scope?, finished?}
//   review: {headSha, baseSha, scope?, verdict: 'pass'|'changes', reviewer, receipt}
//   finding: {headSha, baseSha, scope?, receipt}    a confirmed material defect
//   ci: {headSha, baseSha, state: 'green'|'pending'|'attributable-red'|'infra-red', receipt, mergeTree?}
//   blocked: 'reason'                                 held, cancelled, overlapping or divergent
//   delivery: as in lib/king-pr-intake.mjs
// Receipts are caller assertions. A fact that is missing or not understood never makes a row actionable
// or ready. GitHub's check rollup can veto a green receipt but cannot stand in for one, because it does not
// say which checks are required. A review, finding or CI failure counts only for the exact head, scope and
// base it names, and publish-ready also needs that base to be the tip of both mains.
// A finding about this head that lacks its base, scope or receipt, or was recorded against an earlier base, is not
// repair work by itself, but keeps the head from becoming ready until the caller confirms it or stops sending it.
// ready-handoff (a reviewed draft whose handoff says finished: true) and publish-ready name a next step for
// whoever is authorised to take it. Neither grants permission to mark ready, merge or publish, and both need a
// handoff scope. publish-ready also needs the tree the green run checked (ci.mergeTree).
// The writer claim is handoff.writer and the PR's own ticket (a PR-Intake-Key line). A card that only mentions
// the PR does not override a stated 'released'.
import { exactDelivery, normalizePr, optionalSha, REPOSITORY } from './king-pr-intake.mjs';
import { MAX_SNAPSHOT_AGE_MS, normalizeCard, PULL_REQUEST_FIELDS, pullRequest } from './king-pr-handoff.mjs';

export const QUEUE_PULL_REQUEST_FIELDS = PULL_REQUEST_FIELDS + ',mergeable,statusCheckRollup';
/** In the order the report lists them. */
export const LANES = Object.freeze([
  'needs-repair',
  'needs-review',
  'ready-handoff',
  'publish-ready',
  'ci-waiting',
  'unknown',
  'blocked-draft',
  'superseded-delivered',
]);
const ACTIONABLE = new Set(['needs-repair', 'needs-review', 'ready-handoff', 'publish-ready']);
/** The advice for an actionable lane other than review and repair, and every advice that takes a queue row. */
const HANDOFF_NEXT = { 'ready-handoff': 'ready-handoff', 'publish-ready': 'publish-handoff' };
const DELIVERY_NEXT = new Set(['review', ...Object.values(HANDOFF_NEXT)]);
export const AGED_MINUTES = 30;
const UNRANKED = 4;
const UNREAD = 'evidence-not-covered';
/** Unknown rows whose own facts, priority included, were never established. Any of them may be P0. */
const UNVERIFIED = new Set([UNREAD, 'conflicting-pr-records']);
/** Reasons of an unknown row that no answer can turn into work at the same head while the reason stands. */
const NEVER_ACTIONABLE = new Set(['main-tips-differ']);
const SHA = /^[0-9a-f]{40}$/;
/** What an evidence row may hold: the facts read here and those of the classifier, which shares the input. */
const EVIDENCE_KEYS = new Set(
  'number coverage priority handoff review finding ci blocked delivery observedHeadSha kind ancestry lead'.split(' ')
);
const SCOPE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ITEM_KEYS = ['number', 'code', 'attempt', 'lane', 'priority', 'headSha', 'baseSha', 'scope', 'tree'];
const ALTERNATIVES = 4;

const PRIORITY = /^P[0-3]$/;
const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const PENDING = new Set(['QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING', 'REQUESTED', 'EXPECTED']);
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

const isText = (value) => typeof value === 'string' && value.trim().length > 0;
const priorityRank = (priority) => (PRIORITY.test(priority ?? '') ? Number(priority[1]) : UNRANKED);
const identity = (value) => value.trim().toLowerCase();
/** The longest known wait, or -1 when none is known. */
const oldestAge = (items) => Math.max(-1, ...items.map((item) => item.ageMinutes).filter(Number.isFinite));
/**
 * Known priority first, then known age, oldest first; unknown never counts as P0 or as zero minutes. Equal items
 * go by PR number or card code, so the input order decides nothing.
 */
const byUrgency = (a, b) =>
  priorityRank(a.priority) - priorityRank(b.priority) ||
  (b.ageMinutes ?? -1) - (a.ageMinutes ?? -1) ||
  (a.number ?? 0) - (b.number ?? 0) ||
  String(a.code ?? '').localeCompare(String(b.code ?? ''), 'en', { numeric: true });

/** What GitHub shows for the head. "passed" is not "every required check passed". */
export function observedChecks(rollup) {
  if (!Array.isArray(rollup)) return 'unknown';
  if (!rollup.length) return 'none';
  let pending = false;
  let unknown = false;
  for (const check of rollup) {
    const state =
      check?.__typename === 'StatusContext' || check?.status === undefined
        ? check?.state
        : check.status === 'COMPLETED'
          ? check.conclusion
          : check.status;
    if (FAILED.has(state)) return 'failed';
    if (PENDING.has(state)) pending = true;
    else if (!PASSED.has(state)) unknown = true;
  }
  return pending ? 'pending' : unknown ? 'unknown' : 'passed';
}

/** Whether the evidence source positively read exactly this head and base in this acquisition. */
function covers(row, pr, acquiredAt) {
  const names = (at) =>
    String(at?.repository).toLowerCase() === REPOSITORY &&
    at.number === pr.number &&
    at.headSha === pr.headSha &&
    at.baseSha === pr.baseSha;
  const coverage = row?.coverage;
  if (!names(coverage) || !Object.keys(row).every((key) => EVIDENCE_KEYS.has(key))) return false;
  const none = row.handoff === undefined || row.handoff === null;
  return (
    (none || typeof row.handoff === 'object') &&
    STAMP.test(coverage.acquiredAt ?? '') &&
    Date.parse(coverage.acquiredAt) === acquiredAt &&
    coverage.outcome === (none ? 'no-handoff' : 'complete') &&
    isText(coverage.receipt?.id) &&
    names(coverage.receipt.readRange) &&
    coverage.receipt.readRange.complete === true
  );
}

/** What a finding says about this head and scope, or null when it is about another head or scope. */
function findingState(finding, pr, scope) {
  if (finding === undefined || finding === null) return null;
  const incomplete = 'finding-incomplete';
  if (!SHA.test(finding.headSha ?? '')) return incomplete;
  if (finding.headSha !== pr.headSha) return null;
  const named = finding.scope ?? null;
  if (named === null ? scope !== null : typeof named !== 'string' || !SCOPE_ID.test(named)) return incomplete;
  if (named !== scope) return null;
  if (!isText(finding.receipt) || !SHA.test(finding.baseSha ?? '')) return incomplete;
  return finding.baseSha === pr.baseSha ? 'confirmed-finding' : 'finding-for-another-base';
}

/** Lane and reason of one exact head. The first matching rule wins. */
function laneFor({ pr, facts, markerCards, cardsComplete, checks, mergeable, tips }) {
  const head = pr.headSha;
  const proof = facts.delivery;
  if (proof && proof.headSha === head) {
    const delivered = tips.paired && exactDelivery(facts, pr, tips.origin, tips.mirror);
    return delivered ? ['superseded-delivered', delivered.kind] : ['unknown', 'delivery-proof-incomplete'];
  }
  if (facts.blocked) return ['blocked-draft', 'blocked'];
  const handoff = facts.handoff;
  if (!handoff) return ['blocked-draft', pr.draft ? 'draft-without-handoff' : 'no-handoff-record'];
  if (pr.baseRef !== 'main') return ['blocked-draft', 'base-not-main'];
  const scope = handoff.scope ?? null;
  if (!SHA.test(handoff.headSha ?? '') || (scope !== null && !SCOPE_ID.test(scope)))
    return ['unknown', 'handoff-incomplete'];
  if (handoff.headSha !== head) return ['blocked-draft', 'head-moved-since-handoff'];
  if (!pr.headRepository) return ['unknown', 'head-repository-unavailable'];
  const authors = Array.isArray(handoff.deltaAuthors) ? handoff.deltaAuthors : [];
  if (!authors.length || !authors.every(isText)) return ['unknown', 'handoff-author-unknown'];
  if (handoff.ageMinutes === null) return ['unknown', 'handoff-time-unknown'];
  if (mergeable === 'CONFLICTING') return ['blocked-draft', 'merge-conflict'];
  if (handoff.writer === 'active' || markerCards.some((card) => card.custody === 'active'))
    return ['blocked-draft', 'writer-active'];
  if (!cardsComplete) return ['unknown', 'card-inventory-incomplete'];
  if (handoff.writer !== 'released' || markerCards.some((card) => card.custody === 'unknown'))
    return ['unknown', 'writer-custody-unknown'];

  const { review, finding, ci } = facts;
  const reviewer = isText(review?.reviewer) ? identity(review.reviewer) : null;
  const independent = reviewer !== null && !authors.some((author) => identity(author) === reviewer);
  const reviewsThisHead = review?.headSha === head && (review.scope ?? null) === scope && isText(review.receipt);
  // An independent review of this exact head, scope and base.
  const reviewHolds = reviewsThisHead && independent && review.baseSha === pr.baseSha;
  const defect = findingState(finding, pr, scope);
  const redOnThisBase =
    ci?.headSha === head && ci.baseSha === pr.baseSha && ci.state === 'attributable-red' && isText(ci.receipt);
  const repair =
    defect === 'confirmed-finding'
      ? defect
      : reviewHolds && review.verdict === 'changes'
        ? 'review-changes'
        : redOnThisBase
          ? 'attributable-ci-failure'
          : null;
  if (repair) {
    return pr.headRepository === REPOSITORY ? ['needs-repair', repair] : ['blocked-draft', 'repair-head-in-fork'];
  }
  if (!(reviewHolds && review.verdict === 'pass')) {
    const revised = review && (review.headSha !== head || (reviewer !== null && !independent));
    return ['needs-review', revised ? 'delta-review' : 'review'];
  }
  // A new review and run do not answer a defect recorded on this same head.
  if (defect) return ['unknown', defect];
  if (pr.draft) {
    if (handoff.finished !== true) return ['blocked-draft', 'draft-ready-check'];
    return scope === null ? ['blocked-draft', 'handoff-scope-missing'] : ['ready-handoff', 'reviewed-finished-draft'];
  }
  if (ci?.headSha !== head || !isText(ci.receipt)) {
    return ['ci-waiting', checks === 'failed' ? 'ci-red-unattributed' : 'ci-receipt-missing'];
  }
  if (ci.baseSha !== pr.baseSha) return ['ci-waiting', 'ci-receipt-for-another-base'];
  if (ci.state === 'infra-red') return ['ci-waiting', 'ci-infra-red'];
  if (ci.state === 'pending') return ['ci-waiting', 'ci-pending'];
  if (ci.state !== 'green') return ['ci-waiting', 'ci-state-unknown'];
  if (checks !== 'passed') return ['ci-waiting', 'ci-checks-not-observed-passing'];
  if (mergeable !== 'MERGEABLE') return ['unknown', 'mergeability-unknown'];
  if (!tips.origin || !tips.mirror) return ['unknown', 'main-tip-unavailable'];
  if (!tips.paired) return ['unknown', 'main-tips-differ'];
  // GitHub's recorded base can trail main, and evidence about it says nothing of the merge that would happen now.
  if (pr.baseSha !== tips.origin) return ['ci-waiting', 'base-behind-main'];
  if (scope === null) return ['blocked-draft', 'handoff-scope-missing'];
  if (!SHA.test(ci.mergeTree ?? '')) return ['ci-waiting', 'ci-merge-tree-missing'];
  return ['publish-ready', 'reviewed-and-green'];
}

/**
 * One row per open PR. Ages are measured from the handoff to `acquiredAt`, so the same input gives the same rows;
 * `now` only decides whether the input is too old to use. Counts are null when the acquisition is incomplete.
 */
export function projectReviewQueue(input, { now = Date.now() } = {}) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.pullRequests) || !Array.isArray(input.evidence)) {
    throw new TypeError('Invalid queue input.');
  }
  const evidence = new Map();
  for (const row of input.evidence) {
    if (!row || !Number.isSafeInteger(row.number) || row.number <= 0 || evidence.has(row.number)) {
      throw new TypeError('Invalid queue input: one evidence row per pull request number.');
    }
    evidence.set(row.number, row);
  }
  const acquiredAt = STAMP.test(input.acquiredAt ?? '') ? Date.parse(input.acquiredAt) : NaN;
  const fresh = acquiredAt <= now + 60_000 && now - acquiredAt <= MAX_SNAPSHOT_AGE_MS;
  const cardsComplete = Array.isArray(input.cards) && input.cardTotal === input.cards.length;
  const cards = (Array.isArray(input.cards) ? input.cards : []).map(normalizeCard);
  if (new Set(cards.map((card) => card.code)).size !== cards.length)
    throw new TypeError('Invalid queue input: duplicate card code.');
  const origin = optionalSha(input.originTip, 'origin main tip');
  const mirror = optionalSha(input.mirrorTip, 'mirror main tip');
  const tips = { origin, mirror, paired: origin !== null && origin === mirror };

  const pulls = new Map();
  const conflicts = new Set();
  // Pages that overlap have moved under the read and may have skipped a PR, so the Map size proves nothing.
  let repeated = false;
  for (const raw of input.pullRequests) {
    const pr = normalizePr(pullRequest(raw, new Map()), null);
    const entry = {
      pr,
      checks: observedChecks(raw.statusCheckRollup),
      mergeable: typeof raw.mergeable === 'string' ? raw.mergeable : 'UNKNOWN',
    };
    const previous = pulls.get(pr.number);
    if (previous) repeated = true;
    if (previous && JSON.stringify(previous) !== JSON.stringify(entry)) conflicts.add(pr.number);
    pulls.set(pr.number, entry);
  }

  const reasons = [];
  if (!fresh) reasons.push('snapshot-not-fresh');
  const truncated =
    !Number.isSafeInteger(input.pullRequestLimit) || input.pullRequests.length >= input.pullRequestLimit;
  if (truncated) reasons.push('pull-request-list-may-be-truncated');
  if (repeated) reasons.push('pull-request-records-repeated');
  const unlistedPullRequestsPossible = truncated || repeated;
  if (!cardsComplete) reasons.push('card-list-incomplete');
  if (conflicts.size) reasons.push('conflicting-pull-request-records');
  if (input.evidenceInventoryComplete !== true) reasons.push('evidence-inventory-incomplete');
  const unread = new Set(
    [...pulls.values()]
      .map(({ pr }) => pr)
      .filter((pr) => !conflicts.has(pr.number) && !covers(evidence.get(pr.number), pr, acquiredAt))
      .map((pr) => pr.number)
  );
  if (unread.size) reasons.push('evidence-coverage-incomplete');
  const inventoryComplete = reasons.length === 0;

  const rows = [...pulls.values()].map(({ pr, checks, mergeable }) => {
    const { number } = pr;
    const conflicting = conflicts.has(number);
    const facts = conflicting || unread.has(number) ? {} : { ...evidence.get(number) };
    if (facts.handoff) {
      const at = STAMP.test(facts.handoff.at ?? '') ? Date.parse(facts.handoff.at) : NaN;
      facts.handoff = {
        ...facts.handoff,
        ageMinutes: at <= acquiredAt ? Math.floor((acquiredAt - at) / 60_000) : null,
      };
    }
    const markerCards = cards.filter((card) => [...card.keys.values()].some((entry) => entry.number === number));
    const [lane, reason] = !fresh
      ? ['unknown', 'snapshot-not-fresh']
      : conflicting
        ? ['unknown', 'conflicting-pr-records']
        : unread.has(number)
          ? ['unknown', UNREAD]
          : laneFor({ pr, facts, markerCards, cardsComplete, checks, mergeable, tips });
    return {
      lane,
      reason,
      number,
      headSha: conflicting ? null : pr.headSha,
      baseSha: conflicting ? null : pr.baseSha,
      scope: SCOPE_ID.test(facts.handoff?.scope ?? '') ? facts.handoff.scope : null,
      ...(lane === 'publish-ready' && { tree: facts.ci.mergeTree }),
      priority: PRIORITY.test(facts.priority ?? '') ? facts.priority : null,
      ageMinutes: facts.handoff?.ageMinutes ?? null,
      draft: conflicting ? null : pr.draft,
      checks: conflicting ? 'unknown' : checks,
      url: 'https://github.com/' + REPOSITORY + '/pull/' + number,
    };
  });
  rows.sort((a, b) => LANES.indexOf(a.lane) - LANES.indexOf(b.lane) || byUrgency(a, b) || a.number - b.number);

  const actionable = rows.filter((row) => ACTIONABLE.has(row.lane));
  const tally = (names, of) => Object.fromEntries(names.map((name) => [name, rows.filter(of(name)).length]));
  return {
    repository: REPOSITORY,
    acquiredAt: Number.isNaN(acquiredAt) ? null : new Date(acquiredAt).toISOString(),
    inventoryComplete,
    unlistedPullRequestsPossible,
    reasons,
    counts: inventoryComplete
      ? {
          lanes: tally(LANES, (lane) => (row) => row.lane === lane),
          actionableByPriority: tally(
            ['P0', 'P1', 'P2', 'P3', 'unknown'],
            (priority) => (row) => ACTIONABLE.has(row.lane) && (row.priority ?? 'unknown') === priority
          ),
        }
      : null,
    oldestActionableAgeMinutes:
      inventoryComplete && actionable.length ? Math.max(...actionable.map((row) => row.ageMinutes)) : null,
    evidenceWithoutOpenPr: [...evidence.keys()].filter((number) => !pulls.has(number)).sort((a, b) => a - b),
    rows,
  };
}

/**
 * PEDEC-57/58 demand rule for one free worker at a safe checkpoint: review/repair, ready-handoff, publish-handoff,
 * implementation, idle, or unknown. It is advice only and never preempts, claims or grants a permission. Advice to
 * take work carries `item`, the exact one to take: re-read it and claim it through the supported route, not the
 * first line of a report. "Review" below means every actionable queue row, the two handoffs included, in lastLane
 * too.
 *
 * reviews: queue rows (only the ACTIONABLE lanes are work). implementations: the whole list [{code,
 * attempt?, priority, ageMinutes, eligible, root?}], or null when it was not read; only `eligible: true` is work.
 * freeAgents: the workers actually free, or null. lastLane/consecutive: this tier's recent picks. rootUnstaffed:
 * the P0 root lacks a worker. inventoryComplete: both queues were read in full, so counts and ages may show
 * pressure. unlistedPossible: the PR list may have left one out (the report's unlistedPullRequestsPossible).
 *
 * Order: P0 beats anything that is not P0. A known review priority beats a lower or unknown implementation
 * priority. A known higher implementation priority beats the review, except that a review of unknown priority is
 * not known to be lower, so those still press. Otherwise, in turn:
 * - the unstaffed root, which is taken ahead of older work of its own tier;
 * - fairness within the tier: after two picks of one lane, the other when work of its chosen tier has waited 30
 *   minutes;
 * - global pressure from the whole review lane: actionable reviews >= free workers, or any of them waiting more
 *   than 30 minutes. The item taken is still the most urgent one.
 *
 * A P0 implementation is let through whatever the review queue hides. Otherwise the answer is unknown when
 * there is no actionable review and the queue is incomplete or stale, or when an unknown row, taken as work,
 * would turn the advice into review. A row whose evidence was not covered, and any PR the list may have left out,
 * is taken as possible P0 work.
 */
export function chooseNextWork({
  reviews,
  implementations = null,
  freeAgents = null,
  lastLane = null,
  consecutive = 0,
  rootUnstaffed = false,
  inventoryComplete = false,
  unlistedPossible = false,
}) {
  const pick = (next, reason, item) => ({
    next,
    reason,
    ...(item && {
      item: Object.fromEntries(ITEM_KEYS.filter((key) => item[key] !== undefined).map((key) => [key, item[key]])),
    }),
  });
  const take = (reason, row) => pick(HANDOFF_NEXT[row.lane] ?? 'review', reason, row);
  const turnLane = DELIVERY_NEXT.has(lastLane) ? 'review' : lastLane;
  const actionable = reviews.filter((row) => ACTIONABLE.has(row.lane)).sort(byUrgency);
  if (!Array.isArray(implementations)) {
    // Nothing outranks P0, but an unstaffed root might tie with it.
    return actionable[0]?.priority === 'P0' && !rootUnstaffed
      ? take('p0-review', actionable[0])
      : pick('unknown', 'implementation-queue-unknown');
  }
  const eligible = implementations.filter((item) => item.eligible === true).sort(byUrgency);
  const workRank = priorityRank(eligible[0]?.priority);
  // The root is looked up across its whole tier, before age orders it.
  const root = rootUnstaffed
    ? eligible.find((item) => item.root && priorityRank(item.priority) === workRank)
    : undefined;
  const implementation = root ?? eligible[0];
  const inTier = (items, rank) => items.filter((item) => priorityRank(item.priority) === rank);

  /** The rule over a given set of review work, most urgent first. */
  const decide = (work) => {
    const review = work[0];
    if (!review) {
      if (implementation) return pick('implementation', 'no-actionable-review', implementation);
      return implementations.some((item) => typeof item.eligible !== 'boolean')
        ? pick('unknown', 'implementation-eligibility-unknown')
        : pick('idle', 'nothing-eligible');
    }
    if (!implementation) return take('no-eligible-implementation', review);
    const build = (reason) => pick('implementation', reason, implementation);

    const reviewRank = priorityRank(review.priority);
    if (workRank === 0 && reviewRank !== 0) return build('higher-priority');
    if (reviewRank < workRank) return take('higher-priority', review);
    let waiting = work;
    if (reviewRank > workRank) {
      waiting = inTier(work, UNRANKED);
      if (!waiting.length) return build('higher-priority');
    }
    if (root) return build('root-unstaffed');
    if (turnLane === 'review' && consecutive >= 2 && oldestAge(inTier(eligible, workRank)) >= AGED_MINUTES)
      return build('aged-implementation-turn');
    const tier = inTier(waiting, priorityRank(waiting[0].priority));
    if (turnLane === 'implementation' && consecutive >= 2 && oldestAge(tier) >= AGED_MINUTES)
      return take('aged-review-turn', waiting[0]);
    if (inventoryComplete === true) {
      if (Number.isSafeInteger(freeAgents) && freeAgents >= 0 && waiting.length >= Math.max(1, freeAgents))
        return take('review-demand-meets-capacity', waiting[0]);
      if (oldestAge(waiting) > AGED_MINUTES) return take('oldest-review-aged', waiting[0]);
    }
    return build('normal-next-implementation');
  };

  const advice = decide(actionable);
  if (workRank === 0) return advice;
  if (!actionable.length && inventoryComplete !== true) return pick('unknown', 'review-queue-unknown');
  // Would the rows nobody can judge change the answer if they were work? An unknown wait may be a long one.
  const hidden = reviews
    .filter((row) => row.lane === 'unknown' && !NEVER_ACTIONABLE.has(row.reason))
    .map((row) => ({
      ...row,
      ...(UNVERIFIED.has(row.reason) && { priority: 'P0' }),
      ageMinutes: row.ageMinutes ?? Number.MAX_SAFE_INTEGER,
    }));
  if (unlistedPossible) hidden.push({ lane: 'unknown', priority: 'P0', ageMinutes: Number.MAX_SAFE_INTEGER });
  const possible = decide([...actionable, ...hidden].sort(byUrgency));
  return !DELIVERY_NEXT.has(advice.next) && DELIVERY_NEXT.has(possible.next)
    ? pick('unknown', 'review-queue-unknown')
    : advice;
}

/**
 * The compact form a worker reads: counts, the exact item to take, a histogram of every row and a few other
 * actionable rows. It stays this size however long the queue is; `full` (`--full`) ends with every row instead of
 * the few, and `--json` is the whole report.
 */
export function formatReviewQueue(report, { full = false } = {}) {
  const show = (value) => value ?? '?';
  const describe = (row) =>
    [
      'PR ' + row.number,
      row.lane,
      row.reason,
      show(row.priority),
      show(row.ageMinutes) + 'm',
      'head ' + show(row.headSha),
      'base ' + show(row.baseSha),
      'scope ' + (row.scope ?? '-'),
      ...(row.tree ? ['tree ' + row.tree] : []),
    ].join(' | ');
  const counts = report.counts
    ? LANES.map((lane) => lane + '=' + report.counts.lanes[lane]).join(' ')
    : 'unknown (' + report.reasons.join(', ') + ')';
  const { next, reason, item } = report.next ?? {};
  const selected = DELIVERY_NEXT.has(next) ? report.rows.find((row) => row.number === item.number) : undefined;
  const histogram = new Map();
  for (const row of report.rows) {
    const key = row.lane + '/' + row.reason;
    histogram.set(key, (histogram.get(key) ?? 0) + 1);
  }
  const others = report.rows.filter((row) => ACTIONABLE.has(row.lane) && row !== selected).sort(byUrgency);
  return [
    `PR queue ${report.repository} acquired ${show(report.acquiredAt)}`,
    `counts: ${counts}`,
    `oldest actionable minutes: ${show(report.oldestActionableAgeMinutes)}`,
    ...(next ? [`next: ${next} (${reason})`] : []),
    ...(selected ? ['take: ' + describe(selected)] : []),
    ...(selected && HANDOFF_NEXT[selected.lane]
      ? ['handoff only: gives no permission to mark ready, merge or publish; re-read the proof first']
      : []),
    ...(next === 'implementation' && item.code
      ? [`take: ${item.code} | attempt ${show(item.attempt)} | ${show(item.priority)}`]
      : []),
    `rows seen: ${report.rows.length}${report.inventoryComplete ? '' : ' (inventory incomplete)'}: ` +
      [...histogram].map(([key, total]) => key + '=' + total).join(', '),
    'not listed: small changes published locally without a PR, so publish-ready is not the whole publisher queue',
    ...(full
      ? report.rows.map((row) => 'row: ' + describe(row))
      : others.slice(0, ALTERNATIVES).map((row) => (selected ? 'also: ' : 'actionable: ') + describe(row))),
    ...(!full && others.length > ALTERNATIVES
      ? [`${others.length - ALTERNATIVES} more actionable; --full or --json lists every row`]
      : []),
  ].join('\n');
}
