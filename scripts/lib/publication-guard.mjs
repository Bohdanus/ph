/**
 * PEWORK-268 / PEDEC-23 / PEDEC-30: the ONE decision every main-publication entrypoint reaches before
 * any expensive check or ref write.
 *
 * Outcomes are explicit, never silent success:
 *   PUBLISHED          this request pushed (publish-main only)
 *   ALREADY-DELIVERED  origin and mirror both contain the candidate: zero gate, zero push, zero CI poll
 *   MIRROR-PENDING     origin has it, the mirror does not: only the mirror leg may be reconciled
 *   BUSY               another request holds the publication lease (a duplicate): zero work
 *   DEFERRED           CI is running, unregistered or unreadable, or the wait expired: zero push; the
 *                      caller does NOT retry on its own, it waits for new evidence
 *   RECONCILE          lineage is unknown or diverged: a human or the publisher decides
 *   TMP-SPACE-LOW      the temp directories are below the free-space floor: refused before any lease or gate
 *
 * A wait ending is never permission: only two registered CI snapshots release a publication, and they must also be
 * quiet unless the pushed commit's workflow cannot cancel an earlier push's run.
 */
import path from 'node:path';

import { CiWaitBlocked, createCiReader, httpsTransport, waitForCiIdle } from './ci-push-guard.mjs';
import { acquireOwnedLock } from './owned-lock.mjs';
import { TMP_SPACE_EXIT_CODE } from './tmp-space-preflight.mjs';

export const OUTCOME = Object.freeze({
  PUBLISHED: 'PUBLISHED',
  ALREADY_DELIVERED: 'ALREADY-DELIVERED',
  MIRROR_PENDING: 'MIRROR-PENDING',
  BUSY: 'BUSY',
  DEFERRED: 'DEFERRED',
  RECONCILE: 'RECONCILE',
  TMP_SPACE_LOW: 'TMP-SPACE-LOW',
});

/** Exit codes: 0 delivered or already delivered, 75 (EX_TEMPFAIL) BUSY/DEFERRED, 73 TMP-SPACE-LOW, 1 anything else. */
export function exitCodeFor(outcome) {
  if (outcome === OUTCOME.PUBLISHED || outcome === OUTCOME.ALREADY_DELIVERED) return 0;
  if (outcome === OUTCOME.BUSY || outcome === OUTCOME.DEFERRED || outcome === OUTCOME.MIRROR_PENDING) return 75;
  if (outcome === OUTCOME.TMP_SPACE_LOW) return TMP_SPACE_EXIT_CODE;
  return 1;
}

/**
 * Where the candidate stands, from facts only.
 * @param {{ originContains: boolean; mirrorContains: boolean }} facts "contains" = the candidate is an
 *   ancestor of (or equal to) that remote's live main tip.
 */
export function classifyDelivery({ originContains, mirrorContains }) {
  if (originContains && mirrorContains) return OUTCOME.ALREADY_DELIVERED;
  if (originContains) return OUTCOME.MIRROR_PENDING;
  if (mirrorContains) return OUTCOME.RECONCILE; // the mirror is ahead of origin: never publish over it
  return null; // neither has it: a normal publication, still subject to the preflight and the CI guard
}

/**
 * The opt-in delivery wait of `publish-main --until-delivered` (PEWORK-953): a caller that lost the race for the
 * lease polls, outside the lease, until the commit it cares about is delivered or the lease is free. The wait never
 * publishes, never relaxes the lease, the gate or the CI guard, and is always bounded.
 */
export const DELIVERY_WAIT = Object.freeze({
  /** One pause between attempts. */
  pollMs: 60_000,
  /** The budget when `--wait-sec` is not given. */
  defaultSec: 1800,
  /** The largest budget a caller may ask for. */
  maxSec: 7200,
});

/**
 * Validates a wait budget in whole seconds and expands it. `maxPolls` is a hard cap on the number of pauses taken
 * from the budget alone, so the wait ends even if the clock misbehaves.
 * @param {number} [waitSec]
 */
export function deliveryWaitBudget(waitSec = DELIVERY_WAIT.defaultSec) {
  if (!Number.isInteger(waitSec) || waitSec < 1 || waitSec > DELIVERY_WAIT.maxSec) {
    throw new RangeError(`the --wait-sec budget must be a whole number of seconds from 1 to ${DELIVERY_WAIT.maxSec}`);
  }
  const budgetMs = waitSec * 1000;
  return { waitSec, budgetMs, pollMs: DELIVERY_WAIT.pollMs, maxPolls: Math.ceil(budgetMs / DELIVERY_WAIT.pollMs) };
}

/** The CI workflow that validates main on the mirror, and the budget for one wait. */
export const CI_WORKFLOW = 'ci.yml';
const DEFAULTS = Object.freeze({
  timeoutMs: 30 * 60_000,
  // Unauthenticated REST is 60 requests/hour per IP; one request per poll at 180 s is 20/hour (40 when the prior push run is older than the lookback window and unregistered).
  pollMs: 180_000,
  quietMs: 20_000,
  // GitHub expires a queued run after 24 h, so a run older than the window cannot still be waiting; the
  // reader fails closed on a truncated listing (total_count >= 1000).
  lookbackMs: 26 * 60 * 60_000,
});

/**
 * @typedef {object} PublicationGuard
 * @property {(candidate: string) => Promise<{ ok: true; release: () => Promise<void> } | { ok: false; reason: string }>} lease
 *   Exclusive across this clone's worktrees and sessions: a duplicate request for any candidate is BUSY.
 * @property {(options: { priorMirrorSha: string }) => Promise<{ outcome: 'READY' } | { outcome: 'DEFERRED'; reason: string; waitedMs?: number }>} waitForCi
 */

