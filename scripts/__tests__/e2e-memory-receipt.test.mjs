import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { classifyLinuxRun, memoryEventsDelta, parseMemoryEvents, receiptIdentity } from '../lib/e2e-memory-cap.mjs';
import { validWindowsJobReceipt } from '../e2e-run/windows-memory-cap.mjs';

// These tests launch native processes.
vi.setConfig({ testTimeout: 30_000 });

const events = (extra = {}) => ({ low: 0, high: 0, max: 0, oom: 0, oom_kill: 0, ...extra });
const run = (extra = {}) =>
  classifyLinuxRun({
    cancelled: 0,
    delta: events(),
    peakBytes: 1,
    done: { exitCode: 0, childExitCode: 0, childSignal: null, lingering: false },
    serviceExit: 0,
    ...extra,
  });

describe('memory.events evidence', () => {
  it('reads complete counters', () => {
    expect(parseMemoryEvents('low 0\nhigh 0\nmax 3\noom 1\noom_kill 1\n')).toMatchObject({ max: 3, oom: 1 });
  });

  it.each([
    ['a missing required counter', 'max 0\noom 0'],
    ['a non-numeric counter', 'max 0\noom 0\noom_kill x'],
    ['a negative counter', 'max 0\noom 0\noom_kill -1'],
    ['a truncated line', 'max 0\noom 0\noom_kill'],
    ['an empty file', ''],
  ])('rejects %s', (_, text) => {
    expect(() => parseMemoryEvents(text)).toThrow(/memory\.events/);
  });

  it('reports missing or decreasing counters as unknown, never as zero', () => {
    expect(memoryEventsDelta(events({ max: 1 }), events({ max: 4 })).max).toBe(3);
    expect(memoryEventsDelta(events({ oom_kill: 1 }), events())).toBeNull();
    expect(memoryEventsDelta(events(), { max: 0, oom: 0 })).toBeNull();
    expect(memoryEventsDelta(events(), undefined)).toBeNull();
  });
});

describe('Linux receipt classification', () => {
  it('qualifies a clean measured run', () => {
    expect(run()).toEqual({ classification: 'success', exitCode: 0, complete: true, causes: [] });
  });

  it('fails a confirmed OOM kill even when the command exits successfully', () => {
    expect(run({ delta: events({ oom_kill: 1 }) })).toMatchObject({
      classification: 'oom',
      exitCode: 1,
      causes: ['memory-oom'],
    });
  });

  it('keeps max-only limit pressure distinct from OOM', () => {
    expect(run({ delta: events({ max: 5 }) })).toMatchObject({
      classification: 'success',
      exitCode: 0,
      causes: ['memory-limit-pressure'],
    });
  });

  it('preserves the original failure beside a breach and a cancellation', () => {
    const done = { exitCode: 3, childExitCode: 3, childSignal: null, lingering: false };
    expect(run({ delta: events({ oom: 1, max: 1 }), done }).causes).toEqual([
      'memory-oom',
      'memory-limit-pressure',
      'child-failure',
    ]);
    expect(run({ cancelled: 143, delta: events({ oom_kill: 1 }) })).toMatchObject({
      classification: 'cancelled',
      exitCode: 143,
      causes: ['cancelled', 'memory-oom'],
    });
  });

  it.each([
    ['counters', { delta: null }],
    ['peak', { peakBytes: null }],
    ['the child outcome', { done: undefined }],
  ])('refuses to qualify a run without %s', (_, missing) => {
    expect(run(missing)).toMatchObject({
      classification: 'unsupported',
      exitCode: 1,
      complete: false,
      causes: ['evidence-incomplete'],
    });
  });
});

describe('receipt identity', () => {
  const sha = (digit) => digit.repeat(40);
  const env = {
    GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '2',
    GITHUB_JOB: 'e2e',
    GITHUB_SHA: sha('c'),
    GITHUB_WORKFLOW_SHA: sha('b'),
  };
  const provenance = { sourceSha: sha('a'), runId: '123', runAttempt: 2 };

  it('records run, shard and separate source and workflow identity', () => {
    expect(receiptIdentity({ env, command: ['node', 'x', '--shard=3/8'], provenance })).toEqual({
      runId: '123',
      runAttempt: 2,
      job: 'e2e',
      shard: '3/8',
      sourceSha: sha('a'),
      workflowSha: sha('b'),
    });
  });

  it('rejects provenance from a prior attempt and unbounded values', () => {
    const stale = { ...provenance, runAttempt: 1 };
    expect(receiptIdentity({ env, command: [], provenance: stale }).sourceSha).toBeNull();
    const hostile = { GITHUB_RUN_ID: '/home/x', GITHUB_JOB: 'x'.repeat(500), GITHUB_WORKFLOW_SHA: 'main' };
    expect(Object.values(receiptIdentity({ env: hostile, command: ['--shard=/tmp'] }))).toEqual(Array(6).fill(null));
  });
});

describe('Windows job receipt validation', () => {
  const native = {
    backend: 'windows-job-object',
    metric: 'job-committed-bytes',
    requestedBytes: 100,
    configuredBytes: 100,
    peakBytes: 50,
    memoryLimitNotifications: 0,
    completed: true,
    rootExitCode: 0,
    lingeringDescendants: false,
    error: null,
  };
  it('accepts only a complete typed native receipt', () => {
    expect(validWindowsJobReceipt(native, 100)).toBe(true);
    for (const key of Object.keys(native)) {
      const missing = { ...native };
      delete missing[key];
      expect(validWindowsJobReceipt(missing, 100), key).toBe(false);
    }
    expect(validWindowsJobReceipt({ ...native, error: '' }, 100)).toBe(false);
    expect(validWindowsJobReceipt(null, 100)).toBe(false);
  });
});

describe('supervisor receipt file', () => {
  // The macOS route runs the whole receipt writer on every host without a cap.
  function supervise(dir, args) {
    const cli = pathToFileURL(resolve('scripts/e2e-memory-cap.mjs')).href;
    const script = [
      "Object.defineProperty(process, 'platform', { value: 'darwin' });",
      'process.argv = [process.execPath, "cli", ...' + JSON.stringify(args) + '];',
      'await import(' + JSON.stringify(cli) + ');',
    ].join(' ');
    const env = { ...process.env, GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '1' };
    return spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, env, encoding: 'utf8' });
  }
  function temporary(fn) {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-receipt-test-'));
    try {
      return fn(dir, join(dir, 'receipt.json'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('writes a versioned receipt atomically and keeps the child exit', () =>
    temporary((dir, path) => {
      const result = supervise(dir, ['--receipt', path, '--', process.execPath, '-e', 'process.exit(7)']);
      expect(result.status, result.stderr).toBe(7);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
        version: 2,
        platform: 'darwin',
        backend: 'not-applicable',
        enforcement: 'not-applicable',
        classification: 'not-applicable',
        runId: '77',
        runAttempt: 1,
        childExitCode: 7,
        childSignal: null,
        exitCode: 7,
      });
      expect(readdirSync(dir)).toEqual(['receipt.json']);
    }));

  it('removes a prior receipt before anything can fail', () =>
    temporary((dir, path) => {
      writeFileSync(path, '{"classification":"success"}');
      const result = supervise(dir, ['--receipt', path, '--limit-bytes', '-1', '--', process.execPath, '-v']);
      expect(result.status).not.toBe(0);
      expect(existsSync(path)).toBe(false);
    }));
});
