#!/usr/bin/env node
/**
 * One short answer to "what failed in this CI run, and is any of it mine?".
 *
 *   node scripts/ci-brief.mjs <sha-or-run-id> [--base <sha-or-run-id>] [--repo OWNER/NAME] [--max N]
 *
 * A failed run's raw log is hundreds of kilobytes; reading it into an agent's context is the
 * most expensive way to learn five test names. This reads the run and each completed red job
 * through `gh`, keeps raw logs out of the output, and prints the verdict first, then the jobs that are not green, the
 * distinct failing and flaky test titles, and the most common error lines. With `--base` the
 * same is read for a second run and each failure is classed NEW (only in the first), COMMON
 * (in both) or FIXED (only in the base), which is the comparison the Done rule asks for: a red
 * result is evidence only when the same failure reproduces on the comparable base.
 *
 * Titles are keyed by project, file and full title, never by line, so an unrelated edit that
 * moves a test does not turn a COMMON failure into a NEW one, and two tests whose titles share
 * a long prefix are never merged.
 *
 * A log that could not be read is never a pass: when `gh` cannot return a failed job's log the
 * brief says so and the verdict is NOT ACCEPTABLE. A red job with no parsed test failure is
 * listed as unattributed, because its cause has to be read by hand.
 *
 * Exit: 0 when the verdict is ACCEPTABLE (green; or, with --base, nothing new and nothing
 * unread), 1 when it is not, 2 when a run cannot be resolved. Exit 0 can therefore mean a red
 * run whose every failure is COMMON with the base; read the verdict line, not only the code.
 */
import { spawnSync } from 'node:child_process';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { redactEvidence } from './lib/evidence-redaction.mjs';

