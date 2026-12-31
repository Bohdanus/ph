import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';

export const RECONCILE_WINDOW_LIMITS = Object.freeze({
  attempts: 1000,
  reports: 100,
  receipts: 2000,
  reportBytes: 1024 * 1024,
  nextUncovered: 50,
  conclusionChars: 9,
  eligibilityChars: 11,
  receiptStatusChars: 22,
  completedAtChars: 128,
});

const boundedLimits = (limits) => {
  if (!object(limits)) return null;
  const resolved = {};
  for (const [name, maximum] of Object.entries(RECONCILE_WINDOW_LIMITS)) {
    const value = limits[name] ?? maximum;
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) return null;
    resolved[name] = value;
  }
  return resolved;
};

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const RUN_ID = /^[1-9]\d{0,19}$/;
const CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out']);
const ELIGIBILITY = new Set(['eligible', 'pre-rollout']);
const RECEIPT_STATUSES = new Set(['present', 'missing-trusted-record', 'unavailable', 'incomplete']);

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function identity(value) {
  if (!object(value)) return null;
  const runId = value.runId;
  const attempt = value.attempt;
  const headSha = value.headSha;
  if (
    typeof runId !== 'string' ||
    runId.length > 20 ||
    RUN_ID.exec(runId)?.[0] !== runId ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    typeof headSha !== 'string' ||
    (headSha.length !== 40 && headSha.length !== 64) ||
    !SHA.test(headSha)
  ) {
    return null;
  }
  return { runId, attempt, headSha: headSha.toLowerCase() };
}

const attemptSlot = (value) => `${value.runId}/${value.attempt}`;
const attemptKey = (value) => `${attemptSlot(value)}/${value.headSha}`;

function identityOrder(a, b) {
  const left = BigInt(a.runId);
  const right = BigInt(b.runId);
  return left < right ? -1 : left > right ? 1 : a.attempt - b.attempt || a.headSha.localeCompare(b.headSha);
}

function attemptOrder(a, b) {
  return Date.parse(a.completedAt) - Date.parse(b.completedAt) || identityOrder(a, b);
}

function normalizedCompletedAt(value, maximumChars) {
  if (
    typeof value !== 'string' ||
    value.length > maximumChars ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
  ) {
    return null;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  const normalized = new Date(parsed).toISOString();
  return normalized === value || normalized.replace('.000Z', 'Z') === value ? normalized : null;
}

function incomplete(reason, detail = {}) {
  return {
    complete: false,
    coverageComplete: false,
    dispositions: [],
    nextUncovered: null,
    uncoveredCount: null,
    nextUncoveredTruncated: false,
    watermark: null,
    findings: [{ kind: reason, ...detail }],
  };
}

/**
 * Parse a bounded JSON fixture. This is a fixture parser only: it neither authenticates a
 * report nor reads files/network. The caller must supply independently trusted identities.
 */
export function parseReconciliationWindowFixture(text, { limits = RECONCILE_WINDOW_LIMITS } = {}) {
  if (typeof text !== 'string') return { ok: false, reason: 'fixture-not-text' };
  const bounded = boundedLimits(limits);
  if (!bounded) return { ok: false, reason: 'fixture-limits-invalid' };
  // UTF-8 encoding of a JavaScript string is at least its UTF-16 code-unit length.
  if (text.length > bounded.reportBytes) return { ok: false, reason: 'fixture-byte-limit' };
  if (Buffer.byteLength(text, 'utf8') > bounded.reportBytes) return { ok: false, reason: 'fixture-byte-limit' };
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'fixture-invalid-json' };
  }
  if (
    !object(value) ||
    !Array.isArray(value.attempts) ||
    !Array.isArray(value.expectedReports) ||
    !Array.isArray(value.reports)
  ) {
    return { ok: false, reason: 'fixture-shape-invalid' };
  }
  if (
    value.attempts.length > bounded.attempts ||
    value.expectedReports.length > bounded.reports ||
    value.reports.length > bounded.reports
  ) {
    return { ok: false, reason: 'fixture-count-limit' };
  }
  let receiptCount = 0;
  for (let reportIndex = 0; reportIndex < value.reports.length; reportIndex += 1) {
    const report = value.reports[reportIndex];
    if (!object(report) || !Array.isArray(report.inspected))
      return { ok: false, reason: 'fixture-report-shape-invalid' };
    receiptCount += report.inspected.length;
    if (receiptCount > bounded.receipts) return { ok: false, reason: 'fixture-receipt-limit' };
  }
  return { ok: true, value };
}

