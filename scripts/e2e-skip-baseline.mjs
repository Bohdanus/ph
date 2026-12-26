#!/usr/bin/env node

import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, posix as posixPath } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { isEntryPoint } from './lib/entrypoint.mjs';
const BASELINE_VERSION = 2;
const TEST_OUTCOMES = new Set(['expected', 'unexpected', 'flaky', 'skipped']);
// Playwright's TestStatus union, used for both a test's expectedStatus and each attempt's status.
const EXPECTED_STATUSES = new Set(['passed', 'failed', 'timedOut', 'skipped', 'interrupted']);
// What hosted CI runs. Keep this in step with the `e2e` matrix in .github/workflows/ci.yml. Hosted macOS is paused
// (PEDEC-48): its coverage is deferred, not passed. To restore it, put macOS back here and in the matrix.
export const E2E_SHARD_PLAN = Object.freeze({
  linux: Object.freeze([1, 2, 3, 4, 5, 6, 7, 8]),
  windows: Object.freeze([1, 2, 3, 4, 5, 6, 7, 8]),
});
// The three-platform plan of runs before the pause.
export const HISTORICAL_EIGHT_SHARD_PLAN = Object.freeze({
  linux: Object.freeze([1, 2, 3, 4, 5, 6, 7, 8]),
  windows: Object.freeze([1, 2, 3, 4, 5, 6, 7, 8]),
  macos: Object.freeze([1, 2, 3, 4, 5, 6, 7, 8]),
});
// Every platform the baseline may name and a local run may check, whether or not hosted CI runs it.
const E2E_PLATFORMS = Object.keys(HISTORICAL_EIGHT_SHARD_PLAN);
export const HISTORICAL_TWO_SHARD_PLAN = Object.freeze({
  linux: Object.freeze([1, 2]),
  windows: Object.freeze([1, 2]),
  macos: Object.freeze([1, 2]),
});
const SHARD_PLANS = Object.freeze({
  current: E2E_SHARD_PLAN,
  'historical-8-8-8': HISTORICAL_EIGHT_SHARD_PLAN,
  'historical-2-2-2': HISTORICAL_TWO_SHARD_PLAN,
});
const SHARD_ARTIFACT_NAME = /^playwright-report-(linux|windows|macos)-shard-([1-9][0-9]*)-(\d+-attempt-\d+)$/;
const PROVENANCE_SCHEMA_VERSION = 1;
const SHA_PATTERN = /^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/;
const INVENTORY_MISMATCH = 'E2E shard test inventory differs from the platform inventory';
// Playwright's top-level report error when `globalTimeout` stops the named runner task.
// A teardown timeout comes after the tests have finished, so it explains no unrun test.
const GLOBAL_TIMEOUT_ERROR = /^Timed out waiting \d+(?:\.\d+)?s for the (?!teardown for ).+ to run$/;
const INCOMPLETE_COVERAGE = 'INCOMPLETE COVERAGE: the E2E reports do not account for every expected-to-run test';
const REJECTED_OUTCOMES = 'Rejected E2E outcomes';
const BASELINE_MISMATCH = 'Skipped-test set differs from e2e/skip-baseline.json';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireRecord(value, label) {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  return value;
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function validateShardPlan(value) {
  requireRecord(value, 'Expected E2E shard plan');
  const platforms = Object.keys(value).sort();
  const known = [E2E_PLATFORMS, Object.keys(E2E_SHARD_PLAN)];
  if (!known.some((set) => JSON.stringify(platforms) === JSON.stringify([...set].sort()))) {
    throw new Error(
      `Expected E2E shard plan must contain exactly ${known.map((set) => set.join(', ')).join(' or exactly ')}`
    );
  }

  const plan = {};
  for (const platform of E2E_PLATFORMS.filter((candidate) => platforms.includes(candidate))) {
    const shards = value[platform];
    if (!Array.isArray(shards) || shards.length === 0) {
      throw new Error(`Expected E2E shard plan for ${platform} must be a non-empty array`);
    }
    for (const [index, shard] of shards.entries()) {
      if (!Number.isSafeInteger(shard) || shard !== index + 1) {
        throw new Error(`Expected E2E shard plan for ${platform} must be contiguous from shard 1`);
      }
    }
    plan[platform] = [...shards];
  }
  return plan;
}

function normalizeTestFile(value, label) {
  requireNonEmptyString(value, label);
  const normalized = posixPath.normalize(value.replaceAll('\\', '/')).replace(/^\.\//, '');
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:\//.test(normalized)
  ) {
    throw new Error(`${label} must be relative to Playwright's configured rootDir: ${JSON.stringify(value)}`);
  }
  return normalized;
}

// A report groups each test declaration by spec ID and project; the readable
// fields stay in the key too, so a renamed or moved skip requires baseline review.
function identityKey(identity) {
  return JSON.stringify([identity.specId, identity.projectId, identity.file, identity.titlePath, identity.projectName]);
}

function compareIdentity(left, right) {
  const leftKey = identityKey(left);
  const rightKey = identityKey(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

/**
 * Read the stable test/project identities emitted by Playwright's JSON reporter
 * with `--list`. This inventory is collected once per platform, without launching
 * a browser, then compared with the union of that platform's shard reports.
 */
export function collectListedTestIdentities(report) {
  requireRecord(report, 'Playwright test inventory');
  if (!Array.isArray(report.suites)) throw new Error('Playwright test inventory suites must be an array');

  const identities = [];
  const seen = new Set();
  function visitSuite(suiteValue, parents, isFileSuite) {
    const suite = requireRecord(suiteValue, 'Playwright test inventory suite');
    requireNonEmptyString(suite.title, 'Playwright test inventory suite.title');
    if (suite.file !== undefined) normalizeTestFile(suite.file, 'Playwright test inventory suite.file');
    if (!Array.isArray(suite.specs)) throw new Error('Playwright test inventory suite.specs must be an array');
    if (suite.suites !== undefined && !Array.isArray(suite.suites)) {
      throw new Error('Playwright test inventory suite.suites must be an array when present');
    }
    const titlePath = isFileSuite ? parents : [...parents, suite.title];
    for (const [specIndex, specValue] of suite.specs.entries()) {
      const spec = requireRecord(specValue, `Playwright test inventory spec ${specIndex}`);
      const specId = requireNonEmptyString(spec.id, `Playwright test inventory spec ${specIndex}.id`);
      const file = normalizeTestFile(spec.file ?? suite.file, `Playwright test inventory spec ${specIndex}.file`);
      const title = requireNonEmptyString(spec.title, `Playwright test inventory spec ${specIndex}.title`);
      if (!Array.isArray(spec.tests) || spec.tests.length === 0) {
        throw new Error(`Playwright test inventory spec ${JSON.stringify(title)} must contain tests`);
      }

      for (const testValue of spec.tests) {
        const test = requireRecord(testValue, `Playwright test inventory test in ${file}`);
        if (typeof test.projectId !== 'string' || typeof test.projectName !== 'string') {
          throw new Error(`Playwright test inventory test in ${file} has no project identity`);
        }
        const identity = {
          specId,
          projectId: test.projectId,
          file,
          titlePath: [...titlePath, title],
          projectName: test.projectName,
        };
        const key = identityKey(identity);
        if (seen.has(key))
          throw new Error(`Playwright test inventory contains duplicate identity: ${formatIdentity(identity)}`);
        seen.add(key);
        identities.push(identity);
      }
    }

    for (const child of suite.suites ?? []) visitSuite(child, titlePath, false);
  }

  for (const suite of report.suites) visitSuite(suite, [], true);
  return identities.sort(compareIdentity);
}

function validateIdentity(value, label) {
  requireRecord(value, label);
  const specId = requireNonEmptyString(value.specId, `${label}.specId`);
  if (typeof value.projectId !== 'string') throw new Error(`${label}.projectId must be a string`);
  const projectId = value.projectId;
  const file = normalizeTestFile(value.file, `${label}.file`);
  if (!Array.isArray(value.titlePath) || value.titlePath.length === 0) {
    throw new Error(`${label}.titlePath must be a non-empty array`);
  }
  const titlePath = value.titlePath.map((title, index) => requireNonEmptyString(title, `${label}.titlePath[${index}]`));
  if (typeof value.projectName !== 'string') throw new Error(`${label}.projectName must be a string`);
  return { specId, projectId, file, titlePath, projectName: value.projectName };
}

function validateBaseline(baseline) {
  requireRecord(baseline, 'Skip baseline');
  if (baseline.schemaVersion !== BASELINE_VERSION) {
    throw new Error(`Skip baseline schemaVersion must be ${BASELINE_VERSION}`);
  }
  if (!Array.isArray(baseline.skippedTests)) throw new Error('Skip baseline skippedTests must be an array');

  const entries = baseline.skippedTests.map((entry, index) => {
    const label = `Skip baseline skippedTests[${index}]`;
    const identity = validateIdentity(entry, label);
    const platforms = entry.platforms ?? E2E_PLATFORMS;
    if (!Array.isArray(platforms) || platforms.length === 0) {
      throw new Error(`${label}.platforms must be a non-empty array when present`);
    }
    const uniquePlatforms = new Set();
    for (const [platformIndex, platform] of platforms.entries()) {
      if (!E2E_PLATFORMS.includes(platform)) {
        throw new Error(`${label}.platforms[${platformIndex}] is not in the e2e matrix: ${JSON.stringify(platform)}`);
      }
      if (uniquePlatforms.has(platform)) {
        throw new Error(`${label}.platforms contains duplicate platform ${JSON.stringify(platform)}`);
      }
      uniquePlatforms.add(platform);
    }
    return {
      identity,
      platforms: E2E_PLATFORMS.filter((platform) => uniquePlatforms.has(platform)),
    };
  });
  const seen = new Set();
  for (const { identity } of entries) {
    const key = identityKey(identity);
    if (seen.has(key)) throw new Error(`Skip baseline contains a duplicate identity: ${formatIdentity(identity)}`);
    seen.add(key);
  }
  return entries.sort((left, right) => compareIdentity(left.identity, right.identity));
}

function formatIdentity(identity) {
  const path = identity.titlePath.join(' › ');
  const project = identity.projectName ? `project ${JSON.stringify(identity.projectName)}` : 'default project';
  return `${identity.file} :: ${path} (${project}, id ${JSON.stringify(identity.projectId)}; ${identity.specId})`;
}

function compareNotRun(left, right) {
  return compareIdentity(left.identity, right.identity);
}

/**
 * Evidence, from the report itself, that Playwright stopped this run before every
 * test could finish: a global-timeout error, or any attempt ended `interrupted`.
 */
function interruptionEvidence(report, interruptedAttempts) {
  if (report.errors !== undefined && !Array.isArray(report.errors)) {
    throw new Error('Playwright JSON report errors must be an array when present');
  }
  const evidence = (report.errors ?? [])
    .map((error) => (isRecord(error) && typeof error.message === 'string' ? error.message : ''))
    .map((message) => stripVTControlCharacters(message).trim())
    .filter((message) => GLOBAL_TIMEOUT_ERROR.test(message));
  if (interruptedAttempts > 0) {
    evidence.push(`${interruptedAttempts} test attempt${interruptedAttempts === 1 ? '' : 's'} ended "interrupted"`);
  }
  return evidence;
}

/**
 * Classify the final outcomes in Playwright's v2 JSON report.
 *
 * Playwright gives a test the outcome `skipped` in two different situations
 * (`computeTestCaseOutcome`): a skip annotation set its expectedStatus to `skipped`, or
 * the test never finished an attempt — no attempt started, an attempt was cut off as
 * `skipped`, or an attempt ended `interrupted`. Only the first is a skip that the
 * baseline can review. The second is coverage the shard did not deliver; it is returned
 * in `notRun` with the report's own interruption evidence, never as a skip.
 *
 * The report's `stats.skipped` is a second, runner-produced count of both kinds that
 * catches missed nested suites or an unexpected reporter schema before comparison.
 */
export function classifyE2EReport(report) {
  requireRecord(report, 'Playwright JSON report');
  requireRecord(report.stats, 'Playwright JSON report stats');
  if (!Number.isSafeInteger(report.stats.skipped) || report.stats.skipped < 0) {
    throw new Error('Playwright JSON report stats.skipped must be a non-negative integer');
  }
  if (!Array.isArray(report.suites)) throw new Error('Playwright JSON report suites must be an array');

  const skippedTests = [];
  const testIdentities = [];
  const notRun = [];
  const expectedFailures = [];
  let interruptedAttempts = 0;
  const seen = new Set();
  const seenTestIdentities = new Set();

  function visitSuite(suiteValue, parents, isFileSuite) {
    const suite = requireRecord(suiteValue, 'Playwright JSON report suite');
    requireNonEmptyString(suite.title, 'Playwright JSON report suite.title');
    normalizeTestFile(suite.file, 'Playwright JSON report suite.file');
    if (!Array.isArray(suite.specs)) throw new Error('Playwright JSON report suite.specs must be an array');
    if (suite.suites !== undefined && !Array.isArray(suite.suites)) {
      throw new Error('Playwright JSON report suite.suites must be an array when present');
    }

    // The top-level suite in each report file is the file suite; keep its file in
    // the identity separately and use only describe/test titles in titlePath.
    const titlePath = isFileSuite ? parents : [...parents, suite.title];

    for (const [specIndex, specValue] of suite.specs.entries()) {
      const spec = requireRecord(specValue, `Playwright JSON report spec ${specIndex}`);
      requireNonEmptyString(spec.title, `Playwright JSON report spec ${specIndex}.title`);
      const specId = requireNonEmptyString(spec.id, `Playwright JSON report spec ${specIndex}.id`);
      const file = normalizeTestFile(spec.file, `Playwright JSON report spec ${specIndex}.file`);
      if (!Array.isArray(spec.tests) || spec.tests.length === 0) {
        throw new Error(`Playwright JSON report spec ${JSON.stringify(spec.title)} must contain tests`);
      }

      for (const testValue of spec.tests) {
        const test = requireRecord(testValue, `Playwright JSON report test in ${file}`);
        if (!TEST_OUTCOMES.has(test.status)) {
          throw new Error(`Playwright JSON report test in ${file} has unknown status ${JSON.stringify(test.status)}`);
        }
        if (!EXPECTED_STATUSES.has(test.expectedStatus)) {
          throw new Error(
            `Playwright JSON report test in ${file} has unknown expectedStatus ${JSON.stringify(test.expectedStatus)}`
          );
        }
        if (typeof test.projectName !== 'string') {
          throw new Error(`Playwright JSON report test in ${file} has no string projectName`);
        }
        if (typeof test.projectId !== 'string') {
          throw new Error(`Playwright JSON report test in ${file} has no string projectId`);
        }
        const projectId = test.projectId;
        const identity = {
          specId,
          projectId,
          file,
          titlePath: [...titlePath, spec.title],
          projectName: test.projectName,
        };
        const testKey = identityKey(identity);
        if (seenTestIdentities.has(testKey)) {
          throw new Error(`Playwright JSON report contains duplicate test identity: ${formatIdentity(identity)}`);
        }
        seenTestIdentities.add(testKey);
        testIdentities.push(identity);

        if (!Array.isArray(test.results)) {
          throw new Error(`Playwright JSON report test has no results array: ${formatIdentity(identity)}`);
        }
        const attempts = test.results.map((resultValue) => {
          const result = requireRecord(resultValue, `Playwright JSON report result in ${file}`);
          if (!EXPECTED_STATUSES.has(result.status)) {
            throw new Error(
              `Playwright JSON report result in ${file} has unknown status ${JSON.stringify(result.status)}`
            );
          }
          if (result.status === 'interrupted') interruptedAttempts += 1;
          return result.status;
        });

        // Playwright treats a failed assertion as successful when its outcome is
        // `expected`; `test.fail()` sets expectedStatus to `failed`. The skip
        // baseline is the only cross-platform report gate, so reject that exact
        // green outcome rather than letting a broken E2E test pass.
        if (test.status === 'expected' && test.expectedStatus === 'failed') {
          expectedFailures.push(identity);
          continue;
        }
        if (test.status !== 'skipped') continue;
        // A skipped outcome without a skip/failure expectation is a test that never
        // finished an attempt (for example one an interrupted shard never reached); it
        // is not a reviewed skip.
        if (test.expectedStatus !== 'skipped' && test.expectedStatus !== 'failed') {
          if (attempts.some((status) => status !== 'skipped' && status !== 'interrupted')) {
            throw new Error(
              `Playwright JSON report marks a test skipped although an attempt finished: ${formatIdentity(identity)} ` +
                `(attempts ${JSON.stringify(attempts)})`
            );
          }
          notRun.push({ identity, expectedStatus: test.expectedStatus, attempts });
          continue;
        }

        const key = identityKey(identity);
        if (seen.has(key)) {
          throw new Error(`Playwright JSON report contains duplicate skipped identity: ${formatIdentity(identity)}`);
        }
        seen.add(key);
        skippedTests.push(identity);
      }
    }

    for (const child of suite.suites ?? []) visitSuite(child, titlePath, false);
  }

  for (const suite of report.suites) visitSuite(suite, [], true);

  const skippedOutcomes = skippedTests.length + notRun.length;
  if (skippedOutcomes !== report.stats.skipped) {
    throw new Error(
      `Playwright JSON report stats.skipped is ${report.stats.skipped}, but the suite traversal found ${skippedOutcomes} skipped tests`
    );
  }
  return {
    skipped: skippedTests.sort(compareIdentity),
    tests: testIdentities.sort(compareIdentity),
    notRun: notRun.sort(compareNotRun),
    interruption: interruptionEvidence(report, interruptedAttempts),
    expectedFailures: expectedFailures.sort(compareIdentity),
  };
}

function describeNotRun({ identity, expectedStatus, attempts }) {
  const attemptText = attempts.length
    ? `${attempts.length} attempt${attempts.length === 1 ? '' : 's'} ended ${attempts.map((status) => JSON.stringify(status)).join(', ')}`
    : 'no attempt started';
  return `${formatIdentity(identity)} (expectedStatus ${JSON.stringify(expectedStatus)}; ${attemptText})`;
}

/**
 * Explain the tests one report did not run. With interruption evidence they are the
 * shard's incomplete coverage; without it the cause is unproven, which still fails.
 */
function notRunFindings(label, { notRun, interruption }) {
  if (!notRun.length) return [];
  const count = `${notRun.length} expected-to-run test${notRun.length === 1 ? '' : 's'}`;
  const summary = interruption.length
    ? `${label} was interrupted (${interruption.join('; ')}); ${count} did not run, so ${notRun.length === 1 ? 'it is not a skip' : 'they are not skips'}:`
    : `${label} reports ${count} as skipped without a skip annotation, and the report records no global timeout or interrupted attempt that explains it:`;
  return [summary, ...notRun.map((entry) => `  ${describeNotRun(entry)}`)];
}

function failureMessage(sections) {
  return sections
    .filter(([, lines]) => lines.length)
    .map(([title, lines]) => `${title}:\n${lines.map((line) => `  ${line}`).join('\n')}`)
    .join('\n');
}

/**
 * Collect the reviewable skips from one Playwright v2 JSON report. A report that also
 * contains tests that never ran, or a test.fail() outcome accepted as passing, fails.
 */
export function collectSkippedTests(report) {
  const classified = classifyE2EReport(report);
  const message = failureMessage([
    [INCOMPLETE_COVERAGE, notRunFindings('Playwright JSON report', classified)],
    [
      REJECTED_OUTCOMES,
      classified.expectedFailures.map(
        (identity) => `Playwright JSON report declares a test expected to fail: ${formatIdentity(identity)}`
      ),
    ],
  ]);
  if (message) throw new Error(message);
  return classified.skipped;
}

/**
 * Require the actual skipped test set to match the reviewed baseline exactly.
 * A removed skip also requires an explicit baseline edit so the waiver cannot
 * silently become stale.
 */
export function assertE2ESkipBaseline(report, baseline, platform) {
  const classified = classifyE2EReport(report);
  const actual = classified.skipped;
  const entries = validateBaseline(baseline);
  if (platform !== undefined && !E2E_PLATFORMS.includes(platform)) {
    throw new Error(`Platform is not in the e2e matrix: ${JSON.stringify(platform)}`);
  }
  if (platform === undefined && entries.some((entry) => entry.platforms.length !== E2E_PLATFORMS.length)) {
    throw new Error('A platform is required when the skip baseline contains platform-scoped entries');
  }
  const expected = entries
    .filter((entry) => platform === undefined || entry.platforms.includes(platform))
    .map((entry) => entry.identity);
  const actualByKey = new Map(actual.map((identity) => [identityKey(identity), identity]));
  const expectedByKey = new Map(expected.map((identity) => [identityKey(identity), identity]));
  const added = actual.filter((identity) => !expectedByKey.has(identityKey(identity)));
  const removed = expected.filter((identity) => !actualByKey.has(identityKey(identity)));
  // A reviewed skip may sit among the tests an incomplete report never reached.
  const complete = classified.notRun.length === 0;

  const message = failureMessage([
    [
      INCOMPLETE_COVERAGE,
      [
        ...notRunFindings('Playwright JSON report', classified),
        ...(complete ? [] : removed).map(
          (identity) => `reviewed skip not confirmed because coverage is incomplete: ${formatIdentity(identity)}`
        ),
      ],
    ],
    [
      REJECTED_OUTCOMES,
      classified.expectedFailures.map(
        (identity) => `Playwright JSON report declares a test expected to fail: ${formatIdentity(identity)}`
      ),
    ],
    [
      BASELINE_MISMATCH,
      [
        ...added.map((identity) => `unexpected skip: ${formatIdentity(identity)}`),
        ...(complete ? removed : []).map((identity) => `baseline entry no longer skipped: ${formatIdentity(identity)}`),
      ],
    ],
  ]);
  if (message) throw new Error(message);

  return actual;
}

/**
 * Compare the union of the two shard reports separately for each platform.
 * A shard sees only part of the suite, so comparing any one report to the full
 * baseline would reject the other shard's expected skips. Each expected
 * identity must appear exactly once per platform across the two reports.
 *
 * Every report is examined before failing, so a missing, unreadable or interrupted
 * shard does not hide an independent problem in another report. A shard entry is
 * `{ platform, shard, report }`, or `{ platform, shard, error }` when its report could
 * not be read.
 */
export function assertE2ESkipBaselineAcrossShards(shardReports, baseline, options = {}) {
  if (!Array.isArray(shardReports)) throw new Error('Shard reports must be an array');
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('E2E shard validation options must be an object');
  }
  const shardPlan = validateShardPlan(options.shardPlan ?? E2E_SHARD_PLAN);
  const enabled = Object.keys(shardPlan);
  const requireInventory = options.requireInventory === true;
  const expected = validateBaseline(baseline);
  const expectedByKey = new Map(expected.map((entry) => [identityKey(entry.identity), entry]));
  const reportsByPlatform = new Map(enabled.map((platform) => [platform, new Map()]));
  const inventoriesByPlatform = new Map(enabled.map((platform) => [platform, []]));
  const incompletePlatforms = new Set();
  const shardFindings = [];
  const inventoryFindings = [];

  for (const [index, entryValue] of shardReports.entries()) {
    const entry = requireRecord(entryValue, `Shard report ${index}`);
    if (!E2E_PLATFORMS.includes(entry.platform)) {
      throw new Error(`Shard report ${index}.platform is not in the e2e matrix: ${JSON.stringify(entry.platform)}`);
    }
    if (!enabled.includes(entry.platform)) {
      throw new Error(`Shard report ${index}.platform is deferred and must not report: ${entry.platform}`);
    }
    if (!Number.isSafeInteger(entry.shard) || !shardPlan[entry.platform].includes(entry.shard)) {
      throw new Error(`Shard report ${index}.shard is not in the e2e matrix: ${JSON.stringify(entry.shard)}`);
    }

    const reportsForPlatform = reportsByPlatform.get(entry.platform);
    if (reportsForPlatform.has(entry.shard)) {
      throw new Error(`Duplicate E2E report for ${entry.platform} shard ${entry.shard}`);
    }

    const label = `${entry.platform} shard ${entry.shard}`;
    if (entry.testInventory !== undefined || entry.testInventoryError !== undefined) {
      if (entry.shard !== 1) {
        inventoryFindings.push(`${label} contains a platform inventory outside shard 1`);
      }
      inventoriesByPlatform.get(entry.platform).push(entry);
    }
    const findings = {
      order:
        enabled
          .slice(0, enabled.indexOf(entry.platform))
          .reduce((sum, platform) => sum + shardPlan[platform].length, 0) +
        shardPlan[entry.platform].indexOf(entry.shard),
      coverage: [],
      rejected: [],
      mismatches: [],
    };
    shardFindings.push(findings);

    let classified;
    if (entry.error !== undefined) {
      findings.coverage.push(
        `${label} report is unreadable: ${requireNonEmptyString(entry.error, `Shard report ${index}.error`)}`
      );
    } else {
      try {
        classified = classifyE2EReport(entry.report);
      } catch (error) {
        findings.coverage.push(`${label} report is invalid: ${error.message}`);
      }
    }
    reportsForPlatform.set(entry.shard, {
      skipped: classified?.skipped ?? [],
      tests: classified?.tests ?? [],
    });
    if (!classified) {
      incompletePlatforms.add(entry.platform);
      continue;
    }

    if (classified.notRun.length) incompletePlatforms.add(entry.platform);
    findings.coverage.push(...notRunFindings(label, classified));
    findings.rejected.push(
      ...classified.expectedFailures.map(
        (identity) => `${label} declares a test expected to fail: ${formatIdentity(identity)}`
      )
    );
    for (const identity of classified.skipped) {
      const expectedEntry = expectedByKey.get(identityKey(identity));
      if (!expectedEntry || !expectedEntry.platforms.includes(entry.platform)) {
        findings.mismatches.push(`Unexpected skip in ${label}: ${formatIdentity(identity)}`);
      }
    }
  }

  const missingReports = [];
  for (const platform of enabled) {
    const reportsForPlatform = reportsByPlatform.get(platform);
    for (const shard of shardPlan[platform]) {
      if (reportsForPlatform.has(shard)) continue;
      missingReports.push(`${platform} shard ${shard}`);
      incompletePlatforms.add(platform);
    }
  }

  const unconfirmed = [];
  const mismatches = [];
  for (const platform of enabled) {
    const seenCounts = new Map();
    for (const shard of shardPlan[platform]) {
      for (const identity of reportsByPlatform.get(platform).get(shard)?.skipped ?? []) {
        const key = identityKey(identity);
        seenCounts.set(key, (seenCounts.get(key) ?? 0) + 1);
      }
    }

    for (const { identity, platforms } of expected) {
      if (!platforms.includes(platform)) continue;
      const count = seenCounts.get(identityKey(identity)) ?? 0;
      if (count === 0 && incompletePlatforms.has(platform)) {
        unconfirmed.push(
          `reviewed skip not confirmed on ${platform} because its coverage is incomplete: ${formatIdentity(identity)}`
        );
      } else if (count === 0) {
        mismatches.push(`baseline entry no longer skipped on ${platform}: ${formatIdentity(identity)}`);
      } else if (count > 1) {
        mismatches.push(`skipped in more than one ${platform} shard: ${formatIdentity(identity)}`);
      }
    }

    const inventoryEntries = inventoriesByPlatform.get(platform);
    if (requireInventory && inventoryEntries.length !== 1) {
      inventoryFindings.push(
        `${platform} requires exactly one full test inventory from shard 1; received ${inventoryEntries.length}`
      );
      incompletePlatforms.add(platform);
    }
    if (inventoryEntries.length > 1) {
      inventoryFindings.push(`${platform} has more than one full test inventory`);
      incompletePlatforms.add(platform);
    }

    const inventoryEntry = inventoryEntries[0];
    if (inventoryEntry?.testInventoryError !== undefined) {
      inventoryFindings.push(`${platform} test inventory is unreadable: ${inventoryEntry.testInventoryError}`);
      incompletePlatforms.add(platform);
    }

    const actualTestCounts = new Map();
    for (const shard of shardPlan[platform]) {
      for (const identity of reportsByPlatform.get(platform).get(shard)?.tests ?? []) {
        const key = identityKey(identity);
        actualTestCounts.set(key, (actualTestCounts.get(key) ?? 0) + 1);
      }
    }

    if (Array.isArray(inventoryEntry?.testInventory)) {
      const expectedTests = new Map(inventoryEntry.testInventory.map((identity) => [identityKey(identity), identity]));
      for (const [key, identity] of expectedTests) {
        const count = actualTestCounts.get(key) ?? 0;
        if (count === 0)
          inventoryFindings.push(`test missing from ${platform} shard reports: ${formatIdentity(identity)}`);
        else if (count > 1)
          inventoryFindings.push(`test appears in more than one ${platform} shard report: ${formatIdentity(identity)}`);
      }
      for (const [key, count] of actualTestCounts) {
        if (!expectedTests.has(key)) {
          const identity = shardPlan[platform]
            .flatMap((shard) => reportsByPlatform.get(platform).get(shard)?.tests ?? [])
            .find((candidate) => identityKey(candidate) === key);
          inventoryFindings.push(
            `unexpected test in ${platform} shard reports: ${formatIdentity(identity)} (count ${count})`
          );
        }
      }
    } else if (requireInventory && inventoryEntries.length === 0) {
      incompletePlatforms.add(platform);
    } else if (inventoryEntry !== undefined || requireInventory) {
      for (const [key, count] of actualTestCounts) {
        if (count > 1) {
          const identity = shardPlan[platform]
            .flatMap((shard) => reportsByPlatform.get(platform).get(shard)?.tests ?? [])
            .find((candidate) => identityKey(candidate) === key);
          inventoryFindings.push(`test appears in more than one ${platform} shard report: ${formatIdentity(identity)}`);
        }
      }
    }
  }

  shardFindings.sort((left, right) => left.order - right.order);
  const message = failureMessage([
    [
      INCOMPLETE_COVERAGE,
      [
        ...(missingReports.length ? [`Missing E2E shard report(s): ${missingReports.join(', ')}`] : []),
        ...shardFindings.flatMap((findings) => findings.coverage),
        ...unconfirmed,
      ],
    ],
    [REJECTED_OUTCOMES, shardFindings.flatMap((findings) => findings.rejected)],
    [BASELINE_MISMATCH, [...shardFindings.flatMap((findings) => findings.mismatches), ...mismatches]],
    [INVENTORY_MISMATCH, inventoryFindings],
  ]);
  if (message) throw new Error(message);

  // An entry scoped only to a deferred platform was not checked, so it is not reported as matched.
  return expected
    .filter((entry) => entry.platforms.some((platform) => enabled.includes(platform)))
    .map((entry) => entry.identity);
}

async function readJson(file, label) {
  let source;
  try {
    source = await readFile(file, 'utf8');
  } catch (error) {
    throw new Error(`Cannot read ${label} at ${file}: ${error.message}`);
  }
  try {
    return JSON.parse(source);
  } catch (error) {
    throw new Error(`Cannot parse ${label} at ${file}: ${error.message}`);
  }
}

function expectedRunProvenanceFromEnv(env = process.env, required = false) {
  const keys = [
    'E2E_EXPECTED_SOURCE_SHA',
    'E2E_EXPECTED_WORKFLOW_SHA',
    'E2E_EXPECTED_RUN_ID',
    'E2E_EXPECTED_RUN_ATTEMPT',
  ];
  const values = keys.map((key) => env[key]);
  if (values.every((value) => value === undefined || value === '')) {
    if (required) throw new Error(`Current E2E validation requires all provenance values: ${keys.join(', ')}`);
    return undefined;
  }
  if (values.some((value) => value === undefined || value === '')) {
    throw new Error(`Expected E2E provenance requires all environment values: ${keys.join(', ')}`);
  }
  const [sourceSha, workflowSha, runId, runAttemptText] = values;
  if (!SHA_PATTERN.test(sourceSha)) throw new Error('E2E_EXPECTED_SOURCE_SHA must be a full Git object ID');
  if (!SHA_PATTERN.test(workflowSha)) throw new Error('E2E_EXPECTED_WORKFLOW_SHA must be a full Git object ID');
  if (!/^\d+$/.test(runId)) throw new Error('E2E_EXPECTED_RUN_ID must be numeric');
  const runAttempt = Number(runAttemptText);
  if (!Number.isSafeInteger(runAttempt) || runAttempt < 1) {
    throw new Error('E2E_EXPECTED_RUN_ATTEMPT must be a positive integer');
  }
  return { sourceSha, workflowSha, runId, runAttempt };
}

function validateArtifactProvenance(receiptValue, { platform, shard, provenanceName }, expected) {
  const receipt = requireRecord(receiptValue, 'E2E shard provenance receipt');
  if (receipt.schemaVersion !== PROVENANCE_SCHEMA_VERSION) {
    throw new Error(`E2E shard provenance schemaVersion must be ${PROVENANCE_SCHEMA_VERSION}`);
  }
  if (!SHA_PATTERN.test(receipt.sourceSha ?? '')) throw new Error('E2E shard provenance sourceSha is invalid');
  if (!SHA_PATTERN.test(receipt.workflowSha ?? '')) throw new Error('E2E shard provenance workflowSha is invalid');
  if (typeof receipt.runId !== 'string' || !/^\d+$/.test(receipt.runId)) {
    throw new Error('E2E shard provenance runId is invalid');
  }
  if (!Number.isSafeInteger(receipt.runAttempt) || receipt.runAttempt < 1) {
    throw new Error('E2E shard provenance runAttempt is invalid');
  }
  if (receipt.platform !== platform || receipt.shard !== shard) {
    throw new Error('E2E shard provenance platform or shard does not match the artifact name');
  }
  if (!Number.isSafeInteger(receipt.totalShards) || receipt.totalShards < 1) {
    throw new Error('E2E shard provenance totalShards is invalid');
  }
  if (provenanceName !== `${receipt.runId}-attempt-${receipt.runAttempt}`) {
    throw new Error('E2E shard provenance run/attempt does not match the artifact name');
  }
  if (
    expected &&
    (receipt.sourceSha !== expected.sourceSha ||
      receipt.workflowSha !== expected.workflowSha ||
      receipt.runId !== expected.runId ||
      receipt.runAttempt !== expected.runAttempt)
  ) {
    throw new Error('E2E shard provenance does not match the exact expected source/workflow/run/attempt');
  }
  return receipt;
}

async function readShardReports(
  artifactsDirectory,
  expectedProvenance,
  shardPlan,
  requireProvenance,
  requireInventory
) {
  const entries = await readdir(artifactsDirectory, { withFileTypes: true });
  const reports = [];
  const provenanceKeys = new Set();
  const sourceShas = new Set();
  const workflowShas = new Set();

  for (const entry of entries) {
    if (!entry.isDirectory()) throw new Error(`Unexpected non-directory in E2E artifacts: ${entry.name}`);
    const match = SHARD_ARTIFACT_NAME.exec(entry.name);
    if (!match) throw new Error(`Unexpected E2E report artifact name: ${entry.name}`);
    const platform = match[1];
    const shard = Number(match[2]);
    const provenanceName = match[3];
    if (!Object.hasOwn(shardPlan, platform)) {
      throw new Error(`E2E report artifact from a deferred platform: ${entry.name}`);
    }
    provenanceKeys.add(provenanceName);
    const reportPath = join(artifactsDirectory, entry.name, 'test-results', 'results.json');
    const provenancePath = join(artifactsDirectory, entry.name, 'e2e-provenance.json');
    let provenance;
    let report;
    let error;
    if (requireProvenance) {
      try {
        provenance = validateArtifactProvenance(
          await readJson(provenancePath, 'E2E shard provenance receipt'),
          { platform, shard, provenanceName },
          expectedProvenance
        );
        if (provenance.totalShards !== shardPlan[platform].length) {
          throw new Error(`E2E shard provenance denominator does not match the ${platform} matrix`);
        }
        sourceShas.add(provenance.sourceSha);
        workflowShas.add(provenance.workflowSha);
      } catch (readError) {
        error = readError.message;
      }
    }
    try {
      report = await readJson(reportPath, 'Playwright JSON report');
    } catch (readError) {
      error = error ? `${error}; ${readError.message}` : readError.message;
    }

    const result = { platform, shard };
    if (error) result.error = error;
    else result.report = report;

    if (shard === 1) {
      try {
        result.testInventory = collectListedTestIdentities(
          await readJson(
            join(artifactsDirectory, entry.name, 'test-inventory', 'results.json'),
            'Playwright test inventory'
          )
        );
      } catch (readError) {
        if (requireInventory || !readError.message.includes('ENOENT')) result.testInventoryError = readError.message;
      }
    }
    reports.push(result);
  }

  // Coverage from another run or attempt is not evidence for this one.
  if (provenanceKeys.size > 1) {
    throw new Error(
      `E2E report artifacts come from more than one run/attempt: ${[...provenanceKeys].sort().join(', ')}`
    );
  }
  if (sourceShas.size > 1)
    throw new Error(`E2E report artifacts have mixed source SHAs: ${[...sourceShas].sort().join(', ')}`);
  if (workflowShas.size > 1)
    throw new Error(`E2E report artifacts have mixed workflow SHAs: ${[...workflowShas].sort().join(', ')}`);
  return reports;
}

async function writeE2EProvenance() {
  const sourceSha = process.env.E2E_PROVENANCE_SOURCE_SHA;
  const workflowSha = process.env.E2E_PROVENANCE_WORKFLOW_SHA;
  const platform = process.env.E2E_PROVENANCE_PLATFORM;
  const shard = Number(process.env.E2E_PROVENANCE_SHARD);
  const totalShards = Number(process.env.E2E_PROVENANCE_TOTAL_SHARDS);
  const runId = process.env.GITHUB_RUN_ID;
  const runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT);
  if (!SHA_PATTERN.test(sourceSha ?? '')) throw new Error('E2E_PROVENANCE_SOURCE_SHA must be a full Git object ID');
  if (!SHA_PATTERN.test(workflowSha ?? '')) throw new Error('E2E_PROVENANCE_WORKFLOW_SHA must be a full Git object ID');
  if (!E2E_PLATFORMS.includes(platform)) throw new Error('E2E_PROVENANCE_PLATFORM is not in the e2e matrix');
  if (!Number.isSafeInteger(shard) || !HISTORICAL_EIGHT_SHARD_PLAN[platform].includes(shard)) {
    throw new Error('E2E_PROVENANCE_SHARD is not in the e2e matrix');
  }
  if (totalShards !== HISTORICAL_EIGHT_SHARD_PLAN[platform].length) {
    throw new Error('E2E_PROVENANCE_TOTAL_SHARDS does not match the e2e matrix');
  }
  if (typeof runId !== 'string' || !/^\d+$/.test(runId)) throw new Error('GITHUB_RUN_ID is invalid');
  if (!Number.isSafeInteger(runAttempt) || runAttempt < 1) throw new Error('GITHUB_RUN_ATTEMPT is invalid');

  const receipt = {
    schemaVersion: PROVENANCE_SCHEMA_VERSION,
    sourceSha,
    workflowSha,
    runId,
    runAttempt,
    platform,
    shard,
    totalShards,
  };
  await writeFile('e2e-provenance.json', `${JSON.stringify(receipt)}\n`);
  process.stdout.write(`Wrote E2E provenance for ${platform} shard ${shard}/${totalShards}.\n`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--write-provenance' && args.length === 1) {
    await writeE2EProvenance();
    return;
  }
  if (args[0] === '--artifacts-dir') {
    const artifactsDirectory = args[1];
    let planName = 'current';
    let baselinePath = 'e2e/skip-baseline.json';
    const remaining = args.slice(2);
    if (remaining[0] === '--plan') {
      planName = remaining[1];
      remaining.splice(0, 2);
    }
    if (remaining.length > 1) baselinePath = remaining[1];
    else if (remaining.length === 1 && remaining[0] !== '--plan') baselinePath = remaining[0];
    if (
      !artifactsDirectory ||
      remaining.length > 1 ||
      !Object.hasOwn(SHARD_PLANS, planName) ||
      (args.includes('--plan') && !planName?.startsWith('historical-'))
    ) {
      throw new Error(
        'Usage: node scripts/e2e-skip-baseline.mjs --artifacts-dir <directory> [--plan historical-8-8-8|historical-2-2-2] [skip-baseline.json]'
      );
    }

    // Only the two-shard runs predate provenance receipts and inventories.
    const requireEvidence = planName !== 'historical-2-2-2';
    const expectedProvenance = expectedRunProvenanceFromEnv(process.env, planName === 'current');
    const [shardReports, baseline] = await Promise.all([
      readShardReports(
        artifactsDirectory,
        expectedProvenance,
        validateShardPlan(SHARD_PLANS[planName]),
        requireEvidence,
        requireEvidence
      ),
      readJson(baselinePath, 'E2E skip baseline'),
    ]);
    const skipped = assertE2ESkipBaselineAcrossShards(shardReports, baseline, {
      shardPlan: SHARD_PLANS[planName],
      requireInventory: requireEvidence,
    });
    process.stdout.write(
      `E2E skip baseline matches (${skipped.length} skipped identities across ${shardReports.length} reports).\n`
    );
    const deferred = E2E_PLATFORMS.filter((platform) => !Object.hasOwn(SHARD_PLANS[planName], platform));
    if (deferred.length) {
      process.stdout.write(`DEFERRED, not passed: ${deferred.join(', ')} E2E was not run or checked.\n`);
    }
    return;
  }

  const hasPlatform = args[0] === '--platform';
  const platform = hasPlatform ? args[1] : undefined;
  const reportPath = hasPlatform ? (args[2] ?? 'test-results/results.json') : (args[0] ?? 'test-results/results.json');
  const baselinePath = hasPlatform ? (args[3] ?? 'e2e/skip-baseline.json') : (args[1] ?? 'e2e/skip-baseline.json');
  if ((hasPlatform && (!platform || args.length > 4)) || (!hasPlatform && args.length > 2)) {
    throw new Error(
      'Usage: node scripts/e2e-skip-baseline.mjs [--platform <linux|windows|macos>] [report.json] [skip-baseline.json] or --artifacts-dir <directory> [skip-baseline.json]'
    );
  }

  const [report, baseline] = await Promise.all([
    readJson(reportPath, 'Playwright JSON report'),
    readJson(baselinePath, 'E2E skip baseline'),
  ]);
  const skipped = assertE2ESkipBaseline(report, baseline, platform);
  process.stdout.write(`E2E skip baseline matches (${skipped.length} skipped tests).\n`);
}

if (isEntryPoint(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`E2E skip baseline failed: ${error.message}\n`);
    if (
      process.argv.includes('--artifacts-dir') &&
      !process.argv.includes('--plan') &&
      error.message.startsWith(INCOMPLETE_COVERAGE)
    ) {
      process.stderr.write(
        'If this followed a failed-jobs rerun, run the entire workflow to collect all E2E reports in one attempt.\n'
      );
    }
    process.exitCode = 1;
  });
}
