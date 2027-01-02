import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { runCommand } from '../ci-bisect.mjs';
import {
  analyzeRun,
  analyzePush,
  buildFailureSignatureBisectScript,
  ensureReportReceipt,
  extractFailureEvidence,
  generateReport,
  GH_AUTH_HINT,
  getCommitRange,
  getCommitRangeMetadata,
  getCommitHistory,
  readPushBoundaryReceipt,
  runBisectForPush,
  runGhApi,
  verifyPushBoundaryReceipt,
} from '../ci-issue-detect.mjs';
import { git, isBisecting, makeRepo, makeTempDir, removeDir } from './fixtures/ci-temp-repo.mjs';

vi.setConfig({ testTimeout: 30_000 });

const ok = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
/** One page of the documented jobs response, where `total_count` is a required field. */
const jobsPage = (jobs, totalCount = jobs.length) => ok({ total_count: totalCount, jobs });
const fail = (stderr, status = 1) => ({ status, stdout: '', stderr });

/** A fake `run` that answers from a queue and remembers how it was called. */
function scripted(...responses) {
  const calls = [];
  const run = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { run, calls };
}

describe('runGhApi', () => {
  it('returns the parsed response and scopes the call to the repository', () => {
    const { run, calls } = scripted(ok({ id: 7 }));
    const sleep = vi.fn();
    expect(runGhApi('/repos/o/r/actions/runs/7', 'o/r', { run, sleep })).toEqual({ id: 7 });
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(['api', '/repos/o/r/actions/runs/7']);
    expect(calls[0].options.env).toEqual({ GH_REPO: 'o/r' });
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries a transient failure with doubling backoff and then succeeds', () => {
    const { run, calls } = scripted(
      fail('HTTP 502: Bad Gateway'),
      fail('HTTP 403: API rate limit exceeded'),
      ok({ done: true })
    );
    const sleep = vi.fn();
    expect(runGhApi('/x', 'o/r', { run, sleep })).toEqual({ done: true });
    expect(calls).toHaveLength(3);
    expect(sleep.mock.calls).toEqual([[1000], [2000]]);
  });

  it('retries a call that timed out', () => {
    const { run, calls } = scripted(new Error('gh api /x failed: spawnSync gh ETIMEDOUT'), ok({ n: 1 }));
    expect(runGhApi('/x', 'o/r', { run, sleep: vi.fn() })).toEqual({ n: 1 });
    expect(calls).toHaveLength(2);
  });

  it('gives up after three attempts and says so', () => {
    const { run, calls } = scripted(fail('HTTP 503'), fail('HTTP 503'), fail('HTTP 503'), ok({}));
    const sleep = vi.fn();
    expect(() => runGhApi('/x', 'o/r', { run, sleep })).toThrow(/HTTP 503.*gave up after 3 attempts/s);
    expect(calls).toHaveLength(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('fails at once, with the fix, when gh is not authenticated', () => {
    const { run, calls } = scripted(
      fail('To get started with GitHub CLI, please run:  gh auth login\nOr set the GH_TOKEN environment variable.', 4)
    );
    const sleep = vi.fn();
    expect(() => runGhApi('/x', 'o/r', { run, sleep })).toThrow(GH_AUTH_HINT);
    expect(calls).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('treats HTTP 401 as an authentication failure', () => {
    const { run } = scripted(fail('gh: Bad credentials (HTTP 401)'));
    expect(() => runGhApi('/x', 'o/r', { run, sleep: vi.fn() })).toThrow(/GH_TOKEN/);
  });

  it('does not retry a permanent failure', () => {
    const { run, calls } = scripted(fail('gh: Not Found (HTTP 404)'), ok({}));
    expect(() => runGhApi('/x', 'o/r', { run, sleep: vi.fn() })).toThrow(/HTTP 404/);
    expect(calls).toHaveLength(1);
  });

  it('names the missing gh CLI instead of retrying', () => {
    const { run, calls } = scripted(new Error('gh api /x failed: spawnSync gh ENOENT'));
    expect(() => runGhApi('/x', 'o/r', { run, sleep: vi.fn() })).toThrow(/gh CLI not found/);
    expect(calls).toHaveLength(1);
  });

  it('bounds API output and does not retry a deterministic buffer overflow', () => {
    const { run, calls } = scripted(new Error('spawnSync gh ENOBUFS'));

    expect(() => runGhApi('/x', 'o/r', { run, sleep: vi.fn() })).toThrow(/deterministic overflow was not retried/);
    expect(calls).toHaveLength(1);
    expect(calls[0].options.maxBuffer).toBe(2 * 1024 * 1024);
  });

  it('explains an empty response rather than leaking a JSON parse error', () => {
    const { run } = scripted({ status: 0, stdout: '', stderr: '' });
    let message = '';
    try {
      runGhApi('/x', 'o/r', { run, sleep: vi.fn() });
    } catch (error) {
      message = error.message;
    }
    expect(message).toMatch(/returned no output/);
    expect(message).toContain(GH_AUTH_HINT);
    expect(message).not.toMatch(/Unexpected end of JSON/);
  });

  it('reports output that is not JSON', () => {
    const { run } = scripted({ status: 0, stdout: '<html>sign in</html>', stderr: '' });
    expect(() => runGhApi('/x', 'o/r', { run, sleep: vi.fn() })).toThrow(/not JSON: <html>/);
  });
});

describe('extractFailureEvidence', () => {
  it('preserves spaces and normalizes separators in Vitest paths', () => {
    expect(extractFailureEvidence('FAIL tests\\my suite.test.ts > group > case').failures).toEqual([
      { identity: 'tests/my suite.test.ts > group > case', source: 'vitest-heading' },
    ]);
  });
  it('deduplicates Playwright headings across retries and platforms without line numbers', () => {
    const raw = [
      '2026-12-15T12:29:16.123Z ##[error]  1) [chromium] › e2e\\canvas.spec.ts:12:3 › canvas › paints',
      '  2) [webkit] › e2e/canvas.spec.ts:44:9 › canvas › paints',
      '  3) [chromium] › e2e/other.spec.ts:2:1 › another case',
    ].join('\n');
    expect(extractFailureEvidence(raw).failures).toEqual([
      { identity: 'e2e/canvas.spec.ts > canvas › paints', source: 'playwright-heading' },
      { identity: 'e2e/other.spec.ts > another case', source: 'playwright-heading' },
    ]);
  });

  it('marks a capped list of named failures as truncated', () => {
    const raw = Array.from({ length: 51 }, (_, i) => `FAIL a.test.ts > case ${i}`).join('\n');
    const evidence = extractFailureEvidence(raw);
    expect(evidence.failures).toHaveLength(50);
    expect(evidence.failuresTruncated).toBe(true);
  });

  it('bounds long Unicode titles without merging distinct tests', () => {
    const prefix = '界'.repeat(500);
    const { failures } = extractFailureEvidence(
      'FAIL a.test.ts > ' + prefix + ' one\nFAIL a.test.ts > ' + prefix + ' two'
    );
    expect(failures).toHaveLength(2);
    expect(failures[0].identity).not.toBe(failures[1].identity);
    expect(failures.every(({ identity }) => Buffer.byteLength(identity) <= 512)).toBe(true);
  });

  it('retains distinct named failures even when the excerpt is truncated', () => {
    const raw = [
      '2026-12-15T12:29:16.123Z  FAIL  scripts/a.test.mjs > first case',
      'AssertionError: expected 1',
      'FAIL scripts/b.test.mjs > second case',
      'FAIL scripts/a.test.mjs > first case',
      '##[error]Process completed with exit code 1',
    ].join('\n');
    const result = extractFailureEvidence(raw, { maxChars: 50 });
    expect(result.truncated).toBe(true);
    expect(result.failures.map((failure) => failure.identity)).toEqual([
      'scripts/a.test.mjs > first case',
      'scripts/b.test.mjs > second case',
    ]);
  });
  it('keeps bounded failure context, strips ANSI styling, and redacts common credentials', () => {
    const raw = [
      'setup output that is not relevant',
      '\u001b[31mFAIL\u001b[39m src/example.test.ts > rejects a broken export',
      '##[error] AssertionError: expected 1 to be 2; token=secret-value; authorization: Bearer abc.def.ghi',
      'github_pat_123456789012345678901234567890 ^[[36;1mcoloured^[[0m',
    ].join('\n');

    const evidence = extractFailureEvidence(raw);
    expect(evidence.excerpt).toContain('FAIL src/example.test.ts');
    expect(evidence.excerpt).toContain('AssertionError');
    expect(evidence.excerpt).toContain('token=[REDACTED]');
    expect(evidence.excerpt).toContain('Bearer [REDACTED]');
    expect(evidence.excerpt).toContain('[REDACTED_TOKEN]');
    expect(evidence.excerpt).not.toContain('github_pat_');
    expect(evidence.excerpt).toContain('coloured');
    expect(evidence.excerpt).not.toContain('^[');
    expect(evidence.excerpt).not.toContain('\u001b');
    expect(evidence.matchedLines).toBeGreaterThan(0);
    expect(evidence.truncated).toBe(false);
  });

  it('prefers final workflow failure markers over earlier expected errors in test output', () => {
    const raw = [
      ...Array.from({ length: 20 }, (_, index) => `Error: expected diagnostic from passing case ${index}`),
      'Vitest failure summary follows',
      '##[error] AssertionError: actual failed test at the end of the run',
      'Test Files 1 failed | 551 passed',
      '##[error]Process completed with exit code 1',
    ].join('\n');

    const evidence = extractFailureEvidence(raw);

    expect(evidence.strategy).toBe('failure-markers');
    expect(evidence.excerpt).toContain('actual failed test at the end of the run');
    expect(evidence.excerpt).toContain('Test Files 1 failed');
    expect(evidence.excerpt).not.toContain('expected diagnostic from passing case');
    expect(evidence.excerpt).not.toContain('Process completed with exit code');
  });

  it('caps excerpts and marks missing markers with a short log tail', () => {
    const long = `${'x'.repeat(100)}\n${'y'.repeat(100)}`;
    const bounded = extractFailureEvidence(long, { maxChars: 50 });
    expect(bounded.truncated).toBe(true);
    expect(bounded.excerpt.length).toBeLessThanOrEqual(50);
    expect(bounded.excerpt).toContain('[earlier evidence omitted]');
    expect(bounded.excerpt).toContain('y'.repeat(20));
  });
});

describe('analyzeRun', () => {
  it('validates run identity and attempt inputs before making API calls', () => {
    const run = vi.fn();
    expect(() => analyzeRun('../123', 'o/r', { run })).toThrow(/--run-id/);
    expect(() => analyzeRun('123', 'o/r?bad', { run })).toThrow(/--repo/);
    expect(() => analyzeRun('123', 'o/r', { runAttempt: 0, run })).toThrow(/--attempt/);
    expect(() => analyzeRun('123', 'o/r', { expectedHeadSha: 'short', run })).toThrow(/--head-sha/);
    expect(run).not.toHaveBeenCalled();
  });

  it('retries transient failed-job log retrieval and reports how many attempts it took', () => {
    const workflowRun = {
      id: 123,
      workflow_id: 987,
      run_attempt: 1,
      display_title: 'CI',
      conclusion: 'failure',
      head_sha: 'f'.repeat(40),
    };
    const job = {
      id: 456,
      run_id: 123,
      name: 'CI checks',
      conclusion: 'failure',
      steps: [{ name: 'Test', number: 10, conclusion: 'failure' }],
    };
    const { run, calls } = scripted(
      ok(workflowRun),
      jobsPage([job]),
      fail('HTTP 502: Actions log service temporarily unavailable'),
      { status: 0, stdout: '##[error] recovered log excerpt', stderr: '' }
    );
    const sleep = vi.fn();

    const result = analyzeRun('123', 'o/r', { run, sleep });

    expect(result.run.workflow_id).toBe(987);
    expect(calls).toHaveLength(4);
    expect(sleep.mock.calls).toEqual([[1000]]);
    expect(result.nonSuccessJobs[0].failureEvidence).toMatchObject({
      status: 'captured',
      attempts: 2,
      excerpt: expect.stringContaining('recovered log excerpt'),
    });
  });

  it('does not retry authentication failures when retrieving job logs', () => {
    const workflowRun = {
      id: 123,
      run_attempt: 1,
      display_title: 'CI',
      conclusion: 'failure',
      head_sha: '1'.repeat(40),
    };
    const job = { id: 456, run_id: 123, name: 'CI checks', conclusion: 'failure', steps: [] };
    const { run, calls } = scripted(ok(workflowRun), jobsPage([job]), fail('HTTP 401 Bad credentials'));
    const sleep = vi.fn();

    const result = analyzeRun('123', 'o/r', { run, sleep });

    expect(calls).toHaveLength(3);
    expect(sleep).not.toHaveBeenCalled();
    expect(result.nonSuccessJobs[0].failureEvidence).toMatchObject({ status: 'unavailable', attempts: 1 });
  });

  it('caps transient job-log retries at three attempts', () => {
    const workflowRun = {
      id: 123,
      run_attempt: 1,
      display_title: 'CI',
      conclusion: 'failure',
      head_sha: '2'.repeat(40),
    };
    const job = { id: 456, run_id: 123, name: 'CI checks', conclusion: 'failure', steps: [] };
    const { run, calls } = scripted(
      ok(workflowRun),
      jobsPage([job]),
      fail('HTTP 502 temporary log failure'),
      fail('HTTP 503 temporary log failure'),
      fail('HTTP 504 temporary log failure'),
      { status: 0, stdout: 'unused response after retry cap', stderr: '' }
    );
    const sleep = vi.fn();

    const result = analyzeRun('123', 'o/r', { run, sleep });

    expect(calls).toHaveLength(5);
    expect(sleep.mock.calls).toEqual([[1000], [2000]]);
    expect(result.nonSuccessJobs[0].failureEvidence).toMatchObject({
      status: 'unavailable',
      attempts: 3,
      reason: expect.stringContaining('gave up after 3 attempts'),
    });
  });

  it('preserves attempt/platform identity and captures only bounded logs for failed jobs', () => {
    const workflowRun = {
      id: 123,
      run_attempt: 2,
      display_title: 'CI 123',
      conclusion: 'failure',
      head_sha: 'a'.repeat(40),
      event: 'push',
    };
    const job = {
      id: 456,
      run_id: 123,
      name: 'e2e (windows, shard 1 of 2)',
      conclusion: 'failure',
      labels: ['windows-latest'],
      runner_name: 'GitHub Actions 14',
      started_at: '2026-12-10T10:00:00Z',
      completed_at: '2026-12-10T10:01:00Z',
      steps: [{ name: 'Run Playwright specs', number: 12, conclusion: 'failure' }],
    };
    const { run, calls } = scripted(ok(workflowRun), jobsPage([job]), {
      status: 0,
      stdout: 'e2e\tRun Playwright specs\t##[error] AssertionError: expected 1 to be 2',
      stderr: '',
    });

    const result = analyzeRun('123', 'o/r', {
      run,
      runAttempt: 2,
      expectedHeadSha: 'a'.repeat(40),
    });

    expect(result.run.run_attempt).toBe(2);
    expect(result.nonSuccessJobs[0]).toMatchObject({
      conclusion: 'failure',
      labels: ['windows-latest'],
      runner_name: 'GitHub Actions 14',
      failureEvidence: { status: 'captured', excerpt: expect.stringContaining('AssertionError') },
    });
    expect(calls[0].args[1]).toBe('/repos/o/r/actions/runs/123/attempts/2');
    expect(calls[1].args[1]).toBe('/repos/o/r/actions/runs/123/attempts/2/jobs?per_page=100&page=1');
    expect(calls[2].args).toEqual(['api', '--allow-escape-sequences', '/repos/o/r/actions/jobs/456/logs']);
    expect(calls[2].options.maxBuffer).toBeGreaterThan(1024 * 1024);
    expect(calls[2].options.env).toEqual({ GH_REPO: 'o/r' });
  });

  it('captures bounded logs from started jobs in a cancelled workflow attempt', () => {
    const workflowRun = {
      id: 123,
      run_attempt: 3,
      display_title: 'CI 123',
      conclusion: 'cancelled',
      head_sha: 'c'.repeat(40),
      event: 'push',
    };
    const failed = { id: 456, run_id: 123, name: 'Windows platform tests', conclusion: 'failure', steps: [] };
    const cancelled = {
      id: 789,
      run_id: 123,
      name: 'e2e shard 2',
      conclusion: 'cancelled',
      started_at: '2026-12-10T22:04:15Z',
      steps: [{ name: 'Run Playwright specs', number: 12, conclusion: 'cancelled' }],
    };
    const cancelledAfterFailure = {
      id: 987,
      run_id: 123,
      name: 'e2e shard 3',
      conclusion: 'cancelled',
      started_at: '2026-12-10T22:04:16Z',
      steps: [{ name: 'Run Playwright specs', number: 12, conclusion: 'failure' }],
    };
    const cancelledBeforeStart = {
      id: 654,
      run_id: 123,
      name: 'e2e shard 4',
      conclusion: 'cancelled',
      started_at: null,
      steps: [],
    };
    const { run, calls } = scripted(
      ok(workflowRun),
      jobsPage([failed, cancelled, cancelledAfterFailure, cancelledBeforeStart]),
      {
        status: 0,
        stdout: '##[error] FAIL src/example.test.mjs > reports the failure before supersession',
        stderr: '',
      },
      {
        status: 0,
        stdout: 'partial output from a started shard cancelled by a newer run',
        stderr: '',
      },
      {
        status: 0,
        stdout: '##[error] FAIL e2e/example.spec.ts > failed before the shard was cancelled',
        stderr: '',
      }
    );

    const result = analyzeRun('123', 'o/r', {
      run,
      runAttempt: 3,
      expectedHeadSha: 'c'.repeat(40),
    });

    expect(result.run).toMatchObject({ run_attempt: 3, conclusion: 'cancelled', head_sha: 'c'.repeat(40) });
    expect(result.nonSuccessJobs.map((job) => job.name)).toEqual([
      'Windows platform tests',
      'e2e shard 2',
      'e2e shard 3',
      'e2e shard 4',
    ]);
    expect(result.nonSuccessJobs[0].failureEvidence).toMatchObject({
      status: 'captured',
      excerpt: expect.stringContaining('reports the failure before supersession'),
    });
    expect(result.nonSuccessJobs[1].failureEvidence).toMatchObject({
      status: 'captured',
      excerpt: expect.stringContaining('partial output from a started shard'),
    });
    expect(result.nonSuccessJobs[2]).toMatchObject({
      conclusion: 'cancelled',
      steps: [{ name: 'Run Playwright specs', number: 12, conclusion: 'failure' }],
      failureEvidence: {
        status: 'captured',
        excerpt: expect.stringContaining('failed before the shard was cancelled'),
      },
    });
    expect(result.nonSuccessJobs[3].failureEvidence).toMatchObject({
      status: 'not-collected',
      reason: 'Cancelled job has no recorded start time; no failure log requested',
    });
    expect(calls[0].args[1]).toBe('/repos/o/r/actions/runs/123/attempts/3');
    expect(calls[2].args).toEqual(['api', '--allow-escape-sequences', '/repos/o/r/actions/jobs/456/logs']);
    expect(calls[3].args).toEqual(['api', '--allow-escape-sequences', '/repos/o/r/actions/jobs/789/logs']);
    expect(calls[4].args).toEqual(['api', '--allow-escape-sequences', '/repos/o/r/actions/jobs/987/logs']);
    expect(calls).toHaveLength(5);
  });

  it('captures logs from a timed-out workflow and exact timed-out attempt', () => {
    const workflowRun = {
      id: 123,
      run_attempt: 4,
      display_title: 'CI 123',
      conclusion: 'timed_out',
      head_sha: 'd'.repeat(40),
      event: 'push',
    };
    const timedOut = {
      id: 456,
      run_id: 123,
      name: 'e2e shard 1',
      conclusion: 'timed_out',
      steps: [{ name: 'Run Playwright specs', number: 12, conclusion: 'timed_out' }],
    };
    const { run, calls } = scripted(ok(workflowRun), jobsPage([timedOut]), {
      status: 0,
      stdout: '##[error] Test timeout while running e2e/spec.ts',
      stderr: '',
    });

    const result = analyzeRun('123', 'o/r', {
      run,
      runAttempt: 4,
      expectedHeadSha: 'd'.repeat(40),
    });

    expect(result.run).toMatchObject({ run_attempt: 4, conclusion: 'timed_out', head_sha: 'd'.repeat(40) });
    expect(result.nonSuccessJobs[0].failureEvidence).toMatchObject({
      status: 'captured',
      excerpt: expect.stringContaining('Test timeout'),
    });
    expect(calls[0].args[1]).toBe('/repos/o/r/actions/runs/123/attempts/4');
    expect(calls[1].args[1]).toBe('/repos/o/r/actions/runs/123/attempts/4/jobs?per_page=100&page=1');
    expect(calls[2].args).toEqual(['api', '--allow-escape-sequences', '/repos/o/r/actions/jobs/456/logs']);
    expect(calls).toHaveLength(3);
  });

  it('fetches a failed job log before the containing workflow run finishes', () => {
    const workflowRun = {
      id: 123,
      run_attempt: 1,
      display_title: 'CI',
      conclusion: '',
      head_sha: 'f'.repeat(40),
      status: 'in_progress',
    };
    const job = { id: 456, run_id: 123, name: 'e2e-unit', conclusion: 'failure', steps: [] };
    const { run, calls } = scripted(ok(workflowRun), jobsPage([job]), {
      status: 0,
      stdout: '##[error] Failed Tests 1\nFAIL e2e/helpers/example.test.ts > detects failure',
      stderr: '',
    });

    const result = analyzeRun('123', 'o/r', { run });

    expect(result.nonSuccessJobs[0].failureEvidence).toMatchObject({
      status: 'captured',
      strategy: 'failure-markers',
      excerpt: expect.stringContaining('detects failure'),
    });
    expect(calls[2].args).toEqual(['api', '--allow-escape-sequences', '/repos/o/r/actions/jobs/456/logs']);
  });

  it('rejects a workflow attempt whose API head SHA differs from the event', () => {
    const workflowRun = {
      id: 123,
      run_attempt: 2,
      display_title: 'CI',
      conclusion: 'failure',
      head_sha: 'a'.repeat(40),
    };
    const { run, calls } = scripted(ok(workflowRun), jobsPage([]));

    expect(() => analyzeRun('123', 'o/r', { run, runAttempt: 2, expectedHeadSha: 'b'.repeat(40) })).toThrow(
      /head SHA different from the event/
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].args[1]).toBe('/repos/o/r/actions/runs/123/attempts/2');
  });

  it('rejects an API response whose run attempt differs from the triggering attempt', () => {
    const { run, calls } = scripted(ok({ id: 123, run_attempt: 3, head_sha: 'a'.repeat(40) }));

    expect(() => analyzeRun('123', 'o/r', { run, runAttempt: 2, expectedHeadSha: 'a'.repeat(40) })).toThrow(
      /attempt different from the event/
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].args[1]).toBe('/repos/o/r/actions/runs/123/attempts/2');
  });

  it('does not fetch logs for cancelled jobs with no recorded start time', () => {
    const workflowRun = {
      id: 123,
      run_attempt: 1,
      display_title: 'CI',
      conclusion: 'failure',
      head_sha: 'b'.repeat(40),
    };
    const cancelled = {
      id: 789,
      run_id: 123,
      name: 'queued cancelled shard',
      conclusion: 'cancelled',
      started_at: null,
      steps: [],
    };
    const { run, calls } = scripted(ok(workflowRun), jobsPage([cancelled]));

    const result = analyzeRun('123', 'o/r', { run });

    expect(result.nonSuccessJobs[0].failureEvidence).toMatchObject({
      status: 'not-collected',
      reason: 'Cancelled job has no recorded start time; no failure log requested',
    });
    expect(calls).toHaveLength(2);
  });

  it('caps log retrieval at twenty eligible jobs and marks excess failures', () => {
    const workflowRun = {
      id: 123,
      run_attempt: 1,
      display_title: 'CI',
      conclusion: 'failure',
      head_sha: 'b'.repeat(40),
    };
    const failures = Array.from({ length: 21 }, (_, index) => ({
      id: 1000 + index,
      run_id: 123,
      name: `failed job ${index + 1}`,
      conclusion: 'failure',
      steps: [],
    }));
    const logs = Array.from({ length: 20 }, (_, index) => ({
      status: 0,
      stdout: `##[error] failure evidence ${index + 1}`,
      stderr: '',
    }));
    const { run, calls } = scripted(ok(workflowRun), jobsPage(failures), ...logs);

    const result = analyzeRun('123', 'o/r', { run });

    expect(result.nonSuccessJobs.filter((job) => job.failureEvidence.status === 'captured')).toHaveLength(20);
    expect(result.nonSuccessJobs.at(-1)).toMatchObject({
      name: 'failed job 21',
      failureEvidence: {
        status: 'not-collected',
        reason: 'Log collection capped at 20 non-success jobs',
      },
    });
    expect(calls).toHaveLength(22);
  });

  it('caps started cancelled-job logs at eight and prioritizes failed-step evidence', () => {
    const workflowRun = {
      id: 123,
      run_attempt: 1,
      display_title: 'CI',
      conclusion: 'cancelled',
      head_sha: 'c'.repeat(40),
    };
    const failures = Array.from({ length: 20 }, (_, index) => ({
      id: 2000 + index,
      run_id: 123,
      name: `failed job ${index + 1}`,
      conclusion: 'failure',
      steps: [],
    }));
    const cancelled = Array.from({ length: 9 }, (_, index) => ({
      id: 3000 + index,
      run_id: 123,
      name: `cancelled shard ${index + 1}`,
      conclusion: 'cancelled',
      started_at: `2026-12-10T22:04:${String(10 + index).padStart(2, '0')}Z`,
      steps: [{ name: 'Run E2E', number: 12, conclusion: index === 8 ? 'failure' : 'cancelled' }],
    }));
    const logs = Array.from({ length: 28 }, (_, index) => ({
      status: 0,
      stdout: `##[error] failure evidence ${index + 1}`,
      stderr: '',
    }));
    const { run, calls } = scripted(ok(workflowRun), jobsPage([...failures, ...cancelled]), ...logs);

    const result = analyzeRun('123', 'o/r', { run });

    expect(result.nonSuccessJobs.slice(0, 20).every((job) => job.failureEvidence.status === 'captured')).toBe(true);
    expect(result.nonSuccessJobs.slice(20, 27).every((job) => job.failureEvidence.status === 'captured')).toBe(true);
    expect(result.nonSuccessJobs[27]).toMatchObject({
      name: 'cancelled shard 8',
      failureEvidence: {
        status: 'not-collected',
        reason: 'Log collection capped at 8 started cancelled jobs',
      },
    });
    expect(result.nonSuccessJobs[28]).toMatchObject({
      name: 'cancelled shard 9',
      failureEvidence: { status: 'captured' },
    });
    expect(calls).toHaveLength(30);
  });

  it('paginates job results so failures after the first 100 jobs are still reported', () => {
    const workflowRun = {
      id: 123,
      run_attempt: 1,
      display_title: 'CI',
      conclusion: 'failure',
      head_sha: 'c'.repeat(40),
    };
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      run_id: 123,
      name: `successful job ${index + 1}`,
      conclusion: 'success',
      steps: [],
    }));
    const failure = { id: 101, run_id: 123, name: 'failure after page one', conclusion: 'failure', steps: [] };
    const { run, calls } = scripted(
      ok(workflowRun),
      ok({ total_count: 101, jobs: firstPage }),
      ok({ total_count: 101, jobs: [failure] }),
      { status: 0, stdout: '##[error] failure after page one', stderr: '' }
    );

    const result = analyzeRun('123', 'o/r', { run });

    expect(result.jobs).toHaveLength(101);
    expect(result.nonSuccessJobs.map((job) => job.name)).toEqual(['failure after page one']);
    expect(calls[1].args[1]).toContain('page=1');
    expect(calls[2].args[1]).toContain('page=2');
  });

  it('links the matching Playwright report when an E2E job log has no failure marker', () => {
    const workflowRun = {
      id: 123,
      run_attempt: 2,
      display_title: 'CI',
      conclusion: 'failure',
      head_sha: 'd'.repeat(40),
      head_branch: 'main',
    };
    const job = {
      id: 456,
      run_id: 123,
      name: 'e2e (windows, windows-latest, 1, 2, 40, npm run test:e2e:install)',
      conclusion: 'failure',
      steps: [{ name: 'Run Playwright specs', number: 12, conclusion: 'failure' }],
    };
    const artifact = {
      id: 789,
      name: 'playwright-report-windows-shard-1-123-attempt-2',
      size_in_bytes: 4096,
      expired: false,
    };
    const workflow_run = { id: 123, head_sha: 'd'.repeat(40), head_branch: 'main' };
    const { run, calls } = scripted(
      ok(workflowRun),
      jobsPage([job]),
      { status: 0, stdout: 'cleanup completed without a recognized failure marker', stderr: '' },
      ok({ total_count: 1, artifacts: [{ ...artifact, workflow_run }] })
    );

    const result = analyzeRun('123', 'o/r', { run });
    const evidence = result.nonSuccessJobs[0].failureEvidence;

    expect(evidence.strategy).toBe('tail-fallback');
    expect(evidence.artifactLookup).toBe('matched');
    expect(evidence.relatedArtifacts).toEqual([
      { ...artifact, url: 'https://github.com/o/r/actions/runs/123/artifacts/789' },
    ]);
    expect(calls[3].args[1]).toContain('/actions/runs/123/artifacts?per_page=100&page=1');
  });

  const reportName = 'playwright-report-linux-shard-2-123-attempt-2';
  const sha = 'b'.repeat(40);
  const report = (overrides = {}) => ({
    id: 789,
    name: reportName,
    size_in_bytes: 4096,
    expired: false,
    workflow_run: { id: 123, head_sha: sha, head_branch: 'main' },
    ...overrides,
  });
  const recordedFor = (overrides) => ({ workflow_run: { id: 123, head_sha: sha, head_branch: 'main', ...overrides } });

  /** Run the analysis of one tail-fallback E2E job against an artifact listing. */
  function lookup(artifacts, runOverrides = {}) {
    const workflowRun = { id: 123, run_attempt: 2, conclusion: 'failure', head_sha: sha, head_branch: 'main' };
    const job = {
      id: 456,
      run_id: 123,
      name: 'e2e (linux, ubuntu-latest, 2, 2, 35, install)',
      conclusion: 'failure',
      steps: [],
    };
    const { run } = scripted(
      ok({ ...workflowRun, ...runOverrides }),
      jobsPage([job]),
      { status: 0, stdout: 'no recognized markers', stderr: '' },
      ok({ total_count: artifacts.length, artifacts })
    );
    return analyzeRun('123', 'o/r', { run }).nonSuccessJobs[0].failureEvidence;
  }

  it('matches the one report recorded for this run, commit and branch', () => {
    const other = report({ id: 1, name: 'coverage' });
    const evidence = lookup([other, report(recordedFor({ head_sha: sha.toUpperCase() }))]);

    expect(evidence.artifactLookup).toBe('matched');
    expect(evidence.relatedArtifacts).toEqual([
      {
        id: 789,
        name: reportName,
        size_in_bytes: 4096,
        expired: false,
        url: 'https://github.com/o/r/actions/runs/123/artifacts/789',
      },
    ]);
  });

  it.each([
    ['has expired', [report({ expired: true })], /expired/],
    ['is empty', [report({ size_in_bytes: 0 })], /empty/],
    ['has no expiry flag', [report({ expired: undefined })], /expiry and size/],
    ['has no size', [report({ size_in_bytes: undefined })], /expiry and size/],
    ['has no usable ID', [report({ id: '789/../../x' })], /valid ID/],
    ['has a zero ID', [report({ id: 0 })], /valid ID/],
    ['names no source run', [report({ workflow_run: undefined })], /not recorded/],
    ['belongs to another run', [report(recordedFor({ id: 124 }))], /not recorded/],
    ['was built from another commit', [report(recordedFor({ head_sha: 'c'.repeat(40) }))], /not recorded/],
    ['was built from another branch', [report(recordedFor({ head_branch: 'topic' }))], /not recorded/],
    ['shares its name with a second one', [report(), report({ id: 790 })], /2 artifacts/],
    ['shares its name with an expired one listed first', [report({ id: 788, expired: true }), report()], /2 artifacts/],
  ])('reports a report that %s as unavailable and links nothing', (_label, artifacts, reason) => {
    const evidence = lookup(artifacts);

    expect(evidence.artifactLookup).toBe('unavailable');
    expect(evidence.artifactLookupReason).toMatch(reason);
    expect(evidence.relatedArtifacts).toBeUndefined();
  });

  it.each([
    ['commit', { head_sha: '' }],
    ['branch', { head_branch: '' }],
  ])('matches nothing when the run reports no %s', (_label, runOverrides) => {
    const evidence = lookup([report()], runOverrides);

    expect(evidence.artifactLookup).toBe('unavailable');
    expect(evidence.artifactLookupReason).toMatch(/no commit and branch/);
  });

  it.each([
    ['there is no artifact at all', []],
    ['only another attempt uploaded one', [report({ name: 'playwright-report-linux-shard-2-123-attempt-1' })]],
  ])('reports no match when %s', (_label, artifacts) => {
    const evidence = lookup(artifacts);

    expect(evidence.artifactLookup).toBe('no-match');
    expect(evidence.artifactLookupReason).toBeUndefined();
  });

  it('records artifact lookup failure without discarding the run analysis', () => {
    const workflowRun = {
      id: 123,
      run_attempt: 1,
      display_title: 'CI',
      conclusion: 'failure',
      head_sha: 'e'.repeat(40),
    };
    const job = {
      id: 456,
      run_id: 123,
      name: 'e2e (linux, ubuntu-latest, 2, 2, 35, install)',
      conclusion: 'failure',
      steps: [],
    };
    const { run } = scripted(
      ok(workflowRun),
      jobsPage([job]),
      { status: 0, stdout: 'no recognized markers', stderr: '' },
      { status: 1, stdout: '', stderr: 'HTTP 403 artifact access denied' }
    );

    const result = analyzeRun('123', 'o/r', { run });

    expect(result.nonSuccessJobs[0].failureEvidence).toMatchObject({
      status: 'captured',
      strategy: 'tail-fallback',
      artifactLookup: 'unavailable',
    });
  });
});

