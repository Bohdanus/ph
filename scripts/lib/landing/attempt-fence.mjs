/**
 * Attempt fence for the existing landing boundary (PEWORK-389).
 *
 * A task attempt that King has since released or reassigned must not move the shared main ref, even if the author's shell
 * is still running and holds a reviewed candidate. This module decides, from a fresh King snapshot and the exact commit
 * about to be written, whether the landing may go ahead. It is NOT another claim RPC, writer, dispatcher or gate: it plugs
 * into the compare-and-set that `landCas` already serializes, through the `beforeCompareAndSwap` hook that `landCas`
 * already awaits immediately before `git update-ref refs/heads/main <new> <old>`. A refusal throws, `landCas` reports a
 * `cas-error`, and the ref is never touched.
 *
 * What this does NOT claim: a King read followed by a Git ref update is two systems and is not one atomic step. The fence
 * narrows the window to the instant between its final King read and `update-ref`, and `confirmAdmission` re-reads King
 * afterwards so that a release or reassignment inside that window is reported loudly (`raced-after-admission`). It cannot
 * undo a landing and does not try. Closing the window completely needs a King-side check made by the ref update itself,
 * which would be a schema or grant change and is out of scope here.
 *
 * Identity. The attempt counter on `work_items` is not derivable from the event stream for every row (legacy and imported
 * rows have an attempt without claim events, or the reverse), so a claim is pinned by its attempt AND by the id of the
 * `Proposed -> Claimed` event the actor saw. The actor is a King agent id the caller must supply from a source the
 * integration owners approve; it is never inferred from a Git name.
 */

import { spawnSync } from 'node:child_process';
import { publicationGraphEnv } from '../publication-git-graph.mjs';

export const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TICKET = /^[A-Z][A-Z0-9]*-[0-9]+$/;

/** Every refusal code, so that callers and tests name them and none is invented at the call site. */
export const FENCE_CODES = Object.freeze({
  claimInvalid: 'claim-invalid',
  authorityUnavailable: 'authority-unavailable',
  ticketMismatch: 'ticket-mismatch',
  released: 'released',
  staleAttempt: 'stale-attempt',
  staleClaim: 'stale-claim',
  notOwner: 'not-owner',
  stateNotLandable: 'state-not-landable',
  reviewHandoffUnauthorized: 'review-handoff-unauthorized',
  candidateMismatch: 'candidate-mismatch',
  wrongRepository: 'wrong-repository',
  heldAncestor: 'held-ancestor',
  ancestryUnavailable: 'ancestry-unavailable',
  racedAfterAdmission: 'raced-after-admission',
});

export class FenceRefusal extends Error {
  constructor(code, reason, details = {}) {
    super(`attempt fence refused (${code}): ${reason}`);
    this.name = 'FenceRefusal';
    this.code = code;
    this.reason = reason;
    this.details = details;
  }
}

const lower = (value) => (typeof value === 'string' ? value.toLowerCase() : value);
const isId = (value) => Number.isSafeInteger(value) && value > 0;
const isUuid = (value) => typeof value === 'string' && UUID.test(value.toLowerCase());

/**
 * Validate and normalize what the caller says it is landing. Anything missing or malformed is a `claim-invalid` refusal
 * naming the field (never its content), so a half-specified landing cannot pass as an unfenced one.
 */
