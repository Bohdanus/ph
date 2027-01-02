#!/usr/bin/env node
/**
 * CI Issue Detection - Post-Push Analysis
 *
 * This script analyzes GitHub Actions CI failures to:
 * 1. Identify which commit in a multi-commit push introduced the failure
 * 2. Run targeted bisect between the commit before the push and the push HEAD
 * 3. Generate a detailed root cause analysis report
 *
 * Usage:
 *   node scripts/ci-issue-detect.mjs analyze --run-id <run-id> --repo <owner/repo>
 *   node scripts/ci-issue-detect.mjs analyze-push --sha <sha> --repo <owner/repo>
 *   node scripts/ci-issue-detect.mjs report <run-id>
 *
 * A reproduction session (only with --test-script) has one deadline: see MAX_BISECT_SESSION_MS.
 */

import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  chmodSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { join, resolve, dirname, relative, sep, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { isEntryPoint } from './lib/entrypoint.mjs';
import { redactEvidence } from './lib/evidence-redaction.mjs';
import { namedFailures } from './lib/ci-failure-signatures.mjs';
import {
  assertBisectRange,
  BISECT_ABORT_MIN_EXIT_CODE,
  BISECT_INFRASTRUCTURE_EXIT_CODES,
  BISECT_SKIP_EXIT_CODE,
  parseFirstBadCommit,
  runCommand,
} from './ci-bisect.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const REPORT_DIR = join(REPO_ROOT, '.ci-reports');

export const GH_AUTH_HINT = 'gh is not authenticated: set GH_TOKEN (or GITHUB_TOKEN) or run `gh auth login`';

const GH_AUTH_FAILURE =
  /gh auth login|GH_TOKEN|GITHUB_TOKEN|not logged in|authentication required|requires authentication|bad credentials|HTTP 401/i;
const GH_TRANSIENT_FAILURE =
  /HTTP (?:5\d\d|429)|rate limit|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|connection (?:reset|refused)|temporar|TLS handshake/i;
const MAX_CAPTURED_JOB_LOG_BYTES = 8 * 1024 * 1024;
const MAX_GITHUB_API_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_FAILURE_EVIDENCE_CHARS = 4_000;
const MAX_FAILED_JOB_LOGS = 20;
const MAX_CANCELLED_JOB_LOGS = 8;
const MAX_JOB_PAGES = 100;
const JOB_PAGE_SIZE = 100;
const MAX_COMMIT_GRAPH_ROWS = 64;
const MAX_PUSH_RANGE_COMMITS = 128;
const MAX_PUSH_BOUNDARY_RECEIPT_BYTES = 16 * 1024;
const MAX_COMMIT_GRAPH_BYTES = 512 * 1024;
const MAX_REPRODUCTION_OUTPUT_BYTES = 1024 * 1024;
const MAX_REPORT_BYTES = 1024 * 1024;
const LOCKFILE = 'package-lock.json';

/**
 * One explicit reproduction session - range checks, setup, both endpoints, `git bisect` and cleanup - ends within its
 * budget: 40 minutes unless `--budget-minutes` says otherwise, never more than 60. The default leaves a 60-minute job
 * room for the report. A tenth of the budget, at most one minute, is held back for cleanup.
 */
export const MAX_BISECT_SESSION_MS = 60 * 60 * 1000;
export const DEFAULT_BISECT_SESSION_MS = 40 * 60 * 1000;
const MAX_CLEANUP_GRACE_MS = 60 * 1000;
/** No single Git step gets longer than this, however much of the session is left. */
const MAX_GIT_STEP_MS = 5 * 60 * 1000;
/** The steps that run the operator's command, which may start processes of its own. */
const REPRODUCTION_PHASES = ['bad endpoint', 'good endpoint', 'bisect run'];
// Run in a child process, so that removing the clone can be given up on like any other step.
const REMOVE_SCRIPT = "require('node:fs').rmSync(process.argv[1], { recursive: true, force: true })";
const ANSI_ESCAPE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
// `gh run view --log` renders ESC bytes as the visible two-character sequence `^[`.
const VISIBLE_ANSI_ESCAPE = /\^\[\[[0-?]*[ -/]*[@-~]/g;
const PRIMARY_FAILURE_EVIDENCE_LINE =
  /##\[error\](?!\s*Process completed with exit code)|::error\b|\bFAIL\s+\S+|\bFailed Tests?\s+\d+|\bTest Files?\s+\d+\s+failed|\bTests?\s+\d+\s+failed/i;
const GENERIC_FAILURE_COMPLETION_LINE = /##\[error\]\s*Process completed with exit code \d+/i;
const FAILURE_EVIDENCE_LINE =
  /##\[error\]|::error\b|\bFAIL(?:ED)?\b|AssertionError|(?:Type|Range|Reference|Syntax)Error:|TimeoutError|Error:\s|Test Files?\s+.*\bfailed\b|\bTests?\s+.*\bfailed\b|INCOMPLETE COVERAGE|Missing E2E shard report|Process completed with exit code/i;
/** Extract a small, redacted diagnostic excerpt from a failed job's raw Actions log. */
export function extractFailureEvidence(logText, { maxChars = MAX_FAILURE_EVIDENCE_CHARS } = {}) {
  const lines = String(logText ?? '')
    .replace(ANSI_ESCAPE, '')
    .replace(VISIBLE_ANSI_ESCAPE, '')
    .split(/\r?\n/);
  const primaryMatches = [];
  const fallbackMatches = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (PRIMARY_FAILURE_EVIDENCE_LINE.test(lines[index])) primaryMatches.push(index);
    else if (FAILURE_EVIDENCE_LINE.test(lines[index])) fallbackMatches.push(index);
  }

  const matchedLines = primaryMatches.length || fallbackMatches.length;
  const strategy = primaryMatches.length
    ? 'failure-markers'
    : fallbackMatches.length
      ? 'context-fallback'
      : 'tail-fallback';
  const selected = new Set();
  const selectedMatches = primaryMatches.length ? primaryMatches : fallbackMatches;
  if (selectedMatches.length) {
    for (const index of selectedMatches) {
      for (let offset = Math.max(0, index - 1); offset <= Math.min(lines.length - 1, index + 1); offset += 1) {
        if (primaryMatches.length && GENERIC_FAILURE_COMPLETION_LINE.test(lines[offset])) continue;
        if (lines[offset].trim()) selected.add(offset);
      }
    }
  } else {
    // Some tools return only a failed exit code and no recognizable error marker. Preserve a
    // short tail, and mark it as a fallback so it is not mistaken for a diagnosed failure.
    const nonEmpty = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.trim());
    for (const { index } of nonEmpty.slice(-40)) selected.add(index);
  }

  let excerpt = redactEvidence(
    [...selected]
      .sort((a, b) => a - b)
      .map((index) => lines[index])
      .join('\n')
  );
  const truncated = excerpt.length > maxChars;
  if (truncated) {
    const marker = '[earlier evidence omitted]\n';
    excerpt = marker.slice(0, maxChars) + excerpt.slice(-Math.max(0, maxChars - marker.length));
  }
  const signatures = namedFailures(logText);
  return { excerpt, matchedLines, truncated, strategy, ...signatures };
}

/** Block the thread for `ms`; the scripts are synchronous throughout, so a timer would not help. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Call the GitHub REST API through `gh api` and return the parsed JSON.
 *
 * Transient failures (network errors, HTTP 5xx or 429, rate limits, timeouts) are retried up
 * to `attempts` times with doubling backoff. Authentication failures, a missing `gh`, an empty
 * response and unparseable output fail at once with a message that says what to do. `run` and
 * `sleep` are injectable so the policy can be tested without a network.
 */
export function runGhApi(
  endpoint,
  repo,
  { run = runCommand, sleep = sleepSync, attempts = 3, baseDelayMs = 1000, timeout = 60000 } = {}
) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let result;
    try {
      result = run('gh', ['api', endpoint], {
        timeout,
        maxBuffer: MAX_GITHUB_API_RESPONSE_BYTES,
        env: { GH_REPO: repo },
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (/ENOENT/.test(detail)) {
        throw new Error('gh CLI not found on PATH; install it from https://cli.github.com and authenticate it');
      }
      if (/ENOBUFS|maxBuffer|buffer length exceeded/i.test(detail)) {
        throw new Error(
          `gh api ${endpoint} exceeded the ${MAX_GITHUB_API_RESPONSE_BYTES}-byte output cap; deterministic overflow was not retried`
        );
      }
      lastError = new Error(`gh api ${endpoint} failed: ${detail}`);
      if (!GH_TRANSIENT_FAILURE.test(detail)) throw lastError;
      if (attempt < attempts) sleep(baseDelayMs * 2 ** (attempt - 1));
      continue;
    }

    if (result.status !== 0) {
      const detail = `${result.stderr}\n${result.stdout}`;
      if (GH_AUTH_FAILURE.test(detail)) {
        throw new Error(`${GH_AUTH_HINT} (gh api ${endpoint}: ${result.stderr || result.stdout})`);
      }
      lastError = new Error(`gh api ${endpoint} failed (exit ${result.status}): ${result.stderr || result.stdout}`);
      if (!GH_TRANSIENT_FAILURE.test(detail)) throw lastError;
      if (attempt < attempts) sleep(baseDelayMs * 2 ** (attempt - 1));
      continue;
    }

    if (!result.stdout) {
      throw new Error(`gh api ${endpoint} returned no output; ${GH_AUTH_HINT}, or check the endpoint and repo`);
    }
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new Error(`gh api ${endpoint} returned output that is not JSON: ${result.stdout.slice(0, 200)}`);
    }
  }
  throw new Error(`${lastError.message} (gave up after ${attempts} attempts)`);
}

