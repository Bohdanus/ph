#!/usr/bin/env node
/**
 * One short answer to "what failed in this CI run, and is any of it mine?".
 *
 *   node scripts/ci-brief.mjs <sha-or-run-id> [--attempt N] [--base <sha-or-run-id>] [--base-attempt N]
 *     [--repo OWNER/NAME] [--max N]
 *
 * A failed run's raw log is hundreds of kilobytes; reading it into an agent's context is the
 * most expensive way to learn five test names. This reads the run and each completed red job
 * through `gh`, keeps raw logs out of the output, and prints the verdict first, then the jobs that are not green, the
 * distinct failing and flaky test titles, and the most common error lines. With `--base` the
 * same is read for a second run and each failing test is classed NEW (only in the first), COMMON
 * (in both) or ABSENT (only in the base; a test can also be absent because it was skipped, so this
 * is not proof of a fix).
 *
 * A COMMON name is not yet a common failure. The Done rule accepts a red result only when the same
 * failure reproduces on the comparable base, so the mechanisms are compared as well: error class,
 * message, source line and platform. Only SAME is accepted. CHANGED, NEW and INCOMPARABLE (the base
 * has it only on another platform or browser) are refused, and so is UNKNOWN: a red job or test whose
 * cause the log does not state completely.
 *
 * Titles are keyed by project, file and full title, never by line, so an unrelated edit that
 * moves a test does not turn a COMMON failure into a NEW one, and two tests whose titles share
 * a long prefix are never merged.
 *
 * One run is always read at one attempt: `--attempt` / `--base-attempt`, or else the latest at the
 * time of the first call. Jobs come from that attempt's own inventory, so a rerun that starts
 * meanwhile cannot mix in, and a job or run whose identity disagrees is an error, not evidence.
 * The jobs that a partial rerun carried over from an earlier attempt are counted and reported.
 *
 * A log that could not be read is never a pass: when `gh` cannot return a failed job's log the
 * brief says so and the verdict is NOT ACCEPTABLE. A red job with no parsed test failure is
 * listed as unattributed, because its cause has to be read by hand.
 *
 * Exit: 0 when the verdict is ACCEPTABLE (green; or, with --base, nothing new, nothing
 * unread and every failure mechanism the same), 1 when it is not, 2 when a run cannot be resolved. Exit 0 can therefore mean a red
 * run whose every failure has the same mechanism on the base; read the verdict line, not only the code.
 */
import { spawnSync } from 'node:child_process';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { compareMechanisms } from './lib/ci-failure-comparison.mjs';
import {
  extractFailureEvidence,
  failureKey,
  stripAnsi,
  SUITE_LOAD_TITLE,
  TIMESTAMP,
} from './lib/ci-failure-evidence.mjs';
import { redactEvidence } from './lib/evidence-redaction.mjs';

const DEFAULT_REPO = 'Bohdanus/ph';
const DEFAULT_MAX_LINES = 40;
const DISPLAY_WIDTH = 150;
const LIST_CAP = 15;
const COMMON_CAP = 8;
const FLAKY_CAP = 5;
const CAUSE_CAP = 5;
const JOBS_PER_PAGE = 100;
const MAX_JOB_PAGES = 5;
const MAX_FAILED_JOB_LOGS = 20;
const MAX_JOB_LOG_BYTES = 8 * 1024 * 1024;
const GH_COMMAND_TIMEOUT_MS = 30_000;
const MAX_JOB_LOG_READ_BUDGET_MS = 60_000;

const shorten = (text) => (text.length > DISPLAY_WIDTH ? `${text.slice(0, DISPLAY_WIDTH - 1)}…` : text);

export { failureKey, stripAnsi };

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
  // The `ci` gate job is skipped only for a draft pull request, whose heavy jobs do not run.
  const gateSkipped = jobs.some((job) => job.name === 'ci' && job.conclusion === 'skipped');
  return {
    ...(gateSkipped && { gateSkipped }),
    ok: jobs.length - bad.length - running,
    running,
    bad: bad.map((job) => `${job.conclusion || job.status} ${normalizeJobName(job.name).slice(0, 70)}`),
    badNames: bad.map((job) => normalizeJobName(job.name)),
  };
}

/**
 * `total` is GitHub's own job count for the attempt, null when it gave none. `carried` counts the
 * listed jobs that finished before the attempt started: a partial rerun lists them again.
 * @typedef {{ listed: number; total: number | null; complete: boolean; carried: number }} JobCoverage
 */

