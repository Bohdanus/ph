import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { gather } from '../red-ci-triage.mjs';

const run = {
  id: 586,
  run_attempt: 2,
  workflow_id: 723,
  head_sha: 'a'.repeat(40),
  status: 'completed',
  conclusion: 'failure',
  event: 'pull_request',
  repository: { full_name: 'Bohdanus/ph' },
  head_branch: 'fix/pework-1085-numeric-draft',
};
const job = (id, fields = {}) => ({
  id,
  run_id: 586,
  run_attempt: 2,
  head_sha: run.head_sha,
  status: 'completed',
  conclusion: 'failure',
  name: 'browser shard ' + id,
  ...fields,
});
const logs = [
  'Error: backing width expected 800, received 64',
  '  1 flaky',
  '    [Google Chrome] › e2e/file-roundtrip.spec.ts:887:1 › dirty File Open preserves edits',
  '  136 passed (12.6m)',
].join('\n');
const packetFor = (jobs, extra = {}) => gather({ run, jobs: { total_count: jobs.length, jobs }, ...extra });

test('flaky dirty File Open is grouped across jobs, not inferred as product loss', () => {
  const result = packetFor([job(10), job(8), job(6, { conclusion: 'cancelled' }), job(12)], {
    readLog: (id) => ([8, 10].includes(id) ? logs : null),
  });
  assert.equal(result.run.ref, 'RUN-586-A2');
  assert.equal(result.run.conclusion, 'failure');
  assert.deepEqual(result.ticketHints, ['PEWORK-1085']);
  assert.deepEqual(result.citations, ['RUN-586-A2', 'JOB-6', 'JOB-8', 'JOB-10', 'JOB-12']);
  assert.equal(result.jobs[0].status, 'incomplete');
  assert.equal(result.jobs.at(-1).log, 'missing-or-unreadable');
  const [signature] = result.signatures;
  assert.equal(signature.kind, 'test-flaky');
  assert.equal(signature.signature.includes(':887'), false);
  assert.deepEqual(signature.jobRefs, ['JOB-8', 'JOB-10']);
  assert.equal(signature.occurrences, 2);
  assert.ok(result.signatures.some(({ kind }) => kind === 'error-hint'));
  assert.ok(result.gaps.some((gap) => /unavailable/.test(gap)));
});

test('reports only retry-pass flakes from a supplied successful shard log', () => {
  const reads = [];
  const result = packetFor([job(2, { conclusion: 'success' }), job(5, { conclusion: 'cancelled' }), job(8)], {
    readLog: (id) => {
      reads.push(id);
      return id === 2 ? logs : null;
    },
  });
  assert.deepEqual(reads, [8, 2]);
  assert.equal(result.signatures.length, 1);
  assert.equal(result.signatures[0].kind, 'test-flaky');
  assert.deepEqual(result.signatures[0].jobRefs, ['JOB-2']);
  assert.ok(result.citations.includes('JOB-2'));
  assert.equal(result.jobs.find(({ ref }) => ref === 'JOB-2').conclusion, 'success');
  assert.equal(result.coverage.inspectedLogs, 1);
  assert.equal(result.coverage.uninspectedSuccessfulLogs, 0);
});

test('distinguishes inspected success with no observed flake from absent evidence', () => {
  const success = (id) => job(id, { conclusion: 'success' });
  const result = packetFor([success(2), success(3)], { readLog: (id) => (id === 2 ? '  136 passed (12.6m)' : null) });
  assert.deepEqual(
    result.jobs.map(({ log }) => log),
    ['no-observed-flakes', 'missing-or-unreadable']
  );
  assert.deepEqual(result.signatures, []);
  assert.equal(result.coverage.status, 'partial');
  assert.equal(result.coverage.inspectedLogs, 1);
  assert.equal(result.coverage.uninspectedSuccessfulLogs, 1);

  const omitted = packetFor([success(2)]);
  assert.equal(omitted.jobs[0].log, 'not-requested');
  assert.equal(omitted.coverage.status, 'partial');
  assert.equal(omitted.coverage.uninspectedSuccessfulLogs, 1);
});