function ensureReportDir(dir = REPORT_DIR) {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function atomicWriteText(path, content) {
  const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporaryPath, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(temporaryPath, path);
}

function reportPaths(runId, reportDir = REPORT_DIR) {
  return {
    jsonPath: join(reportDir, `ci-analysis-${runId}.json`),
    markdownPath: join(reportDir, `ci-analysis-${runId}.md`),
  };
}

function reportPairMatches(runId, headSha, runAttempt, reportDir = REPORT_DIR) {
  const paths = reportPaths(runId, reportDir);
  try {
    const jsonStat = statSync(paths.jsonPath);
    const markdownStat = statSync(paths.markdownPath);
    if (
      jsonStat.size === 0 ||
      jsonStat.size > MAX_REPORT_BYTES ||
      markdownStat.size === 0 ||
      markdownStat.size > MAX_REPORT_BYTES
    ) {
      return null;
    }
    const report = JSON.parse(readFileSync(paths.jsonPath, 'utf8'));
    const analysis = report?.analysis;
    const run = analysis?.run;
    if (
      String(run?.id) !== String(runId) ||
      typeof run?.head_sha !== 'string' ||
      run.head_sha.toLowerCase() !== headSha.toLowerCase() ||
      Number(run?.run_attempt) !== runAttempt
    ) {
      return null;
    }
    const markdown = readFileSync(paths.markdownPath, 'utf8');
    const lines = new Set(markdown.split(/\r?\n/));
    const hasDetailedIdentity =
      lines.has(`- **Run ID**: ${runId}`) &&
      lines.has(`- **Run attempt**: ${runAttempt}`) &&
      lines.has(`- **Head SHA**: ${headSha}`);
    if (hasDetailedIdentity) return 'detailed-report-verified';

    const failedStages = new Set([
      'checkout',
      'setup-node',
      'npm-ci',
      'analysis',
      'report-validation',
      'unknown',
      'cancelled',
    ]);
    const hasReceiptIdentity =
      analysis.status === 'diagnosis-unavailable' &&
      failedStages.has(analysis.failedStage) &&
      lines.has(`- Run ID: ${runId}`) &&
      lines.has(`- Run attempt: ${runAttempt}`) &&
      lines.has(`- Event head SHA: ${headSha}`) &&
      lines.has(`- Failed stage: ${analysis.failedStage}`);
    return hasReceiptIdentity ? 'fallback-receipt-verified' : null;
  } catch {
    return null;
  }
}

/** Ensure an exact run/attempt report exists; replace incomplete output with a small verified receipt. */
export function ensureReportReceipt({
  runId,
  headSha,
  runAttempt,
  checkoutOutcome = 'unknown',
  setupOutcome = 'unknown',
  installOutcome = 'unknown',
  analysisOutcome = 'unknown',
  reportDir = REPORT_DIR,
} = {}) {
  assertSafeId(String(runId ?? ''), /^\d{1,20}$/, '--run-id');
  assertSafeId(String(headSha ?? ''), /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i, '--head-sha');
  if (!Number.isSafeInteger(Number(runAttempt)) || Number(runAttempt) < 1) {
    throw new Error('--attempt must be a positive integer');
  }
  const normalizedRunId = String(runId);
  const normalizedHeadSha = String(headSha).toLowerCase();
  const normalizedAttempt = Number(runAttempt);
  ensureReportDir(reportDir);
  const paths = reportPaths(normalizedRunId, reportDir);
  const stages = ['checkout', 'setup-node', 'npm-ci', 'analysis'];
  const outcomes = [checkoutOutcome, setupOutcome, installOutcome, analysisOutcome].map((value) =>
    String(value).toLowerCase()
  );
  const failureIndex = outcomes.findIndex((value) => value === 'failure');
  const failedStage =
    failureIndex >= 0
      ? stages[failureIndex]
      : outcomes.includes('cancelled')
        ? 'cancelled'
        : outcomes.every((value) => value === 'success')
          ? 'report-validation'
          : 'unknown';
  const verifiedStatus = reportPairMatches(normalizedRunId, normalizedHeadSha, normalizedAttempt, reportDir);
  if (verifiedStatus === 'detailed-report-verified') return { status: verifiedStatus, ...paths };
  if (verifiedStatus === 'fallback-receipt-verified') {
    const existing = JSON.parse(readFileSync(paths.jsonPath, 'utf8'));
    if (existing.analysis.failedStage === failedStage) {
      return { status: verifiedStatus, ...paths, failedStage };
    }
  }
  const receipt = {
    generatedAt: new Date().toISOString(),
    analysis: {
      status: 'diagnosis-unavailable',
      run: { id: normalizedRunId, head_sha: normalizedHeadSha, run_attempt: normalizedAttempt },
      failedStage,
      reason: 'Detailed analysis did not produce a matching, readable report pair.',
    },
  };
  const markdown = [
    '# CI Failure Analysis Receipt',
    '',
    `- Run ID: ${normalizedRunId}`,
    `- Run attempt: ${normalizedAttempt}`,
    `- Event head SHA: ${normalizedHeadSha}`,
    `- Failed stage: ${failedStage}`,
    '- Diagnosis: unavailable; detailed analysis output was missing or failed read-back validation.',
    '',
  ].join('\n');
  const json = JSON.stringify(receipt, null, 2);
  if (Buffer.byteLength(json) > 4_096 || Buffer.byteLength(markdown) > 4_096) {
    throw new Error('The fallback CI receipt exceeded its 4 KiB bound');
  }
  atomicWriteText(paths.jsonPath, json);
  atomicWriteText(paths.markdownPath, markdown);

  const written = JSON.parse(readFileSync(paths.jsonPath, 'utf8'));
  const writtenRun = written?.analysis?.run;
  const writtenMarkdown = readFileSync(paths.markdownPath, 'utf8');
  const receiptLines = new Set(writtenMarkdown.split(/\r?\n/));
  if (
    String(writtenRun?.id) !== normalizedRunId ||
    writtenRun?.head_sha !== normalizedHeadSha ||
    writtenRun?.run_attempt !== normalizedAttempt ||
    written?.analysis?.status !== 'diagnosis-unavailable' ||
    written?.analysis?.failedStage !== failedStage ||
    !receiptLines.has(`- Run ID: ${normalizedRunId}`) ||
    !receiptLines.has(`- Run attempt: ${normalizedAttempt}`) ||
    !receiptLines.has(`- Event head SHA: ${normalizedHeadSha}`) ||
    !receiptLines.has(`- Failed stage: ${failedStage}`)
  ) {
    throw new Error('The fallback CI receipt did not pass read-back verification');
  }
  return { status: 'fallback-receipt-verified', ...paths, failedStage };
}

/**
 * Every job of the run attempt, or an error when the pages do not describe one consistent list.
 *
 * `id`, `run_id` and `total_count` are required fields of GitHub's jobs response, `run_attempt` is
 * optional. A job missing from the list would silently drop its evidence, so a repeated ID, a total
 * that moves, or a count that differs from it fails the analysis before any log is requested.
 * Messages carry only validated integers, never raw response text.
 */
function getRunJobs(runId, repo, { attempt: runAttempt, active = false, ...options } = {}) {
  const reject = (reason) => {
    throw new Error(
      `GitHub Actions job inventory ${active ? 'unavailable while the run is active' : 'rejected'}: ${reason}`
    );
  };
  const jobs = [];
  const seenIds = new Set();
  let totalCount = null;
  const endpoint = runAttempt
    ? `/repos/${repo}/actions/runs/${runId}/attempts/${runAttempt}/jobs`
    : `/repos/${repo}/actions/runs/${runId}/jobs`;
  for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
    const result = runGhApi(`${endpoint}?per_page=${JOB_PAGE_SIZE}&page=${page}`, repo, options);
    if (!Array.isArray(result.jobs))
      throw new Error(`GitHub Actions jobs response for page ${page} is missing the jobs array`);
    const pageJobs = result.jobs;
    if (pageJobs.length > JOB_PAGE_SIZE) reject(`page ${page} exceeds the requested ${JOB_PAGE_SIZE} jobs`);
    const pageTotal = result.total_count;
    if (!Number.isSafeInteger(pageTotal) || pageTotal < 0) reject(`page ${page} has no valid total_count`);
    if (totalCount !== null && pageTotal !== totalCount) {
      reject(`total_count changed from ${totalCount} to ${pageTotal} on page ${page}`);
    }
    totalCount = pageTotal;
    for (const job of pageJobs) {
      if (!Number.isSafeInteger(job?.id) || job.id < 1) reject(`page ${page} has a job without a valid ID`);
      if (seenIds.has(job.id)) reject(`page ${page} repeats job ID ${job.id}`);
      if (!Number.isSafeInteger(job.run_id) || job.run_id < 1) reject(`job ${job.id} has no valid run ID`);
      if (String(job.run_id) !== runId) reject(`job ${job.id} belongs to a different run`);
      if (job.run_attempt !== undefined) {
        if (!Number.isSafeInteger(job.run_attempt) || job.run_attempt < 1) {
          reject(`job ${job.id} has no valid run attempt`);
        }
        if (runAttempt && job.run_attempt !== runAttempt) reject(`job ${job.id} belongs to a different run attempt`);
      }
      seenIds.add(job.id);
      jobs.push(job);
    }
    if (jobs.length > totalCount) reject(`received ${jobs.length} jobs but total_count is ${totalCount}`);
    if (jobs.length === totalCount && (pageJobs.length < JOB_PAGE_SIZE || page === MAX_JOB_PAGES)) {
      return { ...result, jobs };
    }
    if (pageJobs.length === 0) reject(`received ${jobs.length} of ${totalCount} jobs; page ${page} was empty`);
  }
  reject(`pagination cap reached after ${MAX_JOB_PAGES} pages with ${jobs.length} of ${totalCount} jobs`);
}

