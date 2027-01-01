// PEWORK-2250: which open PRs need a reviewer or a repair now, and whether the next free worker should take one.
// Pure: no API, Git, database or clock access. It claims and writes nothing.
//
// Input: the --handoff input (see lib/king-pr-handoff.mjs), with pullRequests acquired with
// QUEUE_PULL_REQUEST_FIELDS. cards/cardTotal are needed for any row to become actionable.
// An evidence row may also carry these caller-checked facts about its PR:
//   priority: 'P0'..'P3'
//   handoff: {headSha, at, writer: 'released'|'active'|'unknown', deltaAuthors: [id, ...], scope?}
//   review: {headSha, baseSha, scope?, verdict: 'pass'|'changes', reviewer, receipt}
//   finding: {headSha, receipt}                       a confirmed material defect
//   ci: {headSha, baseSha, state: 'green'|'pending'|'attributable-red'|'infra-red', receipt}
//   blocked: 'reason'                                 held, cancelled, overlapping or divergent
//   delivery: as in lib/king-pr-intake.mjs
// Receipts are caller assertions. A fact that is missing or not understood never makes a row actionable
// or ready. GitHub's check rollup can veto a green receipt but cannot stand in for one, because it does not
// say which checks are required.
// The writer claim is handoff.writer and the PR's own ticket (a PR-Intake-Key line). A card that only mentions
// the PR does not override a stated 'released'.
import { exactDelivery, normalizePr, optionalSha, REPOSITORY } from './king-pr-intake.mjs';
import { MAX_SNAPSHOT_AGE_MS, normalizeCard, PULL_REQUEST_FIELDS, pullRequest } from './king-pr-handoff.mjs';

