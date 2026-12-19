import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { failureKey } from '../../ci-brief.mjs';
import { redactEvidence } from '../evidence-redaction.mjs';
import {
  exactFailureIdentity,
  getVerifiedInvocationManifest,
  IDENTITY_FIELDS,
  jsonPointer,
  validateSourceIdentity,
} from './identity.mjs';

export const EVIDENCE_LIMITS = Object.freeze({
  jsonBytes: 16 * 1024 * 1024,
  totalBytes: 128 * 1024 * 1024,
  deliveries: 64,
  depth: 64,
  modelTextBytes: 64 * 1024,
  packetBytes: 1024 * 1024,
  parseMs: 5000,
  parseCacheEntries: 64,
  parseCacheBytes: 16 * 1024 * 1024,
});
export const PARSER_VERSION = 'playwright-evidence-v1';
export const PARSER_CONFIG_VERSION = 'bounded-playwright-json-v2';
export const PACKET_SCHEMA_VERSION = 3;
const VISIBLE_CRITICAL_FAILURE_LIMIT = 64;
const verifiedPackets = new WeakMap();
const verifiedParseCacheEntries = new WeakMap();

export function isVerifiedEvidencePacket(packet) {
  const digest = verifiedPackets.get(packet);
  if (!digest) return false;
  try {
    return digest === sha256(JSON.stringify(packet));
  } catch {
    return false;
  }
}
const TEST_STATUSES = new Set(['expected', 'unexpected', 'flaky', 'skipped']);
const EXPECTED_STATUSES = new Set(['passed', 'failed', 'timedOut', 'skipped', 'interrupted']);
const ATTEMPT_STATUSES = new Set(['passed', 'failed', 'timedOut', 'skipped', 'interrupted']);

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.trim().length > 0;
const clone = (value) => JSON.parse(JSON.stringify(value));
const byteLength = (text) => Buffer.byteLength(text, 'utf8');

function depthExceeded(source) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const char of source) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{' || char === '[') {
      depth += 1;
      if (depth > EVIDENCE_LIMITS.depth) return true;
    } else if (char === '}' || char === ']') depth -= 1;
  }
  return false;
}

function boundedText(value, maxBytes) {
  const redacted = redactEvidence(String(value ?? ''));
  if (byteLength(redacted) <= maxBytes) return { text: redacted, truncated: false };
  const marker = '\n[excerpt truncated by evidence limit]';
  const budget = Math.max(0, maxBytes - byteLength(marker));
  let text = '';
  for (const char of redacted) {
    if (byteLength(text + char) > budget) break;
    text += char;
  }
  return { text: `${text}${marker}`, truncated: true };
}

function errorText(error) {
  if (typeof error === 'string') return boundedText(error, 8192).text;
  if (!isRecord(error)) return '';
  const parts = [];
  if (nonEmpty(error.name)) parts.push(boundedText(error.name, 128).text);
  if (nonEmpty(error.message)) parts.push(boundedText(error.message, 4096).text);
  if (nonEmpty(error.stack)) parts.push(boundedText(error.stack, 4096).text);
  if (isRecord(error.location) && nonEmpty(error.location.file)) {
    parts.push(
      `${boundedText(error.location.file, 512).text}${Number.isSafeInteger(error.location.line) ? `:${error.location.line}` : ''}`
    );
  }
  return boundedText(parts.join('\n'), 8192).text;
}

function modelTextState() {
  return { lines: [], bytes: 0, truncated: false };
}

function appendModelTextLines(state, lines, wasTruncated = false) {
  for (const line of lines) {
    const remaining = EVIDENCE_LIMITS.modelTextBytes - state.bytes;
    if (remaining <= 0) {
      state.truncated = true;
      break;
    }
    const kept = boundedText(line, remaining);
    state.lines.push(kept.text);
    state.bytes += byteLength(kept.text);
    state.truncated ||= kept.truncated;
  }
  state.truncated ||= wasTruncated;
}

function pushModelText(state, label, value) {
  if (!value) return;
  const remaining = EVIDENCE_LIMITS.modelTextBytes - state.bytes;
  if (remaining <= 0) {
    state.truncated = true;
    return;
  }
  const bounded = boundedText(`${label}: ${value}`, remaining);
  state.lines.push(bounded.text);
  state.bytes += byteLength(bounded.text);
  state.truncated ||= bounded.truncated;
}

function errorRecords(errors, pointer, modelText, label) {
  if (errors === undefined || errors === null) return [];
  const list = Array.isArray(errors) ? errors : [errors];
  return list.map((error, index) => {
    const text = errorText(error);
    pushModelText(modelText, `${label} ${index + 1}`, text);
    return {
      pointer: Array.isArray(errors) ? jsonPointer(pointer, index) : pointer,
      name: isRecord(error) && nonEmpty(error.name) ? boundedText(error.name, 128).text : '',
      classification:
        isRecord(error) && (error.name === 'AssertionError' || isRecord(error.matcherResult))
          ? 'assertion'
          : 'test-error-unclassified',
      excerpt: boundedText(text, 2048),
    };
  });
}

function testIdentity(file, titlePath, projectName, projectId, specId) {
  const safeFile = boundedText(file, 1024).text;
  const safeTitlePath = (Array.isArray(titlePath) ? titlePath : [])
    .slice(0, EVIDENCE_LIMITS.depth)
    .map((title) => boundedText(title, 512).text);
  const safeProjectName = boundedText(projectName, 128).text;
  const safeProjectId = boundedText(projectId, 128).text;
  const safeSpecId = boundedText(specId, 256).text;
  const exact = exactFailureIdentity({
    specId: safeSpecId,
    projectId: safeProjectId,
    file: safeFile,
    titlePath: safeTitlePath,
    projectName: safeProjectName,
  });
  return {
    specId: safeSpecId,
    projectId: safeProjectId,
    file: safeFile,
    titlePath: safeTitlePath,
    projectName: safeProjectName,
    exactKey: exact.key,
    familyKey: failureKey(safeFile, safeTitlePath.join(' › '), safeProjectName),
  };
}

