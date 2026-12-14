#!/usr/bin/env node
/**
 * Opt-in preflight for the export helper unit tests.
 *
 * Hosted CI runs `npm run test:e2e:unit` (the e2e unit config), while the local push gate runs the root unit and
 * performance suites, so a regression in `e2e/export/__tests__/helpers.unit.test.ts` can pass the whole local gate and
 * still fail hosted `e2e-unit`. This runs exactly that one file under exactly that config, once, and says whether it
 * PROVED green:
 *
 *   node scripts/check-export-helper-preflight.mjs [--root <repository>] [--timeout-ms <milliseconds>]
 *
 * Exit status: 0 proved green; 1 ran and did not prove green (a test failed, the file could not be loaded, the file was not discovered, no test ran,
 * the report was unreadable or contradicted the exit status); 2 could not run at all (Vitest missing, could not start,
 * timed out or was killed), which is no evidence either way; 3 usage error.
 *
 * It does not take the process exit status as proof. It asks Vitest for a JSON report in a temporary directory and
 * requires the report to name the intended file, to count at least one passing test and no failing one, and to agree
 * with the exit status. Like hosted CI it refuses a committed `.only` (`--no-allowOnly`). A skipped, pending or todo test does not stop it proving green (hosted `e2e-unit` does not
 * fail on one either), but they are counted and named in the verdict, so a file that was only partly run never reads
 * as fully proved. It does not touch the repository (vitest is told to keep no cache at all), run git, use the network, launch a browser, run the root
 * unit or performance suites, or run Playwright. It is not wired into any gate, hook, workflow or package script.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isEntryPoint } from './lib/entrypoint.mjs';

/** Repository-relative, forward slashes: the one file this preflight is for. */
export const EXPORT_HELPER_TEST = 'e2e/export/__tests__/helpers.unit.test.ts';
/** The config hosted `e2e-unit` uses. */
export const E2E_UNIT_CONFIG = 'vitest.e2e.config.ts';
/** Run the installed Vitest with the current Node, never through a shell, `npx` or a package script. */
export const VITEST_ENTRY = 'node_modules/vitest/vitest.mjs';
export const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const DETAIL_TAIL_CHARS = 600;

export const EXIT = Object.freeze({ PROVED: 0, NOT_PROVED: 1, COULD_NOT_RUN: 2, USAGE: 3 });

/** Reasons that mean "the run never produced evidence", as opposed to "the evidence is not green". */
const COULD_NOT_RUN_REASONS = new Set(['unavailable', 'timeout', 'killed']);

/** The exact argv of the one process this runs, after the program. Each element is one literal token. */
export function buildVitestArgs({ root, reportFile }) {
  return [
    path.join(root, VITEST_ENTRY),
    '--run',
    '--config',
    E2E_UNIT_CONFIG,
    // Vitest otherwise keeps a results cache and a transform cache. They are in this checkout's `.vite/` now (they were
    // under a node_modules that worktrees share), and a read-only preflight leaves no trace even there.
    '--no-cache',
    '--no-fsModuleCache',
    // Vitest allows a committed `.only` unless `CI` is set, and hosted `e2e-unit` sets it and fails the run. Without
    // this a local run would prove green a file that runs one test and silently skips the rest.
    '--no-allowOnly',
    EXPORT_HELPER_TEST,
    '--reporter=json',
    `--outputFile.json=${reportFile}`,
  ];
}

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Vitest names a file by its real path, so a root reached through a symlink (macOS `/var` -> `/private/var`, a linked
 * worktree) must be compared by real path too, or a green run would be reported as "file not discovered". A path
 * that cannot be resolved (it does not exist) is compared as written.
 */
const canonical = (value, realpath) => {
  const resolved = path.resolve(value);
  try {
    return realpath(resolved);
  } catch {
    return resolved;
  }
};

const samePath = (a, b, platform, realpath) => {
  const left = canonical(a, realpath);
  const right = canonical(b, realpath);
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};

const notProved = (reason, detail) => ({ ok: false, reason, detail });

/**
 * Decide from Vitest's JSON report alone. `ok` only when the report names exactly the intended file, that file
 * passed, at least one test passed and none failed, and the totals agree with the per-test results.
 */