const isDuration = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** A duration for an operator: whole seconds under a minute, else whole minutes, rounded the way `round` says. */
function spell(ms, round) {
  return ms < 60_000 ? `${round(ms / 1000)} s` : `${round(ms / 60_000)} min`;
}

// The shape of the wait's own state words (`quiet`, `busy`, `rate-limited`, `unavailable`...): lower-case words and
// dashes, short. Text of another shape, such as a provider message with spaces, capitals or `=`, is not printed.
const STATE_WORD = /^[a-z][a-z-]{0,31}$/;

/**
 * Why a wait that ended without proof of idle CI deferred the publication, for the operator reading the exit.
 * Only the wait's own timing and state word are printed, never a provider error or a snapshot.
 *
 * A rate-limited wait says when the limit resets (or that this is unknown) and how long it really waited: it can
 * defer at once, because the reset lies beyond the budget, and "not proven idle within 30 min" would then claim a
 * wait that never happened. The waited time is rounded down, so it is never overstated and "waited 30 min, before
 * the 30 min budget ended" cannot happen. Every other state keeps the budget wording. The state and reset are those
 * of the wait's last read, which a read that finishes after the deadline may leave one step old.
 * @param {{ waitedMs?: unknown; last?: { state?: unknown; retryAfterMs?: unknown } } | undefined} details
 * @param {number} timeoutMs the wait budget
 */
function deferReason(details, timeoutMs) {
  const last = details?.last;
  const state = typeof last?.state === 'string' && STATE_WORD.test(last.state) ? last.state : 'unknown';
  if (state !== 'rate-limited') {
    return `CI was not proven idle within ${Math.round(timeoutMs / 60_000)} min (${state})`;
  }
  const reset = isDuration(last.retryAfterMs)
    ? `the limit resets in ${spell(last.retryAfterMs, Math.ceil)}`
    : 'the reset time is unknown';
  const waitedMs = details?.waitedMs;
  const ended = !isDuration(waitedMs)
    ? 'the wait ended after an unknown time'
    : waitedMs < timeoutMs
      ? `deferred after waiting ${spell(waitedMs, Math.floor)}, before the ${spell(timeoutMs, Math.round)} wait budget ended`
      : `the wait ended after ${spell(waitedMs, Math.floor)}`;
  return `CI was not proven idle: the GitHub API is rate-limited and ${reset}; ${ended}`;
}

/**
 * The real guard. `git` is the project's own git runner (cwd already bound); everything else is injectable.
 * @param {{ gitCommonDir: string; env?: NodeJS.ProcessEnv; read?: (priorMirrorSha: string) => (signal?: AbortSignal) => Promise<{ registered: boolean; active: unknown[] }>; wait?: typeof waitForCiIdle; log?: (line: string) => void }} options
 * @returns {PublicationGuard}
 */
export function createPublicationGuard({
  gitCommonDir,
  env = process.env,
  read,
  wait = waitForCiIdle,
  log = () => {},
}) {
  const settings = {
    timeoutMs: positive(env.PH_CI_GUARD_TIMEOUT_MS, DEFAULTS.timeoutMs),
    pollMs: positive(env.PH_CI_GUARD_POLL_MS, DEFAULTS.pollMs),
    quietMs: positive(env.PH_CI_GUARD_QUIET_MS, DEFAULTS.quietMs),
  };
  const makeReader =
    read ??
    ((priorHead) =>
      createCiReader({
        workflow: CI_WORKFLOW,
        priorHead,
        gh: httpsTransport(),
        lookbackMs: DEFAULTS.lookbackMs,
      }));
  return {
    async lease(candidate) {
      const held = await acquireOwnedLock(path.join(gitCommonDir, 'ph-publication.lock'), {
        meta: { candidate },
        // A dead holder (killed publisher) is stale at once; a live one is never displaced however long it runs.
        maxAgeMs: 0,
      });
      if (held.ok) return { ok: true, release: held.release };
      const holder = held.holder;
      return {
        ok: false,
        reason: holder
          ? `another publication request (pid ${holder.pid}, candidate ${String(holder.candidate ?? '?').slice(0, 9)}) holds the lease`
          : 'the publication lease is being written by another request',
      };
    },
    async waitForCi({ priorMirrorSha, runsMayOverlap = false }) {
      try {
        const reader = makeReader(priorMirrorSha);
        // The push cannot cancel a running run, so only the proof that CI registered the prior push still counts.
        const registrationOnly = async (signal) => ({ ...(await reader(signal)), active: [] });
        if (runsMayOverlap) log('This push cancels no run: running runs are not awaited, only the prior push in CI');
        await wait({ read: runsMayOverlap ? registrationOnly : reader, ...settings, log });
        return { outcome: 'READY' };
      } catch (error) {
        if (error instanceof CiWaitBlocked) {
          return {
            outcome: OUTCOME.DEFERRED,
            reason: runsMayOverlap
              ? deferReason(error.details, settings.timeoutMs).replace(
                  'CI was not proven idle',
                  'The prior mirror push was not proven registered in CI'
                )
              : deferReason(error.details, settings.timeoutMs),
            waitedMs: error.details?.waitedMs,
          };
        }
        // Anything else (bad input, a bug) must not read as idle either.
        return { outcome: OUTCOME.DEFERRED, reason: `CI status could not be established (${error?.name ?? 'Error'})` };
      }
    },
  };
}

function positive(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