/**
 * How far one red job's log was read. `omitted` was never requested (log cap or time budget).
 * @typedef {{ id: number; name: string; status: 'complete' | 'partial' | 'missing' | 'omitted'; testsParsed: boolean }} JobLog
 */

/**
 * What a job's log says about each failure, with the identity the comparison needs.
 * @typedef {import('./lib/ci-failure-evidence.mjs').FailureRecord & { jobName: string; environment: string }} Evidence
 */

/**
 * @typedef {{ run: any; head: Failures; jobs: ReturnType<typeof summarizeJobs>;
 *   logStatus: 'ok' | 'partial' | 'missing' | 'none-needed'; coverage?: JobCoverage; jobLogs?: JobLog[];
 *   evidence?: Evidence[] }} RunReading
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

const inventoryIncomplete = (reading) => reading.coverage?.complete === false;
// A startup failure lists no job at all, and a red run can list only green ones. Neither was compared.
// Cancelled and timed-out runs are refused with their own reason already.
const hasNoJobs = ({ run, jobs }) => !isIncompleteRun(run) && jobs.ok + jobs.running + jobs.bad.length === 0;
const redWithoutRedJob = ({ run, jobs, head }) =>
  !isIncompleteRun(run) && run.conclusion !== 'success' && !jobs.bad.length && !head.failed.length;
const inventoryCount = ({ listed, total }) => `${listed} of ${total ?? 'an unknown number of'} jobs listed`;
const logCounts = (jobLogs = []) => {
  const counts = ['complete', 'partial', 'missing', 'omitted']
    .map((status) => [jobLogs.filter((entry) => entry.status === status).length, status])
    .filter(([count]) => count);
  return counts.length ? ` (${counts.map((entry) => entry.join(' ')).join(', ')})` : '';
};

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

/**
 * Red jobs absent from complete base jobs; uncertain truncated-name matches are listed separately.
 * `common` holds the full names of the completed red jobs that are also red on the base.
 */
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
  const common = [];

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
    } else {
      common.push(identity.fullName);
    }
  });

  return { added, uncompared, common };
}

/** @returns {Evidence} a failure whose cause is not known */
const unknownEvidence = (jobId, jobName, testKey = null) => ({
  jobId,
  jobName,
  environment: normalizeJobFamilyName(jobName),
  testKey,
  stepId: null,
  errorClass: null,
  message: null,
  frame: null,
  exitCode: null,
  evidenceLines: { start: 0, end: 0 },
  attribution: 'unknown',
  truncated: false,
});

/**
 * The failure mechanisms of the head against the base. A failing test or red job that has no evidence
 * at all is added as unknown, so a gap cannot pass by being silent. Failures already refused by name
 * (new, or not comparable) are left out.
 */
function compareRunMechanisms(head, base) {
  const evidence = head.evidence ?? [];
  const names = compareRunFailures(head, base);
  const refused = new Set([...names.added, ...names.uncompared]);
  const silentTests = names.common.filter((key) => !evidence.some(({ testKey }) => testKey === key));
  const silentJobs = compareRunJobs(head, base).common.filter(
    (name) => !evidence.some(({ jobName }) => jobName === name)
  );
  const gaps = [
    ...silentTests.map((key) => unknownEvidence(0, '', key)),
    ...silentJobs.map((name) => unknownEvidence(0, name)),
  ];
  return compareMechanisms([...evidence, ...gaps], base.evidence ?? []).filter(({ testKey }) => !refused.has(testKey));
}

const MECHANISM_REASONS = {
  changed: 'failure(s) are on the base with a different cause',
  new: 'failure cause(s) are not on the base',
  incomparable: 'failure(s) are on the base only on another platform or browser',
  unknown: 'failure(s) have no complete cause to compare',
};

/**
 * The verdict, in one place, so the text and the exit code cannot disagree.
 * @param {RunReading} head @param {RunReading} [base]
 * @returns {{ acceptable: boolean; reasons: string[] }}
 */
