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
//  - name a culprit commit. Attribution is a RANGE (last comparable green .. head)
//    until a controlled good/bad comparison exists. A bisect `firstBadCommit` in the
//    observer report is carried as an unverified claim, never as attribution
//    (PEMSG-682 and PEMSG-759 are the recorded false-attribution cases).
//  - treat a cancelled, skipped or unreadable run/job as a pass. Those are
//    coverage gaps, and the watermark does not advance past one.
//  - guess test vs product vs infrastructure from prose. Classification is a small
//    closed rule set over literal markers; everything else is `unknown`.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const CLASSES = Object.freeze(['cancelled', 'incomplete-coverage', 'infrastructure', 'derived', 'unknown']);
// Classes that own an episode. cancelled/incomplete are coverage gaps (no verdict);
// derived is an aggregate job whose cause is another job's failure.
const EPISODE_CLASSES = new Set(['infrastructure', 'unknown']);
const NON_SUCCESS = new Set(['failure', 'timed_out', 'cancelled', 'startup_failure', 'action_required']);

const INFRA_MARKERS = [
  /Timed out waiting \d+s for the test suite to run/,
  /\bglobalTimeout\b/,
  /No hosted runner/i,
  /runner has received a shutdown signal/i,
  /\bENOSPC\b/,
  /The operation was canceled\./,
  /lost communication with the server/i,
];