/**
 * Reconcile explicit source-attempt inventory against exact report receipts.
 *
 * Input shape: `attempts` is the current bounded source inventory with exact identity, source
 * conclusion, completion time, and `eligibility: 'eligible' | 'pre-rollout'`. `expectedReports`
 * is the complete report-run identity list for the bounded scan. `reports` contains those exact
 * identities with `complete` parse status and `inspected` rows keyed by source-attempt identity;
 * each row's status is `present`, `missing-trusted-record`, `unavailable`, or `incomplete`.
 *
 * `complete` describes whether the supplied snapshots are internally complete and consistent;
 * `coverageComplete` separately says every current eligible attempt has a positive report receipt.
 * A cancelled CI source with a present trusted report is accounted for, never labelled as a pass.
 * Missing, unavailable, or incomplete records stay uncovered. All normalized report rows,
 * including stale identities, participate in report consistency and the report watermark; only
 * current eligible attempts participate in coverage. Direct object calls apply the same bounds to
 * ordinary, stable JSON-shaped values; this is not a sandbox for hostile Proxy traps or
 * side-effecting accessors. Untrusted serialized fixtures must enter through the byte-bounded
 * parser. This pure helper does not verify that a caller's `complete` flags or report identities
 * came from GitHub.
 */
export function reconcileWindowCoverage(input, { limits = RECONCILE_WINDOW_LIMITS } = {}) {
  if (!object(input)) return incomplete('fixture-shape-invalid');
  const attempts = input.attempts;
  const expectedReports = input.expectedReports;
  const reports = input.reports;
  if (!Array.isArray(attempts) || !Array.isArray(expectedReports) || !Array.isArray(reports)) {
    return incomplete('fixture-shape-invalid');
  }
  const attemptsLength = attempts.length;
  const expectedReportsLength = expectedReports.length;
  const reportsLength = reports.length;
  const bounded = boundedLimits(limits);
  if (!bounded) return incomplete('fixture-limits-invalid');
  if (attemptsLength > bounded.attempts || expectedReportsLength > bounded.reports || reportsLength > bounded.reports) {
    return incomplete('fixture-count-limit');
  }
  const inventoryComplete = input.inventoryComplete;
  const reportScanComplete = input.reportScanComplete;
  if (inventoryComplete !== true || reportScanComplete !== true) {
    return incomplete('snapshot-incomplete', {
      inventoryComplete: inventoryComplete === true,
      reportScanComplete: reportScanComplete === true,
    });
  }

  const requestedLimit = input.limit ?? 20;
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > bounded.nextUncovered) {
    return incomplete('uncovered-limit-invalid');
  }

  const findings = [];
  const currentBySlot = new Map();
  let eligibleCount = 0;
  for (let rowIndex = 0; rowIndex < attemptsLength; rowIndex += 1) {
    const row = attempts[rowIndex];
    const id = identity(row);
    const conclusion = row?.conclusion;
    const eligibility = row?.eligibility;
    const completedAt = row?.completedAt;
    if (
      !id ||
      typeof conclusion !== 'string' ||
      conclusion.length > bounded.conclusionChars ||
      !CONCLUSIONS.has(conclusion) ||
      typeof eligibility !== 'string' ||
      eligibility.length > bounded.eligibilityChars ||
      !ELIGIBILITY.has(eligibility)
    ) {
      return incomplete('attempt-identity-or-status-invalid');
    }
    const normalizedCompletedAtValue = normalizedCompletedAt(completedAt, bounded.completedAtChars);
    if (normalizedCompletedAtValue === null) return incomplete('attempt-identity-or-status-invalid');
    const slot = attemptSlot(id);
    const existing = currentBySlot.get(slot);
    const normalized = {
      ...id,
      conclusion,
      eligibility,
      completedAt: normalizedCompletedAtValue,
    };
    if (existing) {
      if (
        attemptKey(existing) !== attemptKey(normalized) ||
        existing.conclusion !== normalized.conclusion ||
        existing.eligibility !== normalized.eligibility ||
        existing.completedAt !== normalized.completedAt
      ) {
        return incomplete('inconsistent-inventory-snapshot', { slot });
      }
      findings.push({ kind: 'duplicate-identical-attempt-ignored', identity: id });
      continue;
    }
    currentBySlot.set(slot, normalized);
    if (normalized.eligibility === 'eligible') eligibleCount += 1;
  }

  const expectedBySlot = new Map();
  for (let rowIndex = 0; rowIndex < expectedReportsLength; rowIndex += 1) {
    const row = expectedReports[rowIndex];
    const id = identity(row);
    if (!id) return incomplete('report-identity-invalid');
    const slot = attemptSlot(id);
    const existing = expectedBySlot.get(slot);
    if (existing && attemptKey(existing) !== attemptKey(id)) {
      return incomplete('inconsistent-report-snapshot', { slot });
    }
    if (!existing) expectedBySlot.set(slot, id);
  }

  let totalReceipts = 0;
  const reportsBySlot = new Map();
  const reportedAttemptIdentityBySlot = new Map();
  for (let reportIndex = 0; reportIndex < reportsLength; reportIndex += 1) {
    const report = reports[reportIndex];
    if (!object(report)) {
      return incomplete('report-shape-invalid');
    }
    const reportComplete = report.complete;
    const inspectedRows = report.inspected;
    const reportIdentity = report.identity;
    if (typeof reportComplete !== 'boolean' || !Array.isArray(inspectedRows)) {
      return incomplete('report-shape-invalid');
    }
    const id = identity(reportIdentity);
    if (!id) return incomplete('report-identity-invalid');
    const inspectedRowsLength = inspectedRows.length;
    totalReceipts += inspectedRowsLength;
    if (totalReceipts > bounded.receipts) return incomplete('fixture-receipt-limit');
    const slot = attemptSlot(id);
    const expected = expectedBySlot.get(slot);
    if (!expected || attemptKey(expected) !== attemptKey(id)) {
      return incomplete('unexpected-report-identity', { identity: id });
    }

    const seenInReport = new Map();
    for (let receiptIndex = 0; receiptIndex < inspectedRowsLength; receiptIndex += 1) {
      const receipt = inspectedRows[receiptIndex];
      const receiptIdentity = receipt?.identity;
      const receiptStatus = receipt?.status;
      const attemptId = identity(receiptIdentity);
      if (
        !attemptId ||
        typeof receiptStatus !== 'string' ||
        receiptStatus.length > bounded.receiptStatusChars ||
        !RECEIPT_STATUSES.has(receiptStatus)
      )
        return incomplete('receipt-shape-invalid', { report: id });
      const attemptSlotKey = attemptSlot(attemptId);
      const key = attemptKey(attemptId);
      const priorIdentity = reportedAttemptIdentityBySlot.get(attemptSlotKey);
      if (priorIdentity && priorIdentity !== key) {
        return incomplete('attempt-sha-conflict', { slot: attemptSlotKey, report: id });
      }
      if (!priorIdentity) reportedAttemptIdentityBySlot.set(attemptSlotKey, key);
      const prior = seenInReport.get(key);
      if (prior && prior !== receiptStatus) {
        return incomplete('conflicting-attempt-receipts', { identity: attemptId, report: id });
      }
      if (!prior) seenInReport.set(key, receiptStatus);

      const current = currentBySlot.get(attemptSlotKey);
      if (current && current.headSha !== attemptId.headSha) {
        return incomplete('attempt-sha-conflict', { slot: attemptSlotKey, report: id });
      }
      if (!current) {
        findings.push({ kind: 'stale-attempt-receipt-ignored', identity: attemptId, report: id });
        continue;
      }
      if (current.eligibility === 'pre-rollout') {
        return incomplete('pre-rollout-attempt-has-report', { identity: attemptId, report: id });
      }
    }

    const normalizedInspected = [...seenInReport.entries()].sort(([a], [b]) => a.localeCompare(b));
    const normalizedReport = { identity: id, complete: reportComplete, inspected: normalizedInspected };
    const priorReport = reportsBySlot.get(slot);
    if (priorReport) {
      if (
        attemptKey(priorReport.identity) !== attemptKey(id) ||
        JSON.stringify(priorReport.normalized) !== JSON.stringify(normalizedReport)
      ) {
        return incomplete('inconsistent-duplicate-report', { identity: id });
      }
      findings.push({ kind: 'duplicate-identical-report-ignored', identity: id });
      continue;
    }
    reportsBySlot.set(slot, {
      identity: id,
      complete: reportComplete,
      inspected: seenInReport,
      normalized: normalizedReport,
    });
  }

  for (const [slot, expected] of expectedBySlot) {
    const observed = reportsBySlot.get(slot);
    if (!observed || attemptKey(observed.identity) !== attemptKey(expected)) {
      return incomplete('expected-report-missing', { identity: expected });
    }
    if (!observed.complete) return incomplete('expected-report-incomplete', { identity: expected });
  }

  const statusesByAttempt = new Map();
  for (const report of reportsBySlot.values()) {
    for (const [key, status] of report.inspected) {
      const statuses = statusesByAttempt.get(key) ?? new Set();
      statuses.add(status);
      statusesByAttempt.set(key, statuses);
    }
  }

  const currentAttempts = [...currentBySlot.values()].sort(attemptOrder);
  const dispositions = currentAttempts.map((attempt) => {
    if (attempt.eligibility === 'pre-rollout') {
      return { identity: identity(attempt), status: 'pre-rollout', eligible: false, covered: false };
    }
    const statuses = statusesByAttempt.get(attemptKey(attempt)) ?? new Set();
    if (statuses.has('present')) {
      const canceled = attempt.conclusion === 'cancelled';
      return { identity: identity(attempt), status: canceled ? 'canceled' : 'present', eligible: true, covered: true };
    }
    const status = statuses.has('incomplete')
      ? 'incomplete'
      : statuses.has('unavailable')
        ? 'unavailable'
        : 'missing-trusted-record';
    return { identity: identity(attempt), status, eligible: true, covered: false };
  });

  const uncovered = dispositions.filter((entry) => entry.eligible && !entry.covered);
  const nextUncovered = uncovered
    .slice(0, requestedLimit)
    .map(({ identity: id, status }) => ({ identity: id, status }));
  const coverageComplete = uncovered.length === 0;
  const normalizedInventory = currentAttempts.map((attempt) => ({
    ...identity(attempt),
    conclusion: attempt.conclusion,
    eligibility: attempt.eligibility,
    completedAt: attempt.completedAt,
  }));
  const normalizedReports = [...reportsBySlot.values()]
    .map(({ normalized }) => normalized)
    .sort((a, b) => identityOrder(a.identity, b.identity));
  const watermark = coverageComplete
    ? {
        version: 1,
        inventorySha256: sha256(normalizedInventory),
        reportsSha256: sha256(normalizedReports),
        eligibleAttempts: eligibleCount,
        coveredAttempts: dispositions.filter((entry) => entry.eligible && entry.covered).length,
      }
    : null;

  return {
    complete: true,
    coverageComplete,
    dispositions,
    nextUncovered,
    uncoveredCount: uncovered.length,
    nextUncoveredTruncated: uncovered.length > nextUncovered.length,
    watermark,
    findings,
  };
}

