#!/usr/bin/env node
// PEWORK-285 (VERIFY-PV1): positive post-merge verification receipt for ONE accepted
// main batch. It is a pure PLANNER, like scripts/ci-ledger-shadow.mjs (PEWORK-310): no
// network, no database, no credentials, no writes, no dispatch. It consumes the same
// normalized run/attempt/job identity as the incident ledger (jobKindOf, platformOf,
// quarantineReason are imported, not redefined) and answers one question:
//
//   "For this published batch, did CI exercise every invariant its changed paths map
//    to, and did ALL of those jobs pass, on a run attempt that tested this commit?"
//
// Rules, all fail-closed:
//  - Green is a job-level fact. A run that concludes `success` still verifies nothing
//    for an invariant whose jobs were skipped, cancelled, absent or fewer than the
//    contract expects. "Job green" alone is never positive scope.
//  - A receipt belongs to one (run id, attempt, tested sha). A passing attempt 2 never
//    overwrites or inherits attempt 1; every attempt keeps its own receipt. Order of
//    arrival does not matter: a delayed attempt-1 analysis cannot displace attempt 2.
//  - No newest-job or branch fallback. A job list must be the attempt-specific one and
//    complete, otherwise the attempt is `incomplete`.
//  - A changed path no rule maps is an unknown path: the batch cannot verify.
//  - origin/mirror disagreement, an unpublished batch, or a merged-then-reverted batch
//    cannot verify.
//  - A red run is never `verified`, even if the required invariants themselves passed;
//    that case is reported as `invariantsPassed` so a human can attribute the red job
//    to another card, but it does not close anything by itself.
// Activation in the live observer and any workflow edit are separate, separately
// authorized steps and are absent here.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DEFAULT_EVENTS, jobKindOf, platformOf, quarantineReason } from './ci-ledger-shadow.mjs';

export const VERDICTS = Object.freeze(['verified', 'failed', 'incomplete', 'pending', 'superseded']);

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
const sortStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Match a changed path against one rule pattern: exact path, `dir/` prefix, or `*`. */
export function pathMatches(pattern, path) {
  if (pattern === '*') return true;
  if (pattern.endsWith('/')) return path.startsWith(pattern);
  return pattern === path;
}

/**
 * Map the batch's changed paths to the invariants they require.
 * @param {string[]} paths
 * @param {Array<{id:string, match:string[], requires:Array<{kind:string, platform?:string, count?:number}>}>} rules
 * @returns {{invariants: Array<{id:string, requires:Array}>, unmapped:string[]}}
 */
export function mapChangedPaths(paths, rules) {
  const byId = new Map();
  const unmapped = [];
  for (const path of [...new Set(paths)].sort(sortStr)) {
    const hits = rules.filter((r) => r.match.some((p) => pathMatches(p, path)));
    if (hits.length === 0) unmapped.push(path);
    for (const r of hits) if (!byId.has(r.id)) byId.set(r.id, { id: r.id, requires: r.requires });
  }
  return { invariants: [...byId.values()].sort((a, b) => sortStr(a.id, b.id)), unmapped };
}

function jobDigest(run, jobs) {
  const rows = (jobs ?? [])
    .map((j) => [String(j.name), String(j.conclusion ?? j.status ?? '')])
    .sort((a, b) => sortStr(a[0], b[0]));
  return sha256(
    JSON.stringify([run.id, run.run_attempt ?? run.attempt ?? 1, run.head_sha, run.conclusion ?? null, rows])
  );
}

/** Coverage of one requirement: how many distinct matching jobs were discovered and passed. */
function coverOf(req, jobs) {
  const seen = new Map();
  for (const j of jobs) {
    if (jobKindOf(j) !== req.kind) continue;
    if (req.platform && platformOf(j) !== req.platform) continue;
    seen.set(String(j.name), j); // distinct by name: a duplicated listing cannot inflate coverage
  }
  const matched = [...seen.values()];
  const passed = matched.filter((j) => j.conclusion === 'success').length;
  const failed = matched.filter((j) => ['failure', 'timed_out'].includes(j.conclusion)).length;
  const discovered = matched.length;
  const expected = req.count ?? null;
  let status = 'passed';
  if (discovered === 0) status = 'not-discovered';
  else if (expected !== null && discovered !== expected)
    status = discovered < expected ? 'missing-jobs' : 'unexpected-jobs';
  else if (failed > 0) status = 'failed';
  else if (passed < discovered) status = 'not-passed'; // skipped / cancelled / neutral / still running
  return { kind: req.kind, platform: req.platform ?? null, expected, discovered, passed, status };
}

function evaluateInvariants(invariants, jobs) {
  return invariants.map((inv) => {
    const requires = inv.requires.map((r) => coverOf(r, jobs));
    const status = requires.some((c) => c.status === 'failed')
      ? 'failed'
      : requires.every((c) => c.status === 'passed')
        ? 'passed'
        : 'incomplete';
    return { id: inv.id, status, requires };
  });
}

