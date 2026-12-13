import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  classifyJob,
  failureHeadline,
  fingerprintOf,
  normalizeLine,
  observationFromArtifact,
  planLedger,
} from '../ci-ledger-shadow.mjs';

const REPO = 'Bohdanus/ph';
const WF = 1;
const fixture = (name) => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'ci-ledger', name), 'utf8'));

const run = (id, conclusion, sha, extra = {}) => ({
  id,
  attempt: 1,
  conclusion,
  head_sha: sha,
  head_branch: 'main',
  event: 'push',
  ...extra,
});
const job = (name, step, excerpt, extra = {}) => ({
  name,
  id: 1,
  conclusion: 'failure',
  labels: [],
  steps: [{ name: step, conclusion: 'failure' }],
  failureEvidence: { status: 'captured', strategy: 'failure-markers', excerpt },
  ...extra,
});
const obs = (r, jobs, push = { rangeStatus: 'verified-push-boundary', commitsInPush: [r.head_sha] }) => ({
  run: r,
  analysis: { run: r, nonSuccessJobs: jobs, push, bisect: { status: 'skipped' } },
});
const fns = (plan, fn) => plan.ops.filter((o) => o.fn === fn);

describe('replay of the real CI #366 observer report (run 49093406209)', () => {
  const observation = observationFromArtifact(fixture('run-49093406209-analysis.json'));
  const plan = planLedger({
    repo: REPO,
    workflowId: WF,
    observations: [observation],
    ledger: { knownRuns: [{ run_id: 49086413334, head_sha: 'f0943dbd0', branch: 'main', conclusion: 'success' }] },
  });

  it('records the attempt with exact run, attempt, sha and conclusion', () => {
    expect(fns(plan, 'ci.record_attempt')[0].args).toMatchObject({
      p_run: 49093406209,
      p_attempt: 1,
      p_sha: 'd60b6a4ed2a7566948a07e814a8e18c079375d18',
      p_branch: 'main',
      p_event: 'push',
      p_conclusion: 'failure',
    });
  });

  it('records one failure per non-success job with platform in the scope and the job name intact', () => {
    const rows = fns(plan, 'ci.record_failure').map((o) => o.args);
    expect(rows.map((r) => r.p_job)).toHaveLength(5);
    const mac = rows.find((r) => r.p_job.startsWith('e2e (macos'));
    expect(mac.p_scope).toBe('main|macos|e2e');
    expect(mac.p_step).toBe('Run Playwright specs');
  });

  it('does not invent an infrastructure cause the evidence does not contain', () => {
    // The observer excerpt for macOS shard 1 shows only the retried filter-studio
    // test, not the terminal "Timed out waiting 1800s" line. With no marker the
    // class is unknown, and the baseline says how to find out.
    const mac = fns(plan, 'ci.record_failure').find((o) => o.args.p_job.startsWith('e2e (macos')).args;
    expect(mac.p_class).toBe('unknown');
    expect(JSON.parse(mac.p_baseline).nextExperiment).toMatch(/A\/B/);
  });

  it('gives the aggregate ci job the derived class and no episode', () => {
    const agg = fns(plan, 'ci.record_failure').find((o) => o.args.p_job === 'ci').args;
    expect(agg.p_class).toBe('derived');
    expect(fns(plan, 'ci.open_episode').map((o) => o.args.p_scope)).not.toContain('main|unknown|ci');
  });

  it('attributes a RANGE from the last green, never a commit', () => {
    const mac = fns(plan, 'ci.record_failure').find((o) => o.args.p_job.startsWith('e2e (macos')).args;
    const baseline = JSON.parse(mac.p_baseline);
    expect(baseline).toMatchObject({
      lastGreenRun: 49086413334,
      candidateRange: 'f0943dbd0..d60b6a4ed2a7566948a07e814a8e18c079375d18',
      attribution: 'range-only',
      confidence: 'range',
    });
  });

  it('has complete coverage because all five failed jobs carry captured evidence and a verified push range', () => {
    expect(plan.coverage[49093406209]).toEqual({ complete: true, reasons: [] });
    expect(plan.watermark.runId).toBe(49093406209);
  });
});

describe('false-attribution controls (PEMSG-682, PEMSG-759)', () => {
  it('carries a bisect firstBadCommit as an unverified claim, not as attribution', () => {
    const r = run(10, 'failure', 'bbb');
    const o = obs(r, [job('Unit', 'Run tests', 'Error: boom')], {
      rangeStatus: 'verified-push-boundary',
      commitsInPush: ['aaa', 'bbb'],
    });
    o.analysis.bisect = { status: 'found', firstBadCommit: 'bbb' };
    const plan = planLedger({ repo: REPO, workflowId: WF, observations: [o] });
    const baseline = JSON.parse(fns(plan, 'ci.record_failure')[0].args.p_baseline);
    expect(baseline.attribution).toBe('range-only');
    expect(baseline.bisectClaim).toEqual({ sha: 'bbb', status: 'unverified-observer-claim' });
    expect(plan.findings).toContainEqual(expect.objectContaining({ kind: 'bisect-claim-not-attributed', sha: 'bbb' }));
  });

  it('flags a bisect claim outside the verified push range', () => {
    const o = obs(run(11, 'failure', 'ccc'), [job('Unit', 'Run tests', 'Error: boom')]);
    o.analysis.bisect = { status: 'found', firstBadCommit: 'zzz-unrelated' };
    const plan = planLedger({ repo: REPO, workflowId: WF, observations: [o] });
    expect(plan.findings).toContainEqual(
      expect.objectContaining({ kind: 'bisect-claim-not-attributed', inPushRange: false })
    );
  });
});