test('prioritizes failed jobs before successful flakes under the shared read budget', () => {
  const reads = [];
  const failed = Array.from({ length: 12 }, (_, i) => job(i + 10));
  const result = packetFor([job(2, { conclusion: 'success' }), ...failed], {
    readLog: (id) => {
      reads.push(id);
      return logs;
    },
  });
  assert.deepEqual(
    reads,
    failed.map(({ id }) => id)
  );
  assert.equal(result.jobs.find(({ ref }) => ref === 'JOB-2').log, 'budget-limit');
  assert.equal(result.coverage.uninspectedSuccessfulLogs, 1);
});

test('enforces exact attempt identity, rejects duplicates, and labels partial pagination', () => {
  assert.throws(() => packetFor([job(8, { run_attempt: 1 })]), /not bound/);
  assert.throws(() => packetFor([job(8), job(8)]), /duplicated/);
  assert.throws(() => packetFor([job(8, { head_sha: 'b'.repeat(40) })]), /not bound/);
  const partial = gather({
    run,
    jobs: [
      { total_count: 3, jobs: [job(8)] },
      { total_count: 3, jobs: [job(9)] },
    ],
  });
  assert.deepEqual(partial.inventory, {
    listedJobs: 2,
    reportedJobs: 3,
    attemptBinding: 'job-metadata',
    byStatus: { failed: 2 },
  });
  assert.ok(partial.gaps.some((gap) => /partial/.test(gap)));
});

test('accepts documentation-shaped job rows only with explicit matching attempt provenance', () => {
  const { run_attempt: omitted, ...withoutAttempt } = job(8);
  assert.throws(() => packetFor([withoutAttempt]), /attempt absent/);
  assert.throws(() => packetFor([withoutAttempt], { jobsAttempt: 1 }), /asserted jobs attempt/);
  assert.throws(() => packetFor([job(9, { run_attempt: 1 }), withoutAttempt], { jobsAttempt: 2 }), /not bound/);
  const asserted = packetFor([withoutAttempt], { jobsAttempt: 2 });
  assert.equal(asserted.inventory.attemptBinding, 'operator-asserted');
  assert.ok(asserted.gaps.some((gap) => /operator asserted/.test(gap)));
});

test('keeps API PR head, job-scoped tested source and workflow SHA separate', () => {
  const withTitle = { ...run, display_title: 'CI 565 @ ' + 'c'.repeat(40) };
  const without = packetFor([job(8)], { run: withTitle });
  assert.equal(without.testedSource.status, 'unknown');
  assert.equal(without.testedSource.testedSourceSha, null);
  const testedReceipt = {
    repository: 'Bohdanus/ph',
    runId: run.id,
    attempt: run.run_attempt,
    jobId: 8,
    testedSourceSha: 'b'.repeat(40),
    workflowSha: 'c'.repeat(40),
    source: 'checkout-log',
  };
  const withReceipt = packetFor([job(8)], { run: withTitle, testedReceipt });
  assert.equal(withReceipt.run.headSha, 'a'.repeat(40));
  assert.equal(withReceipt.testedSource.testedSourceSha, 'b'.repeat(40));
  assert.equal(withReceipt.testedSource.workflowSha, 'c'.repeat(40));
  assert.equal(withReceipt.testedSource.scope, 'job-only');
  assert.ok(withReceipt.citations.includes(withReceipt.testedSource.ref));
  assert.equal(
    packetFor([job(8)], { testedReceipt: { ...testedReceipt, workflowSha: null } }).testedSource.workflowSha,
    null
  );
  for (const mismatch of [
    { attempt: 9 },
    { jobId: 9 },
    { runId: 9 },
    { repository: 'Other/ph' },
    { workflowSha: 'abc' },
  ]) {
    assert.throws(
      () => packetFor([job(8)], { testedReceipt: { ...testedReceipt, ...mismatch } }),
      /receipt does not identify/
    );
  }
});

test('exposes current and baseline partial evidence independently', () => {
  const baseRun = { ...run, id: 100, head_sha: 'b'.repeat(40) };
  const baseline = gather({
    run: baseRun,
    jobs: { total_count: 2, jobs: [job(100, { run_id: 100, head_sha: baseRun.head_sha })] },
  });
  const result = packetFor([job(8)], { baseline, readLog: () => 'no summary present' });
  assert.equal(result.coverage.status, 'partial');
  assert.equal(result.coverage.inspectedLogs, 1);
  assert.equal(result.coverage.unattributedLogs, 1);
  assert.equal(result.baseline.currentCoverage.status, 'partial');
  assert.equal(result.baseline.baselineCoverage.unavailableLogs, 1);
  assert.equal(result.baseline.baselineCoverage.listedJobs, 1);
  assert.equal(result.baseline.baselineCoverage.reportedJobs, 2);
  assert.match(result.baseline.note, /does not prove .* fixed/);
  const { coverage: missing, ...legacy } = baseline;
  assert.equal(packetFor([job(8)], { baseline: legacy }).baseline.baselineCoverage.status, 'unknown');
});

