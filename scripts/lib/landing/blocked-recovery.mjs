/**
 * Pure decisions for recovering a landing that a dead owner left blocked (PEWORK-942).
 *
 * Nothing here touches Git, the lease directory or a process: every function takes the owner
 * record, a clock and the already-probed process states, so the windows, the dead-owner proof and
 * the report-only classification are testable with fabricated lease states.
 *
 * Who acts is decided by the caller, not here: this module only says what the state IS, how long
 * it has been continuously observed, and whether the observation window is satisfied.
 */

export const HEX_OBJECT_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i;

/** Default continuous observation of one blocked-state signature before a confirmed recovery. */
export const RECOVERY_WINDOW_MS = 15 * 60_000;
/** Shorter window, only when EVERY dead-owner signal holds and a landing was demonstrably blocked. */
export const FAST_RECOVERY_WINDOW_MS = 5 * 60_000;
/** A blocked-attempt marker older than this proves nothing about the present. */
export const BLOCKED_ATTEMPT_FRESH_MS = 10 * 60_000;
/** The owner heartbeat must be silent for this many heartbeat periods before the fast window counts it as dead. */
export const FAST_HEARTBEAT_PERIODS = 2;
/** One loud recoverable-state note per signature per interval. */
export const RECOVERABLE_NOTE_INTERVAL_MS = 10 * 60_000;
/** A refused landing re-writes its blocked marker at most this often. */
export const BLOCKED_MARKER_MIN_INTERVAL_MS = 60_000;

export const BLOCK_KINDS = Object.freeze({
  ORPHAN_AUTO_MERGE: 'orphan-auto-merge',
  CLEAN_MERGE_HEAD: 'clean-merge-head',
  CONFLICTED_MERGE: 'conflicted-merge',
  DIRTY_MERGE: 'dirty-merge',
  MERGE_PIN_MISMATCH: 'merge-pin-mismatch',
  OTHER: 'other',
});

/** Kinds a confirmed paid actor may recover. Everything else is detected and reported only. */
export const RECOVERABLE_KINDS = Object.freeze([BLOCK_KINDS.ORPHAN_AUTO_MERGE, BLOCK_KINDS.CLEAN_MERGE_HEAD]);

/** The owner-record field names that carry the continuity observation for each recoverable kind. */
export const OBSERVATION_KEYS = Object.freeze({
  [BLOCK_KINDS.ORPHAN_AUTO_MERGE]: Object.freeze({
    signature: 'autoMergeSignature',
    since: 'autoMergeObservedSince',
    last: 'autoMergeLastObservedAt',
  }),
  [BLOCK_KINDS.CLEAN_MERGE_HEAD]: Object.freeze({
    signature: 'mergeHeadSignature',
    since: 'mergeHeadObservedSince',
    last: 'mergeHeadLastObservedAt',
  }),
});

const UNMERGED_XY = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

/**
 * Split porcelain v1 entries into the two things a clean prepared merge must not have.
 * Staged-only entries (second column blank) are the merge's own result and are expected;
 * an unstaged change to a tracked file, or an untracked file, is not.
 */
export function summarizeStatusEntries(entries) {
  let conflicts = 0;
  let dirtyTracked = 0;
  let untracked = 0;
  for (const line of entries) {
    const xy = String(line).slice(0, 2);
    if (xy === '??') untracked += 1;
    else if (UNMERGED_XY.has(xy)) conflicts += 1;
    else if (xy[1] !== ' ') dirtyTracked += 1;
  }
  return { conflicts, dirtyTracked, untracked };
}

/**
 * Classify a blocked main checkout that has exactly one Git operation.
 *
 * `state` is the designated-main Git state (`branch`, `operations`, `dirty`, `statusEntries`,
 * `statusEntryCount`, `unmerged`). `merge` carries the facts a merge needs probed from Git:
 * `head`, `mergeHeads` (array) and `indexMatchesTree`. `pins` is the lease's recorded pins.
 * Returns `{ kind, recoverable, detail, signature }`; `signature` is non-null only for the
 * clean MERGE_HEAD whose recorded pins all match.
 */
