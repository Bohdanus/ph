#!/usr/bin/env node
import { constants, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { extractFailures } from './ci-brief.mjs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { redactEvidence } from './lib/evidence-redaction.mjs';

const MAX_JSON = 2 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 4096;
const MAX_LOG = 4 * 1024 * 1024;
const MAX_LOGS = 12;
const MAX_JOBS = 100;
const MAX_SIGNATURES = 30;
const MAX_TEXT = 250;
const runId = (value) => Number.isSafeInteger(value) && value > 0;
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const clean = (value) => redactEvidence(value).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
const short = (value) => clean(value).slice(0, MAX_TEXT);
const signatureId = (kind, key) =>
  createHash('sha256')
    .update(kind + '\0' + key)
    .digest('hex');
const complete = (job) => job.status === 'completed';
const acceptable = (job) => ['success', 'skipped', 'neutral'].includes(job.conclusion);
const successful = (job) => complete(job) && job.conclusion === 'success';

function boundedRead(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error('resource is not a bounded regular file');
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset !== stat.size) throw new Error('resource changed while reading');
    return buffer.subarray(0, offset).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function unpackJobs(input) {
  const pages = Array.isArray(input) ? input : [input];
  const count = pages[0]?.total_count;
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    count > MAX_JOBS ||
    !pages.every((page) => page?.total_count === count && Array.isArray(page.jobs))
  ) {
    throw new Error('invalid or oversized jobs export (maximum 100 jobs)');
  }
  const jobs = pages.flatMap((page) => page.jobs);
  if (jobs.length > count) throw new Error('jobs export exceeds declared count');
  return { jobs, count };
}

function statusOf(job) {
  if (!complete(job)) return 'pending';
  if (job.conclusion === 'success') return 'passed';
  if (job.conclusion === 'skipped' || job.conclusion === 'neutral') return job.conclusion;
  if (job.conclusion === 'failure') return 'failed';
  if (job.conclusion === 'cancelled' || job.conclusion === 'timed_out') return 'incomplete';
  return 'other-nonpassing';
}

function readTestedSource(receipt, run, jobs) {
  if (receipt === null) return { status: 'unknown', testedSourceSha: null, workflowSha: null };
  const job = jobs.find((entry) => entry.id === receipt?.jobId);
  if (
    !job ||
    receipt.repository !== run.repository.full_name ||
    receipt.runId !== run.id ||
    receipt.attempt !== run.run_attempt ||
    !['checkout-log', 'artifact-manifest'].includes(receipt.source) ||
    !sha(receipt.testedSourceSha) ||
    (receipt.workflowSha != null && !sha(receipt.workflowSha))
  ) {
    throw new Error('tested receipt does not identify this repository, run, attempt and listed job');
  }
  return {
    status: 'operator-supplied',
    scope: 'job-only',
    ref: 'TESTED-RUN-' + run.id + '-A' + run.run_attempt + '-JOB-' + job.id,
    jobRef: 'JOB-' + job.id,
    jobId: job.id,
    jobName: short(job.name),
    testedSourceSha: receipt.testedSourceSha,
    workflowSha: receipt.workflowSha ?? null,
    source: receipt.source,
  };
}

function coverageSummary(value) {
  if (!value || !['bounded', 'partial'].includes(value.status)) return { status: 'unknown' };
  const result = { status: value.status };
  for (const key of [
    'listedJobs',
    'reportedJobs',
    'pendingOrIncompleteJobs',
    'inspectedLogs',
    'unavailableLogs',
    'unattributedLogs',
    'omittedSignatures',
  ]) {
    if (!Number.isSafeInteger(value[key]) || value[key] < 0) return { status: 'unknown' };
    result[key] = value[key];
  }
  const successfulLogs = value.uninspectedSuccessfulLogs;
  if (successfulLogs !== undefined && (!Number.isSafeInteger(successfulLogs) || successfulLogs < 0)) {
    return { status: 'unknown' };
  }
  result.uninspectedSuccessfulLogs = successfulLogs ?? null;
  return result;
}