function getRunArtifacts(runId, repo, options = {}) {
  const artifacts = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
    const result = runGhApi(`/repos/${repo}/actions/runs/${runId}/artifacts?per_page=100&page=${page}`, repo, options);
    if (!Array.isArray(result.artifacts)) {
      throw new Error(`GitHub Actions artifacts response for page ${page} is missing the artifacts array`);
    }
    const pageArtifacts = result.artifacts;
    artifacts.push(...pageArtifacts);
    const totalCount = Number.isSafeInteger(result.total_count) ? result.total_count : null;
    if (pageArtifacts.length < 100 && (totalCount === null || artifacts.length >= totalCount)) return artifacts;
    if (pageArtifacts.length === 0) {
      throw new Error(`GitHub Actions returned ${artifacts.length} of ${totalCount} artifacts; page ${page} was empty`);
    }
  }
  throw new Error(`GitHub Actions returned ${MAX_JOB_PAGES * 100} or more artifacts; pagination cap reached`);
}

/**
 * Look for this job's Playwright report among the run's artifacts. A match is the only artifact with the exact name,
 * recorded by GitHub for this run, commit and branch, neither expired nor empty. The attempt is told apart by the
 * name alone, because an artifact does not record it. A candidate that fails a check is `unavailable`, with the
 * reason; `no-match` means no artifact has the name.
 */
function relatedPlaywrightArtifact(job, runDetails, repo, artifacts) {
  const match = /^e2e\s*\(\s*(linux|windows|macos)\s*,[^,]+,\s*(\d+)/i.exec(job.name);
  if (!match) return { lookup: 'no-match' };
  const runId = runDetails.id;
  const expectedName = `playwright-report-${match[1].toLowerCase()}-shard-${match[2]}-${runId}-attempt-${runDetails.run_attempt}`;
  const named = artifacts.filter((candidate) => candidate?.name === expectedName);
  if (named.length === 0) return { lookup: 'no-match' };

  const refuse = (problem) => ({ lookup: 'unavailable', reason: `${expectedName}: ${problem}` });
  if (named.length > 1) return refuse(`${named.length} artifacts have this name, so none was chosen`);
  const [artifact] = named;
  if (!Number.isSafeInteger(artifact.id) || artifact.id < 1) return refuse('the artifact has no valid ID');
  const headSha = runDetails.head_sha.toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(headSha) || !runDetails.head_branch) {
    return refuse('the run reports no commit and branch to check it against');
  }
  const source = artifact.workflow_run;
  if (
    String(source?.id) !== runId ||
    String(source.head_sha).toLowerCase() !== headSha ||
    source.head_branch !== runDetails.head_branch
  ) {
    return refuse('the artifact is not recorded for this run, commit and branch');
  }
  if (typeof artifact.expired !== 'boolean' || !Number.isSafeInteger(artifact.size_in_bytes)) {
    return refuse('the artifact has no readable expiry and size');
  }
  if (artifact.expired) return refuse('the artifact has expired');
  if (artifact.size_in_bytes <= 0) return refuse('the artifact is empty');
  return {
    lookup: 'matched',
    artifact: {
      id: artifact.id,
      name: artifact.name,
      size_in_bytes: artifact.size_in_bytes,
      expired: artifact.expired,
      url: `https://github.com/${repo}/actions/runs/${runId}/artifacts/${artifact.id}`,
    },
  };
}

function captureJobEvidence(
  repo,
  jobId,
  { run = runCommand, sleep = sleepSync, attempts = 3, baseDelayMs = 1000 } = {}
) {
  assertSafeRepo(repo);
  assertSafeId(String(jobId), /^\d{1,20}$/, '--job-id');
  const endpoint = `/repos/${repo}/actions/jobs/${jobId}/logs`;
  let lastFailure = 'unknown log retrieval error';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      // The job-scoped REST endpoint makes completed job logs available before the whole
      // workflow run finishes. The job ID came from the exact run-attempt jobs endpoint.
      const result = run('gh', ['api', '--allow-escape-sequences', endpoint], {
        timeout: 30_000,
        maxBuffer: MAX_CAPTURED_JOB_LOG_BYTES,
        env: { GH_REPO: repo },
      });
      if (result.status === 0)
        return { status: 'captured', attempts: attempt, ...extractFailureEvidence(result.stdout) };

      const detail = result.stderr || result.stdout || `gh exited ${result.status}`;
      lastFailure = redactEvidence(detail).slice(0, 500);
      if (GH_AUTH_FAILURE.test(detail) || !GH_TRANSIENT_FAILURE.test(detail)) {
        return { status: 'unavailable', attempts: attempt, reason: lastFailure };
      }
    } catch (error) {
      lastFailure = redactEvidence(error.message).slice(0, 500);
      if (/ENOENT/.test(error.message) || !GH_TRANSIENT_FAILURE.test(error.message)) {
        return { status: 'unavailable', attempts: attempt, reason: lastFailure };
      }
    }

    if (attempt < attempts) sleep(baseDelayMs * 2 ** (attempt - 1));
  }
  return { status: 'unavailable', attempts, reason: `${lastFailure} (gave up after ${attempts} attempts)` };
}

export function analyzeRun(
  runId,
  repo,
  { run = runCommand, sleep = sleepSync, runAttempt: eventAttempt, expectedHeadSha } = {}
) {
  runId = String(runId);
  assertSafeId(runId, /^\d{1,20}$/, '--run-id');
  assertSafeRepo(repo);
  if (
    eventAttempt !== undefined &&
    eventAttempt !== null &&
    (!Number.isSafeInteger(Number(eventAttempt)) || Number(eventAttempt) < 1)
  ) {
    throw new Error('--attempt must be a positive integer');
  }
  if (expectedHeadSha !== undefined && expectedHeadSha !== null) {
    assertSafeId(expectedHeadSha, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i, '--head-sha');
  }
  console.log(`Analyzing run ${runId} in ${repo}...`);

  const runEndpoint = eventAttempt
    ? `/repos/${repo}/actions/runs/${runId}/attempts/${eventAttempt}`
    : `/repos/${repo}/actions/runs/${runId}`;
  const rawRunDetails = runGhApi(runEndpoint, repo, { run });
  const runAttempt = eventAttempt ?? rawRunDetails.run_attempt;
  if (!Number.isSafeInteger(Number(runAttempt)) || Number(runAttempt) < 1) {
    throw new Error(`Workflow run ${runId} has no valid attempt number`);
  }
  if (rawRunDetails.run_attempt !== undefined && Number(rawRunDetails.run_attempt) !== Number(runAttempt)) {
    throw new Error(`Workflow run ${runId} returned an attempt different from the event`);
  }
  if (expectedHeadSha && rawRunDetails.head_sha?.toLowerCase() !== expectedHeadSha.toLowerCase()) {
    throw new Error(`Workflow run ${runId} attempt ${runAttempt} returned a head SHA different from the event`);
  }
  const runDetails = {
    id: String(runId),
    workflow_id: rawRunDetails.workflow_id ?? null,
    run_attempt: Number(runAttempt),
    display_title: String(rawRunDetails.display_title ?? ''),
    conclusion: String(rawRunDetails.conclusion ?? ''),
    head_sha: String(rawRunDetails.head_sha ?? ''),
    event: String(rawRunDetails.event ?? ''),
    created_at: String(rawRunDetails.created_at ?? ''),
    html_url: String(rawRunDetails.html_url ?? ''),
    head_branch: String(rawRunDetails.head_branch ?? ''),
    repository_full_name: String(rawRunDetails.repository?.full_name ?? ''),
    head_repository_full_name: String(rawRunDetails.head_repository?.full_name ?? ''),
  };
  const active = typeof rawRunDetails.status === 'string' && rawRunDetails.status !== 'completed';
  const jobs = getRunJobs(runId, repo, { run, attempt: Number(runAttempt), active, sleep });

  const nonSuccessJobs = jobs.jobs.filter((job) =>
    ['failure', 'timed_out', 'cancelled', 'startup_failure', 'action_required'].includes(job.conclusion)
  );
  const failureEvidenceJobIds = nonSuccessJobs
    .filter((job) => ['failure', 'timed_out'].includes(job.conclusion))
    .slice(0, MAX_FAILED_JOB_LOGS)
    .map((job) => job.id);
  // Started cancelled jobs can contain useful output even when cancellation won before
  // GitHub marked a step as failed. Prefer explicit failed-step evidence within the cap.
  const cancelledEvidenceJobIds = nonSuccessJobs
    .filter((job) => job.conclusion === 'cancelled' && Boolean(job.started_at))
    .sort((left, right) => {
      const leftHasFailedStep = (left.steps || []).some((step) => ['failure', 'timed_out'].includes(step.conclusion));
      const rightHasFailedStep = (right.steps || []).some((step) => ['failure', 'timed_out'].includes(step.conclusion));
      return Number(rightHasFailedStep) - Number(leftHasFailedStep);
    })
    .slice(0, MAX_CANCELLED_JOB_LOGS)
    .map((job) => job.id);
  const evidenceJobIds = new Set([...failureEvidenceJobIds, ...cancelledEvidenceJobIds]);

  console.log(`Run: ${runDetails.display_title} (${runDetails.conclusion})`);
  console.log(`Head SHA: ${runDetails.head_sha}`);
  console.log(`Event: ${runDetails.event}`);
  console.log(`Jobs: ${jobs.jobs.length} total, ${nonSuccessJobs.length} non-success`);

  const nonSuccessJobDetails = [];
  for (const job of nonSuccessJobs) {
    console.log(`\n--- Non-success Job: ${job.name} (${job.conclusion}) ---`);
    console.log(`  Started: ${job.started_at}`);
    console.log(`  Completed: ${job.completed_at}`);

    const steps = job.steps || [];
    const unsuccessfulSteps = steps.filter((step) => ['failure', 'timed_out'].includes(step.conclusion));
    for (const step of unsuccessfulSteps) {
      console.log(`  Unsuccessful Step: ${step.name} (${step.number})`);
    }

    let evidence;
    if (evidenceJobIds.has(job.id)) {
      evidence = captureJobEvidence(repo, job.id, { run, sleep });
    } else if (job.conclusion === 'cancelled') {
      evidence = {
        status: 'not-collected',
        reason: job.started_at
          ? `Log collection capped at ${MAX_CANCELLED_JOB_LOGS} started cancelled jobs`
          : 'Cancelled job has no recorded start time; no failure log requested',
      };
    } else if (['startup_failure', 'action_required'].includes(job.conclusion)) {
      evidence = { status: 'not-collected', reason: `Job concluded ${job.conclusion}; no failure log requested` };
    } else {
      evidence = {
        status: 'not-collected',
        reason: `Log collection capped at ${MAX_FAILED_JOB_LOGS} non-success jobs`,
      };
    }

    nonSuccessJobDetails.push({
      name: job.name,
      id: job.id,
      conclusion: job.conclusion,
      labels: job.labels ?? [],
      runner_name: job.runner_name ?? null,
      started_at: job.started_at,
      completed_at: job.completed_at,
      steps: unsuccessfulSteps.map((step) => ({ name: step.name, number: step.number, conclusion: step.conclusion })),
      failureEvidence: evidence,
    });
  }

  const tailFallbackE2EJobs = nonSuccessJobDetails.filter(
    (job) => job.name.startsWith('e2e (') && job.failureEvidence.strategy === 'tail-fallback'
  );
  if (tailFallbackE2EJobs.length > 0) {
    try {
      const artifacts = getRunArtifacts(runId, repo, { run, sleep });
      for (const job of tailFallbackE2EJobs) {
        const { lookup, reason, artifact } = relatedPlaywrightArtifact(job, runDetails, repo, artifacts);
        job.failureEvidence.artifactLookup = lookup;
        if (reason) job.failureEvidence.artifactLookupReason = reason;
        if (artifact) job.failureEvidence.relatedArtifacts = [artifact];
      }
    } catch (error) {
      for (const job of tailFallbackE2EJobs) {
        job.failureEvidence.artifactLookup = 'unavailable';
        job.failureEvidence.artifactLookupReason = redactEvidence(error.message).slice(0, 500);
      }
    }
  }

  return {
    run: runDetails,
    jobs: jobs.jobs,
    nonSuccessJobs: nonSuccessJobDetails,
  };
}

