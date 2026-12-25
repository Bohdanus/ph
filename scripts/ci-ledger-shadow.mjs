#!/usr/bin/env node
// PEWORK-310 (CI-LEDGER-01): shadow replay adapter from the EXISTING CI observer's
// report (scripts/ci-issue-detect.mjs `analysis` JSON, scripts/ci-reconcile.mjs run
// list) to the King `ci` ledger RPC contract. It is a PLANNER: pure, deterministic,
// no network, no database, no credentials. It returns the ordered RPC calls a live
// writer would make plus coverage findings and a coverage watermark. Wiring those
// calls to Supabase is a separate, separately authorized activation step and is
// intentionally absent here (shadow replay, not live activation).
//
// What it will not do, by design:
//  - name a culprit commit. Attribution is a RANGE (last comparable green..head)
//    until a controlled good/bad comparison exists. A bisect `firstBadCommit` in the
//    observer report is carried as an unverified claim, never as attribution
//    (PEMSG-682 and PEMSG-759 are the recorded false-attribution cases).
//  - treat a cancelled, skipped or unreadable run/job as a pass. Those are
//    coverage gaps, and the watermark does not advance past one.
//  - close an episode without job-level proof that the SAME platform and job family
//    passed in a NEWER run. The observer artifact lists only non-success jobs, so a
//    skipped job is invisible in it: whole-run `success` alone is not that proof.
//  - close an episode on a commit not known to contain the failed one (the same SHA
//    or a descendant). Unknown ancestry leaves it open.
//  - let a pull_request, fork or other-workflow run touch main's ledger.
//  - guess test vs product vs infrastructure from prose. Classification is a small
//    closed rule set over anchored literal markers; everything else is `unknown`.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readNamedFailures } from './lib/ci-failure-signatures.mjs';

export const CLASSES = Object.freeze(['cancelled', 'incomplete-coverage', 'infrastructure', 'derived', 'unknown']);
// Classes that own an episode. cancelled/incomplete are coverage gaps (no verdict);
// derived is an aggregate job whose cause is another job's failure.
const EPISODE_CLASSES = new Set(['infrastructure', 'unknown']);
const NON_SUCCESS = new Set(['failure', 'timed_out', 'cancelled', 'startup_failure', 'action_required']);
export const DEFAULT_EVENTS = Object.freeze(['push']);

