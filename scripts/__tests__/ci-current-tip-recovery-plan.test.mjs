import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CURRENT_TIP_RECOVERY_WORKFLOW,
  planCurrentTipRecovery,
} from '../lib/ci-current-tip-recovery-plan.mjs';

const TIP = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const baseRun = (overrides = {}) => ({
  runId: '100',
  runAttempt: 1,
  headSha: TIP,
  repository: CURRENT_TIP_RECOVERY_WORKFLOW.repository,
  workflowPath: CURRENT_TIP_RECOVERY_WORKFLOW.workflowPath,
  event: 'push',
  branch: 'main',
  status: 'completed',
  conclusion: 'cancelled',
  jobs: { complete: true, totalCount: 0, jobs: [] },
  ...overrides,
});
const baseSnapshot = (overrides = {}) => ({
  provider: 'github-actions',
  repository: CURRENT_TIP_RECOVERY_WORKFLOW.repository,
  workflowPath: CURRENT_TIP_RECOVERY_WORKFLOW.workflowPath,
  workflowBlob: CURRENT_TIP_RECOVERY_WORKFLOW.workflowBlob,
  workflowsTree: CURRENT_TIP_RECOVERY_WORKFLOW.workflowsTree,
  complete: true,
  currentMainSha: TIP,
  readAtMs: 1_800_000_000_000,
  runs: [baseRun()],
  ...overrides,
});

test('hands off one exact current-tip run with a complete zero-job cancellation', () => {
  const plan = planCurrentTipRecovery(baseSnapshot());
  assert.equal(plan.kind, 'operator-rerun-handoff');
  assert.equal(plan.execute, false);
  assert.equal(plan.runId, '100');
  assert.equal(plan.observedRunAttempt, 1);
  assert.equal(plan.currentMainSha, TIP);
  assert.ok(plan.preActionChecks.some((check) => check.includes('custody receipt')));
});

test('never exposes dispatch or execution capability', () => {
  const plan = planCurrentTipRecovery(baseSnapshot());
  assert.equal(plan.execute, false);
  assert.equal('dispatch' in plan, false);
  assert.equal('rerun' in plan, false);
});

for (const [label, change, reason] of [
  ['run inventory incomplete', { complete: false }, 'run-inventory-incomplete'],
  ['run inventory missing', { runs: undefined }, 'run-inventory-incomplete'],
  ['main tip missing', { currentMainSha: null }, 'current-main-tip-unreadable'],
  ['main tip malformed', { currentMainSha: 'abc' }, 'current-main-tip-unreadable'],
  ['snapshot time missing', { readAtMs: null }, 'snapshot-time-unreadable'],
  ['wrong provider', { provider: 'mirror' }, 'wrong-provider-or-repository'],
  ['wrong repository', { repository: 'other/repo' }, 'wrong-provider-or-repository'],
  ['workflow blob changed', { workflowBlob: 'c'.repeat(40) }, 'workflow-pin-mismatch'],
  ['workflow tree changed', { workflowsTree: 'c'.repeat(40) }, 'workflow-pin-mismatch'],
  ['wrong workflow path', { workflowPath: '.github/workflows/other.yml' }, 'workflow-pin-mismatch'],
  ['no run for current tip', { runs: [baseRun({ headSha: OLD })] }, 'no-current-tip-run'],
  ['tip has a successful result', { runs: [baseRun({ conclusion: 'success' })] }, 'current-tip-has-result-or-is-pending'],
  ['tip has a failure result', { runs: [baseRun({ conclusion: 'failure' })] }, 'current-tip-has-result-or-is-pending'],
  ['tip is running', { runs: [baseRun({ status: 'in_progress', conclusion: null })] }, 'current-tip-has-result-or-is-pending'],
  ['tip is queued', { runs: [baseRun({ status: 'queued', conclusion: null })] }, 'current-tip-has-result-or-is-pending'],
  ['run already rerun', { runs: [baseRun({ runAttempt: 2 })] }, 'rerun-already-attempted'],
  ['run started a job', { runs: [baseRun({ jobs: { complete: true, totalCount: 1, jobs: [{}] } })] }, 'current-tip-attempt-started-work'],
  ['job list unreadable', { runs: [baseRun({ jobs: { complete: false, totalCount: 0, jobs: [] } })] }, 'job-inventory-incomplete'],
  ['job list disagrees', { runs: [baseRun({ jobs: { complete: true, totalCount: 0, jobs: [{}] } })] }, 'job-inventory-incomplete'],
  ['run id malformed', { runs: [baseRun({ runId: '0' })] }, 'run-identity-unreadable'],
  ['run attempt malformed', { runs: [baseRun({ runAttempt: 0 })] }, 'run-identity-unreadable'],
  ['run sha malformed', { runs: [baseRun({ headSha: 'no-sha' })] }, 'run-identity-unreadable'],
  ['run is not a push', { runs: [baseRun({ event: 'pull_request' })] }, 'run-inventory-out-of-scope'],
  ['run belongs to another branch', { runs: [baseRun({ branch: 'release' })] }, 'run-inventory-out-of-scope'],
  ['run workflow differs', { runs: [baseRun({ workflowPath: '.github/workflows/other.yml' })] }, 'run-inventory-out-of-scope'],
  ['two runs exist for the current tip', { runs: [baseRun(), baseRun({ runId: '101' })] }, 'competing-current-tip-runs'],
  ['zero runs listed', { runs: [] }, 'no-current-tip-run'],
]) {
  test(`refuses when ${label}`, () => {
    const plan = planCurrentTipRecovery(baseSnapshot(change));
    assert.equal(plan.kind, 'refuse');
    assert.equal(plan.execute, false);
    assert.equal(plan.reason, reason);
  });
}

test('refuses the candidate when another current-tip run is pending', () => {
  const plan = planCurrentTipRecovery(baseSnapshot({
    runs: [
      baseRun(),
      baseRun({ runId: '101', status: 'in_progress', conclusion: null }),
    ],
  }));
  assert.equal(plan.reason, 'competing-current-tip-runs');
});

test('ignores a fully inventoried older tip while selecting the exact current tip', () => {
  const plan = planCurrentTipRecovery(baseSnapshot({ runs: [baseRun({ headSha: OLD }), baseRun()] }));
  assert.equal(plan.kind, 'operator-rerun-handoff');
  assert.equal(plan.runId, '100');
});

test('fails closed if any other listed run has an incomplete job inventory', () => {
  const plan = planCurrentTipRecovery(baseSnapshot({
    runs: [
      baseRun(),
      baseRun({ runId: '99', headSha: OLD, jobs: { complete: false, totalCount: 0, jobs: [] } }),
    ],
  }));
  assert.equal(plan.reason, 'job-inventory-incomplete');
});

test('refuses a malformed run object before selecting a candidate', () => {
  assert.equal(planCurrentTipRecovery(baseSnapshot({ runs: [null] })).reason, 'run-inventory-malformed');
});