export function normalizeClaim(raw) {
  const bad = (field) => new FenceRefusal(FENCE_CODES.claimInvalid, `${field} is missing or malformed`, { field });
  if (raw === null || typeof raw !== 'object') throw bad('claim');
  if (typeof raw.ticket !== 'string' || !TICKET.test(raw.ticket)) throw bad('ticket');
  if (!isUuid(raw.actor)) throw bad('actor');
  if (!Number.isSafeInteger(raw.attempt) || raw.attempt < 0) throw bad('attempt');
  const claimEventId = raw.claimEventId ?? null;
  if (claimEventId !== null && !isId(claimEventId)) throw bad('claimEventId');
  if (typeof raw.incoming !== 'string' || !FULL_SHA.test(raw.incoming)) throw bad('incoming');
  if (typeof raw.repositoryRoot !== 'string' || !FULL_SHA.test(raw.repositoryRoot)) throw bad('repositoryRoot');
  const expectedCandidate = raw.expectedCandidate ?? null;
  if (expectedCandidate !== null && !FULL_SHA.test(String(expectedCandidate))) throw bad('expectedCandidate');
  let handoff = null;
  if (raw.handoff !== undefined && raw.handoff !== null) {
    const h = raw.handoff;
    if (typeof h !== 'object' || !isUuid(h.from) || !isUuid(h.actor)) throw bad('handoff');
    if (!Number.isSafeInteger(h.attempt) || h.attempt < 0) throw bad('handoff.attempt');
    if (typeof h.candidate !== 'string' || !FULL_SHA.test(h.candidate)) throw bad('handoff.candidate');
    handoff = { from: lower(h.from), actor: lower(h.actor), attempt: h.attempt, candidate: h.candidate };
  }
  return {
    ticket: raw.ticket,
    actor: lower(raw.actor),
    attempt: raw.attempt,
    claimEventId,
    incoming: raw.incoming,
    repositoryRoot: raw.repositoryRoot,
    expectedCandidate,
    handoff,
  };
}

const nullableUuid = (value) => value === null || value === undefined || isUuid(value);
const nullableText = (value) => value === null || value === undefined || typeof value === 'string';

/**
 * Validate a King snapshot (`{ item, events }`) and return it in a canonical shape, or `null` when it cannot be trusted:
 * an unreadable or partial snapshot is never treated as "no objection".
 */
export function normalizeSnapshot(raw) {
  if (raw === null || typeof raw !== 'object') return null;
  const item = raw.item;
  if (item === null || typeof item !== 'object') return null;
  if (typeof item.code !== 'string' || typeof item.state !== 'string') return null;
  if (!Number.isSafeInteger(item.attempt) || item.attempt < 0) return null;
  if (!nullableUuid(item.owner_agent_id)) return null;
  if (!Array.isArray(raw.events)) return null;
  const seen = new Set();
  const events = [];
  for (const event of raw.events) {
    if (event === null || typeof event !== 'object' || !isId(event.id) || seen.has(event.id)) return null;
    seen.add(event.id);
    if (typeof event.event !== 'string') return null;
    if (!nullableText(event.from_state) || !nullableText(event.to_state)) return null;
    if (!nullableUuid(event.from_owner) || !nullableUuid(event.to_owner) || !nullableUuid(event.actor_agent_id))
      return null;
    events.push({
      id: event.id,
      event: event.event,
      fromState: event.from_state ?? null,
      toState: event.to_state ?? null,
      fromOwner: lower(event.from_owner ?? null),
      toOwner: lower(event.to_owner ?? null),
      actor: lower(event.actor_agent_id ?? null),
    });
  }
  events.sort((a, b) => a.id - b.id);
  return {
    item: {
      code: item.code,
      state: item.state,
      owner: lower(item.owner_agent_id ?? null),
      attempt: item.attempt,
    },
    events,
  };
}

const lastWhere = (events, predicate) => {
  for (let i = events.length - 1; i >= 0; i -= 1) if (predicate(events[i])) return events[i];
  return null;
};

/**
 * The decision. Pure: `claim` is what the caller is landing, `snapshot` is a normalized King snapshot (or `null`),
 * `findings` is what Git said about the exact commit (`candidateMatches`, `repositoryMatches`, `heldHits`).
 *
 * The first rule that fails decides, in this order: the authority must be readable; it must be about this ticket; the
 * attempt must not have been released; it must still be the claimed attempt and claim; the actor must be its owner (or,
 * from Review, the named handoff); and only then the commit-side findings.
 */