describe('episodes, fingerprints and attempts', () => {
  const excerpt = '2026-12-13T09:57:41.7196320Z ##[error]  1) [Google Chrome] › e2e/a.spec.ts:563:3 › case took 4000ms';
  const jobA = (n) => job(`e2e (linux, ubuntu-latest, ${n}, 8, 35, x)`, 'Run Playwright specs', excerpt);

  it('gives the same fingerprint to the same failure on another shard, run and line number', () => {
    const moved = excerpt.replace(':563:3', ':571:3').replace('4000ms', '5200ms');
    expect(fingerprintOf(jobA(1), 'linux')).toBe(
      fingerprintOf(job(jobA(3).name, 'Run Playwright specs', moved), 'linux')
    );
  });

  it('gives a new independent signature a different fingerprint', () => {
    const other = job(
      jobA(1).name,
      'Run Playwright specs',
      '##[error]  1) [Google Chrome] › e2e/b.spec.ts:9:1 › other case'
    );
    expect(fingerprintOf(other, 'linux')).not.toBe(fingerprintOf(jobA(1), 'linux'));
  });

  it('reports a recurring fingerprint against an open episode and a new signature otherwise', () => {
    const fp = fingerprintOf(jobA(1), 'linux');
    const known = { ledger: { openEpisodes: [{ id: 7, scope_key: 'main|linux|e2e', fingerprint: fp }] } };
    const recurring = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [obs(run(20, 'failure', 'a'), [jobA(1)])],
      ...known,
    });
    expect(recurring.findings).toContainEqual(
      expect.objectContaining({ kind: 'recurring-fingerprint', fingerprint: fp })
    );
    const fresh = planLedger({ repo: REPO, workflowId: WF, observations: [obs(run(20, 'failure', 'a'), [jobA(1)])] });
    expect(fresh.findings).toContainEqual(expect.objectContaining({ kind: 'new-signature', fingerprint: fp }));
  });

  it('emits one open_episode per signature even when several shards fail identically', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [obs(run(20, 'failure', 'a'), [jobA(1), jobA(2), jobA(3)])],
    });
    expect(fns(plan, 'ci.record_failure')).toHaveLength(3);
    expect(fns(plan, 'ci.open_episode')).toHaveLength(3); // idempotent in the DB; planner keeps one finding
    expect(plan.findings.filter((f) => f.kind === 'new-signature')).toHaveLength(1);
  });

  it('collapses a duplicate (run, attempt) observation', () => {
    const o = obs(run(21, 'failure', 'a'), [jobA(1)]);
    const plan = planLedger({ repo: REPO, workflowId: WF, observations: [o, structuredClone(o)] });
    expect(fns(plan, 'ci.record_attempt')).toHaveLength(1);
    expect(plan.findings).toContainEqual({ kind: 'duplicate-observation', run: 21, attempt: 1 });
  });

  it('records a late failed attempt but opens no episode when the latest attempt is green', () => {
    const failed = obs(run(22, 'failure', 'a'), [jobA(1)]);
    const green = { run: { ...run(22, 'success', 'a'), attempt: 2 } };
    const plan = planLedger({ repo: REPO, workflowId: WF, observations: [green, failed] });
    expect(fns(plan, 'ci.record_attempt').map((o) => o.args.p_attempt)).toEqual([1, 2]);
    expect(fns(plan, 'ci.record_failure')).toHaveLength(1);
    expect(fns(plan, 'ci.open_episode')).toHaveLength(0);
    expect(plan.findings).toContainEqual(expect.objectContaining({ kind: 'superseded-failure-no-episode' }));
  });

  it('closes an open episode on a repaired green run, citing the run', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [{ run: run(30, 'success', 'g') }],
      ledger: { openEpisodes: [{ id: 7, scope_key: 'main|linux|e2e', fingerprint: 'x' }] },
    });
    expect(fns(plan, 'ci.close_episode')[0].args).toEqual({
      p_id: 7,
      p_evidence: 'green run 30 attempt 1 sha g',
    });
  });

  it('negative control: a cancelled run closes nothing', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [{ run: run(31, 'cancelled', 'g') }],
      ledger: { openEpisodes: [{ id: 7, scope_key: 'main|linux|e2e', fingerprint: 'x' }] },
    });
    expect(fns(plan, 'ci.close_episode')).toHaveLength(0);
  });
});

