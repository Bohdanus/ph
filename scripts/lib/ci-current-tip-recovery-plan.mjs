/**
 * Read-only plan for one bounded recovery of an unqualified main push.
 *
 * This module consumes a complete, trusted snapshot supplied by the existing
 * CI/publisher owner. It does not read GitHub, reserve custody, dispatch or
 * rerun a workflow. The returned plan always requires a fresh tip and run
 * attempt read immediately before an operator uses the existing rerun route.
 */
export const CURRENT_TIP_RECOVERY_PLAN_VERSION = 1;

export const CURRENT_TIP_RECOVERY_WORKFLOW = Object.freeze({
  repository: 'Bohdanus/ph',
  workflowPath: '.github/workflows/ci.yml',
  workflowBlob: 'e1df72fe134671c1a135dfa42d7f9e78d123fb6e',
  workflowsTree: 'c9df9f919d560b4815f76776923c3340ffbc743e',
});

const SHA = /^[a-f0-9]{40}$/;
const RUN_ID = /^[1-9][0-9]*$/;
const ATTEMPT = /^[1-9][0-9]*$/;
const refuse = (reason) => Object.freeze({
  version: CURRENT_TIP_RECOVERY_PLAN_VERSION,
  kind: 'refuse',
  execute: false,
  reason,
});

/**
 * Produce a bounded operator plan from a complete provider snapshot.
 *
 * The snapshot is expected to be acquired from the trusted provider under the
 * publisher's exact workflow pin. Incomplete or malformed evidence refuses.
 * The sole positive case is exactly one attempt-1 push of the current main
 * tip, cancelled with a complete zero-job listing, and no competing attempt
 * for that tip. Even then this is only an operator handoff: no API action is
 * exposed here, and current main/run attempt must be reread before rerunning.
 */
export function planCurrentTipRecovery(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return refuse('snapshot-unreadable');
  if (snapshot.complete !== true || !Array.isArray(snapshot.runs)) return refuse('run-inventory-incomplete');
  if (snapshot.provider !== 'github-actions' || snapshot.repository !== CURRENT_TIP_RECOVERY_WORKFLOW.repository)
    return refuse('wrong-provider-or-repository');
  if (snapshot.workflowPath !== CURRENT_TIP_RECOVERY_WORKFLOW.workflowPath ||
      snapshot.workflowBlob !== CURRENT_TIP_RECOVERY_WORKFLOW.workflowBlob ||
      snapshot.workflowsTree !== CURRENT_TIP_RECOVERY_WORKFLOW.workflowsTree)
    return refuse('workflow-pin-mismatch');
  if (!SHA.test(snapshot.currentMainSha ?? '')) return refuse('current-main-tip-unreadable');
  if (!Number.isSafeInteger(snapshot.readAtMs) || snapshot.readAtMs <= 0) return refuse('snapshot-time-unreadable');

  const runs = snapshot.runs;
  for (const run of runs) {
    if (!run || typeof run !== 'object') return refuse('run-inventory-malformed');
    if (!RUN_ID.test(String(run.runId ?? '')) || !ATTEMPT.test(String(run.runAttempt ?? '')) ||
        !SHA.test(run.headSha ?? '')) return refuse('run-identity-unreadable');
    if (run.repository !== snapshot.repository || run.workflowPath !== snapshot.workflowPath ||
        run.event !== 'push' || run.branch !== 'main') return refuse('run-inventory-out-of-scope');
    if (run.jobs?.complete !== true || !Number.isSafeInteger(run.jobs.totalCount) ||
        !Array.isArray(run.jobs.jobs) || run.jobs.jobs.length !== run.jobs.totalCount)
      return refuse('job-inventory-incomplete');
  }

  const currentRuns = runs.filter((run) => run.headSha.toLowerCase() === snapshot.currentMainSha.toLowerCase());
  if (currentRuns.length !== 1) return refuse(currentRuns.length ? 'competing-current-tip-runs' : 'no-current-tip-run');

  const candidate = currentRuns[0];
  if (candidate.runAttempt !== 1) return refuse('rerun-already-attempted');
  if (candidate.status !== 'completed' || candidate.conclusion !== 'cancelled')
    return refuse('current-tip-has-result-or-is-pending');
  if (candidate.jobs.totalCount !== 0 || candidate.jobs.jobs.length !== 0)
    return refuse('current-tip-attempt-started-work');

  return Object.freeze({
    version: CURRENT_TIP_RECOVERY_PLAN_VERSION,
    kind: 'operator-rerun-handoff',
    execute: false,
    repository: snapshot.repository,
    workflowPath: snapshot.workflowPath,
    workflowBlob: snapshot.workflowBlob,
    workflowsTree: snapshot.workflowsTree,
    currentMainSha: snapshot.currentMainSha.toLowerCase(),
    runId: String(candidate.runId),
    observedRunAttempt: candidate.runAttempt,
    observedAtMs: snapshot.readAtMs,
    preActionChecks: Object.freeze([
      'reread primary main and require the exact currentMainSha',
      'reread the exact run and require the same runId and observedRunAttempt',
      'confirm no equivalent current-tip attempt is pending, running, or qualified',
      'obtain the existing CI/publisher owner live per-action custody receipt',
      'use only the existing manual rerun route once; never dispatch or push a dummy commit',
    ]),
  });
}