function rejectedSourceClaim(source) {
  if (!isRecord(source)) return null;
  const textFields = [
    'taskId',
    'repository',
    'workflow',
    'runId',
    'job',
    'platform',
    'shard',
    'commitSha',
    'channel',
    'artifactId',
    'format',
  ];
  const claim = { trusted: false };
  for (const field of textFields) {
    if (typeof source[field] === 'string') claim[field] = boundedText(source[field], 256).text;
  }
  if (typeof source.artifactPath === 'string') claim.artifactPath = boundedText(source.artifactPath, 512).text;
  if (Number.isSafeInteger(source.attempt)) claim.attempt = source.attempt;
  if (Number.isSafeInteger(source.runAttempt)) claim.runAttempt = source.runAttempt;
  if (Number.isSafeInteger(source.reportBytes) && source.reportBytes >= 0) claim.reportBytes = source.reportBytes;
  if (typeof source.reportSha256 === 'string') claim.reportSha256 = boundedText(source.reportSha256, 128).text;
  return claim;
}

function rejectedDelivery(delivery, reason, extra = {}, trustedSource = false) {
  const record = {
    deliveryId: boundedText(delivery?.deliveryId ?? '', 128).text,
    reason,
    ...extra,
  };
  if (delivery?.controllerSource) {
    record.source = trustedSource
      ? sourceReference(delivery.controllerSource)
      : rejectedSourceClaim(delivery.controllerSource);
  }
  return record;
}

function normalizeAttempt(result, pointer, modelText) {
  const errors = errorRecords(
    result?.errors ?? result?.error,
    jsonPointer(pointer, 'errors'),
    modelText,
    'attempt error'
  );
  return {
    status: typeof result?.status === 'string' ? boundedText(result.status, 64).text : 'unknown',
    statusKnown: typeof result?.status === 'string' && ATTEMPT_STATUSES.has(result.status),
    retry: Number.isSafeInteger(result?.retry) && result.retry >= 0 ? result.retry : null,
    durationMs: Number.isFinite(result?.duration) && result.duration >= 0 ? result.duration : null,
    workerIndex: Number.isSafeInteger(result?.workerIndex) ? result.workerIndex : null,
    parallelIndex: Number.isSafeInteger(result?.parallelIndex) ? result.parallelIndex : null,
    pointer,
    errors,
  };
}

function sourceReference(source) {
  return {
    taskId: source.taskId,
    attempt: source.attempt,
    repository: source.repository,
    workflow: source.workflow,
    runId: source.runId,
    runAttempt: source.runAttempt,
    job: source.job,
    platform: source.platform,
    shard: source.shard,
    commitSha: source.commitSha,
    channel: source.channel,
    authority: source.channel === 'origin' ? 'canonical-origin' : 'secondary-mirror',
    artifactId: source.artifactId,
    reportSha256: source.reportSha256,
    reportBytes: source.reportBytes,
    artifactPath: source.artifactPath ?? '',
    format: source.format,
  };
}

function outcomeFromAttempts(expectedStatus, attempts) {
  let skipped = 0;
  let expected = 0;
  let unexpected = 0;
  for (const { status } of attempts) {
    if (status === 'interrupted') continue;
    if (status === 'skipped' && expectedStatus === 'skipped') skipped += 1;
    else if (status === 'skipped') continue;
    else if (status === expectedStatus) expected += 1;
    else unexpected += 1;
  }
  if (expected === 0 && unexpected === 0) return 'skipped';
  if (unexpected === 0) return 'expected';
  if (expected === 0 && skipped === 0) return 'unexpected';
  return 'flaky';
}