export function assess(head, base) {
  const reasons = [];
  if (head.run.status !== 'completed') reasons.push(`the run is ${head.run.status}, not completed`);
  if (unreadLog(head)) reasons.push(`the failed log was ${head.logStatus}: counts may be incomplete`);
  if (inventoryIncomplete(head)) reasons.push(`the job inventory is incomplete: ${inventoryCount(head.coverage)}`);
  const cancelledHeadJobs = head.jobs.bad.filter(isCancelledJob);
  if (cancelledHeadJobs.length)
    reasons.push(`${cancelledHeadJobs.length} job(s) were cancelled; evidence is incomplete`);
  const timedOutHeadJobs = head.jobs.bad.filter(isTimedOutJob);
  if (timedOutHeadJobs.length) reasons.push(`${timedOutHeadJobs.length} job(s) timed out; evidence is incomplete`);
  if (!cancelledHeadJobs.length && !timedOutHeadJobs.length && isIncompleteRun(head.run))
    reasons.push(`the run concluded ${head.run.conclusion}; evidence is incomplete`);
  if (hasNoJobs(head)) reasons.push('the run lists no jobs');
  if (head.jobs.gateSkipped) reasons.push('the gate job was skipped (draft pull request): the pipeline did not run');
  if (!base) {
    if (head.run.conclusion !== 'success') reasons.push(`the run concluded ${head.run.conclusion ?? 'unknown'}`);
  } else {
    if (base.run.status !== 'completed')
      reasons.push(`the base run is ${base.run.status ?? 'unknown'}, not completed; comparison is incomplete`);
    if (unreadLog(base)) reasons.push(`the base's failed log was ${base.logStatus}: the comparison is unreliable`);
    if (inventoryIncomplete(base))
      reasons.push(`the base's job inventory is incomplete: ${inventoryCount(base.coverage)}`);
    const cancelledBaseJobs = base.jobs.bad.filter(isCancelledJob);
    if (cancelledBaseJobs.length)
      reasons.push(`the base has ${cancelledBaseJobs.length} cancelled job(s); comparison is incomplete`);
    const timedOutBaseJobs = base.jobs.bad.filter(isTimedOutJob);
    if (timedOutBaseJobs.length)
      reasons.push(`the base has ${timedOutBaseJobs.length} timed-out job(s); comparison is incomplete`);
    if (!cancelledBaseJobs.length && !timedOutBaseJobs.length && isIncompleteRun(base.run))
      reasons.push(`the base run concluded ${base.run.conclusion}; comparison is incomplete`);
    if (redWithoutRedJob(head))
      reasons.push(`the run concluded ${head.run.conclusion ?? 'unknown'} but none of its jobs is red`);
    if (hasNoJobs(base)) reasons.push('the base run lists no jobs; comparison is incomplete');
    else if (redWithoutRedJob(base))
      reasons.push(`the base run concluded ${base.run.conclusion ?? 'unknown'} but none of its jobs is red`);
    const added = compareRunFailures(head, base).added;
    if (added.length) reasons.push(`${added.length} failure(s) are not on the base`);
    const jobComparison = compareRunJobs(head, base);
    if (jobComparison.uncompared.length)
      reasons.push(`${jobComparison.uncompared.length} job(s) could not be compared to the base`);
    if (jobComparison.added.length)
      reasons.push(`${jobComparison.added.length} job(s) are red here but not on the base`);
    const mechanisms = compareRunMechanisms(head, base);
    for (const [status, reason] of Object.entries(MECHANISM_REASONS)) {
      const count = mechanisms.filter((group) => group.status === status).length;
      if (count) reasons.push(`${count} ${reason}`);
    }
  }
  return { acceptable: reasons.length === 0, reasons };
}

const capList = (prefix, items, cap) => {
  const shown = items.slice(0, cap).map((item) => `  ${prefix} ${shorten(item)}`);
  if (items.length > cap) shown.push(`  ${prefix} ... ${items.length - cap} more`);
  return shown;
};

const describeCause = (records) => {
  const causes = records.map(({ message, frame, exitCode }) =>
    [
      message ?? '(not stated in the log)',
      frame?.source && `at ${frame.source}`,
      frame?.position && `(${frame.position})`,
      frame?.callers?.length && `called from ${frame.callers.join(', ')}`,
      exitCode && exitCode !== 1 && `exit code ${exitCode}`,
    ]
      .filter(Boolean)
      .join(' ')
  );
  return [...new Set(causes)].join(' + ').replace(/\s+/g, ' ');
};
const describeMechanism = ({ status, testKey, environment, head, base }) => {
  const where = `${testKey ?? '(no test named)'}${environment ? ` [${environment}]` : ''}`;
  const here = describeCause(head);
  const there = describeCause(base);
  // Start both near the first difference: a long shared prefix would otherwise hide it.
  let same = 0;
  while (same < here.length && here[same] === there[same]) same += 1;
  const from = status === 'changed' && same > DISPLAY_WIDTH / 2 ? same - 40 : 0;
  const cut = (text) => shorten(from ? `…${text.slice(from)}` : text);
  return [
    `  ${status.toUpperCase().padEnd(7)} ${shorten(where)}`,
    `    here: ${cut(here)}`,
    ...(base.length ? [`    base: ${cut(there)}`] : []),
  ];
};