function evaluateAttempt(obs, ctx) {
  const run = obs.run;
  const attempt = Number(run.run_attempt ?? run.attempt ?? 1);
  const base = { runId: Number(run.id), attempt, testedSha: run.head_sha, digest: jobDigest(run, obs.jobs) };
  const reasons = [];
  const finish = (outcome, extra = {}) => ({
    ...base,
    receiptKey: sha256(`${ctx.repo}|${base.runId}|${attempt}|${base.testedSha}|${base.digest}`),
    outcome,
    reasons: reasons.sort(sortStr),
    invariants: [],
    invariantsPassed: false,
    applicability: 'none',
    ...extra,
  });

  const q = quarantineReason(run, ctx);
  if (q) {
    reasons.push(`quarantined:${q}`);
    return finish('not-authoritative');
  }

  // Which commit did this attempt test, relative to the accepted batch?
  let applicability = 'exact';
  if (run.head_sha !== ctx.batch.acceptedSha) {
    const descends = ctx.isAncestor ? ctx.isAncestor(ctx.batch.acceptedSha, run.head_sha) : false;
    if (!descends) {
      reasons.push('sha-not-in-batch');
      return finish('not-applicable');
    }
    // A descendant run can stand in only if nothing it added touches a required invariant.
    const since = ctx.batch.changedSince;
    if (!Array.isArray(since)) {
      reasons.push('descendant-changes-unknown');
      return finish('incomplete', { applicability: 'descendant' });
    }
    // Fail closed: an added path must be KNOWN (some rule matches it) and must not belong to a
    // required invariant. A path no rule knows could change behaviour, so it blocks too.
    const required = ctx.rules.filter((r) => ctx.mapped.invariants.some((i) => i.id === r.id));
    const known = (p) => ctx.rules.some((r) => r.match.some((m) => pathMatches(m, p)));
    const touches = since.some((p) => required.some((r) => r.match.some((m) => pathMatches(m, p))));
    if (touches || !since.every(known)) {
      reasons.push(touches ? 'descendant-touches-invariant-paths' : 'descendant-adds-unmapped-path');
      return finish('incomplete', { applicability: 'descendant' });
    }
    applicability = 'descendant';
  }

  if (run.status && run.status !== 'completed') {
    reasons.push(`run-${run.status}`);
    return finish('pending', { applicability });
  }
  if (!run.conclusion) {
    reasons.push('run-has-no-conclusion');
    return finish('pending', { applicability });
  }
  if (!Array.isArray(obs.jobs) || obs.jobs.length === 0) {
    reasons.push('attempt-job-list-missing');
    return finish('incomplete', { applicability });
  }
  if (obs.jobsComplete !== true || (obs.jobsTotal != null && obs.jobsTotal !== obs.jobs.length)) {
    reasons.push('attempt-job-list-incomplete');
    return finish('incomplete', { applicability });
  }

  const invariants = evaluateInvariants(ctx.mapped.invariants, obs.jobs);
  const invariantsPassed = invariants.length > 0 && invariants.every((i) => i.status === 'passed');
  const detail = { applicability, invariants, invariantsPassed };
  for (const i of invariants) if (i.status !== 'passed') reasons.push(`invariant-${i.status}:${i.id}`);

  if (run.conclusion === 'success') {
    return invariantsPassed ? finish('verified', detail) : finish('incomplete', detail);
  }
  if (run.conclusion === 'failure') {
    reasons.push('run-failure');
    return finish('failed', detail);
  }
  reasons.push(`run-${run.conclusion}`); // cancelled, skipped, timed_out, startup_failure, ...
  return finish('incomplete', detail);
}

/**
 * @param {object} input
 * @param {string} input.repo
 * @param {number} input.workflowId
 * @param {string[]} [input.events]
 * @param {{acceptedSha:string, originMainSha?:string, mirrorMainSha?:string, changedPaths:string[],
 *          changedSince?:string[]}} input.batch  changedSince = paths changed from acceptedSha to a descendant run's head
 * @param {Array} input.rules  path -> invariant -> required job coverage
 * @param {Array<{run:object, jobs?:Array, jobsComplete?:boolean, jobsTotal?:number}>} input.observations  one per (run, attempt)
 * @param {(a:string,b:string)=>boolean} [input.isAncestor]  injected git ancestry
 * @param {(sha:string)=>boolean} [input.isReverted]  injected: has a later commit reverted this batch
 */