describe('classification', () => {
  it('names a literal infrastructure marker and prefers it as the fingerprint headline', () => {
    const j = job(
      'e2e (macos, macos-latest, 1, 2, 55, x)',
      'Run Playwright specs',
      [
        '2026-12-13T09:57:41Z ##[error]  1) [Google Chrome] › e2e/filter-studio-dialog.spec.ts:563:3 › 12 MP',
        '2026-12-13T10:05:36Z Timed out waiting 1800s for the test suite to run',
      ].join('\n')
    );
    expect(classifyJob(j).cls).toBe('infrastructure');
    expect(failureHeadline(j)).toMatch(/timed out waiting <n> for the test suite/i);
  });

  it('classes a cancelled job as cancelled and an unreadable one as incomplete coverage', () => {
    expect(classifyJob(job('x', 's', '', { conclusion: 'cancelled' })).cls).toBe('cancelled');
    expect(classifyJob(job('x', 's', '', { failureEvidence: { status: 'not-collected' } })).cls).toBe(
      'incomplete-coverage'
    );
  });

  it('normalises volatile tokens', () => {
    expect(normalizeLine('2026-12-13T09:57:41Z ##[error] case a1b2c3d4 at x.ts:12:3 took 4000ms run 49093406209')).toBe(
      'case <sha> at x.ts:# took <n> run #'
    );
  });
});

describe('coverage and watermark (incomplete is not green)', () => {
  it('does not advance past a cancelled run', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [
        { run: run(1, 'success', 'a') },
        { run: run(2, 'cancelled', 'b') },
        { run: run(3, 'success', 'c') },
      ],
    });
    expect(plan.watermark).toEqual({
      runId: 1,
      blockedBy: { runId: 2, reason: 'run-cancelled,missing-observer-artifact' },
    });
  });

  it('does not skip a run the reconcile scan lists but nothing observed', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [{ run: run(1, 'success', 'a') }, { run: run(3, 'success', 'c') }],
      expectedRunIds: [1, 2, 3],
    });
    expect(plan.watermark).toEqual({ runId: 1, blockedBy: { runId: 2, reason: 'no-observation' } });
  });

  it('blocks on a failed run with a missing observer artifact', () => {
    const plan = planLedger({ repo: REPO, workflowId: WF, observations: [{ run: run(5, 'failure', 'a') }] });
    expect(plan.coverage[5].reasons).toContain('missing-observer-artifact');
    expect(plan.watermark.runId).toBe(0);
  });

  it('blocks on a job whose evidence was not collected', () => {
    const o = obs(run(6, 'failure', 'a'), [
      job('Unit', 'Run tests', '', { failureEvidence: { status: 'not-collected' } }),
    ]);
    const plan = planLedger({ repo: REPO, workflowId: WF, observations: [o] });
    expect(plan.coverage[6].complete).toBe(false);
    expect(plan.watermark.runId).toBe(0);
  });

  it('blocks on an unverified push range', () => {
    const o = obs(run(7, 'failure', 'a'), [job('Unit', 'Run tests', '##[error] x')], { rangeStatus: 'flattened-tip' });
    expect(planLedger({ repo: REPO, workflowId: WF, observations: [o] }).coverage[7].reasons).toContain(
      'push-range-unverified:flattened-tip'
    );
  });

  it('lets a later green run on a descendant commit cover a cancelled gap, but only with ancestry evidence', () => {
    const observations = [{ run: run(2, 'cancelled', 'b') }, { run: run(3, 'success', 'c') }];
    const without = planLedger({ repo: REPO, workflowId: WF, observations });
    expect(without.watermark.runId).toBe(0);
    const withAncestry = planLedger({
      repo: REPO,
      workflowId: WF,
      observations,
      isAncestor: (a, b) => a === 'b' && b === 'c',
    });
    expect(withAncestry.watermark).toEqual({ runId: 3, blockedBy: null });
    const unrelated = planLedger({ repo: REPO, workflowId: WF, observations, isAncestor: () => false });
    expect(unrelated.watermark.runId).toBe(0);
  });

  it('records the runs without a verdict that sit between the last green and the failure', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [obs(run(10, 'failure', 'z'), [job('Unit', 'Run tests', '##[error] x')])],
      ledger: {
        knownRuns: [
          { run_id: 5, head_sha: 'g', branch: 'main', conclusion: 'success' },
          { run_id: 7, head_sha: 'm', branch: 'main', conclusion: 'cancelled' },
        ],
      },
    });
    const baseline = JSON.parse(fns(plan, 'ci.record_failure')[0].args.p_baseline);
    expect(baseline.interveningRunsWithoutVerdict).toEqual([7]);
    expect(baseline.candidateRange).toBe('g..z');
  });

  it('reports no comparable green rather than inventing one', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [obs(run(10, 'failure', 'z'), [job('Unit', 'Run tests', '##[error] x')])],
    });
    const baseline = JSON.parse(fns(plan, 'ci.record_failure')[0].args.p_baseline);
    expect(baseline).toMatchObject({ lastGreenSha: null, candidateRange: null, confidence: 'none' });
  });
});

describe('shadow-only boundary', () => {
  it('returns data and performs no I/O: the module never touches the network or a database', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'ci-ledger-shadow.mjs'), 'utf8');
    expect(src).not.toMatch(/\bfetch\(|child_process|supabase|process\.env/);
  });
});
