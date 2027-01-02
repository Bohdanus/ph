import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { CANDIDATE_LIMIT, selectPushBase, selectPushBoundary } from '../ci-push-base.mjs';

const sha = (n) => n.toString(16).padStart(40, '0');
const run = (n, conclusion = 'success') => ({ id: n, head_sha: sha(n), conclusion });
/** Linear history: a commit is an ancestor of every higher number. */
const isAncestor = (a, b) => parseInt(a, 16) <= parseInt(b, 16);
const pick = (before, runs, passed = () => true) =>
  selectPushBase({ before: sha(before), runs, isAncestor, checksPassed: passed });

describe('selectPushBase', () => {
  it('reaches back over pushes whose runs were replaced before they started', () => {
    expect(pick(9, [run(9, 'cancelled'), run(8, 'cancelled'), run(5)])).toEqual({
      base: sha(5),
      reason: 'last-passed-checks',
    });
  });

  it('goes past a run whose checks did not pass', () => {
    expect(pick(9, [run(8, 'failure'), run(5, 'failure')], (id) => id === 5).base).toBe(sha(5));
  });

  it('never narrows the range of the push', () => {
    expect(pick(5, [run(7), run(4)]).base).toBe(sha(4));
  });

  it('takes the widest range it saw when no checks passed', () => {
    expect(pick(9, [run(8, 'failure'), run(3, 'failure')], () => false)).toEqual({
      base: sha(3),
      reason: 'no-passed-checks',
    });
  });

  it('stops looking after the candidate limit', () => {
    const runs = Array.from({ length: CANDIDATE_LIMIT + 5 }, (_, i) => run(200 - i, 'failure'));
    expect(pick(200, runs, () => false).base).toBe(sha(201 - CANDIDATE_LIMIT));
  });

  it('keeps the push range without an earlier run, and the zero base of a new branch', () => {
    expect(pick(9, []).base).toBe(sha(9));
    expect(pick(0, [run(5)])).toEqual({ base: sha(0), reason: 'branch-creation' });
  });
});

describe('selectPushBoundary', () => {
  const boundary = (before, runs) => selectPushBoundary({ before: sha(before), runs, isAncestor });

  it('adds only the replaced pushes, even when no run passed its checks', () => {
    const runs = [run(8, 'cancelled'), { ...run(7, null), status: 'in_progress' }, run(3, 'failure')];
    expect(boundary(8, runs)).toBe(sha(7));
    expect(boundary(8, [run(8, 'cancelled'), run(3, 'failure')])).toBe(sha(3));
  });

  it('counts a run still waiting for a runner, and keeps the push range otherwise', () => {
    expect(boundary(8, [{ ...run(8, null), status: 'queued' }])).toBe(sha(8));
    expect(boundary(8, [{ ...run(8, null), status: 'pending' }, run(6)])).toBe(sha(6));
    expect(boundary(8, [])).toBe(sha(8));
    expect(boundary(0, [run(5)])).toBe(sha(0));
  });
});

describe('ci.yml', () => {
  const workflow = parseYaml(readFileSync(join(import.meta.dirname, '../../.github/workflows/ci.yml'), 'utf8'));
  const steps = workflow.jobs['ci-checks'].steps;
  const HEAVY = ['unit-tests', 'windows-platform-tests', 'e2e'];

  it('gives both range checks the resolved base', () => {
    const base = steps.find((step) => step.id === 'push-base');
    expect(base.run).toContain('node scripts/ci-push-base.mjs --before "$PUSH_BEFORE"');
    const env = steps.flatMap((step) => Object.values(step.env ?? {}));
    expect(env).toContain('${{ steps.push-base.outputs.base }}');
    expect(env).toContain('${{ steps.push-base.outputs.base || github.event.before }}');
    expect(workflow.jobs['ci-checks'].permissions).toEqual({ contents: 'read', actions: 'read' });
    // Resolved before the install, so a broken dependency tree still leaves the failure boundary.
    expect(steps.indexOf(base)).toBeLessThan(steps.findIndex((step) => step.run === 'npm ci'));
    expect(workflow.jobs['capture-push-boundary'].if).toContain("needs.ci-checks.outputs.boundary != ''");
  });

  it('shares one group between main pushes and cancels a running run only for a pull request', () => {
    expect(workflow.concurrency.group).not.toContain('github.sha');
    expect(workflow.concurrency.group).toContain('github.event.client_payload.request_id');
    // A rerun must not become the pending run and drop the newest push.
    expect(workflow.concurrency.group).toContain(
      "github.event_name == 'push' && github.run_attempt > 1 && github.run_id"
    );
    expect(workflow.concurrency['cancel-in-progress']).toBe("${{ github.event_name == 'pull_request' }}");
  });

  it('keeps the heavy jobs and the verdict off a draft pull request', () => {
    expect(workflow.on.pull_request.types).toEqual(['opened', 'synchronize', 'reopened', 'ready_for_review']);
    const draft = "github.event_name == 'pull_request' && github.event.pull_request.draft";
    for (const id of [...HEAVY, 'e2e-skip-baseline', 'ci']) expect(workflow.jobs[id].if).toContain(`!(${draft})`);
    expect(workflow.jobs['ci-checks'].if).toBeUndefined();
  });
});