export const QUEUE_PULL_REQUEST_FIELDS = PULL_REQUEST_FIELDS + ',mergeable,statusCheckRollup';
/** In the order the report lists them. */
export const LANES = Object.freeze([
  'needs-repair',
  'needs-review',
  'ci-waiting',
  'publish-ready',
  'unknown',
  'blocked-draft',
  'superseded-delivered',
]);
const ACTIONABLE = new Set(['needs-repair', 'needs-review']);
export const AGED_MINUTES = 30;
const UNRANKED = 4;
/** Reasons of an unknown row that no answer can turn into review or repair work at the same head. */
const NEVER_REVIEW_WORK = new Set(['mergeability-unknown']);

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
/** Known priority first, then known age, oldest first. Unknown never counts as P0 or as zero minutes. */
const byUrgency = (a, b) =>
  priorityRank(a.priority) - priorityRank(b.priority) || (b.ageMinutes ?? -1) - (a.ageMinutes ?? -1);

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
  if (!/^[0-9a-f]{40}$/.test(handoff.headSha ?? '')) return ['unknown', 'handoff-incomplete'];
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

  const scope = handoff.scope ?? null;
  const { review, finding, ci } = facts;
  const reviewer = isText(review?.reviewer) ? identity(review.reviewer) : null;
  const independent = reviewer !== null && !authors.some((author) => identity(author) === reviewer);
  const reviewsThisHead = review?.headSha === head && (review.scope ?? null) === scope && isText(review.receipt);
  const repair =
    finding?.headSha === head && isText(finding.receipt)
      ? 'confirmed-finding'
      : reviewsThisHead && review.verdict === 'changes'
        ? 'review-changes'
        : ci?.headSha === head && ci.state === 'attributable-red' && isText(ci.receipt)
          ? 'attributable-ci-failure'
          : null;
  if (repair) {
    return pr.headRepository === REPOSITORY ? ['needs-repair', repair] : ['blocked-draft', 'repair-head-in-fork'];
  }
  const passed = reviewsThisHead && review.verdict === 'pass' && independent && review.baseSha === pr.baseSha;
  if (!passed) {
    const revised = review && (review.headSha !== head || (reviewer !== null && !independent));
    return ['needs-review', revised ? 'delta-review' : 'review'];
  }
  if (pr.draft) return ['blocked-draft', 'draft-ready-check'];
  if (ci?.headSha !== head || !isText(ci.receipt)) {
    return ['ci-waiting', checks === 'failed' ? 'ci-red-unattributed' : 'ci-receipt-missing'];
  }
  if (ci.state === 'infra-red') return ['ci-waiting', 'ci-infra-red'];
  if (ci.state === 'pending') return ['ci-waiting', 'ci-pending'];
  if (ci.state !== 'green') return ['ci-waiting', 'ci-state-unknown'];
  if (ci.baseSha !== pr.baseSha) return ['ci-waiting', 'ci-receipt-for-another-base'];
  if (checks !== 'passed') return ['ci-waiting', 'ci-checks-not-observed-passing'];
  if (mergeable !== 'MERGEABLE') return ['unknown', 'mergeability-unknown'];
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
  const origin = optionalSha(input.originTip, 'origin main tip');
  const mirror = optionalSha(input.mirrorTip, 'mirror main tip');
  const tips = { origin, mirror, paired: origin !== null && origin === mirror };

  const pulls = new Map();
  const conflicts = new Set();
  for (const raw of input.pullRequests) {
    const pr = normalizePr(pullRequest(raw, new Map()), null);
    const entry = {
      pr,
      checks: observedChecks(raw.statusCheckRollup),
      mergeable: typeof raw.mergeable === 'string' ? raw.mergeable : 'UNKNOWN',
    };
    const previous = pulls.get(pr.number);
    if (previous && JSON.stringify(previous) !== JSON.stringify(entry)) conflicts.add(pr.number);
    pulls.set(pr.number, entry);
  }

  const reasons = [];
  if (!fresh) reasons.push('snapshot-not-fresh');
  if (!Number.isSafeInteger(input.pullRequestLimit) || input.pullRequests.length >= input.pullRequestLimit)
    reasons.push('pull-request-list-may-be-truncated');
  if (!cardsComplete) reasons.push('card-list-incomplete');
  if (conflicts.size) reasons.push('conflicting-pull-request-records');
  const inventoryComplete = reasons.length === 0;

  const rows = [...pulls.values()].map(({ pr, checks, mergeable }) => {
    const { number } = pr;
    const facts = { ...evidence.get(number) };
    if (facts.handoff) {
      const at = STAMP.test(facts.handoff.at ?? '') ? Date.parse(facts.handoff.at) : NaN;
      facts.handoff = {
        ...facts.handoff,
        ageMinutes: at <= acquiredAt ? Math.floor((acquiredAt - at) / 60_000) : null,
      };
    }
    const markerCards = cards.filter((card) => [...card.keys.values()].some((entry) => entry.number === number));
    const conflicting = conflicts.has(number);
    const [lane, reason] = !fresh
      ? ['unknown', 'snapshot-not-fresh']
      : conflicting
        ? ['unknown', 'conflicting-pr-records']
        : laneFor({ pr, facts, markerCards, cardsComplete, checks, mergeable, tips });
    return {
      lane,
      reason,
      number,
      headSha: conflicting ? null : pr.headSha,
      baseSha: conflicting ? null : pr.baseSha,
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
 * PEDEC-57/58 demand rule for one free worker at a safe checkpoint: review/repair, implementation, idle, or
 * unknown. It is advice only and never preempts or claims.
 *
 * reviews: queue rows (only needs-review and needs-repair are work). implementations: the whole list [{priority,
 * ageMinutes, eligible, root?}], or null when it was not read; only `eligible: true` is work. freeAgents: the
 * workers actually free, or null. lastLane/consecutive: this tier's recent picks. rootUnstaffed: the P0 root
 * lacks a worker. inventoryComplete: both queues were read in full, so counts and ages may show pressure.
 *
 * Order: P0 beats anything that is not P0. A known review priority beats a lower or unknown implementation
 * priority. A known higher implementation priority beats the review, except that a review of unknown priority is
 * not known to be lower, so those still press. Otherwise: the unstaffed root, then the turn after two picks of
 * one lane (other lane's oldest wait >= 30 minutes), then actionable reviews >= free workers, or the oldest
 * actionable review waiting > 30 minutes. Review advice carries the PR number to take.
 *
 * A P0 implementation is let through whatever the review queue hides. Otherwise the answer is unknown when
 * there is no actionable review and the queue is incomplete or stale, or when an unknown row, taken as work,
 * would turn the advice into review.
 */
export function chooseNextWork({
  reviews,
  implementations = null,
  freeAgents = null,
  lastLane = null,
  consecutive = 0,
  rootUnstaffed = false,
  inventoryComplete = false,
}) {
  const pick = (next, reason, row) => ({ next, reason, ...(row?.number && { number: row.number }) });
  const actionable = reviews.filter((row) => ACTIONABLE.has(row.lane)).sort(byUrgency);
  if (!Array.isArray(implementations)) {
    // Nothing outranks P0, but an unstaffed root might tie with it.
    return actionable[0]?.priority === 'P0' && !rootUnstaffed
      ? pick('review', 'p0-review', actionable[0])
      : pick('unknown', 'implementation-queue-unknown');
  }
  const eligible = implementations.filter((item) => item.eligible === true).sort(byUrgency);
  const implementation = eligible[0];
  const workRank = priorityRank(implementation?.priority);

  /** The rule over a given set of review work, most urgent first. */
  const decide = (work) => {
    const review = work[0];
    if (!review) {
      if (implementation) return pick('implementation', 'no-actionable-review');
      return implementations.some((item) => typeof item.eligible !== 'boolean')
        ? pick('unknown', 'implementation-eligibility-unknown')
        : pick('idle', 'nothing-eligible');
    }
    if (!implementation) return pick('review', 'no-eligible-implementation', review);

    const reviewRank = priorityRank(review.priority);
    if (workRank === 0 && reviewRank !== 0) return pick('implementation', 'higher-priority');
    if (reviewRank < workRank) return pick('review', 'higher-priority', review);
    let waiting = work;
    if (reviewRank > workRank) {
      waiting = work.filter((row) => priorityRank(row.priority) === UNRANKED);
      if (!waiting.length) return pick('implementation', 'higher-priority');
    }
    if (rootUnstaffed && implementation.root) return pick('implementation', 'root-unstaffed');
    if (lastLane === 'review' && consecutive >= 2 && oldestAge(eligible) >= AGED_MINUTES)
      return pick('implementation', 'aged-implementation-turn');
    if (lastLane === 'implementation' && consecutive >= 2 && oldestAge(waiting) >= AGED_MINUTES)
      return pick('review', 'aged-review-turn', waiting[0]);
    if (inventoryComplete === true) {
      if (Number.isSafeInteger(freeAgents) && freeAgents >= 0 && waiting.length >= Math.max(1, freeAgents))
        return pick('review', 'review-demand-meets-capacity', waiting[0]);
      if (oldestAge(waiting) > AGED_MINUTES) return pick('review', 'oldest-review-aged', waiting[0]);
    }
    return pick('implementation', 'normal-next-implementation');
  };

  const advice = decide(actionable);
  if (workRank === 0) return advice;
  if (!actionable.length && inventoryComplete !== true) return pick('unknown', 'review-queue-unknown');
  // Would the rows nobody can judge change the answer if they were work? An unknown wait may be a long one.
  const hidden = reviews
    .filter((row) => row.lane === 'unknown' && !NEVER_REVIEW_WORK.has(row.reason))
    .map((row) => ({ ...row, ageMinutes: row.ageMinutes ?? Number.MAX_SAFE_INTEGER }));
  const possible = decide([...actionable, ...hidden].sort(byUrgency));
  return advice.next !== 'review' && possible.next === 'review' ? pick('unknown', 'review-queue-unknown') : advice;
}

/** Lanes with nothing to pick up are listed by reason, so a worker does not read a line for each. */
const LISTED_BY_REASON = new Set(['blocked-draft', 'superseded-delivered']);

/** The compact form a worker reads. Every PR appears once. */
export function formatReviewQueue(report) {
  const show = (value) => value ?? '?';
  const counts = report.counts
    ? LANES.map((lane) => lane + '=' + report.counts.lanes[lane]).join(' ')
    : 'unknown (' + report.reasons.join(', ') + ')';
  const byReason = new Map();
  for (const row of report.rows.filter((row) => LISTED_BY_REASON.has(row.lane))) {
    const key = row.lane + ' | ' + row.reason;
    byReason.set(key, [...(byReason.get(key) ?? []), row.number]);
  }
  return [
    `PR queue ${report.repository} acquired ${show(report.acquiredAt)}`,
    `counts: ${counts}`,
    `oldest actionable minutes: ${show(report.oldestActionableAgeMinutes)}`,
    ...(report.next
      ? [`next: ${report.next.next}${report.next.number ? ' PR ' + report.next.number : ''} (${report.next.reason})`]
      : []),
    'lane | pr | head | priority | age-min | checks | reason',
    ...report.rows
      .filter((row) => !LISTED_BY_REASON.has(row.lane))
      .map((row) =>
        [
          row.lane,
          row.number,
          show(row.headSha?.slice(0, 12)),
          show(row.priority),
          show(row.ageMinutes),
          row.checks,
          row.reason,
        ].join(' | ')
      ),
    ...[...byReason].map(([key, numbers]) => `${key} | ${numbers.length}: ${numbers.join(' ')}`),
  ].join('\n');
}