// Anchored to the line shape the runner/Playwright really emit, so a product test
// title or a config echo that merely contains the words cannot match.
const INFRA_MARKERS = [
  /^(?:##\[error\])?\s*Timed out waiting \d+s for the test suite to run/,
  /^(?:##\[error\])?\s*The runner has received a shutdown signal/i,
  /^##\[error\](?!\s+\d+\)).*\bNo hosted runner\b/i,
  /^##\[error\](?!\s+\d+\)).*lost communication with the server/i,
  /^##\[error\](?!\s+\d+\)).*ENOSPC: no space left on device/,
];

const ANSI = /\x1b\[[0-9;]*m/g;
const TS_PREFIX = /^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z\s?/;

export function platformOf(job) {
  // Runner labels are the authoritative runner data; the name is a fallback.
  const labels = (job?.labels ?? []).join(' ').toLowerCase();
  if (/ubuntu|linux/.test(labels)) return 'linux';
  if (/windows/.test(labels)) return 'windows';
  if (/macos/.test(labels)) return 'macos';
  const m = /\b(linux|windows|macos)\b/i.exec(job?.name ?? '');
  return m ? m[1].toLowerCase() : 'unknown';
}

// "e2e (macos, macos-latest, 1, 2, 55, ...)" and "e2e-shard-3" -> "e2e": the job
// family, shard-free.
export function jobKindOf(job) {
  const name = String(job?.name ?? '');
  const kind = name
    .replace(/\(.*$/s, '')
    .replace(/[-\s]*shard[-\s]*\d+.*$/i, '')
    .trim()
    .toLowerCase();
  return kind || name.replace(/\d+/g, '#').trim().toLowerCase() || 'unnamed-job';
}

function evidenceText(job) {
  return String(job?.failureEvidence?.excerpt ?? '').replace(ANSI, '');
}

function evidenceLines(job) {
  return evidenceText(job)
    .split(/\r?\n/)
    .map((l) => l.replace(TS_PREFIX, '').trim());
}

// The most specific literal failure line the evidence carries, normalised so the
// same failure on another run/shard/commit hashes the same. When no recognised
// line exists the last non-empty lines stand in, so two unrelated failures of one
// step do not silently share a fingerprint; `headlineSource` says which was used.
export function failureHeadline(job) {
  const lines = evidenceLines(job);
  const pick =
    lines.find((l) => INFRA_MARKERS.some((re) => re.test(l))) ??
    lines.find((l) => /^##\[error\]\s+\d+\)/.test(l)) ??
    lines.find((l) => /^##\[error\]/.test(l)) ??
    lines.find((l) => /(?:^|\s)(?:FAIL|Error:|AssertionError)\b/.test(l)) ??
    lines.find((l) => /failed:|Unexpected skip/i.test(l));
  if (pick) return { text: normalizeLine(pick), source: 'marker-line' };
  const tail = lines.filter(Boolean).slice(-3).join(' ⏎ ');
  return tail ? { text: normalizeLine(tail), source: 'tail-fallback' } : { text: '', source: 'none' };
}

// Volatile tokens only: timestamps, durations, file line/col, shas and long run ids.
// Ordinary numbers stay, so "received 500" and "received 404" are different failures.
export function normalizeLine(line) {
  return String(line)
    .replace(ANSI, '')
    .replace(TS_PREFIX, '')
    .replace(/^##\[error\]\s*/, '')
    .replace(/(\.[cm]?[jt]sx?|\.spec\.\w+|\.mjs|\.json):\d+(?::\d+)?/g, '$1:#') // file:line[:col]
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi, '<sha>')
    .replace(/\b\d{8,}\b/g, '#') // run/job ids
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|m|MB|KB)\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2000);
}

export function classifyJob(job) {
  if (job.conclusion === 'cancelled') return { cls: 'cancelled', basis: 'job-conclusion' };
  if (job.conclusion === 'startup_failure' || job.conclusion === 'action_required') {
    return { cls: 'incomplete-coverage', basis: `job-conclusion:${job.conclusion}` };
  }
  const status = job.failureEvidence?.status;
  if (status && status !== 'captured') {
    return { cls: 'incomplete-coverage', basis: `evidence-${status}` };
  }
  const lines = evidenceLines(job);
  const marker = INFRA_MARKERS.find((re) => lines.some((l) => re.test(l)));
  if (marker) {
    const sawTest = lines.some((l) => /^##\[error\]\s+\d+\)/.test(l));
    return { cls: 'infrastructure', basis: `marker:${marker.source}${sawTest ? ';also-saw-test-failure' : ''}` };
  }
  if (jobKindOf(job) === 'ci' && (job.steps ?? []).some((s) => /required checks/i.test(s.name))) {
    return { cls: 'derived', basis: 'aggregate-required-checks-job' };
  }
  // A closed rule set cannot separate test, product and infrastructure causes from
  // prose. Say so instead of guessing; the next experiment resolves it.
  return { cls: 'unknown', basis: 'no-deterministic-marker' };
}

export function fingerprintOf(job, platform) {
  const step = (job.steps ?? [])[0]?.name ?? 'no-failed-step';
  const key = [platform, jobKindOf(job), normalizeLine(step), failureHeadline(job).text].join('|');
  return 'v1:' + createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export function scopeOf(branch, platform, job) {
  return `${branch}|${platform}|${jobKindOf(job)}`;
}

function splitScope(scope) {
  const [branch, platform, ...kind] = String(scope).split('|');
  return { branch, platform, kind: kind.join('|') };
}

// ---------------------------------------------------------------------------
// Observations
// ---------------------------------------------------------------------------

/**
 * Wrap a `ci-analysis-<run>.json` artifact (or its `.analysis`) as an observation.
 * `jobs` (optional, [{name, status?, conclusion, labels}]) is the full job list: it is the only
 * thing that can prove a particular platform/job passed, so only an observation that
 * carries it can close an episode.
 */
export function observationFromArtifact(artifact, { jobs } = {}) {
  const a = artifact?.analysis ?? artifact;
  if (!a?.run?.id) throw new Error('observer artifact has no run.id');
  const run = a.run;
  // The observer's fallback receipt carries only an id, sha and attempt: it is not an observation.
  if (a.status === 'diagnosis-unavailable')
    throw new Error('observer artifact is a diagnosis-unavailable fallback receipt');
  const missing = ['conclusion', 'head_sha', 'head_branch', 'event'].filter((k) => String(run[k] ?? '').trim() === '');
  if (missing.length > 0) throw new Error(`observer artifact run identity missing: ${missing.join(',')}`);
  return {
    run: {
      id: Number(run.id),
      attempt: Number(run.run_attempt ?? 1),
      conclusion: run.conclusion,
      head_sha: run.head_sha,
      head_branch: run.head_branch,
      event: run.event,
      html_url: run.html_url,
      workflow_id: run.workflow_id,
      repository_full_name: run.repository_full_name,
      head_repository_full_name: run.head_repository_full_name,
    },
    jobs,
    analysis: a,
  };
}

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
// Test titles can contain meaningful numbers and hashes. Preserve them when
// identifying a test, unlike the volatile log lines normalized for job hashes.
export const testFingerprint = (identity) =>
  'v2:' + sha256('test|' + identity.replace(/\s+/g, ' ').trim()).slice(0, 16);

export function quarantineReason(run, { repo, workflowId, events }) {
  if (run.workflow_id != null && Number(run.workflow_id) !== Number(workflowId)) return 'other-workflow';
  if (run.event != null && !events.includes(run.event)) return `event-not-authoritative:${run.event}`;
  if (run.repository_full_name != null && run.repository_full_name !== repo) return 'other-repository';
  if (run.head_repository_full_name != null && run.head_repository_full_name !== (run.repository_full_name ?? repo)) {
    return 'fork-run';
  }
  return null;
}

function baselineFor({ run, knownRuns, cls, bisect, isAncestor }) {
  // Latest authoritative whole-run success on the branch before this run (mirrors
  // ci.last_known_good). Run ids are monotonic in time, so they stand in for
  // first_seen_at in a replay. With ancestry available, a green that is not an
  // ancestor of the head (rewritten branch) cannot be a lower bound of the range.
  const candidates = knownRuns
    .filter((r) => r.branch === run.head_branch && r.conclusion === 'success' && r.run_id < run.id)
    .sort((a, b) => b.run_id - a.run_id);
  const lastGood = candidates.find((r) => !isAncestor || isAncestor(r.head_sha, run.head_sha)) ?? null;
  const unverified = lastGood
    ? knownRuns.filter(
        (r) =>
          r.branch === run.head_branch &&
          r.run_id > lastGood.run_id &&
          r.run_id < run.id &&
          r.conclusion !== 'success' &&
          r.conclusion !== 'failure'
      )
    : [];
  const claimed = bisect?.firstBadCommit;
  const nextExperiment =
    cls === 'infrastructure'
      ? 'Re-run the same SHA on a fresh runner and compare worker/cpu counts, wall time and the terminal log lines.'
      : cls === 'unknown'
        ? 'Controlled A/B: run the failing step at the last green SHA and at the head SHA on the same runner class; bisect only on a failure-specific predicate.'
        : cls === 'derived'
          ? 'Resolve the failing source jobs; this aggregate follows them.'
          : 'Obtain a complete verdict for this job before attributing anything.';
  return {
    lastGreenRun: lastGood?.run_id ?? null,
    lastGreenSha: lastGood?.head_sha ?? null,
    // The green is a whole-run verdict; that this exact job family ran and passed in
    // it is NOT established by the observer artifact.
    greenScope: 'whole-run',
    candidateRange: lastGood ? `${lastGood.head_sha}..${run.head_sha}` : null,
    interveningRunsWithoutVerdict: unverified.map((r) => r.run_id),
    attribution: 'range-only',
    bisectClaim: claimed ? { sha: claimed, status: 'unverified-observer-claim' } : null,
    confidence: lastGood ? 'range' : 'none',
    nextExperiment,
  };
}

function classifyAll(analysis) {
  const rows = (analysis?.nonSuccessJobs ?? []).map((job) => {
    const platform = platformOf(job);
    return { job, platform, ...classifyJob(job) };
  });
  // An aggregate job is only `derived` when a real source failure with captured
  // evidence sits beside it in the same run; alone it is a coverage gap.
  const hasSource = rows.some((r) => r.cls !== 'derived' && r.cls !== 'incomplete-coverage' && r.cls !== 'cancelled');
  for (const r of rows) {
    if (r.cls === 'derived' && !hasSource) {
      r.cls = 'incomplete-coverage';
      r.basis = 'aggregate-without-source-failure';
    }
  }
  return rows;
}

function runCoverage(obs, rows) {
  const { run, analysis } = obs;
  const reasons = [];
  if (run.conclusion === 'success') return { complete: true, reasons };
  if (!NON_SUCCESS.has(run.conclusion)) reasons.push(`non-verdict-conclusion:${run.conclusion ?? 'none'}`);
  if (run.conclusion === 'cancelled') reasons.push('run-cancelled');
  if (run.conclusion === 'timed_out') reasons.push('run-timed-out');
  if (!analysis) {
    reasons.push('missing-observer-artifact');
    return { complete: false, reasons };
  }
  if (rows.length === 0) reasons.push('no-failed-jobs-listed');
  for (const r of rows) {
    if (r.cls === 'cancelled') reasons.push(`job-cancelled:${r.job.name}`);
    else if (r.cls === 'incomplete-coverage') reasons.push(`job-${r.basis}:${r.job.name}`);
    const named = readNamedFailures(r.job.failureEvidence, evidenceText(r.job));
    if (named.failuresTruncated) reasons.push(`job-named-failures-truncated:${r.job.name}`);
    if (named.invalidEntries) reasons.push(`job-invalid-named-failures:${r.job.name}`);
    if (
      r.job.failureEvidence?.truncated &&
      (!Array.isArray(r.job.failureEvidence?.failures) || !named.failures.length)
    ) {
      reasons.push(`job-truncated-excerpt-without-full-log-identities:${r.job.name}`);
    }
  }
  const rs = analysis.push?.rangeStatus;
  if (rs !== 'verified-push-boundary') reasons.push(`push-range-unverified:${rs ?? 'absent'}`);
  return { complete: reasons.length === 0, reasons };
}

/**
 * @param {object} input
 * @param {string} input.repo
 * @param {number} input.workflowId
 * @param {Array<{run:object, jobs?:Array, analysis?:object}>} input.observations  one per (run, attempt)
 * @param {{knownRuns?:Array, openEpisodes?:Array}} [input.ledger]  rows already in King
 *   knownRuns: {run_id, head_sha, branch, conclusion, latest_attempt?, event?, workflow_id?}
 *   openEpisodes: {id, scope_key, fingerprint, last_seen_run_id?}
 * @param {number} [input.watermark]  highest run id already covered
 * @param {Array<number|string>} [input.expectedRunIds]  every run the reconcile scan says exists
 * @param {(a:string,b:string)=>boolean} [input.isAncestor]  git ancestry, injected
 * @param {string[]} [input.events]  authoritative events (default push)
 */
export function planLedger(input) {
  const { repo, workflowId } = input;
  const events = input.events ?? DEFAULT_EVENTS;
  // A lookup that fails or does not answer `true` proves no ancestry and must not abort the plan.
  const isAncestor =
    input.isAncestor &&
    ((ancestor, descendant) => {
      try {
        return input.isAncestor(ancestor, descendant) === true;
      } catch {
        return false;
      }
    });
  const ledger = { knownRuns: [], openEpisodes: [], ...(input.ledger ?? {}) };
  const findings = [];
  const ops = [];
  const sharedSignatures = new Map();

  const authoritative = (r) =>
    quarantineReason({ ...r, workflow_id: r.workflow_id, event: r.event }, { repo, workflowId, events }) === null;
  const knownRuns = ledger.knownRuns.filter((r) => authoritative(r));

  // Quarantine, then dedupe (run, attempt): prefer an observation with a final
  // conclusion over an in-progress one, otherwise keep the first.
  const seen = new Map();
  for (const o of input.observations) {
    const why = quarantineReason(o.run, { repo, workflowId, events });
    if (why) {
      findings.push({ kind: 'quarantined-observation', run: o.run.id, attempt: o.run.attempt, reason: why });
      continue;
    }
    const key = `${o.run.id}/${o.run.attempt}`;
    const prior = seen.get(key);
    if (!prior) {
      seen.set(key, o);
    } else if (!prior.run.conclusion && Boolean(o.run.conclusion)) {
      seen.set(key, o);
      findings.push({ kind: 'duplicate-observation', run: o.run.id, attempt: o.run.attempt, kept: 'final-conclusion' });
    } else {
      findings.push({ kind: 'duplicate-observation', run: o.run.id, attempt: o.run.attempt, kept: 'first' });
    }
  }
  const all = [...seen.values()].sort((a, b) => a.run.id - b.run.id || a.run.attempt - b.run.attempt);

  const latestAttempt = new Map(knownRuns.map((r) => [r.run_id, r.latest_attempt ?? 1]));
  for (const o of all) latestAttempt.set(o.run.id, Math.max(latestAttempt.get(o.run.id) ?? 0, o.run.attempt));
  const latestObs = new Map(all.filter((o) => o.run.attempt === latestAttempt.get(o.run.id)).map((o) => [o.run.id, o]));

  // Known runs for baselines: the ledger plus this batch's latest attempts.
  const known = new Map(knownRuns.map((r) => [r.run_id, r]));
  for (const o of latestObs.values()) {
    known.set(o.run.id, {
      run_id: o.run.id,
      head_sha: o.run.head_sha,
      branch: o.run.head_branch,
      conclusion: o.run.conclusion,
    });
  }
  const baselineRuns = [...known.values()];

  // Open episodes, replayed in run order. key -> {id|null, opOrdinal, scope, fp, lastSeen, lastSeenSha}
  const open = new Map();
  for (const e of ledger.openEpisodes) {
    open.set(`${e.scope_key}\u0000${e.fingerprint}`, {
      id: e.id,
      opOrdinal: null,
      scope: e.scope_key,
      fp: e.fingerprint,
      lastSeen: e.last_seen_run_id ?? 0,
      lastSeenSha: known.get(e.last_seen_run_id)?.head_sha,
    });
  }
  const coverageByRun = new Map();

  for (const obs of all) {
    const { run, analysis } = obs;
    const isLatest = run.attempt === latestAttempt.get(run.id);
    ops.push({
      fn: 'ci.record_attempt',
      args: {
        p_repo: repo,
        p_workflow: workflowId,
        p_run: run.id,
        p_sha: run.head_sha,
        p_branch: run.head_branch,
        p_event: run.event,
        p_attempt: run.attempt,
        p_conclusion: run.conclusion ?? 'unknown',
      },
    });
    if (!isLatest) findings.push({ kind: 'late-or-superseded-attempt', run: run.id, attempt: run.attempt });

    if (run.conclusion === 'success') {
      coverageByRun.set(run.id, { complete: true, reasons: [] });
      // The raw callback: closing reports a failed lookup apart from a negative answer.
      if (isLatest) closeRepaired({ run, jobs: obs.jobs, open, ops, findings, isAncestor: input.isAncestor });
      continue;
    }
    const rows = classifyAll(analysis);
    const cov = runCoverage(obs, rows);
    if (isLatest) coverageByRun.set(run.id, cov);
    if (!analysis) continue;

    for (const { job, platform, cls, basis } of rows) {
      const scope = scopeOf(run.head_branch, platform, job);
      const fp = fingerprintOf(job, platform);
      const head = failureHeadline(job);
      const named = readNamedFailures(job.failureEvidence, evidenceText(job));
      const evidenceDetail = {
        jobId: job.id,
        jobName: job.name,
        stepName: (job.steps ?? [])[0]?.name ?? '',
        runUrl: run.html_url ?? null,
        classBasis: basis,
        classification: cls,
        evidenceStatus: job.failureEvidence?.status ?? null,
        evidenceStrategy: job.failureEvidence?.strategy ?? null,
        excerptSha256: sha256(evidenceText(job)),
        headline: head.text.slice(0, 300),
        headlineSource: head.source,
        namedFailures: named.failures.map((failure) => ({
          ...failure,
          fingerprint: testFingerprint(failure.identity),
          verification: 'unverified-log-heading',
        })),
        namedFailuresTruncated: named.failuresTruncated,
        namedFailuresInvalid: named.invalidEntries ?? 0,
        excerptTruncated: job.failureEvidence?.truncated ?? null,
        baseline: baselineFor({ run, knownRuns: baselineRuns, cls, bisect: analysis.bisect, isAncestor }),
      };
      // The ledger RPC accepts enum values, not the observer's diagnostic JSON.
      // Keep the richer evidence in the shadow plan for a future authorized writer.
      const evidenceStatus =
        named.failuresTruncated || job.failureEvidence?.truncated
          ? 'capped'
          : job.failureEvidence?.status === 'captured' && !named.invalidEntries
            ? 'scoped-complete'
            : 'partial';
      const truncatedWithoutFullNames =
        job.failureEvidence?.truncated && (!Array.isArray(job.failureEvidence?.failures) || !named.failures.length);
      if (!EPISODE_CLASSES.has(cls) || named.invalidEntries || truncatedWithoutFullNames) {
        findings.push({
          kind: 'job-without-actionable-failure',
          run: run.id,
          scope,
          classification: cls,
          reason: named.invalidEntries
            ? 'invalid-named-failure-evidence'
            : truncatedWithoutFullNames
              ? 'truncated-evidence-without-full-names'
              : basis,
          details: evidenceDetail,
        });
        continue;
      }
      const signatures = cls === 'unknown' ? named.failures : [];
      const incidentFingerprints = signatures.length
        ? [...new Set(signatures.map(({ identity }) => testFingerprint(identity)))]
        : [fp];
      for (const incidentFp of incidentFingerprints) {
        ops.push({
          fn: 'ci.record_failure',
          args: {
            p_repo: repo,
            p_workflow: workflowId,
            p_run: run.id,
            p_attempt: run.attempt,
            p_job: job.name,
            p_step: (job.steps ?? [])[0]?.name ?? '',
            p_scope: scope,
            p_fp: incidentFp,
            p_class:
              cls === 'infrastructure' && /shutdown signal|No hosted runner|lost communication|ENOSPC/i.test(basis)
                ? 'environment'
                : 'unknown',
            p_evidence: evidenceStatus,
            p_baseline: 'unknown',
            p_summary: `${platform} ${jobKindOf(job)}: ${cls}`,
          },
          details: evidenceDetail,
        });
      }
      for (const incidentFp of incidentFingerprints) {
        if (signatures.length && EPISODE_CLASSES.has(cls)) {
          const key = run.id + '/' + run.attempt + '/' + incidentFp;
          const group = sharedSignatures.get(key) ?? { run: run.id, fingerprint: incidentFp, jobs: [] };
          group.jobs.push({ name: job.name, platform, scope });
          sharedSignatures.set(key, group);
        }
        if (!signatures.length && head.source === 'none' && EPISODE_CLASSES.has(cls)) {
          findings.push({ kind: 'no-headline-fingerprint-is-coarse', scope, fingerprint: incidentFp, run: run.id });
        }
        if (!EPISODE_CLASSES.has(cls)) continue;
        // A later attempt or a descendant green is a CANDIDATE for repair, never proof that the failing case ran and
        // passed: the same standard `closeRepaired` applies when the order of arrival is chronological. Only a
        // successor observation carrying job-level fingerprint proof for this platform and job family suppresses
        // the episode; anything else leaves the failure unresolved and records which successor could not prove it.
        // The shipped `plan` CLI builds observations from observer artifacts, which carry no successful-job
        // fingerprint lists, so there every late failure stays unresolved. That is the intended fail-closed default;
        // a caller with a trusted collector passes `jobs` through observationFromArtifact to earn suppression.
        const laterAttemptSuccess =
          !isLatest && (latestObs.get(run.id)?.run.conclusion ?? known.get(run.id)?.conclusion) === 'success';
        if (laterAttemptSuccess) {
          const successor = latestObs.get(run.id);
          if (
            successor &&
            !lineageGap(run.head_sha, successor.run.head_sha, input.isAncestor) &&
            passedFailureProof(successor.jobs, platform, jobKindOf(job), incidentFp)
          ) {
            findings.push({
              kind: 'superseded-failure-no-episode',
              run: run.id,
              attempt: run.attempt,
              fingerprint: incidentFp,
              proof: 'job-fingerprint',
              successorAttempt: successor.run.attempt,
            });
            continue;
          }
          findings.push({
            kind: 'late-failure-coverage-unproven',
            reason: 'later-attempt-success',
            run: run.id,
            attempt: run.attempt,
            scope,
            fingerprint: incidentFp,
            successorRun: run.id,
            successorAttempt: latestAttempt.get(run.id),
          });
        }
        // A known green on a descendant commit carries only its conclusion and ancestry, so it can never prove it.
        const descendantGreen = isAncestor
          ? baselineRuns.find(
              (r) =>
                r.branch === run.head_branch &&
                r.conclusion === 'success' &&
                r.run_id > run.id &&
                !latestObs.has(r.run_id) &&
                isAncestor(run.head_sha, r.head_sha)
            )
          : null;
        if (descendantGreen && !laterAttemptSuccess) {
          findings.push({
            kind: 'late-failure-coverage-unproven',
            reason: 'descendant-green',
            run: run.id,
            attempt: run.attempt,
            scope,
            fingerprint: incidentFp,
            successorRun: descendantGreen.run_id,
          });
        }
        const ek = `${scope}\u0000${incidentFp}`;
        const existing = open.get(ek);
        if (existing) {
          if (run.id >= existing.lastSeen) {
            existing.lastSeen = run.id;
            existing.lastSeenSha = run.head_sha;
          }
          findings.push({ kind: 'recurring-fingerprint', scope, fingerprint: incidentFp, run: run.id });
        } else {
          findings.push({ kind: 'new-signature', scope, fingerprint: incidentFp, run: run.id, class: cls });
        }
        // open_episode is idempotent per open (scope, fingerprint): it extends
        // last_seen_run_id on a recurrence, so it is emitted either way.
        ops.push({ fn: 'ci.open_episode', args: { p_scope: scope, p_fp: incidentFp, p_run: run.id } });
        if (!existing) {
          open.set(ek, {
            id: null,
            opOrdinal: ops.length - 1,
            scope,
            fp: incidentFp,
            lastSeen: run.id,
            lastSeenSha: run.head_sha,
          });
        }
      }
    }
    if (analysis.bisect?.firstBadCommit) {
      findings.push({
        kind: 'bisect-claim-not-attributed',
        run: run.id,
        sha: analysis.bisect.firstBadCommit,
        inPushRange: (analysis.push?.commitsInPush ?? []).includes(analysis.bisect.firstBadCommit),
      });
    }
  }

  for (const group of sharedSignatures.values()) {
    if (group.jobs.length > 1) findings.push({ kind: 'shared-test-signature', ...group });
  }

  const watermark = advanceWatermark({
    from: input.watermark ?? 0,
    expected: (input.expectedRunIds ?? []).map(Number),
    latestObs,
    coverageByRun,
    knownRuns,
    isAncestor,
  });
  return { ops, findings, coverage: Object.fromEntries(coverageByRun), watermark };
}

// Job-level proof that a failure fingerprint passed: a SUCCESSFUL job of the same platform and job family whose
// trusted collector listed the fingerprint. A green run, or a green job in the same family, is not proof.
// A job that states a status other than completed contradicts its conclusion; legacy rows carry no status.
function passedFailureProof(jobs, platform, kind, fingerprint) {
  return (jobs ?? []).some(
    (j) =>
      (j.status === undefined || j.status === 'completed') &&
      j.conclusion === 'success' &&
      platformOf(j) === platform &&
      jobKindOf(j) === kind &&
      Array.isArray(j.passedFailureFingerprints) &&
      j.passedFailureFingerprints.includes(fingerprint)
  );
}

// Why `sha` is not known to contain the failed commit, or null when it is that commit or a descendant of it.
function lineageGap(failedSha, sha, isAncestor) {
  if (!failedSha) return 'prior-failure-sha-unknown';
  if (sha === failedSha) return null;
  if (!isAncestor) return 'ancestry-unavailable';
  try {
    return isAncestor(failedSha, sha) === true ? null : 'not-a-known-descendant';
  } catch {
    return 'ancestry-error';
  }
}

// A repaired green: close an open episode only when this run is NEWER than the last
// time the episode was seen, job-level evidence shows the episode's platform and
// job family succeeded in it, AND its commit is the failed one or a known descendant.
// Without job-level evidence it is a candidate only.
function closeRepaired({ run, jobs, open, ops, findings, isAncestor }) {
  for (const [key, ep] of [...open]) {
    const { branch, platform, kind } = splitScope(ep.scope);
    if (branch !== run.head_branch) continue;
    if (!(ep.lastSeen < run.id)) {
      findings.push({
        kind: 'green-not-newer-than-episode',
        episode: ep.id ?? ep.fp,
        run: run.id,
        lastSeen: ep.lastSeen,
      });
      continue;
    }
    // A successful shard in the same family does not prove that the failing
    // test ran. Require explicit fingerprint-level proof from a trusted collector.
    const proven = passedFailureProof(jobs, platform, kind, ep.fp);
    if (!proven) {
      findings.push({
        kind: 'episode-close-candidate-needs-fingerprint-evidence',
        episode: ep.id ?? ep.fp,
        scope: ep.scope,
        run: run.id,
      });
      continue;
    }
    const gap = lineageGap(ep.lastSeenSha, run.head_sha, isAncestor);
    if (gap) {
      findings.push({
        kind: 'episode-close-candidate-needs-ancestry-evidence',
        reason: gap,
        episode: ep.id ?? ep.fp,
        scope: ep.scope,
        run: run.id,
      });
      continue;
    }
    ops.push({
      fn: 'ci.close_episode',
      args: {
        p_id: ep.id ?? { fromOpOrdinal: ep.opOrdinal },
        p_evidence: `green ${platform} ${kind} in run ${run.id} attempt ${run.attempt} sha ${run.head_sha}`,
      },
    });
    findings.push({ kind: 'episode-closed-by-green', episode: ep.id ?? ep.fp, run: run.id });
    open.delete(key);
  }
}

function advanceWatermark({ from, expected, latestObs, coverageByRun, knownRuns, isAncestor }) {
  // Verdicts: this batch first, then runs only the ledger knows (their conclusion is
  // all we have: success is complete, anything else is a gap).
  const verdicts = new Map();
  for (const r of knownRuns) {
    verdicts.set(r.run_id, {
      id: r.run_id,
      sha: r.head_sha,
      branch: r.branch,
      conclusion: r.conclusion,
      complete: r.conclusion === 'success',
      reasons: r.conclusion === 'success' ? [] : [`ledger-known-conclusion:${r.conclusion ?? 'none'}`],
    });
  }
  for (const [id, o] of latestObs) {
    const cov = coverageByRun.get(id);
    verdicts.set(id, {
      id,
      sha: o.run.head_sha,
      branch: o.run.head_branch,
      conclusion: o.run.conclusion,
      complete: cov.complete,
      reasons: cov.reasons,
    });
  }
  const ids = [...new Set([...expected, ...verdicts.keys()])].filter((id) => id > from).sort((a, b) => a - b);
  let mark = from;
  for (const id of ids) {
    const v = verdicts.get(id);
    if (!v) return { runId: mark, blockedBy: { runId: id, reason: 'no-observation' } };
    if (v.complete) {
      mark = id;
      continue;
    }
    // A gap is only closed by a LATER complete green run on the same branch whose
    // head descends from this run's head: the commit's tests were then really run.
    const covered =
      isAncestor &&
      [...verdicts.values()].some(
        (later) =>
          later.id > id &&
          later.branch === v.branch &&
          later.conclusion === 'success' &&
          later.complete &&
          isAncestor(v.sha, later.sha)
      );
    if (covered) {
      mark = id;
      continue;
    }
    return { runId: mark, blockedBy: { runId: id, reason: v.reasons.join(',') } };
  }
  return { runId: mark, blockedBy: null };
}

// ---------------------------------------------------------------------------
// CLI: plan only. `node scripts/ci-ledger-shadow.mjs plan --repo R --workflow-id N a.json [b.json...]`
// ---------------------------------------------------------------------------
function positiveIdentity(value) {
  return (
    (typeof value === 'string' || typeof value === 'number') &&
    /^[1-9]\d*$/.test(String(value)) &&
    Number.isSafeInteger(Number(value))
  );
}

function validExpectedRun(value) {
  return (
    value != null &&
    positiveIdentity(value.id) &&
    positiveIdentity(value.attempt) &&
    typeof value.head_sha === 'string' &&
    /^[a-f0-9]{40}$/i.test(value.head_sha)
  );
}

export function main(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  const [cmd, ...rest] = argv;
  if (cmd !== 'plan') {
    io.stderr.write(
      'usage: ci-ledger-shadow.mjs plan --repo <owner/repo> --workflow-id <n> [--require-workflow-identity] <artifact.json>...\n'
    );
    return 2;
  }
  let repo;
  let workflowId;
  let requireWorkflowIdentity = false;
  const expectedRun = {};
  const files = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--repo') repo = rest[++i];
    else if (rest[i] === '--workflow-id') workflowId = Number(rest[++i]);
    else if (rest[i] === '--require-workflow-identity') requireWorkflowIdentity = true;
    else if (rest[i] === '--run-id') expectedRun.id = rest[++i];
    else if (rest[i] === '--run-attempt') expectedRun.attempt = rest[++i];
    else if (rest[i] === '--head-sha') expectedRun.head_sha = rest[++i];
    else files.push(rest[i]);
  }
  if (!repo || !Number.isSafeInteger(workflowId) || workflowId < 1 || files.length === 0) {
    io.stderr.write('plan needs --repo, --workflow-id and at least one artifact file\n');
    return 2;
  }
  if (Object.keys(expectedRun).length > 0 && (!validExpectedRun(expectedRun) || !requireWorkflowIdentity)) {
    io.stderr.write('run binding requires --require-workflow-identity, --run-id, --run-attempt and --head-sha\n');
    return 2;
  }
  const artifacts = files.map((f) => {
    try {
      return { name: f, text: readFileSync(f, 'utf8') };
    } catch (e) {
      return { name: f, text: null, error: `unreadable: ${e.code ?? e.message}` };
    }
  });
  const result = planFromArtifacts({
    repo,
    workflowId,
    artifacts,
    requireWorkflowIdentity,
    expectedRun: Object.keys(expectedRun).length ? expectedRun : undefined,
  });
  io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.refusedArtifacts.length > 0) {
    for (const r of result.refusedArtifacts) io.stderr.write(`refused artifact ${r.artifact}: ${r.reason}\n`);
    return 1;
  }
  return 0;
}

/**
 * Plan from raw artifact texts. An artifact that cannot be an observation (unreadable,
 * not JSON, the observer's fallback receipt, missing identity) is refused by name and
 * reason, the valid ones are still planned, and the plan is marked `complete: false`.
 * @param {{repo:string, workflowId:number, requireWorkflowIdentity?:boolean, artifacts:Array<{name:string, text:string|null, error?:string}>}} input
 */
export function planFromArtifacts({ repo, workflowId, artifacts, requireWorkflowIdentity = false, expectedRun }) {
  const observations = [];
  const refusedArtifacts = [];
  for (const a of artifacts) {
    try {
      if (a.text == null) throw new Error(a.error ?? 'unreadable');
      if (expectedRun !== undefined && !validExpectedRun(expectedRun)) throw new Error('invalid expected run identity');
      const artifact = JSON.parse(a.text);
      const strictIdentity = requireWorkflowIdentity || expectedRun !== undefined;
      const sourceRun = (artifact?.analysis ?? artifact)?.run;
      if (
        strictIdentity &&
        (!positiveIdentity(sourceRun?.id) ||
          !positiveIdentity(sourceRun?.run_attempt) ||
          !positiveIdentity(sourceRun?.workflow_id) ||
          typeof sourceRun?.head_sha !== 'string' ||
          !['head_branch', 'conclusion', 'event', 'repository_full_name', 'head_repository_full_name'].every(
            (key) => typeof sourceRun?.[key] === 'string' && sourceRun[key].trim().length > 0
          ))
      ) {
        throw new Error('observer artifact run identity or attempt is missing or invalid');
      }
      const observation = observationFromArtifact(artifact);
      if (
        expectedRun &&
        (String(observation.run.id) !== String(expectedRun.id) ||
          observation.run.attempt !== Number(expectedRun.attempt) ||
          String(observation.run.head_sha).toLowerCase() !== String(expectedRun.head_sha).toLowerCase())
      ) {
        throw new Error('observer artifact does not match the expected run, attempt and head SHA');
      }
      if (
        strictIdentity &&
        (!Number.isSafeInteger(Number(observation.run.workflow_id)) ||
          Number(observation.run.workflow_id) < 1 ||
          Number(observation.run.workflow_id) !== Number(workflowId))
      ) {
        throw new Error('observer artifact workflow identity missing or mismatched');
      }
      if (strictIdentity) {
        const run = observation.run;
        if (
          !Number.isSafeInteger(run.id) ||
          run.id < 1 ||
          !Number.isSafeInteger(run.attempt) ||
          run.attempt < 1 ||
          !/^[a-f0-9]{40}$/i.test(run.head_sha) ||
          !['failure', 'timed_out', 'success', 'cancelled', 'skipped'].includes(run.conclusion) ||
          !run.head_branch ||
          !run.repository_full_name ||
          !run.head_repository_full_name ||
          !run.event
        ) {
          throw new Error('observer artifact run identity or conclusion is incomplete');
        }
        const reason = quarantineReason(run, { repo, workflowId, events: DEFAULT_EVENTS });
        if (reason) throw new Error(`observer artifact is not authoritative: ${reason}`);
      }
      observations.push(observation);
    } catch (e) {
      refusedArtifacts.push({ artifact: a.name, reason: e.message });
    }
  }
  const plan = planLedger({ repo, workflowId, observations });
  for (const r of refusedArtifacts) plan.findings.push({ kind: 'artifact-refused', ...r });
  return { ...plan, complete: refusedArtifacts.length === 0, refusedArtifacts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