export function decideFence({ claim, snapshot, findings = {} }) {
  const refuse = (code, reason, details = {}) => ({ admit: false, code, reason, details });
  if (snapshot === null || snapshot === undefined) {
    return refuse(
      FENCE_CODES.authorityUnavailable,
      'King could not be read, or returned a snapshot that cannot be trusted'
    );
  }
  const { item, events } = snapshot;
  if (item.code !== claim.ticket) {
    return refuse(FENCE_CODES.ticketMismatch, 'the snapshot is about another ticket', { snapshotTicket: item.code });
  }
  if (item.owner === null || item.state === 'Proposed') {
    return refuse(FENCE_CODES.released, 'the ticket is not held by anyone: the attempt was released', {
      state: item.state,
      currentAttempt: item.attempt,
    });
  }
  if (item.attempt !== claim.attempt) {
    return refuse(FENCE_CODES.staleAttempt, 'the attempt is no longer current', {
      claimedAttempt: claim.attempt,
      currentAttempt: item.attempt,
    });
  }
  const latestClaim = lastWhere(events, (event) => event.fromState === 'Proposed' && event.toState === 'Claimed');
  if (claim.claimEventId !== null && latestClaim?.id !== claim.claimEventId) {
    return refuse(FENCE_CODES.staleClaim, 'the claim this landing was made under is no longer the current claim', {
      claimedEvent: claim.claimEventId,
      currentClaimEvent: latestClaim?.id ?? null,
    });
  }
  if (latestClaim !== null && latestClaim.toOwner !== item.owner) {
    return refuse(FENCE_CODES.staleClaim, 'the owner changed after the claim', { currentClaimEvent: latestClaim.id });
  }

  if (item.state === 'In progress') {
    if (item.owner !== claim.actor) {
      return refuse(FENCE_CODES.notOwner, 'the actor is not the owner of the current attempt', { owner: item.owner });
    }
  } else if (item.state === 'Review') {
    const reviewEntry = lastWhere(
      events,
      (event) => event.toState === 'Review' && (latestClaim === null || event.id > latestClaim.id)
    );
    if (reviewEntry === null || reviewEntry.actor !== item.owner) {
      return refuse(
        FENCE_CODES.reviewHandoffUnauthorized,
        'the move into Review was not made by the owner of this attempt',
        { reviewEvent: reviewEntry?.id ?? null }
      );
    }
    if (claim.actor !== item.owner) {
      const handoff = claim.handoff;
      const authorized =
        handoff !== null &&
        handoff.from === item.owner &&
        handoff.actor === claim.actor &&
        handoff.attempt === item.attempt &&
        handoff.candidate === claim.incoming;
      if (!authorized) {
        return refuse(
          FENCE_CODES.reviewHandoffUnauthorized,
          'a non-owner may land from Review only under a handoff that names this actor, attempt and candidate',
          { owner: item.owner }
        );
      }
    }
  } else {
    return refuse(FENCE_CODES.stateNotLandable, `a ticket in ${item.state} cannot be landed`, { state: item.state });
  }

  if (
    findings.candidateMatches === false ||
    (claim.expectedCandidate !== null && claim.expectedCandidate !== claim.incoming)
  ) {
    return refuse(
      FENCE_CODES.candidateMismatch,
      'the commit being written is not the candidate this attempt reviewed',
      {
        expectedCandidate: claim.expectedCandidate,
        incoming: claim.incoming,
      }
    );
  }
  if (findings.repositoryMatches === false) {
    return refuse(FENCE_CODES.wrongRepository, 'the claim names a different repository than the one being landed into');
  }
  if (Array.isArray(findings.heldHits) && findings.heldHits.length > 0) {
    return refuse(FENCE_CODES.heldAncestor, 'the incoming history carries a commit that is held', {
      held: findings.heldHits.map((hit) => ({ sha: hit.sha, reason: hit.reason ?? null })),
    });
  }

  const lastEvent = events.length > 0 ? events[events.length - 1].id : 0;
  return {
    admit: true,
    token: {
      ticket: claim.ticket,
      actor: claim.actor,
      attempt: item.attempt,
      owner: item.owner,
      state: item.state,
      claimEventId: latestClaim?.id ?? null,
      lastEventId: lastEvent,
    },
  };
}