function normalizePlaywrightJson(report, source, modelText) {
  if (!isRecord(report) || !Array.isArray(report.suites))
    throw new Error('Playwright JSON report must contain a suites array');
  const failures = [];
  const expectedFailures = [];
  const skipped = [];
  const unclassifiedTests = [];

  const observedTests = [];
  const stack = report.suites
    .map((suite, index) => ({ suite, pointer: jsonPointer('/suites', index), parents: [], inheritedFile: '' }))
    .reverse();

  while (stack.length) {
    const { suite, pointer, parents, inheritedFile } = stack.pop();
    if (!isRecord(suite)) throw new Error(`Invalid suite at ${pointer}`);
    const file = (nonEmpty(suite.file) ? suite.file : inheritedFile).replaceAll('\\', '/');
    const title = nonEmpty(suite.title) ? suite.title : '';
    const isFileSuite = parents.length === 0 && nonEmpty(suite.file);
    const suitePath = title && !isFileSuite ? [...parents, title] : parents;
    if (suite.specs !== undefined && !Array.isArray(suite.specs)) throw new Error(`Invalid specs at ${pointer}`);
    for (const [specIndex, spec] of (suite.specs ?? []).entries()) {
      const specPointer = jsonPointer(jsonPointer(pointer, 'specs'), specIndex);
      if (!isRecord(spec) || !Array.isArray(spec.tests)) throw new Error(`Invalid spec at ${specPointer}`);
      const specFile = (nonEmpty(spec.file) ? spec.file : file).replaceAll('\\', '/');
      const titlePath = nonEmpty(spec.title) ? [...suitePath, spec.title] : suitePath;
      for (const [testIndex, test] of spec.tests.entries()) {
        const testPointer = jsonPointer(jsonPointer(specPointer, 'tests'), testIndex);
        if (!isRecord(test)) throw new Error(`Invalid test at ${testPointer}`);
        const projectName = typeof test.projectName === 'string' ? test.projectName : '';
        const projectId = typeof test.projectId === 'string' ? test.projectId : '';
        const identity = testIdentity(
          specFile,
          titlePath,
          projectName,
          projectId,
          typeof spec.id === 'string' ? spec.id : ''
        );
        const resultsKnown = Array.isArray(test.results);
        const attempts = (resultsKnown ? test.results : []).map((result, index) =>
          normalizeAttempt(result, jsonPointer(jsonPointer(testPointer, 'results'), index), modelText)
        );
        const finalStatus = typeof test.status === 'string' ? boundedText(test.status, 64).text : 'unknown';
        const expectedStatus =
          typeof test.expectedStatus === 'string' ? boundedText(test.expectedStatus, 64).text : 'unknown';
        const record = {
          ...identity,
          status: finalStatus,
          expectedStatus,
          pointer: testPointer,
          attempts,
          attemptsKnown: resultsKnown,
          errors: errorRecords(test.errors, jsonPointer(testPointer, 'errors'), modelText, 'test error'),
        };
        const statusValid =
          TEST_STATUSES.has(finalStatus) &&
          EXPECTED_STATUSES.has(expectedStatus) &&
          attempts.every(({ statusKnown }) => statusKnown);
        const attemptEvidenceValid =
          resultsKnown &&
          attempts.every(({ statusKnown }) => statusKnown) &&
          (attempts.length > 0 || finalStatus === 'skipped');
        const outcomeConsistent =
          statusValid && attemptEvidenceValid && outcomeFromAttempts(expectedStatus, attempts) === finalStatus;
        observedTests.push({
          status: finalStatus,
          expectedStatus,
          statusValid,
          attemptEvidenceValid,
          outcomeConsistent,
          attempts,
          pointer: testPointer,
        });
        if (!statusValid) {
          record.classification = 'unrecognized-test-status';
          unclassifiedTests.push(record);
        } else if (!attemptEvidenceValid) {
          record.classification = 'missing-test-attempt-records';
          unclassifiedTests.push(record);
        } else if (!outcomeConsistent) {
          record.classification = 'inconsistent-reported-outcome';
          unclassifiedTests.push(record);
        } else if (finalStatus === 'skipped') {
          record.classification = expectedStatus === 'skipped' ? 'expected-skip' : 'not-run-or-cancelled';
          skipped.push(record);
        } else if (finalStatus === 'expected' && expectedStatus !== 'passed') {
          record.classification = expectedStatus === 'failed' ? 'expected-failure' : 'expected-nonpass';
          record.expectedOutcome = expectedStatus;
          expectedFailures.push(record);
        } else if (finalStatus === 'unexpected' || finalStatus === 'flaky') {
          record.classification = 'unexpected-test-outcome';
          failures.push(record);
          pushModelText(
            modelText,
            `${record.status} ${record.familyKey}`,
            record.errors.map(({ excerpt }) => excerpt.text).join('\n')
          );
        }
      }
    }
    if (suite.suites !== undefined && !Array.isArray(suite.suites))
      throw new Error(`Invalid nested suites at ${pointer}`);
    for (const [index, child] of (suite.suites ?? []).entries()) {
      stack.push({
        suite: child,
        pointer: jsonPointer(jsonPointer(pointer, 'suites'), index),
        parents: suitePath,
        inheritedFile: file,
      });
    }
  }

  const rawGlobalErrors = report.errors ?? report.globalErrors ?? [];
  const globalList = Array.isArray(rawGlobalErrors) ? rawGlobalErrors : [rawGlobalErrors];
  const globalErrors = globalList.map((error, index) => {
    const text = errorText(error);
    pushModelText(modelText, `global setup error ${index + 1}`, text);
    return {
      pointer: jsonPointer('/errors', index),
      classification: 'setup-or-run-global',
      name: isRecord(error) && nonEmpty(error.name) ? boundedText(error.name, 128).text : '',
      excerpt: boundedText(text, 2048),
    };
  });
  const statisticFields = ['expected', 'unexpected', 'flaky', 'skipped', 'interrupted'];
  const stats = isRecord(report.stats)
    ? Object.fromEntries(
        statisticFields
          .filter(
            (field) =>
              Object.hasOwn(report.stats, field) &&
              Number.isSafeInteger(report.stats[field]) &&
              report.stats[field] >= 0
          )
          .map((field) => [field, report.stats[field]])
      )
    : null;
  const calculatedStats = {
    tests: observedTests.length,
    // Playwright aggregates test outcomes, not retry attempts.
    expected: observedTests.filter(({ status }) => status === 'expected').length,
    unexpected: observedTests.filter(({ status }) => status === 'unexpected').length,
    flaky: observedTests.filter(({ status }) => status === 'flaky').length,
    skipped: observedTests.filter(({ status }) => status === 'skipped').length,
    interrupted: observedTests.filter(({ attempts }) => attempts.some(({ status }) => status === 'interrupted')).length,
  };
  const missingStats = ['expected', 'unexpected', 'flaky', 'skipped'].filter(
    (key) => !Number.isSafeInteger(stats?.[key]) || stats[key] < 0
  );
  const invalidTestStatus = observedTests.some(({ statusValid }) => !statusValid);
  const missingAttemptRecords = observedTests.some(({ attemptEvidenceValid }) => !attemptEvidenceValid);
  const inconsistentOutcomes = observedTests.some(({ outcomeConsistent }) => !outcomeConsistent);
  const inconsistentStats = ['expected', 'unexpected', 'flaky', 'skipped', 'interrupted']
    .filter((key) => Number.isSafeInteger(stats?.[key]) && stats[key] !== calculatedStats[key])
    .map((field) => ({ field, reported: stats[field], calculated: calculatedStats[field] }));
  const completeness = invalidTestStatus
    ? 'invalid-test-status'
    : missingAttemptRecords
      ? 'missing-test-attempt-records'
      : inconsistentOutcomes
        ? 'inconsistent-reported-outcome'
        : inconsistentStats.length
          ? 'inconsistent-stats'
          : missingStats.length
            ? 'missing-stats'
            : observedTests.length === 0
              ? 'zero-tests'
              : 'structured';
  return {
    evidenceKind: 'playwright-json',
    completeness,
    executionProof:
      observedTests.length > 0 &&
      observedTests.every(({ attemptEvidenceValid, outcomeConsistent }) => attemptEvidenceValid && outcomeConsistent),
    stats,
    calculatedStats,
    missingStats,
    inconsistentStats,
    failures,
    expectedFailures,
    skipped,
    unclassifiedTests,
    globalErrors,
    source: sourceReference(source),
  };
}

