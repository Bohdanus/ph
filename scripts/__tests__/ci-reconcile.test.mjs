import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';

import {
  findBoundaryRolloutSha,
  listWorkflowRuns,
  reconcileCiEvidence,
  reconcilerFromEnvironment,
  renderReconciliationMarkdown,
  RECONCILE_LIMITS,
  selectFailureAttemptWindow,
} from '../ci-reconcile.mjs';
import {
  parseReceiptReport,
  parseReconciliationWindowFixture,
  planReceiptSelection,
  reconcileWindowCoverage,
  RECONCILE_WINDOW_LIMITS,
} from '../lib/ci-reconcile-window-coverage.mjs';

const REPO = 'Bohdanus/ph';
const ROLLOUT = '1'.repeat(40);
const HEAD = 'a'.repeat(40);
const NOW = new Date('2026-12-11T03:00:00.000Z');
const OLD = '2026-12-11T01:00:00.000Z';

function sourceRun(overrides = {}) {
  return {
    id: 10,
    run_attempt: 1,
    event: 'push',
    status: 'completed',
    conclusion: 'failure',
    head_branch: 'main',
    head_repository: { full_name: REPO },
    head_sha: HEAD,
    created_at: OLD,
    updated_at: OLD,
    ...overrides,
  };
}

function observerRun(overrides = {}) {
  return {
    id: 30,
    run_attempt: 1,
    event: 'workflow_run',
    status: 'completed',
    conclusion: 'success',
    workflow_id: 202,
    display_title: 'CI Failure Analysis source 10 attempt 1',
    head_branch: 'main',
    head_repository: { full_name: REPO },
    head_sha: HEAD,
    created_at: OLD,
    updated_at: OLD,
    ...overrides,
  };
}

function artifact(name, runId, overrides = {}) {
  return {
    id: runId + 100,
    name,
    size_in_bytes: 512,
    expired: false,
    workflow_run: { id: runId, head_sha: HEAD, head_branch: 'main' },
    ...overrides,
  };
}

function fixture({ source = sourceRun(), observers = [observerRun()], sourceArtifacts, observerArtifacts } = {}) {
  const calls = [];
  const getJson = (endpoint) => {
    calls.push(endpoint);
    if (endpoint.endsWith('/actions/workflows/ci.yml')) return { id: 101, path: '.github/workflows/ci.yml' };
    if (endpoint.endsWith('/actions/workflows/ci-failure-analysis.yml'))
      return { id: 202, path: '.github/workflows/ci-failure-analysis.yml' };
    if (endpoint.includes('/actions/workflows/101/runs?')) {
      const runs = Array.isArray(source) ? source : [source];
      return { total_count: runs.length, workflow_runs: runs };
    }
    if (endpoint.includes('/actions/workflows/202/runs?'))
      return { total_count: observers.length, workflow_runs: observers };
    if (endpoint.includes('/attempts/')) throw new Error(`Unexpected attempt lookup: ${endpoint}`);
    if (endpoint.includes('/actions/runs/10/artifacts?')) {
      return { total_count: sourceArtifacts?.length ?? 0, artifacts: sourceArtifacts ?? [] };
    }
    if (endpoint.includes('/actions/runs/30/artifacts?')) {
      return { total_count: observerArtifacts?.length ?? 0, artifacts: observerArtifacts ?? [] };
    }
    throw new Error(`Unexpected API request: ${endpoint}`);
  };
  const run = vi.fn(() => ({ status: 0, stdout: ROLLOUT, stderr: '' }));
  return { calls, getJson, run };
}

function boundaryArtifact(overrides = {}) {
  return artifact('ci-push-boundary-10-attempt-1', 10, overrides);
}

function reportArtifact(overrides = {}) {
  return artifact('ci-failure-analysis-10-attempt-1-observer-30-attempt-1', 30, overrides);
}

function run(options = {}) {
  const fx = fixture(options);
  return {
    fx,
    report: reconcileCiEvidence({
      repo: REPO,
      now: NOW,
      rolloutSha: ROLLOUT,
      getJson: fx.getJson,
      ancestorCheck: () => true,
    }),
  };
}

describe('ci evidence reconciliation', () => {
  it('passes only when exact source and trusted observer artifacts match the same run attempt and SHA', () => {
    const { report } = run({
      sourceArtifacts: [boundaryArtifact()],
      observerArtifacts: [reportArtifact()],
    });

    expect(report).toMatchObject({ status: 'pass', complete: true, checkedFailureAttempts: 1 });
    expect(report.issues).toEqual([]);
  });

  it.each(['failure', 'cancelled', 'timed_out'])('checks %s source conclusions', (conclusion) => {
    const { report } = run({ source: sourceRun({ conclusion }) });

    expect(report.checkedFailureAttempts).toBe(1);
    expect(report.status).toBe('findings');
    expect(report.issues.map(({ kind }) => kind)).toContain('source-boundary-missing');
  });

  /** `jobs` answers every exact-attempt job listing; `attempts` answers the earlier-attempt lookups. */
  function withJobs({ source, jobs, attempts = {} }) {
    const fx = fixture({ source, sourceArtifacts: [] });
    return reconcileCiEvidence({
      repo: REPO,
      now: NOW,
      rolloutSha: ROLLOUT,
      ancestorCheck: () => true,
      getJson: (endpoint) => {
        const listed = /\/actions\/runs\/10\/attempts\/(\d+)\/jobs\?/.exec(endpoint);
        if (listed) return jobs(Number(listed[1]));
        const earlier = /\/actions\/runs\/10\/attempts\/(\d+)$/.exec(endpoint);
        return earlier ? attempts[earlier[1]] : fx.getJson(endpoint);
      },
    });
  }
  const noJobs = () => ({ total_count: 0, jobs: [] });

  it('lists a cancelled attempt that never started a job, without asking for its evidence', () => {
    const report = withJobs({ source: sourceRun({ conclusion: 'cancelled' }), jobs: noJobs });

    expect(report).toMatchObject({ status: 'pass', checkedFailureAttempts: 0, issues: [] });
    expect(report.unexecutedAttempts).toEqual([{ runId: '10', attempt: 1, headSha: HEAD }]);
    expect(renderReconciliationMarkdown(report)).toContain(`Run 10, attempt 1: ${HEAD} has no result from it`);
  });

  it('judges each attempt by its own job list', () => {
    const report = withJobs({
      source: sourceRun({ run_attempt: 2, conclusion: 'success' }),
      attempts: { 1: { ...sourceRun({ conclusion: 'cancelled' }), completed_at: OLD } },
      jobs: noJobs,
    });

    expect(report.unexecutedAttempts).toEqual([{ runId: '10', attempt: 1, headSha: HEAD }]);
    expect(report.checkedFailureAttempts).toBe(0);
  });

  it.each([
    ['a started job', () => ({ total_count: 1, jobs: [{}] })],
    ['an incomplete listing', () => ({ total_count: 0 })],
    ['a listing that disagrees with itself', () => ({ total_count: 0, jobs: [{}] })],
    [
      'an unreadable listing',
      () => {
        throw new Error('HTTP 502');
      },
    ],
  ])('keeps a cancellation with %s as a failed attempt', (_label, jobs) => {
    const report = withJobs({ source: sourceRun({ conclusion: 'cancelled' }), jobs });

    expect(report.checkedFailureAttempts).toBe(1);
    expect(report.unexecutedAttempts).toEqual([]);
  });

  it('never treats a failure with an empty job list as unexecuted', () => {
    const report = withJobs({ source: sourceRun(), jobs: noJobs });

    expect(report.checkedFailureAttempts).toBe(1);
  });

  const tipFindings = (source) => {
    const fx = fixture({ source, sourceArtifacts: [boundaryArtifact()], observerArtifacts: [reportArtifact()] });
    const report = reconcileCiEvidence({
      repo: REPO,
      now: NOW,
      rolloutSha: ROLLOUT,
      getJson: fx.getJson,
      ancestorCheck: () => true,
      currentTipSha: HEAD,
    });
    return report.issues.filter(({ kind }) => kind === 'current-tip-unqualified');
  };

  it.each([
    ['is running', { status: 'in_progress', conclusion: null }],
    ['is waiting', { status: 'pending', conclusion: null }],
    ['passed', { conclusion: 'success' }],
    ['failed', {}],
  ])('finds the current tip covered when its run %s', (_label, change) => {
    expect(tipFindings(sourceRun(change))).toEqual([]);
  });

  it.each([
    ['its waiting run was replaced', [sourceRun({ conclusion: 'cancelled' })]],
    ['its run timed out', [sourceRun({ conclusion: 'timed_out' })]],
    ['only an older commit has a passing run', [sourceRun({ head_sha: 'b'.repeat(40), conclusion: 'success' })]],
    ['no run is listed', []],
  ])('reports the current tip unqualified when %s', (_label, source) => {
    expect(tipFindings(source)).toHaveLength(1);
  });

  it('defers checks while the source completion is inside the delivery grace period', () => {
    const { fx, report } = run({ source: sourceRun({ updated_at: '2026-12-11T02:30:00.000Z' }) });

    expect(report.status).toBe('pass');
    expect(report.deferred).toEqual([{ runId: '10', attempt: 1, reason: 'observer-delivery-grace' }]);
    expect(fx.calls.some((endpoint) => endpoint.includes('/artifacts?'))).toBe(false);
  });

  it('uses the completed time instead of a later metadata update for the source grace period', () => {
    const { fx, report } = run({
      source: sourceRun({ completed_at: '2026-12-11T01:00:00.000Z', updated_at: '2026-12-11T02:45:00.000Z' }),
    });

    expect(report.deferred).toEqual([]);
    expect(fx.calls.some((endpoint) => endpoint.includes('/actions/runs/10/artifacts?'))).toBe(true);
  });

  it('does not inspect runs before the trusted boundary rollout', () => {
    const fx = fixture({ sourceArtifacts: [] });
    const report = reconcileCiEvidence({
      repo: REPO,
      now: NOW,
      rolloutSha: ROLLOUT,
      getJson: fx.getJson,
      ancestorCheck: () => false,
    });

    expect(report).toMatchObject({ status: 'pass', skippedPreRolloutRuns: 1, checkedFailureAttempts: 0 });
    expect(fx.calls.some((endpoint) => endpoint.includes('/artifacts?'))).toBe(false);
  });

  it('checks a failed earlier attempt after a later rerun succeeds', () => {
    const fx = fixture({
      source: sourceRun({ run_attempt: 2, conclusion: 'success' }),
      observers: [observerRun({ display_title: 'CI Failure Analysis source 10 attempt 1' })],
      sourceArtifacts: [],
    });
    fx.getJson = (endpoint) => {
      fx.calls.push(endpoint);
      if (endpoint.endsWith('/actions/workflows/ci.yml')) return { id: 101, path: '.github/workflows/ci.yml' };
      if (endpoint.endsWith('/actions/workflows/ci-failure-analysis.yml'))
        return { id: 202, path: '.github/workflows/ci-failure-analysis.yml' };
      if (endpoint.includes('/actions/workflows/101/runs?'))
        return { total_count: 1, workflow_runs: [sourceRun({ run_attempt: 2, conclusion: 'success' })] };
      if (endpoint.includes('/actions/workflows/202/runs?')) return { total_count: 1, workflow_runs: [observerRun()] };
      if (endpoint.endsWith('/actions/runs/10/attempts/1')) {
        return {
          ...sourceRun(),
          run_attempt: 1,
          completed_at: OLD,
        };
      }
      if (endpoint.includes('/actions/runs/10/artifacts?')) return { total_count: 0, artifacts: [] };
      if (endpoint.includes('/actions/runs/30/artifacts?')) return { total_count: 0, artifacts: [] };
      throw new Error(`Unexpected API request: ${endpoint}`);
    };
    const report = reconcileCiEvidence({
      repo: REPO,
      now: NOW,
      rolloutSha: ROLLOUT,
      getJson: fx.getJson,
      ancestorCheck: () => true,
    });

    expect(report.checkedFailureAttempts).toBe(1);
    expect(report.issues.map(({ kind }) => kind)).toContain('analysis-artifact-missing');
    expect(fx.calls).toContain('/repos/Bohdanus/ph/actions/runs/10/attempts/1');
  });

  it('does not accept an observer with the wrong trusted workflow identity', () => {
    const { report } = run({
      observers: [observerRun({ workflow_id: 999 })],
      sourceArtifacts: [boundaryArtifact()],
    });

    expect(report.issues.map(({ kind }) => kind)).toContain('analysis-run-missing');
  });

  it('reports an expired exact boundary receipt separately from an absent receipt', () => {
    const { report } = run({
      sourceArtifacts: [boundaryArtifact({ expired: true })],
      observerArtifacts: [reportArtifact()],
    });

    expect(report.issues.map(({ kind }) => kind)).toContain('source-boundary-expired');
  });

  it('fails visibly when the source run scan reaches its configured bound', () => {
    const fx = fixture();
    fx.getJson = (endpoint) => {
      fx.calls.push(endpoint);
      if (endpoint.endsWith('/actions/workflows/ci.yml')) return { id: 101, path: '.github/workflows/ci.yml' };
      if (endpoint.endsWith('/actions/workflows/ci-failure-analysis.yml'))
        return { id: 202, path: '.github/workflows/ci-failure-analysis.yml' };
      if (endpoint.includes('/actions/workflows/101/runs?')) return { total_count: 2, workflow_runs: [sourceRun()] };
      if (endpoint.includes('/actions/workflows/202/runs?')) return { total_count: 0, workflow_runs: [] };
      if (endpoint.includes('/actions/runs/10/artifacts?')) return { total_count: 0, artifacts: [] };
      throw new Error(`Unexpected API request: ${endpoint}`);
    };
    const report = reconcileCiEvidence({
      repo: REPO,
      now: NOW,
      rolloutSha: ROLLOUT,
      getJson: fx.getJson,
      ancestorCheck: () => true,
      limits: {
        sourceRuns: 1,
        apiPages: 1,
        priorAttempts: 100,
        failureAttempts: 20,
        observerAttempts: 20,
        lookbackDays: 28,
        graceMinutes: 60,
        stuckObserverMinutes: 180,
      },
    });

    expect(report.status).toBe('incomplete');
    expect(report.issues.map(({ kind }) => kind)).toContain('source-run-scan-truncated');
  });

  it('does not label an observer artifact missing when its retry history exceeded the scan cap', () => {
    const fx = fixture({ observers: [observerRun({ run_attempt: RECONCILE_LIMITS.observerAttempts + 1 })] });
    const report = reconcileCiEvidence({
      repo: REPO,
      now: NOW,
      rolloutSha: ROLLOUT,
      getJson: fx.getJson,
      ancestorCheck: () => true,
    });
    const kinds = report.issues.map(({ kind }) => kind);

    expect(report.status).toBe('incomplete');
    expect(kinds).toContain('observer-attempt-cap');
    expect(kinds).not.toContain('analysis-artifact-missing');
  });

  it('fails closed and records a bounded redacted error when an API call is unavailable', () => {
    const report = reconcileCiEvidence({
      repo: REPO,
      now: NOW,
      rolloutSha: ROLLOUT,
      getJson: () => {
        throw new Error('HTTP 503 token=secret-value');
      },
    });

    expect(report.status).toBe('error');
    expect(report.error).toContain('HTTP 503');
    expect(report.error).not.toContain('secret-value');
  });

  it('prints only bounded structured finding details in the Markdown report', () => {
    const { report } = run({ sourceArtifacts: [] });
    const markdown = renderReconciliationMarkdown(report);

    expect(markdown).toContain('source-boundary-missing');
    expect(markdown).toContain('run 10, attempt 1');
    expect(markdown).not.toContain('archive_download_url');
  });
});

