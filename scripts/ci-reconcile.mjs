#!/usr/bin/env node
/**
 * Read-only watchdog for post-merge CI evidence. It checks recent same-repository main pushes
 * for exact source-boundary and analyzer artifacts after a conservative delivery grace period.
 */

import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCommand } from './ci-bisect.mjs';
import { runGhApi } from './ci-issue-detect.mjs';
import { redactEvidence } from './lib/evidence-redaction.mjs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import {
  parseReceiptReport,
  planReceiptSelection,
  RECEIPTS_SCHEMA_VERSION,
  RECONCILE_WINDOW_LIMITS,
} from './lib/ci-reconcile-window-coverage.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const FAILED_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out']);
const ACTIVE_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ROLLOUT_MARKER = 'ci-push-boundary-rollout:v1';
/** The manual job and step of ci-failure-analysis.yml that run this script; they show whether a pass really ran. */
export const RECONCILE_JOB_NAME = 'reconcile-evidence';
export const RECONCILE_STEP_NAME = 'Reconcile recent main push evidence';
/**
 * Slack allowed between a report's `checkedAt` and its attempt's start and end. GitHub gives those times in whole
 * seconds, so this covers that truncation only; a runner clock further off leaves the report unused.
 */
export const REPORT_CLOCK_TOLERANCE_MS = 1000;

export const RECONCILE_LIMITS = Object.freeze({
  lookbackDays: 28,
  graceMinutes: 60,
  stuckObserverMinutes: 180,
  sourceRuns: 1000,
  apiPages: 10,
  priorAttempts: 100,
  failureAttempts: 20,
  observerAttempts: 20,
  priorReports: 100,
});

function validId(value) {
  return /^\d{1,20}$/.test(String(value ?? ''));
}

function attemptNumber(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function workflowRunUrl(repo, workflow, { branch, event, since, page }) {
  const query = new URLSearchParams({
    branch,
    event,
    created: `>=${since}`,
    per_page: '100',
    page: String(page),
  });
  return `/repos/${repo}/actions/workflows/${workflow}/runs?${query}`;
}

function getWorkflowId(repo, workflowPath, getJson) {
  const result = getJson(`/repos/${repo}/actions/workflows/${workflowPath}`);
  if (!validId(result?.id) || result.path !== `.github/workflows/${workflowPath}`) {
    throw new Error(`GitHub did not return the expected workflow identity for ${workflowPath}.`);
  }
  return String(result.id);
}

/**
 * Return the bounded recent run list. If the API reports more rows than the budget allows,
 * callers receive a truncated flag and must not report a green reconciliation.
 */
export function listWorkflowRuns({
  repo,
  workflow,
  branch = 'main',
  event,
  since,
  getJson,
  maxRuns = RECONCILE_LIMITS.sourceRuns,
  maxPages = RECONCILE_LIMITS.apiPages,
}) {
  const rows = [];
  const seen = new Set();
  let totalCount = null;
  let inconsistent = false;
  let page = 1;

  while (page <= maxPages && rows.length < maxRuns) {
    const response = getJson(workflowRunUrl(repo, workflow, { branch, event, since, page }));
    if (!Array.isArray(response?.workflow_runs) || !Number.isSafeInteger(response?.total_count)) {
      throw new Error(`GitHub returned an incomplete workflow run list for ${workflow}.`);
    }
    if (totalCount === null) totalCount = response.total_count;
    else if (response.total_count !== totalCount) inconsistent = true;
    for (const run of response.workflow_runs) {
      if (!validId(run?.id)) continue;
      if (seen.has(String(run.id))) {
        inconsistent = true;
        continue;
      }
      seen.add(String(run.id));
      rows.push(run);
      if (rows.length >= maxRuns) break;
    }
    if (rows.length >= totalCount || response.workflow_runs.length === 0) break;
    page += 1;
  }

  return {
    runs: rows,
    totalCount: totalCount ?? 0,
    truncated: rows.length < (totalCount ?? 0),
    inconsistent,
  };
}

/**
 * Cancelled with a complete, empty job list: nothing of this attempt executed, so there is no failure evidence to
 * reconcile. Why it was cancelled is not established. Anything else, or anything unreadable, stays a failed attempt.
 */
function neverExecuted({ conclusion, runId, attempt }, { repo, getJson }) {
  if (conclusion !== 'cancelled') return false;
  try {
    const listed = getJson(`/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=1`);
    return listed?.total_count === 0 && Array.isArray(listed.jobs) && listed.jobs.length === 0;
  } catch {
    return false;
  }
}

/** Find the first trusted mainline commit that added the explicit boundary rollout marker. */
export function findBoundaryRolloutSha({ cwd = REPO_ROOT, run = runCommand } = {}) {
  const result = run(
    'git',
    ['log', '--first-parent', '--reverse', '--format=%H', '-S', ROLLOUT_MARKER, '--', '.github/workflows/ci.yml'],
    { cwd, timeout: 60_000, maxBuffer: 1024 * 1024 }
  );
  if (result.status !== 0) throw new Error(`Could not find the CI boundary rollout commit: ${result.stderr}`);
  const sha = result.stdout.split(/\r?\n/).find((line) => SHA_PATTERN.test(line));
  if (!sha) throw new Error(`The trusted main history has no ${ROLLOUT_MARKER} marker.`);
  return sha.toLowerCase();
}

function isAncestor(ancestor, descendant, { cwd, run }) {
  const result = run('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd,
    timeout: 60_000,
    maxBuffer: 1024 * 1024,
  });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`Could not verify source ancestry for ${descendant}: ${result.stderr || result.stdout}`);
}