function normalizeProjection(report, source, modelText) {
  if (!isRecord(report) || !Array.isArray(report.failures) || !isRecord(report.observed)) {
    throw new Error('Source-linked projection must contain observed facts and failures');
  }
  if (report.excerpts !== undefined && !Array.isArray(report.excerpts)) {
    throw new Error('Projected excerpts must be an array');
  }
  const excerptsByFailure = new Map();
  for (const [index, excerpt] of (report.excerpts ?? []).entries()) {
    if (!isRecord(excerpt) || typeof excerpt.failureId !== 'string' || typeof excerpt.text !== 'string') {
      throw new Error(`Invalid projected excerpt at /excerpts/${index}`);
    }
    const list = excerptsByFailure.get(excerpt.failureId) ?? [];
    list.push(excerpt);
    excerptsByFailure.set(excerpt.failureId, list);
  }
  const failures = report.failures.map((failure, index) => {
    if (!isRecord(failure)) throw new Error(`Invalid projected failure at /failures/${index}`);
    const file = typeof failure.file === 'string' ? failure.file : '';
    const title = typeof failure.title === 'string' ? failure.title : '';
    const project = typeof failure.project === 'string' ? failure.project : '';
    const reportedId = boundedText(typeof failure.id === 'string' ? failure.id : `projection-${index}`, 256).text;
    const identity = testIdentity(file, title ? [title] : [], project, project, reportedId);
    const candidateExcerpts = [
      ...(typeof failure.excerpt === 'string' ? [{ origin: 'projection-reported', text: failure.excerpt }] : []),
      ...(excerptsByFailure.get(reportedId) ?? []),
    ];
    const errors = candidateExcerpts.slice(0, 4).map((excerpt, excerptIndex) => {
      const text = redactEvidence(excerpt.text);
      pushModelText(modelText, `projected failure ${reportedId} excerpt ${excerptIndex + 1}`, text);
      return {
        classification: 'test-reported',
        origin: boundedText(excerpt.origin ?? 'test-reported', 128).text,
        excerpt: boundedText(text, 2048),
      };
    });
    if (!candidateExcerpts.length) pushModelText(modelText, `projected failure ${reportedId}`, title);
    return {
      id: reportedId,
      ...identity,
      status: typeof failure.status === 'string' ? boundedText(failure.status, 64).text : 'unexpected',
      expectedStatus: '',
      pointer: typeof failure.pointer === 'string' ? failure.pointer : jsonPointer('/failures', index),
      attempts: [],
      attemptsKnown: false,
      errors,
    };
  });
  const errors = Array.isArray(report.globalErrors) ? report.globalErrors : [];
  const globalErrors = errors.map((error, index) => {
    const text = errorText(error);
    pushModelText(modelText, `projected global error ${index + 1}`, text);
    return {
      pointer: jsonPointer('/globalErrors', index),
      classification: 'setup-or-run-global',
      excerpt: boundedText(text, 2048),
    };
  });
  const statisticFields = ['expected', 'unexpected', 'flaky', 'skipped', 'interrupted'];
  const observedStats = isRecord(report.observed.stats)
    ? Object.fromEntries(
        statisticFields
          .filter((field) => Number.isSafeInteger(report.observed.stats[field]) && report.observed.stats[field] >= 0)
          .map((field) => [field, report.observed.stats[field]])
      )
    : null;
  const calculatedStats = {
    failures: failures.length,
    unexpected: failures.filter(({ status }) => status === 'unexpected').length,
    flaky: failures.filter(({ status }) => status === 'flaky').length,
  };
  const inconsistentStats = ['unexpected', 'flaky']
    .filter((field) => Number.isSafeInteger(observedStats?.[field]) && observedStats[field] !== calculatedStats[field])
    .map((field) => ({ field, reported: observedStats[field], calculated: calculatedStats[field] }));
  const reportedIds = failures.map(({ id }) => id);
  const excerptTargetsKnown = [...excerptsByFailure.keys()].every((reportedId) => reportedIds.includes(reportedId));
  const scopedInterpretationEligible =
    inconsistentStats.length === 0 &&
    failures.length > 0 &&
    new Set(reportedIds).size === reportedIds.length &&
    excerptTargetsKnown &&
    Number.isSafeInteger(observedStats?.unexpected) &&
    Number.isSafeInteger(observedStats?.flaky) &&
    failures.every(
      ({ status, pointer, exactKey }) =>
        ['unexpected', 'flaky'].includes(status) && nonEmpty(pointer) && /^[a-f0-9]{64}$/.test(exactKey)
    );
  return {
    evidenceKind: 'source-linked-projection',
    completeness: inconsistentStats.length ? 'inconsistent-projection-stats' : 'partial-projection',
    executionProof: false,
    scopedInterpretationEligible,
    stats: observedStats,
    calculatedStats,
    inconsistentStats,
    failures,
    skipped: [],
    globalErrors,
    source: sourceReference(source),
    limitation: 'Projection omits original attempt structure and cannot establish complete execution scope.',
  };
}

function normalizeText(text, source, modelText) {
  const failures = [];
  const globalErrors = [];
  const headings = [];
  let mode = '';
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const heading = /^\s*(\d+) (failed|flaky|passed|skipped|interrupted|did not run)\b/i.exec(line);
    if (heading) {
      const status = heading[2].toLowerCase();
      mode = ['failed', 'interrupted'].includes(status) ? 'unexpected' : status === 'flaky' ? 'flaky' : '';
      headings.push({ count: Number(heading[1]), status, pointer: `line:${index + 1}` });
    }
    const testLine = /^\s+\[([^\]]+)\] › (\S+?) › (.+)$/.exec(line);
    if (mode && testLine) {
      const [, project, file, title] = testLine;
      const identity = testIdentity(file, [title], project, project, '');
      failures.push({
        ...identity,
        status: mode,
        expectedStatus: '',
        pointer: `line:${index + 1}`,
        attempts: [],
        attemptsKnown: false,
        errors: [],
      });
      pushModelText(modelText, `${mode} ${identity.familyKey}`, line.trim());
      continue;
    }
    if (/\b(?:Error|Exception):/.test(line)) {
      globalErrors.push({
        pointer: `line:${index + 1}`,
        classification: 'setup-or-run-global',
        excerpt: boundedText(line, 2048),
      });
      pushModelText(modelText, `global log error line ${index + 1}`, line);
      mode = '';
    } else if (/^\s*(?:Unhandled|FATAL)|##\[error\]/.test(line)) mode = '';
  }
  const reportedCounts = Object.fromEntries(headings.map(({ status, count }) => [status, count]));
  const calculatedStats = {
    unexpected: failures.filter(({ status }) => status === 'unexpected').length,
    flaky: failures.filter(({ status }) => status === 'flaky').length,
  };
  const inconsistentStats = [];
  if (Number.isSafeInteger(reportedCounts.failed) && reportedCounts.failed !== calculatedStats.unexpected)
    inconsistentStats.push({
      field: 'failed',
      reported: reportedCounts.failed,
      calculated: calculatedStats.unexpected,
    });
  if (Number.isSafeInteger(reportedCounts.flaky) && reportedCounts.flaky !== calculatedStats.flaky)
    inconsistentStats.push({ field: 'flaky', reported: reportedCounts.flaky, calculated: calculatedStats.flaky });
  return {
    evidenceKind: 'playwright-text',
    completeness: inconsistentStats.length ? 'inconsistent-summary' : 'partial-text',
    executionProof: false,
    stats: null,
    calculatedStats,
    reportedCounts,
    inconsistentStats,
    failures,
    expectedFailures: [],
    skipped: [],
    globalErrors,
    source: sourceReference(source),
    limitation: 'Text summaries do not preserve per-test attempt objects; retry and skipped coverage remain unproven.',
  };
}