describe('analyzeRun job inventory', () => {
  const headSha = 'a'.repeat(40);
  const workflowRun = { id: 123, run_attempt: 2, status: 'completed', conclusion: 'failure', head_sha: headSha };
  const jobsFrom = (first, count) =>
    Array.from({ length: count }, (_, index) => ({
      id: first + index,
      run_id: 123,
      run_attempt: 2,
      name: `job ${first + index}`,
      conclusion: 'success',
      steps: [],
    }));
  // A failed job on the first page: accepting the inventory would request its log.
  const failed = { ...jobsFrom(1, 1)[0], conclusion: 'failure' };
  const hundred = [failed, ...jobsFrom(2, 99)];
  const pageCall = (page) => ['api', `/repos/o/r/actions/runs/123/attempts/2/jobs?per_page=100&page=${page}`];
  const log = { status: 0, stdout: '##[error] failure evidence', stderr: '' };

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function analyze(pages, runDetails = workflowRun) {
    const { run, calls } = scripted(ok(runDetails), ...pages, log);
    let result = null;
    let error = null;
    try {
      result = analyzeRun('123', 'o/r', { run, sleep: vi.fn(), runAttempt: 2, expectedHeadSha: headSha });
    } catch (caught) {
      error = caught;
    }
    return { result, error, commands: calls.slice(1).map((call) => call.args) };
  }

  it.each([
    ['101 unique jobs over two pages', [jobsPage(hundred, 101), jobsPage(jobsFrom(101, 1), 101)], 101],
    ['exactly 100 jobs', [jobsPage(hundred, 100), jobsPage([], 100)], 100],
    ['a short page that is followed by the rest', [jobsPage([failed], 2), jobsPage(jobsFrom(2, 1), 2)], 2],
  ])('accepts %s', (_name, pages, count) => {
    const { result, error, commands } = analyze(pages);
    expect(error).toBeNull();
    expect(new Set(result.jobs.map((job) => job.id)).size).toBe(count);
    expect(result.jobs).toHaveLength(count);
    expect(commands).toEqual([
      pageCall(1),
      pageCall(2),
      ['api', '--allow-escape-sequences', '/repos/o/r/actions/jobs/1/logs'],
    ]);
  });

  it('accepts a run with zero jobs', () => {
    const { result, commands } = analyze([jobsPage([])]);
    expect(result.jobs).toEqual([]);
    expect(commands).toEqual([pageCall(1)]);
  });

  it('accepts a job without an attempt field from the exact attempt endpoint', () => {
    const { result, error, commands } = analyze([jobsPage([{ ...failed, run_attempt: undefined }])]);
    expect(error).toBeNull();
    expect(result.jobs).toHaveLength(1);
    expect(commands[0]).toEqual(pageCall(1));
  });

  it.each([
    ['an ID repeated on a later page', [jobsPage(hundred, 101), jobsPage([failed], 101)], /repeats job ID 1\b/],
    ['an ID repeated within a page', [jobsPage([failed, failed], 2)], /repeats job ID 1\b/],
    ['a total that changes', [jobsPage(hundred, 102), jobsPage(jobsFrom(101, 1), 101)], /changed from 102 to 101/],
    ['a total below the returned jobs', [jobsPage([failed, ...jobsFrom(2, 1)], 1)], /2 jobs.*total_count is 1\b/],
    [
      'an empty page before the total',
      [jobsPage(hundred, 101), jobsPage([], 101)],
      /100 of 101 jobs; page 2 was empty/,
    ],
    ['a missing total', [ok({ jobs: [failed] })], /no valid total_count/],
    ['a negative total', [jobsPage([], -1)], /no valid total_count/],
    ['a total sent as text', [jobsPage([failed], '1')], /no valid total_count/],
    ['a missing run ID', [jobsPage([{ ...failed, run_id: undefined }])], /no valid run ID/],
    ['a null run ID', [jobsPage([{ ...failed, run_id: null }])], /no valid run ID/],
    ['a textual run ID', [jobsPage([{ ...failed, run_id: '123' }])], /no valid run ID/],
    ['an unsafe run ID', [jobsPage([{ ...failed, run_id: 2 ** 53 }])], /no valid run ID/],
    ['a null job attempt', [jobsPage([{ ...failed, run_attempt: null }])], /no valid run attempt/],
    ['a textual job attempt', [jobsPage([{ ...failed, run_attempt: '2' }])], /no valid run attempt/],
    ['another attempt', [jobsPage([{ ...failed, run_attempt: 1 }])], /different run attempt/],
    ['another run', [jobsPage([{ ...failed, run_id: 124 }])], /different run\b/],
  ])('rejects %s before any log request', (_name, pages, reason) => {
    const { error, commands } = analyze(pages);
    expect(error?.message).toMatch(reason);
    expect(error.message).toMatch(/job inventory rejected/);
    expect(commands).toEqual(pages.map((_page, index) => pageCall(index + 1)));
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['unsafe', 2 ** 53],
    ['textual', 'not-an-id'.repeat(200)],
  ])('rejects a %s job ID without echoing it', (_name, id) => {
    const { error, commands } = analyze([jobsPage([{ ...failed, id }])]);
    expect(error?.message).toMatch(/job without a valid ID/);
    expect(error.message.length).toBeLessThan(300);
    expect(error.message).not.toContain('not-an-id');
    expect(commands).toEqual([pageCall(1)]);
  });

  it('stops at the pagination cap without reading logs', () => {
    const pages = Array.from({ length: 100 }, (_, index) => jobsPage(jobsFrom(index * 100 + 1, 100), 10_001));
    const { error, commands } = analyze(pages);
    expect(error?.message).toMatch(/pagination cap reached/);
    expect(commands).toEqual(pages.map((_page, index) => pageCall(index + 1)));
  });

  it('accepts exactly 10,000 jobs without a page beyond the cap', () => {
    const pages = Array.from({ length: 100 }, (_, index) => jobsPage(jobsFrom(index * 100 + 1, 100), 10_000));
    const { result, error, commands } = analyze(pages);
    expect(error).toBeNull();
    expect(result.jobs).toHaveLength(10_000);
    expect(commands).toEqual(pages.map((_page, index) => pageCall(index + 1)));
  });

  it('rejects a page larger than requested without reading logs', () => {
    const { error, commands } = analyze([jobsPage([...hundred, ...jobsFrom(101, 1)])]);
    expect(error?.message).toMatch(/page 1 exceeds the requested 100 jobs/);
    expect(commands).toEqual([pageCall(1)]);
  });

  it('reports an active run whose inventory changes between pages as unavailable', () => {
    const { error, commands } = analyze([jobsPage(hundred, 101), jobsPage(jobsFrom(101, 2), 102)], {
      ...workflowRun,
      status: 'in_progress',
      conclusion: null,
    });
    expect(error?.message).toMatch(/job inventory unavailable while the run is active: .*changed from 101 to 102/);
    expect(commands).toEqual([pageCall(1), pageCall(2)]);
  });

  it('still yields a fallback receipt after a rejected inventory', () => {
    const reportDir = makeTempDir('ph-ci-job-inventory-');
    try {
      expect(analyze([jobsPage([failed, failed], 2)]).error).not.toBeNull();
      expect(
        ensureReportReceipt({
          runId: '123',
          headSha,
          runAttempt: 2,
          checkoutOutcome: 'success',
          setupOutcome: 'success',
          installOutcome: 'success',
          analysisOutcome: 'failure',
          reportDir,
        })
      ).toMatchObject({ status: 'fallback-receipt-verified', failedStage: 'analysis' });
    } finally {
      removeDir(reportDir);
    }
  });
});