export const RECEIPTS_SCHEMA_VERSION = 1;
/** Row statuses a live report may write. `deferred` and `unknown` are uncovered; neither is a missing record. */
const LIVE_RECEIPT_STATUSES = new Set([...RECEIPT_STATUSES, 'deferred', 'unknown']);
const MAX_ROWS_PER_REPORT = 100;

/**
 * Validate one downloaded reconciliation report against the run identity the caller verified independently.
 * A report without versioned per-attempt receipts (counts only) proves nothing about which attempts it checked, and
 * one whose executed commit is not the run's commit was not written by the code the run is credited with.
 */
export function parseReceiptReport(text, { repository, workflowId, runId, attempt, headSha, nowMs }) {
  const refuse = (reason) => ({ ok: false, reason });
  if (typeof text !== 'string') return refuse('report-not-text');
  if (Buffer.byteLength(text, 'utf8') > RECONCILE_WINDOW_LIMITS.reportBytes) return refuse('report-byte-limit');
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return refuse('report-invalid-json');
  }
  const receipts = value?.attemptReceipts;
  if (!object(receipts)) return refuse('receipts-absent');
  if (receipts.schemaVersion !== RECEIPTS_SCHEMA_VERSION) return refuse('receipts-version-unsupported');
  const trusted = identity({ runId, attempt, headSha });
  const claimed = identity(receipts.reconciler);
  if (
    !trusted ||
    !claimed ||
    attemptKey(claimed) !== attemptKey(trusted) ||
    receipts.repository !== repository ||
    receipts.workflowId !== workflowId
  ) {
    return refuse('report-identity-mismatch');
  }
  if (typeof receipts.executedSha !== 'string' || receipts.executedSha.toLowerCase() !== trusted.headSha) {
    return refuse('report-code-unverified');
  }
  const checkedAt = normalizedCompletedAt(value.checkedAt, RECONCILE_WINDOW_LIMITS.completedAtChars);
  if (checkedAt === null || Date.parse(checkedAt) > nowMs) return refuse('report-time-invalid');

  const { selected, inspected } = receipts;
  if (!Array.isArray(selected) || !Array.isArray(inspected) || selected.length > MAX_ROWS_PER_REPORT) {
    return refuse('receipts-shape-invalid');
  }
  const selectedIds = selected.map(identity);
  if (selectedIds.includes(null)) return refuse('receipts-shape-invalid');
  const unread = new Map(selectedIds.map((id) => [attemptSlot(id), attemptKey(id)]));
  if (unread.size !== selected.length) return refuse('receipts-shape-invalid');
  const rows = [];
  for (const row of inspected) {
    const id = identity(row);
    // Each row must be one of the selected attempts, once. Fewer rows than selected means the pass stopped early.
    if (!id || !LIVE_RECEIPT_STATUSES.has(row.status) || unread.get(attemptSlot(id)) !== attemptKey(id)) {
      return refuse('receipts-shape-invalid');
    }
    unread.delete(attemptSlot(id));
    rows.push({ identity: id, status: row.status });
  }
  return { ok: true, report: { identity: trusted, checkedAt, inspected: rows } };
}