const coverageSha = (value) => String(value).padStart(40, '0');
const coverageAttempt = (runId, overrides = {}) => ({
  runId: String(runId),
  attempt: 1,
  headSha: coverageSha(runId),
  conclusion: 'failure',
  eligibility: 'eligible',
  completedAt: new Date(Date.parse('2026-01-01T00:00:00.000Z') + Number(runId) * 60_000).toISOString(),
  ...overrides,
});
const reportIdentity = (runId, overrides = {}) => ({
  runId: String(runId),
  attempt: 1,
  headSha: String(runId).padStart(40, 'b'),
  ...overrides,
});
const inspected = (attempt, status = 'present', overrides = {}) => ({
  identity: { runId: attempt.runId, attempt: attempt.attempt, headSha: attempt.headSha },
  status,
  ...overrides,
});
const coverageReport = (runId, rows = [], overrides = {}) => ({
  identity: reportIdentity(runId),
  complete: true,
  inspected: rows,
  ...overrides,
});
const coverageInput = (attempts, reports, overrides = {}) => ({
  inventoryComplete: true,
  reportScanComplete: true,
  attempts,
  expectedReports: reports.map(({ identity: reportId }) => reportId),
  reports,
  limit: 20,
  ...overrides,
});

describe('artifact inventory integrity (PEWORK-1266)', () => {
  /**
   * Runs the reconciliation with an artifact endpoint that answers per requested name. `sourceFor` and `observerFor`
   * return the entries for a name, or `{ response }` to hand back a whole raw response (for a wrong total_count, a
   * missing one, a non-object entry...).
   */
  function inventoryRun({
    sourceFor = () => [boundaryArtifact()],
    observerFor = () => [reportArtifact()],
    observer,
    observers = [observer ?? observerRun()],
  } = {}) {
    const fx = fixture({ observers });
    const getJson = (endpoint) => {
      if (!endpoint.includes('/artifacts?')) return fx.getJson(endpoint);
      const name = new URL(endpoint, 'https://api.example.test').searchParams.get('name');
      const raw = endpoint.includes('/actions/runs/10/') ? sourceFor(name) : observerFor(name);
      if (!Array.isArray(raw)) return raw.response;
      return { total_count: raw.length, artifacts: raw };
    };
    return reconcileCiEvidence({ repo: REPO, now: NOW, rolloutSha: ROLLOUT, getJson, ancestorCheck: () => true });
  }

  const kinds = (report) => report.issues.map((issue) => issue.kind);

  it('passes on a unique valid source and observer artifact (the helper itself is faithful)', () => {
    const report = inventoryRun();

    expect(report.status).toBe('pass');
    expect(report.issues).toEqual([]);
  });

  it('keeps an empty inventory a MISSING receipt and an expired one EXPIRED, not an inventory failure', () => {
    expect(kinds(inventoryRun({ sourceFor: () => [] }))).toContain('source-boundary-missing');
    expect(kinds(inventoryRun({ sourceFor: () => [boundaryArtifact({ expired: true })] }))).toContain(
      'source-boundary-expired'
    );
    expect(inventoryRun({ sourceFor: () => [] }).status).toBe('findings');
  });

  it('keeps a single same-name artifact for the wrong SHA an identity mismatch', () => {
    const report = inventoryRun({
      sourceFor: () => [boundaryArtifact({ workflow_run: { id: 10, head_sha: 'f'.repeat(40), head_branch: 'main' } })],
    });

    expect(kinds(report)).toContain('source-boundary-identity-mismatch');
  });

  it.each([
    ['both exact and valid', [boundaryArtifact({ id: 201 }), boundaryArtifact({ id: 202 })]],
    [
      'one valid and one for the wrong SHA',
      [
        boundaryArtifact({ id: 201 }),
        boundaryArtifact({ id: 202, workflow_run: { id: 10, head_sha: 'f'.repeat(40), head_branch: 'main' } }),
      ],
    ],
    ['one valid and one expired', [boundaryArtifact({ id: 201 }), boundaryArtifact({ id: 202, expired: true })]],
  ])('reports two exact-name source artifacts (%s) as ambiguous, never as present or missing', (_label, entries) => {
    const report = inventoryRun({ sourceFor: () => entries });

    expect(kinds(report)).toContain('source-boundary-ambiguous');
    expect(kinds(report)).not.toContain('source-boundary-missing');
    expect(report.status).toBe('incomplete');
    expect(report.complete).toBe(false);
  });

  it.each([
    ['a total larger than the entries returned (truncated)', { total_count: 2, artifacts: [boundaryArtifact()] }],
    ['a total smaller than the entries returned', { total_count: 0, artifacts: [boundaryArtifact()] }],
    ['no total_count', { artifacts: [boundaryArtifact()] }],
    ['a fractional total_count', { total_count: 1.5, artifacts: [boundaryArtifact()] }],
    ['a string total_count', { total_count: '1', artifacts: [boundaryArtifact()] }],
    ['a negative total_count', { total_count: -1, artifacts: [boundaryArtifact()] }],
  ])('treats %s as an incomplete source inventory even though one entry looks valid', (_label, response) => {
    const report = inventoryRun({ sourceFor: () => ({ response }) });

    expect(kinds(report)).toContain('source-boundary-incomplete');
    expect(kinds(report)).not.toContain('source-boundary-missing');
    expect(report.status).toBe('incomplete');
  });

  it.each([
    ['an exact entry with no id', boundaryArtifact({ id: undefined })],
    ['an exact entry with id 0', boundaryArtifact({ id: 0 })],
    ['an exact entry with a string id', boundaryArtifact({ id: '201' })],
    ['an exact entry with a fractional id', boundaryArtifact({ id: 1.5 })],
    ['a null entry', null],
    ['an array entry', []],
  ])('treats %s as a malformed source inventory', (_label, entry) => {
    const report = inventoryRun({ sourceFor: () => [entry] });

    expect(kinds(report)).toContain('source-boundary-incomplete');
    expect(report.status).toBe('incomplete');
  });

  it('names the reason an untrusted source inventory was refused', () => {
    const detail = (response) =>
      inventoryRun({ sourceFor: () => ({ response }) }).issues.find(
        (issue) => issue.kind === 'source-boundary-incomplete'
      ).detail;

    expect(detail({ total_count: 2, artifacts: [boundaryArtifact()] })).toContain('artifact-list-truncated');
    expect(detail({ total_count: 0, artifacts: [boundaryArtifact()] })).toContain('artifact-list-inconsistent');
    expect(detail({ artifacts: [boundaryArtifact()] })).toContain('artifact-list-malformed');
  });

  it('treats two exact-name entries that share one id as malformed rather than as a duplicate pair', () => {
    const report = inventoryRun({ sourceFor: () => [boundaryArtifact({ id: 201 }), boundaryArtifact({ id: 201 })] });

    expect(kinds(report)).toContain('source-boundary-incomplete');
    expect(kinds(report)).not.toContain('source-boundary-ambiguous');
  });

  it('still throws, fail-closed with an error status, when the response has no artifact list at all', () => {
    const report = inventoryRun({ sourceFor: () => ({ response: { total_count: 1 } }) });

    expect(report.status).toBe('error');
    expect(report.error).toContain('incomplete artifact list');
  });

  it('does not let an inventory failure become an analysis-artifact-missing finding for the observer', () => {
    const observerEntries = [reportArtifact({ id: 301 }), reportArtifact({ id: 302 })];
    const report = inventoryRun({ observerFor: () => observerEntries });

    expect(kinds(report)).toContain('observer-artifact-ambiguous');
    expect(kinds(report)).not.toContain('analysis-artifact-missing');
    expect(report.status).toBe('incomplete');
    const issue = report.issues.find((entry) => entry.kind === 'observer-artifact-ambiguous');
    expect(issue.detail).toContain('more than one artifact');
    expect(issue.detail).not.toContain('retry scan limit');
  });

  it.each([
    ['truncated', { total_count: 3, artifacts: [reportArtifact()] }, 'observer-artifact-list-truncated'],
    ['inconsistent', { total_count: 0, artifacts: [reportArtifact()] }, 'observer-artifact-list-inconsistent'],
    ['malformed', { artifacts: [reportArtifact()] }, 'observer-artifact-list-malformed'],
  ])('reports a %s observer inventory with its own reason', (_label, response, reason) => {
    const report = inventoryRun({ observerFor: () => ({ response }) });

    expect(kinds(report)).toContain(reason);
    expect(kinds(report)).not.toContain('analysis-artifact-missing');
    expect(report.status).toBe('incomplete');
    expect(report.issues.find((entry) => entry.kind === reason).detail).toContain(reason.replace('observer-', ''));
  });

  it.each([
    ['an empty object', [{}]],
    ['a row with an id and no name', [{ id: 900 }]],
    ['a row with an empty name', [{ id: 900, name: '' }]],
    ['an unrelated row with no id', [{ name: 'unrelated' }]],
    ['a valid exact row beside an empty object', [boundaryArtifact(), {}]],
    ['a valid exact row beside an unrelated null name', [boundaryArtifact(), { id: 900, name: null }]],
    ['a valid exact row beside an unrelated numeric name', [boundaryArtifact(), { id: 900, name: 42 }]],
    ['a valid exact row beside an unrelated object name', [boundaryArtifact(), { id: 900, name: {} }]],
  ])('treats %s as a malformed source inventory, never as an absent or present receipt', (_label, entries) => {
    const report = inventoryRun({ sourceFor: () => entries });

    expect(kinds(report)).toContain('source-boundary-incomplete');
    expect(kinds(report)).not.toContain('source-boundary-missing');
    expect(report.status).toBe('incomplete');
  });

  it('keeps a well-formed unrelated-only inventory a MISSING receipt', () => {
    const report = inventoryRun({ sourceFor: () => [artifact('unrelated', 10)] });

    expect(kinds(report)).toContain('source-boundary-missing');
    expect(report.status).toBe('findings');
  });

  it('reports an id shared by the exact artifact and another name as ambiguous', () => {
    const report = inventoryRun({
      sourceFor: () => [boundaryArtifact({ id: 201 }), artifact('unrelated', 10, { id: 201 })],
    });

    expect(kinds(report)).toContain('source-boundary-ambiguous');
    expect(report.status).toBe('incomplete');
  });

  it.each([
    ['another run', { id: 11, head_sha: HEAD, head_branch: 'main' }],
    ['another SHA', { id: 10, head_sha: 'f'.repeat(40), head_branch: 'main' }],
    ['another branch', { id: 10, head_sha: HEAD, head_branch: 'other' }],
  ])('reports an expired row for %s as an identity mismatch, not expired', (_label, workflowRun) => {
    const report = inventoryRun({
      sourceFor: () => [boundaryArtifact({ expired: true, workflow_run: workflowRun })],
    });

    expect(kinds(report)).toContain('source-boundary-identity-mismatch');
    expect(kinds(report)).not.toContain('source-boundary-expired');
  });

  it.each([
    ['no expired flag', { expired: undefined }],
    ['a string expired flag', { expired: 'false' }],
    ['no size', { size_in_bytes: undefined }],
    ['a string size', { size_in_bytes: '512' }],
    ['a negative size', { size_in_bytes: -1 }],
    ['a fractional size', { size_in_bytes: 1.5 }],
    ['an expired flag and no size', { expired: true, size_in_bytes: undefined }],
  ])('treats a matching identity with %s as incomplete, not missing or expired', (_label, overrides) => {
    const report = inventoryRun({ sourceFor: () => [boundaryArtifact(overrides)] });

    expect(kinds(report)).toContain('source-boundary-incomplete');
    expect(kinds(report)).not.toContain('source-boundary-missing');
    expect(kinds(report)).not.toContain('source-boundary-expired');
    expect(report.status).toBe('incomplete');
  });

  it('names malformed metadata when a matching row has no expired flag', () => {
    const report = inventoryRun({ sourceFor: () => [boundaryArtifact({ expired: undefined })] });

    expect(report.issues.find((entry) => entry.kind === 'source-boundary-incomplete').detail).toContain(
      'artifact-metadata-malformed'
    );
  });

  it('matches artifact head SHAs without regard to letter case', () => {
    const upper = (runId) => ({ workflow_run: { id: runId, head_sha: HEAD.toUpperCase(), head_branch: 'main' } });
    const report = inventoryRun({
      sourceFor: () => [boundaryArtifact(upper(10))],
      observerFor: () => [reportArtifact(upper(30))],
    });

    expect(report.status).toBe('pass');
    expect(report.issues).toEqual([]);
  });

  describe('an exact-name observer artifact that cannot be used (PEWORK-1467)', () => {
    const observerRow = (overrides) => inventoryRun({ observerFor: () => [reportArtifact(overrides)] });
    const elsewhere = (overrides) => ({ workflow_run: { id: 30, head_sha: HEAD, head_branch: 'main', ...overrides } });
    const identity = 'observer-artifact-identity-mismatch';
    const metadata = 'observer-artifact-metadata-malformed';

    it.each([
      ['another run', elsewhere({ id: 31 }), identity],
      ['another SHA', elsewhere({ head_sha: 'f'.repeat(40) }), identity],
      ['another branch', elsewhere({ head_branch: 'other' }), identity],
      ['no workflow run', { workflow_run: undefined }, identity],
      ['an expired row for another SHA', { expired: true, ...elsewhere({ head_sha: 'f'.repeat(40) }) }, identity],
      ['no expired flag', { expired: undefined }, metadata],
      ['a null expired flag', { expired: null }, metadata],
      ['a string expired flag', { expired: 'false' }, metadata],
      ['no size', { size_in_bytes: undefined }, metadata],
      ['a string size', { size_in_bytes: '512' }, metadata],
      ['a negative size', { size_in_bytes: -1 }, metadata],
      ['a fractional size', { size_in_bytes: 1.5 }, metadata],
      ['an expired flag and no size', { expired: true, size_in_bytes: undefined }, metadata],
    ])('is incomplete, not missing, for %s', (_label, overrides, reason) => {
      const report = observerRow(overrides);

      expect(kinds(report)).toEqual([reason]);
      expect(report.issues[0].detail).toContain(reason);
      expect(report).toMatchObject({ status: 'incomplete', complete: false });
      expect(report.attemptReceipts.inspected[0]).toMatchObject({ status: 'incomplete', observer: null });
    });

    it.each([
      ['a truly expired row', [reportArtifact({ expired: true })]],
      ['a well-formed zero-byte row', [reportArtifact({ size_in_bytes: 0 })]],
      ['only an unrelated row', [artifact('unrelated', 30)]],
    ])('stays plainly missing for %s', (_label, entries) => {
      const report = inventoryRun({ observerFor: () => entries });

      expect(kinds(report)).toEqual(['analysis-artifact-missing']);
      expect(report.status).toBe('findings');
    });

    it.each([
      ['earlier', 1],
      ['later', 2],
    ])('lets a usable %s attempt win over an unusable one', (_label, usable) => {
      const report = inventoryRun({
        observer: observerRun({ run_attempt: 2 }),
        observerFor: (name) => [
          reportArtifact({ name, ...(name.endsWith(`-attempt-${usable}`) ? {} : { expired: null }) }),
        ],
      });

      expect(report.status).toBe('pass');
      expect(report.issues).toEqual([]);
    });
  });

  it('keeps a well-formed zero-byte exact artifact a MISSING receipt', () => {
    const report = inventoryRun({ sourceFor: () => [boundaryArtifact({ size_in_bytes: 0 })] });

    expect(kinds(report)).toContain('source-boundary-missing');
    expect(report.status).toBe('findings');
  });

  describe('across observer retry attempts', () => {
    const attemptName = (n) => `ci-failure-analysis-10-attempt-1-observer-30-attempt-${n}`;
    const twoAttempts = () => observerRun({ run_attempt: 2 });
    const validFor = (n) => reportArtifact({ name: attemptName(n), id: 400 + n });
    const duplicateFor = (n) => [validFor(n), { ...validFor(n), id: 500 + n }];

    it('keeps an exact usable earlier attempt valid when a later attempt is known absent', () => {
      const report = inventoryRun({
        observer: twoAttempts(),
        observerFor: (name) => (name === attemptName(1) ? [validFor(1)] : []),
      });

      expect(report.status).toBe('pass');
    });

    it('keeps an exact usable earlier attempt valid when a later attempt is ambiguous', () => {
      const report = inventoryRun({
        observer: twoAttempts(),
        observerFor: (name) => (name === attemptName(1) ? [validFor(1)] : duplicateFor(2)),
      });

      expect(report.status).toBe('pass');
      expect(report.issues).toEqual([]);
    });

    it('accepts a later usable attempt when an earlier one is ambiguous', () => {
      const report = inventoryRun({
        observer: twoAttempts(),
        observerFor: (name) => (name === attemptName(1) ? duplicateFor(1) : [validFor(2)]),
      });

      expect(report.status).toBe('pass');
    });

    it('records an ambiguous attempt as incomplete, not missing, when the other attempt is merely absent', () => {
      const report = inventoryRun({
        observer: twoAttempts(),
        observerFor: (name) => (name === attemptName(1) ? duplicateFor(1) : []),
      });

      expect(kinds(report)).toContain('observer-artifact-ambiguous');
      expect(kinds(report)).not.toContain('analysis-artifact-missing');
      expect(report.status).toBe('incomplete');
    });

    it('adds no plain missing finding for one observer while another observer inventory could not be read', () => {
      const report = inventoryRun({
        observers: [observerRun(), observerRun({ id: 31 })],
        observerFor: (name) =>
          name.includes('-observer-30-') ? { response: { total_count: 3, artifacts: [reportArtifact()] } } : [],
      });

      expect(kinds(report)).toContain('observer-artifact-list-truncated');
      expect(kinds(report)).not.toContain('analysis-artifact-missing');
      expect(report.status).toBe('incomplete');
    });

    it('still reports a plainly absent report on every attempt as missing', () => {
      const report = inventoryRun({ observer: twoAttempts(), observerFor: () => [] });

      expect(kinds(report)).toContain('analysis-artifact-missing');
      expect(report.status).toBe('findings');
    });
  });
});