const DEFAULT_REPO = 'Bohdanus/ph';
const DEFAULT_MAX_LINES = 40;
const DISPLAY_WIDTH = 150;
const LIST_CAP = 15;
const COMMON_CAP = 8;
const FLAKY_CAP = 5;
const MAX_FAILED_JOB_LOGS = 20;
const MAX_JOB_LOG_BYTES = 8 * 1024 * 1024;
const GH_COMMAND_TIMEOUT_MS = 30_000;
const MAX_JOB_LOG_READ_BUDGET_MS = 60_000;
// Colour codes arrive as the escape byte, and from Windows runners as the two characters `^[`.
const ANSI = /(?:\u001b|\^\[)\[[0-9;]*m/g;
const TIMESTAMP = /^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z\s?/;
const SUITE_LOAD_TITLE = '(suite failed to load)';

/** @param {string} text */
export const stripAnsi = (text) => text.replace(ANSI, '');

const shorten = (text) => (text.length > DISPLAY_WIDTH ? `${text.slice(0, DISPLAY_WIDTH - 1)}…` : text);

/**
 * A failure's identity: project, forward-slashed file without `:line:col`, and the title
 * without a `(123ms)` suffix. Never truncated; only the display is.
 * @param {string} file @param {string} title @param {string} [project]
 */
export function failureKey(file, title, project = '') {
  const cleanFile = file
    .replaceAll('\\', '/')
    .replace(/:\d+(?::\d+)?$/, '')
    .trim();
  const cleanTitle = title.replace(/\s+\(\d+(?:\.\d+)?m?s\)\s*$/, '').trim();
  return `${project ? `[${project.trim()}] ` : ''}${cleanFile} › ${cleanTitle}`;
}

/**
 * @typedef {{ failed: string[]; flaky: string[]; causes: Array<[string, number]>; jobsWithTests: string[];
 *   jobNamesByFailure: Record<string, string[]> }} Failures
 */

/**
 * Failing and flaky tests, and the most common error lines, from one or more failed-job logs.
 * Playwright is read from its end-of-run summary (`N failed` / `N flaky` headings and the
 * indented `[project] › file:line:col › title` lines under them), which is the only place that
 * tells a failure from a flaky pass; the section ends at the first line that is not a test.
 * Vitest is read from its `FAIL file > title` lines, a `FAIL file` line with no title (a suite
 * that failed to load), and an `Unhandled Errors` banner.
 * @param {string} log
 * @returns {Failures}
 */
export function extractFailures(log) {
  const failed = new Set();
  const flaky = new Set();
  const errors = new Map();
  const jobsWithTests = new Set();
  const jobNamesByFailure = new Map();
  const addFailureJob = (key, job) => {
    let names = jobNamesByFailure.get(key);
    if (!names) jobNamesByFailure.set(key, (names = new Set()));
    names.add(job);
  };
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
    const playwright = /^\s+\[([^\]]+)\] › (\S+?) › (.+)$/.exec(line);
    if (playwright && modeByJob.get(job)) {
      const key = failureKey(playwright[2], playwright[3], playwright[1]);
      (modeByJob.get(job) === 'flaky' ? flaky : failed).add(key);
      if (modeByJob.get(job) === 'failed') {
        jobsWithTests.add(job);
        addFailureJob(key, job);
      }
      continue;
    }
    if (line.trim() !== '') modeByJob.set(job, null);

    const vitest = /^\s*FAIL\s+(?:\|([^|]+)\|\s+)?(\S+)(?: > (.+)| \[ .+ \])?\s*$/.exec(line);
    if (vitest) {
      const key = failureKey(
        vitest[2],
        vitest[3] ? vitest[3].replaceAll(' > ', ' › ') : SUITE_LOAD_TITLE,
        vitest[1] ?? ''
      );
      failed.add(key);
      jobsWithTests.add(job);
      addFailureJob(key, job);
      continue;
    }
    if (/^\s*(?:⎯+\s*)?Unhandled (?:Errors?|Rejections?)\b/.test(line)) {
      const key = `${job || 'log'} › (unhandled error reported)`;
      failed.add(key);
      jobsWithTests.add(job);
      addFailureJob(key, job);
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
  return {
    failed: [...failed].sort(),
    flaky: [...flaky].sort(),
    causes,
    jobsWithTests: [...jobsWithTests],
    jobNamesByFailure: Object.fromEntries(
      [...jobNamesByFailure].sort(([a], [b]) => a.localeCompare(b)).map(([key, names]) => [key, [...names].sort()])
    ),
  };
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
  // A job that has not finished has no conclusion yet (gh gives null or an empty string); it is
  // running, not red, and counting it as red would blame a change for work still in progress.
  const finished = (job) => job.status === 'completed';
  const bad = jobs.filter((job) => finished(job) && job.conclusion !== 'success' && job.conclusion !== 'skipped');
  const running = jobs.filter((job) => !finished(job)).length;
  return {
    ok: jobs.length - bad.length - running,
    running,
    bad: bad.map((job) => `${job.conclusion || job.status} ${normalizeJobName(job.name).slice(0, 70)}`),
    badNames: bad.map((job) => normalizeJobName(job.name)),
  };
}

/**
 * @typedef {{ run: any; head: Failures; jobs: ReturnType<typeof summarizeJobs>;
 *   logStatus: 'ok' | 'partial' | 'missing' | 'none-needed' }} RunReading
 */

const jobTail = (bad) => bad.replace(/^\S+ /, '');
const isCancelledJob = (bad) => bad.startsWith('cancelled ');
const isTimedOutJob = (bad) => bad.startsWith('timed_out ');
const isIncompleteJob = (bad) => isCancelledJob(bad) || isTimedOutJob(bad);
const isIncompleteRun = (run) => ['cancelled', 'timed_out'].includes(run.conclusion);
const isRunOnlyIncomplete = (reading) => isIncompleteRun(reading.run) && !reading.jobs.bad.some(isIncompleteJob);
const normalizeJobName = (name) => String(name).replace(/\s+/g, ' ').trim();
const normalizeJobFamilyName = (name) => {
  const normalized = normalizeJobName(name).replace(/\bshard\s+\d+(?:\s+of\s+\d+)?\b/gi, 'shard');
  return normalized.replace(/^(e2e\s*\([^,]+,\s*[^,]+),\s*\d+,\s*\d+(?=,)/i, '$1, <shard>, <shards>');
};
const jobDisplayAt = (bad) => normalizeJobName(jobTail(bad));
const jobNameAt = (jobs, index, bad) => {
  const displayed = jobDisplayAt(bad);
  const candidate = jobs.badNames?.length === jobs.bad.length ? jobs.badNames[index] : undefined;
  if (typeof candidate !== 'string') return null;
  const fullName = normalizeJobName(candidate);
  const samePrefixCount = jobs.badNames.filter(
    (name) => typeof name === 'string' && normalizeJobName(normalizeJobName(name).slice(0, 70)) === displayed
  ).length;
  if (samePrefixCount !== 1) return null;
  return normalizeJobName(fullName.slice(0, 70)) === displayed ? fullName : null;
};
const unreadLog = (reading) => reading.logStatus === 'partial' || reading.logStatus === 'missing';

const sourceMatchesIncompleteJob = (source, { fullName, displayed }) =>
  fullName
    ? normalizeJobFamilyName(fullName) === normalizeJobFamilyName(source)
    : normalizeJobName(source.slice(0, 70)) === displayed;
const failureSourcesMatchOnlyIncompleteJobs = (failures, key, incompleteJobs) => {
  const sources = failures.jobNamesByFailure?.[key];
  return Boolean(
    sources?.length && sources.every((source) => incompleteJobs.some((job) => sourceMatchesIncompleteJob(source, job)))
  );
};
const failureSourcesOverlapIncompleteJobs = (failures, key, incompleteJobs) => {
  const sources = failures.jobNamesByFailure?.[key];
  return Boolean(
    sources?.length && sources.some((source) => incompleteJobs.some((job) => sourceMatchesIncompleteJob(source, job)))
  );
};

/** Failures that may have come from an interrupted matching job are unclassified. */
function compareRunFailures(head, base) {
  const comparison = compareFailures(head.head.failed, base.head.failed);
  const incompleteBaseJobs = base.jobs.bad.flatMap((bad, index) =>
    isIncompleteJob(bad)
      ? [
          {
            fullName: jobNameAt(base.jobs, index, bad),
            displayed: jobDisplayAt(bad),
          },
        ]
      : []
  );
  const incompleteHeadJobs = head.jobs.bad.flatMap((bad, index) =>
    isIncompleteJob(bad)
      ? [
          {
            fullName: jobNameAt(head.jobs, index, bad),
            displayed: jobDisplayAt(bad),
          },
        ]
      : []
  );
  const uncompared = [];
  const added = comparison.added.filter((key) => {
    // Keep an observed head failure new unless its provenance proves that every occurrence
    // corresponds to an interrupted base job.
    if (!isRunOnlyIncomplete(base) && !failureSourcesMatchOnlyIncompleteJobs(head.head, key, incompleteBaseJobs))
      return true;
    uncompared.push(key);
    return false;
  });
  const fixed = comparison.fixed.filter((key) => {
    // Missing output from an interrupted head job cannot prove that a baseline failure is fixed.
    const sources = base.head.jobNamesByFailure?.[key];
    const mayHaveBeenInterrupted =
      isRunOnlyIncomplete(head) ||
      (incompleteHeadJobs.length > 0 &&
        (!sources?.length || failureSourcesOverlapIncompleteJobs(base.head, key, incompleteHeadJobs)));
    if (!mayHaveBeenInterrupted) return true;
    uncompared.push(key);
    return false;
  });
  return {
    ...comparison,
    added,
    fixed,
    uncompared,
  };
}

/** Red jobs absent from complete base jobs; uncertain truncated-name matches are listed separately. */
function compareRunJobs(head, base) {
  const baseJobs = [];
  base.jobs.bad.forEach((bad, index) => {
    baseJobs.push({
      fullName: jobNameAt(base.jobs, index, bad),
      displayed: jobDisplayAt(bad),
      incomplete: isIncompleteJob(bad),
    });
  });
  const added = [];
  const uncompared = [];

  head.jobs.bad.forEach((bad, index) => {
    if (isIncompleteJob(bad)) return;
    const identity = { fullName: jobNameAt(head.jobs, index, bad), displayed: jobDisplayAt(bad) };
    if (!identity.fullName) {
      uncompared.push(jobTail(bad));
      return;
    }

    const exactMatches = baseJobs.filter(({ fullName }) => fullName === identity.fullName);
    if (exactMatches.some(({ incomplete }) => incomplete)) {
      uncompared.push(jobTail(bad));
    } else if (isRunOnlyIncomplete(base)) {
      uncompared.push(jobTail(bad));
    } else if (exactMatches.length === 0 && baseJobs.some(({ displayed }) => displayed === identity.displayed)) {
      uncompared.push(jobTail(bad));
    } else if (exactMatches.length === 0) {
      added.push(jobTail(bad));
    }
  });

  return { added, uncompared };
}

/**
 * The verdict, in one place, so the text and the exit code cannot disagree.
 * @param {RunReading} head @param {RunReading} [base]
 * @returns {{ acceptable: boolean; reasons: string[] }}
 */
export function assess(head, base) {
  const reasons = [];
  if (head.run.status !== 'completed') reasons.push(`the run is ${head.run.status}, not completed`);
  if (unreadLog(head)) reasons.push(`the failed log was ${head.logStatus}: counts may be incomplete`);
  const cancelledHeadJobs = head.jobs.bad.filter(isCancelledJob);
  if (cancelledHeadJobs.length)
    reasons.push(`${cancelledHeadJobs.length} job(s) were cancelled; evidence is incomplete`);
  const timedOutHeadJobs = head.jobs.bad.filter(isTimedOutJob);
  if (timedOutHeadJobs.length) reasons.push(`${timedOutHeadJobs.length} job(s) timed out; evidence is incomplete`);
  if (!cancelledHeadJobs.length && !timedOutHeadJobs.length && isIncompleteRun(head.run))
    reasons.push(`the run concluded ${head.run.conclusion}; evidence is incomplete`);
  if (!base) {
    if (head.run.conclusion !== 'success') reasons.push(`the run concluded ${head.run.conclusion ?? 'unknown'}`);
  } else {
    if (base.run.status !== 'completed')
      reasons.push(`the base run is ${base.run.status ?? 'unknown'}, not completed; comparison is incomplete`);
    if (unreadLog(base)) reasons.push(`the base's failed log was ${base.logStatus}: the comparison is unreliable`);
    const cancelledBaseJobs = base.jobs.bad.filter(isCancelledJob);
    if (cancelledBaseJobs.length)
      reasons.push(`the base has ${cancelledBaseJobs.length} cancelled job(s); comparison is incomplete`);
    const timedOutBaseJobs = base.jobs.bad.filter(isTimedOutJob);
    if (timedOutBaseJobs.length)
      reasons.push(`the base has ${timedOutBaseJobs.length} timed-out job(s); comparison is incomplete`);
    if (!cancelledBaseJobs.length && !timedOutBaseJobs.length && isIncompleteRun(base.run))
      reasons.push(`the base run concluded ${base.run.conclusion}; comparison is incomplete`);
    const added = compareRunFailures(head, base).added;
    if (added.length) reasons.push(`${added.length} failure(s) are not on the base`);
    const jobComparison = compareRunJobs(head, base);
    if (jobComparison.uncompared.length)
      reasons.push(`${jobComparison.uncompared.length} job(s) could not be compared to the base`);
    if (jobComparison.added.length)
      reasons.push(`${jobComparison.added.length} job(s) are red here but not on the base`);
  }
  return { acceptable: reasons.length === 0, reasons };
}

const capList = (prefix, items, cap) => {
  const shown = items.slice(0, cap).map((item) => `  ${prefix} ${shorten(item)}`);
  if (items.length > cap) shown.push(`  ${prefix} ... ${items.length - cap} more`);
  return shown;
};

/** @param {{ head: RunReading; base?: RunReading; maxLines?: number }} input */
export function formatBrief({ head, base, maxLines = DEFAULT_MAX_LINES }) {
  const label = (r) =>
    `${r.databaseId} ${r.workflowName ?? 'CI'} ${r.event ?? ''} ${String(r.headSha ?? '').slice(0, 9)} ${r.status}/${r.conclusion ?? '-'}`.replace(
      /\s+/g,
      ' '
    );
  const verdict = assess(head, base);
  const lines = [`run ${label(head.run)}`];
  const acceptedWord =
    head.run.conclusion === 'success'
      ? 'ACCEPTABLE'
      : 'ACCEPTABLE AS BASELINE (still red, but nothing new against the base)';
  lines.push(`verdict: ${verdict.acceptable ? acceptedWord : `NOT ACCEPTABLE (${verdict.reasons.join('; ')})`}`);
  if (unreadLog(head)) lines.push(`WARNING: failed log ${head.logStatus} for this run; lists below may be incomplete`);
  if (base && unreadLog(base))
    lines.push(`WARNING: failed log ${base.logStatus} for the base run; the comparison may be wrong`);
  lines.push(
    `jobs: ${head.jobs.ok} ok, ${head.jobs.bad.length} not ok${head.jobs.running ? `, ${head.jobs.running} still running` : ''}${head.jobs.bad.length ? ':' : ''}`
  );
  lines.push(...capList('', head.jobs.bad, 12).map((line) => line.replace('   ', '  ')));
  lines.push(
    `tests: ${head.head.failed.length} failing, ${head.head.flaky.length} flaky (distinct, by project, file and title)`
  );
  if (base) {
    const cmp = compareRunFailures(head, base);
    lines.push(
      `base run ${label(base.run)}: NEW ${cmp.added.length}, COMMON ${cmp.common.length}, FIXED ${cmp.fixed.length}, UNCOMPARED ${cmp.uncompared.length} (fixed not listed)`
    );
    lines.push(
      ...capList('NEW   ', cmp.added, LIST_CAP),
      ...capList('COMMON', cmp.common, COMMON_CAP),
      ...capList('UNCOMPARED', cmp.uncompared, COMMON_CAP)
    );
    const jobComparison = compareRunJobs(head, base);
    lines.push(
      `jobs red here but not on the base: ${jobComparison.added.length}${jobComparison.added.length ? ` (${jobComparison.added.join('; ')})` : ''}`
    );
    if (jobComparison.uncompared.length) {
      lines.push(
        `jobs UNCOMPARED with the base: ${jobComparison.uncompared.length} (${jobComparison.uncompared.join('; ')})`
      );
    }
  } else {
    lines.push(...capList('FAIL ', head.head.failed, LIST_CAP));
  }
  lines.push(...capList('flaky', head.head.flaky, FLAKY_CAP));
  const attributed = new Set(head.head.jobsWithTests);
  const unattributed = head.jobs.badNames.filter((name) => !attributed.has(name));
  if (unattributed.length) {
    lines.push(
      `no failing test parsed for ${unattributed.length} red job(s), read their logs by hand: ${unattributed.map((name) => name.slice(0, 40)).join('; ')}`
    );
  }
  if (head.head.causes.length)
    lines.push(`common errors: ${head.head.causes.map(([text, count]) => `${count}x ${text}`).join(' | ')}`);
  if (lines.length > maxLines) {
    const dropped = lines.length - (maxLines - 1);
    return redactEvidence(
      [...lines.slice(0, maxLines - 1), `... ${dropped} more lines dropped (--max ${maxLines})`].join('\n')
    );
  }
  return redactEvidence(lines.join('\n'));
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

/** @typedef {(args: string[], timeoutMs?: number) => { status: number | null; stdout: string; stderr: string }} RunGh */

/** @type {RunGh} */
const defaultRunGh = (args, timeoutMs = GH_COMMAND_TIMEOUT_MS) => {
  const isJobLog = args.some((arg) => /^\/repos\/[^/]+\/[^/]+\/actions\/jobs\/\d+\/logs$/.test(arg));
  const result = spawnSync('gh', args, {
    encoding: 'utf8',
    maxBuffer: isJobLog ? MAX_JOB_LOG_BYTES : 8 * 1024 * 1024,
    timeout: timeoutMs,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? result.error?.message ?? '',
  };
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

/**
 * @param {string} target @param {string} repo @param {RunGh} runGh
 * @returns {RunReading}
 */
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
  /** @type {Failures} */
  let head = { failed: [], flaky: [], causes: [], jobsWithTests: [], jobNamesByFailure: {} };
  let logStatus = /** @type {RunReading['logStatus']} */ ('none-needed');
  // Completed jobs publish their own logs before the containing matrix workflow finishes.
  // Read only those jobs, with an 8 MiB per-log bound, so an active run can already be triaged.
  const failedJobs = (run.jobs ?? []).filter(
    (job) =>
      job.status === 'completed' &&
      job.conclusion !== 'success' &&
      job.conclusion !== 'skipped' &&
      job.conclusion !== 'cancelled'
  );
  if (failedJobs.length) {
    const failed = new Set();
    const flaky = new Set();
    const jobsWithTests = new Set();
    const jobNamesByFailure = new Map();
    const causes = new Map();
    let captured = 0;
    let unavailable = 0;
    const jobsToRead = failedJobs.slice(0, MAX_FAILED_JOB_LOGS);
    const logReadStarted = Date.now();
    for (let index = 0; index < jobsToRead.length; index += 1) {
      const job = jobsToRead[index];
      const remainingMs = MAX_JOB_LOG_READ_BUDGET_MS - (Date.now() - logReadStarted);
      if (remainingMs <= 0) {
        unavailable += jobsToRead.length - index;
        break;
      }
      const jobId = job.databaseId ?? job.id;
      if (!Number.isSafeInteger(Number(jobId)) || Number(jobId) < 1) {
        unavailable += 1;
        continue;
      }
      const logged = runGh(
        ['api', '--allow-escape-sequences', `/repos/${repo}/actions/jobs/${jobId}/logs`],
        Math.min(GH_COMMAND_TIMEOUT_MS, remainingMs)
      );
      const hasLogText = Boolean(logged.stdout.trim());
      if (logged.status !== 0 || !hasLogText) {
        unavailable += 1;
      }
      if (!hasLogText) continue;
      captured += 1;
      const jobName = normalizeJobName(job.name ?? 'unknown job');
      const prefixedLog = logged.stdout
        .split(/\r?\n/)
        .map((line) => `${jobName}\t\t${line}`)
        .join('\n');
      const parsed = extractFailures(prefixedLog);
      for (const item of parsed.failed) failed.add(item);
      for (const item of parsed.flaky) flaky.add(item);
      for (const item of parsed.jobsWithTests) jobsWithTests.add(item);
      for (const [failure, names] of Object.entries(parsed.jobNamesByFailure)) {
        let sources = jobNamesByFailure.get(failure);
        if (!sources) jobNamesByFailure.set(failure, (sources = new Set()));
        for (const name of names) sources.add(name);
      }
      for (const [message, count] of parsed.causes) causes.set(message, (causes.get(message) ?? 0) + count);
    }
    head = {
      failed: [...failed].sort(),
      flaky: [...flaky].sort(),
      causes: [...causes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 4),
      jobsWithTests: [...jobsWithTests].sort(),
      jobNamesByFailure: Object.fromEntries(
        [...jobNamesByFailure]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([failure, names]) => [failure, [...names].sort()])
      ),
    };
    logStatus = unavailable || failedJobs.length > MAX_FAILED_JOB_LOGS ? (captured ? 'partial' : 'missing') : 'ok';
  }
  return { run, head, jobs, logStatus };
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
    process.stdout.write(`${formatBrief({ head, base, maxLines: options.max })}\n`);
    return assess(head, base).acceptable ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
}

if (isEntryPoint(import.meta.url)) process.exitCode = main(process.argv.slice(2));