/**
 * The commits `beforeSha..afterSha`, oldest first.
 *
 * Throws instead of returning an empty list when either end is not a commit in this
 * checkout (a shallow clone is the usual cause), when `beforeSha` is not an ancestor of
 * `afterSha`, or when the range holds nothing, so a bad range is never mistaken for a push
 * that simply had no commits.
 */
export function getCommitRange(beforeSha, afterSha, { cwd = REPO_ROOT } = {}) {
  return getCommitRangeMetadata(beforeSha, afterSha, { cwd }).map((commit) => commit.sha);
}

function parseCommitRecords(text, maxRows) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .filter(Boolean);
  if (lines.length > maxRows) throw new Error(`Commit metadata exceeds the ${maxRows}-commit safety cap`);
  return lines.map((line) => {
    const [sha, ...parents] = line.trim().split(/\s+/);
    if (
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha) ||
      parents.some((parent) => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(parent))
    ) {
      throw new Error('Git returned malformed commit metadata');
    }
    if (parents.length > 64) throw new Error('Git returned a commit with more than 64 parents');
    return { sha: sha.toLowerCase(), parents: parents.map((parent) => parent.toLowerCase()) };
  });
}

/** Read a bounded commit range from the trusted local checkout; never request full commit bodies. */
export function getCommitRangeMetadata(
  beforeSha,
  afterSha,
  { cwd = REPO_ROOT, run = runCommand, rangeRun = runCommand } = {}
) {
  const range = assertBisectRange(beforeSha, afterSha, { cwd, run: rangeRun });
  const result = run(
    'git',
    [
      'rev-list',
      '--reverse',
      '--parents',
      '--max-count',
      String(MAX_PUSH_RANGE_COMMITS + 1),
      `${range.good}..${range.bad}`,
    ],
    { cwd, maxBuffer: MAX_COMMIT_GRAPH_BYTES }
  );
  if (result.status !== 0) {
    throw new Error(`git rev-list ${range.good}..${range.bad} failed (exit ${result.status}): ${result.stderr}`);
  }
  const records = parseCommitRecords(result.stdout, MAX_PUSH_RANGE_COMMITS + 1);
  if (records.length > MAX_PUSH_RANGE_COMMITS) {
    throw new Error(`The supplied commit range exceeds the ${MAX_PUSH_RANGE_COMMITS}-commit attribution cap`);
  }
  const commits = records.map((record) => record.sha);
  if (commits.length === 0) throw new Error(`No commits between ${range.good} and ${range.bad}`);
  return records;
}

/** Read only commit IDs and parents from a commit already reachable from the checked-out main. */
export function getCommitHistory(headSha, { cwd = REPO_ROOT, run = runCommand } = {}) {
  if (typeof headSha !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(headSha)) {
    throw new Error('The run head SHA is not a full Git object ID');
  }
  const ancestor = run('git', ['merge-base', '--is-ancestor', headSha, 'HEAD'], { cwd });
  if (ancestor.status !== 0) {
    throw new Error(`Run head ${headSha} is not reachable from the trusted checkout (exit ${ancestor.status})`);
  }
  const result = run('git', ['rev-list', '--parents', '--max-count', String(MAX_COMMIT_GRAPH_ROWS + 1), headSha], {
    cwd,
    maxBuffer: MAX_COMMIT_GRAPH_BYTES,
  });
  if (result.status !== 0)
    throw new Error(`git rev-list for ${headSha} failed (exit ${result.status}): ${result.stderr}`);
  const rows = String(result.stdout ?? '')
    .split(/\r?\n/)
    .filter(Boolean);
  const truncated = rows.length > MAX_COMMIT_GRAPH_ROWS;
  const commits = parseCommitRecords(rows.slice(0, MAX_COMMIT_GRAPH_ROWS).join('\n'), MAX_COMMIT_GRAPH_ROWS);
  if (commits.length === 0 || commits[0].sha !== headSha.toLowerCase()) {
    throw new Error(`The trusted checkout did not return commit metadata for ${headSha}`);
  }
  return { status: truncated ? 'truncated' : 'complete', commits };
}

export function readPushBoundaryReceipt(filePath, { runnerTemp = process.env.RUNNER_TEMP } = {}) {
  const unavailable = (reason) => ({ status: 'unavailable', receipt: null, reason });
  if (typeof filePath !== 'string' || filePath.length === 0) {
    return unavailable('No source-run push boundary receipt path was provided.');
  }
  if (typeof runnerTemp !== 'string' || runnerTemp.length === 0) {
    return unavailable('The runner temporary directory was unavailable for receipt validation.');
  }

  const resolvedRunnerTemp = resolve(runnerTemp);
  const resolvedFile = resolve(filePath);
  if (!isPathWithin(resolvedRunnerTemp, resolvedFile)) {
    return unavailable('The boundary receipt path is outside the runner temporary directory.');
  }
  let realRunnerTemp;
  try {
    realRunnerTemp = realpathSync(runnerTemp);
  } catch {
    return unavailable('The runner temporary directory could not be verified.');
  }

  try {
    const realParent = realpathSync(dirname(resolvedFile));
    if (!isPathWithin(realRunnerTemp, realParent)) {
      return unavailable('The boundary receipt parent is outside the runner temporary directory.');
    }
    const info = lstatSync(resolvedFile);
    if (!info.isFile() || info.isSymbolicLink()) {
      return unavailable('The boundary receipt is not a regular file.');
    }
    if (info.size > MAX_PUSH_BOUNDARY_RECEIPT_BYTES) {
      return unavailable('The boundary receipt exceeded its size limit.');
    }
    const receipt = JSON.parse(readFileSync(resolvedFile, 'utf8'));
    return { status: 'loaded', receipt, reason: null };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return unavailable('No boundary receipt was downloaded from the exact source run attempt.');
    }
    return unavailable('The source-run boundary receipt could not be read as valid JSON.');
  }
}

export function verifyPushBoundaryReceipt(receipt, { repo, run: sourceRun } = {}) {
  const unavailable = (reason) => ({ status: 'unavailable', beforeSha: null, reason });
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return unavailable('The source-run boundary receipt was missing or malformed.');
  }
  if (!sourceRun || typeof repo !== 'string') {
    return unavailable('The exact source run identity was unavailable for receipt validation.');
  }
  if (
    sourceRun.event !== 'push' ||
    sourceRun.head_branch !== 'main' ||
    sourceRun.repository_full_name !== repo ||
    sourceRun.head_repository_full_name !== repo
  ) {
    return unavailable('The exact source run was not an in-repository push to main.');
  }

  const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
  const beforeSha = typeof receipt.before === 'string' ? receipt.before.toLowerCase() : '';
  const afterSha = typeof receipt.after === 'string' ? receipt.after.toLowerCase() : '';
  const sourceHeadSha = typeof sourceRun.head_sha === 'string' ? sourceRun.head_sha.toLowerCase() : '';
  const sourceRunAttempt = Number(sourceRun.run_attempt);
  if (
    receipt.schemaVersion !== 1 ||
    receipt.source !== 'github-push-event' ||
    receipt.repository !== repo ||
    receipt.event !== 'push' ||
    receipt.ref !== 'refs/heads/main' ||
    typeof receipt.runId !== 'string' ||
    receipt.runId !== String(sourceRun.id ?? '') ||
    !Number.isSafeInteger(receipt.runAttempt) ||
    receipt.runAttempt !== sourceRunAttempt ||
    !Number.isSafeInteger(sourceRunAttempt) ||
    sourceRunAttempt < 1 ||
    !shaPattern.test(beforeSha) ||
    !shaPattern.test(afterSha) ||
    !shaPattern.test(sourceHeadSha) ||
    beforeSha.length !== afterSha.length ||
    /^0+$/.test(beforeSha) ||
    beforeSha === afterSha ||
    afterSha !== sourceHeadSha
  ) {
    return unavailable('The boundary receipt did not match the repository, exact run attempt, or source SHA.');
  }

  // `before` is what the push event said. A receipt that also carries `attributionBase` says which earlier commit was
  // last tested in full, and the range starts there: never at an untested `before`.
  let rangeStart = beforeSha;
  if (Object.hasOwn(receipt, 'attributionBase')) {
    const base = receipt.attributionBase;
    if (base === null) {
      return unavailable('No earlier main run that passed in full is known, so the push range is not attributed.');
    }
    rangeStart = typeof base?.sha === 'string' ? base.sha.toLowerCase() : '';
    if (
      !shaPattern.test(rangeStart) ||
      rangeStart.length !== afterSha.length ||
      /^0+$/.test(rangeStart) ||
      rangeStart === afterSha ||
      !/^\d{1,20}$/.test(base.runId ?? '') ||
      !Number.isSafeInteger(base.runAttempt) ||
      base.runAttempt < 1
    ) {
      return unavailable('The attribution base in the boundary receipt was malformed.');
    }
  }

  return {
    status: 'verified',
    source: 'github-push-event-receipt',
    beforeSha: rangeStart,
    reason: null,
  };
}

