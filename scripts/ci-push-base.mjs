#!/usr/bin/env node
/**
 * The bases of a main push: `base` for the checks of `ci.yml` that read its range, `boundary` for failure attribution.
 *
 * Main pushes share one concurrency group, so a waiting run is replaced by a newer one and never runs. Its commits are
 * then outside the next run's `github.event.before..HEAD`. The base is the head of the newest earlier main push run
 * whose `CI checks` job passed, which also covers every commit in between.
 *
 * The boundary reaches back less: to the newest earlier run that started, so it adds only the replaced pushes. The
 * failure analysis gives up on a long range, and commits that another run tested are not this run's suspects.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SHA = /^[a-f0-9]{40}$/;
const CHECKS_JOB = 'CI checks';
/** One page of the run list. */
export const CANDIDATE_LIMIT = 100;

/**
 * `runs` is newest first. A candidate is an ancestor of `before` (or `before` itself), so the range only grows.
 * With candidates but no passed one the oldest is returned: a wider range, and no refusal for want of a passed run.
 */
export function selectPushBase({ before, runs, isAncestor, checksPassed }) {
  if (/^0{40}$/.test(before)) return { base: before, reason: 'branch-creation' };
  let oldest = null;
  let looked = 0;
  for (const run of runs) {
    if (run.conclusion !== 'success' && run.conclusion !== 'failure') continue;
    const sha = String(run.head_sha).toLowerCase();
    if (!SHA.test(sha) || !isAncestor(sha, before)) continue;
    if (checksPassed(run.id)) return { base: sha, reason: 'last-passed-checks' };
    oldest = sha;
    looked += 1;
    if (looked >= CANDIDATE_LIMIT) break;
  }
  return oldest ? { base: oldest, reason: 'no-passed-checks' } : { base: before, reason: 'no-earlier-run' };
}

/** Runs that reached their jobs: still going, or ended with a verdict. A replaced run is `cancelled`. */
const started = (run) =>
  run.status === 'in_progress' ||
  run.status === 'queued' ||
  ['success', 'failure', 'timed_out'].includes(run.conclusion);

export function selectPushBoundary({ before, runs, isAncestor }) {
  if (/^0{40}$/.test(before)) return before;
  for (const run of runs) {
    const sha = String(run.head_sha).toLowerCase();
    if (started(run) && SHA.test(sha) && isAncestor(sha, before)) return sha;
  }
  return before;
}

function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const before = String(process.argv[2] === '--before' ? process.argv[3] : '').toLowerCase();
  if (!repo || !SHA.test(before))
    throw new Error('Usage: GITHUB_REPOSITORY=<owner/repo> ci-push-base.mjs --before <sha>');
  const api = (path) =>
    JSON.parse(execFileSync('gh', ['api', '--method', 'GET', path], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
  const pushRuns = (filter) => {
    const listed = api(
      `repos/${repo}/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=${CANDIDATE_LIMIT}${filter}`
    );
    if (!Array.isArray(listed?.workflow_runs)) throw new Error('Unreadable workflow run list');
    return listed.workflow_runs;
  };
  const isAncestor = (sha, of) => {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', sha, of], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };
  const boundary = selectPushBoundary({ before, runs: pushRuns(''), isAncestor });
  const result = selectPushBase({
    before,
    runs: pushRuns('&status=completed'),
    isAncestor,
    checksPassed: (id) => {
      const { jobs } = api(`repos/${repo}/actions/runs/${id}/jobs?per_page=100`);
      return jobs.some((job) => job.name === CHECKS_JOB && job.conclusion === 'success');
    },
  });
  const line = `base=${result.base}\nboundary=${boundary}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line);
  console.log(
    `Push checks read ${result.base}..HEAD (${result.reason}; this push began at ${before}; failure boundary ${boundary})`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