/**
 * After a landing that was admitted: has King moved the attempt out from under it since? Read-only and never undoes
 * anything. `status` is `confirmed`, `raced` (the attempt was released, reassigned or reclaimed after admission) or
 * `unconfirmed` (King could not be read).
 */
export function checkAfterLanding({ token, snapshot }) {
  if (snapshot === null || snapshot === undefined) {
    return { status: 'unconfirmed', code: FENCE_CODES.authorityUnavailable };
  }
  const { item, events } = snapshot;
  const later = events.filter((event) => event.id > token.lastEventId);
  const claimNow = lastWhere(events, (event) => event.fromState === 'Proposed' && event.toState === 'Claimed');
  const released = later.some((event) => event.toState === 'Proposed');
  const ownerChanged = later.some((event) => event.toOwner !== null && event.toOwner !== token.owner);
  const moved =
    item.owner !== token.owner ||
    item.attempt !== token.attempt ||
    (claimNow?.id ?? null) !== token.claimEventId ||
    item.state === 'Proposed';
  if (released || ownerChanged || moved) {
    return {
      status: 'raced',
      code: FENCE_CODES.racedAfterAdmission,
      details: {
        admittedAttempt: token.attempt,
        currentAttempt: item.attempt,
        admittedOwner: token.owner,
        currentOwner: item.owner,
        state: item.state,
        laterEvents: later.map((event) => event.id),
      },
    };
  }
  return { status: 'confirmed' };
}

/** The King read, as one statement so the item and its events are one consistent snapshot. */
export function kingSnapshotSql(ticket) {
  if (typeof ticket !== 'string' || !TICKET.test(ticket)) throw new Error('ticket must look like PEWORK-123');
  return (
    `select json_build_object('item', (select row_to_json(t) from (select code, state, owner_agent_id, attempt ` +
    `from work_items where code = '${ticket}') t), 'events', coalesce((select json_agg(row_to_json(e) order by e.id) ` +
    `from (select e.id, e.event, e.from_state, e.to_state, e.from_owner, e.to_owner, e.actor_agent_id, e.at ` +
    `from work_item_events e join work_items w on w.id = e.work_item_id where w.code = '${ticket}') e), '[]'::json)) as snapshot;`
  );
}

/**
 * A King reader over an injected, read-only `select(sql) -> rows`. It never writes, and anything unreadable becomes
 * `null`, which the decision treats as `authority-unavailable`.
 */
export function createKingReader({ select }) {
  if (typeof select !== 'function') throw new Error('select must be a function');
  return {
    async read(ticket) {
      const rows = await select(kingSnapshotSql(ticket));
      const first = Array.isArray(rows) ? rows[0] : null;
      let snapshot = first?.snapshot;
      if (typeof snapshot === 'string') {
        try {
          snapshot = JSON.parse(snapshot);
        } catch {
          return null;
        }
      }
      return normalizeSnapshot(snapshot);
    },
  };
}

