/**
 * Prototype review-queue planning and worker logic for a proposed King-board drain. This module exposes the board interface
 * and an in-memory implementation of the proposed RPC semantics; it does not itself connect to the live King board.
 *
 * It is written against a small `board` interface (claimReview / renewReview / submitReview / releaseReview) whose
 * semantics are the ones docs/REVIEW-QUEUE-PROPOSAL.md asks the King schema to provide as SQL functions. Until that
 * migration is applied, `createMemoryBoard` implements the same rules in memory for tests. Enabling the proposal would
 * need both an adapter for the four board calls and the separately described review callback.
 *
 * WHAT MAKES IT RELIABLE
 *  - one lease per review (`reviewer`, `until`, `attempt`); a dead reviewer's lease expires and the ticket returns to the
 *    queue, because nothing waits on the reviewer to say it gave up;
 *  - every write carries the attempt number it was claimed under (a fence), so a reviewer that lost its lease cannot
 *    record a verdict over its successor's;
 *  - a verdict is submitted once and is idempotent: the same verdict from the same attempt is accepted again as a no-op;
 *  - a ticket that fails review attempts `maxAttempts` times is parked as `needs-human`, not retried forever;
 *  - a reviewer never gets a ticket it owns, and a shared-writer lane is reviewed by one reviewer at a time.
 */

export const DEFAULT_LEASE_MS = 20 * 60 * 1000;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const MAX_REVIEWERS = 4;
/** A write refused because the caller no longer holds the review lease at the attempt it claimed. */
export class FencedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FencedError';
  }
}

export const VERDICTS = Object.freeze(['approved', 'changes']);

const codeNumber = (code) => Number(String(code).replace(/^\D+/, '')) || 0;
const time = (value) =>
  typeof value === 'number' ? value : value instanceof Date ? value.getTime() : Date.parse(value);

/** Whether a review lease on `row` is live at `now`. */
export function reviewLeaseLive(row, now) {
  return (
    row.state === 'Review' &&
    Boolean(row.reviewer) &&
    Number.isFinite(time(row.reviewUntil)) &&
    time(row.reviewUntil) > now
  );
}

export function rankQueue(rows) {
  // A row with no recorded entry time sorts first, as `order by review_entered_at nulls first` does in SQL.
  const entered = (row) => (Number.isFinite(time(row.reviewEnteredAt)) ? time(row.reviewEnteredAt) : -Infinity);
  return [...rows].sort((a, b) => {
    const [ea, eb] = [entered(a), entered(b)];
    if (ea !== eb) return ea < eb ? -1 : 1;
    return codeNumber(a.code) - codeNumber(b.code);
  });
}

/**
 * Why `row` cannot be reviewed by `reviewer` right now, or `null` when it can.
 * `liveExclusiveLanes` is the set of exclusive lanes that already have a live review lease.
 */
export function ineligibleReason(row, reviewer, now, { maxAttempts, exclusiveLanes, liveExclusiveLanes }) {
  if (row.state !== 'Review') return 'not-in-review';
  if (row.owner === reviewer) return 'own-ticket';
  if (row.verdict === 'needs-human') return 'needs-human';
  if ((row.attempts ?? 0) >= maxAttempts) return 'attempts-exhausted';
  if (reviewLeaseLive(row, now)) return 'leased';
  if (row.lane && exclusiveLanes.has(row.lane) && liveExclusiveLanes.has(row.lane)) return 'lane-busy';
  return null;
}

/**
 * Plan one round: hand each reviewer up to `perReviewer` tickets, oldest first, round-robin so the oldest tickets are
 * spread across reviewers instead of piling onto the first one. Pure: it reads rows and returns the plan.
 */
