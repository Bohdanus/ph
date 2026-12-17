import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_TIMEOUT_MS,
  E2E_UNIT_CONFIG,
  EXIT,
  EXPORT_HELPER_TEST,
  VITEST_ENTRY,
  buildVitestArgs,
  evaluateReport,
  main,
  parseArgs,
  runPreflight,
} from '../check-export-helper-preflight.mjs';

// The integration cases start real Vitest processes, so a test costs spawn time; the 5 s default is a coin flip.
vi.setConfig({ testTimeout: 30_000 });

const IS_WINDOWS = process.platform === 'win32';
const SCRIPT = join(import.meta.dirname, '..', 'check-export-helper-preflight.mjs');
const VITEST_NODE_MODULES = dirname(dirname(createRequire(import.meta.url).resolve('vitest')));
const ROOT = resolve('/fake root/with spaces/ph');
const FILE = join(ROOT, ...EXPORT_HELPER_TEST.split('/'));
const REPORT_FILE = join(resolve('/fake temp'), 'report.json');

const test = (status) => ({ ancestorTitles: [], fullName: `a ${status}`, status, title: status });

function goodReport(overrides = {}, file = {}) {
  const results = file.assertionResults ?? [test('passed'), test('passed'), test('passed')];
  const counted = Array.isArray(results) ? results : [];
  const passed = counted.filter((entry) => entry?.status === 'passed').length;
  const failed = counted.filter((entry) => entry?.status === 'failed').length;
  return {
    numTotalTestSuites: 1,
    numTotalTests: counted.length,
    numPassedTests: passed,
    numFailedTests: failed,
    success: failed === 0,
    testResults: [{ name: FILE, status: failed === 0 ? 'passed' : 'failed', assertionResults: results, ...file }],
    ...overrides,
  };
}

const reason = (report, extra) => evaluateReport(report, { root: ROOT, ...extra });

describe('the contract numbers', () => {
  it('pins the exit codes and the limits a caller depends on', () => {
    expect(EXIT).toEqual({ PROVED: 0, NOT_PROVED: 1, COULD_NOT_RUN: 2, USAGE: 3 });
    expect(Object.isFrozen(EXIT)).toBe(true);
    expect(DEFAULT_TIMEOUT_MS).toBe(300_000);
  });
});

describe('buildVitestArgs', () => {
  it('is exactly the e2e unit config, the one helper file and a JSON report, one literal token each', () => {
    expect(buildVitestArgs({ root: ROOT, reportFile: REPORT_FILE })).toEqual([
      join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'),
      '--run',
      '--config',
      'vitest.e2e.config.ts',
      '--no-cache',
      '--no-fsModuleCache',
      '--no-allowOnly',
      'e2e/export/__tests__/helpers.unit.test.ts',
      '--reporter=json',
      `--outputFile.json=${REPORT_FILE}`,
    ]);
    expect(VITEST_ENTRY).toBe('node_modules/vitest/vitest.mjs');
    expect(E2E_UNIT_CONFIG).toBe('vitest.e2e.config.ts');
  });

  it('keeps a path with spaces as a single token (no shell splitting is ever involved)', () => {
    const args = buildVitestArgs({ root: '/my repo/a b', reportFile: '/tmp/my report/r.json' });
    expect(args).toHaveLength(10);
    expect(args[0]).toContain('my repo');
    expect(args[9]).toBe('--outputFile.json=/tmp/my report/r.json');
  });
});