/** Count passes without a usable report that ran after the last verified report (`verified` is oldest first). */
function countLostPasses(verified, unusable) {
  const lastCheckedAt = Date.parse(verified.at(-1).checkedAt);
  return unusable.filter(
    ({ runId, attempt, updatedAt }) =>
      Date.parse(updatedAt) > lastCheckedAt &&
      // GitHub dates a run by its latest attempt, so an earlier attempt is ordered by number within its own run.
      !verified.some(({ identity: id }) => id.runId === runId && id.attempt > attempt)
  ).length;
}

/**
 * Choose the next bounded batch from verified receipts instead of from the clock.
 *
 * `attempts` is the current eligible inventory, oldest first; `reports` come from `parseReceiptReport`. Attempts
 * without a positive receipt go first, and within each group the least recently inspected goes first, so neither a
 * permanently missing record nor one whose lookup always fails can hold back the others.
 *
 * That order only advances when a report is saved. `unusable` lists passes that left no usable report; each one newer
 * than the last verified report moves the batch on through the uncovered group. The number of verified reports is
 * added so that a regular pattern of lost uploads does not keep skipping the same attempts. This changes only which
 * attempts are tried next: a lost pass never earns coverage. `coverage` is the strict reducer result and stays incomplete
 * unless both the inventory and the report history were read in full.
 */