describe('generateReport', () => {
  it('writes attempt identity, job evidence, and a sanitized reproduction command to JSON and Markdown', () => {
    const reportDir = makeTempDir('ph-ci-report-output-');
    try {
      const reportPath = join(reportDir, 'ci-analysis-123.json');
      const result = generateReport(
        {
          run: {
            id: 123,
            run_attempt: 2,
            display_title: 'CI 123',
            conclusion: 'failure',
            head_sha: 'a'.repeat(40),
            event: 'push',
          },
          nonSuccessJobs: [
            {
              id: 456,
              name: 'CI checks',
              conclusion: 'failure',
              labels: ['ubuntu-latest'],
              started_at: 'start',
              completed_at: 'finish',
              steps: [{ name: 'Test', number: 10, conclusion: 'failure' }],
              failureEvidence: {
                status: 'captured',
                artifactLookup: 'matched',
                relatedArtifacts: [
                  {
                    id: 999,
                    name: 'playwright-report-windows-shard-1-123-attempt-2',
                    size_in_bytes: 4 * 1024 * 1024,
                    expired: false,
                    url: 'https://github.com/o/r/actions/runs/123/artifacts/999',
                  },
                ],
                excerpt: 'FAIL unit.test.ts\nAssertionError: expected one item\n```\n# forged heading',
              },
            },
          ],
          bisect: {
            status: 'found',
            firstBadCommit: 'a'.repeat(40),
            reproductionCommand: 'npm test -- token=secret-value `subcommand`',
            bisectOutput: 'FAIL reproduction output token=secret-value',
          },
        },
        reportPath
      );

      const json = JSON.parse(readFileSync(result.jsonPath, 'utf8'));
      const markdown = readFileSync(result.mdPath, 'utf8');
      expect(json.analysis.run.run_attempt).toBe(2);
      expect(json.analysis.nonSuccessJobs[0].failureEvidence.excerpt).toContain('AssertionError');
      expect(json.analysis.bisect.reproductionCommand).toContain('token=[REDACTED]');
      expect(json.analysis.bisect.reproductionCommand).not.toContain('secret-value');
      expect(json.analysis.bisect.bisectOutput).toContain('token=[REDACTED]');
      expect(json.analysis.bisect.bisectOutput).not.toContain('secret-value');
      expect(markdown).toContain('Run attempt**: 2');
      expect(markdown).toContain('CI checks');
      expect(markdown).toContain('AssertionError');
      expect(markdown).toContain('````text');
      expect(markdown).toContain('```\n# forged heading');
      expect(markdown).toContain(
        '[playwright-report-windows-shard-1-123-attempt-2](https://github.com/o/r/actions/runs/123/artifacts/999)'
      );
      expect(markdown).not.toContain('secret-value');
      expect(markdown).toContain('First bad for selected reproduction');
    } finally {
      removeDir(reportDir);
    }
  });
});