describe('evaluateReport', () => {
  it('accepts a report that names exactly the intended file with passing tests and nothing else', () => {
    const verdict = reason(goodReport());
    expect(verdict).toEqual({
      ok: true,
      reason: 'proved',
      detail: `3 test(s) passed in ${EXPORT_HELPER_TEST}`,
      passed: 3,
      skipped: 0,
    });
  });

  it('accepts skipped tests beside passing ones, but not skipped tests alone', () => {
    expect(
      reason(goodReport({}, { assertionResults: [test('passed'), test('skipped'), test('pending'), test('todo')] })).ok
    ).toBe(true);
    const onlySkipped = reason(goodReport({}, { assertionResults: [test('skipped'), test('pending')] }));
    expect(onlySkipped.ok).toBe(false);
    expect(onlySkipped.reason).toBe('zero-tests');
  });

  it('says how many tests it did not prove when some were skipped, pending or todo', () => {
    const partial = reason(
      goodReport({}, { assertionResults: [test('passed'), test('skipped'), test('pending'), test('todo')] })
    );
    expect(partial).toMatchObject({ ok: true, passed: 1, skipped: 3 });
    expect(partial.detail).toBe(`1 test(s) passed in ${EXPORT_HELPER_TEST}, 3 skipped or todo and not proved`);
    // The note is for a partial file only: a fully passing one stays exactly as it was.
    expect(reason(goodReport()).detail).not.toMatch(/skipped/);
  });

  it('refuses a report with no test at all as zero-tests', () => {
    const empty = reason(goodReport({}, { assertionResults: [] }));
    expect(empty.ok).toBe(false);
    expect(empty.reason).toBe('zero-tests');
  });

  it('refuses a failing test, in the totals, the file and the success flag alike', () => {
    const failing = reason(goodReport({}, { assertionResults: [test('passed'), test('failed')] }));
    expect(failing).toMatchObject({ ok: false, reason: 'tests-failed' });
    expect(failing.detail).toContain('1 test(s) failed');
    expect(reason(goodReport({ success: false })).reason).toBe('tests-failed');
    expect(reason(goodReport({}, { status: 'failed' })).reason).toBe('tests-failed');
  });

  it('refuses on each failure signal alone: a failed test, a failed file status, a false success flag', () => {
    // One failed test, with the file and the flag claiming success: the count of failed tests decides.
    const onlyCount = goodReport(
      { success: true },
      { assertionResults: [test('passed'), test('failed')], status: 'passed' }
    );
    expect(reason(onlyCount)).toMatchObject({ ok: false, reason: 'tests-failed' });
    expect(reason(onlyCount).detail).toContain('1 test(s) failed');
    // A failed file (for example a suite that threw) with every listed test passing.
    const onlyFile = goodReport({ success: true }, { status: 'failed' });
    expect(reason(onlyFile)).toMatchObject({ ok: false, reason: 'tests-failed' });
    // A false success flag with a passing file and passing tests.
    expect(reason(goodReport({ success: false }, { status: 'passed' }))).toMatchObject({
      ok: false,
      reason: 'tests-failed',
    });
  });

  it('reports a file that failed with no failing test (a load error) under its own reason, with the message', () => {
    const loadError = goodReport(
      { success: false },
      {
        assertionResults: [],
        status: 'failed',
        message: 'Error: Failed to resolve import "./gone" from "helpers.unit.test.ts"',
      }
    );
    const verdict = reason(loadError);
    expect(verdict).toMatchObject({ ok: false, reason: 'file-failed-to-load' });
    expect(verdict.detail).toContain('Failed to resolve import "./gone"');
    expect(verdict.detail).not.toMatch(/\b0 test\(s\) failed/);
    // Without a message the detail still must not claim a count of failures it does not have.
    const silent = reason(goodReport({ success: false }, { assertionResults: [], status: 'failed', message: '' }));
    expect(silent).toMatchObject({ ok: false, reason: 'file-failed-to-load' });
    expect(silent.detail).not.toMatch(/\b0 test\(s\) failed/);
    // A file that failed beside a failing test keeps the tests-failed reason.
    expect(reason(goodReport({}, { assertionResults: [test('failed')], message: 'x' })).reason).toBe('tests-failed');
  });

  it('refuses a file entry whose status is not passed even if every test passed', () => {
    const odd = reason(goodReport({}, { status: 'skipped' }));
    expect(odd).toMatchObject({ ok: false, reason: 'tests-failed' });
    expect(odd.detail).toContain('"skipped"');
  });

  it('refuses a report that does not list the intended file, and says how many it lists', () => {
    const elsewhere = goodReport();
    elsewhere.testResults[0].name = join(ROOT, 'e2e', 'other', '__tests__', 'helpers.unit.test.ts');
    expect(reason(elsewhere)).toMatchObject({ ok: false, reason: 'file-not-discovered' });
    expect(reason(elsewhere).detail).toContain('lists 1 file');
    expect(reason(goodReport({ testResults: [] }))).toMatchObject({ ok: false, reason: 'file-not-discovered' });
  });

  it('refuses a file of the same name under another root', () => {
    const report = goodReport();
    report.testResults[0].name = join(resolve('/somewhere/else'), ...EXPORT_HELPER_TEST.split('/'));
    expect(reason(report).reason).toBe('file-not-discovered');
  });

  it('refuses extra files beside the intended one: the scope must stay exactly one file', () => {
    const report = goodReport();
    report.testResults.push({
      name: join(ROOT, 'e2e', 'export', '__tests__', 'helpers.unit.test.ts.bak.unit.test.ts'),
      status: 'passed',
      assertionResults: [test('passed')],
    });
    expect(reason(report)).toMatchObject({ ok: false, reason: 'unexpected-files' });
  });

  it('compares by real path, so a root reached through a symlink still matches the file Vitest named', () => {
    const report = goodReport();
    report.testResults[0].name = join(resolve('/private/real/repo'), ...EXPORT_HELPER_TEST.split('/'));
    const realpath = (value) => value.replace(resolve('/fake root/with spaces/ph'), resolve('/private/real/repo'));
    expect(reason(report, { realpath }).ok).toBe(true);
    expect(reason(report, { realpath: (value) => value }).reason).toBe('file-not-discovered');
    // A path that cannot be resolved is compared as written, never a crash.
    const missing = () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    expect(reason(goodReport(), { realpath: missing }).ok).toBe(true);
  });

  it('compares the path without case on Windows only', () => {
    const report = goodReport();
    report.testResults[0].name = FILE.toUpperCase();
    expect(reason(report, { platform: 'win32' }).ok).toBe(true);
    if (FILE.toUpperCase() !== FILE) expect(reason(report, { platform: 'linux' }).reason).toBe('file-not-discovered');
  });

  it('refuses a report whose totals disagree with the test results of the file', () => {
    expect(reason(goodReport({ numTotalTests: 4 })).reason).toBe('inconsistent-report');
    expect(reason(goodReport({ numPassedTests: 2 })).reason).toBe('inconsistent-report');
    expect(reason(goodReport({ numFailedTests: 1 })).reason).toBe('inconsistent-report');
  });

  it('refuses every malformed report as unparseable instead of throwing', () => {
    const bad = [
      undefined,
      null,
      7,
      'ok',
      [],
      {},
      { testResults: 'none' },
      goodReport({ numTotalTests: '3' }),
      goodReport({ numPassedTests: Number.NaN }),
      goodReport({ numFailedTests: -1 }),
      goodReport({ numTotalTests: 1.5 }),
      goodReport({ numTotalTests: 2 ** 60 }),
      goodReport({ success: 'true' }),
      goodReport({ success: undefined }),
      goodReport({ testResults: [null] }),
      goodReport({ testResults: [{ status: 'passed', assertionResults: [] }] }),
      goodReport({ testResults: [{ name: 5, assertionResults: [] }] }),
      goodReport({}, { assertionResults: 'x' }),
      goodReport({}, { assertionResults: [null] }),
    ];
    for (const report of bad) {
      const verdict = reason(report);
      expect(verdict.ok, JSON.stringify(report)).toBe(false);
      expect(verdict.reason, JSON.stringify(report)).toBe('unparseable-report');
    }
  });
});

