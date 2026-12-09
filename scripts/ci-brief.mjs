#!/usr/bin/env node
/**
 * One short answer to "what failed in this CI run, and is any of it mine?".
 *
 *   node scripts/ci-brief.mjs <sha-or-run-id> [--base <sha-or-run-id>] [--repo OWNER/NAME] [--max N]
 *
 * A failed run's raw log is hundreds of kilobytes; reading it into an agent's context is the
 * most expensive way to learn five test names. This reads the run through `gh`, keeps the
 * log out of the output, and prints the jobs that are not green, the distinct failing and
 * flaky test titles, and the most common error lines. With `--base` the same is read for a
 * second run and each failure is classed NEW (only in the first), COMMON (in both) or FIXED
 * (only in the base), which is the comparison the Done rule asks for: a red result is
 * evidence only when the same failure reproduces on the comparable base.
 *
 * Titles are keyed by file and title, never by line, so an unrelated edit that moves a test
 * does not turn a COMMON failure into a NEW one.
 *
 * Exit: 0 when the run is green (or, with --base, has no NEW failure and no red job it did
 * not already have), 1 when it is not, 2 when a run cannot be resolved.
 */
import { spawnSync } from 'node:child_process';
import { isEntryPoint } from './lib/entrypoint.mjs';

const DEFAULT_REPO = 'Bohdanus/ph';
const DEFAULT_MAX_LINES = 40;
const MAX_TITLE = 150;
// Colour codes arrive as the escape byte, and from Windows runners as the two characters `^[`.
const ANSI = /(?:\u001b|\^\[)\[[0-9;]*m/g;
const TIMESTAMP = /^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z\s?/;

/** @param {string} text */
export const stripAnsi = (text) => text.replace(ANSI, '');

/**
 * A failure's identity: forward slashes, no `:line:col`, no `(123ms)` suffix, bounded.
 * @param {string} file @param {string} title
 */
export function failureKey(file, title) {
  const cleanFile = file
    .replaceAll('\\', '/')
    .replace(/:\d+(?::\d+)?$/, '')
    .trim();
  const cleanTitle = title.replace(/\s+\(\d+(?:\.\d+)?m?s\)\s*$/, '').trim();
  return `${cleanFile} › ${cleanTitle}`.slice(0, MAX_TITLE);
}

/**
 * Failing and flaky tests, and the most common error lines, from a `gh run view --log-failed`
 * dump. Playwright is read from its end-of-run summary (`N failed` / `N flaky` headings and the
 * indented `[project] › file:line:col › title` lines under them), which is the only place that
 * tells a failure from a flaky pass; vitest is read from its `FAIL file > title` lines.
 * @param {string} log
 * @returns {{ failed: string[]; flaky: string[]; causes: Array<[string, number]> }}
 */
export function extractFailures(log) {
  const failed = new Set();
  const flaky = new Set();
  const errors = new Map();
  /** Playwright's section heading is per job, and jobs interleave in a combined log. */
  const modeByJob = new Map();
  for (const rawLine of stripAnsi(log).split('\n')) {
    const parts = rawLine.replace(/\r$/, '').split('\t');
    const job = parts.length >= 3 ? parts[0] : '';
    const line = (parts.length >= 3 ? parts.slice(2).join('\t') : rawLine).replace(TIMESTAMP, '');

    const heading = /^\s*(?:##\[notice\])?\s*(\d+) (failed|flaky|passed|skipped|interrupted|did not run)\b/.exec(line);
    if (heading) {
      modeByJob.set(
        job,
        heading[2] === 'failed' || heading[2] === 'interrupted' ? 'failed' : heading[2] === 'flaky' ? 'flaky' : null
      );
      continue;
    }
    const playwright = /^\s+\[[^\]]+\] › (\S+?) › (.+)$/.exec(line);
    if (playwright && modeByJob.get(job)) {
      (modeByJob.get(job) === 'flaky' ? flaky : failed).add(failureKey(playwright[1], playwright[2]));
      continue;
    }
    const vitest = /^\s*FAIL\s+(\S+) > (.+)$/.exec(line);
    if (vitest) {
      failed.add(failureKey(vitest[1], vitest[2].replaceAll(' > ', ' › ')));
      continue;
    }
    const error = /\bError: (.{3,110})/.exec(line);
    if (error && !line.includes('##[error]Process completed')) {
      const text = error[1].trim();
      errors.set(text, (errors.get(text) ?? 0) + 1);
    }
  }
  for (const key of flaky) if (failed.has(key)) flaky.delete(key);
  const causes = [...errors].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 4);
  return { failed: [...failed].sort(), flaky: [...flaky].sort(), causes };
}

/**
 * @param {Iterable<string>} head @param {Iterable<string>} base
 * @returns {{ added: string[]; common: string[]; fixed: string[] }}
 */
export function compareFailures(head, base) {
  const headSet = new Set(head);
  const baseSet = new Set(base);
  return {
    added: [...headSet].filter((key) => !baseSet.has(key)).sort(),
    common: [...headSet].filter((key) => baseSet.has(key)).sort(),
    fixed: [...baseSet].filter((key) => !headSet.has(key)).sort(),
  };
}

/** @param {Array<{ name: string; conclusion: string | null; status: string }>} jobs */
export function summarizeJobs(jobs) {
  const bad = jobs.filter((job) => job.conclusion !== 'success' && job.conclusion !== 'skipped');
  return {
    ok: jobs.length - bad.length,
    bad: bad.map((job) => `${job.conclusion ?? job.status} ${job.name.replace(/\s+/g, ' ').slice(0, 70)}`),
  };
}

/**
 * @param {{ run: any; head: ReturnType<typeof extractFailures>; jobs: ReturnType<typeof summarizeJobs>;
 *   base?: { run: any; head: ReturnType<typeof extractFailures>; jobs: ReturnType<typeof summarizeJobs> };
 *   maxLines?: number }} input
 */
export function formatBrief({ run, head, jobs, base, maxLines = DEFAULT_MAX_LINES }) {
  const lines = [];
  const label = (r) =>
    `${r.databaseId} ${r.workflowName ?? 'CI'} ${r.event ?? ''} ${String(r.headSha ?? '').slice(0, 9)} ${r.status}/${r.conclusion ?? '-'}`.replace(
      /\s+/g,
      ' '
    );
  lines.push(`run ${label(run)}`);
  lines.push(`jobs: ${jobs.ok} ok, ${jobs.bad.length} not ok${jobs.bad.length ? ':' : ''}`);
  for (const bad of jobs.bad) lines.push(`  ${bad}`);
  lines.push(`tests: ${head.failed.length} failing, ${head.flaky.length} flaky (distinct, by file and title)`);
  if (base) {
    const failedCmp = compareFailures(head.failed, base.head.failed);
    lines.push(
      `base run ${label(base.run)}: NEW ${failedCmp.added.length}, COMMON ${failedCmp.common.length}, FIXED ${failedCmp.fixed.length}`
    );
    for (const key of failedCmp.added) lines.push(`  NEW    ${key}`);
    for (const key of failedCmp.common) lines.push(`  COMMON ${key}`);
    for (const key of failedCmp.fixed) lines.push(`  FIXED  ${key}`);
    const baseBad = new Set(base.jobs.bad.map((bad) => bad.replace(/^\S+ /, '')));
    const newBad = jobs.bad.filter((bad) => !baseBad.has(bad.replace(/^\S+ /, '')));
    lines.push(
      `jobs red here but not on the base: ${newBad.length}${newBad.length ? ` (${newBad.map((bad) => bad.replace(/^\S+ /, '')).join('; ')})` : ''}`
    );
  } else {
    for (const key of head.failed) lines.push(`  FAIL  ${key}`);
  }
  for (const key of head.flaky) lines.push(`  flaky ${key}`);
  if (head.causes.length)
    lines.push(`common errors: ${head.causes.map(([text, count]) => `${count}x ${text}`).join(' | ')}`);
  if (lines.length > maxLines) {
    const dropped = lines.length - (maxLines - 1);
    return [...lines.slice(0, maxLines - 1), `... ${dropped} more lines dropped (--max ${maxLines})`].join('\n');
  }
  return lines.join('\n');
}

/**
 * Whether the brief says this run is acceptable evidence: green, or with a base, nothing new.
 * @param {{ run: any; head: ReturnType<typeof extractFailures>; jobs: ReturnType<typeof summarizeJobs>; base?: any }} input
 */
export function isAcceptable({ run, head, jobs, base }) {
  if (run.status !== 'completed') return false;
  if (!base) return run.conclusion === 'success';
  const failedCmp = compareFailures(head.failed, base.head.failed);
  const baseBad = new Set(base.jobs.bad.map((bad) => bad.replace(/^\S+ /, '')));
  return failedCmp.added.length === 0 && jobs.bad.every((bad) => baseBad.has(bad.replace(/^\S+ /, '')));
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  const options = { target: '', base: '', repo: DEFAULT_REPO, max: DEFAULT_MAX_LINES };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base') options.base = argv[++i] ?? '';
    else if (arg === '--repo') options.repo = argv[++i] ?? '';
    else if (arg === '--max') options.max = Number(argv[++i]);
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (!options.target) options.target = arg;
    else throw new Error(`unexpected argument ${arg}`);
  }
  if (!options.target)
    throw new Error('usage: ci-brief.mjs <sha-or-run-id> [--base <sha-or-run-id>] [--repo OWNER/NAME] [--max N]');
  if (!Number.isInteger(options.max) || options.max < 5) throw new Error('--max must be an integer of at least 5');
  if (!/^[\w.-]+\/[\w.-]+$/.test(options.repo)) throw new Error('--repo must look like OWNER/NAME');
  return options;
}