function runIdentityMatches(run, repo, { runId, attempt, headSha, event = 'push' } = {}) {
  return (
    String(run?.id) === String(runId) &&
    Number(run?.run_attempt) === Number(attempt) &&
    run?.event === event &&
    run?.head_branch === 'main' &&
    run?.head_repository?.full_name === repo &&
    typeof run?.head_sha === 'string' &&
    run.head_sha.toLowerCase() === headSha.toLowerCase()
  );
}

function artifactIdentityMatches(artifact, workflowRunId, headSha) {
  return (
    String(artifact?.workflow_run?.id) === String(workflowRunId) &&
    typeof artifact.workflow_run.head_sha === 'string' &&
    artifact.workflow_run.head_sha.toLowerCase() === headSha.toLowerCase() &&
    artifact.workflow_run.head_branch === 'main'
  );
}

/**
 * Judge one exact-name row. Identity and metadata come first: neither expiry nor presence means anything for a row that
 * fails them. Only `expired` and a well-formed empty row (`missing`) say the artifact is not there.
 */
function artifactState(artifact, workflowRunId, headSha) {
  if (!artifactIdentityMatches(artifact, workflowRunId, headSha)) return 'identity-mismatch';
  if (
    typeof artifact.expired !== 'boolean' ||
    !Number.isSafeInteger(artifact.size_in_bytes) ||
    artifact.size_in_bytes < 0
  ) {
    return 'metadata-malformed';
  }
  if (artifact.expired) return 'expired';
  return artifact.size_in_bytes > 0 ? 'present' : 'missing';
}

/**
 * Reads one name-filtered artifact inventory and says whether it can be trusted before anything is selected from it.
 *
 * REST artifact lists carry `total_count` beside the (at most `per_page`) entries, and every artifact has a numeric
 * `id`. An inventory is `complete` only when the total is a safe integer equal to the entries returned (a smaller
 * page than the total is truncated; a larger one is inconsistent), every entry is an object with a non-empty name and
 * a positive id, and the entries with the exact name have unique ids. More than one exact-name entry is `ambiguous`:
 * upload-artifact does not allow two of one name in a run, so a pair is evidence the response cannot be trusted, even
 * when both look valid. An exact entry whose id also appears under another name is `ambiguous` for the same reason.
 * A response that is not a list at all still throws, as before. The name filter in the query is only a request;
 * the exact name is checked again here.
 *
 * @returns {{ state: 'complete', exact: object[] } | { state: 'ambiguous' } | { state: 'incomplete', reason: string }}
 */
function readNamedArtifacts({ repo, runId, name, getJson, subject }) {
  const result = getJson(
    `/repos/${repo}/actions/runs/${runId}/artifacts?${new URLSearchParams({ name, per_page: '100' })}`
  );
  if (!Array.isArray(result?.artifacts)) throw new Error(`GitHub returned an incomplete artifact list for ${subject}.`);
  const total = result.total_count;
  if (!Number.isSafeInteger(total) || total < 0) return { state: 'incomplete', reason: 'artifact-list-malformed' };
  if (total > result.artifacts.length) return { state: 'incomplete', reason: 'artifact-list-truncated' };
  if (total < result.artifacts.length) return { state: 'incomplete', reason: 'artifact-list-inconsistent' };
  const usable = (artifact) =>
    typeof artifact?.name === 'string' && artifact.name !== '' && Number.isSafeInteger(artifact.id) && artifact.id > 0;
  if (!result.artifacts.every(usable)) return { state: 'incomplete', reason: 'artifact-list-malformed' };
  const exact = result.artifacts.filter((artifact) => artifact.name === name);
  const exactIds = new Set(exact.map((artifact) => artifact.id));
  if (exactIds.size !== exact.length) return { state: 'incomplete', reason: 'artifact-list-malformed' };
  const idReused = result.artifacts.some((artifact) => artifact.name !== name && exactIds.has(artifact.id));
  if (exact.length > 1 || idReused) return { state: 'ambiguous' };
  return { state: 'complete', exact };
}

function failureAttemptFromRun(run) {
  return {
    runId: String(run.id),
    attempt: Number(run.run_attempt),
    conclusion: run.conclusion,
    headSha: run.head_sha.toLowerCase(),
    completedAt: run.completed_at ?? run.updated_at,
  };
}

function attemptCompletedAt(attempt) {
  return attempt?.completed_at ?? attempt?.updated_at ?? attempt?.created_at ?? null;
}

function ageMinutes(isoTime, nowMs) {
  const parsed = Date.parse(isoTime ?? '');
  return Number.isFinite(parsed) ? (nowMs - parsed) / 60_000 : null;
}

function sortOldestFirst(a, b) {
  const aTime = Date.parse(a.completedAt ?? '') || 0;
  const bTime = Date.parse(b.completedAt ?? '') || 0;
  return aTime - bTime || Number(a.runId) - Number(b.runId) || a.attempt - b.attempt;
}

/**
 * Rotate a bounded batch through a stable oldest-first attempt list on each half-hour slot. This is only the
 * fallback when no earlier report can be verified: repeated runs in one slot, or in every second slot, can choose
 * the same batch again.
 */
export function selectFailureAttemptWindow(attempts, { nowMs, limit, intervalMs = 30 * 60_000 }) {
  const sorted = [...attempts].sort(sortOldestFirst);
  if (sorted.length <= limit) return { attempts: sorted, offset: 0, unprocessed: 0 };
  const slot = Math.floor(nowMs / intervalMs);
  const offset = (slot * limit) % sorted.length;
  const selected = [];
  for (let index = 0; index < limit; index += 1) selected.push(sorted[(offset + index) % sorted.length]);
  return { attempts: selected, offset, unprocessed: sorted.length - selected.length };
}