/** A spawn that records its calls and returns a canned result. */
function fakeSpawn(result) {
  const calls = [];
  const spawn = (...call) => {
    calls.push(call);
    if (result instanceof Error) throw result;
    return typeof result === 'function' ? result(...call) : result;
  };
  return { spawn, calls };
}

function harness({ result, report, exists = true, tempFails = false, removeFails = false } = {}) {
  const removed = [];
  const made = [];
  const { spawn, calls } = fakeSpawn(result);
  const deps = {
    root: ROOT,
    spawn,
    exists: () => exists,
    makeTempDir: (prefix) => {
      if (tempFails) throw new Error('no space left on device');
      made.push(prefix);
      return resolve('/fake temp');
    },
    removeDir: (dir, options) => {
      removed.push([dir, options]);
      if (removeFails) throw new Error('busy');
    },
    readFile: (file) => {
      if (report === undefined) throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      expect(file).toBe(REPORT_FILE);
      return typeof report === 'string' ? report : JSON.stringify(report);
    },
    platform: process.platform,
  };
  return { deps, calls, removed, made };
}

describe('runPreflight', () => {
  const exited = (status, extra = {}) => ({ status, signal: null, stdout: '', stderr: '', ...extra });

  it('proves green only when Vitest exited 0 and the report is green, and runs exactly one process', () => {
    const { deps, calls, removed } = harness({ result: exited(0), report: goodReport() });
    const outcome = runPreflight(deps);
    expect(outcome).toMatchObject({ ok: true, reason: 'proved', exitCode: EXIT.PROVED });

    expect(calls).toHaveLength(1);
    const [command, args, options] = calls[0];
    expect(command).toBe(process.execPath);
    expect(args).toEqual(buildVitestArgs({ root: ROOT, reportFile: REPORT_FILE }));
    expect(options).toMatchObject({ cwd: ROOT, shell: false, timeout: DEFAULT_TIMEOUT_MS, windowsHide: true });
    expect(options.maxBuffer).toBe(8 * 1024 * 1024);
    expect(options.encoding).toBe('utf8');
    expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    // Never a package script, a browser run or either of the root suites.
    expect([command, ...args].join(' ')).not.toMatch(/playwright|npm|npx|test:performance|test:e2e|--project|\bgit\b/i);
    expect(removed).toEqual([[resolve('/fake temp'), { recursive: true, force: true }]]);
  });

  it('passes its own timeout through to the process', () => {
    const { deps, calls } = harness({ result: exited(0), report: goodReport() });
    runPreflight({ ...deps, timeoutMs: 4321 });
    expect(calls[0][2].timeout).toBe(4321);
  });

  it('does not take exit status 0 as proof: a report with a failing test is not proved', () => {
    const report = goodReport({}, { assertionResults: [test('passed'), test('failed')] });
    const outcome = runPreflight(harness({ result: exited(0), report }).deps);
    expect(outcome).toMatchObject({ ok: false, reason: 'tests-failed', exitCode: EXIT.NOT_PROVED });
  });

  it('does not take exit status 0 as proof: no report at all is not proved', () => {
    const outcome = runPreflight(harness({ result: exited(0) }).deps);
    expect(outcome).toMatchObject({ ok: false, reason: 'unparseable-report', exitCode: EXIT.NOT_PROVED });
    expect(outcome.detail).toContain('exit status alone proves nothing');
  });

  it('does not take exit status 0 as proof: a report for zero tests, or the wrong file, is not proved', () => {
    const zero = goodReport({}, { assertionResults: [] });
    expect(runPreflight(harness({ result: exited(0), report: zero }).deps)).toMatchObject({
      ok: false,
      reason: 'zero-tests',
    });
    const wrong = goodReport();
    wrong.testResults[0].name = join(ROOT, 'elsewhere.unit.test.ts');
    expect(runPreflight(harness({ result: exited(0), report: wrong }).deps)).toMatchObject({
      ok: false,
      reason: 'file-not-discovered',
    });
  });

  it('does not take unparseable report text as proof', () => {
    for (const text of ['', 'not json', '{"testResults":', 'null']) {
      const outcome = runPreflight(harness({ result: exited(0), report: text }).deps);
      expect(outcome.ok, text).toBe(false);
      expect(outcome.exitCode, text).toBe(EXIT.NOT_PROVED);
    }
  });

  it('reports a failing run from its report', () => {
    const report = goodReport({}, { assertionResults: [test('failed')] });
    const outcome = runPreflight(harness({ result: exited(1), report }).deps);
    expect(outcome).toMatchObject({ ok: false, reason: 'tests-failed', exitCode: EXIT.NOT_PROVED });
  });

  it('refuses a green report that Vitest contradicted with a nonzero exit status', () => {
    const outcome = runPreflight(harness({ result: exited(1), report: goodReport() }).deps);
    expect(outcome).toMatchObject({ ok: false, reason: 'status-mismatch', exitCode: EXIT.NOT_PROVED });
    expect(outcome.detail).toContain('exited 1');
  });

  it('keeps an error output of exactly 600 characters whole and cuts a longer one to its last 600', () => {
    const whole = `${'a'.repeat(300)}${'b'.repeat(300)}`;
    const exact = runPreflight(harness({ result: exited(1, { stderr: whole }) }).deps);
    expect(exact.detail).toContain(whole);
    expect(exact.detail).not.toContain('...');
    const cut = runPreflight(harness({ result: exited(1, { stderr: `Z${whole}` }) }).deps);
    expect(cut.detail).toContain(`...${whole}`);
    expect(cut.detail).not.toContain('Z');
    // Buffers (not only strings) are read, and an empty stderr falls back to stdout.
    const fromBuffer = runPreflight(harness({ result: exited(1, { stderr: Buffer.from('from a buffer') }) }).deps);
    expect(fromBuffer.detail).toContain('from a buffer');
    const fromStdout = runPreflight(harness({ result: exited(1, { stdout: 'only stdout' }) }).deps);
    expect(fromStdout.detail).toContain('only stdout');
  });

  it('reports Vitest failing before it wrote a report, with the end of its error output', () => {
    const stderr = `${'x'.repeat(2000)}\nError: no test files found`;
    const outcome = runPreflight(harness({ result: exited(1, { stderr }) }).deps);
    expect(outcome).toMatchObject({ ok: false, reason: 'vitest-failed', exitCode: EXIT.NOT_PROVED });
    expect(outcome.detail).toContain('no test files found');
    expect(outcome.detail.length).toBeLessThan(900);
  });

  it('says could-not-run, not failed, when Vitest cannot start, times out, is killed or returns no status', () => {
    const missing = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    expect(runPreflight(harness({ result: { error: missing } }).deps)).toMatchObject({
      reason: 'unavailable',
      exitCode: EXIT.COULD_NOT_RUN,
    });
    const slow = Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const timedOut = runPreflight({ ...harness({ result: { error: slow, status: null } }).deps, timeoutMs: 50 });
    expect(timedOut).toMatchObject({ reason: 'timeout', exitCode: EXIT.COULD_NOT_RUN });
    expect(timedOut.detail).toContain('50 ms');
    expect(runPreflight(harness({ result: { status: null, signal: 'SIGKILL' } }).deps)).toMatchObject({
      reason: 'killed',
      exitCode: EXIT.COULD_NOT_RUN,
    });
    expect(runPreflight(harness({ result: { status: null, signal: null } }).deps)).toMatchObject({
      reason: 'unavailable',
      exitCode: EXIT.COULD_NOT_RUN,
    });
    expect(runPreflight(harness({ result: { status: '0', signal: null } }).deps)).toMatchObject({
      reason: 'unavailable',
    });
  });

  it('does not start anything when Vitest is not installed', () => {
    const { deps, calls, made } = harness({ result: exited(0), exists: false });
    const outcome = runPreflight(deps);
    expect(outcome).toMatchObject({ ok: false, reason: 'unavailable', exitCode: EXIT.COULD_NOT_RUN });
    expect(outcome.detail).toContain('npm ci');
    expect(calls).toHaveLength(0);
    expect(made).toHaveLength(0);
  });

  it('removes its temporary directory on every path, and a failed removal changes no result', () => {
    const paths = [
      harness({ result: exited(0), report: goodReport() }),
      harness({ result: exited(1), report: goodReport({}, { assertionResults: [test('failed')] }) }),
      harness({ result: exited(0) }),
      harness({ result: new Error('spawn exploded') }),
      harness({ result: { error: new Error('boom') } }),
      harness({ result: exited(0), report: goodReport(), removeFails: true }),
    ];
    const outcomes = paths.map((entry) => runPreflight(entry.deps));
    for (const entry of paths) expect(entry.removed).toHaveLength(1);
    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, false, false, false, false, true]);
    expect(outcomes[3]).toMatchObject({ reason: 'unavailable', exitCode: EXIT.COULD_NOT_RUN });
    expect(outcomes[3].detail).toContain('spawn exploded');
  });

  it('turns a failure to create the temporary directory into could-not-run, never a throw', () => {
    const { deps, calls, removed } = harness({ result: exited(0), tempFails: true });
    expect(runPreflight(deps)).toMatchObject({ reason: 'unavailable', exitCode: EXIT.COULD_NOT_RUN });
    expect(calls).toHaveLength(0);
    expect(removed).toHaveLength(0);
  });
});