export function planReceiptSelection(attempts, { reports, unusable = [], limit, inventoryComplete, historyComplete }) {
  const rejected = [];
  const current = new Map(attempts.map((attempt) => [attemptSlot(attempt), attemptKey(attempt)]));
  const byIdentity = new Map();
  for (const report of reports) {
    const slot = attemptSlot(report.identity);
    byIdentity.set(slot, [...(byIdentity.get(slot) ?? []), report]);
  }
  const verified = [];
  for (const [report, ...copies] of byIdentity.values()) {
    const conflict = report.inspected.some(({ identity: id }) => {
      const key = current.get(attemptSlot(id));
      return key !== undefined && key !== attemptKey(id);
    });
    const reason = copies.some((copy) => JSON.stringify(copy) !== JSON.stringify(report))
      ? 'inconsistent-duplicate-report'
      : conflict
        ? 'attempt-sha-conflict'
        : null;
    if (reason) rejected.push({ runId: report.identity.runId, attempt: report.identity.attempt, reason });
    else verified.push(report);
  }
  verified.sort((a, b) => Date.parse(a.checkedAt) - Date.parse(b.checkedAt) || identityOrder(a.identity, b.identity));

  const covered = new Set();
  const lastInspected = new Map();
  verified.forEach((report, order) => {
    for (const { identity: id, status } of report.inspected) {
      const key = attemptKey(id);
      lastInspected.set(key, order);
      if (status === 'present') covered.add(key);
    }
  });
  const ranked = attempts
    .map((attempt) => {
      const key = attemptKey(attempt);
      return { attempt, covered: covered.has(key), last: lastInspected.get(key) ?? -1 };
    })
    .sort((a, b) => Number(a.covered) - Number(b.covered) || a.last - b.last);

  const uncovered = ranked.filter((entry) => !entry.covered);
  const lostPasses = verified.length === 0 ? 0 : countLostPasses(verified, unusable);
  if (lostPasses > 0 && uncovered.length > limit) {
    const offset = ((lostPasses + verified.length - 1) * limit) % uncovered.length;
    ranked.splice(0, uncovered.length, ...uncovered.slice(offset), ...uncovered.slice(0, offset));
  }

  const coverage = reconcileWindowCoverage({
    attempts: attempts.map((attempt) => ({ ...attempt, eligibility: 'eligible' })),
    expectedReports: verified.map((report) => report.identity),
    reports: verified.map((report) => ({
      identity: report.identity,
      complete: true,
      inspected: report.inspected.map(({ identity: id, status }) => ({
        identity: id,
        status: RECEIPT_STATUSES.has(status) ? status : 'incomplete',
      })),
    })),
    inventoryComplete,
    reportScanComplete: historyComplete && rejected.length === 0,
  });
  return {
    attempts: ranked.slice(0, limit).map(({ attempt }) => attempt),
    verifiedReports: verified.length,
    verifiedCovered: ranked.length - uncovered.length,
    lostPasses,
    rejected,
    coverage,
  };
}