function appendIssue(report, kind, attempt, detail) {
  report.issues.push({
    kind,
    runId: attempt.runId,
    attempt: attempt.attempt,
    headSha: attempt.headSha,
    conclusion: attempt.conclusion,
    detail,
  });
}

function findSourceBoundary({ repo, attempt, getJson }) {
  const name = `ci-push-boundary-${attempt.runId}-attempt-${attempt.attempt}`;
  const inventory = readNamedArtifacts({
    repo,
    runId: attempt.runId,
    name,
    getJson,
    subject: `run ${attempt.runId}`,
  });
  if (inventory.state === 'ambiguous') return { boundary: 'ambiguous' };
  if (inventory.state === 'incomplete') return { boundary: 'incomplete', reason: inventory.reason };
  const [artifact] = inventory.exact;
  if (!artifact) return { boundary: 'missing' };
  const state = artifactState(artifact, attempt.runId, attempt.headSha);
  if (state === 'metadata-malformed') return { boundary: 'incomplete', reason: 'artifact-metadata-malformed' };
  return { boundary: state };
}

function trustedObserverRuns({ repo, workflowId, attempt, runs }) {
  const title = `CI Failure Analysis source ${attempt.runId} attempt ${attempt.attempt}`;
  return runs.filter(
    (run) =>
      run?.display_title === title &&
      String(run.workflow_id) === String(workflowId) &&
      run.event === 'workflow_run' &&
      run.head_branch === 'main' &&
      run.head_repository?.full_name === repo &&
      typeof run.head_sha === 'string' &&
      run.head_sha.toLowerCase() === attempt.headSha
  );
}

function hasObserverReport({ repo, attempt, observer, getJson, maxObserverAttempts }) {
  const observerAttemptCount = attemptNumber(observer.run_attempt);
  if (!observerAttemptCount) throw new Error(`Observer run ${observer.id} has an invalid attempt count.`);
  if (observerAttemptCount > maxObserverAttempts) {
    return { present: false, incomplete: true, reason: 'observer-attempt-cap' };
  }

  // An exact usable attempt anywhere in the scanned history of ONE observer wins, even if another attempt's
  // inventory is unreadable (the retry cap is checked first, and across observers an unresolved one still marks
  // the run incomplete: both conservative, neither can produce a pass). An
  // attempt whose inventory is ambiguous or incomplete, or whose exact-name row has the wrong identity or malformed
  // metadata, is NOT known absent: it is remembered and, when nothing usable turns up, reported as incomplete with its
  // own reason instead of as a missing artifact.
  let unresolved = null;
  for (let observerAttempt = 1; observerAttempt <= observerAttemptCount; observerAttempt += 1) {
    const name =
      `ci-failure-analysis-${attempt.runId}-attempt-${attempt.attempt}` +
      `-observer-${observer.id}-attempt-${observerAttempt}`;
    const inventory = readNamedArtifacts({
      repo,
      runId: observer.id,
      name,
      getJson,
      subject: `observer run ${observer.id}`,
    });
    if (inventory.state !== 'complete') {
      unresolved ??= inventory.state === 'ambiguous' ? 'observer-artifact-ambiguous' : `observer-${inventory.reason}`;
      continue;
    }
    const [artifact] = inventory.exact;
    if (!artifact) continue;
    const state = artifactState(artifact, observer.id, attempt.headSha);
    if (state === 'present') return { present: true, incomplete: false, observerAttempt };
    if (state === 'identity-mismatch' || state === 'metadata-malformed') {
      unresolved ??= `observer-artifact-${state}`;
    }
  }
  if (unresolved) return { present: false, incomplete: true, reason: unresolved };
  return { present: false, incomplete: false, reason: 'analysis-artifact-missing' };
}

function observerIncompleteDetail(reason, observerId) {
  if (reason === 'observer-attempt-cap') return `Observer run ${observerId} exceeded the retry scan limit.`;
  if (reason === 'observer-artifact-ambiguous') {
    return `Observer run ${observerId} lists more than one artifact with one exact attempt name.`;
  }
  return `Observer run ${observerId} returned an artifact inventory that could not be trusted (${reason}).`;
}

/**
 * Whether the reconciliation step of one exact run attempt started: `null` when GitHub cannot show it either way.
 */
function reconciliationStepRan({ repo, runId, attempt, getJson }) {
  let result;
  try {
    result = getJson(`/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`);
  } catch {
    return null;
  }
  if (!Array.isArray(result?.jobs) || result.total_count !== result.jobs.length) return null;
  if (result.jobs.length === 0) return false;
  const job = result.jobs.find((entry) => entry?.name === RECONCILE_JOB_NAME);
  if (!job || !Array.isArray(job.steps)) return null;
  if (job.steps.length === 0) return job.conclusion === 'cancelled' || job.conclusion === 'skipped' ? false : null;
  const step = job.steps.find((entry) => entry?.name === RECONCILE_STEP_NAME);
  if (step?.conclusion === 'success' || step?.conclusion === 'failure') return true;
  if (step?.conclusion === 'skipped') return false;
  if (step?.conclusion === 'cancelled') return Number.isFinite(Date.parse(step.started_at ?? ''));
  return null;
}

/**
 * Judge one earlier attempt of a manual run. `{ report }` is a verified report; `{ skip }` has nothing to report yet or
 * never ran; `{ reason }` is unknown; `{ reason, lostAt }` is a pass that ended without a usable report.
 */