export function classifyMergeBlock(state, merge, pins) {
  const operations = Array.isArray(state?.operations) ? state.operations : [];
  if (state?.branch !== 'main' || operations.length !== 1 || operations[0]?.marker !== 'MERGE_HEAD') {
    return { kind: BLOCK_KINDS.OTHER, recoverable: false, detail: 'not a single prepared merge', signature: null };
  }
  const unmerged = Array.isArray(state.unmerged) ? state.unmerged : [];
  const entries = Array.isArray(state.statusEntries) ? state.statusEntries : [];
  const status = summarizeStatusEntries(entries);
  // Only the first entries are retained; a longer list cannot be proven clean.
  const truncated = Number(state.statusEntryCount) > entries.length;
  if (unmerged.length > 0 || status.conflicts > 0) {
    return {
      kind: BLOCK_KINDS.CONFLICTED_MERGE,
      recoverable: false,
      detail: `conflicted merge: ${Math.max(unmerged.length, status.conflicts)} unmerged path(s)`,
      signature: null,
    };
  }
  if (status.dirtyTracked > 0 || status.untracked > 0 || truncated) {
    return {
      kind: BLOCK_KINDS.DIRTY_MERGE,
      recoverable: false,
      detail:
        `dirty merge: ${status.dirtyTracked} tracked path(s) with unstaged changes, ` +
        `${status.untracked} untracked path(s)${truncated ? ', status list truncated' : ''}`,
      signature: null,
    };
  }
  const mergeHeads = Array.isArray(merge?.mergeHeads) ? merge.mergeHeads : [];
  const mismatches = [];
  if (mergeHeads.length !== 1) mismatches.push('MERGE_HEAD does not name exactly one commit');
  if (!HEX_OBJECT_ID.test(pins?.mainSha ?? '') || merge?.head !== pins.mainSha) mismatches.push('HEAD != mainSha');
  if (!HEX_OBJECT_ID.test(pins?.incomingSha ?? '') || mergeHeads[0] !== pins.incomingSha) {
    mismatches.push('MERGE_HEAD != incomingSha');
  }
  if (!HEX_OBJECT_ID.test(pins?.treeSha ?? '') || merge?.indexMatchesTree !== true) {
    mismatches.push('index tree != treeSha');
  }
  if (mismatches.length > 0) {
    return {
      kind: BLOCK_KINDS.MERGE_PIN_MISMATCH,
      recoverable: false,
      detail: 'prepared merge does not match the lease pins: ' + mismatches.join('; '),
      signature: null,
    };
  }
  return {
    kind: BLOCK_KINDS.CLEAN_MERGE_HEAD,
    recoverable: true,
    detail: 'clean prepared merge matching the lease pins',
    signature: pins.mainSha + ':' + pins.incomingSha + ':' + pins.treeSha,
  };
}

/**
 * Whether persisted observation times can be believed at `now`: both readable, in order, and neither
 * after the clock. A clock rollback or a damaged record fails this, so it never counts as elapsed time.
 */
export function isOrderedObservation(since, last, now) {
  return Number.isFinite(since) && Number.isFinite(last) && since <= last && last <= now;
}

/**
 * Record one observation of a blocked-state signature on an owner record. The observation is
 * continuous only while the signature is unchanged and the previous observation is no older than
 * `gapMs`; anything else restarts the window. A null signature clears the observation.
 */
export function observeSignature(owner, keys, signature, now, gapMs) {
  const next = { ...owner };
  if (!signature) {
    delete next[keys.signature];
    delete next[keys.since];
    delete next[keys.last];
    return next;
  }
  const since = Date.parse(owner[keys.since] ?? '');
  const last = Date.parse(owner[keys.last] ?? '');
  const continuous =
    owner[keys.signature] === signature && isOrderedObservation(since, last, now) && now - last <= gapMs;
  next[keys.since] = new Date(continuous ? since : now).toISOString();
  next[keys.last] = new Date(now).toISOString();
  next[keys.signature] = signature;
  return next;
}

/**
 * Every dead-owner signal the fast window needs. All four must hold; any missing or unreadable
 * signal keeps the default window.
 *
 * - ownerDeadWithToken: the recorded owner pid is not running AND the lease recorded a process
 *   start token for it (a legacy record without one is never fast).
 * - childStopped: no recorded child, or the recorded child is proven not running.
 * - heartbeatStale: the OWNER's own heartbeat (not the watcher's refresh of `heartbeatAt`) has not
 *   been renewed for FAST_HEARTBEAT_PERIODS periods. A record without it is never fast.
 * - blockedFresh: a landing attempt was refused because of this lease recently.
 */
export function fastWindowProof(owner, now, pids, heartbeatMs) {
  const recorded = owner?.owner ?? {};
  const ownerDeadWithToken =
    pids?.owner === false && typeof recorded.pidStartToken === 'string' && recorded.pidStartToken.length > 0;
  const childStopped = recorded.childPid == null ? true : pids?.child === false;
  const heartbeat = Date.parse(owner?.ownerHeartbeatAt ?? '');
  const heartbeatStale = Number.isFinite(heartbeat) && now - heartbeat >= FAST_HEARTBEAT_PERIODS * heartbeatMs;
  const blockedAt = Date.parse(owner?.landingBlockedAt ?? '');
  const blockedAge = now - blockedAt;
  // The attempt must also be newer than the owner's last heartbeat: a refusal that predates the last
  // sign of life says nothing about the owner having stopped.
  const blockedFresh =
    Number.isFinite(blockedAt) &&
    blockedAge >= 0 &&
    blockedAge <= BLOCKED_ATTEMPT_FRESH_MS &&
    Number.isFinite(heartbeat) &&
    blockedAt > heartbeat;
  return {
    ownerDeadWithToken,
    childStopped,
    heartbeatStale,
    blockedFresh,
    all: ownerDeadWithToken && childStopped && heartbeatStale && blockedFresh,
  };
}