function summarizeCriticalFailures(failures) {
  const values = Array.isArray(failures) ? failures : [];
  const items = values
    .slice(0, VISIBLE_CRITICAL_FAILURE_LIMIT)
    .filter(isRecord)
    .map((failure) => {
      const attempts = Array.isArray(failure.attempts) ? failure.attempts : [];
      const errors = [
        ...(Array.isArray(failure.errors) ? failure.errors : []),
        ...attempts.flatMap((attempt) => (Array.isArray(attempt?.errors) ? attempt.errors : [])),
      ];
      return {
        ...(typeof failure.id === 'string' && /^[a-f0-9]{64}$/i.test(failure.id)
          ? { id: failure.id.toLowerCase() }
          : {}),
        exactKey: /^[a-f0-9]{64}$/i.test(failure.exactKey ?? '') ? failure.exactKey.toLowerCase() : '',
        status: ['unexpected', 'flaky'].includes(failure.status) ? failure.status : 'unclassified',
        pointer: boundedText(failure.pointer ?? '', 256).text,
        file: boundedText(failure.file ?? '', 256).text,
        title: boundedText(Array.isArray(failure.titlePath) ? failure.titlePath.join(' / ') : '', 512).text,
        project: boundedText(failure.projectName ?? '', 128).text,
        attempts: attempts.slice(0, 8).map((attempt) => ({
          status: boundedText(attempt?.status ?? 'unknown', 64).text,
          retry: Number.isSafeInteger(attempt?.retry) && attempt.retry >= 0 ? attempt.retry : null,
          durationMs: Number.isFinite(attempt?.durationMs) && attempt.durationMs >= 0 ? attempt.durationMs : null,
        })),
        attemptsOmittedCount: Math.max(0, attempts.length - 8),
        errors: errors.slice(0, 4).map((error) => ({
          name: boundedText(error?.name ?? '', 128).text,
          classification: boundedText(error?.classification ?? 'unclassified', 64).text,
          excerpt: boundedText(error?.excerpt?.text ?? '', 768),
        })),
        errorsOmittedCount: Math.max(0, errors.length - 4),
      };
    });
  return { items, omittedCount: Math.max(0, values.length - items.length) };
}

function parseBytes(bytes, source, modelText) {
  const start = performance.now();
  let normalized;
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('artifact is not valid UTF-8');
  }
  if (source.format === 'text') normalized = normalizeText(text, source, modelText);
  else {
    if (depthExceeded(text)) throw new Error(`report exceeds maximum JSON nesting depth ${EVIDENCE_LIMITS.depth}`);
    let report;
    try {
      report = JSON.parse(text);
    } catch (error) {
      throw new Error(`invalid report JSON: ${error.message}`);
    }
    normalized =
      report?.kind === 'source-linked-projection'
        ? normalizeProjection(report, source, modelText)
        : normalizePlaywrightJson(report, source, modelText);
  }
  const elapsed = performance.now() - start;
  if (elapsed > EVIDENCE_LIMITS.parseMs) throw new Error(`report processing exceeded ${EVIDENCE_LIMITS.parseMs} ms`);
  return normalized;
}

export function parseArtifactInWorker(bytes, source) {
  const modelText = modelTextState();
  const normalized = parseBytes(bytes, source, modelText);
  const parsed = { normalized, modelTextLines: modelText.lines, modelTextTruncated: modelText.truncated };
  if (byteLength(JSON.stringify(parsed)) > EVIDENCE_LIMITS.packetBytes) {
    return {
      rejectedReason: 'normalized-artifact-exceeds-1mib-limit',
      criticalFailures: summarizeCriticalFailures(normalized.failures),
    };
  }
  return parsed;
}