function judgePriorAttempt({ repo, workflowId, run, attempt, headSha, nowMs, getJson, readPriorReport }) {
  const runId = String(run.id);
  // The list row describes the latest attempt only; an earlier one has its own status and times.
  const meta =
    attempt === Number(run.run_attempt) ? run : getJson(`/repos/${repo}/actions/runs/${runId}/attempts/${attempt}`);
  if (
    String(meta?.workflow_id) !== workflowId ||
    !runIdentityMatches(meta, repo, { runId, attempt, headSha, event: 'workflow_dispatch' })
  ) {
    return { reason: 'report-attempt-metadata-unverified' };
  }
  if (ACTIVE_STATUSES.has(meta.status)) return { skip: true };
  if (meta.status !== 'completed') return { reason: 'report-attempt-status-unknown' };

  const lost = (reason) => ({ reason, lostAt: meta.updated_at });
  const artifactName = `ci-evidence-reconciliation-${runId}-attempt-${attempt}`;
  const inventory = readNamedArtifacts({
    repo,
    runId,
    name: artifactName,
    getJson,
    subject: `reconciliation run ${runId}`,
  });
  if (inventory.state !== 'complete') return { reason: 'report-artifact-unusable' };
  const [artifact] = inventory.exact;
  if (!artifact) {
    const ran = reconciliationStepRan({ repo, runId, attempt, getJson });
    if (ran === null) return { reason: 'report-execution-unverified' };
    return ran ? lost('report-artifact-unusable') : { skip: true };
  }
  const state = artifactState(artifact, runId, headSha);
  if (state === 'expired' || state === 'missing') return lost('report-artifact-unusable');
  if (state !== 'present') return { reason: 'report-artifact-unusable' };
  if (artifact.size_in_bytes > RECONCILE_WINDOW_LIMITS.reportBytes) return lost('report-byte-limit');

  const parsed = parseReceiptReport(readPriorReport({ runId, attempt, artifactId: artifact.id, artifactName }), {
    repository: repo,
    workflowId,
    runId,
    attempt,
    headSha,
    nowMs,
  });
  if (!parsed.ok) return lost(parsed.reason);
  const startedAt = Date.parse(meta.run_started_at ?? '');
  const endedAt = Date.parse(meta.updated_at ?? '');
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt) {
    return { reason: 'report-attempt-timing-unverified' };
  }
  const checkedAt = Date.parse(parsed.report.checkedAt);
  if (checkedAt < startedAt - REPORT_CLOCK_TOLERANCE_MS || checkedAt > endedAt + REPORT_CLOCK_TOLERANCE_MS) {
    return lost('report-time-outside-attempt');
  }
  return { report: parsed.report };
}

/**
 * Read earlier manual reconciliation reports whose run and artifact identities GitHub itself confirms.
 * `readPriorReport({ runId, attempt, artifactId, artifactName })` returns the report JSON text. Anything that
 * cannot be verified is listed in `rejected` and leaves the history incomplete; it never earns coverage.
 * Only `unusable` entries, passes known to have ended without a usable report, move the next batch on.
 */
function collectPriorReceiptReports({ repo, workflowId, since, nowMs, getJson, readPriorReport, reconciler, limits }) {
  const maxReports = limits.priorReports ?? RECONCILE_LIMITS.priorReports;
  const list = listWorkflowRuns({
    repo,
    workflow: workflowId,
    event: 'workflow_dispatch',
    since,
    getJson,
    maxRuns: maxReports,
    maxPages: limits.apiPages,
  });
  const reports = [];
  const rejected = [];
  const unusable = [];
  let scanComplete = !list.truncated && !list.inconsistent;
  let lookups = 0;
  for (const run of list.runs) {
    const runId = String(run.id);
    const attempts = attemptNumber(run.run_attempt);
    const headSha = typeof run.head_sha === 'string' ? run.head_sha.toLowerCase() : '';
    if (
      !attempts ||
      !SHA_PATTERN.test(headSha) ||
      String(run.workflow_id) !== workflowId ||
      !runIdentityMatches(run, repo, { runId, attempt: attempts, headSha, event: 'workflow_dispatch' })
    ) {
      rejected.push({ runId, attempt: attempts, reason: 'report-run-identity-unverified' });
      continue;
    }
    for (let attempt = attempts; attempt >= 1; attempt -= 1) {
      // The pass that is running now has not uploaded its own report yet.
      if (runId === reconciler?.runId && attempt >= reconciler.attempt) continue;
      if (lookups >= maxReports) {
        scanComplete = false;
        break;
      }
      lookups += 1;
      let result;
      try {
        result = judgePriorAttempt({ repo, workflowId, run, attempt, headSha, nowMs, getJson, readPriorReport });
      } catch {
        result = { reason: 'report-read-failed' };
      }
      if (result.report) reports.push(result.report);
      else if (result.reason) {
        rejected.push({ runId, attempt, reason: result.reason });
        if (result.lostAt !== undefined) unusable.push({ runId, attempt, updatedAt: result.lostAt });
      }
    }
  }
  return { reports, rejected, unusable, historyComplete: scanComplete && rejected.length === 0 };
}