describe('parseArgs and main', () => {
  const defaults = { cwd: resolve('/work'), defaultRoot: resolve('/repo') };

  it('defaults to the repository root and the default timeout', () => {
    expect(parseArgs([], defaults)).toEqual({ options: { root: resolve('/repo'), timeoutMs: DEFAULT_TIMEOUT_MS } });
  });

  it('takes an explicit root (resolved against the working directory) and a timeout', () => {
    expect(parseArgs(['--root', 'sub dir/repo', '--timeout-ms', '1500'], defaults)).toEqual({
      options: { root: resolve('/work', 'sub dir/repo'), timeoutMs: 1500 },
    });
  });

  it('refuses anything else, strictly', () => {
    for (const argv of [
      ['--root'],
      ['--root', ''],
      ['--root', '--timeout-ms', '5'],
      ['--timeout-ms'],
      ['--timeout-ms', '0'],
      ['--timeout-ms', '-5'],
      ['--timeout-ms', '1.5'],
      ['--timeout-ms', '1e3'],
      ['--timeout-ms', ' 5'],
      ['--timeout-ms', '99999999999999999999'],
      ['--root', 'a', '--root', 'b'],
      ['--timeout-ms', '5', '--timeout-ms', '6'],
      ['--unknown'],
      ['positional'],
      ['--root=a'],
    ]) {
      expect(parseArgs(argv, defaults).error, argv.join(' ')).toEqual(expect.any(String));
    }
  });

  it('exits 3 and prints usage for a bad argument, without running anything', () => {
    const run = vi.fn();
    const lines = [];
    expect(main(['--bad'], { run, write: (text) => lines.push(text), defaultRoot: ROOT })).toBe(EXIT.USAGE);
    expect(run).not.toHaveBeenCalled();
    expect(lines.join('')).toContain('usage:');
  });

  it('with no --root and no injected default, runs against the repository this script lives in', () => {
    // The documented normal invocation is `node scripts/check-export-helper-preflight.mjs` with no arguments.
    const run = vi.fn(() => ({ ok: true, reason: 'proved', detail: 'x', exitCode: EXIT.PROVED }));
    expect(main([], { run, write: () => {} })).toBe(EXIT.PROVED);
    const repositoryRoot = dirname(dirname(SCRIPT));
    expect(run).toHaveBeenCalledWith({ root: repositoryRoot, timeoutMs: DEFAULT_TIMEOUT_MS });
    // And that really is the repository root: the script sits in scripts/ beside the package it proves.
    expect(existsSync(join(repositoryRoot, 'package.json'))).toBe(true);
    expect(existsSync(join(repositoryRoot, ...EXPORT_HELPER_TEST.split('/')))).toBe(true);
  });

  it('prints one line and returns the outcome exit code', () => {
    const lines = [];
    const run = vi.fn(() => ({ ok: true, reason: 'proved', detail: '3 test(s) passed in x', exitCode: EXIT.PROVED }));
    expect(main(['--timeout-ms', '77'], { run, write: (text) => lines.push(text), defaultRoot: ROOT })).toBe(
      EXIT.PROVED
    );
    expect(run).toHaveBeenCalledWith({ root: ROOT, timeoutMs: 77 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^export helper preflight: PROVED GREEN, 3 test\(s\) passed in x \(\d+\.\d s\)\n$/);
    // The elapsed time is a duration, not a sum of two clock readings.
    expect(Number(/\((\d+\.\d) s\)/.exec(lines[0])[1])).toBeLessThan(60);

    const failLines = [];
    const fail = () => ({ ok: false, reason: 'tests-failed', detail: '1 test(s) failed', exitCode: EXIT.NOT_PROVED });
    expect(main([], { run: fail, write: (text) => failLines.push(text), defaultRoot: ROOT })).toBe(EXIT.NOT_PROVED);
    expect(failLines[0]).toMatch(/^export helper preflight: NOT PROVED \(tests-failed\): 1 test\(s\) failed/);

    const couldNot = () => ({ ok: false, reason: 'timeout', detail: 'slow', exitCode: EXIT.COULD_NOT_RUN });
    expect(main([], { run: couldNot, write: () => {}, defaultRoot: ROOT })).toBe(EXIT.COULD_NOT_RUN);
  });
});

describe.skipIf(IS_WINDOWS)('against a disposable fixture with real Vitest', () => {
  const directories = [];
  afterEach(() => {
    while (directories.length > 0) rmSync(directories.pop(), { recursive: true, force: true });
  });

  /** A tiny repository with the e2e unit config shape, sharing this repository's installed packages. */
  function fixture(testSource) {
    const root = mkdtempSync(join(tmpdir(), 'export-preflight-fixture-'));
    directories.push(root);
    symlinkSync(VITEST_NODE_MODULES, join(root, 'node_modules'), 'dir');
    writeFileSync(
      join(root, 'vitest.e2e.config.ts'),
      "export default { test: { environment: 'node', include: ['e2e/**/__tests__/**/*.unit.test.ts'] } };\n"
    );
    if (testSource !== null) {
      const file = join(root, ...EXPORT_HELPER_TEST.split('/'));
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, testSource);
      // A second unit file that the preflight must not run.
      writeFileSync(
        join(file, '..', 'other.unit.test.ts'),
        "import { it } from 'vitest';\nit('other', () => { throw new Error('must not run'); });\n"
      );
    }
    return root;
  }

  const passing =
    "import { expect, it } from 'vitest';\nit('adds', () => expect(1 + 1).toBe(2));\nit('adds more', () => expect(2 + 2).toBe(4));\n";

  it('proves a passing helper file green, and runs only that file', () => {
    const outcome = runPreflight({ root: fixture(passing) });
    expect(outcome).toMatchObject({ ok: true, reason: 'proved', passed: 2, skipped: 0, exitCode: EXIT.PROVED });
  });

  it('still proves a file green when a test is skipped and another is todo, and says they were not proved', () => {
    const partial = `${passing}it.skip('later', () => {});\nit.todo('someday');\n`;
    const outcome = runPreflight({ root: fixture(partial) });
    expect(outcome).toMatchObject({ ok: true, reason: 'proved', passed: 2, skipped: 2, exitCode: EXIT.PROVED });
    expect(outcome.detail).toContain('2 skipped or todo and not proved');
  });

  it('fails a helper file that holds an old expectation the code no longer meets', () => {
    const stale =
      "import { expect, it } from 'vitest';\nit('the baseline directory holds only platform folders', () => expect(['stray.png']).toEqual([]));\n";
    const outcome = runPreflight({ root: fixture(stale) });
    expect(outcome).toMatchObject({ ok: false, reason: 'tests-failed', exitCode: EXIT.NOT_PROVED });
  });

  it('does not call a file with a committed .only green, exactly as hosted CI does not', () => {
    // Without --no-allowOnly and with no CI variable, Vitest runs just the `.only` test and exits 0.
    const only =
      "import { expect, it } from 'vitest';\nit.only('alone', () => expect(1).toBe(1));\nit('never runs', () => expect(1).toBe(2));\n";
    const outcome = runPreflight({ root: fixture(only) });
    expect(outcome).toMatchObject({ ok: false, exitCode: EXIT.NOT_PROVED });
    expect(outcome.reason).not.toBe('proved');
  });

  it('does not call a file of only skipped tests green', () => {
    const skipped = "import { it } from 'vitest';\nit.skip('later', () => {});\n";
    const outcome = runPreflight({ root: fixture(skipped) });
    expect(outcome).toMatchObject({ ok: false, reason: 'zero-tests', exitCode: EXIT.NOT_PROVED });
  });

  it('names the load error, under its own reason, when the helper file cannot be loaded at all', () => {
    const broken = "import { it } from 'vitest';\nit('adds', () => {\n";
    const missingImport = "import { it } from 'vitest';\nimport './no-such-module';\nit('adds', () => {});\n";
    for (const [source, cause] of [
      [broken, /\S/],
      [missingImport, /no-such-module/],
    ]) {
      const outcome = runPreflight({ root: fixture(source) });
      expect(outcome).toMatchObject({ ok: false, reason: 'file-failed-to-load', exitCode: EXIT.NOT_PROVED });
      expect(outcome.detail).not.toMatch(/\b0 test\(s\) failed/);
      expect(outcome.detail).toContain(EXPORT_HELPER_TEST);
      expect(outcome.detail).toMatch(cause);
    }
  });

  it('does not call a missing helper file green', () => {
    const outcome = runPreflight({ root: fixture(null) });
    expect(outcome.ok).toBe(false);
    expect(outcome.exitCode).toBe(EXIT.NOT_PROVED);
    expect(['vitest-failed', 'file-not-discovered']).toContain(outcome.reason);
  });

  /** The real command line: the entry point, its argument handling and the process exit status. */
  const cli = (...args) => {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 60_000 });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  };

  it('exits 0 and says so from the real command line for a passing file', () => {
    const run = cli('--root', fixture(passing));
    expect(run.status).toBe(0);
    expect(run.out).toMatch(
      /^export helper preflight: PROVED GREEN, 2 test\(s\) passed in e2e\/export\/__tests__\/helpers\.unit\.test\.ts/
    );
  });

  it('prints the skipped count on the PROVED line from the real command line', () => {
    const run = cli('--root', fixture(`${passing}it.skip('later', () => {});\n`));
    expect(run.status).toBe(0);
    expect(run.out).toMatch(
      /PROVED GREEN, 2 test\(s\) passed in .*helpers\.unit\.test\.ts, 1 skipped or todo and not proved/
    );
  });

  it('exits 1 from the real command line for a failing file, and 1 for a file with no test run', () => {
    const stale = "import { expect, it } from 'vitest';\nit('stale', () => expect(1).toBe(2));\n";
    const failed = cli('--root', fixture(stale));
    expect(failed.status).toBe(1);
    expect(failed.out).toContain('NOT PROVED (tests-failed)');
    const none = cli('--root', fixture("import { it } from 'vitest';\nit.skip('later', () => {});\n"));
    expect(none.status).toBe(1);
    expect(none.out).toContain('NOT PROVED (zero-tests)');
  });

  it('exits 2 from the real command line when nothing can be run, and 3 for a bad argument', () => {
    const bare = mkdtempSync(join(tmpdir(), 'export-preflight-bare-'));
    directories.push(bare);
    const unavailable = cli('--root', bare);
    expect(unavailable.status).toBe(2);
    expect(unavailable.out).toContain('NOT PROVED (unavailable)');
    const usage = cli('--timeout-ms', '0');
    expect(usage.status).toBe(3);
    expect(usage.out).toContain('usage:');
  });

  it('says could-not-run when the repository has no Vitest installed', () => {
    const root = mkdtempSync(join(tmpdir(), 'export-preflight-bare-'));
    directories.push(root);
    expect(runPreflight({ root })).toMatchObject({ reason: 'unavailable', exitCode: EXIT.COULD_NOT_RUN });
  });
});
