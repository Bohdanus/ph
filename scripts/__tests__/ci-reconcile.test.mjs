import { describe, expect, it, vi } from 'vitest';

import {
  findBoundaryRolloutSha,
  listWorkflowRuns,
  reconcileCiEvidence,
  renderReconciliationMarkdown,
  RECONCILE_LIMITS,
  selectFailureAttemptWindow,
} from '../ci-reconcile.mjs';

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