/** Select this pass's attempts, and describe what the choice was based on. */
function selectAttempts(attempts, { nowMs, limit, inventoryComplete, readHistory }) {
  const basis = {
    mode: 'all',
    verifiedReports: 0,
    verifiedCovered: 0,
    lostPasses: 0,
    rejectedReports: [],
    historicalCoverage: null,
  };
  const rotation = selectFailureAttemptWindow(attempts, { nowMs, limit });
  if (attempts.length <= limit) return { ...rotation, basis };
  basis.mode = 'clock-rotation';
  if (!readHistory) return { ...rotation, basis };

  let history;
  try {
    history = readHistory();
  } catch (error) {
    basis.historyError = redactEvidence(error instanceof Error ? error.message : String(error)).slice(0, 1000);
    return { ...rotation, basis };
  }
  const plan = planReceiptSelection([...attempts].sort(sortOldestFirst), {
    reports: history.reports,
    unusable: history.unusable,
    limit,
    inventoryComplete,
    historyComplete: history.historyComplete,
  });
  basis.verifiedReports = plan.verifiedReports;
  basis.verifiedCovered = plan.verifiedCovered;
  basis.lostPasses = plan.lostPasses;
  basis.rejectedReports = [...history.rejected, ...plan.rejected];
  basis.historicalCoverage = {
    complete: plan.coverage.complete,
    coverageComplete: plan.coverage.coverageComplete,
    uncoveredCount: plan.coverage.uncoveredCount,
    watermark: plan.coverage.watermark,
    reason: plan.coverage.complete ? null : plan.coverage.findings[0].kind,
  };
  if (plan.verifiedReports === 0) return { ...rotation, basis };
  basis.mode = 'verified-receipts';
  return { attempts: plan.attempts, offset: null, unprocessed: attempts.length - plan.attempts.length, basis };
}

function addDeferred(report, attempt, reason) {
  report.deferred.push({ runId: attempt.runId, attempt: attempt.attempt, reason });
}

function finalizeReport(report) {
  report.status = report.error
    ? 'error'
    : report.incomplete
      ? 'incomplete'
      : report.issues.length
        ? 'findings'
        : 'pass';
  report.complete = report.status === 'pass' || report.status === 'findings';
  return report;
}

/**
 * Reconcile exact source and observer artifacts for recent post-rollout main push attempts.
 * `getJson`, `isAncestor`, and the clock are injectable so all policy is fixture-testable.
 * `reconciler` is this workflow run's own identity and `executedSha` the commit actually checked out; both are written
 * into the receipts, and a later pass credits them only when the two commits agree. `readPriorReport` enables selection
 * from earlier verified receipts; without it a backlog larger than one pass falls back to clock rotation.
 */