/** Process bounded, already-supplied artifacts; never downloads or trusts report-embedded provenance. */
export function collectEvidence({ manifest, deliveries, parseCache = new Map(), parseArtifact = null }) {
  const trustedManifest = getVerifiedInvocationManifest(manifest);
  if (!trustedManifest || !Array.isArray(deliveries) || deliveries.length === 0) {
    throw new Error('Controller-pinned invocation manifest and artifact deliveries are required');
  }
  if (deliveries.length > EVIDENCE_LIMITS.deliveries) throw new Error('Artifact deliveries exceed the 64-item limit');
  const manifestValue = trustedManifest.manifest;
  const manifestArtifactList = Array.isArray(manifestValue.artifacts)
    ? manifestValue.artifacts
    : isRecord(manifestValue) && nonEmpty(manifestValue.artifactId)
      ? [manifestValue]
      : [];
  if (
    manifestArtifactList.length === 0 ||
    manifestArtifactList.length > EVIDENCE_LIMITS.deliveries ||
    manifestArtifactList.some((artifact) => !isRecord(artifact))
  ) {
    throw new Error('Controller-pinned invocation manifest must list 1-64 artifact records');
  }
  const normalizedManifestArtifacts = manifestArtifactList.map((artifact) => ({ ...manifestValue, ...artifact }));
  const artifactIdentity = (source) => JSON.stringify(IDENTITY_FIELDS.map((field) => source[field]));
  const manifestArtifacts = new Set(normalizedManifestArtifacts.map(artifactIdentity));
  if (manifestArtifacts.size !== normalizedManifestArtifacts.length) {
    throw new Error('Controller-pinned invocation manifest contains duplicate artifact identities');
  }
  const deliveryIds = new Set();
  const accepted = [];
  const rejected = [];
  const deliveredArtifactIdentities = new Set();
  if (
    !parseCache ||
    typeof parseCache.get !== 'function' ||
    typeof parseCache.set !== 'function' ||
    typeof parseCache.entries !== 'function' ||
    typeof parseCache.size !== 'number'
  ) {
    throw new Error('Parse cache must be a Map-like bounded store');
  }
  const parsedByDigest = new Map();
  const modelText = modelTextState();
  let parseCount = 0;
  let parserInvocations = 0;
  let parseCacheHits = 0;
  let intraInvocationReuse = 0;
  let parserFailures = 0;
  let parseCacheReadFailures = 0;
  let parseCacheWriteFailures = 0;
  let totalArtifactBytes = 0;

  for (const delivery of deliveries) {
    if (!isRecord(delivery) || !nonEmpty(delivery.deliveryId) || deliveryIds.has(delivery.deliveryId)) {
      rejected.push(rejectedDelivery(delivery, 'missing-or-duplicate-delivery-id'));
      continue;
    }
    deliveryIds.add(delivery.deliveryId);
    const source = delivery.controllerSource;
    const sourceCheck = validateSourceIdentity(source, manifestValue);
    if (!sourceCheck.valid) {
      rejected.push(
        rejectedDelivery(delivery, sourceCheck.reason, {
          declaredReportSha256: rejectedSourceClaim(source)?.reportSha256 ?? '',
        })
      );
      continue;
    }
    deliveredArtifactIdentities.add(artifactIdentity(source));
    if (delivery.readError !== undefined) {
      rejected.push(
        rejectedDelivery(
          delivery,
          'artifact-read-rejected',
          {
            detail: boundedText(delivery.readError, 512).text,
            declaredReportSha256: source.reportSha256,
          },
          true
        )
      );
      continue;
    }
    if (!(Buffer.isBuffer(delivery.bytes) || delivery.bytes instanceof Uint8Array)) {
      rejected.push(
        rejectedDelivery(delivery, 'artifact-bytes-required', { declaredReportSha256: source.reportSha256 }, true)
      );
      continue;
    }
    const bytes = Buffer.isBuffer(delivery.bytes) ? delivery.bytes : Buffer.from(delivery.bytes);
    if (bytes.length > EVIDENCE_LIMITS.jsonBytes) {
      rejected.push(
        rejectedDelivery(
          delivery,
          'artifact-exceeds-16mib-limit',
          {
            observedBytes: bytes.length,
            declaredReportSha256: source.reportSha256,
          },
          true
        )
      );
      continue;
    }
    if (totalArtifactBytes + bytes.length > EVIDENCE_LIMITS.totalBytes) {
      rejected.push(
        rejectedDelivery(
          delivery,
          'artifact-total-exceeds-128mib-limit',
          {
            observedBytes: bytes.length,
            declaredReportSha256: source.reportSha256,
          },
          true
        )
      );
      continue;
    }
    totalArtifactBytes += bytes.length;
    const digest = sha256(bytes);
    if (bytes.length !== source.reportBytes || digest !== source.reportSha256.toLowerCase()) {
      rejected.push(
        rejectedDelivery(
          delivery,
          'artifact-digest-or-length-mismatch',
          {
            observedReportSha256: digest,
            declaredReportSha256: source.reportSha256,
          },
          true
        )
      );
      continue;
    }
    const cacheKey = sha256(
      JSON.stringify({
        digest,
        parser: PARSER_VERSION,
        parserConfig: PARSER_CONFIG_VERSION,
        schema: PACKET_SCHEMA_VERSION,
      })
    );
    let normalized = parsedByDigest.get(cacheKey);
    if (normalized) intraInvocationReuse += 1;
    let cached;
    if (!normalized) {
      try {
        cached = parseCache.get(cacheKey);
      } catch {
        parseCacheReadFailures += 1;
      }
    }
    let cachedValueValid = false;
    if (
      cached?.digest === digest &&
      cached.parser === PARSER_VERSION &&
      cached.parserConfig === PARSER_CONFIG_VERSION &&
      cached.schema === PACKET_SCHEMA_VERSION
    ) {
      try {
        const material = {
          value: cached.value,
          modelTextLines: cached.modelTextLines ?? [],
          modelTextTruncated: cached.modelTextTruncated === true,
        };
        const cacheDigest = typeof cached.valueDigest === 'string' ? cached.valueDigest : '';
        cachedValueValid =
          Boolean(cacheDigest) &&
          verifiedParseCacheEntries.get(cached) === cacheDigest &&
          cacheDigest === sha256(JSON.stringify(material));
      } catch {
        cachedValueValid = false;
      }
    }
    if (!normalized && cachedValueValid) {
      normalized = clone(cached.value);
      appendModelTextLines(modelText, cached.modelTextLines ?? [], cached.modelTextTruncated === true);
      parseCacheHits += 1;
    }
    if (!normalized) {
      try {
        parserInvocations += 1;
        const parsed = parseArtifact
          ? parseArtifact(bytes, source)
          : (() => {
              const artifactModelText = modelTextState();
              return {
                normalized: parseBytes(bytes, source, artifactModelText),
                modelTextLines: artifactModelText.lines,
                modelTextTruncated: artifactModelText.truncated,
              };
            })();
        parseCount += 1;
        if (parsed?.rejectedReason) {
          parserFailures += 1;
          const summary =
            isRecord(parsed.criticalFailures) && Array.isArray(parsed.criticalFailures.items)
              ? parsed.criticalFailures
              : null;
          const items = summary
            ? summary.items
                .slice(0, VISIBLE_CRITICAL_FAILURE_LIMIT)
                .filter(isRecord)
                .flatMap((item) => {
                  if (!/^[a-f0-9]{64}$/i.test(item.exactKey ?? '') || typeof item.pointer !== 'string') return [];
                  return [
                    {
                      id: sha256(
                        JSON.stringify([digest, sourceCheck.identityDigest, item.pointer, item.exactKey.toLowerCase()])
                      ),
                      status: ['unexpected', 'flaky'].includes(item.status) ? item.status : 'unclassified',
                      pointer: boundedText(item.pointer, 256).text,
                      file: boundedText(item.file ?? '', 256).text,
                      title: boundedText(item.title ?? '', 512).text,
                      project: boundedText(item.project ?? '', 128).text,
                      artifactDigest: digest,
                      deliveryIds: [delivery.deliveryId],
                      attempts: Array.isArray(item.attempts)
                        ? item.attempts.slice(0, 8).map((attempt) => ({
                            status: boundedText(attempt?.status ?? 'unknown', 64).text,
                            retry: Number.isSafeInteger(attempt?.retry) && attempt.retry >= 0 ? attempt.retry : null,
                            durationMs:
                              Number.isFinite(attempt?.durationMs) && attempt.durationMs >= 0
                                ? attempt.durationMs
                                : null,
                          }))
                        : [],
                      attemptsOmittedCount:
                        Number.isSafeInteger(item.attemptsOmittedCount) && item.attemptsOmittedCount >= 0
                          ? item.attemptsOmittedCount
                          : null,
                      errors: Array.isArray(item.errors)
                        ? item.errors.slice(0, 4).map((error) => ({
                            name: boundedText(error?.name ?? '', 128).text,
                            classification: boundedText(error?.classification ?? 'unclassified', 64).text,
                            excerpt: boundedText(error?.excerpt?.text ?? '', 768),
                          }))
                        : [],
                      errorsOmittedCount:
                        Number.isSafeInteger(item.errorsOmittedCount) && item.errorsOmittedCount >= 0
                          ? item.errorsOmittedCount
                          : null,
                    },
                  ];
                })
            : [];
          const reportedOmitted =
            Number.isSafeInteger(summary?.omittedCount) && summary.omittedCount >= 0 ? summary.omittedCount : 0;
          rejected.push(
            rejectedDelivery(
              delivery,
              parsed.rejectedReason,
              {
                observedReportSha256: digest,
                declaredReportSha256: source.reportSha256,
                ...(summary
                  ? {
                      criticalFailures: {
                        complete:
                          reportedOmitted === 0 &&
                          items.length === summary.items.length &&
                          items.every((item) => item.attemptsOmittedCount === 0 && item.errorsOmittedCount === 0),
                        omittedCount: reportedOmitted + Math.max(0, summary.items.length - items.length),
                        items,
                      },
                    }
                  : {}),
              },
              true
            )
          );
          continue;
        }
        if (!isRecord(parsed) || !isRecord(parsed.normalized) || !Array.isArray(parsed.modelTextLines)) {
          throw new Error('bounded parser returned an invalid result');
        }
        normalized = parsed.normalized;
        appendModelTextLines(modelText, parsed.modelTextLines, parsed.modelTextTruncated === true);
        const cacheMaterial = {
          value: clone(normalized),
          modelTextLines: parsed.modelTextLines,
          modelTextTruncated: parsed.modelTextTruncated === true,
        };
        const cacheEntry = {
          digest,
          parser: PARSER_VERSION,
          parserConfig: PARSER_CONFIG_VERSION,
          schema: PACKET_SCHEMA_VERSION,
          ...cacheMaterial,
          valueDigest: sha256(JSON.stringify(cacheMaterial)),
        };
        try {
          let cacheBytes = 0;
          for (const value of parseCache.values?.() ?? []) {
            cacheBytes += byteLength(JSON.stringify(value));
            if (cacheBytes > EVIDENCE_LIMITS.parseCacheBytes) break;
          }
          if (
            parseCache.size < EVIDENCE_LIMITS.parseCacheEntries &&
            cacheBytes + byteLength(JSON.stringify(cacheEntry)) <= EVIDENCE_LIMITS.parseCacheBytes
          ) {
            parseCache.set(cacheKey, cacheEntry);
            verifiedParseCacheEntries.set(cacheEntry, cacheEntry.valueDigest);
          }
        } catch {
          parseCacheWriteFailures += 1;
        }
      } catch (error) {
        parserFailures += 1;
        rejected.push(
          rejectedDelivery(
            delivery,
            'parse-rejected',
            {
              detail: boundedText(error.message, 512).text,
              observedReportSha256: digest,
              declaredReportSha256: source.reportSha256,
            },
            true
          )
        );
        continue;
      }
    }
    parsedByDigest.set(cacheKey, normalized);
    accepted.push({
      deliveryId: delivery.deliveryId,
      artifactDigest: digest,
      identityDigest: sourceCheck.identityDigest,
      source: sourceReference(source),
      normalized,
    });
  }

  const missingArtifactCount = [...manifestArtifacts].filter(
    (identity) => !deliveredArtifactIdentities.has(identity)
  ).length;
  const sourceKey = (entry) => entry.artifactDigest + ':' + entry.identityDigest;
  const sourceEntries = [...new Map(accepted.map((entry) => [sourceKey(entry), entry])).values()];
  const deliveryIdsBySource = new Map();
  for (const entry of accepted) {
    const key = sourceKey(entry);
    const ids = deliveryIdsBySource.get(key) ?? [];
    ids.push(entry.deliveryId);
    deliveryIdsBySource.set(key, ids);
  }
  const attachDeliveries = (items, entry) =>
    items.map((item) => ({
      ...item,
      reportedId: item.id,
      id: sha256(JSON.stringify([entry.artifactDigest, entry.identityDigest, item.pointer, item.exactKey])),
      artifactDigest: entry.artifactDigest,
      deliveryIds: deliveryIdsBySource.get(sourceKey(entry)),
    }));
  const failures = sourceEntries.flatMap((entry) => attachDeliveries(entry.normalized.failures, entry));
  const expectedFailures = sourceEntries.flatMap((entry) =>
    attachDeliveries(entry.normalized.expectedFailures ?? [], entry)
  );
  const skipped = sourceEntries.flatMap((entry) => attachDeliveries(entry.normalized.skipped, entry));
  const globalErrors = sourceEntries.flatMap((entry) => attachDeliveries(entry.normalized.globalErrors, entry));
  const unclassifiedTests = sourceEntries.flatMap((entry) =>
    attachDeliveries(entry.normalized.unclassifiedTests ?? [], entry)
  );
  const normalizedArtifacts = sourceEntries.map((entry) => entry.normalized);
  const incompleteReasons = [
    ...rejected.map(({ reason }) => reason),
    ...(missingArtifactCount > 0 ? ['manifest-artifact-missing-delivery'] : []),
    ...normalizedArtifacts
      .filter(({ completeness }) => completeness !== 'structured')
      .map(({ completeness }) => completeness),
  ];
  const rejectionCounts = Object.fromEntries(
    [
      ...rejected
        .reduce((counts, item) => {
          counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
          return counts;
        }, new Map())
        .entries(),
    ].sort(([left], [right]) => left.localeCompare(right))
  );
  const telemetry = {
    deliveries: {
      received: deliveries.length,
      accepted: accepted.length,
      rejected: rejected.length,
      rejectedByReason: rejectionCounts,
    },
    parsing: {
      invocations: parserInvocations,
      successful: parseCount,
      cacheHits: parseCacheHits,
      withinInvocationReuses: intraInvocationReuse,
      failed: parserFailures,
      cacheReadFailures: parseCacheReadFailures,
      cacheWriteFailures: parseCacheWriteFailures,
      inputBytes: totalArtifactBytes,
    },
    evidence: {
      failures: failures.length,
      expectedFailures: expectedFailures.length,
      skipped: skipped.length,
      unclassified: unclassifiedTests.length,
      globalErrors: globalErrors.length,
    },
    model: { calls: 0, cached: 0, failed: 0, zeroModelCalls: 1 },
  };
  const scopedInterpretationEligible =
    missingArtifactCount === 0 &&
    accepted.length > 0 &&
    rejected.length === 0 &&
    normalizedArtifacts.every(
      ({ evidenceKind, scopedInterpretationEligible: eligible }) =>
        evidenceKind === 'source-linked-projection' && eligible === true
    ) &&
    failures.length > 0;
  const packetState =
    accepted.length > 0 && incompleteReasons.length === 0
      ? 'complete'
      : scopedInterpretationEligible
        ? 'partial'
        : 'incomplete';
  const packet = {
    telemetry,
    schemaVersion: PACKET_SCHEMA_VERSION,
    kind: 'ci-evidence-packet',
    decisionCard: false,
    task: { taskId: manifestValue.taskId, attempt: manifestValue.attempt },
    invocationManifest: { sha256: trustedManifest.sha256 },
    state: packetState,
    scopedInterpretation: {
      eligible: scopedInterpretationEligible,
      reason: scopedInterpretationEligible
        ? 'consistent-partial-projection-with-bounded-question-required'
        : 'complete-structured-evidence-required',
    },
    executionProof:
      missingArtifactCount === 0 &&
      rejected.length === 0 &&
      new Set(accepted.map((entry) => artifactIdentity(entry.source))).size === manifestArtifacts.size &&
      accepted.length > 0 &&
      normalizedArtifacts.every(({ executionProof }) => executionProof),
    sources: sourceEntries.map(({ source }) => source),
    deliveries: accepted.map(({ deliveryId, artifactDigest, identityDigest }) => ({
      deliveryId,
      artifactDigest,
      identityDigest,
    })),
    rejectedDeliveries: rejected,
    parse: {
      parser: PARSER_VERSION,
      parseCount,
      uniqueArtifacts: new Set(accepted.map(({ artifactDigest }) => artifactDigest)).size,
    },
    stats: sourceEntries.map(({ artifactDigest, normalized }) => ({
      source: artifactDigest,
      evidenceKind: normalized.evidenceKind,
      completeness: normalized.completeness,
      reported: normalized.stats,
      reportedCounts: normalized.reportedCounts,
      calculated: normalized.calculatedStats,
      inconsistent: normalized.inconsistentStats,
    })),
    failures,
    expectedFailures,
    skipped,
    unclassifiedTests,
    globalErrors,
    modelEvidence: {
      text: modelText.lines.join('\n'),
      bytes: byteLength(modelText.lines.join('\n')),
      truncated: modelText.truncated,
      redacted: true,
    },
    incompleteReasons: [...new Set(incompleteReasons)],
  };
  const packetBytes = byteLength(JSON.stringify(packet));
  if (packetBytes > EVIDENCE_LIMITS.packetBytes) {
    return {
      packet: null,
      state: 'rejected',
      reason: 'packet-exceeds-1mib-limit',
      packetBytes,
      sourceRefs: packet.sources,
      rejectedDeliveries: rejected,
      criticalFailures: (() => {
        const summary = summarizeCriticalFailures(packet.failures);
        return {
          complete:
            summary.omittedCount === 0 &&
            summary.items.every((item) => item.attemptsOmittedCount === 0 && item.errorsOmittedCount === 0),
          omittedCount: summary.omittedCount,
          items: summary.items.map((item, index) => ({
            ...item,
            id: packet.failures[index].id,
            artifactDigest: packet.failures[index].artifactDigest,
            deliveryIds: packet.failures[index].deliveryIds,
          })),
        };
      })(),
      telemetry,
      preservedArtifactDigests: [...new Set(accepted.map(({ artifactDigest }) => artifactDigest))],
    };
  }
  verifiedPackets.set(packet, sha256(JSON.stringify(packet)));
  return { packet, packetBytes };
}