export function analyzePush(
  sha,
  repo,
  { beforeSha = null, boundarySource = null, boundaryError = null, cwd = REPO_ROOT, run = runCommand } = {}
) {
  console.log(`Reading bounded commit metadata for ${sha} in ${repo}...`);
  let commitHistory;
  try {
    commitHistory = getCommitHistory(sha, { cwd, run });
  } catch (error) {
    return {
      headCommit: { sha: String(sha).toLowerCase(), parents: [] },
      commitsInPush: [],
      baseSha: null,
      afterSha: String(sha).toLowerCase(),
      rangeStatus: 'unknown',
      rangeError: 'The source commit is not available in the trusted checkout; no attribution was attempted.',
      commitHistory: { status: 'unavailable', reason: redactEvidence(error.message).slice(0, 300), commits: [] },
    };
  }
  const headCommit = commitHistory.commits[0];
  const unknown = {
    headCommit,
    commitsInPush: [],
    baseSha: null,
    afterSha: headCommit.sha,
    rangeStatus: 'unknown',
    rangeError:
      boundaryError ??
      'No authenticated push-before SHA was available; Git parent order is not used as a push boundary.',
    boundarySource: null,
    commitHistory,
  };
  if (!beforeSha) return unknown;

  try {
    const rangeCommits = getCommitRangeMetadata(beforeSha, sha, { cwd, run });
    return {
      ...unknown,
      commitsInPush: rangeCommits.map((commit) => commit.sha),
      baseSha: beforeSha.toLowerCase(),
      afterSha: headCommit.sha,
      rangeStatus:
        boundarySource === 'github-push-event-receipt' ? 'verified-push-boundary' : 'operator-supplied-boundaries',
      rangeError: null,
      boundarySource: boundarySource ?? 'operator-supplied',
      rangeCommits,
    };
  } catch (error) {
    return { ...unknown, rangeError: redactEvidence(error.message).slice(0, 500) };
  }
}

function isPathWithin(parent, candidate) {
  const relativePath = relative(parent, candidate);
  return (
    relativePath === '' || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath))
  );
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

/** Git's bisect runner marks an intermediate commit bad only for the selected failure signature. */
/**
 * The wrapper that decides what one reproduction run says about a commit, for bisect trials and both endpoints alike.
 * Only exit status 1 together with the literal signature is bad, and only a clean run without it is good. Exit 124,
 * 126 and 127 mean the test did not run, so they abort, as do 128 and above. Everything else gives no verdict (125):
 * another nonzero status is not evidence of the selected failure, whatever it printed.
 */
export function buildFailureSignatureBisectScript(testScript, expectedFailure) {
  if (typeof testScript !== 'string' || testScript.trim() === '' || testScript.length > 4_000) {
    throw new Error('A non-empty reproduction command of at most 4000 characters is required');
  }
  if (typeof expectedFailure !== 'string' || expectedFailure.trim() === '' || expectedFailure.length > 300) {
    throw new Error('A literal expected failure signature of 1-300 characters is required');
  }
  // `grep -F` reads each line of a pattern as an alternative, so a second line would widen the match.
  if (/[\r\n]/.test(expectedFailure)) throw new Error('The expected failure signature must be a single line');
  const command = shellQuote(testScript);
  const signature = shellQuote(expectedFailure);
  const infrastructure = BISECT_INFRASTRUCTURE_EXIT_CODES.map((code) => `[ "$status" -eq ${code} ]`).join(' || ');
  return `#!/bin/bash
set +e
output="$(bash -c ${command} 2>&1)"
status=$?
printf '%s\\n' "$output"
printf 'ci-issue-detect: reproduction exited %s\\n' "$status" >&2
if [ "$status" -eq ${BISECT_SKIP_EXIT_CODE} ] || [ "$status" -ge ${BISECT_ABORT_MIN_EXIT_CODE} ]; then exit "$status"; fi
if ${infrastructure}; then
  printf 'ci-issue-detect: infrastructure exit %s: no verdict; aborting\\n' "$status" >&2
  exit ${BISECT_ABORT_MIN_EXIT_CODE}
fi
if printf '%s' "$output" | grep -Fq -- ${signature}; then
  if [ "$status" -eq 1 ]; then exit 1; fi
  exit ${BISECT_SKIP_EXIT_CODE}
fi
if [ "$status" -eq 0 ]; then exit 0; fi
exit ${BISECT_SKIP_EXIT_CODE}
`;
}

/** A step the session had no time left for, or one that was killed at the end of its allowance. */
class SessionTimeout extends Error {
  constructor(phase, started) {
    super(
      started
        ? `The ${phase} step did not finish within its allowance and was killed.`
        : `The session budget was spent before the ${phase} step could start.`
    );
    this.phase = phase;
    this.started = started;
  }
}

/** A runner for one named step that may not outlast `deadline`. */
function deadlineRunner({ run, now, deadline }) {
  return (phase, cap = Infinity) =>
    (cmd, args, options = {}) => {
      const startedAt = now();
      const allowance = Math.floor(Math.min(deadline - startedAt, cap));
      if (allowance < 1) throw new SessionTimeout(phase, false);
      try {
        return run(cmd, args, { ...options, timeout: allowance, killSignal: 'SIGKILL' });
      } catch (error) {
        if (now() - startedAt >= allowance || /ETIMEDOUT$/.test(error.message)) throw new SessionTimeout(phase, true);
        throw error;
      }
    };
}

function runEndpointReproduction(revision, label, wrapper, bisectRoot, step) {
  const checkout = step(`${label} endpoint checkout`, MAX_GIT_STEP_MS)('git', ['checkout', '--detach', revision], {
    cwd: bisectRoot,
  });
  if (checkout.status !== 0) {
    return { status: 'unavailable', reason: `Could not check out the ${label} endpoint (exit ${checkout.status}).` };
  }
  // The very wrapper `git bisect run` uses, so an endpoint and a trial are never judged by different rules.
  const result = step(`${label} endpoint`)('bash', ['-c', wrapper], {
    cwd: bisectRoot,
    maxBuffer: MAX_REPRODUCTION_OUTPUT_BYTES,
  });
  const { status } = result;
  // The command's own status, as the wrapper reports it. Without that line the wrapper never ran.
  const exited = /^ci-issue-detect: reproduction exited (\d+)$/m.exec(result.stderr ?? '')?.[1];
  // An abort, a wrapper that did not start and a command that asked to skip (125) say nothing about the commit.
  const judged = [0, 1, BISECT_SKIP_EXIT_CODE].includes(status) && exited !== undefined;
  if (!judged || Number(exited) === BISECT_SKIP_EXIT_CODE) {
    const seen = exited === undefined ? '' : ` (the command exited ${exited})`;
    return { status: 'unavailable', reason: `The reproduction was inconclusive at the ${label} endpoint${seen}.` };
  }
  if (label === 'bad' && status !== 1) {
    return {
      status: 'not-reproduced',
      reason: `The selected failure signature did not reproduce with exit status 1 at the supplied bad endpoint (the command exited ${exited}).`,
    };
  }
  if (label === 'good' && status !== 0) {
    return {
      status: 'baseline-not-good',
      reason: 'The supplied good endpoint did not pass cleanly without the selected failure signature.',
    };
  }
  return { status: 'verified', exitCode: status };
}

/**
 * Bisect one push. A completed run returns `{ firstBadCommit }` or a no-result `{ error }`;
 * range, setup, and runner failures throw so the caller can report their details.
 *
 * Run the automated bisect in a disposable clone. The caller's checkout may contain a
 * developer's active bisect or other work, so it is never reset or detached here. A killed
 * process can leave only an isolated temporary directory behind, not operation state in the
 * source worktree. Range problems (unknown commit, good not an ancestor of bad, empty range)
 * throw before a clone is created.
 *
 * The whole session, cleanup included, has `budgetMs` (see MAX_BISECT_SESSION_MS). When time runs
 * out the result is `timed-out` with the `timeoutPhase` and names no commit. `session` on the result
 * (or on a thrown error) says what was spent and whether the clone was removed or kept, with its
 * path. A clone is kept when removal did not finish, or when a reproduction was killed for time:
 * processes that command started are not killed with it and may still be running there.
 */