export function reconcileCiEvidence({
  repo,
  now = new Date(),
  rolloutSha,
  cwd = REPO_ROOT,
  run = runCommand,
  getJson = (endpoint) => runGhApi(endpoint, repo),
  ancestorCheck = (ancestor, descendant) => isAncestor(ancestor, descendant, { cwd, run }),
  limits = RECONCILE_LIMITS,
  reconciler = null,
  executedSha = null,
  readPriorReport = null,
  currentTipSha = null,
} = {}) {
  if (typeof repo !== 'string' || !REPOSITORY_PATTERN.test(repo))
    throw new Error('Provide a valid owner/repository name.');
  if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
    throw new Error('Provide a valid reconciliation clock.');

  const nowMs = now.getTime();
  const since = new Date(nowMs - limits.lookbackDays * 24 * 60 * 60 * 1000).toISOString();
  const report = {
    schemaVersion: 1,
    checkedAt: now.toISOString(),
    repository: repo,
    rolloutSha: null,
    lookbackSince: since,
    limits: {
      lookbackDays: limits.lookbackDays,
      graceMinutes: limits.graceMinutes,
      stuckObserverMinutes: limits.stuckObserverMinutes,
      sourceRuns: limits.sourceRuns,
      failureAttempts: limits.failureAttempts,
      priorAttempts: limits.priorAttempts,
      observerAttempts: limits.observerAttempts,
    },
    scannedSourceRuns: 0,
    checkedFailureAttempts: 0,
    eligibleFailureAttempts: 0,
    failureAttemptSelectionOffset: 0,
    unprocessedFailureAttempts: 0,
    selection: null,
    attemptReceipts: {
      schemaVersion: RECEIPTS_SCHEMA_VERSION,
      repository: repo,
      workflowId: null,
      reconciler,
      executedSha,
      selected: [],
      inspected: [],
    },
    skippedPreRolloutRuns: 0,
    unexecutedAttempts: [],
    deferred: [],
    issues: [],
    incomplete: false,
    complete: false,
    status: 'error',
  };

  try {
    const trustedRolloutSha = rolloutSha ?? findBoundaryRolloutSha({ cwd, run });
    if (!SHA_PATTERN.test(trustedRolloutSha)) throw new Error('The CI boundary rollout SHA is invalid.');
    report.rolloutSha = trustedRolloutSha.toLowerCase();

    const ciWorkflowId = getWorkflowId(repo, 'ci.yml', getJson);
    const analysisWorkflowId = getWorkflowId(repo, 'ci-failure-analysis.yml', getJson);
    report.attemptReceipts.workflowId = analysisWorkflowId;
    const sourceList = listWorkflowRuns({
      repo,
      workflow: ciWorkflowId,
      branch: 'main',
      event: 'push',
      since,
      getJson,
      maxRuns: limits.sourceRuns,
      maxPages: limits.apiPages,
    });
    const analyzerList = listWorkflowRuns({
      repo,
      workflow: analysisWorkflowId,
      branch: 'main',
      event: 'workflow_run',
      since,
      getJson,
      maxRuns: limits.sourceRuns,
      maxPages: limits.apiPages,
    });
    report.scannedSourceRuns = sourceList.runs.length;
    report.incomplete ||=
      sourceList.truncated || analyzerList.truncated || sourceList.inconsistent || analyzerList.inconsistent;
    if (sourceList.truncated) report.issues.push({ kind: 'source-run-scan-truncated' });
    if (analyzerList.truncated) report.issues.push({ kind: 'observer-run-scan-truncated' });
    if (sourceList.inconsistent) report.issues.push({ kind: 'source-run-list-changed-during-scan' });
    if (analyzerList.inconsistent) report.issues.push({ kind: 'observer-run-list-changed-during-scan' });

    const candidateSourceRuns = sourceList.runs.filter(
      (source) => source.event === 'push' && source.head_branch === 'main'
    );
    const recentSourceRuns = [];
    for (const source of candidateSourceRuns) {
      if (
        source.head_repository?.full_name !== repo ||
        typeof source.head_sha !== 'string' ||
        !SHA_PATTERN.test(source.head_sha)
      ) {
        report.incomplete = true;
        report.issues.push({ kind: 'source-run-identity-unverified', runId: String(source.id) });
        continue;
      }
      recentSourceRuns.push(source);
    }
    // Waiting main runs are kept in arrival order, so the run of the current tip can be replaced by an older one.
    // Only a run of the tip itself that has a result, or is still waiting for one, qualifies it.
    if (
      currentTipSha &&
      !recentSourceRuns.some(
        (source) =>
          source.head_sha.toLowerCase() === currentTipSha &&
          (source.status !== 'completed' || source.conclusion === 'success' || source.conclusion === 'failure')
      )
    ) {
      report.issues.push({
        kind: 'current-tip-unqualified',
        detail: `No main push run of ${currentTipSha} has a result or is waiting for one. Rerun its push run, if it has one: a rerun has a concurrency group of its own.`,
      });
    }
    const eligibleRuns = [];
    for (const source of recentSourceRuns) {
      if (!ancestorCheck(report.rolloutSha, source.head_sha.toLowerCase())) {
        report.skippedPreRolloutRuns += 1;
        continue;
      }
      eligibleRuns.push(source);
    }

    const failureAttempts = [];
    const addFailureAttempt = (failed) => {
      if (neverExecuted(failed, { repo, getJson })) {
        const { runId, attempt, headSha } = failed;
        report.unexecutedAttempts.push({ runId, attempt, headSha });
      } else failureAttempts.push(failed);
    };
    let priorAttemptLookups = 0;
    for (const source of eligibleRuns) {
      const count = attemptNumber(source.run_attempt);
      if (!count) {
        report.incomplete = true;
        report.issues.push({ kind: 'source-run-attempt-count-invalid', runId: String(source.id) });
        continue;
      }
      if (FAILED_CONCLUSIONS.has(source.conclusion)) addFailureAttempt(failureAttemptFromRun(source));

      // The list endpoint exposes only the latest conclusion. A prior failed attempt may have
      // disappeared behind a later successful rerun, so query each earlier attempt explicitly.
      for (let attempt = 1; attempt < count; attempt += 1) {
        if (priorAttemptLookups >= limits.priorAttempts) {
          report.incomplete = true;
          report.issues.push({ kind: 'prior-attempt-scan-truncated', runId: String(source.id) });
          break;
        }
        priorAttemptLookups += 1;
        const prior = getJson(`/repos/${repo}/actions/runs/${source.id}/attempts/${attempt}`);
        if (
          !runIdentityMatches(prior, repo, {
            runId: source.id,
            attempt,
            headSha: source.head_sha,
          })
        ) {
          report.incomplete = true;
          report.issues.push({ kind: 'source-attempt-identity-mismatch', runId: String(source.id), attempt });
          continue;
        }
        if (FAILED_CONCLUSIONS.has(prior.conclusion)) {
          addFailureAttempt({
            runId: String(source.id),
            attempt,
            conclusion: prior.conclusion,
            headSha: prior.head_sha.toLowerCase(),
            completedAt: attemptCompletedAt(prior),
          });
        }
      }
    }

    const selection = selectAttempts(failureAttempts, {
      nowMs,
      limit: limits.failureAttempts,
      inventoryComplete: !report.incomplete,
      readHistory:
        readPriorReport &&
        (() =>
          collectPriorReceiptReports({
            repo,
            workflowId: analysisWorkflowId,
            since,
            nowMs,
            getJson,
            readPriorReport,
            reconciler,
            limits,
          })),
    });
    report.selection = selection.basis;
    const checkedAttempts = selection.attempts;
    report.eligibleFailureAttempts = failureAttempts.length;
    report.failureAttemptSelectionOffset = selection.offset;
    report.unprocessedFailureAttempts = selection.unprocessed;
    if (selection.unprocessed > 0) {
      report.incomplete = true;
      report.issues.push({
        kind: 'failure-attempt-scan-truncated',
        unprocessedAttempts: selection.unprocessed,
        selectionOffset: selection.offset,
      });
    }
    report.checkedFailureAttempts = checkedAttempts.length;
    report.attemptReceipts.selected = checkedAttempts.map(({ runId, attempt, headSha }) => ({
      runId,
      attempt,
      headSha,
    }));

    /** Inspect one attempt, record its findings, and return the status for its receipt row. */
    const inspectAttempt = (attempt, receipt) => {
      const age = ageMinutes(attempt.completedAt, nowMs);
      if (age === null || age < 0) {
        report.incomplete = true;
        appendIssue(
          report,
          'source-completion-time-invalid',
          attempt,
          'Could not verify the source attempt completion time.'
        );
        return 'incomplete';
      }
      if (age < limits.graceMinutes) {
        addDeferred(report, attempt, 'observer-delivery-grace');
        return 'deferred';
      }

      const { boundary, reason: boundaryReason } = findSourceBoundary({ repo, attempt, getJson });
      receipt.boundary = boundary;
      const boundaryUnresolved = boundary === 'ambiguous' || boundary === 'incomplete';
      const absentStatus = boundaryUnresolved ? 'incomplete' : 'missing-trusted-record';
      if (boundary !== 'present') {
        // An ambiguous or unreadable inventory is unresolved evidence, not an absent artifact: the run is incomplete.
        if (boundaryUnresolved) report.incomplete = true;
        appendIssue(
          report,
          `source-boundary-${boundary}`,
          attempt,
          boundary === 'ambiguous'
            ? 'GitHub listed more than one artifact with the exact source boundary name.'
            : boundary === 'incomplete'
              ? `The source boundary artifact inventory could not be trusted (${boundaryReason}).`
              : 'The exact source boundary artifact is not usable.'
        );
      }

      const observers = trustedObserverRuns({
        repo,
        workflowId: analysisWorkflowId,
        attempt,
        runs: analyzerList.runs,
      });
      if (observers.length === 0) {
        appendIssue(
          report,
          'analysis-run-missing',
          attempt,
          'No matching trusted observer run exists after the delivery grace period.'
        );
        return absentStatus;
      }

      let reportPresent = false;
      let observerActive = false;
      let observerTooOld = false;
      let observerIncomplete = false;
      for (const observer of observers) {
        if (ACTIVE_STATUSES.has(observer.status)) {
          const observerAge = ageMinutes(observer.updated_at ?? observer.created_at, nowMs);
          if (observerAge !== null && observerAge > limits.stuckObserverMinutes) observerTooOld = true;
          else observerActive = true;
        }
        const artifact = hasObserverReport({
          repo,
          attempt,
          observer,
          getJson,
          maxObserverAttempts: limits.observerAttempts,
        });
        if (artifact.incomplete) {
          observerIncomplete = true;
          report.incomplete = true;
          appendIssue(report, artifact.reason, attempt, observerIncompleteDetail(artifact.reason, observer.id));
        }
        if (artifact.present) {
          reportPresent = true;
          receipt.observer ??= { runId: String(observer.id), attempt: artifact.observerAttempt };
        }
      }
      if (reportPresent) {
        // A positive receipt needs both exact artifacts and no unresolved inventory.
        if (observerIncomplete) return 'incomplete';
        if (boundary === 'present') return 'present';
        return boundary === 'expired' ? 'unavailable' : absentStatus;
      }
      if (observerActive) {
        addDeferred(report, attempt, 'observer-running');
        return 'deferred';
      }
      if (observerTooOld) {
        appendIssue(
          report,
          'analysis-run-stalled',
          attempt,
          'The matching observer has remained active beyond its bounded wait.'
        );
        return observerIncomplete ? 'incomplete' : absentStatus;
      }
      // An observer whose inventory could not be read may hold the report, so no plain missing finding is added.
      if (observerIncomplete) return 'incomplete';
      appendIssue(
        report,
        'analysis-artifact-missing',
        attempt,
        'The matching observer completed without a usable exact-attempt report artifact.'
      );
      return absentStatus;
    };

    for (const attempt of checkedAttempts) {
      // The row is stored before the lookups: if one throws, the attempt stays on record as tried but unknown.
      const receipt = {
        runId: attempt.runId,
        attempt: attempt.attempt,
        headSha: attempt.headSha,
        status: 'unknown',
        boundary: null,
        observer: null,
      };
      report.attemptReceipts.inspected.push(receipt);
      receipt.status = inspectAttempt(attempt, receipt);
    }
  } catch (error) {
    const message = redactEvidence(error instanceof Error ? error.message : String(error)).slice(0, 1000);
    report.error = message || 'Reconciliation stopped before evidence could be verified.';
  }

  return finalizeReport(report);
}