export function planReviewRound(
  rows,
  reviewers,
  { now = Date.now(), perReviewer = 1, maxAttempts = DEFAULT_MAX_ATTEMPTS, exclusiveLanes = [] } = {}
) {
  if (!Array.isArray(reviewers) || reviewers.length === 0 || reviewers.length > MAX_REVIEWERS) {
    throw new RangeError(`planReviewRound: reviewers must name 1 to ${MAX_REVIEWERS} agents`);
  }
  if (new Set(reviewers).size !== reviewers.length) throw new RangeError('planReviewRound: duplicate reviewer');
  if (!Number.isInteger(perReviewer) || perReviewer < 1 || perReviewer > 5) {
    throw new RangeError('planReviewRound: perReviewer must be an integer from 1 to 5');
  }
  const exclusive = new Set(exclusiveLanes);
  const liveExclusiveLanes = new Set(
    rows.filter((row) => row.lane && exclusive.has(row.lane) && reviewLeaseLive(row, now)).map((row) => row.lane)
  );
  const assignments = Object.fromEntries(reviewers.map((reviewer) => [reviewer, []]));
  const skipped = new Map();
  const taken = new Set();
  const options = { maxAttempts, exclusiveLanes: exclusive, liveExclusiveLanes };
  const queue = rankQueue(rows);
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const reviewer of reviewers) {
      if (assignments[reviewer].length >= perReviewer) continue;
      const row = queue.find((candidate) => {
        if (taken.has(candidate.code)) return false;
        const reason = ineligibleReason(candidate, reviewer, now, options);
        if (reason === 'own-ticket') return false; // eligible for another reviewer, so it is not "skipped"
        if (reason) {
          skipped.set(candidate.code, reason);
          return false;
        }
        return true;
      });
      if (!row) continue;
      taken.add(row.code);
      assignments[reviewer].push(row.code);
      if (row.lane && exclusive.has(row.lane)) liveExclusiveLanes.add(row.lane);
      progressed = true;
    }
  }
  for (const code of taken) skipped.delete(code);
  for (const candidate of queue) {
    if (taken.has(candidate.code) || skipped.has(candidate.code)) continue;
    if (reviewers.every((reviewer) => ineligibleReason(candidate, reviewer, now, options) === 'own-ticket')) {
      skipped.set(candidate.code, 'own-ticket');
    }
  }
  return { assignments, skipped: Object.fromEntries(skipped) };
}

/**
 * In-memory board with the semantics the SQL functions are specified to have. Rows use the camelCase shape of
 * `planReviewRound`. `clock` is injectable so lease expiry can be tested without waiting.
 */
export function createMemoryBoard(
  rows,
  { clock = Date.now, maxAttempts = DEFAULT_MAX_ATTEMPTS, exclusiveLanes = [] } = {}
) {
  const table = new Map(rows.map((row) => [row.code, { attempts: 0, ...row }]));
  const exclusive = new Set(exclusiveLanes);
  const held = (code, reviewer, attempt) => {
    const row = table.get(code);
    return row &&
      row.state === 'Review' &&
      row.reviewer === reviewer &&
      row.attempts === attempt &&
      reviewLeaseLive(row, clock())
      ? row
      : null;
  };
  // What release_expired_review_leases does in SQL: a dead lease is cleared, and a ticket whose last allowed attempt
  // died is parked for a human instead of sitting in Review forever with no reviewer able to claim it.
  const sweep = (now) => {
    for (const row of table.values()) {
      if (row.state === 'Review' && row.reviewer && !reviewLeaseLive(row, now)) {
        row.reviewer = null;
        row.reviewUntil = null;
        if (row.attempts >= maxAttempts) row.verdict = 'needs-human';
      }
    }
  };
  return {
    rows: table,
    async claimReview({ reviewer, limit = 1, leaseMs = DEFAULT_LEASE_MS }) {
      const now = clock();
      sweep(now);
      const claimed = [];
      for (let i = 0; i < limit; i += 1) {
        const live = new Set(
          [...table.values()]
            .filter((row) => row.lane && exclusive.has(row.lane) && reviewLeaseLive(row, now))
            .map((row) => row.lane)
        );
        const row = rankQueue([...table.values()]).find(
          (candidate) =>
            !ineligibleReason(candidate, reviewer, now, {
              maxAttempts,
              exclusiveLanes: exclusive,
              liveExclusiveLanes: live,
            })
        );
        if (!row) break;
        row.reviewer = reviewer;
        row.reviewUntil = now + leaseMs;
        row.attempts += 1;
        claimed.push({ ...row });
      }
      return claimed;
    },
    async renewReview({ code, reviewer, attempt, leaseMs = DEFAULT_LEASE_MS }) {
      const row = held(code, reviewer, attempt);
      if (!row) return false;
      row.reviewUntil = clock() + leaseMs;
      return true;
    },
    async submitReview({ code, reviewer, attempt, verdict, note = '' }) {
      if (!VERDICTS.includes(verdict))
        throw new RangeError(`submitReview: verdict must be one of ${VERDICTS.join(', ')}`);
      const row = table.get(code);
      if (
        row &&
        row.state !== 'Review' &&
        row.reviewer === reviewer &&
        row.attempts === attempt &&
        row.verdict === verdict
      ) {
        return { ...row, replayed: true }; // the same verdict from the same attempt, already recorded
      }
      const live = held(code, reviewer, attempt);
      if (!live)
        throw new FencedError(`fenced: ${code} is not held by ${reviewer} at attempt ${attempt} with a live lease`);
      live.state = verdict === 'approved' ? 'Done' : 'Proposed';
      live.verdict = verdict;
      live.note = note;
      return { ...live, replayed: false };
    },
    async releaseReview({ code, reviewer, attempt, reason = '' }) {
      const row = held(code, reviewer, attempt);
      if (!row) return false;
      row.reviewer = null;
      row.reviewUntil = null;
      row.lastFailure = reason;
      if (row.attempts >= maxAttempts) row.verdict = 'needs-human';
      return true;
    },
  };
}