export function runBisectForPush(
  pushInfo,
  repo,
  testScript,
  {
    cwd = REPO_ROOT,
    reportDir = REPORT_DIR,
    run = runCommand,
    budgetMs = DEFAULT_BISECT_SESSION_MS,
    now = () => performance.now(),
    expectedFailure,
  } = {}
) {
  console.log(`\n=== Starting bisect for push ===`);
  console.log(`Commits to test: ${pushInfo.commitsInPush.length}`);

  if (
    !['operator-supplied-boundaries', 'verified-push-boundary'].includes(pushInfo.rangeStatus) ||
    !pushInfo.baseSha ||
    !pushInfo.afterSha
  ) {
    return {
      status: 'skipped',
      reason: pushInfo.rangeError || 'Authentic push boundaries were not supplied; no attribution was attempted.',
    };
  }
  if (!Array.isArray(pushInfo.commitsInPush) || pushInfo.commitsInPush.length === 0) {
    return { status: 'insufficient-range', error: 'The supplied boundary range contains no verified commits.' };
  }
  if (!testScript || !expectedFailure) {
    return {
      status: 'skipped',
      reason: 'Both a failure-specific reproduction command and its literal failure signature are required.',
    };
  }

  if (!Number.isInteger(budgetMs) || budgetMs < 1000 || budgetMs > MAX_BISECT_SESSION_MS) {
    throw new Error(`The session budget must be a whole number of milliseconds from 1000 to ${MAX_BISECT_SESSION_MS}`);
  }

  const startedAt = now();
  const deadline = startedAt + budgetMs;
  const graceMs = Math.min(MAX_CLEANUP_GRACE_MS, Math.floor(budgetMs / 10));
  const scratch = { sessionRoot: null, bisectRoot: null, bisectStarted: false };
  const step = deadlineRunner({ run, now, deadline: deadline - graceMs });
  let outcome;
  let failure;
  let reproductionMayBeRunning = false;
  try {
    outcome = reproduceAndBisect(pushInfo, testScript, expectedFailure, { cwd, reportDir, step, scratch });
  } catch (error) {
    if (error instanceof SessionTimeout) {
      outcome = { status: 'timed-out', timeoutPhase: error.phase, reason: error.message };
      reproductionMayBeRunning = error.started && REPRODUCTION_PHASES.includes(error.phase);
    } else {
      failure = error;
    }
  }
  const cleanup = cleanUpSession(scratch, { run, now, deadline, graceMs, reproductionMayBeRunning });
  const session = { budgetMs, elapsedMs: Math.round(now() - startedAt), cleanup };
  if (failure) throw Object.assign(failure, { session });
  const { dependencyCaveat } = scratch;
  return { ...outcome, ...(dependencyCaveat ? { dependencyCaveat } : {}), session };
}

/**
 * Every trial uses the packages installed in the source checkout, and nothing shows which lockfile installed them. The
 * caveat always says so, and says more when the lockfiles are known to differ or could not be compared.
 */
function borrowedDependencyCaveat(range, sourceRoot, bisectRoot, step) {
  // null when git fails, so that a failed read is not taken for an absent file.
  const read = (args, cwd) => {
    const result = step('dependency record', MAX_GIT_STEP_MS)('git', args, { cwd });
    return result.status === 0 ? (result.stdout?.trim() ?? '') : null;
  };
  const installed = existsSync(join(sourceRoot, LOCKFILE)) ? read(['hash-object', LOCKFILE], sourceRoot) : '';
  const listed = read(['ls-tree', range.good, '--', LOCKFILE], bisectRoot);
  // `<mode> blob <hash>`, or nothing when the commit has no lockfile.
  const atGood = listed === null ? null : (listed.split(/\s+/)[2] ?? '');
  const changes = ['log', '-1', '--format=%H', '--full-history', `${range.good}..${range.bad}`, '--', LOCKFILE];
  const changedInRange = read(changes, bisectRoot);
  const borrowed =
    'Every commit was tested with the packages already installed in the source checkout, and what is installed there was not verified.';
  const unread = installed === null || atGood === null || changedInRange === null;
  if (changedInRange || (installed !== null && atGood !== null && installed !== atGood)) {
    return `${borrowed} ${LOCKFILE} is not the same in that checkout and throughout the range: a dependency change can look like a code regression, or hide one.`;
  }
  return unread ? `${borrowed} The ${LOCKFILE} files could not be compared.` : borrowed;
}