/** The same `recoveryReady` rule the AUTO_MERGE failover has always used. */
export function isAutoMergeRecoveryReady(owner) {
  return (
    owner?.autoMergeRecoveryReady === true ||
    (owner?.owner?.childPid == null &&
      (owner?.step === 'commit-reviewed-landing and hooks' ||
        owner?.step === 'waiting for persistent orphan AUTO_MERGE' ||
        owner?.step?.startsWith('recovery required:')))
  );
}

/**
 * Is the observation window satisfied for the recorded signature of `kind`?
 *
 * Returns `{ eligible, reason, windowMs, fast, observedMs, remainingMs, proof }`. `reason` is null
 * only when eligible. This never decides who acts; it is the shared precondition.
 */
export function evaluateRecoveryWindow(owner, kind, now, pids, { heartbeatMs, observationGapMs, currentSignature }) {
  const keys = OBSERVATION_KEYS[kind];
  const proof = fastWindowProof(owner, now, pids, heartbeatMs);
  const fast = proof.all === true;
  const windowMs = fast ? FAST_RECOVERY_WINDOW_MS : RECOVERY_WINDOW_MS;
  const result = (reason, observedMs = 0) => ({
    eligible: reason === null,
    reason,
    windowMs,
    fast,
    observedMs,
    remainingMs: Math.max(0, windowMs - observedMs),
    proof,
  });
  if (!keys) return result('this state is not recoverable');
  if (owner?.mode !== 'landing') return result('the lease is not a landing lease');
  if (owner.autoMergeFailoverAttempted === true || owner.blockedRecoveryStartedAt) {
    return result('a recovery for this lease was already started');
  }
  if (kind === BLOCK_KINDS.ORPHAN_AUTO_MERGE && !isAutoMergeRecoveryReady(owner)) {
    return result('the landing has not reached a recovery-ready step');
  }
  if (
    !HEX_OBJECT_ID.test(owner.mainSha ?? '') ||
    !HEX_OBJECT_ID.test(owner.incomingSha ?? '') ||
    !HEX_OBJECT_ID.test(owner.treeSha ?? '') ||
    typeof owner.owner?.branch !== 'string' ||
    owner.owner.branch.length === 0 ||
    typeof owner.owner?.chatId !== 'string' ||
    owner.owner.chatId.length === 0
  ) {
    return result('the lease does not record complete landing pins');
  }
  if (pids?.owner !== false) return result('the recorded owner process is live or cannot be proven stopped');
  if (!(owner.owner.childPid == null || pids?.child === false)) {
    return result('the recorded child process is live or cannot be proven stopped');
  }
  const since = Date.parse(owner[keys.since] ?? '');
  const last = Date.parse(owner[keys.last] ?? '');
  if (typeof owner[keys.signature] !== 'string' || !Number.isFinite(since) || !Number.isFinite(last)) {
    return result('the blocked state has not been observed on this lease');
  }
  if (currentSignature !== undefined && owner[keys.signature] !== currentSignature) {
    return result('the recorded observation is for a different blocked state');
  }
  if (!isOrderedObservation(since, last, now)) {
    return result('the observation timestamps are inconsistent with the clock');
  }
  if (now - last > observationGapMs) return result('the observation was not continuous', 0);
  const observedMs = now - since;
  if (observedMs < windowMs) {
    return result(
      `observed ${Math.floor(observedMs / 1000)}s of the ${Math.floor(windowMs / 1000)}s window`,
      observedMs
    );
  }
  return result(null, observedMs);
}

/** Rate limit: true when a note for this signature may be posted now. */
export function mayPostRecoverableNote(owner, signature, now) {
  const previous = owner?.recoverableNote;
  if (!previous || previous.signature !== signature) return true;
  const at = Date.parse(previous.at ?? '');
  if (!Number.isFinite(at)) return true;
  return now - at >= RECOVERABLE_NOTE_INTERVAL_MS || now < at;
}

/**
 * The command prefix a paid actor runs. Like the four-hour takeover alert, it does not print the
 * confirmation and attestation arguments as a copy-paste default; docs/ORCHESTRATION.md lists them.
 */
export function recoveryCommand(leaseId) {
  return `npm run main:landing -- recover-blocked --token ${leaseId}`;
}
