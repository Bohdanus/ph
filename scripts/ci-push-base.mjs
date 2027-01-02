#!/usr/bin/env node
/**
 * What a main push run knows about the runs before it: the `base` of the checks of `ci.yml` that read its range, and
 * the `attribution` base of failure analysis.
 *
 * Main pushes share one concurrency group, so a waiting run can be replaced by a newer arrival and never run. Its
 * commits are then outside the next run's `github.event.before..HEAD`. A queued, running or cancelled run is no
 * evidence of anything, so neither base trusts one:
 *
 * - the range base is the head of an earlier main push run whose two range checks both passed. Without one, the checks
 *   read back to the commit before coalescing began, up to which every push had a run of its own;
 * - the attribution base is the head of an earlier main push run that passed in full. Without one it is unknown.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SHA = /^[a-f0-9]{40}$/;
const CHECKS_JOB = 'CI checks';
/** The job of `ci.yml` that succeeds only when every required job did. */
const GATE_JOB = 'ci';
/** The steps of `CI checks` that read the range of the push. */
export const RANGE_STEPS = Object.freeze(['Reject new line-number citations', 'Verify export baseline provenance']);
/** The comment in `ci.yml` whose first commit on main started coalescing main pushes. */
export const ROLLOUT_MARKER = 'ci-main-coalescing:v1';
/** One page of the run list. */
const PAGE_SIZE = 100;

/** Whether one run's job list shows both range checks passed, whatever happened to the rest of the run. */
export const rangeChecksPassed = (listed) =>
  listed.jobs.some(
    (job) =>
      job.name === CHECKS_JOB &&
      RANGE_STEPS.every((name) => job.steps?.some((step) => step.name === name && step.conclusion === 'success'))
  );

/** Whether one attempt's complete job list shows the gate over every required job passed. */
export const passedInFull = (listed) =>
  listed.total_count === listed.jobs.length &&
  listed.jobs.some((job) => job.name === GATE_JOB && job.conclusion === 'success');

/** The first listed run with one of `conclusions`, on `before` or an ancestor of it, that `proven` accepts. */
function findProvenRun({ before, runs, conclusions, isAncestor, proven }) {
  for (const run of runs) {
    if (!conclusions.includes(run.conclusion)) continue;
    const sha = String(run.head_sha).toLowerCase();
    if (SHA.test(sha) && isAncestor(sha, before) && proven(run)) return { sha, run };
  }
  return null;
}

/**
 * `runs` is newest first. The base is `before` or an ancestor of it, so the range only grows.
 * `floor` returns the commit before coalescing began, or null when history does not show it; it is asked only when no
 * run proves its range checks.
 */
export function selectPushBase({ before, runs, isAncestor, checksPassed, floor }) {
  if (/^0{40}$/.test(before)) return { base: before, reason: 'branch-creation' };
  const conclusions = ['success', 'failure'];
  const found = findProvenRun({ before, runs, conclusions, isAncestor, proven: checksPassed });
  if (found) return { base: found.sha, reason: 'last-passed-range-checks' };
  const start = floor();
  if (!start) {
    throw new Error('No earlier run proves its range checks and history does not show where coalescing began');
  }
  // A floor that is not older than `before` means this push itself starts coalescing.
  return { base: isAncestor(start, before) ? start : before, reason: 'no-passed-range-checks' };
}

/** `runs` is newest first. Null when no listed run on the history of `before` passed in full. */
export function selectAttributionBase({ before, runs, isAncestor, fullyPassed }) {
  if (/^0{40}$/.test(before)) return null;
  const found = findProvenRun({ before, runs, conclusions: ['success'], isAncestor, proven: fullyPassed });
  return found && { sha: found.sha, runId: String(found.run.id), runAttempt: found.run.run_attempt };
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

/** The first parent of the first commit on the first-parent history of HEAD that added the marker to `ci.yml`. */
export function findRangeFloor({ cwd = process.cwd() } = {}) {
  const options = ['--first-parent', '--diff-merges=first-parent', '--no-patch', '--format=%H', `-S${ROLLOUT_MARKER}`];
  const added = git(cwd, 'log', ...options, 'HEAD', '--', '.github/workflows/ci.yml')
    .split('\n')
    .filter(Boolean)
    .at(-1);
  if (!added) return null;
  const parent = git(cwd, 'rev-parse', '--verify', `${added}^1`).trim().toLowerCase();
  return SHA.test(parent) ? parent : null;
}

/**
 * Both bases over an injected `api(path)`. An unreadable answer about the range base throws, so the checks that would
 * have read too little fail; the attribution base is best-effort and unknown (null) is its answer to anything unreadable.
 */
export function resolvePushBases({ repo, before, api, isAncestor, floor, warn }) {
  const pushRuns = (status) => {
    const query = `branch=main&event=push&status=${status}&per_page=${PAGE_SIZE}`;
    const listed = api(`repos/${repo}/actions/workflows/ci.yml/runs?${query}`);
    if (!Array.isArray(listed?.workflow_runs)) throw new Error('Unreadable workflow run list');
    return listed.workflow_runs;
  };
  const jobs = (runPath) => {
    const listed = api(`repos/${repo}/actions/runs/${runPath}/jobs?per_page=${PAGE_SIZE}`);
    if (!Array.isArray(listed?.jobs)) throw new Error('Unreadable job list');
    return listed;
  };
  let attribution = null;
  try {
    const fullyPassed = (run) => passedInFull(jobs(`${run.id}/attempts/${run.run_attempt}`));
    attribution = selectAttributionBase({ before, runs: pushRuns('success'), isAncestor, fullyPassed });
  } catch (error) {
    warn(`The attribution base is unknown: ${error.message}`);
  }
  const range = () =>
    selectPushBase({
      before,
      runs: pushRuns('completed'),
      isAncestor,
      checksPassed: (run) => rangeChecksPassed(jobs(run.id)),
      floor,
    });
  return { attribution, range };
}

function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const before = String(process.argv[2] === '--before' ? process.argv[3] : '').toLowerCase();
  if (!repo || !SHA.test(before))
    throw new Error('Usage: GITHUB_REPOSITORY=<owner/repo> ci-push-base.mjs --before <sha>');
  const api = (path) =>
    JSON.parse(execFileSync('gh', ['api', '--method', 'GET', path], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
  const isAncestor = (sha, of) => {
    try {
      git(process.cwd(), 'merge-base', '--is-ancestor', sha, of);
      return true;
    } catch {
      return false;
    }
  };
  const output = (line) => {
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`);
    console.log(line);
  };
  const warn = (message) => console.log(`::warning::${message}`);
  const { attribution, range } = resolvePushBases({ repo, before, api, isAncestor, floor: findRangeFloor, warn });
  // Written first, so a range base that cannot be resolved still leaves the attribution answer.
  output(`attribution=${JSON.stringify(attribution)}`);
  const result = range();
  output(`base=${result.base}`);
  output(`reason=${result.reason}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