describe('ensureReportReceipt', () => {
  let reportDir;
  beforeEach(() => {
    reportDir = makeTempDir('ph-ci-receipt-');
  });
  afterEach(() => removeDir(reportDir));

  const expected = (extra = {}) => ({
    runId: '123',
    headSha: 'a'.repeat(40),
    runAttempt: 2,
    reportDir,
    ...extra,
  });

  it('preserves a readable detailed report that matches the exact event attempt and SHA', () => {
    generateReport(
      { run: { id: '123', run_attempt: 2, head_sha: 'a'.repeat(40), conclusion: 'failure' } },
      join(reportDir, 'ci-analysis-123.json')
    );

    expect(ensureReportReceipt(expected()).status).toBe('detailed-report-verified');
  });

  it('replaces missing or mismatched output with a small read-back-verified receipt', () => {
    generateReport(
      { run: { id: '123', run_attempt: 1, head_sha: 'b'.repeat(40), conclusion: 'failure' } },
      join(reportDir, 'ci-analysis-123.json')
    );

    const receipt = ensureReportReceipt(
      expected({ setupOutcome: 'success', installOutcome: 'success', analysisOutcome: 'failure' })
    );
    const json = readFileSync(receipt.jsonPath, 'utf8');
    const markdown = readFileSync(receipt.markdownPath, 'utf8');
    const parsed = JSON.parse(json);

    expect(receipt).toMatchObject({ status: 'fallback-receipt-verified', failedStage: 'analysis' });
    expect(parsed.analysis).toMatchObject({
      status: 'diagnosis-unavailable',
      run: { id: '123', head_sha: 'a'.repeat(40), run_attempt: 2 },
      failedStage: 'analysis',
    });
    expect(markdown).toContain('Run attempt: 2');
    expect(markdown).toContain('Event head SHA: ' + 'a'.repeat(40));
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(4096);
    expect(Buffer.byteLength(markdown)).toBeLessThanOrEqual(4096);
    expect(statSync(receipt.jsonPath).size).toBe(Buffer.byteLength(json));
    expect(
      ensureReportReceipt(expected({ setupOutcome: 'success', installOutcome: 'success', analysisOutcome: 'failure' }))
        .status
    ).toBe('fallback-receipt-verified');
  });

  it('preserves large run IDs as strings and reports the earliest failed stage', () => {
    const receipt = ensureReportReceipt(
      expected({
        runId: '98765432109876543210',
        setupOutcome: 'failure',
        installOutcome: 'success',
        analysisOutcome: 'success',
      })
    );

    expect(receipt.failedStage).toBe('setup-node');
    expect(JSON.parse(readFileSync(receipt.jsonPath, 'utf8')).analysis.run.id).toBe('98765432109876543210');
    expect(readFileSync(receipt.markdownPath, 'utf8')).toContain('98765432109876543210');
  });

  it('updates an initial unknown receipt when checkout failure becomes known', () => {
    expect(ensureReportReceipt(expected()).failedStage).toBe('unknown');

    const receipt = ensureReportReceipt(expected({ checkoutOutcome: 'failure' }));

    expect(receipt).toMatchObject({ status: 'fallback-receipt-verified', failedStage: 'checkout' });
    expect(JSON.parse(readFileSync(receipt.jsonPath, 'utf8')).analysis.failedStage).toBe('checkout');
  });

  it('replaces detailed JSON whose Markdown belongs to another attempt', () => {
    const report = generateReport(
      { run: { id: '123', run_attempt: 2, head_sha: 'a'.repeat(40), conclusion: 'failure' } },
      join(reportDir, 'ci-analysis-123.json')
    );
    writeFileSync(report.mdPath, '- **Run ID**: 123\n- **Run attempt**: 1\n- **Head SHA**: ' + 'a'.repeat(40));

    const receipt = ensureReportReceipt(expected());

    expect(receipt.status).toBe('fallback-receipt-verified');
    expect(JSON.parse(readFileSync(receipt.jsonPath, 'utf8')).analysis.run.run_attempt).toBe(2);
    expect(readFileSync(receipt.markdownPath, 'utf8')).toContain('Run attempt: 2');
  });
});