// A strict landing needs a complete, bounded proof of reachable commit IDs.
// The extra row is a truncation sentinel, never a successful partial result.
const MAX_HISTORY_COMMITS = 100_000;
const MAX_HISTORY_BYTES = 16 * 1024 * 1024;
const STRICT_GIT_ROUTING =
  /^GIT_(DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|QUARANTINE_PATH|SHALLOW_FILE|REPLACE_REF_BASE|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/i;

/** Git, as the fence needs it: argv arrays, no shell, explicit cwd. */
export function createGitReader({ cwd, env = process.env, spawn = spawnSync, requireHeldObjects = false } = {}) {
  if (requireHeldObjects && Object.keys(env).some((key) => STRICT_GIT_ROUTING.test(key)))
    throw new Error('strict landing history requires clean Git repository routing');
  // The existing strict-mode option now requires the complete stored history,
  // not a locally stored object for each unrelated held SHA. In particular,
  // replacement refs, grafts and commit-graph parent shortcuts cannot hide a
  // held ancestor. Do not fetch a missing parent from a promisor remote.
  const strictEnv = requireHeldObjects
    ? {
        ...publicationGraphEnv(
          Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_(NO_LAZY_FETCH|ALLOW_PROTOCOL)$/i.test(key)))
        ),
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
      }
    : env;
  const run = (args) => {
    const gitArgs = requireHeldObjects ? ['-c', 'core.commitGraph=false', ...args] : args;
    const result = spawn('git', gitArgs, {
      cwd,
      env: strictEnv,
      shell: false,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000,
      ...(requireHeldObjects ? { maxBuffer: MAX_HISTORY_BYTES } : {}),
    });
    if (result.error) throw new Error(`git ${args[0]}: ${result.error.message}`);
    return {
      status: result.status ?? 1,
      stdout: String(result.stdout ?? '').trim(),
      stderr: String(result.stderr ?? '').trim(),
    };
  };

  // Each reader belongs to one landing fence. Cache only a completed proof
  // keyed by an immutable full descendant object ID, not by a movable ref.
  const provenHistories = new Map();
  const completeHistory = (descendant) => {
    if (!FULL_SHA.test(descendant)) throw new Error('held history requires an exact descendant SHA');
    const prior = provenHistories.get(descendant);
    if (prior) return prior;
    const shallow = run(['rev-parse', '--is-shallow-repository']);
    if (shallow.status !== 0 || shallow.stdout !== 'false')
      throw new Error('held history is shallow or shallow state is unavailable');
    const result = run(['rev-list', '--parents', '--max-count=' + (MAX_HISTORY_COMMITS + 1), descendant]);
    if (result.status !== 0 || !result.stdout) throw new Error('held history rev-list failed or returned no commits');
    const rows = result.stdout.split(/\r?\n/);
    if (rows.length > MAX_HISTORY_COMMITS) throw new Error('held history exceeds the complete traversal budget');

    // With no shallow boundary, replacements, grafts, commit-graph shortcut
    // or promisor fetch, a successful unfiltered parent walk must be closed:
    // every parent ID appears in the result. A missing physical parent, bad
    // output, or budget exhaustion cannot become an "unrelated" verdict.
    const commits = new Set();
    const parents = new Set();
    const roots = [];
    for (const row of rows) {
      const [commit, ...previous] = row.split(' ');
      if (
        ![commit, ...previous].every((sha) => sha.length === descendant.length && FULL_SHA.test(sha)) ||
        commits.has(commit)
      )
        throw new Error('held history traversal is malformed');
      commits.add(commit);
      if (previous.length === 0) roots.push(commit);
      for (const parent of previous) parents.add(parent);
    }
    if (!commits.has(descendant) || [...parents].some((parent) => !commits.has(parent)))
      throw new Error('held history traversal is incomplete');
    const history = { commits, roots };
    provenHistories.set(descendant, history);
    return history;
  };

  return {
    ...(requireHeldObjects ? { validateHistory: (commit) => void completeHistory(commit) } : {}),
    parentsOf(commit) {
      if (requireHeldObjects && !FULL_SHA.test(commit)) throw new Error('landing parents require an exact commit SHA');
      const result = run(['rev-list', '--parents', '-n', '1', commit]);
      if (result.status !== 0) throw new Error(`git rev-list failed for ${commit}`);
      const [head, ...parents] = result.stdout.split(/\s+/);
      if (
        requireHeldObjects &&
        (head !== commit || !parents.every((parent) => parent.length === commit.length && FULL_SHA.test(parent)))
      )
        throw new Error('landing parents traversal is malformed');
      return parents;
    },
    rootsOf(commit) {
      if (requireHeldObjects) return [...completeHistory(commit).roots];
      const result = run(['rev-list', '--max-parents=0', commit]);
      if (result.status !== 0) throw new Error(`git rev-list --max-parents=0 failed for ${commit}`);
      return result.stdout === '' ? [] : result.stdout.split(/\s+/);
    },
    /** Strict admission proves membership from the complete history, not from local object presence. */
    isAncestor(ancestor, descendant) {
      if (requireHeldObjects) {
        if (!FULL_SHA.test(ancestor) || ancestor.length !== descendant.length)
          throw new Error('held history requires a matching full object ID');
        return completeHistory(descendant).commits.has(ancestor);
      }
      if (run(['cat-file', '-e', `${ancestor}^{commit}`]).status !== 0) return false;
      const result = run(['merge-base', '--is-ancestor', ancestor, descendant]);
      if (result.status === 0) return true;
      if (result.status === 1) return false;
      throw new Error(`git merge-base --is-ancestor failed (${result.status})`);
    },
  };
}

