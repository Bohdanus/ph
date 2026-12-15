/**
 * Outcome consistency for Playwright's JSON report (PEWORK-346).
 *
 * A Playwright JSON test carries two independent records of how it went: the aggregate
 * `status` (`expected` / `unexpected` / `flaky` / `skipped`, plus the `expectedStatus` it
 * was judged against) and the list of attempt `results`. The reporter derives the first
 * from the second, so a consumer that reads only one of them can be told "expected" about
 * a test that never passed. This module re-derives the aggregate from the attempts with
 * the same rule the pinned runner uses and refuses to call anything a success when the two
 * disagree, when a value is outside the reporter's vocabulary, or when there is no
 * execution to back the claim.
 *
 * Pinned semantics (@playwright/test 1.65, `computeTestCaseOutcome` in
 * playwright/lib/runner/index.js, and the JSON reporter's `_serializeTest` /
 * `_serializeTestSpec`):
 *
 *   attempt `interrupted`                          counted, neither expected nor unexpected
 *   attempt `skipped`, expectedStatus `skipped`    counted as skipped
 *   attempt `skipped`, any other expectedStatus    counted as did-not-run
 *   attempt status equals expectedStatus           expected
 *   any other attempt                              unexpected
 *   expected === 0 && unexpected === 0             "skipped"
 *   unexpected === 0                               "expected"
 *   expected === 0 && skipped === 0                "unexpected"
 *   otherwise                                      "flaky"
 *   spec.ok                                        outcome is expected, flaky or skipped
 *
 * There is deliberately NO ordering rule between attempts. Playwright also re-runs tests
 * that already passed when a serial suite retries, so a "failed then passed" requirement
 * would reject real reports; flaky means only "at least one expected and one unexpected
 * attempt" (see `computePlaywrightOutcome`).
 *
 * This is a pure report-integrity helper. It does not read files, does not decide
 * baselines, and does not interpret interruptions, test inventory or receipts: callers
 * own those.
 *
 * Throwing contract: for any value `JSON.parse` can produce, structural and value problems
 * are returned (as `problems` / `reasons`), never thrown, and an `options` of null or a
 * non-object is treated as no options. Values JSON cannot represent are also tolerated in
 * reason text (BigInt, circular objects). It DOES still throw, and the caller must treat a
 * throw as "not verified", in these cases: pathologically deep suite nesting (a
 * RangeError from the recursive walk, roughly thousands of levels), a cyclic `suites`
 * graph (same RangeError), and objects whose getters or Proxy traps throw. Those cannot
 * come out of a parsed report.
 */

export const AGGREGATE_STATUSES = Object.freeze(['expected', 'unexpected', 'flaky', 'skipped']);
export const ATTEMPT_STATUSES = Object.freeze(['passed', 'failed', 'timedOut', 'skipped', 'interrupted']);

export const OUTCOME_KINDS = Object.freeze([
  'passed',
  'flaky-passed',
  'skipped',
  'expected-failed',
  'unexpected',
  'timed-out',
  'interrupted',
  'not-run',
  'unverified',
]);

/** Kinds that count as a verified success. Nothing else ever does. */
const SUCCESS_KINDS = new Set(['passed', 'flaky-passed']);

/**
 * JSON.stringify for reason text that cannot throw (BigInt, circular objects, throwing
 * toJSON) and always returns a string.
 */