describe('CI Failure Analysis workflow artifact contract', () => {
  it('keeps failure analysis event-driven without a scheduled trigger', () => {
    const workflow = parseYaml(
      readFileSync(join(import.meta.dirname, '..', '..', '.github', 'workflows', 'ci-failure-analysis.yml'), 'utf8')
    );

    expect(Object.keys(workflow.on).sort()).toEqual(['workflow_dispatch', 'workflow_run']);
    expect(workflow.on.workflow_run).toEqual({ workflows: ['CI'], types: ['completed'], branches: ['main'] });
    expect(workflow.on).not.toHaveProperty('schedule');
    expect(workflow.jobs['reconcile-evidence'].if).toBe(
      "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'"
    );
  });

  it('keeps refused shadow plans for diagnosis and rejects malformed output', () => {
    const workflow = parseYaml(
      readFileSync(join(import.meta.dirname, '..', '..', '.github', 'workflows', 'ci-failure-analysis.yml'), 'utf8')
    );
    const steps = workflow.jobs['analyze-failure'].steps;
    const script = steps.find((step) => step.id === 'shadow').run;
    const dir = makeTempDir('ph-shadow-step-');
    try {
      mkdirSync(join(dir, 'scripts'));
      mkdirSync(join(dir, '.ci-reports'));
      writeFileSync(
        join(dir, 'scripts', 'ci-ledger-shadow.mjs'),
        `console.log(process.env.PLAN_OUTPUT); process.exitCode = Number(process.env.PLAN_STATUS);`
      );
      const plan = join(dir, '.ci-reports', 'ci-shadow-46.json');
      const run = (output, status) =>
        spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            RUN_ID: '46',
            RUN_ATTEMPT: '1',
            HEAD_SHA: 'e'.repeat(40),
            REPO: 'owner/repo',
            WORKFLOW_ID: '1',
            GITHUB_STEP_SUMMARY: join(dir, 'summary'),
            PLAN_OUTPUT: output,
            PLAN_STATUS: String(status),
          },
        });
      const refused = JSON.stringify({
        refusedArtifacts: [{ reason: 'mismatch' }],
        ops: [],
        findings: [],
        coverage: {},
      });
      expect(run(refused, 1).status).toBe(1);
      expect(JSON.parse(readFileSync(plan, 'utf8')).refusedArtifacts).toHaveLength(1);
      removeDir(plan);
      expect(run('not json', 0).status).not.toBe(0);
      expect(existsSync(plan)).toBe(false);
      expect(run(JSON.stringify({ refusedArtifacts: [], ops: [] }), 0).status).not.toBe(0);
      expect(existsSync(plan)).toBe(false);
      expect(run(JSON.stringify({ refusedArtifacts: [], ops: [], findings: [], coverage: {} }), 0).status).toBe(0);
      expect(readFileSync(join(dir, 'summary'), 'utf8')).toContain('Read-only plan');
    } finally {
      removeDir(dir);
    }
  });
  it.each(['\n', '\r\n'])(
    'uploads a read-only shadow plan for the exact analyzed source run with %j endings',
    (eol) => {
      const workflow = readFileSync(
        join(import.meta.dirname, '..', '..', '.github', 'workflows', 'ci-failure-analysis.yml'),
        'utf8'
      ).replace(/\r?\n/g, eol);
      expect(workflow).toContain("if: ${{ steps.analyze.outcome == 'success' && steps.receipt.outcome == 'success' }}");
      expect(workflow).toContain('--run-id "$RUN_ID" --run-attempt "$RUN_ATTEMPT" --head-sha "$HEAD_SHA"');
      const steps = parseYaml(workflow).jobs['analyze-failure'].steps;
      const isAdvisoryStep = (entries, id) => {
        const matches = entries.filter((step) => step.id === id);
        return matches.length === 1 && matches[0]['continue-on-error'] === true;
      };
      for (const id of ['shadow', 'shadow-upload']) expect(isAdvisoryStep(steps, id)).toBe(true);
      expect(
        isAdvisoryStep(
          steps.filter((step) => step.id !== 'shadow'),
          'shadow'
        )
      ).toBe(false);
      expect(
        isAdvisoryStep(
          steps.map((step) => (step.id === 'shadow-upload' ? { ...step, 'continue-on-error': false } : step)),
          'shadow-upload'
        )
      ).toBe(false);
      expect(workflow).toContain('WORKFLOW_ID: ${{ github.event.workflow_run.workflow_id }}');
      expect(workflow).toContain('--require-workflow-identity');
      expect(workflow).toContain('node scripts/ci-ledger-shadow.mjs plan --repo "$REPO" --workflow-id "$WORKFLOW_ID"');
      expect(workflow).toContain('".ci-reports/ci-analysis-${RUN_ID}.json" > "${plan}.tmp"');
      expect(workflow).toContain('id: receipt');
      expect(workflow).toContain('RUN_ATTEMPT: ${{ github.event.workflow_run.run_attempt }}');
      expect(workflow).toContain('HEAD_SHA: ${{ github.event.workflow_run.head_sha }}');
      expect(workflow).toContain("steps.shadow.outcome == 'success' || steps.shadow.outcome == 'failure'");
      expect(workflow).toContain('if (( plan_status != 0 )); then exit "$plan_status"; fi');
      expect(workflow).toContain('path: .ci-reports/ci-shadow-${{ github.event.workflow_run.id }}.json');
      expect(workflow).toContain('Coverage gaps: ');
      expect(workflow).toContain('No ledger writes or ticket assignments were made.');
      expect(workflow).toContain('::warning::CI shadow preprocessing or artifact upload failed');
    }
  );

  it('uploads the exact hidden report files and fails if they are missing', () => {
    const workflowPath = join(import.meta.dirname, '..', '..', '.github', 'workflows', 'ci-failure-analysis.yml');
    const workflow = readFileSync(workflowPath, 'utf8');

    expect(workflow).toContain('.ci-reports/ci-analysis-${{ github.event.workflow_run.id }}.json');
    expect(workflow).toContain('.ci-reports/ci-analysis-${{ github.event.workflow_run.id }}.md');
    expect(workflow).toContain(
      'name: ci-failure-analysis-${{ github.event.workflow_run.id }}-attempt-${{ github.event.workflow_run.run_attempt }}-observer-${{ github.run_id }}-attempt-${{ github.run_attempt }}'
    );
    expect(workflow).toContain('include-hidden-files: true');
    expect(workflow).toContain('if-no-files-found: error');
    expect(workflow).not.toContain('--test-script "npm run test:e2e:unit"');
    expect(workflow).not.toContain('ref: ${{ github.event.workflow_run.head_sha }}');
    expect(workflow).toContain(
      'group: ci-failure-analysis-${{ github.event.workflow_run.id }}-${{ github.event.workflow_run.run_attempt }}'
    );
    expect(workflow).toContain('cancel-in-progress: false');
    expect(workflow).toContain('RUN_ATTEMPT: ${{ github.event.workflow_run.run_attempt }}');
    expect(workflow).toContain('HEAD_SHA: ${{ github.event.workflow_run.head_sha }}');
    expect(workflow).toContain('Ensure exact report or fallback receipt');
    expect(workflow).toContain('name: Ensure initial failure receipt after checkout attempt');
    expect(workflow).toContain('if: ${{ always() }}');
    expect(workflow).toContain("if: ${{ always() && steps.checkout.outcome == 'success' }}");
    expect(workflow).toContain('name: Download exact source push boundary');
    expect(workflow).toContain('continue-on-error: true');
    expect(workflow).toContain('--name "ci-push-boundary-${RUN_ID}-attempt-${RUN_ATTEMPT}"');
    expect(workflow).toContain('--boundary-receipt "$BOUNDARY_RECEIPT"');
    expect(workflow.indexOf('name: Checkout')).toBeLessThan(
      workflow.indexOf('name: Ensure initial failure receipt after checkout attempt')
    );
  });

  it('records a best-effort boundary from the exact push event in the source CI run', () => {
    const workflowPath = join(import.meta.dirname, '..', '..', '.github', 'workflows', 'ci.yml');
    const workflow = readFileSync(workflowPath, 'utf8');
    for (const expression of [
      'capture-push-boundary:',
      "if: ${{ always() && github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
      'continue-on-error: true',
      'ATTRIBUTION_BASE: ${{ needs.ci-checks.outputs.attribution }}',
      'permissions: {}',
      'GITHUB_EVENT_PATH',
      'event.before',
      'event.after',
      'event.repository?.full_name',
      'ci-push-boundary-${{ github.run_id }}-attempt-${{ github.run_attempt }}',
      'retention-days: 30',
    ]) {
      expect(workflow).toContain(expression);
    }
  });

  it('admits failed, cancelled, or timed-out in-repository main pushes before checkout or install', () => {
    const workflowPath = join(import.meta.dirname, '..', '..', '.github', 'workflows', 'ci-failure-analysis.yml');
    const workflow = readFileSync(workflowPath, 'utf8');
    for (const expression of [
      "github.event.workflow_run.conclusion == 'failure'",
      "github.event.workflow_run.conclusion == 'cancelled'",
      "github.event.workflow_run.conclusion == 'timed_out'",
      "github.event.workflow_run.event == 'push'",
      "github.event.workflow_run.head_branch == 'main'",
      'github.event.workflow_run.head_repository.full_name == github.repository',
    ]) {
      expect(workflow).toContain(expression);
    }

    const repository = 'Bohdanus/ph';
    const admits = (run) =>
      ['failure', 'cancelled', 'timed_out'].includes(run.conclusion) &&
      run.event === 'push' &&
      run.head_branch === 'main' &&
      run.head_repository?.full_name === repository;
    const trusted = {
      conclusion: 'failure',
      event: 'push',
      head_branch: 'main',
      head_repository: { full_name: repository },
    };
    const cases = [
      ['same-repository main push failure', trusted, true],
      ['same-repository superseded main push cancellation', { ...trusted, conclusion: 'cancelled' }, true],
      ['same-repository main push timeout', { ...trusted, conclusion: 'timed_out' }, true],
      ['pull request from a branch named main', { ...trusted, event: 'pull_request' }, false],
      ['dispatch event', { ...trusted, event: 'workflow_dispatch' }, false],
      ['feature branch push', { ...trusted, head_branch: 'feature' }, false],
      ['foreign repository push', { ...trusted, head_repository: { full_name: 'fork/ph' } }, false],
      ['deleted or missing head repository', { ...trusted, head_repository: null }, false],
      ['successful run', { ...trusted, conclusion: 'success' }, false],
      ['cancelled non-push run', { ...trusted, conclusion: 'cancelled', event: 'workflow_dispatch' }, false],
    ];
    for (const [label, run, expected] of cases) expect(admits(run), label).toBe(expected);
  });
});