/**
 * One reviewer's loop: claim, review while renewing the lease, submit; stop when the queue has nothing for it.
 * `review(row, { signal })` resolves `{ verdict, note }` or throws. A throw, a verdict outside VERDICTS, a review that
 * runs past `reviewTimeoutMs` or a lost lease releases the ticket (counting the attempt); none of them records a verdict.
 * A hung reviewer is cut off at `reviewTimeoutMs` and the ticket released, so it cannot hold a ticket or an exclusive
 * lane by being slow (renewing the lease does not extend that cap). A renew that THROWS (a network blip) is retried at the next beat; only a
 * renew that answers "not held" or a FencedError from submit means the ticket belongs to someone else.
 */
export async function runReviewWorker({
  board,
  reviewer,
  review,
  leaseMs = DEFAULT_LEASE_MS,
  reviewTimeoutMs = leaseMs * 2,
  maxTickets = Infinity,
  setTimer = setInterval,
  clearTimer = clearInterval,
}) {
  const outcome = { reviewer, approved: [], changes: [], released: [], lost: [] };
  for (let done = 0; done < maxTickets; done += 1) {
    const [row] = await board.claimReview({ reviewer, limit: 1, leaseMs });
    if (!row) break;
    const abort = new AbortController();
    let lost = false;
    const heartbeat = setTimer(
      async () => {
        try {
          if (!(await board.renewReview({ code: row.code, reviewer, attempt: row.attempts, leaseMs }))) {
            lost = true;
            abort.abort();
          }
        } catch {
          // transient failure: try again at the next beat
        }
      },
      Math.max(1, Math.floor(leaseMs / 3))
    );
    let timeout;
    try {
      const result = await Promise.race([
        review(row, { signal: abort.signal }),
        new Promise((_, reject) => {
          timeout = setTimeout(() => {
            abort.abort();
            reject(new Error(`review exceeded ${reviewTimeoutMs} ms`));
          }, reviewTimeoutMs);
        }),
      ]);
      if (lost) throw new FencedError('lease lost');
      if (!VERDICTS.includes(result?.verdict)) throw new Error(`reviewer returned verdict ${String(result?.verdict)}`);
      await board.submitReview({
        code: row.code,
        reviewer,
        attempt: row.attempts,
        verdict: result.verdict,
        note: result.note,
      });
      (result.verdict === 'approved' ? outcome.approved : outcome.changes).push(row.code);
    } catch (error) {
      if (lost || error instanceof FencedError) {
        outcome.lost.push(row.code); // someone else holds it now; releasing would be a fenced no-op
      } else {
        await board
          .releaseReview({ code: row.code, reviewer, attempt: row.attempts, reason: String(error?.message ?? error) })
          .catch(() => {}); // the lease expires on its own if even the release cannot be recorded
        outcome.released.push(row.code);
      }
    } finally {
      clearTimer(heartbeat);
      clearTimeout(timeout);
    }
  }
  return outcome;
}

/** Run up to MAX_REVIEWERS workers at once over one board. */
export async function runReviewPool({ board, reviewers, review, ...options }) {
  if (!Array.isArray(reviewers) || reviewers.length === 0 || reviewers.length > MAX_REVIEWERS) {
    throw new RangeError(`runReviewPool: reviewers must name 1 to ${MAX_REVIEWERS} agents`);
  }
  // allSettled: one worker's failure (say, an unreachable board) must not hide what the others already recorded.
  const settled = await Promise.allSettled(
    reviewers.map((reviewer) => runReviewWorker({ board, reviewer, review, ...options }))
  );
  return settled.map((result, i) =>
    result.status === 'fulfilled'
      ? result.value
      : {
          reviewer: reviewers[i],
          approved: [],
          changes: [],
          released: [],
          lost: [],
          error: String(result.reason?.message ?? result.reason),
        }
  );
}
