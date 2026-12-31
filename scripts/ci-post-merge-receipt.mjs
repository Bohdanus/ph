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
// Rules, all fail-closed (missing information is never read as good news):
//  - Green is a job-level fact. A run that concludes `success` still verifies nothing
//    for an invariant whose jobs were skipped, cancelled, absent or fewer than the
//    contract expects. "Job green" alone is never positive scope. A job name listed
//    twice with different conclusions counts as its worst conclusion, so listing order
//    can never hide a failure. A job passes only with status `completed` AND conclusion
//    `success`; either one missing or different is not a pass.
//  - A receipt belongs to one (run id, attempt, tested sha). A passing attempt 2 never
//    overwrites or inherits attempt 1; every attempt keeps its own receipt. Order of
//    arrival does not matter: a delayed attempt-1 analysis cannot displace attempt 2.
//  - No newest-job or branch fallback. A job list must be the attempt-specific one,
//    complete, and carry its total; otherwise the attempt is `incomplete`.
//  - A run must carry its full identity (id, attempt, sha, workflow, event, repository,
//    head repository, branch). A run with identity missing cannot verify.
//  - A changed path no rule maps is an unknown path; a rule with no requirements, no
//    match list or a requirement without an explicit count is an invalid contract. Both
//    block the batch.
//  - Publication and revert state must be PROVABLE: either an injected ancestry /
//    revert check, or exact equality (origin == mirror == accepted) and an explicit
//    `batch.reverted` flag. Absent a check the batch is blocked, never assumed fine.
//  - A descendant run may stand in only if the paths added since the accepted sha are
//    supplied FOR THAT HEAD (`changedSinceByHead`), all known to a rule, and none in a
//    required invariant. An empty list is accepted only as an explicit "no changes".
//  - A red run is never `verified`, even if the required invariants themselves passed;
//    that case is reported as a flag so a human can attribute the red job to another
//    card, but it does not close anything by itself.
// Activation in the live observer and any workflow edit are separate, separately
// authorized steps and are absent here.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DEFAULT_EVENTS, jobKindOf, platformOf, quarantineReason } from './ci-ledger-shadow.mjs';

export const VERDICTS = Object.freeze(['verified', 'failed', 'incomplete', 'pending', 'superseded']);

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
const sortStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (n) => Number.isInteger(n) && n > 0;
const ruleValid = (r) =>
  isObj(r) &&
  typeof r.id === 'string' &&
  Array.isArray(r.match) &&
  r.match.every((m) => typeof m === 'string' && m !== '') &&
  Array.isArray(r.requires) &&
  r.requires.length > 0 &&
  r.requires.every((q) => isObj(q) && typeof q.kind === 'string' && isCount(q.count));

/** Match a changed path against one rule pattern: exact path, `dir/` prefix, or `*`. */
export function pathMatches(pattern, path) {
  if (pattern === '*') return true;
  if (pattern.endsWith('/')) return path.startsWith(pattern);
  return pattern === path;
}

const ruleHits = (rule, path) =>
  Array.isArray(rule.match) && rule.match.some((p) => typeof p === 'string' && pathMatches(p, path));

/**
 * Map the batch's changed paths to the invariants they require. Invalid rules never map.
 * @returns {{invariants: Array<{id:string, requires:Array}>, unmapped:string[]}}
 */
export function mapChangedPaths(paths, rules) {
  const byId = new Map();
  const unmapped = [];
  for (const path of [...new Set(paths)].sort(sortStr)) {
    const hits = rules.filter((r) => isObj(r) && ruleHits(r, path));
    if (hits.length === 0) unmapped.push(path);
    for (const r of hits) if (!byId.has(r.id)) byId.set(r.id, { id: r.id, requires: r.requires });
  }
  return { invariants: [...byId.values()].sort((a, b) => sortStr(a.id, b.id)), unmapped };
}

const jobRows = (jobs) =>
  (jobs ?? [])
    .map((j) => [String(j?.name), String(j?.conclusion ?? ''), String(j?.status ?? ''), platformOf(j ?? {})])
    .sort((a, b) => sortStr(a.join('|'), b.join('|')));