describe('getCommitRange', () => {
  let repo;
  // These cases only read the graph. Build it once to reduce Git process startup on Windows.
  beforeAll(() => {
    repo = makeRepo({ commits: 5, badFrom: 3 });
  }, 120_000);
  afterAll(() => {
    if (repo) removeDir(repo.dir);
  });

  it('lists the commits after `before` up to `after`, oldest first', () => {
    expect(getCommitRange(repo.shas[0], repo.shas[4], { cwd: repo.dir })).toEqual(repo.shas.slice(1));
  });

  it('throws, rather than returning an empty list, when git cannot resolve a commit', () => {
    expect(() => getCommitRange('f'.repeat(40), repo.shas[4], { cwd: repo.dir })).toThrow(/Invalid good commit/);
    expect(() => getCommitRange(repo.shas[0], 'f'.repeat(40), { cwd: repo.dir })).toThrow(/Invalid bad commit/);
  });

  it('throws outside a repository', () => {
    const elsewhere = makeTempDir('ph-ci-norepo-');
    try {
      expect(() => getCommitRange('HEAD~1', 'HEAD', { cwd: elsewhere })).toThrow();
    } finally {
      removeDir(elsewhere);
    }
  });

  it('rejects a `before` that is not an ancestor of `after`', () => {
    expect(() => getCommitRange(repo.shas[4], repo.shas[0], { cwd: repo.dir })).toThrow(/not an ancestor/);
  });

  it('treats an empty range as an error', () => {
    expect(() => getCommitRange(repo.shas[3], repo.shas[3], { cwd: repo.dir })).toThrow(/nothing to bisect|No commits/);
  });

  it('returns only commit IDs and parents from the local graph', () => {
    expect(getCommitRangeMetadata(repo.shas[0], repo.shas[2], { cwd: repo.dir })).toEqual([
      { sha: repo.shas[1], parents: [repo.shas[0]] },
      { sha: repo.shas[2], parents: [repo.shas[1]] },
    ]);
    const history = getCommitHistory(repo.shas[4], { cwd: repo.dir });
    expect(history.status).toBe('complete');
    expect(history.commits[0]).toEqual({ sha: repo.shas[4], parents: [repo.shas[3]] });
  });
});

describe('analyzePush', () => {
  let repo;
  beforeEach(() => {
    repo = makeRepo({ commits: 5, badFrom: 3 });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    removeDir(repo.dir);
  });

  it('keeps the push boundary unknown without an authentic before SHA', () => {
    const calls = [];
    const run = (cmd, args, options) => {
      calls.push(cmd);
      return runCommand(cmd, args, options);
    };

    const result = analyzePush(repo.shas[4], 'o/r', { cwd: repo.dir, run });

    expect(result).toMatchObject({
      commitsInPush: [],
      baseSha: null,
      afterSha: repo.shas[4],
      rangeStatus: 'unknown',
    });
    expect(result.headCommit).toEqual({ sha: repo.shas[4], parents: [repo.shas[3]] });
    expect(calls).not.toContain('gh');
  });

  it('uses a supplied boundary only after local ancestry and range verification', () => {
    const result = analyzePush(repo.shas[4], 'o/r', { cwd: repo.dir, beforeSha: repo.shas[0] });

    expect(result).toMatchObject({
      commitsInPush: repo.shas.slice(1),
      baseSha: repo.shas[0],
      afterSha: repo.shas[4],
      rangeStatus: 'operator-supplied-boundaries',
      rangeError: null,
    });
    expect(result.rangeCommits[0].parents).toEqual([repo.shas[0]]);
  });

  it('labels an authenticated push-event boundary separately from an operator-supplied boundary', () => {
    const result = analyzePush(repo.shas[4], 'o/r', {
      cwd: repo.dir,
      beforeSha: repo.shas[0],
      boundarySource: 'github-push-event-receipt',
    });

    expect(result).toMatchObject({
      baseSha: repo.shas[0],
      afterSha: repo.shas[4],
      rangeStatus: 'verified-push-boundary',
      boundarySource: 'github-push-event-receipt',
    });
  });
});

describe('push boundary receipts', () => {
  const after = 'a'.repeat(40);
  const before = 'b'.repeat(40);
  const sourceRun = {
    id: '123456',
    run_attempt: 2,
    head_sha: after,
    event: 'push',
    head_branch: 'main',
    repository_full_name: 'owner/repo',
    head_repository_full_name: 'owner/repo',
  };
  const receipt = {
    schemaVersion: 1,
    source: 'github-push-event',
    repository: 'owner/repo',
    event: 'push',
    ref: 'refs/heads/main',
    runId: '123456',
    runAttempt: 2,
    before,
    after,
  };

  it('accepts a receipt matching the exact same-repository push attempt and head', () => {
    expect(verifyPushBoundaryReceipt(receipt, { repo: 'owner/repo', run: sourceRun })).toEqual({
      status: 'verified',
      source: 'github-push-event-receipt',
      beforeSha: before,
      reason: null,
    });
  });

  it.each([
    ['repository', { repository: 'fork/repo' }, sourceRun],
    ['event', { event: 'pull_request' }, sourceRun],
    ['ref', { ref: 'refs/heads/feature' }, sourceRun],
    ['run ID', { runId: '654321' }, sourceRun],
    ['run attempt', { runAttempt: 1 }, sourceRun],
    ['after SHA', { after: 'c'.repeat(40) }, sourceRun],
    ['zero before SHA', { before: '0'.repeat(40) }, sourceRun],
    ['same before and after SHA', { before: after }, sourceRun],
    ['source event', {}, { ...sourceRun, event: 'workflow_dispatch' }],
    ['source branch', {}, { ...sourceRun, head_branch: 'feature' }],
    ['source repository', {}, { ...sourceRun, repository_full_name: 'fork/repo' }],
    ['source head repository', {}, { ...sourceRun, head_repository_full_name: '' }],
  ])('rejects a mismatched %s without returning a boundary', (_label, receiptChange, run) => {
    const result = verifyPushBoundaryReceipt({ ...receipt, ...receiptChange }, { repo: 'owner/repo', run });
    expect(result.status).toBe('unavailable');
    expect(result.beforeSha).toBeNull();
  });

  it('loads only a bounded regular receipt file under the runner temporary directory', () => {
    const runnerTemp = makeTempDir('ph-boundary-');
    const receiptPath = join(runnerTemp, 'ci-push-boundary.json');
    try {
      writeFileSync(receiptPath, JSON.stringify(receipt));
      expect(readPushBoundaryReceipt(receiptPath, { runnerTemp })).toMatchObject({ status: 'loaded', receipt });

      const outsidePath = join(runnerTemp, '..', 'outside.json');
      expect(readPushBoundaryReceipt(outsidePath, { runnerTemp }).status).toBe('unavailable');

      const linkPath = join(runnerTemp, 'linked.json');
      symlinkSync(receiptPath, linkPath);
      expect(readPushBoundaryReceipt(linkPath, { runnerTemp }).status).toBe('unavailable');

      writeFileSync(receiptPath, 'x'.repeat(16 * 1024 + 1));
      expect(readPushBoundaryReceipt(receiptPath, { runnerTemp }).status).toBe('unavailable');
    } finally {
      removeDir(runnerTemp);
    }
  });
});

