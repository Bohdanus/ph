#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { pinnedGit } from './lib/pinned-git-transport.mjs';
import { publicationGraphEnv } from './lib/publication-git-graph.mjs';
import {
  BATCH_ENV,
  BATCH_VERSION,
  currentGateHash,
  fileProofStore,
  hashDestinations,
  judgeBatch,
  listPushUrls,
  PUBLICATION_REMOTES,
  runCandidateGate,
} from './lib/publication-batch.mjs';
import {
  classifyDelivery,
  createPublicationGuard,
  DELIVERY_WAIT,
  deliveryWaitBudget,
  exitCodeFor,
  OUTCOME,
} from './lib/publication-guard.mjs';
import { givesEveryMainPushItsOwnRun } from './lib/ci-push-guard.mjs';
import { checkTmpSpace } from './lib/tmp-space-preflight.mjs';
import { stampEnvironment } from './lib/push-gate-stamp.mjs';
import { resolveKeepalive, sanitizeFailure } from './lib/ssh-origin-keepalive.mjs';

const FULL_SHA = /^[0-9a-f]{40}$/i;
const MAIN_REF = 'refs/heads/main';
/** The one remote whose SSH operations get the keepalive policy (PEWORK-268). The mirror is never touched by it. */
const KEEPALIVE_REMOTE = 'origin';

function run(command, args, { cwd, env = process.env } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw Object.assign(
      new Error(sanitizeFailure(detail || `${command} ${args.join(' ')} failed (${result.status})`)),
      {
        gitStdout: result.stdout ?? '',
        gitStderr: result.stderr ?? '',
        gitStatus: result.status,
      }
    );
  }
  return result.stdout.trim();
}

function git(args, options) {
  return run('git', args, options);
}

/**
 * The options of one git call that talks to a remote. Only origin SSH operations get anything beyond the directory: the
 * SSH command Git would run, with the keepalive policy appended. Publication reads, fetches and pushes all
 * use the push destination, so they all use the push transport policy. The mirror, non-SSH URLs and SSH wrappers
 * run as configured.
 */
function gitOptionsFor(remote, operation, cwd, dependencies) {
  if (remote !== KEEPALIVE_REMOTE) return { cwd };
  let plan = dependencies.transport.get(operation);
  if (plan === undefined) {
    try {
      plan = dependencies.keepalive(remote, operation);
    } catch (error) {
      plan = { applied: false, code: 'resolve-error', reason: sanitizeFailure(error) };
    }
    dependencies.transport.set(operation, plan);
  }
  return plan.applied ? { cwd, env: { ...dependencies.env, ...plan.env } } : { cwd };
}

/** What was decided for each origin operation, for the outcome line and the board. Never includes the command itself. */
function transportReport(dependencies) {
  const origin = {};
  for (const [operation, plan] of dependencies.transport) {
    const decision = plan.applied
      ? { applied: true, source: plan.source, added: plan.added }
      : { applied: false, code: plan.code, reason: plan.reason };
    origin[operation] = plan.effective === undefined ? decision : { ...decision, effective: plan.effective };
  }
  return Object.keys(origin).length === 0 ? {} : { origin };
}

// A push URL can differ from the fetch URL. All publication observations and object fetches use the
// exact push destination, including when a previous process may have partially delivered the batch.
function publicationUrls(dependencies) {
  const listed = dependencies.destinations();
  const urls = {};
  for (const remote of PUBLICATION_REMOTES) {
    const entries = [...new Set(listed[remote] ?? [])];
    if (entries.length !== 1) throw new Error(`${remote} must have exactly one push URL`);
    const url = entries[0];
    // An expanded push URL can itself match an insteadOf rule or a remote name. Reading it
    // directly must reach the same destination that git push <remote> will use.
    const unambiguous =
      typeof url === 'string' &&
      (path.isAbsolute(url) || /^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^(?:[^/@:\s]+@)?[^/:\s]+:.+/i.test(url));
    if (
      typeof url !== 'string' ||
      !url ||
      url.startsWith('-') ||
      !unambiguous ||
      /^[a-z]:[^/\\]/i.test(url) ||
      /^[a-z0-9][a-z0-9+.-]*::/i.test(url)
    ) {
      throw new Error(`refusing publication: ambiguous ${remote} push endpoint`);
    }
    const resolved = dependencies.gitResult(['ls-remote', '--get-url', url], { cwd: dependencies.cwd });
    if (resolved.status !== 0 || resolved.stdout?.trim() !== url) {
      throw new Error(`${remote} push URL cannot be read without further URL rewriting`);
    }
    const checkName = `ph-publish-check-${randomUUID()}`;
    const pushResolved = dependencies.gitResult(['-c', `remote.${checkName}.url=${url}`, 'remote', '-v'], {
      cwd: dependencies.cwd,
    });
    if (pushResolved.status !== 0 || !pushResolved.stdout?.split(/\r?\n/).includes(`${checkName}\t${url} (push)`)) {
      throw new Error(`${remote} push URL cannot be pushed without further URL rewriting`);
    }
    urls[remote] = url;
  }
  if (urls.origin === urls.mirror) throw new Error('origin and mirror must have distinct push URLs');
  return urls;
}

function assertDestinations(dependencies) {
  const current = publicationUrls(dependencies);
  for (const remote of PUBLICATION_REMOTES) {
    if (current[remote] !== dependencies.urls[remote]) {
      throw new Error(`the push destination of ${remote} changed during publication`);
    }
  }
}

function readRemoteMain(remote, cwd, dependencies) {
  const output = dependencies.networkGit(
    ['ls-remote', '--exit-code', dependencies.urls[remote], MAIN_REF],
    gitOptionsFor(remote, 'push', cwd, dependencies)
  );
  const rows = output.split('\n').filter(Boolean);
  const [sha, ref] = (rows[0] ?? '').trim().split(/\s+/);
  if (rows.length !== 1 || ref !== MAIN_REF || !FULL_SHA.test(sha ?? '')) {
    throw new Error(`a push endpoint of ${remote} did not return exactly one valid ${MAIN_REF} ref`);
  }
  return sha.toLowerCase();
}