// The digest covers everything that can change a verdict, so two observations of one
// (run, attempt) that differ in any of it are a conflict, not a duplicate.
function observationDigest(obs) {
  const run = obs.run;
  return sha256(
    JSON.stringify([
      run.id,
      run.run_attempt ?? run.attempt ?? null,
      run.head_sha,
      run.head_branch ?? null,
      run.event ?? null,
      run.workflow_id ?? null,
      run.repository_full_name ?? null,
      run.head_repository_full_name ?? null,
      run.status ?? null,
      run.conclusion ?? null,
      obs.jobsComplete ?? null,
      obs.jobsTotal ?? null,
      jobRows(obs.jobs),
    ])
  );
}

const WORST = [
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
  'skipped',
  'neutral',
  'stale',
  'queued',
  'in_progress',
  'waiting',
  'pending',
  '',
];
// A status is never a result. Success also needs a completed job; a non-success conclusion is kept as reported.
function jobConclusion(job) {
  const conclusion = String(job.conclusion ?? '');
  return conclusion === 'success' && job.status !== 'completed' ? '' : conclusion;
}

/** Effective conclusion of a name listed more than once: success only if every listing succeeded. */
function effectiveConclusion(listings) {
  const concl = listings.map(jobConclusion);
  if (concl.every((c) => c === 'success')) return 'success';
  const rank = (c) => (WORST.includes(c) ? WORST.indexOf(c) : WORST.length);
  return concl.filter((c) => c !== 'success').sort((a, b) => rank(a) - rank(b) || sortStr(a, b))[0];
}

/** Coverage of one requirement: how many distinct matching jobs were discovered and passed. */
function coverOf(req, jobs) {
  const byName = new Map();
  for (const j of jobs) {
    if (jobKindOf(j) !== req.kind) continue;
    if (req.platform && platformOf(j) !== req.platform) continue;
    byName.set(String(j.name), [...(byName.get(String(j.name)) ?? []), j]);
  }
  const matched = [...byName.entries()].sort((a, b) => sortStr(a[0], b[0])).map(([, l]) => effectiveConclusion(l));
  const discovered = matched.length;
  const passed = matched.filter((c) => c === 'success').length;
  const failed = matched.filter((c) => c === 'failure' || c === 'timed_out').length;
  let status = 'passed';
  if (discovered === 0) status = 'not-discovered';
  else if (discovered !== req.count) status = discovered < req.count ? 'missing-jobs' : 'unexpected-jobs';
  else if (failed > 0) status = 'failed';
  else if (passed < discovered) status = 'not-passed'; // skipped / cancelled / neutral / still running
  return { kind: req.kind, platform: req.platform ?? null, expected: req.count, discovered, passed, status };
}

function evaluateInvariants(invariants, jobs) {
  return invariants.map((inv) => {
    if (
      !Array.isArray(inv.requires) ||
      inv.requires.length === 0 ||
      !inv.requires.every((q) => isObj(q) && isCount(q.count))
    ) {
      return { id: inv.id, status: 'incomplete', requires: [], reason: 'invariant-no-valid-requirements' };
    }
    const requires = inv.requires.map((r) => coverOf(r, jobs));
    const status = requires.some((c) => c.status === 'failed')
      ? 'failed'
      : requires.every((c) => c.status === 'passed')
        ? 'passed'
        : 'incomplete';
    return { id: inv.id, status, requires };
  });
}

const IDENTITY = [
  'id',
  'head_sha',
  'workflow_id',
  'event',
  'repository_full_name',
  'head_repository_full_name',
  'head_branch',
];