export function evaluateReport(report, { root, platform = process.platform, realpath = realpathSync } = {}) {
  if (!isPlainObject(report) || !Array.isArray(report.testResults)) {
    return notProved('unparseable-report', 'the report is not a Vitest JSON report (no testResults list)');
  }
  for (const field of ['numTotalTests', 'numPassedTests', 'numFailedTests']) {
    if (!isCount(report[field])) return notProved('unparseable-report', `the report field ${field} is not a count`);
  }
  if (typeof report.success !== 'boolean') return notProved('unparseable-report', 'the report has no success flag');

  const intended = path.join(root, ...EXPORT_HELPER_TEST.split('/'));
  const files = report.testResults;
  const named = files.map((file) => (isPlainObject(file) && typeof file.name === 'string' ? file.name : null));
  if (named.some((name) => name === null)) {
    return notProved('unparseable-report', 'a file entry of the report has no name');
  }
  const matching = files.filter((_, index) => samePath(named[index], intended, platform, realpath));
  if (matching.length === 0) {
    return notProved(
      'file-not-discovered',
      `the report does not list ${EXPORT_HELPER_TEST} (it lists ${files.length} file(s))`
    );
  }
  if (files.length !== 1) {
    return notProved(
      'unexpected-files',
      `the report lists ${files.length} files; only ${EXPORT_HELPER_TEST} was asked for`
    );
  }

  const [file] = matching;
  if (!Array.isArray(file.assertionResults) || file.assertionResults.some((test) => !isPlainObject(test))) {
    return notProved('unparseable-report', 'the file entry has no list of test results');
  }
  const count = (status) => file.assertionResults.filter((test) => test.status === status).length;
  const passed = count('passed');
  const failed = count('failed');
  if (
    report.numTotalTests !== file.assertionResults.length ||
    report.numPassedTests !== passed ||
    report.numFailedTests !== failed
  ) {
    return notProved(
      'inconsistent-report',
      `the totals (${report.numPassedTests} passed, ${report.numFailedTests} failed, ${report.numTotalTests} total) disagree with the ${file.assertionResults.length} test results of the file (${passed} passed, ${failed} failed)`
    );
  }
  if (failed === 0 && file.status === 'failed' && file.assertionResults.length === 0) {
    // The file failed with no test result at all: it could not be loaded (syntax error, missing import, no suite).
    // Vitest keeps the cause in the file-level message, so say that instead of "0 test(s) failed".
    const cause = typeof file.message === 'string' ? tail(file.message) : '';
    return notProved(
      'file-failed-to-load',
      `${EXPORT_HELPER_TEST} failed before any test ran${cause ? `: ${cause}` : ' (the report carries no message)'}`
    );
  }
  if (failed > 0 || file.status === 'failed' || report.success === false) {
    return notProved('tests-failed', `${failed} test(s) failed in ${EXPORT_HELPER_TEST}`);
  }
  if (passed === 0) {
    return notProved(
      'zero-tests',
      `no test passed in ${EXPORT_HELPER_TEST} (${file.assertionResults.length} result(s), all skipped or empty)`
    );
  }
  if (file.status !== 'passed') {
    return notProved('tests-failed', `the file status is ${JSON.stringify(file.status)}, not "passed"`);
  }

  // No test failed here, so everything that did not pass was skipped, pending or todo: not proved, only not wrong.
  const skipped = file.assertionResults.length - passed;
  const note = skipped > 0 ? `, ${skipped} skipped or todo and not proved` : '';
  return {
    ok: true,
    reason: 'proved',
    detail: `${passed} test(s) passed in ${EXPORT_HELPER_TEST}${note}`,
    passed,
    skipped,
  };
}

const tail = (value) => {
  const text = typeof value === 'string' ? value : Buffer.isBuffer(value) ? value.toString('utf8') : '';
  const trimmed = text.trim();
  return trimmed.length > DETAIL_TAIL_CHARS ? `...${trimmed.slice(-DETAIL_TAIL_CHARS)}` : trimmed;
};

/**
 * Run the preflight. Every outside effect is injectable so the tests can drive each outcome without Vitest.
 * Returns `{ ok, reason, detail, exitCode }`; it never throws for a failed run.
 */