function describeSelection({ mode, verifiedCovered, rejectedReports, historicalCoverage, historyError }) {
  if (historyError) return `${mode} (earlier reports could not be listed)`;
  if (!historicalCoverage) return mode;
  const coverage = historicalCoverage.coverageComplete ? 'complete' : 'incomplete';
  const rejected = rejectedReports.length ? `; ${rejectedReports.length} earlier reports not usable` : '';
  return `${mode} (${verifiedCovered} attempts covered by verified earlier reports; historical coverage ${coverage}${rejected})`;
}

export function renderReconciliationMarkdown(report) {
  const lines = [
    '# CI Evidence Reconciliation',
    '',
    `- Status: **${report.status}**`,
    `- Checked at: ${report.checkedAt}`,
    `- Repository: ${report.repository}`,
    `- Trusted boundary rollout: ${report.rolloutSha ?? 'unknown'}`,
    `- Lookback begins: ${report.lookbackSince}`,
    `- Source runs scanned: ${report.scannedSourceRuns}`,
    `- Failed attempts checked: ${report.checkedFailureAttempts}`,
    `- Eligible failed attempts: ${report.eligibleFailureAttempts ?? report.checkedFailureAttempts}`,
    `- Unprocessed attempts this pass: ${report.unprocessedFailureAttempts ?? 0}`,
    ...(report.selection ? [`- Attempt selection: ${describeSelection(report.selection)}`] : []),
    `- Pre-rollout runs skipped: ${report.skippedPreRolloutRuns}`,
    `- Attempts cancelled before any job started (unqualified, cause not established): ${report.unexecutedAttempts?.length ?? 0}`,
    '',
  ];
  if (report.error) lines.push(`Reconciliation error: ${report.error}`, '');
  if (report.issues.length) {
    lines.push('## Findings', '');
    for (const issue of report.issues) {
      const identity = issue.runId ? `run ${issue.runId}, attempt ${issue.attempt}` : '';
      lines.push(`- **${issue.kind}**${identity ? ` (${identity})` : ''}${issue.detail ? `: ${issue.detail}` : ''}`);
    }
    lines.push('');
  }
  if (report.unexecutedAttempts?.length) {
    lines.push('## Not executed', '');
    for (const entry of report.unexecutedAttempts)
      lines.push(`- Run ${entry.runId}, attempt ${entry.attempt}: ${entry.headSha} has no result from it`);
    lines.push('');
  }
  if (report.deferred.length) {
    lines.push('## Deferred', '');
    for (const entry of report.deferred) lines.push(`- Run ${entry.runId}, attempt ${entry.attempt}: ${entry.reason}`);
    lines.push('');
  }
  if (!report.issues.length && !report.error)
    lines.push(
      'All eligible attempts had the exact source receipt and trusted observer report, or remain inside an explicit wait window.',
      ''
    );
  return `${lines.join('\n')}\n`;
}