describe('buildFailureSignatureBisectScript', () => {
  it('requires a literal signature and skips commits with unrelated failures', () => {
    const script = buildFailureSignatureBisectScript('npm test', 'selected failure marker');

    expect(script).toContain("grep -Fq -- 'selected failure marker'");
    expect(script).toContain('exit 125');
    expect(() => buildFailureSignatureBisectScript('npm test', '')).toThrow(/literal expected failure signature/);
  });

  it('matches a literal signature that contains a shell quote', () => {
    const signature = "Error: can't connect";
    const bad = buildFailureSignatureBisectScript(`printf '%s\\n' "${signature}"; exit 1`, signature);
    const good = buildFailureSignatureBisectScript(`printf '%s\\n' "${signature}"; exit 0`, signature);

    expect(spawnSync('bash', ['-c', bad], { encoding: 'utf8' })).toMatchObject({ status: 1 });
    expect(spawnSync('bash', ['-c', good], { encoding: 'utf8' })).toMatchObject({ status: 125 });
  });

  const marker = 'selected failure marker';
  const exitOf = (command) =>
    spawnSync('bash', ['-c', buildFailureSignatureBisectScript(command, marker)], { encoding: 'utf8' }).status;

  it.each([
    // test exit, verdict with the signature printed, verdict without it
    [0, 125, 0],
    [1, 1, 125],
    [2, 125, 125],
    [3, 125, 125],
    [42, 125, 125],
    [123, 125, 125],
    [124, 128, 128],
    [125, 125, 125],
    [126, 128, 128],
    [127, 128, 128],
    [130, 130, 130],
    [143, 143, 143],
  ])('judges exit %i as %i with the signature and %i without it', (status, matching, unrelated) => {
    expect(exitOf(`printf '%s\\n' '${marker}'; exit ${status}`)).toBe(matching);
    expect(exitOf(`printf 'other output\\n'; exit ${status}`)).toBe(unrelated);
  });

  it('gives no verdict for a missing executable or a signalled shell that printed the signature', () => {
    expect(exitOf(`printf '%s\\n' '${marker}'; ph-no-such-command`)).toBe(128);
    expect(exitOf(`printf '%s\\n' '${marker}'; kill -TERM $$`)).toBe(143);
  });

  it('reads the signature from stderr as well', () => {
    expect(exitOf(`printf '%s\\n' '${marker}' >&2; exit 1`)).toBe(1);
  });

  it('refuses a signature of several lines, which grep would read as alternatives', () => {
    expect(() => buildFailureSignatureBisectScript('npm test', 'first\nsecond')).toThrow(/single line/);
  });
});