export function modelCacheKey({
  packet,
  question,
  promptVersion,
  recipeVersion,
  route,
  policy,
  environment,
  validator,
}) {
  if (!isRecord(packet) || !nonEmpty(question?.id) || !nonEmpty(question?.text))
    throw new Error('Packet and named unresolved question are required');
  if (
    !nonEmpty(promptVersion) ||
    !nonEmpty(recipeVersion) ||
    !isRecord(route) ||
    !isRecord(policy) ||
    !isRecord(environment) ||
    !isRecord(validator) ||
    !Array.isArray(packet.sources) ||
    packet.sources.length === 0
  ) {
    throw new Error('Cache key requires prompt, recipe, route, policy, environment, validator and source provenance');
  }
  return sha256(
    JSON.stringify({
      packetDigest: sha256(JSON.stringify(packet)),
      question,
      promptVersion,
      recipeVersion,
      route,
      policy,
      environment,
      validator,
      sources: packet.sources,
    })
  );
}

export function validateInterpretationResponse(response, allowedFailureIds, { evidenceScope = 'complete' } = {}) {
  if (
    !isRecord(response) ||
    response.status !== 'complete' ||
    !nonEmpty(response.interpretation) ||
    !Array.isArray(response.citations)
  ) {
    return { valid: false, reason: 'invalid-response-shape' };
  }
  if (!Array.isArray(allowedFailureIds)) return { valid: false, reason: 'invalid-allowed-citations' };
  const allowed = new Set(allowedFailureIds);
  if (!response.citations.length || response.citations.some((id) => !allowed.has(id)))
    return { valid: false, reason: 'invalid-or-missing-citations' };
  const interpretation = boundedText(response.interpretation, 4000);
  if (interpretation.truncated) return { valid: false, reason: 'interpretation-exceeds-4kib-limit' };
  return {
    valid: true,
    value: {
      status: 'complete',
      interpretation,
      citations: [...new Set(response.citations)],
      caveat:
        evidenceScope === 'partial'
          ? 'Partial projection only: interpretation is limited to cited excerpts and does not establish full run scope; no action or test classification is decided.'
          : 'Unverified interpretation for human review; no action or test classification is decided.',
    },
  };
}
