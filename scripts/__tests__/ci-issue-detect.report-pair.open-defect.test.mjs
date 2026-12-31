/**
 * PEWORK-1828 (the defect is PEWORK-1277): OPEN DEFECT. `ensure-receipt` keeps what is on disk as the detailed
 * diagnosis when the JSON names the run, attempt and commit and the Markdown has three matching lines. It does not ask
 * what the JSON says it is, or whether the two files were written together and completely. The `it.fails` cases are
 * expected to fail while that is so; drop `.fails` as the repair lands.
 *
 * The generator and the receipt check are the real ones, on real files in a temporary directory. The damaged pairs are
 * made here; no damaged report from a real run is known.
 *
 * One case in ci-issue-detect.test.mjs counts a report holding only the run as detailed. A repair that asks for the
 * whole shape has to change that fixture.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureReportReceipt, generateReport } from '../ci-issue-detect.mjs';
import { makeTempDir, removeDir } from './fixtures/ci-temp-repo.mjs';

const RUN = { id: '123', run_attempt: 2, head_sha: 'a'.repeat(40), conclusion: 'failure' };

let reportDir;
beforeEach(() => {
  reportDir = makeTempDir('ph-ci-pair-');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
  removeDir(reportDir);
});

const jsonPath = () => join(reportDir, 'ci-analysis-123.json');
const markdownPath = () => join(reportDir, 'ci-analysis-123.md');
const pair = () => [readFileSync(jsonPath(), 'utf8'), readFileSync(markdownPath(), 'utf8')];
const check = () => ensureReportReceipt({ runId: RUN.id, headSha: RUN.head_sha, runAttempt: 2, reportDir }).status;

/** A detailed report as the analysis writes one, with a single failed job. */
function report(jobName, extra = {}) {
  generateReport(
    {
      run: RUN,
      nonSuccessJobs: [
        {
          id: 7,
          name: jobName,
          conclusion: 'failure',
          steps: [{ name: 'test', conclusion: 'failure' }],
          failureEvidence: { status: 'collected', matchedLines: 1, excerpt: `${jobName} failed` },
        },
      ],
      push: { rangeStatus: 'verified', headCommit: { sha: RUN.head_sha } },
      bisect: { status: 'skipped', reason: 'no boundary' },
      ...extra,
    },
    jsonPath()
  );
  return pair();
}

describe('what the check keeps, and should go on keeping', () => {
  it('keeps a complete generated report, byte for byte', () => {
    const before = report('unit (1)');
    expect(before[1]).toContain('- **Job ID**: 7');
    expect(check()).toBe('detailed-report-verified');
    expect(pair()).toEqual(before);
  });

  it('keeps a complete report whose history and reproduction are unavailable', () => {
    const before = report('unit (1)', {
      push: { rangeStatus: 'unavailable', rangeError: 'boundary receipt unavailable' },
      bisect: { status: 'unavailable', reason: 'no good revision' },
    });
    expect(check()).toBe('detailed-report-verified');
    expect(pair()).toEqual(before);
  });

  it('writes a fallback when there is no report, and keeps it on the next check', () => {
    expect(check()).toBe('fallback-receipt-verified');
    const written = pair();
    expect(check()).toBe('fallback-receipt-verified');
    expect(pair()).toEqual(written);
  });

  it('replaces a report whose JSON was cut off', () => {
    const [json] = report('unit (1)');
    writeFileSync(jsonPath(), json.slice(0, json.length / 2));
    expect(check()).toBe('fallback-receipt-verified');
  });
});

/** Pairs on disk that are not a detailed diagnosis. */
const DAMAGED = [
  [
    'the JSON says the diagnosis is unavailable',
    () => {
      const [, detailed] = report('unit (1)');
      rmSync(jsonPath());
      rmSync(markdownPath());
      expect(check()).toBe('fallback-receipt-verified'); // the real fallback receipt
      writeFileSync(markdownPath(), detailed);
    },
  ],
  [
    'the two files come from different generations of one attempt',
    () => {
      const [, earlier] = report('unit (1)');
      vi.setSystemTime(new Date('2026-01-01T00:05:00.000Z'));
      report('e2e (2)');
      writeFileSync(markdownPath(), earlier);
    },
  ],
  [
    'the Markdown was cut off after its header',
    () => {
      const [, markdown] = report('unit (1)');
      writeFileSync(markdownPath(), markdown.slice(0, markdown.indexOf('- **Event**')));
    },
  ],
  [
    'the JSON holds only the identity and the Markdown only three lines',
    () => {
      writeFileSync(jsonPath(), JSON.stringify({ analysis: { run: RUN } }));
      writeFileSync(markdownPath(), `- **Run ID**: 123\n- **Run attempt**: 2\n- **Head SHA**: ${RUN.head_sha}\n`);
    },
  ],
];

describe.each(DAMAGED)('a pair where %s', (_, damage) => {
  it('is answered with a status', () => {
    damage();
    expect(['detailed-report-verified', 'fallback-receipt-verified']).toContain(check());
  });

  it.fails('is replaced by a fallback receipt', () => {
    damage();
    expect(check()).toBe('fallback-receipt-verified');
  });
});