function evaluateAttempt(obs, ctx) {
  const run = obs.run;
  const attempt = Number(run.run_attempt ?? run.attempt ?? 1);
  const base = { runId: Number(run.id), attempt, testedSha: run.head_sha ?? null, digest: observationDigest(obs) };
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

  const missing = IDENTITY.filter((k) => run[k] === undefined || run[k] === null || run[k] === '');
  if (!Number.isFinite(base.runId)) missing.push('id');
  if ((run.run_attempt ?? run.attempt) == null) missing.push('run_attempt');
  if (missing.length > 0) {
    reasons.push(`run-identity-missing:${[...new Set(missing)].sort(sortStr).join(',')}`);
    return finish('incomplete');
  }
  const rawAttempt = run.run_attempt ?? run.attempt;
  const attemptShapeOk =
    typeof rawAttempt === 'number' || (typeof rawAttempt === 'string' && /^[1-9]\d*$/.test(rawAttempt));
  if (!attemptShapeOk || !Number.isInteger(attempt) || attempt < 1) {
    reasons.push('run-attempt-invalid');
    return finish('incomplete');
  }
  const q = quarantineReason(run, ctx);
  if (q) {
    reasons.push(`quarantined:${q}`);
    return finish('not-authoritative');
  }
  if (run.head_branch !== ctx.branch) {
    reasons.push(`quarantined:branch:${run.head_branch}`);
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
    // What was added is supplied per head: one list cannot vouch for a different descendant.
    const since = ctx.batch.changedSinceByHead?.[run.head_sha];
    if (!Array.isArray(since)) {
      reasons.push('descendant-changes-unknown');
      return finish('incomplete', { applicability: 'descendant' });
    }
    // An added path must be KNOWN (some rule matches it) and outside every required invariant.
    const required = ctx.rules.filter((r) => isObj(r) && ctx.mapped.invariants.some((i) => i.id === r.id));
    const known = (p) => ctx.rules.some((r) => isObj(r) && ruleHits(r, p));
    const touches = since.some((p) => required.some((r) => ruleHits(r, p)));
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
  if (!obs.jobs.every((j) => isObj(j) && typeof j.name === 'string' && j.name !== '')) {
    reasons.push('attempt-job-list-malformed');
    return finish('incomplete', { applicability });
  }
  if (!Number.isFinite(obs.jobsTotal)) {
    reasons.push('attempt-job-total-missing');
    return finish('incomplete', { applicability });
  }
  if (obs.jobsComplete !== true || obs.jobsTotal !== obs.jobs.length) {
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

const blockedResult = (input, reason) => ({
  repo: input?.repo ?? null,
  acceptedSha: input?.batch?.acceptedSha ?? null,
  invariants: [],
  receipts: [],
  current: { verdict: 'incomplete', reasons: [reason], flags: [] },
  findings: [],
  writes: [],
});

/**
 * @param {object} input
 * @param {string} input.repo
 * @param {number} input.workflowId
 * @param {string[]} [input.events]
 * @param {{acceptedSha:string, branch?:string, originMainSha?:string, mirrorMainSha?:string, changedPaths:string[],
 *          changedSinceByHead?:Object<string,string[]>, reverted?:boolean}} input.batch
 *   changedSinceByHead[head] = paths changed from acceptedSha to that descendant head
 * @param {Array} input.rules  path -> invariant -> required job coverage (every requirement needs an explicit count)
 * @param {Array<{run:object, jobs:Array, jobsComplete:boolean, jobsTotal:number}>} input.observations  one per (run, attempt)
 * @param {(a:string,b:string)=>boolean} [input.isAncestor]  injected git ancestry
 * @param {(sha:string)=>boolean} [input.isReverted]  injected: has a later commit reverted this batch
 */
export function planReceipt(input) {
  if (!isObj(input?.batch) || typeof input.batch.acceptedSha !== 'string') return blockedResult(input, 'batch-missing');
  if (!Array.isArray(input.rules)) return blockedResult(input, 'rules-missing');
  const { repo, workflowId, batch, rules } = input;
  const events = input.events ?? DEFAULT_EVENTS;
  const findings = [];
  const changedPaths = Array.isArray(batch.changedPaths) ? batch.changedPaths.filter((p) => typeof p === 'string') : [];
  const mapped = mapChangedPaths(changedPaths, rules);
  const ctx = {
    repo,
    workflowId,
    events,
    batch,
    rules,
    mapped,
    branch: batch.branch ?? 'main',
    // An injected git helper that throws proves nothing: ancestry is then "no".
    isAncestor:
      typeof input.isAncestor === 'function'
        ? (a, b) => {
            try {
              return Boolean(input.isAncestor(a, b));
            } catch {
              return false;
            }
          }
        : undefined,
  };

  // Gates on the batch itself. Each blocks verification regardless of CI.
  const blockers = [];
  if (!Array.isArray(batch.changedPaths) || batch.changedPaths.length !== changedPaths.length)
    blockers.push('changed-paths-invalid');
  else if (changedPaths.length === 0) blockers.push('no-changed-paths');
  for (const p of mapped.unmapped) blockers.push(`unknown-path:${p}`);
  const seenIds = new Set();
  for (const r of rules) {
    if (isObj(r) && typeof r.id === 'string') {
      if (seenIds.has(r.id)) blockers.push(`duplicate-rule-id:${r.id}`);
      seenIds.add(r.id);
    }
  }
  for (const r of rules)
    if (!ruleValid(r)) blockers.push(`invalid-rule:${isObj(r) && typeof r.id === 'string' ? r.id : 'unnamed'}`);
  if (!batch.originMainSha || !batch.mirrorMainSha) blockers.push('publication-unknown');
  else if (batch.originMainSha !== batch.mirrorMainSha) blockers.push('origin-mirror-mismatch');
  else if (ctx.isAncestor) {
    if (!ctx.isAncestor(batch.acceptedSha, batch.originMainSha)) blockers.push('batch-not-published');
  } else if (batch.originMainSha !== batch.acceptedSha) blockers.push('publication-unverifiable'); // no ancestry check: only exact equality proves it
  let reverted = false;
  if (typeof input.isReverted === 'function') {
    try {
      const answer = input.isReverted(batch.acceptedSha);
      if (typeof answer === 'boolean') reverted = answer;
      else blockers.push('revert-status-unknown'); // undefined/null/other is not a 'not reverted' answer
    } catch {
      blockers.push('revert-status-unknown');
    }
  } else if (typeof batch.reverted === 'boolean') reverted = batch.reverted;
  else blockers.push('revert-status-unknown');

  // One receipt per (run, attempt); identical re-deliveries collapse, conflicting ones do not pick a winner.
  const grouped = new Map();
  if (input.observations != null && !Array.isArray(input.observations)) blockers.push('observations-invalid');
  for (const obs of Array.isArray(input.observations) ? input.observations : []) {
    if (!isObj(obs?.run)) {
      findings.push({ type: 'malformed-observation' });
      continue;
    }
    const key = `${Number(obs.run.id)}#${Number(obs.run.run_attempt ?? obs.run.attempt ?? 1)}`;
    grouped.set(key, [...(grouped.get(key) ?? []), obs]);
  }
  const receipts = [];
  for (const [key, group] of [...grouped.entries()].sort((a, b) => sortStr(a[0], b[0]))) {
    const evaluated = group.map((o) => evaluateAttempt(o, ctx)).sort((a, b) => sortStr(a.digest, b.digest));
    const digests = [...new Set(evaluated.map((e) => e.digest))];
    if (digests.length > 1) {
      findings.push({ type: 'conflicting-duplicate', key, digests });
      const [runId, attempt] = key.split('#').map(Number);
      receipts.push({
        runId,
        attempt,
        testedSha: null,
        digest: sha256(digests.join('|')),
        receiptKey: sha256(`${repo}|${key}|conflict|${digests.join('|')}`),
        outcome: 'incomplete',
        reasons: ['conflicting-duplicate'],
        invariants: [],
        invariantsPassed: false,
        applicability: 'none',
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
  else if (blockers.length > 0) current = { verdict: 'incomplete', reasons: [...blockers].sort(sortStr) };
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
// A file cannot carry functions, so the CLI proves publication by exact equality
// (origin == mirror == accepted) and takes `batch.reverted` as an explicit boolean.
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