describe('runBisectForPush', () => {
  let repo;
  let reportDir;
  beforeEach(() => {
    repo = makeRepo({ commits: 5, badFrom: 3 });
    reportDir = makeTempDir('ph-ci-reports-');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    removeDir(repo.dir);
    removeDir(reportDir);
  });

  const failureSignature = 'selected regression signature';
  const reproduction = `if test -f broken; then printf '%s\\n' '${failureSignature}'; exit 1; fi`;
  const push = (extra = {}) => {
    const baseSha = extra.baseSha ?? repo.shas[0];
    const afterSha = extra.afterSha ?? repo.shas[4];
    const baseIndex = repo.shas.indexOf(baseSha);
    const afterIndex = repo.shas.indexOf(afterSha);
    return {
      rangeStatus: 'operator-supplied-boundaries',
      baseSha,
      afterSha,
      commitsInPush: extra.commitsInPush ?? repo.shas.slice(baseIndex + 1, afterIndex + 1),
      ...extra,
    };
  };
  const options = (extra = {}) => ({ cwd: repo.dir, reportDir, expectedFailure: failureSignature, ...extra });
  const bisect = (info = push(), script = reproduction, extraOptions = {}) =>
    runBisectForPush(info, 'o/r', script, options(extraOptions));

  /** A runner that really runs git, remembers each bisect call, and can be told to throw. */
  function recording({ throwOn } = {}) {
    const calls = [];
    const run = (cmd, args, opts) => {
      if (cmd === 'git' && args[0] === 'clone') {
        calls.push({ command: 'clone', args: [...args], cwd: opts?.cwd });
      }
      if (cmd === 'git' && args[0] === 'bisect') {
        calls.push({ command: args.slice(0, 2).join(' '), args: [...args], cwd: opts?.cwd });
      }
      if (throwOn && cmd === 'git' && args.join(' ').startsWith(throwOn)) throw new Error('simulated timeout');
      return runCommand(cmd, args, opts);
    };
    return { run, calls };
  }

  it('finds the first bad commit only after both endpoints verify the selected failure', () => {
    const result = bisect();
    expect(result).toMatchObject({ status: 'attributed-for-selected-reproduction', firstBadCommit: repo.shas[2] });
    expect(isBisecting(repo.dir)).toBe(false);
    expect(git(repo.dir, ['symbolic-ref', '--short', 'HEAD']).stdout).toBe('main');
  });

  it('bisects a verified push boundary on a linear history', () => {
    const verified = analyzePush(repo.shas[4], 'o/r', {
      cwd: repo.dir,
      beforeSha: repo.shas[0],
      boundarySource: 'github-push-event-receipt',
    });
    expect(verified.rangeStatus).toBe('verified-push-boundary');
    expect(verified.headCommit.parents).toEqual([repo.shas[3]]);
    expect(bisect(verified)).toMatchObject({
      status: 'attributed-for-selected-reproduction',
      firstBadCommit: repo.shas[2],
    });
  });

  it('uses the push base when one is given', () => {
    const result = bisect(push({ baseSha: repo.shas[1] }));
    expect(result.firstBadCommit).toBe(repo.shas[2]);
  });

  it('can attribute a one-commit range when both endpoints prove the signature change', () => {
    const result = bisect(push({ baseSha: repo.shas[1], afterSha: repo.shas[2] }));

    expect(result).toMatchObject({ status: 'attributed-for-selected-reproduction', firstBadCommit: repo.shas[2] });
  });

  it('resets the bisect even when `bisect run` throws', () => {
    const { run, calls } = recording({ throwOn: 'bisect run' });
    expect(() => bisect(push(), reproduction, { run })).toThrow(/simulated timeout/);
    expect(calls.at(-1).command).toBe('bisect reset');
    expect(calls.at(-1).cwd).not.toBe(repo.dir);
    expect(isBisecting(repo.dir)).toBe(false);
    expect(git(repo.dir, ['symbolic-ref', '--short', 'HEAD']).stdout).toBe('main');
  });

  it('keeps an existing manual bisect in the calling checkout intact', () => {
    git(repo.dir, ['bisect', 'start', repo.shas[4], repo.shas[0]]);
    const originalLog = git(repo.dir, ['bisect', 'log']).stdout;
    const originalHead = git(repo.dir, ['rev-parse', 'HEAD']).stdout;

    const result = bisect();

    expect(result.firstBadCommit).toBe(repo.shas[2]);
    expect(isBisecting(repo.dir)).toBe(true);
    expect(git(repo.dir, ['bisect', 'log']).stdout).toBe(originalLog);
    expect(git(repo.dir, ['rev-parse', 'HEAD']).stdout).toBe(originalHead);
  });

  it('runs every bisect command in a disposable clone', () => {
    const { run, calls } = recording();
    bisect(push(), reproduction, { run });
    const bisectCalls = calls.filter((call) => call.command.startsWith('bisect'));
    expect(bisectCalls.map((call) => call.command)).toEqual([
      'bisect start',
      'bisect bad',
      'bisect good',
      'bisect run',
      'bisect reset',
    ]);
    const clone = calls.find((call) => call.command === 'clone');
    const checkout = bisectCalls[0].cwd;
    expect(clone.args.slice(0, 3)).toEqual(['clone', '--no-checkout', realpathSync(repo.dir)]);
    expect(clone.args).not.toContain('--shared');
    expect(clone.args[3]).toBe(checkout);
    expect(checkout).not.toBe(repo.dir);
    expect(relative(repo.dir, checkout).startsWith('..')).toBe(true);
    expect(bisectCalls.every((call) => call.cwd === checkout)).toBe(true);
    expect(existsSync(checkout)).toBe(false);
  });

  it('preserves source dependencies when cleaning the linked clone', () => {
    const sourceNodeModules = join(repo.dir, 'node_modules');
    mkdirSync(sourceNodeModules);
    const dependencySentinel = join(sourceNodeModules, 'bisect-cleanup-sentinel.txt');
    writeFileSync(dependencySentinel, 'source dependencies must survive clone cleanup');
    const { run: recordedRun } = recording();
    let cloneRoot;
    let cloneNodeModules;
    const run = (cmd, args, opts) => {
      if (cmd === 'git' && args[0] === 'checkout') {
        cloneRoot = opts.cwd;
        cloneNodeModules = realpathSync(join(cloneRoot, 'node_modules'));
      }
      return recordedRun(cmd, args, opts);
    };

    runBisectForPush(push(), 'o/r', 'test ! -f broken', options({ run }));

    expect(cloneNodeModules).toBe(realpathSync(sourceNodeModules));
    expect(existsSync(cloneRoot)).toBe(false);
    expect(readFileSync(dependencySentinel, 'utf8')).toBe('source dependencies must survive clone cleanup');
  });

  it('says nothing about dependencies when none were borrowed from the checkout', () => {
    expect(bisect()).not.toHaveProperty('dependencyCaveat');
  });

  it('says the packages were borrowed and unverified even while the lockfile is the same everywhere', () => {
    mkdirSync(join(repo.dir, 'node_modules'));

    const result = bisect();

    expect(result.dependencyCaveat).toMatch(/not verified/);
    expect(result.dependencyCaveat).not.toMatch(/package-lock/);
  });

  it('says the lockfiles could not be compared when git cannot read one', () => {
    mkdirSync(join(repo.dir, 'node_modules'));
    const { run: recordedRun } = recording();
    const run = (cmd, args, opts) =>
      cmd === 'git' && args[0] === 'ls-tree'
        ? { status: 128, stdout: '', stderr: 'fatal' }
        : recordedRun(cmd, args, opts);

    expect(bisect(push(), reproduction, { run }).dependencyCaveat).toMatch(/could not be compared/);
  });

  it('warns when the installed packages were resolved from another lockfile than the range', () => {
    mkdirSync(join(repo.dir, 'node_modules'));
    // Untracked in the checkout, absent at both endpoints: the installed packages answer to a lockfile no commit had.
    writeFileSync(join(repo.dir, 'package-lock.json'), '{ "lockfileVersion": 3 }\n');

    const result = bisect();

    expect(result.firstBadCommit).toBe(repo.shas[2]);
    expect(result.dependencyCaveat).toMatch(/package-lock\.json is not the same/);
  });

  it('warns when a commit inside the range changed the lockfile, even if it was changed back', () => {
    mkdirSync(join(repo.dir, 'node_modules'));
    const lockfile = join(repo.dir, 'package-lock.json');
    const record = (message) => {
      git(repo.dir, ['add', '-A', 'package-lock.json']);
      git(repo.dir, ['commit', '-q', '-m', message]);
      return git(repo.dir, ['rev-parse', 'HEAD']).stdout.trim();
    };
    writeFileSync(lockfile, '{}\n');
    const added = record('add a dependency');
    rmSync(lockfile);
    const removed = record('take it out again');
    const info = push();
    const range = { ...info, afterSha: removed, commitsInPush: [...info.commitsInPush, added, removed] };

    expect(bisect(range).dependencyCaveat).toMatch(/package-lock\.json is not the same/);
  });

  it('cleans the temporary checkout if linking source dependencies fails', () => {
    const sourceNodeModules = join(repo.dir, 'node_modules');
    mkdirSync(sourceNodeModules);
    const { run: recordedRun } = recording();
    let sessionRoot;
    const run = (cmd, args, opts) => {
      const result = recordedRun(cmd, args, opts);
      if (cmd === 'git' && args[0] === 'clone' && result.status === 0) {
        const cloneRoot = args[3];
        sessionRoot = dirname(cloneRoot);
        mkdirSync(join(cloneRoot, 'node_modules'));
      }
      return result;
    };

    try {
      expect(() => runBisectForPush(push(), 'o/r', 'test ! -f broken', options({ run }))).toThrow();
      expect(sessionRoot).toBeDefined();
      expect(existsSync(sessionRoot)).toBe(false);
    } finally {
      if (sessionRoot && existsSync(sessionRoot)) removeDir(sessionRoot);
    }
  });

  it('refuses an in-checkout temp path before creating the report directory', () => {
    const originalEntries = readdirSync(repo.dir).sort();
    const unsafeReportDir = join(repo.dir, '.ci-reports-from-rejected-bisect');
    for (const key of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(key, repo.dir);

    expect(() => runBisectForPush(push(), 'o/r', 'test ! -f broken', options({ reportDir: unsafeReportDir }))).toThrow(
      /Temporary CI bisect directory must be outside the source checkout/
    );
    expect(readdirSync(repo.dir).sort()).toEqual(originalEntries);
    expect(existsSync(unsafeReportDir)).toBe(false);
  });

  it('does not bisect when the bad endpoint no longer reproduces the signature', () => {
    const result = bisect(push(), 'true');

    expect(result).toMatchObject({ status: 'not-reproduced' });
    expect(result.firstBadCommit).toBeUndefined();
  });

  it('does not bisect when the supplied good endpoint also reproduces the failure', () => {
    const result = bisect(push(), `printf '%s\\n' '${failureSignature}'; exit 1`);

    expect(result).toMatchObject({ status: 'baseline-not-good' });
    expect(result.firstBadCommit).toBeUndefined();
  });

  it('does not attribute an unrelated failure at the bad endpoint', () => {
    const result = bisect(push(), `if test -f broken; then echo unrelated-error; exit 1; fi`);

    expect(result).toMatchObject({ status: 'not-reproduced' });
    expect(result.firstBadCommit).toBeUndefined();
  });

  it('does not start without explicit boundaries and a failure-specific reproduction', () => {
    const { run, calls } = recording();
    const unknown = push({ rangeStatus: 'unknown', baseSha: null, afterSha: null });
    const result = bisect(unknown, reproduction, { run });

    expect(result).toMatchObject({ status: 'skipped' });
    expect(calls).toEqual([]);
    expect(bisect(push(), 'true', { expectedFailure: null })).toMatchObject({ status: 'skipped' });
  });

  it.each([
    ['unknown', 'unknown'],
    ['flattened-tip', 'flattened-tip'],
    ['an accepted status with a suffix', 'verified-push-boundary-unverified'],
    ['a prefix of an accepted status', 'verified'],
    ['an accepted status in another case', 'VERIFIED-PUSH-BOUNDARY'],
    ['missing', undefined],
  ])('does not bisect a push whose range status is %s, even with valid endpoints', (_label, rangeStatus) => {
    const { run, calls } = recording();
    const result = bisect(push({ rangeStatus }), reproduction, { run });

    expect(result).toMatchObject({ status: 'skipped' });
    expect(result.firstBadCommit).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it.each([
    ['operator-supplied-boundaries', 'baseSha'],
    ['operator-supplied-boundaries', 'afterSha'],
    ['verified-push-boundary', 'baseSha'],
    ['verified-push-boundary', 'afterSha'],
  ])('skips a %s push that is missing %s instead of resolving a range', (rangeStatus, field) => {
    const { run, calls } = recording();
    const result = bisect(push({ rangeStatus, [field]: null }), reproduction, { run });

    expect(result).toMatchObject({ status: 'skipped' });
    expect(calls).toEqual([]);
  });

  it('rejects a supplied commit list that differs from its verified boundaries', () => {
    const { run, calls } = recording();
    const result = bisect(push({ commitsInPush: [repo.shas[1]] }), reproduction, { run });

    expect(result).toMatchObject({ status: 'range-mismatch' });
    expect(calls).toEqual([]);
  });

  it('reports an endpoint infrastructure abort without attempting attribution', () => {
    const result = bisect(push(), 'exit 130');

    expect(result).toMatchObject({ status: 'unavailable' });
    expect(result.firstBadCommit).toBeUndefined();
  });

  it.each([
    [2, 'not-reproduced'],
    [124, 'unavailable'],
    [126, 'unavailable'],
    [127, 'unavailable'],
  ])('does not start a bisect when the bad endpoint prints the signature but exits %i', (status, outcome) => {
    const { run, calls } = recording();
    const script = `if test -f broken; then printf '%s\\n' '${failureSignature}'; exit ${status}; fi`;
    const result = bisect(push(), script, { run });

    expect(result).toMatchObject({ status: outcome });
    expect(calls.filter((call) => call.command.startsWith('bisect'))).toEqual([]);
  });

  it.each([
    [1, 'baseline-not-good'],
    [127, 'unavailable'],
  ])('does not start a bisect when the good endpoint exits %i', (status, outcome) => {
    const { run, calls } = recording();
    const script = `if test -f broken; then printf '%s\\n' '${failureSignature}'; exit 1; else exit ${status}; fi`;
    const result = bisect(push(), script, { run });

    expect(result).toMatchObject({ status: outcome });
    expect(calls.filter((call) => call.command.startsWith('bisect'))).toEqual([]);
  });

  it('reports a wrapper that could not be started as inconclusive, not as a finding about the commit', () => {
    const { run: recorded } = recording();
    const run = (cmd, args, opts) =>
      cmd === 'bash' ? { status: 127, stdout: '', stderr: 'bash: not found' } : recorded(cmd, args, opts);

    expect(bisect(push(), reproduction, { run })).toMatchObject({ status: 'unavailable' });
  });

  it.each([
    ['bad', 'if test -f broken; then exit 125; fi'],
    ['good', `if test -f broken; then printf '%s\\n' '${failureSignature}'; exit 1; else exit 125; fi`],
  ])('reports a skip at the %s endpoint as inconclusive', (label, script) => {
    const result = bisect(push(), script);

    expect(result).toMatchObject({ status: 'unavailable' });
    expect(result.reason).toContain(`${label} endpoint (the command exited 125)`);
  });

  it('says which status the command gave when the bad endpoint does not qualify', () => {
    const result = bisect(push(), `printf '%s\\n' '${failureSignature}'; exit 2`);

    expect(result.reason).toContain('(the command exited 2)');
  });

  /** Fails for the selected reason from the third commit on, except that one middle commit does something else. */
  const atThirdCommit = (instead) =>
    `if [ "$(git rev-parse HEAD)" = '${repo.shas[2]}' ]; then ${instead}; fi; ${reproduction}`;

  it.each([
    ['cannot run the test', 127],
    ['times out', 124],
    ['fails for another reason', 2],
  ])('attributes nothing when a middle commit %s yet prints the signature', (_label, status) => {
    const result = bisect(push(), atThirdCommit(`printf '%s\\n' '${failureSignature}'; exit ${status}`));

    expect(result.firstBadCommit).toBeUndefined();
    expect(result.error).toMatch(/did not complete/);
  });

  it('ignores a first-bad line printed by the test when the run aborts', () => {
    const line = `${'a'.repeat(40)} is the first bad commit`;
    const result = bisect(push(), atThirdCommit(`printf '%s\\n' '${line}'; exit 127`));

    expect(result.firstBadCommit).toBeUndefined();
    expect(result.error).toMatch(/did not complete/);
  });

  it('passes a per-run test wrapper to Git and removes it with the temporary clone', () => {
    let wrapperContents = '';
    const run = (cmd, args, opts) => {
      if (cmd === 'git' && args[0] === 'bisect' && args[1] === 'run') {
        wrapperContents = readFileSync(args[2], 'utf8');
      }
      return runCommand(cmd, args, opts);
    };

    bisect(push(), reproduction, { run });

    expect(wrapperContents).toContain(`grep -Fq -- '${failureSignature}'`);
    expect(wrapperContents).toContain('exit 125');
    expect(existsSync(join(reportDir, 'bisect-test.sh'))).toBe(false);
  });

  it('throws before creating a clone when the supplied range is not bisectable', () => {
    const { run, calls } = recording();
    const invalid = push({ baseSha: repo.shas[4], afterSha: repo.shas[3], commitsInPush: [repo.shas[3]] });
    expect(() => bisect(invalid, reproduction, { run })).toThrow(/not an ancestor|nothing to bisect/);
    expect(calls).toEqual([]);
  });

  it('does not bisect when the supplied range has no verified commits', () => {
    const { run, calls } = recording();
    const result = bisect(push({ commitsInPush: [] }), reproduction, { run });
    expect(result).toMatchObject({ status: 'insufficient-range' });
    expect(result.firstBadCommit).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('redacts output from the selected reproduction before returning bisect evidence', () => {
    const script = `if test -f broken; then printf 'token=secret-value ${failureSignature}\\n'; exit 1; fi`;
    const result = bisect(push(), script);

    expect(result.firstBadCommit).toBe(repo.shas[2]);
    expect(result.bisectOutput).toContain('token=[REDACTED]');
    expect(result.bisectOutput).not.toContain('secret-value');
  });
});

describe('entry point guard', () => {
  const script = join(import.meta.dirname, '..', 'ci-issue-detect.mjs');

  it('importing the module runs nothing and prints nothing', () => {
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(script).href)});`],
      { encoding: 'utf8' }
    );
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('');
    expect(result.status).toBe(0);
  });

  it('still runs as a command', () => {
    const result = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('CI Issue Detection');
  });
});

describe('assertSafeId', () => {
  it('accepts hex shas and numeric run ids and rejects path traversal', async () => {
    const { assertSafeId } = await import('../ci-issue-detect.mjs');
    expect(() => assertSafeId('abc1234', /^[0-9a-f]{7,64}$/i, '--sha')).not.toThrow();
    expect(() => assertSafeId('123456789', /^\d{1,20}$/, '--run-id')).not.toThrow();
    expect(() => assertSafeId('../../etc/passwd', /^[0-9a-f]{7,64}$/i, '--sha')).toThrow(/--sha/);
    expect(() => assertSafeId('12 34', /^\d{1,20}$/, '--run-id')).toThrow(/--run-id/);
  });
});

describe('flagValue', () => {
  it('returns the following value and rejects a missing one or another flag', async () => {
    const { flagValue } = await import('../ci-issue-detect.mjs');
    expect(flagValue(['--sha', 'abc1234'], 0, '--sha')).toBe('abc1234');
    expect(() => flagValue(['--sha'], 0, '--sha')).toThrow(/--sha requires a value/);
    expect(() => flagValue(['--run-id', '--repo', 'o/r'], 0, '--run-id')).toThrow(/--run-id requires a value/);
  });
});
