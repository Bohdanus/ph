#!/usr/bin/env node
/**
 * Read-only delivery receipt for one candidate (PEWORK-390): where is it on local main, origin and the mirror, and which
 * named CI results are proven on which tested revision. See scripts/lib/delivery-receipt.mjs for the decision table.
 *
 *   node scripts/delivery-receipt.mjs --ticket PEWORK-123 --candidate <full sha> [--attempt N]
 *        [--github OWNER/REPO --run 123 --run 456 --require "CI checks" --require "audit"]
 *        [--origin origin] [--mirror mirror] [--repo PATH] [--json]
 *   node scripts/delivery-receipt.mjs --ticket ... --candidate ... --observations file.json   (offline, no git or gh)
 *
 * It only reads: `git rev-parse`, `git ls-remote`, `git merge-base --is-ancestor` and `gh api` GETs, once each. It never
 * fetches, pushes, reruns, polls or changes a card, and its exit code does not depend on the result (it is not a gate).
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { runGhApi } from './ci-issue-detect.mjs';
import { buildDeliveryReceipt, isFullSha, renderDeliveryReceipt } from './lib/delivery-receipt.mjs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { scrubbedGitEnvironment } from './lib/mutation-fixture.mjs';
import { publicationGraphEnv } from './lib/publication-git-graph.mjs';

const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RUN_ID = /^[1-9][0-9]{0,15}$/;
const EVENT_NAME = /^[a-z][a-z_]{0,39}$/;
const WORKFLOW_NAME = /^[^\u0000-\u001f\u007f]{1,100}$/;
const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const MAX_REQUIRED = 20;

export class UsageError extends Error {}

const VALUE_FLAGS = new Set([
  'ticket',
  'candidate',
  'attempt',
  'github',
  'origin',
  'mirror',
  'repo',
  'observations',
  'workflow',
  'event',
  'branch',
]);
const LIST_FLAGS = new Set(['run', 'require']);
const BOOLEAN_FLAGS = new Set(['json']);

export function parseArgs(argv) {
  const flags = { run: [], require: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new UsageError(`unexpected argument: ${arg}`);
    const name = arg.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name) && !LIST_FLAGS.has(name)) throw new UsageError(`unknown flag: ${arg}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
    i += 1;
    if (LIST_FLAGS.has(name)) flags[name].push(value);
    else flags[name] = value;
  }
  if (!flags.ticket) throw new UsageError('--ticket is required');
  if (!flags.candidate) throw new UsageError('--candidate is required');
  if (!isFullSha(flags.candidate)) throw new UsageError('--candidate must be an exact full SHA');
  if (flags.attempt !== undefined && !/^[1-9][0-9]*$/.test(flags.attempt))
    throw new UsageError('--attempt must be a positive integer');
  for (const remote of ['origin', 'mirror']) {
    if (flags[remote] !== undefined && !REMOTE_NAME.test(flags[remote]))
      throw new UsageError(`--${remote} must be a remote name`);
  }
  if (flags.github !== undefined && !REPOSITORY.test(flags.github)) throw new UsageError('--github must be OWNER/REPO');
  for (const id of flags.run) if (!RUN_ID.test(id)) throw new UsageError(`--run must be a numeric run id: ${id}`);
  if (flags.event !== undefined && !EVENT_NAME.test(flags.event))
    throw new UsageError('--event must be a GitHub event name');
  if (flags.workflow !== undefined && !WORKFLOW_NAME.test(flags.workflow))
    throw new UsageError('--workflow must be a plain workflow name');
  if (flags.branch !== undefined && !BRANCH_NAME.test(flags.branch))
    throw new UsageError('--branch must be a plain branch name');
  if (flags.run.length > 0 && !flags.github) throw new UsageError('--run needs --github OWNER/REPO');
  if (flags.require.length > MAX_REQUIRED) throw new UsageError(`at most ${MAX_REQUIRED} --require names`);
  if (flags.observations && (flags.github || flags.run.length > 0)) {
    throw new UsageError('--observations is offline: do not combine it with --github or --run');
  }
  return flags;
}

/** Default git runner: explicit cwd, argv array, no shell, and no inherited GIT_* routing. */
export function createGit({ cwd, spawn = spawnSync, environment = process.env } = {}) {
  const env = publicationGraphEnv(scrubbedGitEnvironment(environment));
  return (args) => {
    const result = spawn('git', args, { cwd, env, shell: false, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    return {
      status: result.error ? null : (result.status ?? null),
      stdout: String(result.stdout ?? '').trim(),
      stderr: String(result.stderr ?? '').trim(),
      error: result.error ?? null,
    };
  };
}

/** Local main, as a full SHA. A missing ref or a failing git is an unobservable endpoint, never a guess. */
export function observeLocal(git, now) {
  const result = git(['rev-parse', '--verify', '--quiet', 'refs/heads/main^{commit}']);
  if (result.status !== 0 || !isFullSha(result.stdout)) return { at: now, visibility: 'unavailable' };
  return { sha: result.stdout, at: now };
}

/** A remote's main, read with ls-remote only. Failure (network, auth, no such remote) is "not visible", not "absent". */
export function observeRemote(git, remote, now) {
  const result = git(['ls-remote', '--refs', remote, 'refs/heads/main']);
  if (result.status !== 0) return { at: now, visibility: 'unavailable' };
  const line = result.stdout.split(/\r?\n/).find((entry) => /\trefs\/heads\/main$/.test(entry));
  const sha = line?.split('\t')[0];
  return { sha: isFullSha(sha) ? sha : null, at: now };
}

/** `git merge-base --is-ancestor`: 0 yes, 1 no, anything else (an unknown object, an error) cannot be answered. */
export function gitAncestry(git) {
  return (ancestor, descendant) => {
    const result = git(['merge-base', '--is-ancestor', ancestor, descendant]);
    if (result.status === 0) return true;
    if (result.status === 1) return false;
    return null;
  };
}

const workflowPath = (run) => (typeof run?.path === 'string' ? run.path : null);

const positiveId = (id) =>
  (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) || (typeof id === 'string' && RUN_ID.test(id));

function inventory(payload, key, label) {
  const rows = payload?.[key];
  const total = payload?.total_count;
  if (!Array.isArray(rows) || !Number.isSafeInteger(total) || total < 0 || total < rows.length || rows.length > 100)
    throw new Error(`${label} inventory is malformed or incomplete`);
  const seen = new Set();
  for (const row of rows) {
    if (!positiveId(row?.id) || seen.has(String(row.id)))
      throw new Error(`${label} inventory has invalid or duplicate IDs`);
    seen.add(String(row.id));
  }
  return { rows, truncated: total > rows.length };
}

/** Workflow runs for the candidate: the explicit ids, plus every run whose head is exactly the candidate. */
export function collectRuns({ github, runIds, candidate, getJson }) {
  const ids = [...runIds];
  let truncated = false;
  const exact = getJson(`repos/${github}/actions/runs?head_sha=${candidate}&per_page=100`);
  const listing = inventory(exact, 'workflow_runs', 'run');
  truncated ||= listing.truncated;
  for (const run of listing.rows) if (!ids.includes(String(run.id))) ids.push(String(run.id));
  const runs = [];
  for (const id of ids) {
    const run = getJson(`repos/${github}/actions/runs/${id}`);
    if (
      !positiveId(run?.id) ||
      String(run.id) !== String(id) ||
      !Number.isSafeInteger(run.run_attempt) ||
      run.run_attempt < 1 ||
      !workflowPath(run) ||
      typeof run.event !== 'string' ||
      !isFullSha(run.head_sha) ||
      typeof run.status !== 'string' ||
      (run.status === 'completed' && typeof run.conclusion !== 'string')
    )
      throw new Error('run detail has an invalid or mismatched identity');
    const listed = listing.rows.find((entry) => String(entry.id) === String(id));
    if (listed && run.head_sha !== candidate) throw new Error('exact run listing does not match the run detail SHA');
    for (const field of ['head_sha', 'head_branch', 'run_attempt', 'event', 'path']) {
      if (listed && Object.hasOwn(listed, field) && listed[field] !== run[field])
        throw new Error('run listing and detail identity do not match');
    }
    const jobs = getJson(`repos/${github}/actions/runs/${id}/attempts/${run.run_attempt}/jobs?per_page=100`);
    const jobListing = inventory(jobs, 'jobs', 'job');
    for (const job of jobListing.rows) {
      if (
        typeof job.name !== 'string' ||
        job.name === '' ||
        typeof job.status !== 'string' ||
        (run.status === 'completed' && job.status !== 'completed') ||
        (job.status === 'completed' && typeof job.conclusion !== 'string') ||
        !positiveId(job.run_id) ||
        String(job.run_id) !== String(run.id) ||
        (job.head_sha !== undefined && job.head_sha !== run.head_sha) ||
        (job.run_attempt !== undefined && job.run_attempt !== run.run_attempt)
      )
        throw new Error('job inventory has malformed or mismatched run details');
    }
    truncated ||= jobListing.truncated;
    runs.push({
      id: run?.id ?? id,
      attempt: run?.run_attempt,
      workflow: workflowPath(run),
      event: run?.event,
      branch: run?.head_branch,
      headSha: run?.head_sha,
      status: run?.status,
      conclusion: run?.conclusion,
      jobs: jobListing.rows.map((job) => ({ name: job?.name, status: job?.status, conclusion: job?.conclusion })),
    });
  }
  return { runs, truncated };
}

/** An ancestry function that answers from a table of `[ancestor, descendant, answer]`, and `null` for anything not listed. */
export function tableAncestry(table) {
  const known = new Map();
  for (const [ancestor, descendant, answer] of Array.isArray(table) ? table : [])
    known.set(`${ancestor}>${descendant}`, answer);
  return (ancestor, descendant) =>
    known.has(`${ancestor}>${descendant}`) ? known.get(`${ancestor}>${descendant}`) : null;
}

export function main(
  argv,
  { git, getJson, now = new Date().toISOString(), out = console.log, readFile = readFileSync } = {}
) {
  let flags;
  try {
    flags = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(
      `${error.message}\n\nusage: node scripts/delivery-receipt.mjs --ticket PEWORK-n --candidate <sha> [--github OWNER/REPO --run ID --require NAME] [--observations file.json] [--json]`
    );
    return 2;
  }
  const base = {
    ticket: flags.ticket,
    attempt: flags.attempt ? Number(flags.attempt) : null,
    candidate: flags.candidate,
    now,
  };
  const expect = {};
  if (flags.workflow) expect.workflow = flags.workflow;
  if (flags.event) expect.event = flags.event;
  if (flags.branch) expect.branch = flags.branch;
  let input;
  if (flags.observations) {
    const file = JSON.parse(readFile(resolve(flags.observations), 'utf8'));
    input = {
      ...base,
      observed: file.observed ?? {},
      isAncestor: tableAncestry(file.ancestry),
      ci: {
        ...file.ci,
        required: [...(file.ci?.required ?? []), ...flags.require],
        expect: { ...file.ci?.expect, ...expect },
      },
    };
  } else {
    const run = git ?? createGit({ cwd: flags.repo ? resolve(flags.repo) : process.cwd() });
    const observed = {
      local: observeLocal(run, now),
      origin: observeRemote(run, flags.origin ?? 'origin', now),
      mirror: observeRemote(run, flags.mirror ?? 'mirror', now),
    };
    let ci = { access: 'unavailable', required: flags.require, runs: [], expect };
    if (flags.github) {
      const fetch = getJson ?? ((endpoint) => runGhApi(endpoint, flags.github));
      try {
        const collected = collectRuns({
          github: flags.github,
          runIds: flags.run,
          candidate: flags.candidate,
          getJson: fetch,
        });
        ci = {
          access: 'direct',
          required: flags.require,
          runs: collected.runs,
          truncated: collected.truncated,
          expect,
        };
      } catch (error) {
        // A repository this observer cannot read (404, private, no auth, no gh, a run that is not visible) says nothing
        // about the candidate: report CI as unavailable, with the one-line reason, and still print the git half of the
        // receipt. Partial runs are dropped on purpose: a list that stopped half way would read as "no run carries this".
        ci = {
          access: 'unavailable',
          required: flags.require,
          runs: [],
          expect,
          unavailableReason: error instanceof Error ? error.message : String(error),
        };
      }
    }
    input = { ...base, observed, isAncestor: gitAncestry(run), ci };
  }
  const receipt = buildDeliveryReceipt(input);
  out(flags.json ? JSON.stringify(receipt, null, 2) : renderDeliveryReceipt(receipt));
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