/** The held commits that are in the incoming history and not already in main's. */
export async function findHeldHits({ git, held, base, incoming }) {
  git.validateHistory?.(incoming);
  const list = typeof held === 'function' ? await held() : (held ?? []);
  const hits = [];
  for (const entry of list) {
    const sha = typeof entry === 'string' ? entry : entry?.sha;
    if (typeof sha !== 'string' || !FULL_SHA.test(sha)) throw new Error('a held entry is not an exact full SHA');
    if (git.isAncestor(sha, incoming) && !git.isAncestor(sha, base)) {
      hits.push({ sha, reason: typeof entry === 'object' ? (entry.reason ?? null) : null });
    }
  }
  return hits;
}

/**
 * The hook for `landCas({ beforeCompareAndSwap })`. It runs under the landing serialization `landCas` already holds, after
 * the commit has been built and before the ref update. `claim` is validated here, before any landing starts.
 * `onDecision(decision)` observes the outcome (and lets the fixture interleave deterministically).
 */
export function createFenceHook({ claim: rawClaim, king, git, held = [], onDecision } = {}) {
  const claim = normalizeClaim(rawClaim);
  if (!king || typeof king.read !== 'function') throw new Error('king.read is required');
  if (!git || typeof git.parentsOf !== 'function') throw new Error('a git reader is required');

  const hook = async ({ newCommit, oldCommit }) => {
    let findings;
    try {
      const parents = git.parentsOf(newCommit);
      const candidateMatches = parents.length === 2 && parents[0] === oldCommit && parents[1] === claim.incoming;
      const repositoryMatches = git.rootsOf(oldCommit).includes(claim.repositoryRoot);
      const heldHits = await findHeldHits({ git, held, base: oldCommit, incoming: claim.incoming });
      findings = { candidateMatches, repositoryMatches, heldHits };
    } catch (error) {
      throw new FenceRefusal(FENCE_CODES.ancestryUnavailable, 'the commit being written could not be examined', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // The King read comes last: it is the freshest fact available before the ref update.
    let snapshot = null;
    try {
      snapshot = await king.read(claim.ticket);
    } catch {
      snapshot = null;
    }
    const decision = decideFence({ claim, snapshot, findings });
    if (onDecision) await onDecision(decision);
    if (!decision.admit) throw new FenceRefusal(decision.code, decision.reason, decision.details);
    return decision;
  };
  hook.claim = claim;
  return hook;
}

/** After `landCas` landed: re-read King and report whether the admitted attempt moved. Read-only. */
export async function confirmAdmission({ decision, king }) {
  if (!decision?.admit) throw new Error('only an admitted decision can be confirmed');
  let snapshot = null;
  try {
    snapshot = await king.read(decision.token.ticket);
  } catch {
    snapshot = null;
  }
  return checkAfterLanding({ token: decision.token, snapshot });
}