describe('offline reconciliation window coverage proof', () => {
  it('covers forty exact attempts from two complete disjoint twenty-attempt reports', () => {
    const attempts = Array.from({ length: 40 }, (_, index) => coverageAttempt(index + 100));
    const firstWindow = selectFailureAttemptWindow(attempts, { nowMs: 0, limit: 20 });
    const secondWindow = selectFailureAttemptWindow(attempts, { nowMs: 30 * 60_000, limit: 20 });
    expect(firstWindow.offset).toBe(0);
    expect(secondWindow.offset).toBe(20);
    const first = coverageReport(
      9001,
      firstWindow.attempts.map((attempt) => inspected(attempt))
    );
    const second = coverageReport(
      9002,
      secondWindow.attempts.map((attempt) => inspected(attempt))
    );

    const result = reconcileWindowCoverage(coverageInput(attempts, [first, second]));

    expect(result).toMatchObject({ complete: true, coverageComplete: true, uncoveredCount: 0, nextUncovered: [] });
    expect(result.watermark).toMatchObject({ version: 1, eligibleAttempts: 40, coveredAttempts: 40 });
    expect(result.dispositions).toHaveLength(40);
  });

  it('does not count a skipped slot or a repeated window as new coverage', () => {
    const attempts = Array.from({ length: 40 }, (_, index) => coverageAttempt(index + 100));
    // The existing N=40 selector repeats slot 0's half at slot 2; slot 1 was skipped.
    const slot0 = selectFailureAttemptWindow(attempts, { nowMs: 0, limit: 20 });
    const slot2 = selectFailureAttemptWindow(attempts, { nowMs: 60 * 60_000, limit: 20 });
    expect(slot0.offset).toBe(0);
    expect(slot2.offset).toBe(0);
    const slot0Receipts = slot0.attempts.map((attempt) => inspected(attempt));
    const slot2Receipts = slot2.attempts.map((attempt) => inspected(attempt));
    const result = reconcileWindowCoverage(
      coverageInput(attempts, [coverageReport(9010, slot0Receipts), coverageReport(9012, slot2Receipts)])
    );

    expect(result.complete).toBe(true);
    expect(result.coverageComplete).toBe(false);
    expect(result.uncoveredCount).toBe(20);
    expect(result.nextUncovered).toHaveLength(20);
    expect(result.watermark).toBeNull();
  });

  it('fails closed when an expected report for a reconciliation window is missing', () => {
    const attempt = coverageAttempt(100);
    const first = coverageReport(9020, [inspected(attempt)]);
    const missingIdentity = reportIdentity(9021);
    const result = reconcileWindowCoverage(
      coverageInput([attempt], [first], { expectedReports: [first.identity, missingIdentity] })
    );

    expect(result).toMatchObject({ complete: false, nextUncovered: null, watermark: null });
    expect(result.findings[0]).toMatchObject({ kind: 'expected-report-missing', identity: missingIdentity });
  });

  it('keeps new older, newer, and rerun attempts uncovered by run id and attempt, not list position', () => {
    const covered = [coverageAttempt(100), coverageAttempt(101)];
    const newerRerun = coverageAttempt(100, { attempt: 2 });
    const inventory = [coverageAttempt(102), ...covered, newerRerun, coverageAttempt(99)];
    const report = coverageReport(
      9030,
      covered.map((attempt) => inspected(attempt))
    );
    const result = reconcileWindowCoverage(coverageInput(inventory, [report], { limit: 4 }));

    expect(result.nextUncovered.map(({ identity: id }) => `${id.runId}/${id.attempt}`)).toEqual([
      '99/1',
      '100/2',
      '102/1',
    ]);
    expect(result.watermark).toBeNull();
  });

  it('deduplicates byte-equivalent attempt and report receipts without double-counting', () => {
    const attempt = coverageAttempt(100);
    const report = coverageReport(9040, [inspected(attempt)]);
    const result = reconcileWindowCoverage(coverageInput([attempt, { ...attempt }], [report, structuredClone(report)]));

    expect(result).toMatchObject({ complete: true, coverageComplete: true, uncoveredCount: 0 });
    expect(result.dispositions).toHaveLength(1);
    expect(result.findings.map(({ kind }) => kind)).toContain('duplicate-identical-attempt-ignored');
    expect(result.findings.map(({ kind }) => kind)).toContain('duplicate-identical-report-ignored');
  });

  it('produces the same watermark when equivalent complete snapshots arrive in a different order', () => {
    const attempts = [coverageAttempt(100), coverageAttempt(101)];
    const reportId = reportIdentity(9045);
    const forward = coverageReport(
      9045,
      attempts.map((attempt) => inspected(attempt))
    );
    const reversed = {
      identity: reportId,
      complete: true,
      inspected: [...attempts].reverse().map((attempt) => inspected(attempt)),
    };
    const first = reconcileWindowCoverage(coverageInput(attempts, [forward]));
    const second = reconcileWindowCoverage(coverageInput([...attempts].reverse(), [reversed]));

    expect(first.coverageComplete).toBe(true);
    expect(second.coverageComplete).toBe(true);
    expect(second.watermark).toEqual(first.watermark);
  });

  it('binds each watermark digest to its normalized inventory or report snapshot', () => {
    const attempt = coverageAttempt(100);
    const report = coverageReport(9046, [inspected(attempt)]);
    const baseline = reconcileWindowCoverage(coverageInput([attempt], [report]));
    const changedAttempt = coverageAttempt(100, { completedAt: '2026-01-03T00:00:00.000Z' });
    const changedInventory = reconcileWindowCoverage(coverageInput([changedAttempt], [report]));
    const changedReport = coverageReport(9046, [inspected(attempt), inspected(coverageAttempt(99))]);
    const changedReports = reconcileWindowCoverage(coverageInput([attempt], [changedReport]));

    expect(baseline).toMatchObject({
      coverageComplete: true,
      watermark: { eligibleAttempts: 1, coveredAttempts: 1 },
    });
    expect(changedInventory).toMatchObject({
      coverageComplete: true,
      watermark: { eligibleAttempts: 1, coveredAttempts: 1 },
    });
    expect(changedReports).toMatchObject({
      coverageComplete: true,
      watermark: { eligibleAttempts: 1, coveredAttempts: 1 },
    });
    expect(changedInventory.watermark.inventorySha256).not.toBe(baseline.watermark.inventorySha256);
    expect(changedInventory.watermark.reportsSha256).toBe(baseline.watermark.reportsSha256);
    expect(changedReports.watermark.inventorySha256).toBe(baseline.watermark.inventorySha256);
    expect(changedReports.watermark.reportsSha256).not.toBe(baseline.watermark.reportsSha256);
  });

  it('rejects conflicting SHA snapshots for the same source run and attempt', () => {
    const original = coverageAttempt(100);
    const changed = coverageAttempt(100, { headSha: 'f'.repeat(40) });
    const report = coverageReport(9050, [inspected(original)]);
    const result = reconcileWindowCoverage(coverageInput([original, changed], [report]));

    expect(result).toMatchObject({ complete: false, nextUncovered: null, watermark: null });
    expect(result.findings[0].kind).toBe('inconsistent-inventory-snapshot');
  });

  it('rejects non-canonical run IDs before they can produce an order-dependent watermark', () => {
    const invalidAttempt = reconcileWindowCoverage(coverageInput([coverageAttempt(100, { runId: '0100' })], []));
    const newlineAttemptId = reconcileWindowCoverage(coverageInput([coverageAttempt(100, { runId: '100\n' })], []));
    const overlongAttemptId = reconcileWindowCoverage(
      coverageInput([coverageAttempt(100, { runId: '1'.repeat(21) })], [])
    );
    const overlongSha = reconcileWindowCoverage(coverageInput([coverageAttempt(100, { headSha: 'a'.repeat(65) })], []));
    const invalidReport = reconcileWindowCoverage(
      coverageInput([], [], { expectedReports: [reportIdentity(9000, { runId: '09000' })] })
    );

    expect(invalidAttempt).toMatchObject({ complete: false, nextUncovered: null, watermark: null });
    expect(invalidAttempt.findings[0].kind).toBe('attempt-identity-or-status-invalid');
    expect(newlineAttemptId.findings[0].kind).toBe('attempt-identity-or-status-invalid');
    expect(overlongAttemptId.findings[0].kind).toBe('attempt-identity-or-status-invalid');
    expect(overlongSha.findings[0].kind).toBe('attempt-identity-or-status-invalid');
    expect(invalidReport).toMatchObject({ complete: false, nextUncovered: null, watermark: null });
    expect(invalidReport.findings[0].kind).toBe('report-identity-invalid');
  });

  it('accepts canonical UTC completion times with and without milliseconds', () => {
    const wholeSecond = coverageAttempt(100, { completedAt: '2026-01-02T03:04:05Z' });
    const fractional = coverageAttempt(101, { completedAt: '2026-01-02T03:04:05.123Z' });
    const report = coverageReport(9077, [inspected(wholeSecond), inspected(fractional)]);
    const result = reconcileWindowCoverage(coverageInput([wholeSecond, fractional], [report]));

    expect(result).toMatchObject({
      complete: true,
      coverageComplete: true,
      watermark: { eligibleAttempts: 2, coveredAttempts: 2 },
    });
    expect(result.watermark.inventorySha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it.each([
    ['calendar rollover', '2026-02-30T00:00:00.000Z'],
    ['non-padded date', '2026-1-2T03:04:05Z'],
    ['timezone omitted', '2026-01-02T03:04:05'],
    ['offset instead of UTC Z', '2026-01-02T03:04:05.000+00:00'],
    ['fraction has non-canonical precision', '2026-01-02T03:04:05.1Z'],
    ['hour rollover', '2026-01-02T24:00:00.000Z'],
    ['trailing line break', '2026-01-02T03:04:05.000Z\n'],
  ])('rejects completion timestamps with %s before they affect ordering or watermarking', (_label, completedAt) => {
    const attempt = coverageAttempt(100, { completedAt });
    const report = coverageReport(9078, [inspected(attempt)]);
    const result = reconcileWindowCoverage(coverageInput([attempt], [report]));

    expect(result).toMatchObject({
      complete: false,
      coverageComplete: false,
      nextUncovered: null,
      watermark: null,
    });
    expect(result.findings[0].kind).toBe('attempt-identity-or-status-invalid');
  });

  it('bounds direct object timestamps before parsing or producing coverage', () => {
    const validOversizedTimestamp = '2026-01-01T00:00:00.' + '0'.repeat(RECONCILE_WINDOW_LIMITS.completedAtChars) + 'Z';
    expect(Number.isFinite(Date.parse(validOversizedTimestamp))).toBe(true);
    const oversizedTimestamp = coverageAttempt(100, {
      completedAt: validOversizedTimestamp,
    });
    const parseSpy = vi.spyOn(Date, 'parse');
    let defaultLimitResult;
    try {
      defaultLimitResult = reconcileWindowCoverage(coverageInput([oversizedTimestamp], []));
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
    const loweredLimitResult = reconcileWindowCoverage(coverageInput([coverageAttempt(100)], []), {
      limits: { ...RECONCILE_WINDOW_LIMITS, completedAtChars: 10 },
    });

    expect(defaultLimitResult).toMatchObject({ complete: false, nextUncovered: null, watermark: null });
    expect(defaultLimitResult.findings[0].kind).toBe('attempt-identity-or-status-invalid');
    expect(loweredLimitResult).toMatchObject({ complete: false, nextUncovered: null, watermark: null });
    expect(loweredLimitResult.findings[0].kind).toBe('attempt-identity-or-status-invalid');
  });

  it('bounds direct object status strings before enum checks', () => {
    const attempt = coverageAttempt(100);
    const report = coverageReport(9076, [inspected(attempt)]);
    const conclusionResult = reconcileWindowCoverage(coverageInput([attempt], []), {
      limits: { ...RECONCILE_WINDOW_LIMITS, conclusionChars: 6 },
    });
    const eligibilityResult = reconcileWindowCoverage(coverageInput([attempt], []), {
      limits: { ...RECONCILE_WINDOW_LIMITS, eligibilityChars: 7 },
    });
    const receiptStatusResult = reconcileWindowCoverage(coverageInput([attempt], [report]), {
      limits: { ...RECONCILE_WINDOW_LIMITS, receiptStatusChars: 6 },
    });

    expect(conclusionResult.findings[0].kind).toBe('attempt-identity-or-status-invalid');
    expect(eligibilityResult.findings[0].kind).toBe('attempt-identity-or-status-invalid');
    expect(receiptStatusResult.findings[0].kind).toBe('receipt-shape-invalid');
    expect(conclusionResult.watermark).toBeNull();
    expect(eligibilityResult.watermark).toBeNull();
    expect(receiptStatusResult.watermark).toBeNull();
  });

  it.each(['failure', 'cancelled', 'timed_out'])(
    'accepts supported %s source conclusions at the default limit',
    (conclusion) => {
      const attempt = coverageAttempt(100, { conclusion });
      const report = coverageReport(9077, [inspected(attempt)]);
      const result = reconcileWindowCoverage(coverageInput([attempt], [report]));

      expect(result).toMatchObject({ complete: true, coverageComplete: true, uncoveredCount: 0 });
      expect(result.dispositions[0]).toMatchObject({ eligible: true, covered: true });
      expect(result.watermark).toMatchObject({ eligibleAttempts: 1, coveredAttempts: 1 });
    }
  );

  it('rejects a receipt whose SHA conflicts with the current exact attempt identity', () => {
    const current = coverageAttempt(100);
    const stale = { ...current, headSha: 'f'.repeat(40) };
    const report = coverageReport(9060, [inspected(stale)]);
    const result = reconcileWindowCoverage(coverageInput([current], [report]));

    expect(result).toMatchObject({ complete: false, nextUncovered: null, watermark: null });
    expect(result.findings[0].kind).toBe('attempt-sha-conflict');
  });

  it('distinguishes canceled sources, pre-rollout rows, unavailable, incomplete, and missing trusted records', () => {
    const present = coverageAttempt(100);
    const canceled = coverageAttempt(101, { conclusion: 'cancelled' });
    const unavailable = coverageAttempt(102);
    const incomplete = coverageAttempt(103);
    const explicitlyMissing = coverageAttempt(104);
    const preRollout = coverageAttempt(99, { eligibility: 'pre-rollout' });
    const report = coverageReport(9070, [
      inspected(present),
      inspected(canceled),
      inspected(unavailable, 'unavailable'),
      inspected(incomplete, 'incomplete'),
      inspected(explicitlyMissing, 'missing-trusted-record'),
    ]);
    const result = reconcileWindowCoverage(
      coverageInput([present, canceled, unavailable, incomplete, explicitlyMissing, preRollout], [report])
    );

    expect(result.dispositions.map(({ status }) => status)).toEqual([
      'pre-rollout',
      'present',
      'canceled',
      'unavailable',
      'incomplete',
      'missing-trusted-record',
    ]);
    expect(result.nextUncovered.map(({ identity: id, status }) => `${id.runId}:${status}`)).toEqual([
      '102:unavailable',
      '103:incomplete',
      '104:missing-trusted-record',
    ]);
    expect(result.dispositions[0]).toMatchObject({ status: 'pre-rollout', eligible: false, covered: false });
    expect(result.watermark).toBeNull();
  });

  it('rejects a receipt for a pre-rollout attempt instead of silently treating it as out of scope', () => {
    const preRollout = coverageAttempt(99, { eligibility: 'pre-rollout' });
    const report = coverageReport(9072, [inspected(preRollout)]);
    const result = reconcileWindowCoverage(coverageInput([preRollout], [report]));

    expect(result).toMatchObject({ complete: false, nextUncovered: null, watermark: null });
    expect(result.findings[0].kind).toBe('pre-rollout-attempt-has-report');
  });

  it('accounts for a canceled CI source only when its exact trusted report is present', () => {
    const canceled = coverageAttempt(100, { conclusion: 'cancelled' });
    const report = coverageReport(9075, [inspected(canceled)]);
    const result = reconcileWindowCoverage(coverageInput([canceled], [report]));

    expect(result).toMatchObject({ complete: true, coverageComplete: true, uncoveredCount: 0 });
    expect(result.dispositions).toEqual([
      {
        identity: { runId: '100', attempt: 1, headSha: coverageSha(100) },
        status: 'canceled',
        eligible: true,
        covered: true,
      },
    ]);
    expect(result.watermark).toMatchObject({ eligibleAttempts: 1, coveredAttempts: 1 });
  });

  it('reports an absent exact receipt as missing-trusted-record when the report scan is complete', () => {
    const attempt = coverageAttempt(100);
    const result = reconcileWindowCoverage(coverageInput([attempt], [coverageReport(9080)]));

    expect(result).toMatchObject({ complete: true, coverageComplete: false, uncoveredCount: 1, watermark: null });
    expect(result.nextUncovered).toEqual([
      { identity: expect.objectContaining({ runId: '100' }), status: 'missing-trusted-record' },
    ]);
  });

  it('rejects a report identity that was not in the independently supplied expected report set', () => {
    const attempt = coverageAttempt(100);
    const expected = coverageReport(9080, [inspected(attempt)]);
    const unexpected = coverageReport(9081);
    const result = reconcileWindowCoverage(
      coverageInput([attempt], [expected, unexpected], { expectedReports: [expected.identity] })
    );

    expect(result).toMatchObject({
      complete: false,
      coverageComplete: false,
      nextUncovered: null,
      watermark: null,
    });
    expect(result.findings[0].kind).toBe('unexpected-report-identity');
  });

  it('snapshots direct fields and bounds traversal across every input collection', () => {
    const attempt = coverageAttempt(100);
    let conclusionReads = 0;
    Object.defineProperty(attempt, 'conclusion', {
      enumerable: true,
      get() {
        conclusionReads += 1;
        return conclusionReads === 1 ? 'failure' : 'x'.repeat(1_000_000);
      },
    });

    const makeArrayWithExtraIterator = (items, extraItem) => {
      let iteratorCalls = 0;
      const value = [...items];
      value[Symbol.iterator] = function* () {
        iteratorCalls += 1;
        yield* items;
        yield extraItem;
      };
      return { value, getIteratorCalls: () => iteratorCalls };
    };

    const report = coverageReport(9082, [inspected(attempt)]);
    const extraReport = coverageReport(9083);
    const attempts = makeArrayWithExtraIterator([attempt], coverageAttempt(101));
    const expectedReports = makeArrayWithExtraIterator([report.identity], extraReport.identity);
    const reports = makeArrayWithExtraIterator([report], extraReport);
    const inspectedRows = makeArrayWithExtraIterator([inspected(attempt)], inspected(attempt, 'unavailable'));
    report.inspected = inspectedRows.value;
    const input = coverageInput([attempt], [report]);
    input.attempts = attempts.value;
    input.expectedReports = expectedReports.value;
    input.reports = reports.value;

    const result = reconcileWindowCoverage(input, {
      limits: { ...RECONCILE_WINDOW_LIMITS, attempts: 1, reports: 1, receipts: 1 },
    });

    expect(conclusionReads).toBe(1);
    expect(attempts.getIteratorCalls()).toBe(0);
    expect(expectedReports.getIteratorCalls()).toBe(0);
    expect(reports.getIteratorCalls()).toBe(0);
    expect(inspectedRows.getIteratorCalls()).toBe(0);
    expect(result).toMatchObject({ complete: true, coverageComplete: true, uncoveredCount: 0 });
    expect(result.dispositions).toHaveLength(1);
    expect(result.dispositions[0]).toMatchObject({
      identity: { runId: '100' },
      status: 'present',
      covered: true,
    });
    expect(result.watermark).toMatchObject({ eligibleAttempts: 1, coveredAttempts: 1 });
  });

  it('treats an exact present receipt as coverage even when another complete report could not retrieve it', () => {
    const attempt = coverageAttempt(100);
    const unavailableReport = coverageReport(9082, [inspected(attempt, 'unavailable')]);
    const presentReport = coverageReport(9083, [inspected(attempt, 'present')]);
    const result = reconcileWindowCoverage(coverageInput([attempt], [unavailableReport, presentReport]));

    expect(result).toMatchObject({ complete: true, coverageComplete: true, uncoveredCount: 0 });
    expect(result.dispositions[0]).toMatchObject({ status: 'present', covered: true });
    expect(result.watermark).toMatchObject({ eligibleAttempts: 1, coveredAttempts: 1 });
  });

  it('withholds partial coverage when the report scan or a required report is incomplete', () => {
    const attempt = coverageAttempt(100);
    const report = coverageReport(9090, [inspected(attempt)], { complete: false });
    const reportResult = reconcileWindowCoverage(coverageInput([attempt], [report]));
    const scanResult = reconcileWindowCoverage(coverageInput([attempt], [], { reportScanComplete: false }));
    const inventoryResult = reconcileWindowCoverage(
      coverageInput([attempt], [coverageReport(9091, [inspected(attempt)])], { inventoryComplete: false })
    );

    expect(reportResult).toMatchObject({ complete: false, nextUncovered: null, watermark: null });
    expect(scanResult).toMatchObject({ complete: false, nextUncovered: null, watermark: null });
    expect(inventoryResult).toMatchObject({ complete: false, nextUncovered: null, watermark: null });
    expect(inventoryResult.findings[0].kind).toBe('snapshot-incomplete');
  });

  it('rejects changing receipt content under one report identity and contradictory duplicate rows', () => {
    const attempt = coverageAttempt(100);
    const id = reportIdentity(9100);
    const a = { identity: id, complete: true, inspected: [inspected(attempt)] };
    const b = { identity: id, complete: true, inspected: [inspected(attempt, 'unavailable')] };
    const reportConflict = reconcileWindowCoverage(coverageInput([attempt], [a, b]));
    const rowConflict = reconcileWindowCoverage(
      coverageInput(
        [attempt],
        [
          {
            identity: reportIdentity(9101),
            complete: true,
            inspected: [inspected(attempt), inspected(attempt, 'unavailable')],
          },
        ]
      )
    );
    const stale = coverageAttempt(99);
    const staleReportIdentity = reportIdentity(9102);
    const staleDuplicateConflict = reconcileWindowCoverage(
      coverageInput(
        [attempt],
        [
          { identity: staleReportIdentity, complete: true, inspected: [inspected(attempt), inspected(stale)] },
          {
            identity: staleReportIdentity,
            complete: true,
            inspected: [inspected(attempt), inspected(stale, 'unavailable')],
          },
        ]
      )
    );
    const staleRowConflict = reconcileWindowCoverage(
      coverageInput(
        [attempt],
        [
          {
            identity: reportIdentity(9103),
            complete: true,
            inspected: [inspected(stale), inspected(stale, 'unavailable')],
          },
        ]
      )
    );
    const staleWithDifferentSha = coverageAttempt(99, { headSha: 'f'.repeat(40) });
    const crossReportStaleShaConflict = reconcileWindowCoverage(
      coverageInput(
        [attempt],
        [
          coverageReport(9105, [inspected(attempt), inspected(stale)]),
          coverageReport(9106, [inspected(attempt), inspected(staleWithDifferentSha)]),
        ]
      )
    );

    expect(reportConflict.findings[0].kind).toBe('inconsistent-duplicate-report');
    expect(rowConflict.findings[0].kind).toBe('conflicting-attempt-receipts');
    expect(staleDuplicateConflict.findings[0].kind).toBe('inconsistent-duplicate-report');
    expect(staleRowConflict.findings[0].kind).toBe('conflicting-attempt-receipts');
    expect(crossReportStaleShaConflict.findings[0].kind).toBe('attempt-sha-conflict');
    expect(reportConflict.watermark).toBeNull();
    expect(rowConflict.watermark).toBeNull();
    expect(staleDuplicateConflict.watermark).toBeNull();
    expect(staleRowConflict.watermark).toBeNull();
    expect(crossReportStaleShaConflict.watermark).toBeNull();
  });

  it('does not let a stale present receipt satisfy a current source attempt', () => {
    const current = coverageAttempt(100);
    const stale = coverageAttempt(99);
    const report = coverageReport(9104, [inspected(stale)]);
    const result = reconcileWindowCoverage(coverageInput([current], [report]));

    expect(result).toMatchObject({ complete: true, coverageComplete: false, uncoveredCount: 1, watermark: null });
    expect(result.nextUncovered).toEqual([
      { identity: expect.objectContaining({ runId: current.runId }), status: 'missing-trusted-record' },
    ]);
    expect(result.findings.map(({ kind }) => kind)).toContain('stale-attempt-receipt-ignored');
  });

  it('bounds attempt, report and receipt counts before returning any coverage', () => {
    const attempt = coverageAttempt(100);
    const report = coverageReport(9110, [inspected(attempt), inspected(coverageAttempt(101))]);
    const limits = { ...RECONCILE_WINDOW_LIMITS, attempts: 1, receipts: 1 };
    const overInventory = reconcileWindowCoverage(coverageInput([attempt, coverageAttempt(101)], [report]), { limits });
    const overReceipts = reconcileWindowCoverage(coverageInput([attempt, coverageAttempt(101)], [report]), {
      limits: { ...RECONCILE_WINDOW_LIMITS, receipts: 1 },
    });

    expect(overInventory).toMatchObject({ complete: false, nextUncovered: null, watermark: null });
    expect(overReceipts).toMatchObject({ complete: false, nextUncovered: null, watermark: null });
  });

  it('does not allow fixture callers to raise or disable the hard safety limits', () => {
    const emptyFixture = JSON.stringify({ attempts: [], expectedReports: [], reports: [] });
    const parserResult = parseReconciliationWindowFixture(emptyFixture, {
      limits: { ...RECONCILE_WINDOW_LIMITS, attempts: RECONCILE_WINDOW_LIMITS.attempts + 1 },
    });
    const reducerResult = reconcileWindowCoverage(coverageInput([], []), { limits: null });

    expect(parserResult).toEqual({ ok: false, reason: 'fixture-limits-invalid' });
    expect(reducerResult).toMatchObject({ complete: false, nextUncovered: null, watermark: null });
    expect(reducerResult.findings[0].kind).toBe('fixture-limits-invalid');
  });

  it('returns a stable bounded oldest-first uncovered page with an explicit truncation count', () => {
    const attempts = Array.from({ length: 60 }, (_, index) => coverageAttempt(index + 100));
    const result = reconcileWindowCoverage(coverageInput(attempts, [], { limit: 50 }));

    expect(result).toMatchObject({
      complete: true,
      coverageComplete: false,
      uncoveredCount: 60,
      nextUncoveredTruncated: true,
    });
    expect(result.nextUncovered).toHaveLength(50);
    expect(result.nextUncovered[0].identity.runId).toBe('100');
    expect(result.nextUncovered.at(-1).identity.runId).toBe('149');
    expect(result.watermark).toBeNull();
  });

  it('bounds fixture parsing and reports malformed JSON without partial data', () => {
    expect(parseReconciliationWindowFixture('{')).toEqual({ ok: false, reason: 'fixture-invalid-json' });
    expect(
      parseReconciliationWindowFixture(' '.repeat(11), { limits: { ...RECONCILE_WINDOW_LIMITS, reportBytes: 10 } })
    ).toEqual({ ok: false, reason: 'fixture-byte-limit' });
    const parsed = parseReconciliationWindowFixture(JSON.stringify({ attempts: [], expectedReports: [], reports: [] }));
    expect(parsed.ok).toBe(true);
    expect(reconcileWindowCoverage(parsed.value)).toMatchObject({
      complete: false,
      nextUncovered: null,
      watermark: null,
    });
    const countLimited = parseReconciliationWindowFixture(
      JSON.stringify({ attempts: [coverageAttempt(100), coverageAttempt(101)], expectedReports: [], reports: [] }),
      { limits: { ...RECONCILE_WINDOW_LIMITS, attempts: 1 } }
    );
    expect(countLimited).toEqual({ ok: false, reason: 'fixture-count-limit' });
    const receiptLimited = parseReconciliationWindowFixture(
      JSON.stringify({
        attempts: [],
        expectedReports: [reportIdentity(9120)],
        reports: [coverageReport(9120, [inspected(coverageAttempt(100)), inspected(coverageAttempt(101))])],
      }),
      { limits: { ...RECONCILE_WINDOW_LIMITS, receipts: 1 } }
    );
    expect(receiptLimited).toEqual({ ok: false, reason: 'fixture-receipt-limit' });
  });

  it('rejects oversized strings before an unbounded UTF-8 byte-length scan', () => {
    const oversizedAscii = 'a'.repeat(RECONCILE_WINDOW_LIMITS.reportBytes + 1);
    const byteLengthSpy = vi.spyOn(Buffer, 'byteLength');
    try {
      expect(parseReconciliationWindowFixture(oversizedAscii)).toEqual({ ok: false, reason: 'fixture-byte-limit' });
      expect(byteLengthSpy).not.toHaveBeenCalled();

      const multibyteText = 'é'.repeat(6);
      byteLengthSpy.mockClear();
      expect(
        parseReconciliationWindowFixture(multibyteText, {
          limits: { ...RECONCILE_WINDOW_LIMITS, reportBytes: 10 },
        })
      ).toEqual({ ok: false, reason: 'fixture-byte-limit' });
      expect(byteLengthSpy).toHaveBeenCalledWith(multibyteText, 'utf8');
    } finally {
      byteLengthSpy.mockRestore();
    }
  });
});

describe('ci evidence reconciliation helpers', () => {
  it('finds the first-parent rollout marker without relying on mutable branch names', () => {
    const run = vi.fn(() => ({ status: 0, stdout: `${ROLLOUT}\n${'2'.repeat(40)}`, stderr: '' }));

    expect(findBoundaryRolloutSha({ cwd: '/repo', run })).toBe(ROLLOUT);
    expect(run.mock.calls[0][1]).toContain('ci-push-boundary-rollout:v1');
  });

  it('paginates complete run lists and identifies truncation when the API budget is reached', () => {
    const getJson = vi.fn((endpoint) =>
      endpoint.endsWith('page=1')
        ? { total_count: 2, workflow_runs: [{ id: 1 }, { id: 2 }] }
        : { total_count: 2, workflow_runs: [] }
    );
    const complete = listWorkflowRuns({
      repo: REPO,
      workflow: '101',
      event: 'push',
      since: OLD,
      getJson,
      maxRuns: 3,
      maxPages: 3,
    });
    expect(complete).toMatchObject({ totalCount: 2, truncated: false });
    expect(complete.runs).toHaveLength(2);

    const truncated = listWorkflowRuns({
      repo: REPO,
      workflow: '101',
      event: 'push',
      since: OLD,
      getJson: () => ({ total_count: 5, workflow_runs: [{ id: 1 }] }),
      maxRuns: 1,
      maxPages: 1,
    });
    expect(truncated.truncated).toBe(true);
  });

  it('rotates a bounded oldest-first batch so a larger failed-attempt backlog does not starve', () => {
    const attempts = Array.from({ length: 7 }, (_, index) => ({
      runId: String(index + 1),
      attempt: 1,
      completedAt: new Date(Date.parse(OLD) + index * 60_000).toISOString(),
    }));
    const first = selectFailureAttemptWindow(attempts, { nowMs: Date.parse('2026-12-11T03:00:00Z'), limit: 3 });
    const next = selectFailureAttemptWindow(attempts, { nowMs: Date.parse('2026-12-11T03:30:00Z'), limit: 3 });

    expect(first.attempts.map(({ runId }) => runId)).not.toEqual(next.attempts.map(({ runId }) => runId));
    expect(first.unprocessed).toBe(4);
    expect(next.unprocessed).toBe(4);
  });

  it('marks run-list pagination inconsistent if its total changes between pages', () => {
    let page = 0;
    const result = listWorkflowRuns({
      repo: REPO,
      workflow: '101',
      event: 'push',
      since: OLD,
      maxRuns: 10,
      maxPages: 3,
      getJson: () => {
        page += 1;
        if (page === 1) return { total_count: 2, workflow_runs: [{ id: 1 }] };
        if (page === 2) return { total_count: 3, workflow_runs: [{ id: 2 }] };
        return { total_count: 3, workflow_runs: [{ id: 3 }] };
      },
    });

    expect(result).toMatchObject({ totalCount: 2, inconsistent: true, truncated: false });
  });
});

describe('irregular manual runs make progress from verified receipts (PEWORK-1385)', () => {
  const SLOT = 30 * 60_000;
  const START = Date.parse('2026-12-11T00:00:00.000Z');
  const RECONCILER_SHA = 'c'.repeat(40);
  const shaOf = (id) => id.toString(16).padStart(40, 'd');
  const ids = (from, count) => Array.from({ length: count }, (_, index) => from + index);
  const source = (id, overrides = {}) =>
    sourceRun({
      id,
      head_sha: shaOf(id),
      updated_at: new Date(START - 10 * 86_400_000 + id * 1000).toISOString(),
      ...overrides,
    });

  /** An in-memory GitHub: CI attempts, their artifacts, and every reconciliation report uploaded so far. */
  function world(count = 40) {
    const state = {
      sources: ids(1000, count).map((id) => source(id)),
      noReport: new Set(),
      failing: new Set(),
      reports: [],
      calls: [],
      expired: new Set(),
      edit: (text) => text,
      dispatchRun: () => ({}),
    };
    const list = (items) => ({ total_count: items.length, artifacts: items });
    const owned = (name, runId, sha, extra = {}) =>
      artifact(name, runId, { workflow_run: { id: runId, head_sha: sha, head_branch: 'main' }, ...extra });
    const getJson = (endpoint) => {
      state.calls.push(endpoint);
      const url = new URL(endpoint, 'https://fake.invalid');
      const page = Number(url.searchParams.get('page') ?? 1);
      const paged = (rows) => ({ total_count: rows.length, workflow_runs: rows.slice((page - 1) * 100, page * 100) });
      if (endpoint.endsWith('/actions/workflows/ci.yml')) return { id: 101, path: '.github/workflows/ci.yml' };
      if (endpoint.endsWith('/actions/workflows/ci-failure-analysis.yml'))
        return { id: 202, path: '.github/workflows/ci-failure-analysis.yml' };
      if (url.pathname.endsWith('/workflows/101/runs')) return paged(state.sources);
      if (url.pathname.endsWith('/workflows/202/runs')) {
        if (url.searchParams.get('event') === 'workflow_dispatch') {
          return paged(
            state.reports.map(({ runId, at }) =>
              observerRun({
                id: runId,
                event: 'workflow_dispatch',
                head_sha: RECONCILER_SHA,
                run_started_at: new Date(at - 1000).toISOString(),
                updated_at: new Date(at).toISOString(),
                ...state.dispatchRun(runId),
              })
            )
          );
        }
        return paged(
          state.sources.map(({ id, head_sha }) =>
            observerRun({ id: id + 50_000, head_sha, display_title: `CI Failure Analysis source ${id} attempt 1` })
          )
        );
      }
      // Every manual pass here ran its reconcile step, whether or not its report upload survived.
      if (url.pathname.endsWith('/jobs')) {
        const step = { name: 'Reconcile recent main push evidence', conclusion: 'success' };
        return { total_count: 1, jobs: [{ name: 'reconcile-evidence', steps: [step] }] };
      }
      const runId = Number(url.pathname.match(/\/actions\/runs\/(\d+)\/artifacts$/)?.[1]);
      const name = url.searchParams.get('name');
      if (state.failing.has(runId)) throw new Error('GitHub API returned HTTP 502');
      if (state.reports.some((entry) => entry.runId === runId && entry.text === null)) return list([]);
      if (runId >= 90_000) return list([owned(name, runId, RECONCILER_SHA, { expired: state.expired.has(runId) })]);
      const sourceId = runId >= 50_000 ? runId - 50_000 : runId;
      if (runId >= 50_000 && state.noReport.has(sourceId)) return list([]);
      return list([owned(name, runId, shaOf(sourceId))]);
    };
    /** One manual dispatch in the given half-hour slot; its report is uploaded unless told otherwise. */
    const dispatch = (slot, { upload = true, readPriorReport } = {}) => {
      const runId = 90_000 + state.reports.length;
      const nowMs = START + slot * SLOT + state.reports.length;
      const report = reconcileCiEvidence({
        repo: REPO,
        now: new Date(nowMs),
        rolloutSha: ROLLOUT,
        getJson,
        ancestorCheck: () => true,
        reconciler: { runId: String(runId), attempt: 1, headSha: RECONCILER_SHA },
        executedSha: RECONCILER_SHA,
        readPriorReport:
          readPriorReport ??
          (({ runId: prior }) => state.edit(state.reports.find((entry) => entry.runId === Number(prior)).text, prior)),
      });
      state.reports.push({ runId, at: nowMs + 1, text: upload ? JSON.stringify(report) : null });
      return report;
    };
    return { state, dispatch, getJson };
  }
  const selected = (report) => report.attemptReceipts.selected.map(({ runId }) => Number(runId)).sort((a, b) => a - b);
  const edited = (change) => (text) => {
    const value = JSON.parse(text);
    change(value);
    return JSON.stringify(value);
  };

  it.each([
    ['only even slots', [0, 2, 4]],
    ['one slot', [0, 0, 0]],
  ])('covers forty attempts in two runs when dispatched in %s, then names full coverage', (_, slots) => {
    const { dispatch } = world();
    const [first, second, third] = slots.map((slot) => dispatch(slot));

    expect([...selected(first), ...selected(second)].sort((a, b) => a - b)).toEqual(ids(1000, 40));
    expect(second.selection).toMatchObject({ mode: 'verified-receipts', verifiedCovered: 20 });
    expect(third.selection).toMatchObject({
      mode: 'verified-receipts',
      verifiedCovered: 40,
      historicalCoverage: { complete: true, coverageComplete: true, uncoveredCount: 0 },
    });
    // Historical coverage is not evidence that the unselected artifacts are still available now.
    expect(third.status).toBe('incomplete');
  });

  it('writes positive and negative rows under the exact reconciler and attempt identities', () => {
    const { state, dispatch } = world(3);
    state.noReport.add(1001);
    state.sources[2] = source(1002, { updated_at: new Date(START - 60_000).toISOString() });
    const { attemptReceipts, issues } = dispatch(0);

    expect(attemptReceipts).toMatchObject({
      schemaVersion: 1,
      repository: REPO,
      workflowId: '202',
      reconciler: { runId: '90000', attempt: 1, headSha: RECONCILER_SHA },
    });
    expect(attemptReceipts.inspected).toEqual([
      {
        runId: '1000',
        attempt: 1,
        headSha: shaOf(1000),
        status: 'present',
        boundary: 'present',
        observer: { runId: '51000', attempt: 1 },
      },
      expect.objectContaining({ runId: '1001', status: 'missing-trusted-record', boundary: 'present', observer: null }),
      expect.objectContaining({ runId: '1002', status: 'deferred', boundary: null, observer: null }),
    ]);
    expect(issues.map(({ kind }) => kind)).toEqual(['analysis-artifact-missing']);
  });

  it('does not let permanently missing old attempts starve the rest, and never counts them as covered', () => {
    const { state, dispatch } = world(60);
    for (const id of ids(1000, 20)) state.noReport.add(id);
    const seen = new Set([0, 0, 0].flatMap((slot) => selected(dispatch(slot))));
    const last = dispatch(0);

    expect(seen.size).toBe(60);
    expect(last.selection.historicalCoverage).toMatchObject({ coverageComplete: false, uncoveredCount: 20 });
    expect(selected(last)).toEqual(ids(1000, 20));
  });

  it('keeps reaching new attempts when later runs never leave a report', () => {
    const { dispatch } = world(80);
    const seen = new Set(selected(dispatch(0)));
    for (let pass = 0; pass < 8; pass += 1) for (const id of selected(dispatch(0, { upload: false }))) seen.add(id);

    expect([...seen].sort((a, b) => a - b)).toEqual(ids(1000, 80));
    expect(dispatch(0).selection).toMatchObject({ mode: 'verified-receipts', verifiedCovered: 20, lostPasses: 8 });
    expect(dispatch(0).selection.lostPasses).toBe(0);
  });

  it.each([1, 2, 3])('still gains a receipt for every attempt when %i of every few uploads are lost', (losses) => {
    const { state, dispatch } = world(80);
    for (const { id } of state.sources) state.noReport.add(id);
    const recorded = new Set();
    for (let cycle = 0; cycle < 16; cycle += 1) {
      for (const id of selected(dispatch(0))) recorded.add(id);
      for (let lost = 0; lost < losses; lost += 1) dispatch(0, { upload: false });
    }

    expect(recorded.size).toBe(80);
  });

  it('does not count a lost attempt as newer than a verified rerun of the same run', () => {
    const { state } = world();
    const attempts = state.sources.map((row) => ({
      runId: String(row.id),
      attempt: 1,
      headSha: row.head_sha,
      conclusion: 'failure',
      completedAt: row.updated_at,
    }));
    const plan = planReceiptSelection(attempts, {
      reports: [
        {
          identity: { runId: '90000', attempt: 2, headSha: RECONCILER_SHA },
          checkedAt: new Date(START).toISOString(),
          inspected: [],
        },
      ],
      unusable: [{ runId: '90000', attempt: 1, updatedAt: new Date(START + SLOT).toISOString() }],
      limit: 20,
      inventoryComplete: true,
      historyComplete: false,
    });

    expect(plan.lostPasses).toBe(0);
    expect(plan.attempts).toEqual(attempts.slice(0, 20));
  });

  it('moves past an attempt whose lookup always fails, keeping it unknown and uncovered', () => {
    const { state, dispatch } = world();
    state.failing.add(1000);
    const first = dispatch(0);
    const second = dispatch(0);

    expect(first).toMatchObject({
      status: 'error',
      attemptReceipts: { inspected: [{ runId: '1000', status: 'unknown' }] },
    });
    expect(first.attemptReceipts.selected).toHaveLength(20);
    expect(selected(second)).toEqual(ids(1001, 20));
    expect(second.status).toBe('incomplete');
  });

  it('selects a late older attempt and a new one first, and ignores removed ones', () => {
    const { state, dispatch } = world();
    dispatch(0);
    dispatch(0);
    state.sources = [source(1), ...state.sources.slice(5), source(2000)];
    const next = dispatch(0);

    expect(selected(next)).toEqual(expect.arrayContaining([1, 2000]));
    expect(next.selection.historicalCoverage).toMatchObject({ complete: true, uncoveredCount: 2 });
  });

  it.each([
    ['a count-only report', edited((value) => delete value.attemptReceipts), 'receipts-absent'],
    ['a truncated payload', (text) => text.slice(0, -40), 'report-invalid-json'],
    ['an oversized payload', (text) => text + ' '.repeat(1024 * 1024), 'report-byte-limit'],
    [
      'an unknown version',
      edited((value) => (value.attemptReceipts.schemaVersion = 2)),
      'receipts-version-unsupported',
    ],
    [
      'another run identity',
      edited((value) => (value.attemptReceipts.reconciler.runId = '5')),
      'report-identity-mismatch',
    ],
    [
      'another repository',
      edited((value) => (value.attemptReceipts.repository = 'other/ph')),
      'report-identity-mismatch',
    ],
    ['a future check time', edited((value) => (value.checkedAt = '2027-01-01T00:00:00.000Z')), 'report-time-invalid'],
    ['a row that was not selected', edited((value) => value.attemptReceipts.selected.pop()), 'receipts-shape-invalid'],
    [
      'a stale source SHA',
      edited((value) => {
        value.attemptReceipts.selected[0].headSha = value.attemptReceipts.inspected[0].headSha = 'e'.repeat(40);
      }),
      'attempt-sha-conflict',
    ],
  ])('gives no credit to %s and says why', (_, edit, reason) => {
    const { state, dispatch } = world();
    dispatch(0);
    state.edit = edit;
    const next = dispatch(0);

    expect(next.selection.verifiedCovered).toBe(0);
    expect(next.selection.rejectedReports).toEqual([{ runId: '90000', attempt: 1, reason }]);
    expect(next.selection.historicalCoverage).toMatchObject({ complete: false, coverageComplete: false });
    expect(next.selection.mode).toBe('clock-rotation');
  });

  it('keeps using the verified reports when another one has expired, without claiming full coverage', () => {
    const { state, dispatch } = world();
    dispatch(0);
    dispatch(0);
    state.expired.add(90_000);
    const next = dispatch(0);

    expect(next.selection).toMatchObject({
      mode: 'verified-receipts',
      verifiedCovered: 20,
      rejectedReports: [{ runId: '90000', reason: 'report-artifact-unusable' }],
      historicalCoverage: { complete: false, coverageComplete: false },
    });
    const covered = JSON.parse(state.reports[1].text).attemptReceipts.selected.map(({ runId }) => Number(runId));
    expect(selected(next).filter((id) => covered.includes(id))).toEqual([]);
  });

  it.each([
    ['workflow', { workflow_id: 999 }],
    ['branch', { head_branch: 'topic' }],
    ['repository', { head_repository: { full_name: 'other/ph' } }],
    ['event', { event: 'push' }],
  ])('never downloads a report from a run with the wrong %s', (_, override) => {
    const { state, dispatch } = world();
    dispatch(0);
    state.dispatchRun = () => override;
    const readPriorReport = vi.fn();
    const next = dispatch(0, { readPriorReport });

    expect(readPriorReport).not.toHaveBeenCalled();
    expect(next.selection.rejectedReports[0].reason).toBe('report-run-identity-unverified');
  });

  it('reads no history when every attempt fits in one pass or no reader is supplied', () => {
    const small = world(20);
    small.dispatch(0);
    expect(small.dispatch(0).selection.mode).toBe('all');
    expect(small.state.calls.some((endpoint) => endpoint.includes('event=workflow_dispatch'))).toBe(false);

    const large = world();
    const report = reconcileCiEvidence({
      repo: REPO,
      now: NOW,
      rolloutSha: ROLLOUT,
      getJson: large.getJson,
      ancestorCheck: () => true,
    });
    expect(report.selection).toMatchObject({ mode: 'clock-rotation', historicalCoverage: null });
    expect(report.attemptReceipts.reconciler).toBeNull();
    expect(large.state.calls.some((endpoint) => endpoint.includes('event=workflow_dispatch'))).toBe(false);
  });

  it('rejects both copies when one report identity carries different contents', () => {
    const { state, dispatch } = world();
    dispatch(0);
    const expected = {
      repository: REPO,
      workflowId: '202',
      runId: '90000',
      attempt: 1,
      headSha: RECONCILER_SHA,
      nowMs: START + SLOT,
    };
    const { report } = parseReceiptReport(state.reports[0].text, expected);
    const attempts = state.sources.map((row) => ({
      runId: String(row.id),
      attempt: 1,
      headSha: row.head_sha,
      conclusion: 'failure',
      completedAt: row.updated_at,
    }));
    const plan = (reports) =>
      planReceiptSelection(attempts, { reports, limit: 20, inventoryComplete: true, historyComplete: true });

    expect(plan([report, structuredClone(report)])).toMatchObject({ verifiedReports: 1, verifiedCovered: 20 });
    const changed = structuredClone(report);
    changed.inspected[0].status = 'unknown';
    expect(plan([report, changed])).toMatchObject({
      verifiedReports: 0,
      verifiedCovered: 0,
      rejected: [{ runId: '90000', attempt: 1, reason: 'inconsistent-duplicate-report' }],
    });
  });

  it('shows the selection basis in the Markdown report', () => {
    const { dispatch } = world();
    dispatch(0);
    expect(renderReconciliationMarkdown(dispatch(0))).toContain(
      '- Attempt selection: verified-receipts (20 attempts covered by verified earlier reports; historical coverage incomplete)'
    );
  });

  it('takes the reconciler identity only from the matching Actions run', () => {
    const env = { GITHUB_RUN_ID: '90000', GITHUB_RUN_ATTEMPT: '2', GITHUB_SHA: 'C'.repeat(40) };

    expect(reconcilerFromEnvironment('90000', env)).toEqual({ runId: '90000', attempt: 2, headSha: RECONCILER_SHA });
    expect(reconcilerFromEnvironment('90001', env)).toBeNull();
    expect(reconcilerFromEnvironment('90000', {})).toBeNull();
  });
});