/** @param {{ head: RunReading; base?: RunReading; maxLines?: number }} input */
export function formatBrief({ head, base, maxLines = DEFAULT_MAX_LINES }) {
  const label = (r) =>
    `${r.databaseId} ${r.attempt ? `attempt ${r.attempt}` : ''} ${r.workflowName ?? 'CI'} ${r.event ?? ''} ${String(r.headSha ?? '').slice(0, 9)} ${r.status}/${r.conclusion ?? '-'}`.replace(
      /\s+/g,
      ' '
    );
  const verdict = assess(head, base);
  const lines = [`run ${label(head.run)}`];
  const acceptedWord =
    head.run.conclusion === 'success'
      ? 'ACCEPTABLE'
      : 'ACCEPTABLE AS BASELINE (still red, but every failure has the same cause on the base)';
  lines.push(`verdict: ${verdict.acceptable ? acceptedWord : `NOT ACCEPTABLE (${verdict.reasons.join('; ')})`}`);
  if (unreadLog(head))
    lines.push(
      `WARNING: failed log ${head.logStatus} for this run${logCounts(head.jobLogs)}; lists below may be incomplete`
    );
  if (base && unreadLog(base))
    lines.push(
      `WARNING: failed log ${base.logStatus} for the base run${logCounts(base.jobLogs)}; the comparison may be wrong`
    );
  for (const [which, reading] of Object.entries({ 'this run': head, 'the base run': base })) {
    if (!reading?.coverage) continue;
    const { listed, carried } = reading.coverage;
    if (inventoryIncomplete(reading))
      lines.push(`WARNING: job inventory incomplete for ${which}: ${inventoryCount(reading.coverage)}`);
    if (carried)
      lines.push(
        `${which} is a partial rerun: ${carried} of ${listed} jobs were carried over from an earlier attempt, not run in attempt ${reading.run.attempt}`
      );
  }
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
      `base run ${label(base.run)}: NEW ${cmp.added.length}, COMMON ${cmp.common.length}, ABSENT ${cmp.fixed.length}, UNCOMPARED ${cmp.uncompared.length} (by name; absent is not proof of a fix)`
    );
    lines.push(
      ...capList('NEW   ', cmp.added, LIST_CAP),
      ...capList('COMMON', cmp.common, COMMON_CAP),
      ...capList('UNCOMPARED', cmp.uncompared, COMMON_CAP)
    );
    const mechanisms = compareRunMechanisms(head, base);
    const count = (status) => mechanisms.filter((group) => group.status === status).length;
    lines.push(
      `causes: SAME ${count('common')}, CHANGED ${count('changed')}, NEW ${count('new')}, INCOMPARABLE ${count('incomparable')}, UNKNOWN ${count('unknown')}`
    );
    const refused = mechanisms.filter(({ status }) => status !== 'common');
    lines.push(...refused.slice(0, CAUSE_CAP).flatMap(describeMechanism));
    if (refused.length > CAUSE_CAP) lines.push(`  ... ${refused.length - CAUSE_CAP} more causes`);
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
  // A job hidden by a red namesake whose failures were parsed is told apart by its id.
  const silentNamesakes = (head.jobLogs ?? []).filter((entry) => !entry.testsParsed && attributed.has(entry.name));
  const unattributed = [
    ...head.jobs.badNames.filter((name) => !attributed.has(name)).map((name) => name.slice(0, 40)),
    ...silentNamesakes.map(({ id, name }) => `${name.slice(0, 40)} (job ${id})`),
  ];
  if (unattributed.length) {
    lines.push(
      `no failing test parsed for ${unattributed.length} red job(s), read their logs by hand: ${unattributed.join('; ')}`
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

const isAttempt = (value) => Number.isSafeInteger(value) && value > 0;

/** @param {string[]} argv */
export function parseArgs(argv) {
  const options = {
    target: '',
    base: '',
    repo: DEFAULT_REPO,
    max: DEFAULT_MAX_LINES,
    attempt: /** @type {number | undefined} */ (undefined),
    baseAttempt: /** @type {number | undefined} */ (undefined),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base') options.base = argv[++i] ?? '';
    else if (arg === '--attempt') options.attempt = Number(argv[++i]);
    else if (arg === '--base-attempt') options.baseAttempt = Number(argv[++i]);
    else if (arg === '--repo') options.repo = argv[++i] ?? '';
    else if (arg === '--max') options.max = Number(argv[++i]);
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (!options.target) options.target = arg;
    else throw new Error(`unexpected argument ${arg}`);
  }
  if (!options.target)
    throw new Error(
      'usage: ci-brief.mjs <sha-or-run-id> [--attempt N] [--base <sha-or-run-id>] [--base-attempt N] [--repo OWNER/NAME] [--max N]'
    );
  if (options.attempt !== undefined && !isAttempt(options.attempt))
    throw new Error('--attempt must be a positive integer');
  if (options.baseAttempt !== undefined && !isAttempt(options.baseAttempt))
    throw new Error('--base-attempt must be a positive integer');
  if (options.baseAttempt !== undefined && !options.base) throw new Error('--base-attempt needs --base');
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
 * Run metadata for one attempt, checked against what was asked for. Without `attempt` this is the
 * latest attempt, and the number GitHub reports here is the one every later call is pinned to.
 * `gh run view` is used rather than the REST attempt object because that has no workflow name:
 * its `name` is the workflow's custom run-name.
 */
function viewRun(resolved, repo, runGh, attempt) {
  if (attempt !== undefined && !isAttempt(attempt)) throw new Error('the run attempt must be a positive integer');
  const viewed = runGh([
    'run',
    'view',
    String(resolved.databaseId),
    '--repo',
    repo,
    ...(attempt === undefined ? [] : ['--attempt', String(attempt)]),
    '--json',
    'databaseId,attempt,workflowName,event,status,conclusion,headSha,startedAt',
  ]);
  if (viewed.status !== 0) throw new Error(`gh run view failed: ${viewed.stderr.trim().slice(0, 200)}`);
  const run = JSON.parse(viewed.stdout);
  if (!isAttempt(run.attempt)) throw new Error(`run ${resolved.databaseId} has no valid attempt number`);
  const mismatch =
    (run.databaseId !== resolved.databaseId && 'run id') ||
    (attempt !== undefined && run.attempt !== attempt && 'attempt') ||
    (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(run.headSha ?? '') && 'head SHA') ||
    ['headSha', 'workflowName', 'event'].find((field) => resolved[field] && run[field] !== resolved[field]);
  if (mismatch) throw new Error(`run identity mismatch for ${resolved.databaseId}: ${mismatch}`);
  return run;
}

/**
 * The jobs of exactly one attempt, from the REST attempt endpoint. Every job must name the same
 * repository, run, attempt and commit. A list that ends early, or passes the page cap, is returned
 * as incomplete rather than as the whole attempt.
 * @returns {{ jobs: any[]; coverage: JobCoverage }}
 */
function readAttemptJobs(run, repo, runGh) {
  const { databaseId, attempt, headSha } = run;
  const runPath = `/repos/${repo}/actions/runs/${databaseId}`;
  const jobs = new Map();
  let total = null;
  for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
    const listed = runGh(['api', `${runPath}/attempts/${attempt}/jobs?per_page=${JOBS_PER_PAGE}&page=${page}`]);
    if (listed.status !== 0) throw new Error(`gh api jobs failed: ${listed.stderr.trim().slice(0, 200)}`);
    const body = JSON.parse(listed.stdout);
    if (!Array.isArray(body.jobs)) throw new Error(`the job list of run ${databaseId} has no jobs array`);
    total = Number.isSafeInteger(body.total_count) ? body.total_count : null;
    for (const job of body.jobs) {
      const mismatch =
        (!(Number.isSafeInteger(job.id) && job.id > 0) && 'job id') ||
        (job.run_id !== databaseId && 'run id') ||
        (job.run_attempt !== attempt && 'attempt') ||
        (job.head_sha !== headSha && 'head SHA') ||
        (!String(job.run_url).toLowerCase().endsWith(runPath.toLowerCase()) && 'repository');
      if (mismatch) throw new Error(`job identity mismatch in run ${databaseId} attempt ${attempt}: ${mismatch}`);
      jobs.set(job.id, job);
    }
    if (body.jobs.length < JOBS_PER_PAGE || jobs.size === total) break;
  }
  const started = Date.parse(run.startedAt);
  const carried = [...jobs.values()].filter(
    (job) => job.status === 'completed' && Date.parse(job.completed_at) < started
  ).length;
  return {
    jobs: [...jobs.values()],
    coverage: { listed: jobs.size, total, complete: jobs.size === total, carried },
  };
}

/**
 * The evidence of one red job. A test that only flaked did not fail, so its errors are left out; a
 * failed test the log explains nowhere, and a job left with no evidence at all, become unknown.
 * @param {string} log @param {JobLog} jobLog @param {Failures} parsed @param {any[]} [steps]
 * @returns {Evidence[]}
 */
function readEvidence(log, { id, name }, parsed, steps) {
  const environment = normalizeJobFamilyName(name);
  const found = extractFailureEvidence(log, { jobId: id, steps, flaky: parsed.flaky }).map((record) => ({
    ...record,
    jobName: name,
    environment,
    testKey: record.attribution === 'unhandled' ? `${name} › (unhandled error reported)` : record.testKey,
  }));
  const silent = parsed.failed.filter((key) => !found.some(({ testKey }) => testKey === key));
  found.push(...silent.map((key) => unknownEvidence(id, name, key)));
  return found.length ? found : [unknownEvidence(id, name)];
}

/**
 * @param {string} target @param {string} repo @param {RunGh} runGh
 * @param {number} [attempt] the run attempt to read; the latest when omitted
 * @returns {RunReading}
 */
export function readRun(target, repo, runGh = defaultRunGh, attempt = undefined) {
  const run = viewRun(resolveRun(target, repo, runGh), repo, runGh, attempt);
  const { jobs: attemptJobs, coverage } = readAttemptJobs(run, repo, runGh);
  const jobs = summarizeJobs(attemptJobs);
  /** @type {Failures} */
  let head = { failed: [], flaky: [], causes: [], jobsWithTests: [], jobNamesByFailure: {} };
  let logStatus = /** @type {RunReading['logStatus']} */ ('none-needed');
  // Completed jobs publish their own logs before the containing matrix workflow finishes.
  // Read only those jobs, with an 8 MiB per-log bound, so an active run can already be triaged.
  const failedJobs = attemptJobs.filter(
    (job) =>
      job.status === 'completed' &&
      job.conclusion !== 'success' &&
      job.conclusion !== 'skipped' &&
      job.conclusion !== 'cancelled'
  );
  /** @type {JobLog[]} */
  const steps = new Map(failedJobs.map((job) => [job.id, job.steps]));
  /** @type {Evidence[]} */
  const evidence = [];
  const jobLogs = failedJobs.map((job) => ({
    id: job.id,
    name: normalizeJobName(job.name ?? 'unknown job'),
    status: 'omitted',
    testsParsed: false,
  }));
  if (failedJobs.length) {
    const failed = new Set();
    const flaky = new Set();
    const jobsWithTests = new Set();
    const jobNamesByFailure = new Map();
    const causes = new Map();
    let captured = 0;
    const logReadStarted = Date.now();
    for (const jobLog of jobLogs.slice(0, MAX_FAILED_JOB_LOGS)) {
      const remainingMs = MAX_JOB_LOG_READ_BUDGET_MS - (Date.now() - logReadStarted);
      if (remainingMs <= 0) break;
      const logged = runGh(
        ['api', '--allow-escape-sequences', `/repos/${repo}/actions/jobs/${jobLog.id}/logs`],
        Math.min(GH_COMMAND_TIMEOUT_MS, remainingMs)
      );
      const hasLogText = Boolean(logged.stdout.trim());
      jobLog.status = !hasLogText ? 'missing' : logged.status === 0 ? 'complete' : 'partial';
      if (!hasLogText) continue;
      captured += 1;
      const prefixedLog = logged.stdout
        .split(/\r?\n/)
        .map((line) => `${jobLog.name}\t\t${line}`)
        .join('\n');
      const parsed = extractFailures(prefixedLog);
      jobLog.testsParsed = parsed.jobsWithTests.length > 0;
      evidence.push(...readEvidence(logged.stdout, jobLog, parsed, steps.get(jobLog.id)));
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
    logStatus = jobLogs.every(({ status }) => status === 'complete') ? 'ok' : captured ? 'partial' : 'missing';
  }
  return { run, head, jobs, logStatus, coverage, jobLogs, evidence };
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
    const head = readRun(options.target, options.repo, runGh, options.attempt);
    const base = options.base ? readRun(options.base, options.repo, runGh, options.baseAttempt) : undefined;
    process.stdout.write(`${formatBrief({ head, base, maxLines: options.max })}\n`);
    return assess(head, base).acceptable ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
}

if (isEntryPoint(import.meta.url)) process.exitCode = main(process.argv.slice(2));