/** @typedef {(args: string[]) => { status: number | null; stdout: string; stderr: string }} RunGh */

/** @type {RunGh} */
const defaultRunGh = (args) => {
  const result = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

/**
 * @param {string} target a run id (digits, 9 or more) or a commit sha
 * @param {string} repo @param {RunGh} runGh
 */
export function resolveRun(target, repo, runGh = defaultRunGh) {
  if (/^\d{9,}$/.test(target)) return { databaseId: Number(target) };
  const listed = runGh([
    'run',
    'list',
    '--repo',
    repo,
    '--commit',
    target,
    '--limit',
    '20',
    '--json',
    'databaseId,workflowName,event,status,conclusion,headSha,createdAt',
  ]);
  if (listed.status !== 0) throw new Error(`gh run list failed: ${listed.stderr.trim().slice(0, 200)}`);
  /** @type {any[]} */
  const runs = JSON.parse(listed.stdout || '[]').filter((run) => run.workflowName === 'CI');
  const preferred = runs.filter((run) => run.event === 'push');
  const pool = preferred.length ? preferred : runs;
  if (!pool.length)
    throw new Error(`no CI run found for ${target} in ${repo} (give a full 40-character sha or a run id)`);
  return pool.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
}

/** @param {string} target @param {string} repo @param {RunGh} runGh */
export function readRun(target, repo, runGh = defaultRunGh) {
  const resolved = resolveRun(target, repo, runGh);
  const viewed = runGh([
    'run',
    'view',
    String(resolved.databaseId),
    '--repo',
    repo,
    '--json',
    'databaseId,workflowName,event,status,conclusion,headSha,jobs',
  ]);
  if (viewed.status !== 0) throw new Error(`gh run view failed: ${viewed.stderr.trim().slice(0, 200)}`);
  const run = JSON.parse(viewed.stdout);
  const jobs = summarizeJobs(run.jobs ?? []);
  let head = { failed: [], flaky: [], causes: [] };
  if (jobs.bad.length) {
    const logged = runGh(['run', 'view', String(run.databaseId), '--repo', repo, '--log-failed']);
    if (logged.status === 0) head = extractFailures(logged.stdout);
  }
  return { run, head, jobs };
}

/** @param {string[]} argv @param {RunGh} runGh */
export function main(argv, runGh = defaultRunGh) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  try {
    const head = readRun(options.target, options.repo, runGh);
    const base = options.base ? readRun(options.base, options.repo, runGh) : undefined;
    process.stdout.write(`${formatBrief({ ...head, base, maxLines: options.max })}\n`);
    return isAcceptable({ ...head, base }) ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
}

if (isEntryPoint(import.meta.url)) process.exitCode = main(process.argv.slice(2));