function fetchRemoteMain(remote, expectedSha, cwd, dependencies) {
  const fetchRef = `refs/codex/publish-main/${process.pid}-${randomUUID()}/${remote}`;
  let fetched = false;
  try {
    dependencies.networkGit(
      ['fetch', '--no-tags', '--no-write-fetch-head', dependencies.urls[remote], `${MAIN_REF}:${fetchRef}`],
      gitOptionsFor(remote, 'push', cwd, dependencies)
    );
    fetched = true;
    const fetchedSha = dependencies.git(['rev-parse', '--verify', `${fetchRef}^{commit}`], { cwd });
    if (fetchedSha.toLowerCase() !== expectedSha) {
      throw new Error(`${remote}/main changed between ls-remote and fetch; retry with fresh refs`);
    }
    return fetchedSha.toLowerCase();
  } finally {
    if (fetched) dependencies.git(['update-ref', '-d', fetchRef], { cwd });
  }
}

/** The pushed commit's own workflow decides which runs its push cancels. Unreadable means wait. */
function pushCancelsNothing(sha, cwd, deps) {
  try {
    const workflow = deps.gitResult(['show', `${sha}:.github/workflows/ci.yml`], { cwd });
    return workflow.status === 0 && givesEveryMainPushItsOwnRun(String(workflow.stdout));
  } catch {
    return false;
  }
}

function assertAncestor(older, newer, message, cwd, dependencies) {
  const result = dependencies.gitResult(['merge-base', '--is-ancestor', older, newer], { cwd });
  if (result.status === 1) throw new Error(message);
  if (result.status !== 0) throw new Error(result.stderr?.trim() || `could not verify ancestry: ${message}`);
}

/** The push names its batch in the environment, so the leg's pre-push hook can check it against the proof. */
function pushPinnedSha(remote, sha, batch, cwd, dependencies) {
  assertDestinations(dependencies);
  const options = gitOptionsFor(remote, 'push', cwd, dependencies);
  dependencies.networkGit(['push', dependencies.urls[remote], `${sha}:${MAIN_REF}`, '--porcelain'], {
    publicationRemote: remote,
    ...options,
    env: { ...(options.env ?? dependencies.env), [BATCH_ENV]: batch.id },
  });
}

// Only Git's per-ref porcelain rejection proves that this push did not update the ref.
// A transport error, a missing status, or [remote failure] can follow an accepted update.
function definitivelyRejected(error, sha) {
  if (!Number.isInteger(error?.gitStatus) || error.gitStatus === 0 || typeof error.gitStdout !== 'string') return false;
  const rows = error.gitStdout.split('\n').filter((line) => line.includes('\t'));
  if (rows.length !== 1) return false;
  const [flag, refs, status, ...extra] = rows[0].split('\t');
  return (
    flag === '!' &&
    refs === `${sha}:${MAIN_REF}` &&
    extra.length === 0 &&
    /^\[(?:remote rejected|rejected)\](?:\s|$)/.test(status ?? '')
  );
}

/** Read the same pinned push destination used by preflight, and verify its configuration is unchanged. */
function tryReadPushEndpointsMain(remote, cwd, dependencies) {
  try {
    assertDestinations(dependencies);
    return { sha: readRemoteMain(remote, cwd, dependencies) };
  } catch (error) {
    return { error };
  }
}

/** An error that names the operation phase it happened in, for the one line the operator reads. */
function phaseError(message, phase, cause) {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { phase });
}

/**
 * The origin ref could not be read back after a push was attempted (or reported success): whether it is at the
 * candidate is UNKNOWN. That defers (exit 75) without another push; a rerun reads the live tips first, so it never
 * replays an origin update that was accepted.
 */
function originUnknown({ normalizedSha, mirrorSha, pushes, pushError, readError }) {
  const attempted = pushes.origin > 0;
  const before = !attempted
    ? 'nothing was pushed'
    : pushError
      ? `the origin push failed (${sanitizeFailure(pushError)})`
      : 'the origin push reported success';
  return outcomeResult(
    OUTCOME.DEFERRED,
    normalizedSha,
    `${before}; origin/main then could not be read back (${sanitizeFailure(readError)}), so whether it is at ${normalizedSha} is UNKNOWN. No further push was made and mirror/main was not touched. Check every push endpoint (git remote get-url --push --all origin, then git ls-remote <url> ${MAIN_REF}), then rerun with the same SHA: the rerun reads the live tips first and does not replay an accepted origin update.`,
    {
      origin: null,
      mirror: mirrorSha,
      pushes,
      disposition: 'UNKNOWN',
      phase: attempted ? 'origin-readback-after-push' : 'origin-readback',
    }
  );
}

export const MAX_FRESH_PREFLIGHTS = 3;

function defaultGuard(cwd, deps) {
  const common = deps.git(['rev-parse', '--git-common-dir'], { cwd });
  return createPublicationGuard({ gitCommonDir: path.resolve(cwd ?? process.cwd(), common) });
}

function outcomeResult(outcome, normalizedSha, reason, extra = {}) {
  return { outcome, sha: normalizedSha, reason, pushes: { origin: 0, mirror: 0 }, ...extra };
}

/**
 * One fresh observation of both live tips for the delivery wait, through the same pinned push destinations and object
 * fetches the publication itself uses, so the ancestry test is valid. A configuration refusal (an ambiguous or
 * multiple push URL) throws exactly as the publication would. A read that fails is returned, not thrown: the wait
 * treats it as "not established this round", never as delivery and never as permission.
 */
function observeLanding(landingSha, cwd, deps) {
  deps.urls = publicationUrls(deps);
  try {
    const originTip = readRemoteMain('origin', cwd, deps);
    const mirrorTip = readRemoteMain('mirror', cwd, deps);
    const origin = fetchRemoteMain('origin', originTip, cwd, deps);
    const mirror = fetchRemoteMain('mirror', mirrorTip, cwd, deps);
    // Only a clean "is an ancestor" (or the tip itself) is containment; a git failure is not "no".
    const contains = (tip) => {
      if (tip === landingSha) return true;
      const { status } = deps.gitResult(['merge-base', '--is-ancestor', landingSha, tip], { cwd });
      if (status === 0) return true;
      if (status === 1) return false;
      throw new Error(`could not verify whether ${landingSha} is an ancestor of ${tip}`);
    };
    return { origin, mirror, originContains: contains(origin), mirrorContains: contains(mirror) };
  } catch (error) {
    return { error };
  }
}