// Files are supplied by the operator. This collector never fetches a run or follows log text.
export function gather({
  run,
  jobs: exportedJobs,
  jobsAttempt = null,
  readLog,
  baseline = null,
  testedReceipt = null,
}) {
  if (
    !runId(run?.id) ||
    !runId(run.run_attempt) ||
    !sha(run.head_sha) ||
    typeof run.event !== 'string' ||
    typeof run.status !== 'string' ||
    typeof run.repository?.full_name !== 'string' ||
    !/^[\w.-]+\/[\w.-]+$/.test(run.repository.full_name)
  ) {
    throw new Error('run export must identify repository, run, attempt, head and event');
  }
  const { jobs, count } = unpackJobs(exportedJobs);
  if (jobsAttempt !== null && jobsAttempt !== run.run_attempt) {
    throw new Error('asserted jobs attempt does not match the run attempt');
  }
  const asserted = jobs.some((job) => job?.run_attempt === undefined);
  if (asserted && jobsAttempt === null) throw new Error('jobs attempt absent; requires explicit provenance assertion');
  const seen = new Set();
  for (const job of jobs) {
    if (
      !runId(job?.id) ||
      seen.has(job.id) ||
      job.run_id !== run.id ||
      (job.run_attempt !== undefined && job.run_attempt !== run.run_attempt) ||
      job.head_sha !== run.head_sha ||
      typeof job.name !== 'string' ||
      typeof job.status !== 'string'
    ) {
      throw new Error('job export is duplicated or not bound to this run, attempt and head');
    }
    seen.add(job.id);
  }
  const runRef = 'RUN-' + run.id + '-A' + run.run_attempt;
  const testedSource = readTestedSource(testedReceipt, run, jobs);
  const ticketHints = [
    ...new Set(
      [run.head_branch, run.display_title]
        .flatMap((value) =>
          typeof value === 'string' ? (value.slice(0, 1000).match(/\bPE(?:WORK|MSG)-[1-9]\d{0,8}\b/gi) ?? []) : []
        )
        .map((code) => code.toUpperCase())
    ),
  ].slice(0, 8);
  const packet = {
    schema: 'ph-red-ci-triage-v1',
    run: {
      ref: runRef,
      id: run.id,
      attempt: run.run_attempt,
      headSha: run.head_sha,
      workflowId: runId(run.workflow_id) ? run.workflow_id : null,
      source: run.repository.full_name,
      event: short(run.event),
      status: short(run.status),
      conclusion: typeof run.conclusion === 'string' ? short(run.conclusion) : null,
    },
    ticketHints,
    testedSource,
    inventory: {
      listedJobs: jobs.length,
      reportedJobs: count,
      attemptBinding: asserted ? 'operator-asserted' : 'job-metadata',
    },
    citations: [runRef],
    jobs: [],
    signatures: [],
    gaps: [
      'Logs are operator-supplied; no artifact completeness or root-cause inference. Pull-request head SHA is not necessarily the tested merge SHA.',
    ],
  };
  if (testedSource.status === 'operator-supplied') {
    packet.citations.push(testedSource.ref);
    if (!packet.citations.includes(testedSource.jobRef)) packet.citations.push(testedSource.jobRef);
    packet.gaps.push(
      'The tested-source receipt covers one listed job, not every job; its contents were operator supplied.'
    );
  } else {
    packet.gaps.push('Tested source SHA not verified: no job-scoped receipt supplied.');
  }
  packet.inventory.byStatus = Object.fromEntries(
    [...new Set(jobs.map(statusOf))]
      .sort()
      .map((status) => [status, jobs.filter((job) => statusOf(job) === status).length])
  );
  if (asserted) packet.gaps.push('Some job rows omit the attempt; the operator asserted the exact-attempt endpoint.');
  if (jobs.length < count) packet.gaps.push('Job export is partial; absent jobs are not passes.');
  const candidates = [...jobs].sort((a, b) => a.id - b.id);
  const signatures = new Map();
  let reads = 0;
  let unread = 0;
  // Spend the shared log budget on the nonpassing diagnostics before looking for successful retry flakes.
  const reviewOrder = candidates
    .filter((job) => !complete(job) || !acceptable(job))
    .concat(candidates.filter(successful));
  for (const job of reviewOrder) {
    const ref = 'JOB-' + job.id;
    const evidence = {
      ref,
      name: short(job.name),
      status: statusOf(job),
      conclusion: typeof job.conclusion === 'string' ? short(job.conclusion) : null,
      log: 'not-requested',
    };
    const step = Array.isArray(job.steps)
      ? job.steps.find(
          (s) => typeof s?.name === 'string' && ['failure', 'timed_out', 'cancelled'].includes(s.conclusion)
        )
      : null;
    if (step) evidence.firstNonpassingStep = { name: short(step.name), conclusion: step.conclusion };
    packet.jobs.push(evidence);
    if (!packet.citations.includes(ref)) packet.citations.push(ref);
    if (!complete(job) || job.conclusion === 'cancelled' || (successful(job) && !readLog)) continue;
    if (reads >= MAX_LOGS) {
      evidence.log = 'budget-limit';
      unread++;
      continue;
    }
    reads++;
    let log;
    try {
      log = readLog?.(job.id);
    } catch {
      log = null;
    }
    if (typeof log !== 'string' || !log.trim() || Buffer.byteLength(log) > MAX_LOG) {
      evidence.log = 'missing-or-unreadable';
      unread++;
      continue;
    }
    const parsed = extractFailures(log);
    const flakes = parsed.flaky.map((key) => ['test-flaky', key]);
    const entries = successful(job)
      ? flakes
      : [
          ...parsed.failed.map((key) => ['test-failed', key]),
          ...flakes,
          ...parsed.causes.map(([key]) => ['error-hint', key]),
        ];
    evidence.log = entries.length ? 'parsed' : successful(job) ? 'no-observed-flakes' : 'unattributed';
    for (const [kind, key] of entries) {
      const cleaned = clean(key);
      const id = signatureId(kind, cleaned);
      if (!signatures.has(id))
        signatures.set(id, { signatureId: id, kind, signature: cleaned.slice(0, MAX_TEXT), jobRefs: new Set() });
      signatures.get(id).jobRefs.add(ref);
    }
  }
  if (unread) packet.gaps.push(unread + ' job logs were unavailable or capped.');
  const inspected = (job) => ['parsed', 'unattributed', 'no-observed-flakes'].includes(job.log);
  const successfulCount = candidates.filter(successful).length;
  const inspectedSuccessful = packet.jobs.filter((job) => job.conclusion === 'success' && inspected(job)).length;
  const uninspectedSuccessfulLogs = successfulCount - inspectedSuccessful;
  if (uninspectedSuccessfulLogs)
    packet.gaps.push(uninspectedSuccessfulLogs + ' successful job logs were not inspected for flakes.');
  if (packet.jobs.some((job) => job.log === 'unattributed'))
    packet.gaps.push('One or more readable job logs had no recognized signatures.');
  const priority = { 'test-failed': 0, 'test-flaky': 1, 'error-hint': 2 };
  const ordered = [...signatures.values()].sort(
    (a, b) =>
      priority[a.kind] - priority[b.kind] ||
      b.jobRefs.size - a.jobRefs.size ||
      byName(a.signature, b.signature) ||
      byName(a.signatureId, b.signatureId)
  );
  const unavailableLogs = unread;
  const inspectedLogs = packet.jobs.filter(inspected).length;
  const unattributedLogs = packet.jobs.filter((job) => job.log === 'unattributed').length;
  const pendingOrIncompleteJobs = candidates.filter((job) => ['pending', 'incomplete'].includes(statusOf(job))).length;
  const omittedSignatures = Math.max(0, ordered.length - MAX_SIGNATURES);
  packet.coverage = {
    status:
      run.status !== 'completed' ||
      jobs.length < count ||
      pendingOrIncompleteJobs ||
      unavailableLogs ||
      unattributedLogs ||
      uninspectedSuccessfulLogs ||
      omittedSignatures
        ? 'partial'
        : 'bounded',
    listedJobs: jobs.length,
    reportedJobs: count,
    pendingOrIncompleteJobs,
    inspectedLogs,
    unavailableLogs,
    unattributedLogs,
    uninspectedSuccessfulLogs,
    omittedSignatures,
  };
  if (ordered.length > MAX_SIGNATURES) packet.gaps.push('Signature output capped; absence is not evidence.');
  packet.signatures = ordered.slice(0, MAX_SIGNATURES).map(({ jobRefs, ...entry }) => ({
    ...entry,
    occurrences: jobRefs.size,
    firstSourceRef: [...jobRefs][0],
    jobRefs: [...jobRefs],
  }));
  if (baseline) {
    const base = baseline.run;
    if (
      baseline.schema !== packet.schema ||
      !sha(base?.headSha) ||
      base.source !== packet.run.source ||
      !runId(base.workflowId) ||
      base.workflowId !== packet.run.workflowId ||
      base.event !== packet.run.event ||
      base.ref !== 'RUN-' + base.id + '-A' + base.attempt ||
      !runId(base.id) ||
      !runId(base.attempt) ||
      !Array.isArray(baseline.signatures) ||
      baseline.signatures.length > MAX_SIGNATURES
    ) {
      throw new Error('baseline must be a comparable triage packet from the same repo, workflow and event');
    }
    if (base.ref === runRef) throw new Error('baseline is the same run attempt');
    packet.citations.push(base.ref);
    const known = new Set(
      baseline.signatures
        .map((s) => s?.signatureId)
        .filter((value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
    );
    packet.signatures = packet.signatures.map((s) => ({ ...s, observedInBaseline: known.has(s.signatureId) }));
    packet.baseline = {
      ref: base.ref,
      headSha: base.headSha,
      note: 'Observed signature comparison only; even bounded evidence does not prove a signature absent or fixed.',
      currentCoverage: coverageSummary(packet.coverage),
      baselineCoverage: coverageSummary(baseline.coverage),
      common: packet.signatures.filter((s) => known.has(s.signatureId)).length,
      currentOnlyObserved: packet.signatures.filter((s) => !known.has(s.signatureId)).length,
    };
  }
  return packet;
}

export function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      run: { type: 'string' },
      jobs: { type: 'string' },
      'logs-dir': { type: 'string' },
      'jobs-attempt': { type: 'string' },
      'tested-receipt': { type: 'string' },
      baseline: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  const usage =
    'Usage: node scripts/red-ci-triage.mjs --run RUN.json --jobs JOBS.json [--logs-dir LOG_DIR] [--baseline TRIAGE.json] [--jobs-attempt N] [--tested-receipt RECEIPT.json]';
  if (values.help) return console.log(usage);
  if (!values.run || !values.jobs) throw new Error(usage);
  const load = (path) => JSON.parse(boundedRead(path, MAX_JSON));
  const testedReceipt = values['tested-receipt']
    ? JSON.parse(boundedRead(values['tested-receipt'], MAX_RECEIPT_BYTES))
    : null;
  if (
    values['tested-receipt'] &&
    (!testedReceipt || typeof testedReceipt !== 'object' || Array.isArray(testedReceipt))
  ) {
    throw new Error('tested receipt must be a JSON object');
  }
  const result = gather({
    run: load(values.run),
    jobs: load(values.jobs),
    jobsAttempt: values['jobs-attempt'] === undefined ? null : Number(values['jobs-attempt']),
    baseline: values.baseline ? load(values.baseline) : null,
    testedReceipt,
    readLog: values['logs-dir']
      ? (id) => boundedRead(join(values['logs-dir'], String(id) + '.log'), MAX_LOG)
      : undefined,
  });
  console.log(JSON.stringify(result, null, 2));
}

if (isEntryPoint(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch {
    console.error(
      'Cannot produce a red CI packet. Check --help, bounded exports and matching run/attempt/head identities.'
    );
    process.exitCode = 1;
  }
}
