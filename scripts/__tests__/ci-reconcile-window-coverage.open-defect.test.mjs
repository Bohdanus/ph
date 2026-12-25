// OPEN DEFECT, LOW SEVERITY: the report watermark digest depends on the process locale.
//
// scripts/lib/ci-reconcile-window-coverage.mjs sorts the normalized receipt keys
// (`<runId>/<attempt>/<sha>`) with String.prototype.localeCompare. Under a locale that collates '/'
// after digits (th-TH was observed) a report that lists run ids where one is a prefix of another
// (10 and 100) sorts them the other way round, so the same snapshot produces a different
// `reportsSha256` and so a different watermark on that machine. Real GitHub run ids all have the
// same length today, so the practical exposure is small, but the digest is meant to be reproducible.
//
// This test wraps the assertion in it.fails: it passes while the defect exists. It stubs
// localeCompare with two fixed orderings instead of relying on the machine locale, so it behaves the
// same everywhere. Once the sort uses a locale-free comparison (code-unit order) the assertion holds,
// it.fails starts failing, and the fix owner then changes it.fails to it and renames the file.
import { describe, expect, it, vi } from 'vitest';

import { reconcileWindowCoverage } from '../lib/ci-reconcile-window-coverage.mjs';

const sha = (value) => String(value).padStart(40, '0');
const attempt = (runId) => ({
  runId: String(runId),
  attempt: 1,
  headSha: sha(runId),
  conclusion: 'failure',
  eligibility: 'eligible',
  completedAt: '2026-01-01T00:00:00Z',
});
const row = (source) => ({
  identity: { runId: source.runId, attempt: source.attempt, headSha: source.headSha },
  status: 'present',
});

const codeUnit = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const slashLast = (left, right) => codeUnit(left.replaceAll('/', '\uffff'), right.replaceAll('/', '\uffff'));

function watermarkUnder(compare) {
  const attempts = [attempt(10), attempt(100)];
  const reports = [
    { identity: { runId: '9001', attempt: 1, headSha: sha(9001) }, complete: true, inspected: attempts.map(row) },
  ];
  const spy = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (other) {
    return compare(String(this), String(other));
  });
  try {
    return reconcileWindowCoverage({
      inventoryComplete: true,
      reportScanComplete: true,
      attempts,
      expectedReports: reports.map(({ identity }) => identity),
      reports,
      limit: 20,
    }).watermark;
  } finally {
    spy.mockRestore();
  }
}

describe('open defect: locale-dependent watermark digest', () => {
  it.fails('derives the same watermark whichever way the locale collates "/" against digits', () => {
    const plain = watermarkUnder(codeUnit);
    const shifted = watermarkUnder(slashLast);
    expect(plain).not.toBeNull();
    expect(shifted.reportsSha256).toBe(plain.reportsSha256);
  });
});
