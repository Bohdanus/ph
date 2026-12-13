#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { classifyDelivery, createPublicationGuard, exitCodeFor, OUTCOME } from './lib/publication-guard.mjs';

const FULL_SHA = /^[0-9a-f]{40}$/i;
const MAIN_REF = 'refs/heads/main';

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

function readRemoteMain(remote, cwd, dependencies) {
  const output = dependencies.git(['ls-remote', '--exit-code', remote, MAIN_REF], { cwd });
  const rows = output.split('\n').filter(Boolean);
  if (rows.length !== 1) throw new Error(`${remote} did not return exactly one ${MAIN_REF} ref`);
  const [sha, ref] = rows[0].trim().split(/\s+/);
  if (ref !== MAIN_REF || !FULL_SHA.test(sha ?? '')) {
    throw new Error(`${remote} returned an invalid ${MAIN_REF} response`);
  }
  return sha.toLowerCase();
}

function fetchRemoteMain(remote, expectedSha, cwd, dependencies) {
  const fetchRef = `refs/codex/publish-main/${process.pid}-${randomUUID()}/${remote}`;
  let fetched = false;
  try {
    dependencies.git(['fetch', '--no-tags', '--no-write-fetch-head', remote, `${MAIN_REF}:${fetchRef}`], { cwd });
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

function pushPinnedSha(remote, sha, cwd, dependencies) {
  dependencies.git(['push', remote, `${sha}:${MAIN_REF}`], { cwd });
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
export async function publishMain(sha, { cwd = process.cwd(), dependencies = {} } = {}) {
  if (!FULL_SHA.test(sha ?? '')) throw new Error('provide the full 40-character reviewed commit SHA');
  const normalizedSha = sha.toLowerCase();
  const deps = {
    git: dependencies.git ?? ((args, options) => git(args, options)),
    gitResult:
      dependencies.gitResult ??
      ((args, options) => {
        const result = spawnSync('git', args, {
          cwd: options.cwd,
          env: options.env ?? process.env,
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
      if (outcome !== 'MOVED') return outcome;
    }
    return outcomeResult(
      OUTCOME.DEFERRED,
      normalizedSha,
      `origin/main or mirror/main kept moving during ${MAX_FRESH_PREFLIGHTS} fresh preflights; nothing was published`
    );
  } finally {
    await lease.release();
  }
}

async function publishOnce(normalizedSha, cwd, deps, guard) {
  const resolvedSha = deps.git(['rev-parse', '--verify', `${normalizedSha}^{commit}`], { cwd }).toLowerCase();
  if (resolvedSha !== normalizedSha) throw new Error('the supplied SHA does not resolve to that exact commit');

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
  if (originSha !== normalizedSha) {
    if (readRemoteMain('origin', cwd, deps) !== originSha) {
      throw new Error('origin/main moved during preflight; no refs were published');
    }
    try {
      pushes.origin += 1;
      pushPinnedSha('origin', normalizedSha, cwd, deps);
    } catch (error) {
      const currentOriginSha = readRemoteMain('origin', cwd, deps);
      if (currentOriginSha === normalizedSha) {
        // The server may have accepted the update before the connection failed.
      } else if (currentOriginSha !== originSha) {
        throw new Error(
          `origin/main changed from ${originSha} to ${currentOriginSha} while publishing ${normalizedSha}; this command could not confirm the requested publication and did not update mirror/main. Fetch, review the live tip, and rerun with its accepted SHA.`,
          { cause: error }
        );
      } else {
        throw new Error(
          `origin push failed while origin/main remained at ${originSha}; mirror/main was not updated. Resolve the Git push error, then retry with the reviewed SHA. Git error: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error }
        );
      }
    }
  }

  const publishedOriginSha = readRemoteMain('origin', cwd, deps);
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
      pushes.mirror += 1;
      pushPinnedSha('mirror', normalizedSha, cwd, deps);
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
    const short = (value) => String(value ?? '').slice(0, 9);
    if (result.outcome === OUTCOME.PUBLISHED) {
      process.stdout.write(
        `${OUTCOME.PUBLISHED}: origin/main and mirror/main at ${result.sha} (pushes: origin ${result.pushes.origin}, mirror ${result.pushes.mirror})\n`
      );
    } else {
      process.stdout.write(`${result.outcome}: ${result.reason} (candidate ${short(result.sha)}; pushes: none)\n`);
    }
    process.exitCode = exitCodeFor(result.outcome);
  } catch (error) {
    process.stderr.write(`publish-main: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
