#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { pinnedGit } from './lib/pinned-git-transport.mjs';
import { classifyDelivery, createPublicationGuard, exitCodeFor, OUTCOME } from './lib/publication-guard.mjs';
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
    throw new Error(detail || `${command} ${args.join(' ')} failed (${result.status})`);
  }
  return result.stdout.trim();
}

function git(args, options) {
  return run('git', args, options);
}

/**
 * The options of one git call that talks to a remote. Only origin SSH operations get anything beyond the directory: the
 * SSH command Git would run, with the keepalive policy appended (lib/ssh-keepalive.mjs). The mirror, every non-SSH URL,
 * a GIT_SSH wrapper and any other transport run exactly as before. `operation` is 'fetch' for reads (ls-remote, fetch)
 * and 'push', because Git reads the push URL and the fetch URL separately and they can differ.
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

/** Pin Git's expanded push URLs for the entire attempt. Fetch URLs may differ. */
function assertPublicationEndpoint(remote, cwd, dependencies) {
  const result = dependencies.gitResult(['remote', 'get-url', '--push', '--all', remote], { cwd });
  if (result.status !== 0 || typeof result.stdout !== 'string') {
    throw new Error(`could not verify the ${remote} push endpoint`);
  }
  const urls = [
    ...new Set(
      result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    ),
  ];
  if (urls.length === 0) throw new Error(`${remote} has no push endpoint`);
  // Reading an expanded push URL as a standalone URL must not trigger another insteadOf rewrite.
  for (const url of urls) {
    // A bare relative target such as "foo" can be interpreted as a configured remote
    // named foo by git push/fetch, including that remote's separate pushurl.
    const unambiguous =
      path.isAbsolute(url) || /^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^(?:[^/@:\s]+@)?[^/:\s]+:.+/i.test(url);
    if (url.startsWith('-') || !unambiguous || /^[a-z]:[^/\\]/i.test(url) || /^[a-z0-9][a-z0-9+.-]*::/i.test(url)) {
      throw new Error(`refusing publication: ambiguous ${remote} push endpoint`);
    }
    const resolved = dependencies.gitResult(['ls-remote', '--get-url', url], { cwd });
    if (resolved.status !== 0 || resolved.stdout?.trim() !== url) {
      throw new Error(`refusing publication: ${remote} push endpoint cannot be read without URL rewriting`);
    }
    // An explicit URL passed to push can itself be rewritten by pushInsteadOf. Ask Git how
    // it resolves a fresh remote with this URL before using it as a pinned push target.
    const checkName = `ph-publish-check-${randomUUID()}`;
    const pushResolved = dependencies.gitResult(['-c', `remote.${checkName}.url=${url}`, 'remote', '-v'], { cwd });
    if (pushResolved.status !== 0 || !pushResolved.stdout?.split(/\r?\n/).includes(`${checkName}\t${url} (push)`)) {
      throw new Error(`refusing publication: ${remote} push endpoint cannot be pushed without URL rewriting`);
    }
  }
  const previous = dependencies.endpoints.get(remote);
  if (previous !== undefined && JSON.stringify(previous) !== JSON.stringify(urls)) {
    throw new Error(`refusing publication: ${remote} push endpoints changed during preflight`);
  }
  dependencies.endpoints.set(remote, urls);
  return urls;
}

/** Fail before any remote mutation when origin and mirror share a push destination. */
function assertDistinctPublicationEndpoints(cwd, dependencies) {
  const originUrls = assertPublicationEndpoint('origin', cwd, dependencies);
  const mirrorUrls = new Set(assertPublicationEndpoint('mirror', cwd, dependencies));
  if (originUrls.some((url) => mirrorUrls.has(url))) {
    throw new Error('origin and mirror must have distinct push URLs');
  }
}

function readRemoteMain(remote, cwd, dependencies) {
  return readPushEndpointsMain(remote, cwd, dependencies);
}