const ANSI = /\x1b\[[0-9;]*m/g;
const TS_PREFIX = /^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z\s?/;

export function platformOf(job) {
  const m = /\b(linux|windows|macos)\b/i.exec(job?.name ?? '');
  if (m) return m[1].toLowerCase();
  const labels = (job?.labels ?? []).join(' ').toLowerCase();
  if (/ubuntu|linux/.test(labels)) return 'linux';
  if (/windows/.test(labels)) return 'windows';
  if (/macos/.test(labels)) return 'macos';
  return 'unknown';
}

// "e2e (macos, macos-latest, 1, 2, 55, ...)" -> "e2e": the job family, shard-free.
export function jobKindOf(job) {
  return (
    String(job?.name ?? '')
      .replace(/\(.*$/s, '')
      .trim()
      .toLowerCase() || 'unnamed-job'
  );
}

function evidenceText(job) {
  return String(job?.failureEvidence?.excerpt ?? '').replace(ANSI, '');
}

// The most specific literal failure line the evidence carries, normalised so the
// same failure on another run/shard/commit hashes the same.
export function failureHeadline(job) {
  const lines = evidenceText(job)
    .split(/\r?\n/)
    .map((l) => l.replace(TS_PREFIX, '').trim());
  const pick =
    lines.find((l) => INFRA_MARKERS.some((re) => re.test(l))) ??
    lines.find((l) => /^##\[error\]\s+\d+\)/.test(l)) ??
    lines.find((l) => /^##\[error\]/.test(l)) ??
    lines.find((l) => /(?:^|\s)(?:FAIL|Error:|AssertionError)\b/.test(l)) ??
    lines.find((l) => /failed:|Unexpected skip/i.test(l)) ??
    '';
  return normalizeLine(pick);
}

export function normalizeLine(line) {
  return String(line)
    .replace(ANSI, '')
    .replace(TS_PREFIX, '')
    .replace(/^##\[error\]\s*/, '')
    .replace(/:\d+(?::\d+)?\b/g, ':#') // file:line:col
    .replace(/\b(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi, '<sha>') // needs a hex letter: a bare run id is a number
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|m|MB|KB|px)\b/g, '<n>')
    .replace(/\b\d+\b/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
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
  const text = evidenceText(job);
  const marker = INFRA_MARKERS.find((re) => re.test(text));
  if (marker) return { cls: 'infrastructure', basis: `marker:${marker.source}` };
  if (jobKindOf(job) === 'ci' && (job.steps ?? []).some((s) => /required checks/i.test(s.name))) {
    return { cls: 'derived', basis: 'aggregate-required-checks-job' };
  }
  // A closed rule set cannot separate test, product and infrastructure causes from
  // prose. Say so instead of guessing; the next experiment resolves it.
  return { cls: 'unknown', basis: 'no-deterministic-marker' };
}

export function fingerprintOf(job, platform) {
  const step = (job.steps ?? [])[0]?.name ?? 'no-failed-step';
  const key = [platform, jobKindOf(job), normalizeLine(step), failureHeadline(job)].join('|');
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export function scopeOf(branch, platform, job) {
  return `${branch}|${platform}|${jobKindOf(job)}`;
}

// ---------------------------------------------------------------------------
// Observations
// ---------------------------------------------------------------------------

/** Wrap a `ci-analysis-<run>.json` artifact (or its `.analysis`) as an observation. */
export function observationFromArtifact(artifact) {
  const a = artifact?.analysis ?? artifact;
  if (!a?.run?.id) throw new Error('observer artifact has no run.id');
  const run = a.run;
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
    },
    analysis: a,
  };
}

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');

function lastKnownGood(runId, branch, knownRuns) {
  // Mirrors ci.last_known_good (latest success on the branch before this run). Run
  // ids are monotonic in time, so they stand in for first_seen_at in the replay.
  let best = null;
  for (const r of knownRuns) {
    if (r.branch !== branch || r.conclusion !== 'success' || !(r.run_id < runId)) continue;
    if (!best || r.run_id > best.run_id) best = r;
  }
  return best;
}

function inScopeBaseline({ run, lastGood, knownRuns, cls, bisect }) {
  const between = knownRuns.filter(
    (r) => r.branch === run.head_branch && lastGood && r.run_id > lastGood.run_id && r.run_id < run.id
  );
  const unverified = between.filter((r) => r.conclusion !== 'success' && r.conclusion !== 'failure');
  let attribution = 'range-only';
  let bisectClaim = null;
  const claimed = bisect?.firstBadCommit;
  if (claimed) {
    bisectClaim = { sha: claimed, status: 'unverified-observer-claim' };
  }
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
    candidateRange: lastGood ? `${lastGood.head_sha}..${run.head_sha}` : null,
    interveningRunsWithoutVerdict: unverified.map((r) => r.run_id),
    attribution,
    bisectClaim,
    confidence: lastGood ? 'range' : 'none',
    nextExperiment,
  };
}

function runCoverage(obs) {
  const { run, analysis } = obs;
  const reasons = [];
  if (run.conclusion === 'success') return { complete: true, reasons };
  if (!NON_SUCCESS.has(run.conclusion)) reasons.push(`non-verdict-conclusion:${run.conclusion ?? 'none'}`);
  if (run.conclusion === 'cancelled') reasons.push('run-cancelled');
  if (run.conclusion === 'timed_out') reasons.push('run-timed-out');
  if (!analysis) reasons.push('missing-observer-artifact');
  for (const job of analysis?.nonSuccessJobs ?? []) {
    if (job.conclusion === 'cancelled') reasons.push(`job-cancelled:${job.name}`);
    else if (job.failureEvidence?.status && job.failureEvidence.status !== 'captured') {
      reasons.push(`job-evidence-${job.failureEvidence.status}:${job.name}`);
    }
  }
  const rs = analysis?.push?.rangeStatus;
  if (analysis && rs && rs !== 'verified-push-boundary') reasons.push(`push-range-unverified:${rs}`);
  return { complete: reasons.length === 0, reasons };
}

/**
 * @param {object} input
 * @param {string} input.repo
 * @param {number} input.workflowId
 * @param {Array<{run:object, analysis?:object}>} input.observations  one per (run, attempt)
 * @param {{knownRuns?:Array, openEpisodes?:Array}} [input.ledger]  rows already in King
 * @param {number} [input.watermark]  highest run id already covered
 * @param {number[]} [input.expectedRunIds]  every run the reconcile scan says exists
 * @param {(a:string,b:string)=>boolean} [input.isAncestor]  git ancestry, injected
 */
export function planLedger(input) {
  const { repo, workflowId } = input;
  const ledger = { knownRuns: [], openEpisodes: [], ...(input.ledger ?? {}) };
  const findings = [];
  const ops = [];

  // Dedupe (run, attempt); keep the first, say so.
  const seen = new Map();
  for (const obs of input.observations) {
    const key = `${obs.run.id}/${obs.run.attempt}`;
    if (seen.has(key)) {
      findings.push({ kind: 'duplicate-observation', run: obs.run.id, attempt: obs.run.attempt });
      continue;
    }
    seen.set(key, obs);
  }
  const all = [...seen.values()].sort((a, b) => a.run.id - b.run.id || a.run.attempt - b.run.attempt);
  const latestAttempt = new Map();
  for (const o of all) latestAttempt.set(o.run.id, Math.max(latestAttempt.get(o.run.id) ?? 0, o.run.attempt));
  const latestObs = new Map(all.filter((o) => o.run.attempt === latestAttempt.get(o.run.id)).map((o) => [o.run.id, o]));

  // Known runs for baseline: the ledger plus this batch's latest attempts.
  const known = new Map(ledger.knownRuns.map((r) => [r.run_id, r]));
  for (const o of latestObs.values()) {
    known.set(o.run.id, {
      run_id: o.run.id,
      head_sha: o.run.head_sha,
      branch: o.run.head_branch,
      conclusion: o.run.conclusion,
    });
  }
  const knownRuns = [...known.values()];

  const episodeKeys = new Set(ledger.openEpisodes.map((e) => `${e.scope_key}\u0000${e.fingerprint}`));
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
    const cov = runCoverage(obs);
    if (isLatest) coverageByRun.set(run.id, cov);
    if (!isLatest) findings.push({ kind: 'late-or-superseded-attempt', run: run.id, attempt: run.attempt });

    if (run.conclusion === 'success') {
      // Positive verification: a complete green run repairs every open episode of the
      // same branch. Only the LATEST attempt of a run can close.
      if (isLatest) {
        for (const ep of ledger.openEpisodes) {
          if (!String(ep.scope_key).startsWith(`${run.head_branch}|`)) continue;
          ops.push({
            fn: 'ci.close_episode',
            args: { p_id: ep.id, p_evidence: `green run ${run.id} attempt ${run.attempt} sha ${run.head_sha}` },
          });
          findings.push({ kind: 'episode-closed-by-green', episode: ep.id, run: run.id });
        }
      }
      continue;
    }
    if (!analysis) continue;

    const lastGood = lastKnownGood(run.id, run.head_branch, knownRuns);
    for (const job of analysis.nonSuccessJobs ?? []) {
      const platform = platformOf(job);
      const { cls, basis } = classifyJob(job);
      const scope = scopeOf(run.head_branch, platform, job);
      const fp = fingerprintOf(job, platform);
      const baseline = inScopeBaseline({ run, lastGood, knownRuns, cls, bisect: analysis.bisect });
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
          p_fp: fp,
          p_class: cls,
          p_evidence: JSON.stringify({
            jobId: job.id,
            runUrl: run.html_url ?? null,
            classBasis: basis,
            evidenceStatus: job.failureEvidence?.status ?? null,
            evidenceStrategy: job.failureEvidence?.strategy ?? null,
            excerptSha256: sha256(evidenceText(job)),
            headline: failureHeadline(job),
          }),
          p_baseline: JSON.stringify(baseline),
          p_summary: `${platform} ${jobKindOf(job)}: ${cls}`,
        },
      });
      if (!EPISODE_CLASSES.has(cls)) continue;
      if (!isLatest && latestObs.get(run.id)?.run.conclusion === 'success') {
        findings.push({ kind: 'superseded-failure-no-episode', run: run.id, attempt: run.attempt, fingerprint: fp });
        continue;
      }
      const ek = `${scope}\u0000${fp}`;
      if (episodeKeys.has(ek)) {
        findings.push({ kind: 'recurring-fingerprint', scope, fingerprint: fp, run: run.id });
      } else {
        findings.push({ kind: 'new-signature', scope, fingerprint: fp, run: run.id, class: cls });
        episodeKeys.add(ek);
      }
      // open_episode is idempotent per open (scope, fingerprint): it extends
      // last_seen_run_id on a recurrence, so it is emitted either way.
      ops.push({ fn: 'ci.open_episode', args: { p_scope: scope, p_fp: fp, p_run: run.id } });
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

  const watermark = advanceWatermark({
    from: input.watermark ?? 0,
    expected: input.expectedRunIds ?? [],
    latestObs,
    coverageByRun,
    isAncestor: input.isAncestor,
  });
  return { ops, findings, coverage: Object.fromEntries(coverageByRun), watermark };
}

function advanceWatermark({ from, expected, latestObs, coverageByRun, isAncestor }) {
  const ids = [...new Set([...expected, ...latestObs.keys()])].filter((id) => id > from).sort((a, b) => a - b);
  let mark = from;
  for (const id of ids) {
    const obs = latestObs.get(id);
    if (!obs) return { runId: mark, blockedBy: { runId: id, reason: 'no-observation' } };
    const cov = coverageByRun.get(id);
    if (cov.complete) {
      mark = id;
      continue;
    }
    // A gap is only closed by a LATER complete green run on the same branch whose
    // head descends from this run's head: the commit's tests were then really run.
    const covered =
      isAncestor &&
      [...latestObs.values()].some(
        (later) =>
          later.run.id > id &&
          later.run.head_branch === obs.run.head_branch &&
          later.run.conclusion === 'success' &&
          coverageByRun.get(later.run.id).complete &&
          isAncestor(obs.run.head_sha, later.run.head_sha)
      );
    if (covered) {
      mark = id;
      continue;
    }
    return { runId: mark, blockedBy: { runId: id, reason: cov.reasons.join(',') } };
  }
  return { runId: mark, blockedBy: null };
}

// ---------------------------------------------------------------------------
// CLI: plan only. `node scripts/ci-ledger-shadow.mjs plan --repo R --workflow-id N a.json [b.json...]`
// ---------------------------------------------------------------------------
function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd !== 'plan') {
    process.stderr.write('usage: ci-ledger-shadow.mjs plan --repo <owner/repo> --workflow-id <n> <artifact.json>...\n');
    return 2;
  }
  let repo;
  let workflowId;
  const files = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--repo') repo = rest[++i];
    else if (rest[i] === '--workflow-id') workflowId = Number(rest[++i]);
    else files.push(rest[i]);
  }
  if (!repo || !Number.isFinite(workflowId) || files.length === 0) {
    process.stderr.write('plan needs --repo, --workflow-id and at least one artifact file\n');
    return 2;
  }
  const observations = files.map((f) => observationFromArtifact(JSON.parse(readFileSync(f, 'utf8'))));
  process.stdout.write(`${JSON.stringify(planLedger({ repo, workflowId, observations }), null, 2)}\n`);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2)));