/** Both push endpoints must still answer with the tips a delivery was judged on. Returns the reason it does not, or null. */
function unconfirmedDelivery({ origin, mirror }, cwd, deps) {
  for (const [remote, tip] of [
    ['origin', origin],
    ['mirror', mirror],
  ]) {
    const receipt = tryReadPushEndpointsMain(remote, cwd, deps);
    if (receipt.error || receipt.sha !== tip) {
      const why = receipt.error ? sanitizeFailure(receipt.error) : `it is at ${receipt.sha}, not ${tip}`;
      return `${remote}/main looks delivered, but its push endpoint could not confirm it (${why})`;
    }
  }
  return null;
}

/**
 * `--until-delivered`: take the publication lease, unless the commit the caller cares about is delivered first.
 * It sits OUTSIDE the lease and only retries acquisition; it never gates, pushes or polls CI. Before every attempt,
 * and so after every BUSY, both live tips are read fresh:
 *   both contain the landing commit  -> ALREADY-DELIVERED (the wait is over; nothing is published)
 *   only origin / only the mirror    -> MIRROR-PENDING / RECONCILE as classifyDelivery says (no waiting for it)
 *   neither                          -> try the lease; free: the normal publication runs, BUSY: pause and go again
 * The tips read before the attempt are only a hint: a publisher may deliver between that read and the moment the
 * lease is won. So a won lease reads both tips AGAIN (the lease makes them stable) and judges them the same way; the
 * normal publication runs only if the landing commit is still in neither, and in every other case the lease is
 * released before anything is returned (an unreadable or unconfirmed read blocks that round like any other).
 * The budget ends the wait with BUSY (or DEFERRED when the tips stayed unreadable). It is bounded twice: by the
 * clock and by a poll count derived from the budget, so a stuck clock cannot make it unbounded.
 * @returns {Promise<{ lease: { ok: true; release: () => Promise<void> } } | { result: object }>}
 */
async function acquireLeaseOrDelivery({ sha, landingSha, waitSec }, cwd, deps, guard, dependencies) {
  const { budgetMs, maxPolls, pollMs } = deliveryWaitBudget(waitSec);
  const sleep = dependencies.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = dependencies.now ?? Date.now;

  let polls = 0;
  const finish = (outcome, reason, extra = {}) => ({
    result: {
      ...outcomeResult(outcome, sha, reason, { landing: landingSha, polls, ...extra }),
      gateRuns: deps.gateRuns,
      transport: transportReport(deps),
    },
  });
  /**
   * What one fresh read of both tips means: the wait is over (`done`, the result to return), this round is
   * blocked (`blocked`, why and with what outcome), or the landing commit is in neither (`open`, with the tips).
   */
  const judge = (seen) => {
    if (seen.error) {
      return {
        blocked: {
          outcome: OUTCOME.DEFERRED,
          why: `the live origin/mirror tips could not be established (${sanitizeFailure(seen.error)})`,
        },
      };
    }
    const delivery = classifyDelivery(seen);
    const tips = { origin: seen.origin, mirror: seen.mirror };
    if (delivery === OUTCOME.ALREADY_DELIVERED) {
      const unconfirmed = unconfirmedDelivery(seen, cwd, deps);
      if (unconfirmed === null) {
        return {
          done: finish(
            OUTCOME.ALREADY_DELIVERED,
            `landing commit ${landingSha} is contained in both origin/main and mirror/main; candidate ${sha} was not published and nothing was gated, pushed or polled`,
            tips
          ),
        };
      }
      return { blocked: { outcome: OUTCOME.DEFERRED, why: unconfirmed } };
    }
    if (delivery === OUTCOME.MIRROR_PENDING) {
      return {
        done: finish(
          OUTCOME.MIRROR_PENDING,
          `origin/main contains landing commit ${landingSha} but mirror/main does not; not waiting for the mirror leg, which is the normal publication (rerun without --until-delivered). Nothing was published by this wait`,
          { ...tips, disposition: 'PARTIAL' }
        ),
      };
    }
    if (delivery === OUTCOME.RECONCILE) {
      return {
        done: finish(
          OUTCOME.RECONCILE,
          `mirror/main contains landing commit ${landingSha} but origin/main does not; audit mirror-only history before publishing. Nothing was published by this wait`,
          tips
        ),
      };
    }
    return { open: true, tips };
  };

  const started = now();
  for (;;) {
    const round = judge(observeLanding(landingSha, cwd, deps));
    if (round.done) return round.done;
    // Why this round neither ended the wait nor won the lease.
    let blocked = round.blocked;
    if (round.open) {
      const lease = await guard.lease(sha);
      if (!lease.ok) {
        blocked = { outcome: OUTCOME.BUSY, why: lease.reason, tips: round.tips };
      } else {
        // Won, so the tips are stable now: read them again before committing to a gate and pushes.
        let held;
        try {
          held = judge(observeLanding(landingSha, cwd, deps));
        } catch (error) {
          await lease.release();
          throw error;
        }
        if (held.open) return { lease };
        await lease.release();
        if (held.done) return held.done;
        blocked = held.blocked;
      }
    }

    const remainingMs = budgetMs - (now() - started);
    if (polls >= maxPolls || remainingMs <= 0) {
      return finish(
        blocked.outcome,
        `the wait budget of ${waitSec} s ended after ${polls} pause${polls === 1 ? '' : 's'} (${blocked.why}); landing commit ${landingSha} is not confirmed in both origin/main and mirror/main; nothing was published`,
        blocked.tips
      );
    }
    polls += 1;
    await sleep(Math.min(pollMs, remainingMs));
  }
}

/**
 * The commits a wait names must exist here before it waits at all: a typo in either SHA fails now, from the local
 * object store, not after up to two hours of polling. The candidate's own resolution check repeats under the lease.
 */
function resolveWaitCommits({ sha, landingSha }, cwd, deps) {
  const resolve = (commit) => deps.git(['rev-parse', '--verify', `${commit}^{commit}`], { cwd }).toLowerCase();
  if (resolve(sha) !== sha) throw new Error('the supplied SHA does not resolve to that exact commit');
  if (resolve(landingSha) !== landingSha) {
    throw new Error('the --until-delivered SHA does not resolve to that exact commit');
  }
}