function fetchRemoteMain(remote, expectedSha, cwd, dependencies) {
  const [url] = assertPublicationEndpoint(remote, cwd, dependencies);
  const fetchRef = `refs/codex/publish-main/${process.pid}-${randomUUID()}/${remote}`;
  let fetched = false;
  try {
    dependencies.networkGit(
      ['fetch', '--no-tags', '--no-write-fetch-head', url, `${MAIN_REF}:${fetchRef}`],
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

function assertAncestor(older, newer, message, cwd, dependencies) {
  const result = dependencies.gitResult(['merge-base', '--is-ancestor', older, newer], { cwd });
  if (result.status === 1) throw new Error(message);
  if (result.status !== 0) throw new Error(result.stderr?.trim() || `could not verify ancestry: ${message}`);
}

function pushPinnedSha(remote, sha, cwd, dependencies, onAttempt) {
  const urls = assertPublicationEndpoint(remote, cwd, dependencies);
  // Push the pinned URLs themselves. A remote name would resolve its configuration again here.
  for (const url of urls) {
    onAttempt();
    dependencies.networkGit(['push', url, `${sha}:${MAIN_REF}`], gitOptionsFor(remote, 'push', cwd, dependencies));
  }
}

/** A read that reports its failure instead of throwing: "could not read it back" is a fact the caller must act on. */
function tryReadRemoteMain(remote, cwd, dependencies) {
  try {
    return { sha: readRemoteMain(remote, cwd, dependencies) };
  } catch (error) {
    return { error };
  }
}

/**
 * Read origin/main back from the exact endpoint(s) the push went to: every URL of `git remote get-url --push --all
 * origin` (so pushurl and pushInsteadOf count), not the fetch URL, which can be another endpoint. They must all agree;
 * a URL list that cannot be read, a read that fails, or endpoints that disagree is an error, never a guess.
 */
function readPushEndpointsMain(remote, cwd, dependencies) {
  const urls = assertPublicationEndpoint(remote, cwd, dependencies);
  const tips = urls.map((url) => {
    const output = dependencies.networkGit(
      ['ls-remote', '--exit-code', url, MAIN_REF],
      gitOptionsFor(remote, 'push', cwd, dependencies)
    );
    const rows = output.split('\n').filter(Boolean);
    const [sha, ref] = (rows[0] ?? '').trim().split(/\s+/);
    if (rows.length !== 1 || ref !== MAIN_REF || !FULL_SHA.test(sha ?? '')) {
      throw new Error(`a push endpoint of ${remote} did not return exactly one valid ${MAIN_REF} ref`);
    }
    return sha.toLowerCase();
  });
  if (new Set(tips).size !== 1) {
    throw new Error(`the ${urls.length} push endpoints of ${remote} disagree about ${MAIN_REF}`);
  }
  return tips[0];
}

/** The push-endpoint read that reports its failure instead of throwing (see readPushEndpointsMain). */
function tryReadPushEndpointsMain(cwd, dependencies) {
  try {
    return { sha: readPushEndpointsMain('origin', cwd, dependencies) };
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
    { origin: null, mirror: mirrorSha, pushes, phase: attempted ? 'origin-readback-after-push' : 'origin-readback' }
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
 * The single protected publication entrypoint (PEDEC-21 publisher only). Every path goes through the same
 * decision before any CI poll or ref write:
 *   lease (a duplicate request is BUSY) -> fresh live refs -> ALREADY-DELIVERED (zero CI poll, zero push)
 *   -> lineage checks -> bounded CI wait (two quiet registered snapshots; a wait ending is never permission)
 *   -> re-read the live refs after the wait (moved: start over, bounded) -> the pinned pushes.
 */
export async function publishMain(sha, { cwd = process.cwd(), env = process.env, dependencies = {} } = {}) {
  if (!FULL_SHA.test(sha ?? '')) throw new Error('provide the full 40-character reviewed commit SHA');
  const normalizedSha = sha.toLowerCase();
  const deps = {
    env,
    // What was decided for each origin operation, filled in on first use.
    transport: new Map(),
    endpoints: new Map(),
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
    // Test harnesses may supply a simulated Git transport. Real network calls use isolated Git metadata.
    networkGit:
      dependencies.networkGit ?? dependencies.git ?? ((args, options) => pinnedGit(args, { env, ...options })),
    git: dependencies.git ?? ((args, options) => git(args, { env, ...options })),
    gitResult:
      dependencies.gitResult ??
      ((args, options) => {
        const result = spawnSync('git', args, {
          cwd: options.cwd,
          env: options.env ?? env,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        if (result.error) throw result.error;
        return { status: result.status, stdout: result.stdout, stderr: result.stderr };
      }),
  };
  const guard = dependencies.guard ?? defaultGuard(cwd, deps);

  const lease = await guard.lease(normalizedSha);
  if (!lease.ok) return outcomeResult(OUTCOME.BUSY, normalizedSha, lease.reason);
  try {
    for (let attempt = 1; attempt <= MAX_FRESH_PREFLIGHTS; attempt += 1) {
      const outcome = await publishOnce(normalizedSha, cwd, deps, guard);
      if (outcome !== 'MOVED') return { ...outcome, transport: transportReport(deps) };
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

async function publishOnce(normalizedSha, cwd, deps, guard) {
  const resolvedSha = deps.git(['rev-parse', '--verify', `${normalizedSha}^{commit}`], { cwd }).toLowerCase();
  if (resolvedSha !== normalizedSha) throw new Error('the supplied SHA does not resolve to that exact commit');

  assertDistinctPublicationEndpoints(cwd, deps);
  const initialOriginSha = readRemoteMain('origin', cwd, deps);
  const initialMirrorSha = readRemoteMain('mirror', cwd, deps);
  const originSha = fetchRemoteMain('origin', initialOriginSha, cwd, deps);
  const mirrorSha = fetchRemoteMain('mirror', initialMirrorSha, cwd, deps);

  const contains = (tip) => deps.gitResult(['merge-base', '--is-ancestor', normalizedSha, tip], { cwd }).status === 0;
  const delivery = classifyDelivery({ originContains: contains(originSha), mirrorContains: contains(mirrorSha) });
  if (delivery === OUTCOME.ALREADY_DELIVERED) {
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
  assertAncestor(originSha, normalizedSha, 'origin/main is not an ancestor of the reviewed commit', cwd, deps);
  assertAncestor(
    mirrorSha,
    originSha,
    'mirror/main contains commits that are not in origin/main; audit mirror-only history before publishing',
    cwd,
    deps
  );

  // One bounded wait for the mirror CI to be idle and the prior mirror main to be registered. Origin and
  // mirror are ONE batch: this is the only wait, before the first push, never between the two legs.
  const ci = await guard.waitForCi({ priorMirrorSha: mirrorSha });
  if (ci.outcome !== 'READY') {
    return outcomeResult(ci.outcome ?? OUTCOME.DEFERRED, normalizedSha, ci.reason ?? 'CI was not proven idle', {
      origin: originSha,
      mirror: mirrorSha,
    });
  }
  // The wait can be long: the live refs must still be what the preflight judged, else start over.
  if (readRemoteMain('origin', cwd, deps) !== originSha || readRemoteMain('mirror', cwd, deps) !== mirrorSha) {
    return 'MOVED';
  }

  const pushes = { origin: 0, mirror: 0 };
  // Set only when a failed push was read back and found accepted: that read is the fresh one, so it is not repeated.
  let acceptedTip = null;
  if (originSha !== normalizedSha) {
    if (readRemoteMain('origin', cwd, deps) !== originSha) {
      throw new Error('origin/main moved during preflight; no refs were published');
    }
    let pushError = null;
    try {
      pushPinnedSha('origin', normalizedSha, cwd, deps, () => pushes.origin++);
    } catch (error) {
      pushError = error;
    }
    if (pushError !== null) {
      // The push's own answer is not the verdict: the server may have accepted the update before the connection
      // failed. The origin ref, read back once, decides: accepted, unchanged, moved, or unknown (defer, no new push).
      const readback = tryReadPushEndpointsMain(cwd, deps);
      if (readback.error) {
        return originUnknown({ normalizedSha, mirrorSha, pushes, pushError, readError: readback.error });
      }
      if (readback.sha === normalizedSha) {
        // Accepted: the update landed although the push reported a failure.
        acceptedTip = readback.sha;
      } else if (readback.sha !== originSha) {
        throw phaseError(
          `origin/main changed from ${originSha} to ${readback.sha} while publishing ${normalizedSha}; this command could not confirm the requested publication and did not update mirror/main. Fetch, review the live tip, and rerun with its accepted SHA. Git error: ${sanitizeFailure(pushError)}`,
          'origin-push',
          pushError
        );
      } else {
        throw phaseError(
          `origin push failed while origin/main remained at ${originSha}; mirror/main was not updated. Resolve the Git push error, then retry with the reviewed SHA. Git error: ${sanitizeFailure(pushError)}`,
          'origin-push',
          pushError
        );
      }
    }
  }

  const published = acceptedTip === null ? tryReadRemoteMain('origin', cwd, deps) : { sha: acceptedTip };
  if (published.error)
    return originUnknown({ normalizedSha, mirrorSha, pushes, pushError: null, readError: published.error });
  const publishedOriginSha = published.sha;
  if (publishedOriginSha !== normalizedSha) {
    throw new Error(`origin/main is ${publishedOriginSha}, expected reviewed SHA ${normalizedSha}`);
  }

  const currentMirrorSha = readRemoteMain('mirror', cwd, deps);
  if (currentMirrorSha !== mirrorSha) {
    throw new Error(
      `mirror/main moved during publication (${mirrorSha} -> ${currentMirrorSha}); origin/main is published at ${normalizedSha}, mirror was left untouched. Audit the new mirror tip and rerun with the accepted origin SHA; never force-push.`
    );
  }
  if (readRemoteMain('origin', cwd, deps) !== normalizedSha) {
    throw new Error(
      `origin/main moved before mirror sync; origin/main is no longer ${normalizedSha}, and mirror was left untouched. Review the new origin tip and rerun with its accepted SHA; never force-push.`
    );
  }
  if (currentMirrorSha !== normalizedSha) {
    try {
      pushPinnedSha('mirror', normalizedSha, cwd, deps, () => pushes.mirror++);
    } catch (error) {
      const currentMirrorTip = readRemoteMain('mirror', cwd, deps);
      if (currentMirrorTip === normalizedSha) {
        // The server may have accepted the update before the connection failed.
      } else if (currentMirrorTip === mirrorSha) {
        // Origin is published and the mirror is untouched: a rerun pushes only the mirror leg (no origin replay).
        return outcomeResult(
          OUTCOME.MIRROR_PENDING,
          normalizedSha,
          `origin/main is published at ${normalizedSha}; the mirror push failed or was deferred (mirror/main still at ${mirrorSha}). Rerun with the same SHA to push only the mirror leg. Git error: ${error instanceof Error ? error.message : String(error)}`,
          { origin: normalizedSha, mirror: mirrorSha, pushes }
        );
      } else {
        throw new Error(
          `mirror/main changed from ${mirrorSha} to ${currentMirrorTip} during publication; origin/main is published at ${normalizedSha}, but the mirror was not updated to it. Audit the new mirror tip and rerun with the accepted origin SHA; never force-push. Git error: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error }
        );
      }
    }
  }

  const publishedMirrorSha = readRemoteMain('mirror', cwd, deps);
  if (publishedMirrorSha !== normalizedSha) {
    throw new Error(
      `origin/main is published at ${normalizedSha}, but mirror/main is ${publishedMirrorSha}; audit mirror-only history and rerun with the accepted origin SHA. Never force-push.`
    );
  }
  const finalOriginSha = readRemoteMain('origin', cwd, deps);
  if (finalOriginSha !== normalizedSha) {
    throw new Error(
      `mirror/main is published at ${normalizedSha}, but origin/main moved to ${finalOriginSha}; review the new origin tip and rerun with its accepted SHA.`
    );
  }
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
    return `${OUTCOME.PUBLISHED}: origin/main and mirror/main at ${result.sha} (pushes: origin ${origin}, mirror ${mirror})`;
  }
  const pushed = origin || mirror ? `origin ${origin}, mirror ${mirror}` : 'none';
  const phase = result.phase ? `; phase: ${result.phase}` : '';
  return `${result.outcome}: ${result.reason} (candidate ${shortSha(result.sha)}; pushes: ${pushed}${phase})`;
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

export function parseArgs(argv) {
  if (argv.length !== 2 || argv[0] !== '--sha' || !FULL_SHA.test(argv[1] ?? '')) {
    throw new Error('usage: node scripts/publish-main.mjs --sha <full-reviewed-commit-sha>');
  }
  return { sha: argv[1].toLowerCase() };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { sha } = parseArgs(process.argv.slice(2));
    const result = await publishMain(sha);
    process.stdout.write(`${describeOutcome(result)}\n`);
    const transport = describeTransport(result.transport);
    if (transport) process.stdout.write(`${transport}\n`);
    process.exitCode = exitCodeFor(result.outcome);
  } catch (error) {
    process.stderr.write(`${describeError(error)}\n`);
    process.exitCode = 1;
  }
}