export function writeReconciliationReport(report, { runId, reportDir = join(REPO_ROOT, '.ci-reports') } = {}) {
  if (!validId(runId)) throw new Error('Provide a numeric reconciliation run ID.');
  mkdirSync(reportDir, { recursive: true });
  const jsonPath = join(reportDir, `ci-reconciliation-${runId}.json`);
  const markdownPath = join(reportDir, `ci-reconciliation-${runId}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  writeFileSync(markdownPath, renderReconciliationMarkdown(report), { encoding: 'utf8', mode: 0o600 });
  return { jsonPath, markdownPath };
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if ((flag !== '--repo' && flag !== '--run-id') || !value || value.startsWith('--')) {
      throw new Error('Usage: node scripts/ci-reconcile.mjs --repo <owner/repo> --run-id <numeric-id>');
    }
    if (flag === '--repo') args.repo = value;
    else args.runId = value;
    index += 1;
  }
  if (!REPOSITORY_PATTERN.test(args.repo ?? '') || !validId(args.runId)) {
    throw new Error('Usage: node scripts/ci-reconcile.mjs --repo <owner/repo> --run-id <numeric-id>');
  }
  return args;
}

/** This workflow run's own identity from the default Actions environment, or null outside a matching run. */
export function reconcilerFromEnvironment(runId, env = process.env) {
  const attempt = attemptNumber(env.GITHUB_RUN_ATTEMPT);
  if (env.GITHUB_RUN_ID !== runId || !attempt || !SHA_PATTERN.test(env.GITHUB_SHA ?? '')) return null;
  return { runId, attempt, headSha: env.GITHUB_SHA.toLowerCase() };
}

/** The commit this process actually runs from, or null when git cannot say. */
function readExecutedSha(run) {
  try {
    const result = run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: REPO_ROOT, timeout: 60_000 });
    return result.status === 0 && SHA_PATTERN.test(result.stdout) ? result.stdout.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Reader for one uploaded reconciliation report. The bytes are data: they are downloaded into a fresh temporary
 * directory, only the one expected regular file is read, within the report limit, and the directory is removed.
 */
function priorReportReader({ repo, run }) {
  return ({ runId, artifactName }) => {
    const directory = mkdtempSync(join(tmpdir(), 'ci-reconcile-report-'));
    try {
      const result = run('gh', ['run', 'download', runId, '--repo', repo, '--name', artifactName, '--dir', directory], {
        cwd: REPO_ROOT,
        timeout: 120_000,
      });
      if (result.status !== 0) throw new Error(`Could not download ${artifactName}.`);
      const path = join(directory, `ci-reconciliation-${runId}.json`);
      const file = lstatSync(path);
      if (!file.isFile() || file.size > RECONCILE_WINDOW_LIMITS.reportBytes) {
        throw new Error(`${artifactName} does not hold a bounded report file.`);
      }
      return readFileSync(path, 'utf8');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

/** The command-line entry. Everything after `log` overrides a `reconcileCiEvidence` input in tests. */
export function runReconciliationCli(
  argv = process.argv.slice(2),
  { env = process.env, run = runCommand, reportDir, log = console, ...overrides } = {}
) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    log.error(error.message);
    return 2;
  }
  let report;
  try {
    const reconciler = reconcilerFromEnvironment(args.runId, env);
    const executedSha = readExecutedSha(run);
    report = reconcileCiEvidence({
      repo: args.repo,
      run,
      reconciler,
      executedSha,
      // The dispatched main checkout is the tip to qualify; any other checkout says nothing about the tip.
      currentTipSha: env.GITHUB_REF === 'refs/heads/main' && reconciler?.headSha === executedSha ? executedSha : null,
      readPriorReport: priorReportReader({ repo: args.repo, run }),
      ...overrides,
    });
  } catch (error) {
    report = finalizeReport({
      schemaVersion: 1,
      checkedAt: new Date().toISOString(),
      repository: args.repo,
      rolloutSha: null,
      lookbackSince: null,
      scannedSourceRuns: 0,
      checkedFailureAttempts: 0,
      skippedPreRolloutRuns: 0,
      unexecutedAttempts: [],
      deferred: [],
      issues: [],
      incomplete: false,
      complete: false,
      status: 'error',
      error: redactEvidence(error instanceof Error ? error.message : String(error)).slice(0, 1000),
    });
  }
  const paths = writeReconciliationReport(report, { runId: args.runId, reportDir });
  log.log(
    `CI evidence reconciliation: ${report.status} (${report.issues.length} finding(s)); report: ${paths.markdownPath}`
  );
  if (report.error) log.error(report.error);
  return report.status === 'pass' ? 0 : 1;
}

if (isEntryPoint(import.meta.url)) process.exitCode = runReconciliationCli();