/**
 * Whether a candidate that finds the temp space low may still be served without running a gate. The refusal protects
 * a gate run, so it must not turn a harmless no-op into a failure on a full disk: a candidate whose target (the
 * candidate itself, or the landing commit of a wait) is already delivered, or that holds a publication proof for this
 * exact commit (which may make the gate a no-op), is let through to the normal flow. The normal flow asks again right
 * before any gate would run, so nothing that needs one is let through for good.
 * Read-only and best-effort: the same pinned destinations, live tips and push-endpoint confirmation the publication
 * uses, and ANY doubt (unreadable tips, a refused configuration, an unconfirmed delivery, an unreadable proof) answers
 * false, which is the refusal.
 */
function mayNeedNoGate(target, sha, cwd, deps) {
  try {
    if (deps.proof.load()?.sha === sha) return true;
    const seen = observeLanding(target, cwd, deps);
    return (
      !seen.error &&
      classifyDelivery(seen) === OUTCOME.ALREADY_DELIVERED &&
      unconfirmedDelivery(seen, cwd, deps) === null
    );
  } catch {
    return false;
  }
}

/**
 * The single protected publication entrypoint. Under PEDEC-43, one paid model may act as publisher.
 * Every path goes through the same decision before any CI poll or ref write:
 *   lease (a duplicate request is BUSY) -> fresh live refs -> ALREADY-DELIVERED (zero CI poll, zero push)
 *   -> lineage checks -> bounded CI wait (two registered snapshots, quiet unless the push cancels nothing;
 *      a wait ending is never permission)
 *   -> re-read the live refs after the wait (moved: start over, bounded) -> the pinned pushes.
 */