export function runPreflight({
  root,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  spawn = spawnSync,
  exists = existsSync,
  readFile = readFileSync,
  makeTempDir = mkdtempSync,
  removeDir = rmSync,
  tempRoot = os.tmpdir(),
  platform = process.platform,
  realpath = realpathSync,
  execPath = process.execPath,
} = {}) {
  const finish = (outcome) => ({
    ...outcome,
    exitCode: outcome.ok
      ? EXIT.PROVED
      : COULD_NOT_RUN_REASONS.has(outcome.reason)
        ? EXIT.COULD_NOT_RUN
        : EXIT.NOT_PROVED,
  });

  const vitestEntry = path.join(root, VITEST_ENTRY);
  if (!exists(vitestEntry)) {
    return finish(notProved('unavailable', `Vitest is not installed at ${vitestEntry}; run npm ci first`));
  }

  let tempDir = null;
  try {
    tempDir = makeTempDir(path.join(tempRoot, 'export-helper-preflight-'));
    const reportFile = path.join(tempDir, 'report.json');
    const result = spawn(execPath, buildVitestArgs({ root, reportFile }), {
      cwd: root,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER_BYTES,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (result.error) {
      const timedOut = result.error.code === 'ETIMEDOUT';
      return finish(
        notProved(
          timedOut ? 'timeout' : 'unavailable',
          timedOut
            ? `Vitest did not finish within ${timeoutMs} ms`
            : `Vitest could not be started: ${result.error.code ?? result.error.message}`
        )
      );
    }
    if (result.signal) return finish(notProved('killed', `Vitest was ended by ${result.signal}`));
    if (!Number.isInteger(result.status)) {
      return finish(notProved('unavailable', 'Vitest returned no exit status'));
    }

    let report;
    try {
      report = JSON.parse(readFile(reportFile, 'utf8'));
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return finish(
        result.status === 0
          ? notProved(
              'unparseable-report',
              `Vitest exited 0 but wrote no readable report (${why}); an exit status alone proves nothing`
            )
          : notProved(
              'vitest-failed',
              `Vitest exited ${result.status} without a readable report: ${tail(result.stderr) || tail(result.stdout) || why}`
            )
      );
    }

    const verdict = evaluateReport(report, { root, platform, realpath });
    if (!verdict.ok) return finish(verdict);
    if (result.status !== 0) {
      return finish(notProved('status-mismatch', `the report is green but Vitest exited ${result.status}`));
    }

    return finish(verdict);
  } catch (error) {
    return finish(
      notProved('unavailable', `the preflight could not run: ${error instanceof Error ? error.message : String(error)}`)
    );
  } finally {
    if (tempDir !== null) {
      try {
        removeDir(tempDir, { recursive: true, force: true });
      } catch {
        // A temporary directory that cannot be removed is not a result of the check.
      }
    }
  }
}

/** Strict argv: only `--root <dir>` and `--timeout-ms <positive integer>`, each at most once. */
export function parseArgs(argv, { cwd = process.cwd(), defaultRoot } = {}) {
  const options = { root: defaultRoot, timeoutMs: DEFAULT_TIMEOUT_MS };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag !== '--root' && flag !== '--timeout-ms') return { error: `unknown argument ${JSON.stringify(flag)}` };
    if (seen.has(flag)) return { error: `${flag} was given twice` };
    seen.add(flag);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) return { error: `${flag} needs a value` };
    index += 1;
    if (flag === '--root') {
      if (value === '') return { error: '--root must not be empty' };
      options.root = path.resolve(cwd, value);
    } else {
      if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
        return { error: '--timeout-ms must be a positive whole number' };
      }
      options.timeoutMs = Number(value);
    }
  }

  return { options };
}

export function main(argv, deps = {}) {
  const write = deps.write ?? ((text) => process.stdout.write(text));
  const defaultRoot = deps.defaultRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const parsed = parseArgs(argv, { cwd: deps.cwd, defaultRoot });
  if (parsed.error) {
    write(
      `export helper preflight: ${parsed.error}\nusage: check-export-helper-preflight.mjs [--root <repository>] [--timeout-ms <milliseconds>]\n`
    );
    return EXIT.USAGE;
  }

  const startedAt = Date.now();
  const outcome = (deps.run ?? runPreflight)({ root: parsed.options.root, timeoutMs: parsed.options.timeoutMs });
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  write(
    outcome.ok
      ? `export helper preflight: PROVED GREEN, ${outcome.detail} (${seconds} s)\n`
      : `export helper preflight: NOT PROVED (${outcome.reason}): ${outcome.detail} (${seconds} s)\n`
  );

  return outcome.exitCode;
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