test('compares a successful-shard flake while preserving missing baseline coverage', () => {
  const priorRun = { ...run, id: 100, head_sha: 'b'.repeat(40) };
  const priorJobs = [10, 11].map((id) =>
    job(id, { run_id: priorRun.id, head_sha: priorRun.head_sha, conclusion: 'success' })
  );
  const baseline = gather({
    run: priorRun,
    jobs: { total_count: 2, jobs: priorJobs },
    readLog: (id) => (id === 10 ? logs : null),
  });
  const result = packetFor([job(12, { conclusion: 'success' })], { baseline, readLog: () => logs });
  assert.equal(result.signatures[0].observedInBaseline, true);
  assert.equal(result.baseline.common, 1);
  assert.equal(result.baseline.currentCoverage.uninspectedSuccessfulLogs, 0);
  assert.equal(result.baseline.baselineCoverage.uninspectedSuccessfulLogs, 1);
});

test('compares observed signatures only against a different comparable attempt', () => {
  const currentJobs = [job(8)];
  const baseRun = { ...run, id: 100, head_sha: 'b'.repeat(40) };
  const baseline = gather({
    run: baseRun,
    jobs: { total_count: 1, jobs: [job(100, { run_id: 100, head_sha: baseRun.head_sha })] },
    readLog: () => logs,
  });
  const result = packetFor(currentJobs, { baseline, readLog: () => logs });
  assert.ok(result.baseline.common >= 1);
  assert.equal(result.baseline.currentOnlyObserved, 0);
  assert.equal(result.baseline.headSha, baseRun.head_sha);
  assert.throws(() => packetFor(currentJobs, { baseline: result }), /same run attempt/);
  assert.throws(
    () => packetFor(currentJobs, { baseline: { ...baseline, run: { ...baseline.run, event: 'push' } } }),
    /comparable/
  );
});

test('CLI reads bounded local fixtures and runs without credentials or network', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'red-ci-triage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runPath = join(dir, 'run.json');
  const jobsPath = join(dir, 'jobs.json');
  const logsDir = join(dir, 'logs');
  const testedPath = join(dir, 'tested.json');
  writeFileSync(
    testedPath,
    JSON.stringify({
      repository: 'Bohdanus/ph',
      runId: run.id,
      attempt: run.run_attempt,
      jobId: 8,
      testedSourceSha: 'b'.repeat(40),
      source: 'checkout-log',
    })
  );
  mkdirSync(logsDir);
  writeFileSync(runPath, JSON.stringify(run));
  writeFileSync(jobsPath, JSON.stringify({ total_count: 2, jobs: [job(8), job(9)] }));
  writeFileSync(join(logsDir, '8.log'), logs);
  writeFileSync(join(logsDir, '9.log'), 'x'.repeat(4 * 1024 * 1024 + 1));
  if (process.platform !== 'win32') {
    symlinkSync(join(logsDir, '8.log'), join(logsDir, '10.log'));
    writeFileSync(jobsPath, JSON.stringify({ total_count: 3, jobs: [job(8), job(9), job(10)] }));
  }
  const proc = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('../red-ci-triage.mjs', import.meta.url)),
      '--run',
      runPath,
      '--jobs',
      jobsPath,
      '--logs-dir',
      logsDir,
      '--tested-receipt',
      testedPath,
    ],
    { encoding: 'utf8', env: { PATH: process.env.PATH } }
  );
  assert.equal(proc.status, 0, proc.stderr);
  const result = JSON.parse(proc.stdout);
  assert.equal(result.testedSource.testedSourceSha, 'b'.repeat(40));
  assert.equal(result.jobs[0].log, 'parsed');
  assert.ok(result.jobs.slice(1).every((j) => j.log === 'missing-or-unreadable'));
  assert.equal(result.signatures[0].kind, 'test-flaky');
});