export async function publishMain(
  sha,
  { cwd = process.cwd(), env = process.env, dependencies = {}, requireOrigin = false, untilDelivered = null } = {}
) {
  if (!FULL_SHA.test(sha ?? '')) throw new Error('provide the full 40-character reviewed commit SHA');
  const normalizedSha = sha.toLowerCase();
  // Opt-in delivery wait (--until-delivered): validated before anything else is touched.
  let waitPlan = null;
  if (untilDelivered) {
    if (!FULL_SHA.test(untilDelivered.sha ?? '')) {
      throw new Error('the --until-delivered SHA must be a full 40-character commit SHA');
    }
    const { waitSec } = deliveryWaitBudget(untilDelivered.waitSec);
    waitPlan = { sha: normalizedSha, landingSha: untilDelivered.sha.toLowerCase(), waitSec };
  }
  const deps = {
    env,
    cwd,
    requireOrigin,
    // What was decided for each origin operation, filled in on first use.
    transport: new Map(),
    keepalive:
      dependencies.keepalive ??
      ((remote, operation) =>
        resolveKeepalive({
          remote,
          operation,
          cwd,
          env,
          gitResult: deps.gitResult,
        })),
    networkGit:
      dependencies.networkGit ??
      dependencies.git ??
      ((args, options) => pinnedGit(args, { ...options, env: publicationGraphEnv(options?.env ?? env) })),
    git:
      dependencies.git ?? ((args, options) => git(args, { ...options, env: publicationGraphEnv(options?.env ?? env) })),
    gitResult:
      dependencies.gitResult ??
      ((args, options) => {
        const result = spawnSync('git', args, {
          cwd: options.cwd,
          env: publicationGraphEnv(options.env ?? env),
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        if (result.error) throw result.error;
        return { status: result.status, stdout: result.stdout, stderr: result.stderr };
      }),
  };
  deps.gate = dependencies.gate ?? ((candidate) => runCandidateGate({ sha: candidate, cwd, env }));
  deps.tree = dependencies.tree ?? ((candidate) => deps.git(['rev-parse', '--verify', `${candidate}^{tree}`], { cwd }));
  deps.destinations =
    dependencies.destinations ??
    (() =>
      Object.fromEntries(
        PUBLICATION_REMOTES.map((remote) => [remote, listPushUrls(remote, (args) => deps.gitResult(args, { cwd }))])
      ));
  // Whether THIS invocation already spent its one gate.
  deps.gateRuns = 0;
  const guard = dependencies.guard ?? defaultGuard(cwd, deps);
  deps.proof =
    dependencies.proof ?? fileProofStore(path.resolve(cwd, deps.git(['rev-parse', '--git-common-dir'], { cwd })));

  if (waitPlan) resolveWaitCommits(waitPlan, cwd, deps);

  // Cheapest check first: before the lease, the heavy slot or any gate. Low space refuses a candidate that has to
  // run a gate; one that is already delivered, or may resume from its proof, is let through, and ensureGate asks
  // again right before it would really run the gate (after the lease and after any wait).
  deps.tmpSpace = dependencies.tmpSpace ?? (() => checkTmpSpace({ env }));
  const space = deps.tmpSpace();
  if (!space.ok && !mayNeedNoGate(waitPlan?.landingSha ?? normalizedSha, normalizedSha, cwd, deps)) {
    return outcomeResult(OUTCOME.TMP_SPACE_LOW, normalizedSha, space.reason);
  }

  let lease;
  if (waitPlan) {
    const waited = await acquireLeaseOrDelivery(waitPlan, cwd, deps, guard, dependencies);
    if (waited.result) return waited.result;
    lease = waited.lease;
  } else {
    lease = await guard.lease(normalizedSha);
    if (!lease.ok) return outcomeResult(OUTCOME.BUSY, normalizedSha, lease.reason);
  }
  try {
    for (let attempt = 1; attempt <= MAX_FRESH_PREFLIGHTS; attempt += 1) {
      const outcome = await publishOnce(normalizedSha, cwd, deps, guard);
      if (outcome !== 'MOVED') return { ...outcome, gateRuns: deps.gateRuns, transport: transportReport(deps) };
    }
    return {
      ...outcomeResult(
        OUTCOME.DEFERRED,
        normalizedSha,
        `origin/main or mirror/main kept moving during ${MAX_FRESH_PREFLIGHTS} fresh preflights; nothing was published`
      ),
      transport: transportReport(deps),
    };
  } finally {
    await lease.release();
  }
}

/** Records what one leg did, in the proof: the hook reads it, and so does a resume. */
function recordLeg(batch, remote, state, deps, tip) {
  batch.legs[remote] = tip === undefined ? { state } : { state, tip };
  deps.proof.save(batch);
}

/**
 * The one full gate of the pair, or the proof that it already passed for exactly this batch: same commit, tree,
 * destinations and gate, not expired, and each remote at a tip consistent with its recorded leg state.
 */
async function ensureGate(sha, tips, deps) {
  const stop = (reason, extra = {}) => ({
    stop: outcomeResult(OUTCOME.DEFERRED, sha, reason, { ...tips, phase: 'gate', ...extra }),
  });
  let destinations;
  try {
    assertDestinations(deps);
    destinations = Object.fromEntries(
      PUBLICATION_REMOTES.map((remote) => [remote, hashDestinations([deps.urls[remote]])])
    );
  } catch (error) {
    return stop(`the push destinations are unknown (${sanitizeFailure(error)}); nothing was pushed`);
  }
  const expected = {
    sha,
    tree: deps.tree(sha),
    destinations,
    gateHash: currentGateHash(),
    environment: stampEnvironment(),
  };

  const stored = deps.proof.load();
  const sameDestinations =
    stored &&
    PUBLICATION_REMOTES.every(
      (remote) => JSON.stringify(stored.destinations?.[remote]) === JSON.stringify(destinations[remote])
    );
  const untouched =
    stored?.version === BATCH_VERSION &&
    ['pending', 'failed'].includes(stored.legs?.origin?.state) &&
    stored.tips?.origin !== stored.sha &&
    stored.legs?.mirror?.state === 'pending';
  const contains = (older, tip) =>
    FULL_SHA.test(older ?? '') &&
    (older === tip || deps.gitResult(['merge-base', '--is-ancestor', older, tip], { cwd: deps.cwd }).status === 0);
  if (stored && stored.sha !== sha) {
    // Live tips only establish completion at the destinations named in the original proof.
    const complete = sameDestinations && contains(stored.sha, tips.origin) && contains(stored.sha, tips.mirror);
    if (!untouched && !complete) {
      return stop(
        'another candidate has an unresolved publication proof; audit its original remote tips before retiring the proof or publishing another candidate',
        { disposition: 'UNKNOWN' }
      );
    }
  }
  if (stored?.sha === sha) {
    const verdict = judgeBatch(stored, { ...expected, now: Date.now() });
    if (!sameDestinations && !untouched) {
      return stop(
        'the push destination changed for an unresolved publication proof; nothing was pushed. Restore and audit the original destinations before retrying.',
        { disposition: 'UNKNOWN' }
      );
    }
    // A delivered leg that moved back, or an unknown attempt at its old tip, cannot be replayed.
    const moved = PUBLICATION_REMOTES.find((remote) => {
      const state = stored.legs?.[remote]?.state;
      if (tips[remote] === sha) return false;
      if (
        remote === 'origin' &&
        state === 'delivered' &&
        tips.origin === stored.legs.origin.tip &&
        contains(sha, tips.origin)
      )
        return false;
      if (stored.version !== BATCH_VERSION || (state !== 'pending' && state !== 'failed')) return true;
      return tips[remote] !== stored.tips?.[remote];
    });
    if (moved) {
      const state = stored.legs?.[moved]?.state;
      return stop(
        `${moved}/main moved or has an unconfirmed delivery since the gate; nothing was pushed. The proof was retained. Audit the live remote and the previous publication before retiring the proof or retrying.`,
        { disposition: state === 'delivered' ? 'PARTIAL' : 'UNKNOWN' }
      );
    }
    if (verdict.ok) {
      stored.publisherPid = process.pid;
      stored.ciReady = false;
      deps.proof.save(stored);
      return { batch: stored };
    }
    if (!untouched) {
      const originConfirmed =
        contains(sha, tips.origin) &&
        (tips.origin === sha || (stored.legs?.origin?.state === 'delivered' && stored.legs.origin.tip === tips.origin));
      const mirrorConsistent = tips.mirror === sha || tips.mirror === stored.tips?.mirror;
      if (!sameDestinations || !originConfirmed || !mirrorConsistent) {
        return stop(
          `the proof cannot be used (${verdict.reason}); nothing was pushed. The unresolved proof was retained for audit.`,
          { disposition: 'UNKNOWN' }
        );
      }
      // Keep the old proof until a fresh gate succeeds, including if the gate fails or defers.
    }
  }
  if (deps.gateRuns > 0) {
    return stop('a remote moved after the gate passed; nothing was published. Rerun for a new batch.');
  }

  // The last moment before a gate run, so the only one that matters: a candidate that is already delivered, or whose
  // proof still holds, never gets here, and one that waited for the lease may find the disk fuller than at the start.
  const space = deps.tmpSpace();
  if (!space.ok) {
    return { stop: outcomeResult(OUTCOME.TMP_SPACE_LOW, sha, space.reason, { ...tips, phase: 'gate' }) };
  }

  const gate = await deps.gate(sha);
  if (gate.status === 75) return stop('the push gate deferred (exit 75) and did not run; nothing was pushed');
  if (gate.status !== 0) {
    throw phaseError(`the push gate failed with exit ${gate.status}; nothing was pushed`, 'gate');
  }
  deps.gateRuns += 1;
  const batch = {
    version: BATCH_VERSION,
    id: randomUUID(),
    ...expected,
    tips,
    passedAtMs: Date.now(),
    publisherPid: process.pid,
    ciReady: false,
    legs: {
      origin: contains(sha, tips.origin) ? { state: 'delivered', tip: tips.origin } : { state: 'pending' },
      mirror: tips.mirror === sha ? { state: 'delivered' } : { state: 'pending' },
    },
  };
  deps.proof.save(batch);
  return { batch };
}

async function publishOnce(normalizedSha, cwd, deps, guard) {
  const resolvedSha = deps.git(['rev-parse', '--verify', `${normalizedSha}^{commit}`], { cwd }).toLowerCase();
  if (resolvedSha !== normalizedSha) throw new Error('the supplied SHA does not resolve to that exact commit');

  // Pin the endpoints before any live observation. A remote with multiple push URLs can partially
  // succeed in one git push, so it is deliberately refused before the gate or any ref write.
  deps.urls = publicationUrls(deps);
  const initialOriginSha = readRemoteMain('origin', cwd, deps);
  const initialMirrorSha = readRemoteMain('mirror', cwd, deps);
  const originSha = fetchRemoteMain('origin', initialOriginSha, cwd, deps);
  const mirrorSha = fetchRemoteMain('mirror', initialMirrorSha, cwd, deps);

  const contains = (tip) => deps.gitResult(['merge-base', '--is-ancestor', normalizedSha, tip], { cwd }).status === 0;
  const originContains = originSha === normalizedSha || contains(originSha);
  const delivery = classifyDelivery({ originContains, mirrorContains: contains(mirrorSha) });
  if (deps.requireOrigin && !originContains) {
    return outcomeResult(
      OUTCOME.RECONCILE,
      normalizedSha,
      'mirror-only sync requires origin/main to contain the target at its push endpoint; nothing was pushed',
      { origin: originSha, mirror: mirrorSha }
    );
  }
  if (delivery === OUTCOME.ALREADY_DELIVERED) {
    for (const [remote, tip] of [
      ['origin', originSha],
      ['mirror', mirrorSha],
    ]) {
      const receipt = tryReadPushEndpointsMain(remote, cwd, deps);
      if (receipt.error || receipt.sha !== tip) {
        const why = receipt.error ? sanitizeFailure(receipt.error) : `it is at ${receipt.sha}, not ${tip}`;
        return outcomeResult(
          OUTCOME.DEFERRED,
          normalizedSha,
          `${remote}/main looks delivered, but its push endpoint could not confirm it (${why}); nothing was pushed`,
          { origin: originSha, mirror: mirrorSha, disposition: 'UNKNOWN' }
        );
      }
    }
    return outcomeResult(
      OUTCOME.ALREADY_DELIVERED,
      normalizedSha,
      'origin/main and mirror/main both contain the reviewed commit',
      {
        origin: originSha,
        mirror: mirrorSha,
      }
    );
  }

  if (delivery === OUTCOME.RECONCILE) {
    return outcomeResult(
      OUTCOME.RECONCILE,
      normalizedSha,
      'mirror/main contains the candidate but origin/main does not; audit mirror-only history before publishing',
      { origin: originSha, mirror: mirrorSha }
    );
  }
  if (!deps.requireOrigin) {
    assertAncestor(originSha, normalizedSha, 'origin/main is not an ancestor of the reviewed commit', cwd, deps);
  }
  // Commits only the mirror has are never published over. A candidate that already contains them reconciles the two:
  // both legs stay ordinary fast-forwards.
  if (
    deps.requireOrigin ||
    deps.gitResult(['merge-base', '--is-ancestor', mirrorSha, originSha], { cwd }).status !== 0
  ) {
    assertAncestor(
      mirrorSha,
      normalizedSha,
      'mirror/main contains commits that are in neither origin/main nor the reviewed commit; audit mirror-only history and merge it into the candidate before publishing',
      cwd,
      deps
    );
  }

  const gated = await ensureGate(normalizedSha, { origin: originSha, mirror: mirrorSha }, deps);
  if (gated.stop) return gated.stop;
  const { batch } = gated;

  // One bounded wait for the prior mirror main to be registered in CI and, unless the candidate's push cannot
  // cancel an earlier run, for CI to be idle. Origin and mirror are ONE batch: this is the only wait, before the
  // first push, never between the two legs.
  const ci = await guard.waitForCi({
    priorMirrorSha: mirrorSha,
    ...(pushCancelsNothing(normalizedSha, cwd, deps) && { runsMayOverlap: true }),
  });
  if (ci.outcome !== 'READY') {
    return outcomeResult(ci.outcome ?? OUTCOME.DEFERRED, normalizedSha, ci.reason ?? 'CI was not proven idle', {
      origin: originSha,
      mirror: mirrorSha,
    });
  }
  // The wait can be long: the endpoints and live refs must still be what the preflight judged.
  assertDestinations(deps);
  if (readRemoteMain('origin', cwd, deps) !== originSha || readRemoteMain('mirror', cwd, deps) !== mirrorSha) {
    return 'MOVED';
  }

  // The hook accepts a leg only after this invocation's CI wait and live-tip checks.
  batch.ciReady = true;
  deps.proof.save(batch);
  const pushes = { origin: 0, mirror: 0 };
  // Set only when a failed push was read back and found accepted: that read is the fresh one, so it is not repeated.
  let acceptedTip = null;
  if (!deps.requireOrigin && originSha !== normalizedSha) {
    assertDestinations(deps);
    if (readRemoteMain('origin', cwd, deps) !== originSha) {
      throw new Error('origin/main moved during preflight; no refs were published');
    }
    let pushError = null;
    // Persist uncertainty before invoking Git. A killed publisher must never replay a
    // possibly accepted update if the remote subsequently returns to its old tip.
    recordLeg(batch, 'origin', 'unknown', deps);
    pushes.origin += 1;
    try {
      pushPinnedSha('origin', normalizedSha, batch, cwd, deps);
    } catch (error) {
      pushError = error;
    }
    if (pushError !== null) {
      // The push's own answer is not the verdict: the server may have accepted the update before the connection
      // failed. The origin ref, read back once, decides: accepted, unchanged, moved, or unknown (defer, no new push).
      const readback = tryReadPushEndpointsMain('origin', cwd, deps);
      if (readback.error) {
        recordLeg(batch, 'origin', 'unknown', deps);
        return originUnknown({ normalizedSha, mirrorSha, pushes, pushError, readError: readback.error });
      }
      if (readback.sha === normalizedSha) {
        // Accepted: the update landed although the push reported a failure.
        acceptedTip = readback.sha;
      } else if (readback.sha !== originSha) {
        recordLeg(batch, 'origin', 'unknown', deps);
        throw phaseError(
          `origin/main changed from ${originSha} to ${readback.sha} while publishing ${normalizedSha}; this command could not confirm the requested publication and did not update mirror/main. Fetch, review the live tip, and rerun with its accepted SHA. Git error: ${sanitizeFailure(pushError)}`,
          'origin-push',
          pushError
        );
      } else if (!definitivelyRejected(pushError, normalizedSha)) {
        recordLeg(batch, 'origin', 'unknown', deps);
        return outcomeResult(
          OUTCOME.DEFERRED,
          normalizedSha,
          `the origin push reported a failure and origin/main is at its starting tip ${originSha}. The update may have been accepted and reset. The proof was retained; audit origin before retrying. Git error: ${sanitizeFailure(pushError)}`,
          { origin: originSha, mirror: mirrorSha, pushes, disposition: 'UNKNOWN', phase: 'origin-push' }
        );
      } else {
        recordLeg(batch, 'origin', 'failed', deps);
        throw phaseError(
          `origin push failed while origin/main remained at ${originSha}; mirror/main was not updated. Resolve the Git push error, then retry with the reviewed SHA. Git error: ${sanitizeFailure(pushError)}`,
          'origin-push',
          pushError
        );
      }
    }
  }

  // Even a successful push must be confirmed at the push endpoint before the mirror may run.
  const published = acceptedTip === null ? tryReadPushEndpointsMain('origin', cwd, deps) : { sha: acceptedTip };
  if (published.error)
    return originUnknown({ normalizedSha, mirrorSha, pushes, pushError: null, readError: published.error });
  const publishedOriginSha = published.sha;
  const expectedOriginSha = deps.requireOrigin ? originSha : normalizedSha;
  if (publishedOriginSha !== expectedOriginSha) {
    throw new Error(`origin/main is ${publishedOriginSha}, expected ${expectedOriginSha}`);
  }
  recordLeg(batch, 'origin', 'delivered', deps, publishedOriginSha);

  assertDestinations(deps);
  const currentMirrorSha = readRemoteMain('mirror', cwd, deps);
  if (currentMirrorSha !== mirrorSha) {
    throw new Error(
      `mirror/main moved during publication (${mirrorSha} -> ${currentMirrorSha}); origin/main is published at ${publishedOriginSha}, mirror was left untouched. Audit the new mirror tip and rerun with the accepted origin SHA; never force-push.`
    );
  }
  if (readRemoteMain('origin', cwd, deps) !== publishedOriginSha) {
    throw new Error(
      `origin/main moved before mirror sync; origin/main is no longer ${publishedOriginSha}, and mirror was left untouched. Review the new origin tip and rerun with its accepted SHA; never force-push.`
    );
  }
  if (currentMirrorSha !== normalizedSha) {
    try {
      recordLeg(batch, 'mirror', 'unknown', deps);
      pushes.mirror += 1;
      pushPinnedSha('mirror', normalizedSha, batch, cwd, deps);
    } catch (error) {
      const message = sanitizeFailure(error);
      const readback = tryReadPushEndpointsMain('mirror', cwd, deps);
      if (readback.error) {
        recordLeg(batch, 'mirror', 'unknown', deps);
        return outcomeResult(
          OUTCOME.MIRROR_PENDING,
          normalizedSha,
          `origin/main is published at ${publishedOriginSha}; the mirror push reported a failure and mirror/main could not be read back (${sanitizeFailure(readback.error)}), so whether it is delivered is UNKNOWN. Rerun with the same SHA: it reads the live tips first. Git error: ${message}`,
          { origin: publishedOriginSha, mirror: null, pushes, disposition: 'UNKNOWN' }
        );
      }
      const currentMirrorTip = readback.sha;
      if (currentMirrorTip === normalizedSha) {
        // The server may have accepted the update before the connection failed.
      } else if (currentMirrorTip === mirrorSha && !definitivelyRejected(error, normalizedSha)) {
        recordLeg(batch, 'mirror', 'unknown', deps);
        return outcomeResult(
          OUTCOME.MIRROR_PENDING,
          normalizedSha,
          `origin/main is published at ${publishedOriginSha}; the mirror push failed and mirror/main is at its starting tip ${mirrorSha}. The update may have been accepted and reset. The proof was retained; audit the mirror before retrying. Git error: ${message}`,
          { origin: publishedOriginSha, mirror: mirrorSha, pushes, disposition: 'UNKNOWN' }
        );
      } else if (currentMirrorTip === mirrorSha) {
        // Git explicitly rejected this update, so the unchanged tip can be retried.
        recordLeg(batch, 'mirror', 'failed', deps);
        return outcomeResult(
          OUTCOME.MIRROR_PENDING,
          normalizedSha,
          `origin/main is published at ${publishedOriginSha}; the mirror push failed or was deferred (mirror/main still at ${mirrorSha}). Rerun with the same SHA to push only the mirror leg. Git error: ${message}`,
          { origin: publishedOriginSha, mirror: mirrorSha, pushes, disposition: 'PARTIAL' }
        );
      } else {
        recordLeg(batch, 'mirror', 'unknown', deps);
        throw new Error(
          `mirror/main changed from ${mirrorSha} to ${currentMirrorTip} during publication; origin/main is published at ${publishedOriginSha}, but the mirror was not updated to it. Audit the new mirror tip and rerun with the accepted origin SHA; never force-push. Git error: ${message}`,
          { cause: error }
        );
      }
    }
  }

  assertDestinations(deps);
  const publishedMirrorSha = readRemoteMain('mirror', cwd, deps);
  if (publishedMirrorSha !== normalizedSha) {
    throw new Error(
      `origin/main is published at ${publishedOriginSha}, but mirror/main is ${publishedMirrorSha}; audit mirror-only history and rerun with the accepted origin SHA. Never force-push.`
    );
  }
  const finalOriginSha = readRemoteMain('origin', cwd, deps);
  if (finalOriginSha !== publishedOriginSha) {
    throw new Error(
      `mirror/main is published at ${normalizedSha}, but origin/main moved to ${finalOriginSha}; review the new origin tip and rerun with its accepted SHA.`
    );
  }
  // Success is claimed only for what both push destinations answer with.
  for (const remote of PUBLICATION_REMOTES) {
    const receipt = tryReadPushEndpointsMain(remote, cwd, deps);
    const expectedTip = remote === 'origin' ? publishedOriginSha : normalizedSha;
    if (receipt.error || receipt.sha !== expectedTip) {
      const why = receipt.error ? sanitizeFailure(receipt.error) : `it is at ${receipt.sha}`;
      recordLeg(batch, remote, 'unknown', deps);
      return outcomeResult(
        remote === 'origin' ? OUTCOME.DEFERRED : OUTCOME.MIRROR_PENDING,
        normalizedSha,
        `the pushes ran, but the push endpoint of ${remote} did not confirm ${expectedTip} (${why}); rerun with the same SHA`,
        { pushes, disposition: 'UNKNOWN', phase: 'final-readback' }
      );
    }
  }
  recordLeg(batch, 'mirror', 'delivered', deps);
  return {
    outcome: OUTCOME.PUBLISHED,
    sha: normalizedSha,
    origin: finalOriginSha,
    mirror: publishedMirrorSha,
    delivery: delivery ?? null,
    pushes,
  };
}

const shortSha = (value) => String(value ?? '').slice(0, 9);

/** The one outcome line: what happened, to which candidate, how many pushes actually ran, and the phase if there is one. */
export function describeOutcome(result) {
  const { origin, mirror } = result.pushes ?? { origin: 0, mirror: 0 };
  if (result.outcome === OUTCOME.PUBLISHED) {
    if (result.origin && result.origin !== result.sha) {
      return `${OUTCOME.PUBLISHED}: origin/main at ${result.origin}, mirror/main at ${result.sha} (pushes: origin ${origin}, mirror ${mirror})`;
    }
    return `${OUTCOME.PUBLISHED}: origin/main and mirror/main at ${result.sha} (pushes: origin ${origin}, mirror ${mirror})`;
  }
  const pushed = origin || mirror ? `origin ${origin}, mirror ${mirror}` : 'none';
  const phase = result.phase ? `; phase: ${result.phase}` : '';
  const disposition = result.disposition ? ` [${result.disposition}]` : '';
  return `${result.outcome}${disposition}: ${result.reason} (candidate ${shortSha(result.sha)}; pushes: ${pushed}${phase})`;
}

/** The one error line: the operation phase when the failure names one, then the message. */
export function describeError(error) {
  const phase = error?.phase ? `[${error.phase}] ` : '';
  return `publish-main: ${phase}${error instanceof Error ? error.message : String(error)}`;
}

function describeEffective(effective) {
  if (effective.status === 'effective')
    return `effective on the command line (${effective.interval}s x ${effective.countMax})`;
  if (effective.status === 'ineffective') {
    return `INEFFECTIVE on the command line (interval ${effective.interval === null ? 'unread' : `${effective.interval}s`}, count ${effective.countMax ?? 'unread'}): an earlier -o wins`;
  }
  return 'effectiveness unverified (not settled by the command line)';
}

/** One line on whether the SSH keepalive policy was applied to origin, and if not why not. Null when origin never ran. */
export function describeTransport(transport) {
  const parts = [];
  for (const [operation, label] of [
    ['fetch', 'read'],
    ['push', 'push'],
  ]) {
    const entry = transport?.origin?.[operation];
    if (!entry) continue;
    const decision = entry.applied
      ? `${label} applied (${entry.added.join(', ')}; on ${entry.source})`
      : `${label} not applied (${entry.code})`;
    parts.push(entry.effective === undefined ? decision : `${decision}, ${describeEffective(entry.effective)}`);
  }
  return parts.length === 0 ? null : `ssh keepalive, origin: ${parts.join('; ')}`;
}

const USAGE = `usage: node scripts/publish-main.mjs --sha <full-reviewed-commit-sha> [--until-delivered <full-landing-commit-sha> [--wait-sec <1-${DELIVERY_WAIT.maxSec}>]]`;

/**
 * Without the wait flags this is the old exact `--sha <40hex>` and returns `{ sha }`. `--until-delivered <landing>` opts
 * into the delivery wait (publishMain's `untilDelivered`); `--wait-sec N` (whole seconds, 1 to the maximum, default
 * 30 minutes) only sizes it and is refused without it. Unknown flags, repeated flags and missing or bad values are
 * refused.
 */
export function parseArgs(argv) {
  const refuse = (detail) => new Error(detail ? `${USAGE} (${detail})` : USAGE);
  const seen = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (!['--sha', '--until-delivered', '--wait-sec'].includes(flag)) throw refuse();
    if (flag in seen) throw refuse(`${flag} given twice`);
    const value = argv[index + 1];
    if (typeof value !== 'string') throw refuse(`${flag} needs a value`);
    seen[flag] = value;
  }
  if (!FULL_SHA.test(seen['--sha'] ?? '')) throw refuse();
  if (!('--until-delivered' in seen)) {
    if ('--wait-sec' in seen) throw refuse('--wait-sec only applies with --until-delivered');
    return { sha: seen['--sha'].toLowerCase() };
  }
  if (!FULL_SHA.test(seen['--until-delivered'])) {
    throw refuse('--until-delivered needs a full 40-character commit SHA');
  }
  let waitSec = DELIVERY_WAIT.defaultSec;
  if ('--wait-sec' in seen) {
    const raw = seen['--wait-sec'];
    waitSec = /^[1-9]\d*$/.test(raw) ? Number(raw) : Number.NaN;
    if (!(waitSec >= 1 && waitSec <= DELIVERY_WAIT.maxSec)) {
      throw refuse(`--wait-sec must be a whole number of seconds from 1 to ${DELIVERY_WAIT.maxSec}`);
    }
  }
  return { sha: seen['--sha'].toLowerCase(), untilDelivered: seen['--until-delivered'].toLowerCase(), waitSec };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { sha, untilDelivered, waitSec } = parseArgs(process.argv.slice(2));
    const result = await (untilDelivered
      ? publishMain(sha, { untilDelivered: { sha: untilDelivered, waitSec } })
      : publishMain(sha));
    process.stdout.write(`${describeOutcome(result)}\n`);
    if (result.gateRuns > 0) process.stdout.write(`full gate runs in this invocation: ${result.gateRuns}\n`);
    const transport = describeTransport(result.transport);
    if (transport) process.stdout.write(`${transport}\n`);
    process.exitCode = exitCodeFor(result.outcome);
  } catch (error) {
    process.stderr.write(`${describeError(error)}\n`);
    process.exitCode = 1;
  }
}