export function planReceipt(input) {
  const { repo, workflowId, batch, rules } = input;
  const events = input.events ?? DEFAULT_EVENTS;
  const findings = [];
  const mapped = mapChangedPaths(batch.changedPaths ?? [], rules);
  const ctx = {
    repo,
    workflowId,
    events,
    batch,
    rules,
    mapped,
    isAncestor: input.isAncestor,
  };

  // Gates on the batch itself. Each blocks verification regardless of CI.
  const blockers = [];
  if (!(batch.changedPaths ?? []).length) blockers.push('no-changed-paths');
  for (const p of mapped.unmapped) blockers.push(`unknown-path:${p}`);
  if (!batch.originMainSha || !batch.mirrorMainSha) blockers.push('publication-unknown');
  else if (batch.originMainSha !== batch.mirrorMainSha) blockers.push('origin-mirror-mismatch');
  else if (input.isAncestor && !input.isAncestor(batch.acceptedSha, batch.originMainSha))
    blockers.push('batch-not-published');
  const reverted = typeof input.isReverted === 'function' ? input.isReverted(batch.acceptedSha) : false;

  // One receipt per (run, attempt); identical re-deliveries collapse, conflicting ones do not pick a winner.
  const grouped = new Map();
  for (const obs of input.observations ?? []) {
    const key = `${Number(obs.run.id)}#${Number(obs.run.run_attempt ?? obs.run.attempt ?? 1)}`;
    grouped.set(key, [...(grouped.get(key) ?? []), obs]);
  }
  const receipts = [];
  for (const [key, group] of [...grouped.entries()].sort((a, b) => sortStr(a[0], b[0]))) {
    const evaluated = group.map((o) => evaluateAttempt(o, ctx));
    const digests = new Set(evaluated.map((e) => e.digest));
    if (digests.size > 1) {
      findings.push({ type: 'conflicting-duplicate', key, digests: [...digests].sort(sortStr) });
      const [first] = evaluated;
      receipts.push({
        ...first,
        outcome: 'incomplete',
        reasons: [...first.reasons, 'conflicting-duplicate'].sort(sortStr),
        invariantsPassed: false,
      });
      continue;
    }
    if (group.length > 1) findings.push({ type: 'duplicate-observation', key, copies: group.length });
    receipts.push(evaluated[0]);
  }
  receipts.sort((a, b) => a.runId - b.runId || a.attempt - b.attempt);

  const applicable = receipts.filter(
    (r) => ['exact', 'descendant'].includes(r.applicability) || r.outcome === 'incomplete'
  );
  const decided = applicable.filter((r) => r.outcome === 'verified' || r.outcome === 'failed');
  const latestDecided = decided.at(-1) ?? null;
  const newerPending = applicable.find(
    (r) =>
      r.outcome === 'pending' &&
      (!latestDecided ||
        r.runId > latestDecided.runId ||
        (r.runId === latestDecided.runId && r.attempt > latestDecided.attempt))
  );

  const flags = [];
  let current;
  if (reverted) current = { verdict: 'superseded', reasons: ['merged-then-reverted'] };
  else if (blockers.length > 0) current = { verdict: 'incomplete', reasons: blockers.sort(sortStr) };
  else if (newerPending)
    current = {
      verdict: 'pending',
      reasons: ['newer-attempt-in-flight'],
      runId: newerPending.runId,
      attempt: newerPending.attempt,
    };
  else if (latestDecided) {
    current = {
      verdict: latestDecided.outcome,
      reasons: latestDecided.reasons,
      runId: latestDecided.runId,
      attempt: latestDecided.attempt,
      receiptKey: latestDecided.receiptKey,
    };
    if (
      latestDecided.outcome === 'verified' &&
      decided.some((r) => r !== latestDecided && r.outcome === 'failed' && r.runId === latestDecided.runId)
    ) {
      flags.push('passed-on-rerun');
    }
    if (latestDecided.outcome === 'verified' && latestDecided.applicability === 'descendant')
      flags.push('verified-on-descendant');
  } else if (applicable.length > 0) {
    const last = applicable.at(-1);
    current = { verdict: 'incomplete', reasons: last.reasons, runId: last.runId, attempt: last.attempt };
  } else {
    current = { verdict: 'incomplete', reasons: ['no-ci-run-for-batch'] };
  }
  if (current.verdict !== 'verified' && latestDecided?.outcome === 'failed' && latestDecided.invariantsPassed)
    flags.push('required-invariants-passed-on-red-run');
  if (blockers.length > 0 && latestDecided?.outcome === 'verified' && current.verdict !== 'verified')
    flags.push('ci-green-but-batch-blocked');

  return {
    repo,
    acceptedSha: batch.acceptedSha,
    invariants: mapped.invariants.map((i) => i.id),
    receipts,
    current: { ...current, flags: flags.sort(sortStr) },
    findings: findings.sort((a, b) => sortStr(JSON.stringify(a), JSON.stringify(b))),
    writes: [], // plan only: nothing is written, dispatched or transitioned here
  };
}

// ---------------------------------------------------------------------------
// CLI: plan only. `node scripts/ci-post-merge-receipt.mjs plan input.json`
// ---------------------------------------------------------------------------
function main(argv) {
  const [cmd, file] = argv;
  if (cmd !== 'plan' || !file) {
    process.stderr.write('usage: ci-post-merge-receipt.mjs plan <input.json>\n');
    return 2;
  }
  process.stdout.write(`${JSON.stringify(planReceipt(JSON.parse(readFileSync(file, 'utf8'))), null, 2)}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