function show(value) {
  try {
    const text = JSON.stringify(value);
    if (text !== undefined) return text;
  } catch {
    // fall through to the String() fallback below
  }
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Mirror of the pinned `computeTestCaseOutcome`, over attempt statuses.
 *
 * @param {string} expectedStatus
 * @param {readonly string[]} attemptStatuses
 * @returns {'expected' | 'unexpected' | 'flaky' | 'skipped'}
 */
export function computePlaywrightOutcome(expectedStatus, attemptStatuses) {
  let skipped = 0;
  let expected = 0;
  let unexpected = 0;
  for (const status of attemptStatuses) {
    if (status === 'interrupted') continue;
    if (status === 'skipped' && expectedStatus === 'skipped') ++skipped;
    else if (status === 'skipped') continue;
    else if (status === expectedStatus) ++expected;
    else ++unexpected;
  }
  if (expected === 0 && unexpected === 0) return 'skipped';
  if (unexpected === 0) return 'expected';
  if (expected === 0 && skipped === 0) return 'unexpected';
  return 'flaky';
}

/** `spec.ok` for an aggregate status, as the pinned `TestCase.ok()` defines it. */
function okForAggregate(status) {
  return status === 'expected' || status === 'flaky' || status === 'skipped';
}

function reason(code, detail) {
  return { code, detail };
}

function unverifiedResult({ aggregateStatus, derivedStatus = null, reasons }) {
  return { kind: 'unverified', success: false, verified: false, aggregateStatus, derivedStatus, reasons };
}

function verifiedResult(kind, aggregateStatus, derivedStatus) {
  return {
    kind,
    success: SUCCESS_KINDS.has(kind),
    verified: true,
    aggregateStatus,
    derivedStatus,
    reasons: [],
  };
}

/**
 * Classify one Playwright JSON test (`spec.tests[i]`).
 *
 * `kind` is one of OUTCOME_KINDS and `success` is true only for a verified `passed` or
 * `flaky-passed`; `unverified` carries the `reasons` and is never a success.
 *
 * @param {unknown} test
 * @param {{ specOk?: unknown }} [options] `specOk` is the owning spec's `ok` when the
 *   report has it; Playwright serializes it from the spec's first test only.
 */
export function classifyTestOutcome(test, options = {}) {
  options = isRecord(options) ? options : {};
  if (!isRecord(test)) {
    return unverifiedResult({
      aggregateStatus: undefined,
      reasons: [reason('malformed-test', 'test is not an object')],
    });
  }

  const aggregateStatus = test.status;
  const reasons = [];
  if (!AGGREGATE_STATUSES.includes(aggregateStatus)) {
    reasons.push(
      reason(
        'unknown-aggregate-status',
        `status ${show(aggregateStatus)} is not one of ${AGGREGATE_STATUSES.join(', ')}`
      )
    );
  }
  if (!ATTEMPT_STATUSES.includes(test.expectedStatus)) {
    reasons.push(
      reason(
        'unknown-expected-status',
        `expectedStatus ${show(test.expectedStatus)} is not one of ${ATTEMPT_STATUSES.join(', ')}`
      )
    );
  }
  const attempts = [];
  if (!Array.isArray(test.results)) {
    reasons.push(reason('missing-results', 'test has no results array, so there is no execution to verify'));
  } else {
    for (const [index, result] of test.results.entries()) {
      if (!isRecord(result) || !ATTEMPT_STATUSES.includes(result.status)) {
        reasons.push(
          reason(
            'unknown-attempt-status',
            `results[${index}] status ${show(isRecord(result) ? result.status : result)} is not one of ${ATTEMPT_STATUSES.join(', ')}`
          )
        );
      } else {
        attempts.push(result.status);
      }
    }
  }
  const { specOk } = options;
  if (specOk !== undefined && typeof specOk !== 'boolean') {
    reasons.push(reason('ok-contradicts-outcome', `spec.ok ${show(specOk)} is not a boolean`));
  }
  if (reasons.length > 0) return unverifiedResult({ aggregateStatus, reasons });

  const { expectedStatus } = test;
  const derivedStatus = computePlaywrightOutcome(expectedStatus, attempts);

  if (attempts.length === 0 && aggregateStatus !== 'skipped') {
    return unverifiedResult({
      aggregateStatus,
      derivedStatus,
      reasons: [reason('missing-execution', `status ${show(aggregateStatus)} reported with no attempts`)],
    });
  }
  if (derivedStatus !== aggregateStatus) {
    return unverifiedResult({
      aggregateStatus,
      derivedStatus,
      reasons: [
        reason(
          'aggregate-contradicts-attempts',
          `status ${show(aggregateStatus)} but attempts ${show(attempts)} against expectedStatus ${show(expectedStatus)} give ${show(derivedStatus)}`
        ),
      ],
    });
  }
  if (typeof specOk === 'boolean' && specOk !== okForAggregate(aggregateStatus)) {
    return unverifiedResult({
      aggregateStatus,
      derivedStatus,
      reasons: [
        reason(
          'ok-contradicts-outcome',
          `spec.ok is ${specOk} but status ${show(aggregateStatus)} implies ${okForAggregate(aggregateStatus)}`
        ),
      ],
    });
  }

  // Aggregate and attempts now agree. An interrupted attempt means the run was cut off
  // before this test could be trusted, whatever the other attempts say.
  if (attempts.includes('interrupted')) return verifiedResult('interrupted', aggregateStatus, derivedStatus);

  switch (aggregateStatus) {
    case 'skipped':
      // A genuine skip is a skip expectation that produced a skipped attempt. Anything
      // else (no attempt, or an attempt cut off as skipped) is coverage that did not run.
      return verifiedResult(
        expectedStatus === 'skipped' && attempts.length > 0 ? 'skipped' : 'not-run',
        aggregateStatus,
        derivedStatus
      );
    case 'expected':
      if (expectedStatus === 'passed') return verifiedResult('passed', aggregateStatus, derivedStatus);
      if (expectedStatus === 'failed' || expectedStatus === 'timedOut') {
        return verifiedResult('expected-failed', aggregateStatus, derivedStatus);
      }
      break;
    case 'flaky':
      if (expectedStatus === 'passed') return verifiedResult('flaky-passed', aggregateStatus, derivedStatus);
      return unverifiedResult({
        aggregateStatus,
        derivedStatus,
        reasons: [
          reason(
            'unsupported-flaky-expectation',
            `flaky outcome against expectedStatus ${show(expectedStatus)} has no passing attempt to rely on`
          ),
        ],
      });
    case 'unexpected':
      return verifiedResult(
        attempts[attempts.length - 1] === 'timedOut' ? 'timed-out' : 'unexpected',
        aggregateStatus,
        derivedStatus
      );
    default:
      break;
  }
  return unverifiedResult({
    aggregateStatus,
    derivedStatus,
    reasons: [
      reason(
        'unsupported-expected-status',
        `no classification for ${show(aggregateStatus)} against ${show(expectedStatus)}`
      ),
    ],
  });
}

function problem(code, detail) {
  return { code, detail };
}

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * Classify every test in a Playwright JSON report.
 *
 * Returns `{ ok, tests, unverified, problems, counts, aggregateCounts }`. `ok` is true only
 * when no test is unverified and no structural problem was found; it does NOT mean the
 * suite passed (a verified skip or interrupted test leaves `ok` true). Use each test's
 * `success` for that. Structure problems are returned, not thrown.
 *
 * @param {unknown} report
 * @param {{ checkStats?: boolean }} [options] `checkStats` also requires `report.stats`
 *   to equal the tally of the tests' aggregate statuses. Off by default because reports
 *   that were trimmed to a subset of their tests are legitimate inputs.
 */
export function classifyReportOutcomes(report, options = {}) {
  options = isRecord(options) ? options : {};
  const tests = [];
  const problems = [];
  const aggregateCounts = { expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
  const counts = {};

  function finish() {
    const unverified = tests.filter((t) => t.kind === 'unverified');
    return {
      ok: problems.length === 0 && unverified.length === 0,
      tests,
      unverified,
      problems,
      counts,
      aggregateCounts,
    };
  }

  if (!isRecord(report) || !Array.isArray(report.suites)) {
    problems.push(problem('malformed-report', 'report must be an object with a suites array'));
    return finish();
  }

  function visitSuite(suite, parents, isFileSuite, where) {
    if (!isRecord(suite)) {
      problems.push(problem('malformed-report', `${where} is not an object`));
      return;
    }
    if (!Array.isArray(suite.specs)) {
      problems.push(problem('malformed-report', `${where}.specs is not an array`));
      return;
    }
    if (suite.suites !== undefined && !Array.isArray(suite.suites)) {
      problems.push(problem('malformed-report', `${where}.suites is not an array`));
    }
    const titlePath = isFileSuite ? parents : [...parents, suite.title];

    for (const [specIndex, spec] of suite.specs.entries()) {
      const specWhere = `${where}.specs[${specIndex}]`;
      if (!isRecord(spec)) {
        problems.push(problem('malformed-report', `${specWhere} is not an object`));
        continue;
      }
      if (!Array.isArray(spec.tests)) {
        problems.push(problem('malformed-report', `${specWhere}.tests is not an array`));
        continue;
      }
      if (spec.tests.length === 0) {
        problems.push(problem('missing-execution', `${specWhere} (${show(spec.title)}) has no tests`));
        continue;
      }
      for (const [testIndex, test] of spec.tests.entries()) {
        // Playwright serializes spec.ok from the spec's first test and merges the other
        // projects' tests in afterwards, so only the first test can be checked against it.
        const classification = classifyTestOutcome(test, {
          specOk: testIndex === 0 && Object.hasOwn(spec, 'ok') ? spec.ok : undefined,
        });
        tests.push({
          identity: {
            file: typeof spec.file === 'string' ? spec.file : suite.file,
            specId: spec.id,
            projectId: isRecord(test) ? test.projectId : undefined,
            projectName: isRecord(test) ? test.projectName : undefined,
            titlePath: [...titlePath, spec.title],
          },
          ...classification,
        });
        counts[classification.kind] = (counts[classification.kind] ?? 0) + 1;
        if (Object.hasOwn(aggregateCounts, classification.aggregateStatus)) {
          aggregateCounts[classification.aggregateStatus] += 1;
        }
      }
    }

    if (Array.isArray(suite.suites)) {
      for (const [index, child] of suite.suites.entries())
        visitSuite(child, titlePath, false, `${where}.suites[${index}]`);
    }
  }

  for (const [index, suite] of report.suites.entries()) visitSuite(suite, [], true, `suites[${index}]`);

  if (options.checkStats === true) {
    const stats = report.stats;
    if (!isRecord(stats) || !AGGREGATE_STATUSES.every((status) => isCount(stats[status]))) {
      problems.push(
        problem(
          'stats-mismatch',
          'report.stats must carry a non-negative integer for expected, unexpected, flaky and skipped'
        )
      );
    } else {
      for (const status of AGGREGATE_STATUSES) {
        if (stats[status] !== aggregateCounts[status]) {
          problems.push(
            problem(
              'stats-mismatch',
              `stats.${status} is ${stats[status]} but the tests report ${aggregateCounts[status]}`
            )
          );
        }
      }
    }
  }

  return finish();
}