/** The work of one session; every process goes through `step`, so none outlasts the work deadline. */
function reproduceAndBisect(pushInfo, testScript, expectedFailure, { cwd, reportDir, step, scratch }) {
  const rangeRun = step('range verification', MAX_GIT_STEP_MS);
  const range = assertBisectRange(pushInfo.baseSha, pushInfo.afterSha, { cwd, run: rangeRun });
  const verifiedRange = getCommitRangeMetadata(range.good, range.bad, { cwd, run: rangeRun, rangeRun }).map(
    (commit) => commit.sha
  );
  const reportedRange = pushInfo.commitsInPush.map((sha) => String(sha).toLowerCase());
  if (
    verifiedRange.length !== reportedRange.length ||
    verifiedRange.some((sha, index) => sha !== reportedRange[index])
  ) {
    return {
      status: 'range-mismatch',
      reason: 'The supplied commit list does not match the locally verified boundary range.',
    };
  }

  console.log(`Supplied good endpoint: ${range.good}`);
  console.log(`Supplied bad endpoint: ${range.bad}`);

  const sourceRoot = realpathSync(resolve(cwd));
  const tempParent = realpathSync(tmpdir());
  if (isPathWithin(sourceRoot, tempParent)) {
    throw new Error('Temporary CI bisect directory must be outside the source checkout; set TMPDIR elsewhere.');
  }
  ensureReportDir(reportDir);
  const sessionRoot = mkdtempSync(join(tempParent, 'ph-ci-bisect-'));
  const bisectRoot = join(sessionRoot, 'repo');
  const scriptPath = join(sessionRoot, 'bisect-test.sh');
  Object.assign(scratch, { sessionRoot, bisectRoot });
  const wrapper = buildFailureSignatureBisectScript(testScript, expectedFailure);
  writeFileSync(scriptPath, wrapper);
  chmodSync(scriptPath, 0o755);

  const clone = step('clone', MAX_GIT_STEP_MS)('git', ['clone', '--no-checkout', sourceRoot, bisectRoot], {
    cwd: sourceRoot,
  });
  if (clone.status !== 0) {
    throw new Error(`git clone for CI bisect failed (exit ${clone.status}): ${clone.stderr}`);
  }

  // Reuse already-installed tooling while keeping every Git operation in the clone.
  const sourceNodeModules = join(sourceRoot, 'node_modules');
  if (existsSync(sourceNodeModules)) {
    const linkPath = join(bisectRoot, 'node_modules');
    if (process.platform === 'win32') symlinkSync(sourceNodeModules, linkPath, 'junction');
    else symlinkSync(sourceNodeModules, linkPath);
    scratch.dependencyCaveat = borrowedDependencyCaveat(range, sourceRoot, bisectRoot, step);
  }

  const badEndpoint = runEndpointReproduction(range.bad, 'bad', wrapper, bisectRoot, step);
  if (badEndpoint.status !== 'verified') return { status: badEndpoint.status, reason: badEndpoint.reason };
  const goodEndpoint = runEndpointReproduction(range.good, 'good', wrapper, bisectRoot, step);
  if (goodEndpoint.status !== 'verified') return { status: goodEndpoint.status, reason: goodEndpoint.reason };

  const setUp = step('bisect setup', MAX_GIT_STEP_MS);
  const checkoutBad = setUp('git', ['checkout', '--detach', range.bad], { cwd: bisectRoot });
  if (checkoutBad.status !== 0) {
    throw new Error(`git checkout for CI bisect failed (exit ${checkoutBad.status}): ${checkoutBad.stderr}`);
  }

  const start = setUp('git', ['bisect', 'start'], { cwd: bisectRoot });
  if (start.status !== 0) {
    throw new Error(`git bisect start failed (exit ${start.status}): ${start.stderr}`);
  }
  scratch.bisectStarted = true;

  for (const args of [
    ['bisect', 'bad', range.bad],
    ['bisect', 'good', range.good],
  ]) {
    const mark = setUp('git', args, { cwd: bisectRoot });
    if (mark.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed (exit ${mark.status}): ${mark.stderr}`);
    }
  }

  const result = step('bisect run')('git', ['bisect', 'run', scriptPath], { cwd: bisectRoot });
  const bisectOutput = extractFailureEvidence(result.stdout).excerpt;
  console.log(bisectOutput);

  const firstBadCommit = parseFirstBadCommit(result.stdout);
  // An aborted run has no result, even if something it printed reads like one.
  if (result.status === 0 && firstBadCommit)
    return { status: 'attributed-for-selected-reproduction', firstBadCommit, bisectOutput };
  const why = result.status !== 0 ? ` (git bisect run exited ${result.status})` : '';
  return { error: `Bisect did not complete successfully${why}`, bisectOutput };
}

/**
 * Reset and remove the disposable clone in what is left of the session. Only the clone is ever touched; anything not
 * confirmed gone is reported with its path, for the operator to remove.
 */
function cleanUpSession(
  { sessionRoot, bisectRoot, bisectStarted },
  { run, now, deadline, graceMs, reproductionMayBeRunning }
) {
  if (!sessionRoot) return { status: 'not-needed' };
  const retained = (reason) => {
    console.error(`Warning: temporary CI bisect checkout ${sessionRoot} was kept: ${reason}`);
    return { status: 'retained', scratchPath: sessionRoot, reason };
  };
  if (reproductionMayBeRunning) {
    return retained('The reproduction was killed for time, and processes it started may still be running there.');
  }
  const cleanup = deadlineRunner({ run, now, deadline });
  if (bisectStarted) {
    try {
      // Half the grace at most: removing the clone matters more than resetting a clone about to be removed.
      const reset = cleanup('bisect reset', graceMs / 2)('git', ['bisect', 'reset'], { cwd: bisectRoot });
      if (reset.status !== 0) console.error(`Warning: temporary git bisect reset failed: ${reset.stderr}`);
    } catch (error) {
      console.error(`Warning: temporary git bisect reset failed: ${error.message}`);
    }
  }
  try {
    const removal = cleanup('removal')(process.execPath, ['-e', REMOVE_SCRIPT, sessionRoot], {
      cwd: dirname(sessionRoot),
    });
    if (removal.status !== 0 || existsSync(sessionRoot)) {
      return retained(`Removal did not complete (exit ${removal.status}).`);
    }
  } catch (error) {
    return retained(error.message);
  }
  return { status: 'removed' };
}

/** Bisect only an explicitly bounded range with a matching bad signature and clean good endpoint. */
function bisectOrError(pushAnalysis, repo, testScript, expectedFailure, budgetMs) {
  if (!testScript || !expectedFailure) {
    return {
      status: 'skipped',
      reason:
        'No failure-specific reproduction command and literal expected signature were supplied; no attribution was attempted.',
    };
  }
  if (!['operator-supplied-boundaries', 'verified-push-boundary'].includes(pushAnalysis.rangeStatus)) {
    return { status: 'skipped', reason: pushAnalysis.rangeError };
  }
  console.log('\nRunning a bisect only after the supplied endpoints verify the same failure signature...');
  try {
    return {
      ...runBisectForPush(pushAnalysis, repo, testScript, { expectedFailure, budgetMs }),
      reproductionCommand: redactEvidence(testScript),
    };
  } catch (error) {
    console.error(`Bisect failed: ${error.message}`);
    return { status: 'unavailable', reason: redactEvidence(error.message), session: error.session };
  }
}

function redactReportStrings(value) {
  if (typeof value === 'string') return redactEvidence(value);
  if (Array.isArray(value)) return value.map(redactReportStrings);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactReportStrings(child)]));
  }
  return value;
}

function markdownText(value) {
  return redactEvidence(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_{}\[\]()#+.!|<>]/g, '\\$&');
}

function safeRunUrl(value) {
  return typeof value === 'string' &&
    /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/\d+$/.test(value)
    ? value
    : null;
}

function writeReportAtomically(path, content) {
  if (Buffer.byteLength(content) > MAX_REPORT_BYTES) {
    throw new Error(`Report output exceeded the ${MAX_REPORT_BYTES}-byte cap`);
  }
  atomicWriteText(path, content);
}

export function generateReport(analysis, outputPath) {
  const safeAnalysis = redactReportStrings(analysis);
  if (safeAnalysis.bisect?.bisectOutput) {
    safeAnalysis.bisect.bisectOutput = extractFailureEvidence(safeAnalysis.bisect.bisectOutput).excerpt;
  }
  const report = { generatedAt: new Date().toISOString(), analysis: safeAnalysis };
  const jsonText = JSON.stringify(report, null, 2);
  const markdownPath = outputPath.replace(/\.json$/i, '.md');
  const markdown = [`# CI Failure Analysis Report`, '', `Generated: ${report.generatedAt}`, ''].join('\n');
  const md = [markdown];

  if (safeAnalysis.run) {
    const run = safeAnalysis.run;
    md.push(
      '## Run Analysis',
      `- **Run ID**: ${markdownText(run.id)}`,
      `- **Title**: ${markdownText(run.display_title)}`,
      `- **Conclusion**: ${markdownText(run.conclusion)}`,
      `- **Head SHA**: ${markdownText(run.head_sha)}`,
      `- **Run attempt**: ${markdownText(run.run_attempt ?? 'unknown')}`,
      `- **Event**: ${markdownText(run.event)}`,
      `- **Created**: ${markdownText(run.created_at)}`
    );
    const runUrl = safeRunUrl(run.html_url);
    if (runUrl) md.push(`- **Run URL**: [open exact workflow run](${runUrl})`);
    md.push('');
  }

  if (safeAnalysis.push) {
    const push = safeAnalysis.push;
    md.push('## Commit History Context', `- **Source head**: ${markdownText(push.headCommit?.sha ?? 'unknown')}`);
    md.push(`- **Push boundary status**: ${markdownText(push.rangeStatus ?? 'unknown')}`);
    if (push.boundarySource) md.push(`- **Push boundary source**: ${markdownText(push.boundarySource)}`);
    if (push.baseSha) md.push(`- **Before SHA**: ${markdownText(push.baseSha)}`);
    if (push.afterSha) md.push(`- **After SHA**: ${markdownText(push.afterSha)}`);
    if (push.rangeError) md.push(`- **Attribution reason**: ${markdownText(push.rangeError)}`);
    md.push(`- **Commit graph**: ${markdownText(push.commitHistory?.status ?? 'unavailable')}`);
    for (const commit of push.commitHistory?.commits ?? []) {
      md.push(`  - ${markdownText(commit.sha)} parents: ${markdownText(commit.parents.join(', ') || 'none')}`);
    }
    md.push('');
  }

  if (safeAnalysis.bisect) {
    const bisect = safeAnalysis.bisect;
    md.push('## Reproduction / Bisect Result', `- **Status**: ${markdownText(bisect.status ?? 'unknown')}`);
    if (bisect.firstBadCommit) {
      md.push(`- **First bad for selected reproduction**: ${markdownText(bisect.firstBadCommit)}`);
      md.push(
        '- The supplied good and bad endpoints matched the selected failure predicate. This result is limited to that reproduction and range.'
      );
    }
    if (bisect.reason || bisect.error) md.push(`- **Reason**: ${markdownText(bisect.reason ?? bisect.error)}`);
    if (bisect.timeoutPhase) md.push(`- **Timed out in**: ${markdownText(bisect.timeoutPhase)}`);
    if (bisect.dependencyCaveat) md.push(`- **Caveat**: ${markdownText(bisect.dependencyCaveat)}`);
    if (bisect.session) {
      const { elapsedMs, budgetMs, cleanup } = bisect.session;
      md.push(`- **Session time**: ${markdownText(elapsedMs)} ms of ${markdownText(budgetMs)} ms`);
      const kept = cleanup.status === 'retained' ? ` at ${cleanup.scratchPath} (${cleanup.reason})` : '';
      md.push(`- **Scratch clone**: ${markdownText(cleanup.status)}${markdownText(kept)}`);
    }
    md.push('');
  }

  if (safeAnalysis.nonSuccessJobs) {
    md.push('## Non-success Jobs and Failure Evidence', '');
    for (const job of safeAnalysis.nonSuccessJobs) {
      const evidence = job.failureEvidence ?? {};
      md.push(
        `### ${markdownText(job.name)}`,
        `- **Job ID**: ${markdownText(job.id)}`,
        `- **Conclusion**: ${markdownText(job.conclusion)}`
      );
      if (job.labels?.length) md.push(`- **Runner labels**: ${markdownText(job.labels.join(', '))}`);
      if (job.runner_name) md.push(`- **Runner**: ${markdownText(job.runner_name)}`);
      if (job.started_at) md.push(`- **Started**: ${markdownText(job.started_at)}`);
      if (job.completed_at) md.push(`- **Completed**: ${markdownText(job.completed_at)}`);
      md.push('- **Unsuccessful steps**:');
      for (const step of job.steps ?? []) {
        md.push(`  - ${markdownText(step.name)} (${markdownText(step.conclusion)})`);
      }
      md.push(`- **Log evidence status**: ${markdownText(evidence.status ?? 'unknown')}`);
      if (evidence.attempts) md.push(`- **Log retrieval attempts**: ${markdownText(evidence.attempts)}`);
      md.push(
        `- **Evidence selection**: ${markdownText(evidence.strategy ?? 'unknown')}; ${markdownText(evidence.matchedLines ?? 0)} matching lines`
      );
      if (evidence.failures?.length) {
        md.push('- **Named failures**:');
        for (const failure of evidence.failures) md.push(`  - ${markdownText(failure.identity)}`);
      }
      if (evidence.failuresTruncated) md.push('- **Named failure list**: truncated');
      if (evidence.truncated) md.push('- **Log excerpt**: truncated');
      if (evidence.artifactLookup === 'matched') {
        for (const artifact of evidence.relatedArtifacts ?? []) {
          const artifactUrl =
            typeof artifact.url === 'string' &&
            /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/\d+\/artifacts\/\d+$/.test(
              artifact.url
            )
              ? artifact.url
              : null;
          if (artifactUrl) md.push(`- **Related Playwright report**: [${markdownText(artifact.name)}](${artifactUrl})`);
        }
      } else if (evidence.artifactLookup === 'no-match') {
        md.push('- **Related Playwright report**: no matching run artifact found');
      } else if (evidence.artifactLookup === 'unavailable') {
        md.push(`- **Related Playwright report lookup**: unavailable (${markdownText(evidence.artifactLookupReason)})`);
      }
      if (evidence.excerpt) {
        const excerpt = evidence.excerpt;
        const longestFence = Math.max(0, ...[...excerpt.matchAll(/`+/g)].map((match) => match[0].length));
        const fence = '`'.repeat(Math.max(3, longestFence + 1));
        md.push('', `${fence}text`, excerpt, fence);
      } else if (evidence.reason) {
        md.push(`- **Log evidence detail**: ${markdownText(evidence.reason)}`);
      }
      md.push('');
    }
  }

  const markdownTextOutput = md.join('\n');
  ensureReportDir(dirname(outputPath));
  writeReportAtomically(outputPath, jsonText);
  writeReportAtomically(markdownPath, markdownTextOutput);
  console.log(`\nReport written to: ${outputPath}`);
  console.log(`Markdown report written to: ${markdownPath}`);
  return { jsonPath: outputPath, mdPath: markdownPath };
}

/** Identifiers become file names and API paths, so only their expected shape is accepted. */
export function assertSafeId(value, pattern, flag) {
  if (typeof value !== 'string' || !pattern.test(value))
    throw new Error(`${flag} has an unexpected format: ${String(value)}`);
}

export function assertSafeRepo(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
    throw new Error('--repo must be an owner/name pair');
  }
  return value;
}

/** `--budget-minutes` as milliseconds. */
function budgetMinutes(value) {
  const minutes = /^[1-9]\d?$/.test(value) ? Number(value) : NaN;
  if (!(minutes * 60_000 <= MAX_BISECT_SESSION_MS)) {
    throw new Error('--budget-minutes must be a whole number from 1 to 60');
  }
  return minutes * 60_000;
}

/** Value following a flag; a missing value or another flag in its place is an error, not a silent shift. */
export function flagValue(args, index, flag) {
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.log(`
CI Issue Detection - Post-Push CI Failure Analysis

Usage:
  node scripts/ci-issue-detect.mjs analyze --run-id <run-id> --repo <owner/repo> [--attempt <n>] [--head-sha <sha>]
  node scripts/ci-issue-detect.mjs analyze-push --sha <sha> --repo <owner/repo> [--before <sha>] [--test-script "<script>"] [--expected-failure <literal>] [--budget-minutes <n>]
  node scripts/ci-issue-detect.mjs ensure-receipt --run-id <id> --attempt <n> --head-sha <sha> [--checkout-outcome <status>] [--setup-outcome <status>] [--install-outcome <status>] [--analysis-outcome <status>]
  node scripts/ci-issue-detect.mjs report <run-id>

Commands:
  analyze        Analyze a specific GitHub Actions run
  analyze-push   Read bounded commit metadata; bisect only with explicit boundaries and verified endpoints
  ensure-receipt Ensure a bounded, read-back-verified report or fallback receipt exists
  report         Generate report for previously analyzed run

Options:
  --run-id <id>       GitHub Actions run ID
  --sha <sha>         Commit SHA to analyze
  --repo <owner/repo> Repository (e.g., Bohdanus/ph)
  --attempt <n>       Exact triggering attempt (workflow_run)
  --head-sha <sha>    Expected event head SHA, checked against the exact attempt
  --boundary-receipt <file> Read a push receipt and accept it only when it matches the exact source run
  --before <sha>      Explicit before boundary for manual analysis; never inferred from Git parents
  --test-script <script>  Failure-specific command for manual bisect only
  --expected-failure <literal>  One line of exact failure text. A commit is bad only when the command exits 1 and
                      prints it; 124, 126, 127 and signals abort, any other failure gives no verdict.
                      A tool that reports failures with another status (tsc -b can exit 2) needs a
                      command that turns that status into 1
  --budget-minutes <n>  One deadline for the whole reproduction session (range checks, clone, both endpoints,
                      bisect, cleanup): 1-60, default 40. Out of time, no commit is named. A clone that could
                      not be confirmed removed is reported with its path

Examples:
  # Analyze a failed CI run
  node scripts/ci-issue-detect.mjs analyze --run-id 123456789 --repo Bohdanus/ph
  
  # Analyze a push and run bisect
  node scripts/ci-issue-detect.mjs analyze-push --sha abc123def456 --repo Bohdanus/ph --test-script "npm run test:e2e"
  
  # Generate report
  node scripts/ci-issue-detect.mjs report 123456789
`);
    process.exit(0);
  }

  const command = args[0];
  const cmdArgs = args.slice(1);

  ensureReportDir();

  try {
    switch (command) {
      case 'analyze': {
        let runId = null,
          repo = null,
          testScript = null,
          expectedFailure = null,
          beforeSha = null,
          boundaryReceiptPath = null,
          expectedHeadSha = null,
          runAttempt = null,
          budgetMs;
        for (let i = 0; i < cmdArgs.length; i++) {
          if (cmdArgs[i] === '--run-id') runId = flagValue(cmdArgs, i++, '--run-id');
          else if (cmdArgs[i] === '--repo') repo = flagValue(cmdArgs, i++, '--repo');
          else if (cmdArgs[i] === '--test-script') testScript = flagValue(cmdArgs, i++, '--test-script');
          else if (cmdArgs[i] === '--expected-failure') expectedFailure = flagValue(cmdArgs, i++, '--expected-failure');
          else if (cmdArgs[i] === '--before') beforeSha = flagValue(cmdArgs, i++, '--before');
          else if (cmdArgs[i] === '--budget-minutes') {
            budgetMs = budgetMinutes(flagValue(cmdArgs, i++, '--budget-minutes'));
          } else if (cmdArgs[i] === '--boundary-receipt') {
            boundaryReceiptPath = flagValue(cmdArgs, i++, '--boundary-receipt');
          } else if (cmdArgs[i] === '--head-sha') expectedHeadSha = flagValue(cmdArgs, i++, '--head-sha');
          else if (cmdArgs[i] === '--attempt') runAttempt = Number(flagValue(cmdArgs, i++, '--attempt'));
          else throw new Error(`Unknown option: ${cmdArgs[i]}`);
        }
        if (!runId || !repo) throw new Error('--run-id and --repo are required');
        assertSafeId(runId, /^\d{1,20}$/, '--run-id');
        assertSafeRepo(repo);
        if (runAttempt !== null && (!Number.isSafeInteger(runAttempt) || runAttempt < 1)) {
          throw new Error('--attempt must be a positive integer');
        }
        if (expectedHeadSha) assertSafeId(expectedHeadSha, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i, '--head-sha');
        if (beforeSha) assertSafeId(beforeSha, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i, '--before');
        if (beforeSha && boundaryReceiptPath) {
          throw new Error('Use either --before or --boundary-receipt, not both');
        }

        const runAnalysis = analyzeRun(runId, repo, { runAttempt, expectedHeadSha });
        let verifiedBoundary = null;
        let boundaryError = null;
        if (boundaryReceiptPath) {
          const loadedBoundary = readPushBoundaryReceipt(boundaryReceiptPath);
          const verification =
            loadedBoundary.status === 'loaded'
              ? verifyPushBoundaryReceipt(loadedBoundary.receipt, { repo, run: runAnalysis.run })
              : { status: 'unavailable', reason: loadedBoundary.reason };
          if (verification.status === 'verified') verifiedBoundary = verification;
          else boundaryError = verification.reason;
        }
        const pushAnalysis = analyzePush(runAnalysis.run.head_sha, repo, {
          beforeSha: verifiedBoundary?.beforeSha ?? beforeSha,
          boundarySource: verifiedBoundary?.source ?? null,
          boundaryError,
        });

        const bisectResult = bisectOrError(pushAnalysis, repo, testScript, expectedFailure, budgetMs);

        const analysis = {
          run: runAnalysis.run,
          nonSuccessJobs: runAnalysis.nonSuccessJobs,
          push: pushAnalysis,
          bisect: bisectResult,
        };

        const reportPath = join(REPORT_DIR, `ci-analysis-${runId}.json`);
        generateReport(analysis, reportPath);
        break;
      }

      case 'analyze-push': {
        let sha = null,
          repo = null,
          testScript = null,
          beforeSha = null,
          expectedFailure = null,
          budgetMs;
        for (let i = 0; i < cmdArgs.length; i++) {
          if (cmdArgs[i] === '--sha') sha = flagValue(cmdArgs, i++, '--sha');
          else if (cmdArgs[i] === '--repo') repo = flagValue(cmdArgs, i++, '--repo');
          else if (cmdArgs[i] === '--test-script') testScript = flagValue(cmdArgs, i++, '--test-script');
          else if (cmdArgs[i] === '--before') beforeSha = flagValue(cmdArgs, i++, '--before');
          else if (cmdArgs[i] === '--expected-failure') expectedFailure = flagValue(cmdArgs, i++, '--expected-failure');
          else if (cmdArgs[i] === '--budget-minutes') {
            budgetMs = budgetMinutes(flagValue(cmdArgs, i++, '--budget-minutes'));
          } else throw new Error(`Unknown option: ${cmdArgs[i]}`);
        }
        if (!sha || !repo) throw new Error('--sha and --repo are required');
        assertSafeId(sha, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i, '--sha');
        assertSafeRepo(repo);
        if (beforeSha) assertSafeId(beforeSha, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i, '--before');

        const pushAnalysis = analyzePush(sha, repo, { beforeSha });

        const bisectResult = bisectOrError(pushAnalysis, repo, testScript, expectedFailure, budgetMs);

        const analysis = {
          push: pushAnalysis,
          bisect: bisectResult,
        };

        const reportPath = join(REPORT_DIR, `ci-push-analysis-${sha}.json`);
        generateReport(analysis, reportPath);
        break;
      }

      case 'ensure-receipt': {
        const options = {};
        const flags = new Map([
          ['--run-id', 'runId'],
          ['--attempt', 'runAttempt'],
          ['--head-sha', 'headSha'],
          ['--checkout-outcome', 'checkoutOutcome'],
          ['--setup-outcome', 'setupOutcome'],
          ['--install-outcome', 'installOutcome'],
          ['--analysis-outcome', 'analysisOutcome'],
        ]);
        for (let i = 0; i < cmdArgs.length; i += 1) {
          const flag = cmdArgs[i];
          const key = flags.get(flag);
          if (!key) throw new Error(`Unknown option: ${cmdArgs[i]}`);
          const value = flagValue(cmdArgs, i, flag);
          i += 1;
          options[key] = key === 'runAttempt' ? Number(value) : value;
        }
        const receipt = ensureReportReceipt(options);
        console.log(`Report ready: ${receipt.status}`);
        break;
      }

      case 'report': {
        const runId = cmdArgs[0];
        if (!runId) throw new Error('Run ID required');
        assertSafeId(runId, /^\d{1,20}$/, 'run id');
        const reportPath = join(REPORT_DIR, `ci-analysis-${runId}.json`);
        if (!existsSync(reportPath)) throw new Error(`Report not found: ${reportPath}`);
        const report = JSON.parse(readFileSync(reportPath, 'utf8'));
        console.log(JSON.stringify(report, null, 2));
        break;
      }

      default:
        throw new Error(`Unknown command: ${command}`);
    }
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
}

if (isEntryPoint(import.meta.url)) main();
