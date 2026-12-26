import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  classifyJob,
  failureHeadline,
  fingerprintOf,
  jobKindOf,
  main as cliMain,
  normalizeLine,
  observationFromArtifact,
  planFromArtifacts,
  planLedger,
  platformOf,
  testFingerprint,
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

it('plans separate episodes for named tests and deduplicates repeated headings', () => {
  const failed = job(
    'CI checks',
    'Run tests',
    'FAIL a.test.ts > first\nFAIL b.test.ts > second\nFAIL a.test.ts > first'
  );
  const plan = planLedger({
    repo: REPO,
    workflowId: WF,
    observations: [obs(run(42, 'failure', 'a'.repeat(40)), [failed])],
  });
  expect(fns(plan, 'ci.open_episode')).toHaveLength(2);
  const named = fns(plan, 'ci.record_failure')[0].details.namedFailures;
  expect(named.map((failure) => failure.fingerprint)).toEqual(
    fns(plan, 'ci.open_episode').map(({ args }) => args.p_fp)
  );
  expect(fns(plan, 'ci.record_failure').map(({ args }) => args.p_fp)).toEqual(
    fns(plan, 'ci.open_episode').map(({ args }) => args.p_fp)
  );
});

it('validates persisted names, preserves meaningful title numbers, and marks truncated coverage', () => {
  const failed = job('CI checks', 'Test', 'irrelevant');
  failed.failureEvidence.failures = [
    null,
    { identity: 'bad', source: 'untrusted' },
    { identity: 'a.test.ts > case 10ms', source: 'vitest-heading' },
    { identity: 'a.test.ts > case 20ms', source: 'vitest-heading' },
    { identity: 'a.test.ts > case 10ms', source: 'vitest-heading' },
  ];
  failed.failureEvidence.failuresTruncated = true;
  const plan = planLedger({
    repo: REPO,
    workflowId: WF,
    observations: [obs(run(44, 'failure', 'c'.repeat(40)), [failed])],
  });
  expect(fns(plan, 'ci.open_episode')).toHaveLength(0);
  expect(plan.coverage[44].complete).toBe(false);
  expect(plan.watermark.to).not.toBe(44);
  const details = plan.findings.find((finding) => finding.reason === 'invalid-named-failure-evidence').details;
  expect(details.namedFailuresTruncated).toBe(true);
  expect(details.namedFailuresInvalid).toBe(2);
  expect(new Set(details.namedFailures.map((failure) => failure.fingerprint)).size).toBe(2);
});

it('links the same named failure across jobs and recognizes replayed episodes', () => {
  const jobs = [
    job('CI checks', 'Test', 'FAIL scripts/shared.test.mjs > shared case'),
    job('Windows platform tests', 'Run script unit tests', 'FAIL scripts/shared.test.mjs > shared case'),
  ];
  const observation = obs(run(43, 'failure', 'b'.repeat(40)), jobs);
  const input = { repo: REPO, workflowId: WF, observations: [observation] };
  const first = planLedger(input);
  expect(first.findings.find((finding) => finding.kind === 'shared-test-signature').jobs).toHaveLength(2);
  const episodes = fns(first, 'ci.open_episode').map(({ args }, id) => ({
    id: id + 1,
    scope_key: args.p_scope,
    fingerprint: args.p_fp,
    last_seen_run_id: 43,
  }));
  const replay = planLedger({ ...input, ledger: { openEpisodes: episodes } });
  expect(replay.findings.filter((finding) => finding.kind === 'recurring-fingerprint')).toHaveLength(2);
  expect(replay.findings.filter((finding) => finding.kind === 'new-signature')).toHaveLength(0);
});

it('requires the source workflow identity when planning for the live observer', () => {
  const artifact = (workflow_id) => ({
    name: String(workflow_id),
    text: JSON.stringify({
      analysis: {
        run: {
          ...run(45, 'failure', 'd'.repeat(40)),
          run_attempt: 1,
          workflow_id,
          repository_full_name: REPO,
          head_repository_full_name: REPO,
        },
      },
    }),
  });
  const plan = planFromArtifacts({
    repo: REPO,
    workflowId: WF,
    requireWorkflowIdentity: true,
    artifacts: [artifact(WF), artifact(WF + 1), artifact(null)],
  });
  expect(plan.complete).toBe(false);
  expect(plan.refusedArtifacts).toHaveLength(2);
  expect(fns(plan, 'ci.record_attempt')).toHaveLength(1);
});

it('refuses foreign or incomplete artifacts in the strict observer path', () => {
  const source = {
    ...run(46, 'failure', 'e'.repeat(40)),
    run_attempt: 1,
    workflow_id: WF,
    repository_full_name: REPO,
    head_repository_full_name: REPO,
  };
  const artifact = (extra) => ({
    name: 'report',
    text: JSON.stringify({ analysis: { run: { ...source, ...extra } } }),
  });
  const plan = planFromArtifacts({
    repo: REPO,
    workflowId: WF,
    requireWorkflowIdentity: true,
    artifacts: [
      artifact({}),
      artifact({ repository_full_name: 'other/repo' }),
      artifact({ event: 'pull_request' }),
      artifact({ head_repository_full_name: '' }),
    ],
  });
  expect(plan.complete).toBe(false);
  expect(plan.refusedArtifacts).toHaveLength(3);
  expect(fns(plan, 'ci.record_attempt')).toHaveLength(1);
});

it('binds a strict artifact to the triggering run, attempt and SHA', () => {
  const source = {
    ...run(46, 'failure', 'e'.repeat(40)),
    workflow_id: WF,
    repository_full_name: REPO,
    head_repository_full_name: REPO,
  };
  const artifact = { name: 'report', text: JSON.stringify({ analysis: { run: { ...source, run_attempt: 1 } } }) };
  const expectedRun = { id: '46', attempt: '1', head_sha: source.head_sha };
  const plan = (binding) =>
    planFromArtifacts({
      repo: REPO,
      workflowId: WF,
      requireWorkflowIdentity: true,
      expectedRun: binding,
      artifacts: [artifact],
    });
  expect(plan(expectedRun).complete).toBe(true);
  expect(plan({ ...expectedRun, head_sha: source.head_sha.toUpperCase() }).complete).toBe(true);
  expect(plan({ id: '46' }).refusedArtifacts[0].reason).toMatch(/invalid expected run identity/);
  const impliedStrict = planFromArtifacts({
    repo: REPO,
    workflowId: WF,
    expectedRun,
    artifacts: [
      {
        name: 'foreign',
        text: JSON.stringify({ analysis: { run: { ...source, run_attempt: 1, workflow_id: WF + 1 } } }),
      },
    ],
  });
  expect(impliedStrict.complete).toBe(false);
  const missingAttempt = planFromArtifacts({
    repo: REPO,
    workflowId: WF,
    expectedRun,
    artifacts: [
      { name: 'missing', text: JSON.stringify({ analysis: { run: { ...source, run_attempt: undefined } } }) },
    ],
  });
  expect(missingAttempt.refusedArtifacts[0].reason).toMatch(/identity or attempt is missing/);
  for (const extra of [{ id: true }, { run_attempt: [1] }, { head_sha: [source.head_sha] }, { workflow_id: [WF] }]) {
    const result = planFromArtifacts({
      repo: REPO,
      workflowId: WF,
      expectedRun,
      artifacts: [{ name: 'malformed', text: JSON.stringify({ analysis: { run: { ...source, ...extra } } }) }],
    });
    expect(result.complete).toBe(false);
    expect(result.ops).toHaveLength(0);
  }
  for (const mismatch of [{ id: '47' }, { attempt: '2' }, { head_sha: 'f'.repeat(40) }]) {
    const result = plan({ ...expectedRun, ...mismatch });
    expect(result.complete).toBe(false);
    expect(result.refusedArtifacts[0].reason).toMatch(/expected run, attempt and head SHA/);
    expect(result.ops).toHaveLength(0);
  }
});

it('validates run binding flags through the CLI before planning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-shadow-cli-'));
  try {
    const file = join(dir, 'report.json');
    const sha = 'e'.repeat(40);
    writeFileSync(
      file,
      JSON.stringify({
        analysis: {
          run: {
            ...run(46, 'failure', sha),
            run_attempt: 1,
            workflow_id: WF,
            repository_full_name: REPO,
            head_repository_full_name: REPO,
          },
        },
      })
    );
    const invoke = (flags) => {
      const io = { out: '', err: '', stdout: { write: (s) => (io.out += s) }, stderr: { write: (s) => (io.err += s) } };
      const status = cliMain(['plan', '--repo', REPO, '--workflow-id', String(WF), ...flags, file], io);
      return { status, out: io.out, err: io.err };
    };
    const flags = ['--require-workflow-identity', '--run-id', '46', '--run-attempt', '1', '--head-sha', sha];
    expect(invoke(flags).status).toBe(0);
    expect(invoke([...flags.slice(0, -1), 'f'.repeat(40)]).status).toBe(1);
    for (const bad of [flags.slice(1), flags.slice(0, -2), [...flags.slice(0, -1), 'bad'], ['--run-id', '46']]) {
      const result = invoke(bad);
      expect(result.status).toBe(2);
      expect(result.out).toBe('');
      expect(result.err).toMatch(/run binding requires/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('recovers names from the excerpt when persisted entries are invalid and marks them unverified', () => {
  const failed = job('Unit', 'Test', 'FAIL tests/my suite.test.ts > case');
  failed.failureEvidence.failures = [{ identity: 'bad', source: 'invalid' }];
  const plan = planLedger({ repo: REPO, workflowId: WF, observations: [obs(run(51, 'failure', 'a'), [failed])] });
  const detail = plan.findings.find((finding) => finding.reason === 'invalid-named-failure-evidence').details;
  expect(detail.namedFailures).toEqual([
    expect.objectContaining({ identity: 'tests/my suite.test.ts > case', verification: 'unverified-log-heading' }),
  ]);
  expect(plan.coverage[51].complete).toBe(false);
  expect(fns(plan, 'ci.record_failure')).toHaveLength(0);
  expect(fns(plan, 'ci.open_episode')).toHaveLength(0);
});

it('keeps malformed lists and truncated legacy excerpts out of episode operations', () => {
  for (const evidence of [{ failures: {} }, { truncated: true }]) {
    const failed = job('Unit', 'Test', 'FAIL tests/a.test.ts > case');
    Object.assign(failed.failureEvidence, evidence);
    const plan = planLedger({ repo: REPO, workflowId: WF, observations: [obs(run(52, 'failure', 'a'), [failed])] });
    expect(plan.coverage[52].complete).toBe(false);
    expect(fns(plan, 'ci.record_failure')).toHaveLength(0);
    expect(fns(plan, 'ci.open_episode')).toHaveLength(0);
  }
});

it('emits values accepted by the ledger constraints and retains diagnostics outside RPC arguments', () => {
  const plan = planLedger({
    repo: REPO,
    workflowId: WF,
    observations: [
      obs(run(47, 'failure', 'f'.repeat(40)), [
        job('Unit', 'Test', 'FAIL a.test.ts > case'),
        job('Other', 'Test', '##[error] The runner has received a shutdown signal'),
      ]),
    ],
  });
  for (const { args, details } of fns(plan, 'ci.record_failure')) {
    expect(args.p_fp).toMatch(/^v[0-9]+:[a-f0-9]{16,64}$/);
    expect([
      'application_regression',
      'test_regression',
      'test_infra',
      'dependency',
      'build_config',
      'browser_specific',
      'environment',
      'flaky',
      'superseded',
      'unknown',
    ]).toContain(args.p_class);
    expect(['scoped-complete', 'partial', 'capped']).toContain(args.p_evidence);
    expect(['new', 'inherited', 'unknown']).toContain(args.p_baseline);
    expect(details.baseline).toBeDefined();
  }
  for (const { args } of fns(plan, 'ci.open_episode')) expect(args.p_fp).toMatch(/^v[0-9]+:[a-f0-9]{16,64}$/);
  expect(testFingerprint('case')).not.toBe(fingerprintOf(job('case', 'Test', 'case'), 'linux'));
});

it('treats a truncated legacy excerpt as incomplete even when it contains a test heading', () => {
  const failed = job('Unit', 'Test', 'FAIL a.test.ts > case');
  failed.failureEvidence.truncated = true;
  const plan = planLedger({ repo: REPO, workflowId: WF, observations: [obs(run(48, 'failure', 'a'), [failed])] });
  expect(plan.coverage[48].complete).toBe(false);
  expect(plan.watermark.runId).toBe(0);
});

it('keeps truncated unnamed evidence incomplete even when the full-log list is empty', () => {
  const failed = job('Unit', 'Test', 'Error: unnamed failure');
  Object.assign(failed.failureEvidence, { truncated: true, failures: [] });
  const plan = planLedger({ repo: REPO, workflowId: WF, observations: [obs(run(49, 'failure', 'a'), [failed])] });
  expect(plan.coverage[49].complete).toBe(false);
  expect(plan.watermark.runId).toBe(0);
});

it('does not close a named episode when only another shard passed', () => {
  const fp = testFingerprint('e2e/a.spec.ts > case');
  const green = {
    run: run(50, 'success', 'g'),
    jobs: [{ name: 'e2e (linux, ubuntu-latest, 2, 8)', conclusion: 'success' }],
  };
  const plan = planLedger({
    repo: REPO,
    workflowId: WF,
    observations: [green],
    ledger: {
      openEpisodes: [{ id: 1, scope_key: 'main|linux|e2e', fingerprint: fp, last_seen_run_id: 49 }],
    },
  });
  expect(fns(plan, 'ci.close_episode')).toHaveLength(0);
  expect(plan.findings).toContainEqual(
    expect.objectContaining({ kind: 'episode-close-candidate-needs-fingerprint-evidence' })
  );
});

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

  it('keeps truncated legacy failures diagnostic with platform and job names intact', () => {
    const rows = fns(plan, 'ci.record_failure').map((o) => o.args);
    expect(new Set(rows.map((r) => r.p_job)).size).toBe(2);
    expect(rows.some((r) => r.p_job.startsWith('e2e (macos'))).toBe(false);
    const mac = plan.findings.find((f) => f.details?.jobName?.startsWith('e2e (macos'));
    expect(mac.scope).toBe('main|macos|e2e');
    expect(mac.details.stepName).toBe('Run Playwright specs');
    expect(mac.reason).toBe('truncated-evidence-without-full-names');
  });

  it('does not invent an infrastructure cause the evidence does not contain', () => {
    // The observer excerpt for macOS shard 1 shows only the retried filter-studio
    // test, not the terminal "Timed out waiting 1800s" line. With no marker the
    // class is unknown, and the baseline says how to find out.
    const mac = plan.findings.find((f) => f.details?.jobName?.startsWith('e2e (macos'));
    expect(mac.classification).toBe('unknown');
    expect(mac.details.baseline.nextExperiment).toMatch(/A\/B/);
  });

  it('gives the aggregate ci job the derived class and no episode', () => {
    expect(fns(plan, 'ci.record_failure').some((o) => o.args.p_job === 'ci')).toBe(false);
    expect(plan.findings).toContainEqual(
      expect.objectContaining({ kind: 'job-without-actionable-failure', classification: 'derived' })
    );
    expect(fns(plan, 'ci.open_episode').map((o) => o.args.p_scope)).not.toContain('main|unknown|ci');
  });

  it('attributes a RANGE from the last green, never a commit', () => {
    const baseline = plan.findings.find((f) => f.details?.jobName?.startsWith('e2e (macos')).details.baseline;
    expect(baseline).toMatchObject({
      lastGreenRun: 49086413334,
      candidateRange: 'f0943dbd0..d60b6a4ed2a7566948a07e814a8e18c079375d18',
      attribution: 'range-only',
      confidence: 'range',
    });
  });

  it('keeps the legacy truncated excerpts as coverage gaps despite the verified push range', () => {
    expect(plan.coverage[49093406209].complete).toBe(false);
    expect(plan.coverage[49093406209].reasons).toEqual([
      expect.stringContaining('job-truncated-excerpt-without-full-log-identities:'),
      expect.stringContaining('job-truncated-excerpt-without-full-log-identities:'),
    ]);
    expect(plan.watermark.runId).not.toBe(49093406209);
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
    const baseline = fns(plan, 'ci.record_failure')[0].details.baseline;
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
    const fp = testFingerprint('e2e/a.spec.ts > case took 4000ms');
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
    expect(plan.findings).toContainEqual({ kind: 'duplicate-observation', run: 21, attempt: 1, kept: 'first' });
  });

  it('records a late failed attempt and keeps it UNRESOLVED when the latest attempt is green without job-level proof', () => {
    const failed = obs(run(22, 'failure', 'a'), [jobA(1)]);
    const green = { run: { ...run(22, 'success', 'a'), attempt: 2 } };
    const plan = planLedger({ repo: REPO, workflowId: WF, observations: [green, failed] });
    expect(fns(plan, 'ci.record_attempt').map((o) => o.args.p_attempt)).toEqual([1, 2]);
    // The historical failure stays recorded, and an aggregate green rerun does not suppress its episode.
    expect(fns(plan, 'ci.record_failure')).toHaveLength(1);
    expect(fns(plan, 'ci.open_episode')).toHaveLength(1);
    expect(plan.findings).toContainEqual(
      expect.objectContaining({
        kind: 'late-failure-coverage-unproven',
        reason: 'later-attempt-success',
        run: 22,
        attempt: 1,
        successorRun: 22,
        successorAttempt: 2,
      })
    );
    expect(plan.findings).not.toContainEqual(expect.objectContaining({ kind: 'superseded-failure-no-episode' }));
  });

  it('closes an open episode on a repaired green run, citing the run, when the same platform and job family passed', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [
        {
          run: run(30, 'success', 'g'),
          jobs: [
            {
              name: 'e2e (linux, ubuntu-latest, 1, 8, 35, x)',
              conclusion: 'success',
              passedFailureFingerprints: [testFingerprint('e2e/a.spec.ts > case')],
            },
          ],
        },
      ],
      ledger: {
        knownRuns: [{ run_id: 20, head_sha: 'g', branch: 'main', conclusion: 'failure' }],
        openEpisodes: [
          {
            id: 7,
            scope_key: 'main|linux|e2e',
            fingerprint: testFingerprint('e2e/a.spec.ts > case'),
            last_seen_run_id: 20,
          },
        ],
      },
    });
    expect(fns(plan, 'ci.close_episode')[0].args).toEqual({
      p_id: 7,
      p_evidence: 'green linux e2e in run 30 attempt 1 sha g',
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
    expect(failureHeadline(j).text).toMatch(/timed out waiting <n> for the test suite/i);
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

  it('review findings: only a LATER, GREEN, same-branch descendant covers a gap (PEWORK-310)', () => {
    const anc = () => true;
    const gap = { run: run(2, 'cancelled', 'b') };
    const watermark = (observations) =>
      planLedger({ repo: REPO, workflowId: WF, observations, isAncestor: anc }).watermark;
    // positive control
    expect(watermark([gap, { run: run(3, 'success', 'c') }])).toEqual({ runId: 3, blockedBy: null });
    // a later run that FAILED, even with complete evidence, proves nothing about the gap
    const failedLater = obs(run(3, 'failure', 'c'), [job('Unit', 'Run tests', '##[error] x')]);
    expect(planLedger({ repo: REPO, workflowId: WF, observations: [gap, failedLater] }).coverage[3].complete).toBe(
      true
    );
    expect(watermark([gap, failedLater]).blockedBy).toMatchObject({ runId: 2 });
    // a green run on another branch proves nothing about this branch
    const other = { run: run(3, 'success', 'c', { head_branch: 'feature/x' }) };
    expect(watermark([gap, other]).blockedBy).toMatchObject({ runId: 2 });
    // an EARLIER green run cannot cover a later gap
    expect(watermark([{ run: run(1, 'success', 'a') }, gap]).blockedBy).toMatchObject({ runId: 2 });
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
    const baseline = fns(plan, 'ci.record_failure')[0].details.baseline;
    expect(baseline.interveningRunsWithoutVerdict).toEqual([7]);
    expect(baseline.candidateRange).toBe('g..z');
  });

  it('reports no comparable green rather than inventing one', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [obs(run(10, 'failure', 'z'), [job('Unit', 'Run tests', '##[error] x')])],
    });
    const baseline = fns(plan, 'ci.record_failure')[0].details.baseline;
    expect(baseline).toMatchObject({ lastGreenSha: null, candidateRange: null, confidence: 'none' });
  });
});

describe('shadow-only boundary', () => {
  it('returns data and performs no I/O: the module never touches the network, a database or writes a file', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'ci-ledger-shadow.mjs'), 'utf8');
    const code = src
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('//'))
      .join('\n');
    expect(code).not.toMatch(
      /\bfetch\(|child_process|supabase|process\.env|writeFile|appendFile|mkdir|unlink|rmSync|\bspawn|\bexecSync|\bexecFile|node:https?|node:net/i
    );
  });
});

const LINUX_E2E = 'e2e (linux, ubuntu-latest, 1, 8, 35, x)';
const MAC_E2E = 'e2e (macos, macos-latest, 1, 8, 35, x)';
const greenWith = (id, sha, names, fingerprints = []) => ({
  run: run(id, 'success', sha),
  jobs: names.map((name) => ({ name, conclusion: 'success', passedFailureFingerprints: fingerprints })),
});
const failLinux = (id, sha, text = '##[error]  1) [Google Chrome] › e2e/a.spec.ts:1:1 › case') =>
  obs(run(id, 'failure', sha), [job(LINUX_E2E, 'Run Playwright specs', text)]);

describe('review findings: closing episodes needs a newer, job-level green', () => {
  const fp = testFingerprint('e2e/a.spec.ts > case');
  const ep = (extra = {}) => ({ id: 7, scope_key: 'main|macos|e2e', fingerprint: fp, last_seen_run_id: 50, ...extra });

  it('a late green OLDER than the last sighting closes nothing', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [greenWith(40, 'g', [MAC_E2E])],
      ledger: { openEpisodes: [ep()] },
    });
    expect(fns(plan, 'ci.close_episode')).toHaveLength(0);
    expect(plan.findings).toContainEqual(expect.objectContaining({ kind: 'green-not-newer-than-episode', run: 40 }));
  });

  it('a green run that never ran the episode job family closes nothing (skipped job is invisible in the artifact)', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [greenWith(60, 'g', [LINUX_E2E])],
      ledger: { openEpisodes: [ep()] },
    });
    expect(fns(plan, 'ci.close_episode')).toHaveLength(0);
    expect(plan.findings).toContainEqual(
      expect.objectContaining({ kind: 'episode-close-candidate-needs-fingerprint-evidence' })
    );
  });

  it('review findings: only a SUCCESSFUL job of the same platform AND family on the same branch closes (PEWORK-310)', () => {
    const closes = (observation) =>
      fns(
        planLedger({
          repo: REPO,
          workflowId: WF,
          observations: [observation],
          ledger: {
            knownRuns: [{ run_id: 50, head_sha: 'g', branch: 'main', conclusion: 'failure' }],
            openEpisodes: [ep()],
          },
        }),
        'ci.close_episode'
      ).length;
    // same platform, different job family
    expect(closes(greenWith(60, 'g', ['Unit tests (macos, macos-latest)']))).toBe(0);
    // same platform and family, but the job did not succeed
    for (const conclusion of ['failure', 'skipped', 'cancelled']) {
      const o = greenWith(60, 'g', [MAC_E2E]);
      o.jobs[0].conclusion = conclusion;
      expect(closes(o)).toBe(0);
    }
    // same platform and family on another branch
    const other = greenWith(60, 'g', [MAC_E2E]);
    other.run.head_branch = 'feature/x';
    expect(closes(other)).toBe(0);
    // positive control: the exact proof closes
    expect(closes(greenWith(60, 'g', [MAC_E2E]))).toBe(0);
    expect(closes(greenWith(60, 'g', [MAC_E2E], [fp]))).toBe(1);
  });

  it('review findings: the observer fallback receipt is not an observation (PEWORK-310)', () => {
    const fallback = {
      generatedAt: 'x',
      analysis: {
        status: 'diagnosis-unavailable',
        run: { id: '77', head_sha: 'abc', run_attempt: '1' },
        failedStage: 'analysis',
        reason: 'n/a',
      },
    };
    expect(() => observationFromArtifact(fallback)).toThrow(/diagnosis-unavailable|identity/);
    const noIdentity = { analysis: { run: { id: '78', run_attempt: 1 }, nonSuccessJobs: [], push: {} } };
    expect(() => observationFromArtifact(noIdentity)).toThrow(/identity/);
    const withIdentity = structuredClone(fallback);
    Object.assign(withIdentity.analysis.run, { conclusion: 'failure', head_branch: 'main', event: 'push' });
    expect(() => observationFromArtifact(withIdentity)).toThrow(/diagnosis-unavailable/);
    for (const k of ['conclusion', 'head_sha', 'head_branch', 'event']) {
      const a = structuredClone(fixture('run-49093406209-analysis.json'));
      delete (a.analysis ?? a).run[k];
      expect(() => observationFromArtifact(a)).toThrow(new RegExp(`identity missing: ${k}`));
    }
    const full = fixture('run-49093406209-analysis.json');
    expect(() => observationFromArtifact(full)).not.toThrow();
  });

  it('review findings: empty-string and whitespace-only identity fields are refused (PEWORK-310)', () => {
    for (const k of ['conclusion', 'head_sha']) {
      for (const bad of ['', ' ', '\t\n']) {
        const a = structuredClone(fixture('run-49093406209-analysis.json'));
        (a.analysis ?? a).run[k] = bad;
        expect(() => observationFromArtifact(a), `${k}=${JSON.stringify(bad)}`).toThrow(
          new RegExp(`identity missing: ${k}`)
        );
      }
    }
  });

  it('review findings: one refused artifact never aborts or hides in the batch (PEWORK-310)', () => {
    const good = fixture('run-49093406209-analysis.json');
    const fallback = {
      analysis: { status: 'diagnosis-unavailable', run: { id: '77', head_sha: 'abc', run_attempt: '1' } },
    };
    const out = planFromArtifacts({
      repo: REPO,
      workflowId: WF,
      artifacts: [
        { name: 'fallback.json', text: JSON.stringify(fallback) },
        { name: 'good.json', text: JSON.stringify(good) },
        { name: 'garbage.json', text: '{not json' },
        { name: 'gone.json', text: null, error: 'unreadable: ENOENT' },
      ],
    });
    expect(out.complete).toBe(false);
    expect(out.refusedArtifacts.map((r) => r.artifact)).toEqual(['fallback.json', 'garbage.json', 'gone.json']);
    expect(out.refusedArtifacts[0].reason).toMatch(/diagnosis-unavailable/);
    expect(out.refusedArtifacts[2].reason).toBe('unreadable: ENOENT');
    expect(out.findings.filter((f) => f.kind === 'artifact-refused')).toHaveLength(3);
    expect(out.ops.some((o) => o.fn === 'ci.record_attempt')).toBe(true); // the valid artifact is still planned
    const clean = planFromArtifacts({
      repo: REPO,
      workflowId: WF,
      artifacts: [{ name: 'good.json', text: JSON.stringify(good) }],
    });
    expect(clean.complete).toBe(true);
    expect(clean.refusedArtifacts).toEqual([]);
  });

  it('review findings: the plan CLI exits 1, names the refused artifact and still plans the rest (PEWORK-310)', () => {
    const good = join(import.meta.dirname, 'fixtures', 'ci-ledger', 'run-49093406209-analysis.json');
    const run = (files) => {
      const io = { stdout: { write: (t) => (io.out += t) }, stderr: { write: (t) => (io.err += t) }, out: '', err: '' };
      const status = cliMain(['plan', '--repo', REPO, '--workflow-id', String(WF), ...files], io);
      return { status, out: io.out, err: io.err };
    };
    const r = run([good, '/nonexistent/ci-analysis-1.json']);
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/refused artifact \/nonexistent\/ci-analysis-1\.json: unreadable/);
    const out = JSON.parse(r.out);
    expect(out.complete).toBe(false);
    expect(out.ops.some((o) => o.fn === 'ci.record_attempt')).toBe(true);
    const ok = run([good]);
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.out).complete).toBe(true);
  });

  it('review findings: CLI usage errors exit 2, never 1 (PEWORK-310)', () => {
    const good = join(import.meta.dirname, 'fixtures', 'ci-ledger', 'run-49093406209-analysis.json');
    const sink = () => {
      const io = { stdout: { write: () => {} }, stderr: { write: (t) => (io.err += t) }, err: '' };
      return io;
    };
    for (const argv of [
      [],
      ['bogus'],
      ['plan', '--repo', REPO, '--workflow-id', String(WF)],
      ['plan', '--repo', REPO, '--workflow-id', 'abc', good],
      ['plan', '--workflow-id', String(WF), good],
    ]) {
      const io = sink();
      expect(cliMain(argv, io), JSON.stringify(argv)).toBe(2);
      expect(io.err).toMatch(/usage|plan needs/);
    }
  });

  it('review findings: every valid artifact is planned next to a refusal (PEWORK-310)', () => {
    const mk = (id) => {
      const a = structuredClone(fixture('run-49093406209-analysis.json'));
      (a.analysis ?? a).run.id = String(id);
      return { name: `a${id}.json`, text: JSON.stringify(a) };
    };
    const out = planFromArtifacts({
      repo: REPO,
      workflowId: WF,
      artifacts: [mk(101), { name: 'bad.json', text: '{' }, mk(102), mk(103)],
    });
    expect(out.refusedArtifacts.map((r) => r.artifact)).toEqual(['bad.json']);
    expect(fns(out, 'ci.record_attempt').map((o) => o.args.p_run)).toEqual([101, 102, 103]);
  });

  it('review findings: an in-progress duplicate with an empty-string conclusion yields to a final one (PEWORK-310)', () => {
    const inProgress = obs(run(9, '', 'g'), []);
    const final = obs(run(9, 'failure', 'g'), [job(LINUX_E2E, 'Run Playwright specs', 'Error: boom')]);
    const plan = planLedger({ repo: REPO, workflowId: WF, observations: [inProgress, final] });
    expect(plan.findings).toContainEqual(
      expect.objectContaining({ kind: 'duplicate-observation', kept: 'final-conclusion' })
    );
  });

  it('a whole-run green with no job list is only a candidate, never a close', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [{ run: run(60, 'success', 'g') }],
      ledger: { openEpisodes: [ep()] },
    });
    expect(fns(plan, 'ci.close_episode')).toHaveLength(0);
  });

  it('a fail then a green for the same platform in ONE batch closes the episode it opened', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [
        failLinux(10, 'a'),
        {
          ...greenWith(11, 'b', [LINUX_E2E]),
          jobs: [
            {
              name: LINUX_E2E,
              conclusion: 'success',
              passedFailureFingerprints: [testFingerprint('e2e/a.spec.ts > case')],
            },
          ],
        },
      ],
      isAncestor: (a, b) => a === 'a' && b === 'b',
    });
    const openIdx = plan.ops.findIndex((o) => o.fn === 'ci.open_episode');
    const close = fns(plan, 'ci.close_episode')[0];
    expect(close.args.p_id).toEqual({ fromOpOrdinal: openIdx });
  });

  it('a signature that recurs after a close in the same batch is a NEW signature', () => {
    const fp = testFingerprint('e2e/a.spec.ts > case');
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [
        {
          ...greenWith(5, 'g', [LINUX_E2E]),
          jobs: [{ name: LINUX_E2E, conclusion: 'success', passedFailureFingerprints: [fp] }],
        },
        failLinux(10, 'a'),
      ],
      ledger: {
        knownRuns: [{ run_id: 3, head_sha: 'g', branch: 'main', conclusion: 'failure' }],
        openEpisodes: [{ id: 3, scope_key: 'main|linux|e2e', fingerprint: fp, last_seen_run_id: 3 }],
      },
    });
    expect(fns(plan, 'ci.close_episode')).toHaveLength(1);
    expect(plan.findings).toContainEqual(expect.objectContaining({ kind: 'new-signature', fingerprint: fp }));
  });

  it('a late failure older than a known descendant green still opens its episode, and says the green proved nothing', () => {
    const ledger = { knownRuns: [{ run_id: 8, head_sha: 'later', branch: 'main', conclusion: 'success' }] };
    const withAnc = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [failLinux(5, 'early')],
      ledger,
      isAncestor: (a, b) => a === 'early' && b === 'later',
    });
    // A known run carries only its conclusion and ancestry, which cannot show the named case ran and passed.
    expect(fns(withAnc, 'ci.open_episode')).toHaveLength(1);
    expect(withAnc.findings).toContainEqual(
      expect.objectContaining({
        kind: 'late-failure-coverage-unproven',
        reason: 'descendant-green',
        run: 5,
        successorRun: 8,
        scope: 'main|linux|e2e',
        fingerprint: testFingerprint('e2e/a.spec.ts > case'),
      })
    );
    expect(withAnc.findings).not.toContainEqual(expect.objectContaining({ kind: 'late-failure-already-repaired' }));
    const without = planLedger({ repo: REPO, workflowId: WF, observations: [failLinux(5, 'early')], ledger });
    expect(fns(without, 'ci.open_episode')).toHaveLength(1);
    // Without ancestry there is no successor to name, so no unproven-coverage finding is invented.
    expect(without.findings).not.toContainEqual(expect.objectContaining({ kind: 'late-failure-coverage-unproven' }));
  });

  it('a late attempt 1 failure whose attempt 2 the ledger already knows green stays unresolved', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [failLinux(5, 'a')],
      ledger: { knownRuns: [{ run_id: 5, head_sha: 'a', branch: 'main', conclusion: 'success', latest_attempt: 2 }] },
    });
    expect(fns(plan, 'ci.open_episode')).toHaveLength(1);
    expect(plan.findings).toContainEqual(
      expect.objectContaining({
        kind: 'late-failure-coverage-unproven',
        reason: 'later-attempt-success',
        successorAttempt: 2,
      })
    );
  });
});

describe('late failures and the same standard of proof as chronological closing (PEWORK-1294)', () => {
  const fp = testFingerprint('e2e/a.spec.ts > case');
  const SCOPE = 'main|linux|e2e';
  const rerunGreen = (jobs) => ({ run: { ...run(30, 'success', 'a'), attempt: 2 }, jobs });
  const greenJob = (name, fingerprints, conclusion = 'success') => ({
    name,
    conclusion,
    passedFailureFingerprints: fingerprints,
  });
  const failed = () => failLinux(30, 'a');
  const plan = (observations, extra = {}) => planLedger({ repo: REPO, workflowId: WF, observations, ...extra });

  it('suppresses the episode only for a rerun green with the named fingerprint passed in the same platform and family', () => {
    const result = plan([failed(), rerunGreen([greenJob(LINUX_E2E, [fp])])]);

    expect(fns(result, 'ci.record_failure')).toHaveLength(1);
    expect(fns(result, 'ci.open_episode')).toHaveLength(0);
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        kind: 'superseded-failure-no-episode',
        fingerprint: fp,
        proof: 'job-fingerprint',
        successorAttempt: 2,
      })
    );
    expect(result.findings).not.toContainEqual(expect.objectContaining({ kind: 'late-failure-coverage-unproven' }));
  });

  it.each([
    ['a different fingerprint passed', [greenJob(LINUX_E2E, [testFingerprint('other.spec.ts > x')])]],
    ['no fingerprint list at all', [{ name: LINUX_E2E, conclusion: 'success' }]],
    ['a green job of another platform', [greenJob(MAC_E2E, [fp])]],
    ['a green job of another job family', [greenJob('Unit tests (linux, ubuntu-latest)', [fp])]],
    ['a non-success job that lists the fingerprint', [greenJob(LINUX_E2E, [fp], 'failure')]],
    ['no jobs at all', []],
  ])('keeps the failure unresolved when the rerun green offers %s', (_label, jobs) => {
    const result = plan([failed(), rerunGreen(jobs)]);

    expect(fns(result, 'ci.record_failure')).toHaveLength(1);
    expect(fns(result, 'ci.open_episode')).toHaveLength(1);
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        kind: 'late-failure-coverage-unproven',
        reason: 'later-attempt-success',
        scope: SCOPE,
        fingerprint: fp,
        successorRun: 30,
        successorAttempt: 2,
      })
    );
  });

  it('gives the same answer whatever the order the failure and the green arrive in', () => {
    const jobs = [greenJob(LINUX_E2E, [])];
    const forward = plan([failed(), rerunGreen(jobs)]);
    const backward = plan([rerunGreen(jobs), failed()]);

    expect(fns(forward, 'ci.open_episode')).toHaveLength(1);
    expect(fns(backward, 'ci.open_episode')).toHaveLength(1);
    expect(fns(backward, 'ci.close_episode')).toHaveLength(0);
    // The planner orders observations itself, so the whole plan, not a selection of it, must be identical.
    expect(backward.ops).toEqual(forward.ops);
    expect(backward.findings).toEqual(forward.findings);
  });

  it('matches chronological processing: an earlier batch opened the episode, a later proofless green keeps it open', () => {
    const chronological = plan([rerunGreen([greenJob(LINUX_E2E, [])])], {
      ledger: { openEpisodes: [{ id: 3, scope_key: SCOPE, fingerprint: fp, last_seen_run_id: 29 }] },
    });
    const outOfOrder = plan([failed(), rerunGreen([greenJob(LINUX_E2E, [])])]);

    expect(fns(chronological, 'ci.close_episode')).toHaveLength(0);
    expect(chronological.findings).toContainEqual(
      expect.objectContaining({ kind: 'episode-close-candidate-needs-fingerprint-evidence', run: 30 })
    );
    expect(fns(outOfOrder, 'ci.close_episode')).toHaveLength(0);
    // Both end with the episode for this scope and fingerprint open.
    expect(fns(outOfOrder, 'ci.open_episode').map((op) => op.args.p_fp)).toEqual([fp]);
  });

  it('extends an episode that is already open instead of opening a second one, and still names the successor', () => {
    const result = plan([failed(), rerunGreen([])], {
      ledger: { openEpisodes: [{ id: 3, scope_key: SCOPE, fingerprint: fp, last_seen_run_id: 12 }] },
    });

    expect(result.findings).toContainEqual(expect.objectContaining({ kind: 'recurring-fingerprint', fingerprint: fp }));
    expect(result.findings).toContainEqual(expect.objectContaining({ kind: 'late-failure-coverage-unproven' }));
    expect(fns(result, 'ci.open_episode').map((op) => op.args.p_fp)).toEqual([fp]);
  });

  it('records one unproven finding per named failure fingerprint, not one per run', () => {
    const two =
      '##[error]  1) [Google Chrome] › e2e/a.spec.ts:1:1 › case\n##[error]  2) [Google Chrome] › e2e/b.spec.ts:1:1 › other';
    const result = plan([failLinux(30, 'a', two), rerunGreen([])]);

    const unproven = result.findings.filter((finding) => finding.kind === 'late-failure-coverage-unproven');
    expect(unproven.map((finding) => finding.fingerprint).sort()).toEqual(
      [testFingerprint('e2e/a.spec.ts > case'), testFingerprint('e2e/b.spec.ts > other')].sort()
    );
  });

  it('closes nothing and invents no proof for a failure whose descendant green is known only by conclusion', () => {
    const ledger = { knownRuns: [{ run_id: 40, head_sha: 'later', branch: 'main', conclusion: 'success' }] };
    const result = plan([failLinux(30, 'a')], { ledger, isAncestor: (a, b) => a === 'a' && b === 'later' });

    expect(fns(result, 'ci.close_episode')).toHaveLength(0);
    expect(fns(result, 'ci.open_episode')).toHaveLength(1);
    expect(result.findings).toContainEqual(
      expect.objectContaining({ kind: 'late-failure-coverage-unproven', reason: 'descendant-green', successorRun: 40 })
    );
  });

  it('opens the episode for an earlier failed attempt whose latest attempt also failed, beside a descendant green', () => {
    const attempt2 = { run: { ...run(30, 'failure', 'a'), attempt: 2 }, jobs: [] };
    const ledger = { knownRuns: [{ run_id: 40, head_sha: 'later', branch: 'main', conclusion: 'success' }] };
    const result = plan([failed(), attempt2], { ledger, isAncestor: () => true });

    expect(fns(result, 'ci.open_episode').map((op) => op.args.p_fp)).toEqual([fp]);
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        kind: 'late-failure-coverage-unproven',
        reason: 'descendant-green',
        attempt: 1,
        successorRun: 40,
      })
    );
    expect(result.findings).not.toContainEqual(expect.objectContaining({ kind: 'superseded-failure-no-episode' }));
  });

  it('does not report a descendant green as unproven when the same failure is already named for a later attempt', () => {
    const ledger = { knownRuns: [{ run_id: 40, head_sha: 'later', branch: 'main', conclusion: 'success' }] };
    const result = plan([failed(), rerunGreen([])], { ledger, isAncestor: () => true });

    const unproven = result.findings.filter((finding) => finding.kind === 'late-failure-coverage-unproven');
    expect(unproven).toHaveLength(1);
    expect(unproven[0].reason).toBe('later-attempt-success');
  });
});

describe('job status and same-run attempt ordering (PEWORK-1294)', () => {
  const fp = testFingerprint('e2e/a.spec.ts > case');
  const openEpisode = { id: 3, scope_key: 'main|linux|e2e', fingerprint: fp, last_seen_run_id: 29 };
  const proofJob = (extra = {}) => ({
    name: LINUX_E2E,
    conclusion: 'success',
    passedFailureFingerprints: [fp],
    ...extra,
  });
  const attempt = (number, conclusion, jobs) => ({ run: { ...run(30, conclusion, 'a'), attempt: number }, jobs });
  const knownRuns = [{ run_id: 29, head_sha: 'a', branch: 'main', conclusion: 'failure' }];
  const plan = (observations, extra = {}) => planLedger({ repo: REPO, workflowId: WF, observations, ...extra });

  it.each(['in_progress', 'queued', 'cancelled', '', null])(
    'accepts no proof from a success-concluded job whose status is %j',
    (status) => {
      const late = plan([failLinux(30, 'a'), attempt(2, 'success', [proofJob({ status })])]);
      const chronological = plan([attempt(1, 'success', [proofJob({ status })])], {
        ledger: { openEpisodes: [openEpisode] },
      });

      expect(fns(late, 'ci.open_episode')).toHaveLength(1);
      expect(late.findings).not.toContainEqual(expect.objectContaining({ kind: 'superseded-failure-no-episode' }));
      expect(fns(chronological, 'ci.close_episode')).toHaveLength(0);
    }
  );

  it.each([
    ['completed', { status: 'completed' }],
    ['absent', {}],
  ])('accepts proof from a success-concluded job whose status is %s', (_label, extra) => {
    const late = plan([failLinux(30, 'a'), attempt(2, 'success', [proofJob(extra)])]);
    const chronological = plan([attempt(1, 'success', [proofJob(extra)])], {
      ledger: { openEpisodes: [openEpisode], knownRuns },
    });

    expect(fns(late, 'ci.open_episode')).toHaveLength(0);
    expect(fns(chronological, 'ci.close_episode')).toHaveLength(1);
  });

  it('lets a proven attempt 2 success close an attempt 1 failure in either arrival order', () => {
    const failure = failLinux(30, 'a');
    const success = attempt(2, 'success', [proofJob({ status: 'completed' })]);
    const forward = plan([failure, success], { ledger: { openEpisodes: [openEpisode], knownRuns } });
    const backward = plan([success, failure], { ledger: { openEpisodes: [openEpisode], knownRuns } });

    expect(backward.ops).toEqual(forward.ops);
    expect(backward.findings).toEqual(forward.findings);
    expect(fns(forward, 'ci.open_episode')).toHaveLength(0);
    expect(fns(forward, 'ci.close_episode')).toHaveLength(1);
  });

  it('does not let an attempt 1 success close anything when attempt 2 failed, in either arrival order', () => {
    const success = attempt(1, 'success', [proofJob({ status: 'completed' })]);
    const base = failLinux(30, 'a');
    const failure = { ...base, run: { ...base.run, attempt: 2 } };
    const forward = plan([success, failure], { ledger: { openEpisodes: [openEpisode] } });
    const backward = plan([failure, success], { ledger: { openEpisodes: [openEpisode] } });

    expect(backward.ops).toEqual(forward.ops);
    expect(backward.findings).toEqual(forward.findings);
    expect(fns(forward, 'ci.close_episode')).toHaveLength(0);
    expect(fns(forward, 'ci.open_episode').map((op) => op.args.p_fp)).toEqual([fp]);
  });
});

describe('review findings: only the authoritative workflow, event and repository count', () => {
  const ledger = { openEpisodes: [{ id: 7, scope_key: 'main|linux|e2e', fingerprint: 'x', last_seen_run_id: 1 }] };

  it('a pull_request run on a branch named main is quarantined: no ops, no close, no lastGreen', () => {
    const pr = { ...greenWith(60, 'g', [LINUX_E2E]), run: run(60, 'success', 'g', { event: 'pull_request' }) };
    const plan = planLedger({ repo: REPO, workflowId: WF, observations: [pr], ledger });
    expect(plan.ops).toHaveLength(0);
    expect(plan.findings).toContainEqual(
      expect.objectContaining({ kind: 'quarantined-observation', reason: 'event-not-authoritative:pull_request' })
    );
  });

  it('a fork run, another workflow and another repo are quarantined', () => {
    const mk = (extra) => ({ run: run(61, 'success', 'g', extra) });
    for (const [extra, reason] of [
      [{ head_repository_full_name: 'someone/ph', repository_full_name: REPO }, 'fork-run'],
      [{ workflow_id: 999 }, 'other-workflow'],
      [{ repository_full_name: 'other/repo' }, 'other-repository'],
    ]) {
      const plan = planLedger({ repo: REPO, workflowId: WF, observations: [mk(extra)] });
      expect(plan.ops).toHaveLength(0);
      expect(plan.findings[0]).toMatchObject({ kind: 'quarantined-observation', reason });
    }
  });

  it('a non-push green known to the ledger is not a last-known-good baseline', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [failLinux(70, 'z')],
      ledger: {
        knownRuns: [{ run_id: 65, head_sha: 'pr', branch: 'main', conclusion: 'success', event: 'pull_request' }],
      },
    });
    expect(fns(plan, 'ci.record_failure')[0].details.baseline.lastGreenSha).toBeNull();
  });
});

describe('review findings: incomplete is never complete', () => {
  it('a failed run whose job list is empty blocks the watermark', () => {
    const o = obs(run(5, 'failure', 'a'), []);
    const plan = planLedger({ repo: REPO, workflowId: WF, observations: [o] });
    expect(plan.coverage[5].reasons).toContain('no-failed-jobs-listed');
    expect(plan.watermark.runId).toBe(0);
  });

  it('an absent push range is a gap, not a pass', () => {
    const o = obs(run(5, 'failure', 'a'), [job('Unit', 'Run tests', '##[error] x')], {});
    expect(planLedger({ repo: REPO, workflowId: WF, observations: [o] }).coverage[5].reasons).toContain(
      'push-range-unverified:absent'
    );
  });

  it('a lone aggregate ci failure is not derived: it is a coverage gap', () => {
    const lone = obs(run(5, 'failure', 'a'), [job('ci', 'Enforce required checks', '##[error] needs failed')]);
    const plan = planLedger({ repo: REPO, workflowId: WF, observations: [lone] });
    expect(fns(plan, 'ci.record_failure')).toHaveLength(0);
    expect(plan.findings).toContainEqual(
      expect.objectContaining({ kind: 'job-without-actionable-failure', classification: 'incomplete-coverage' })
    );
    expect(plan.coverage[5].complete).toBe(false);
  });

  it('an expected run known only to the ledger as cancelled blocks, and string ids still match', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [{ run: run(3, 'success', 'c') }],
      ledger: { knownRuns: [{ run_id: 2, head_sha: 'b', branch: 'main', conclusion: 'cancelled' }] },
      expectedRunIds: ['2', '3'],
    });
    expect(plan.watermark).toEqual({ runId: 0, blockedBy: { runId: 2, reason: 'ledger-known-conclusion:cancelled' } });
    const covered = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [{ run: run(3, 'success', 'c') }],
      ledger: { knownRuns: [{ run_id: 2, head_sha: 'b', branch: 'main', conclusion: 'cancelled' }] },
      expectedRunIds: ['2', '3'],
      isAncestor: (a, b) => a === 'b' && b === 'c',
    });
    expect(covered.watermark).toEqual({ runId: 3, blockedBy: null });
  });

  it('prefers the final observation over an in-progress duplicate', () => {
    const inProgress = { run: run(9, null, 'a') };
    const done = { run: run(9, 'success', 'a') };
    const plan = planLedger({ repo: REPO, workflowId: WF, observations: [inProgress, done] });
    expect(fns(plan, 'ci.record_attempt')[0].args.p_conclusion).toBe('success');
  });

  it('a rewritten branch: a last green that is not an ancestor gives no range', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [failLinux(70, 'z')],
      ledger: { knownRuns: [{ run_id: 60, head_sha: 'old-history', branch: 'main', conclusion: 'success' }] },
      isAncestor: () => false,
    });
    expect(fns(plan, 'ci.record_failure')[0].details.baseline).toMatchObject({
      lastGreenSha: null,
      confidence: 'none',
    });
  });
});

describe('review findings: fingerprints and classification', () => {
  const f = (text, name = LINUX_E2E, step = 'Run Playwright specs') => fingerprintOf(job(name, step, text), 'linux');

  it('keeps ordinary numbers: received 500 and received 404 are different failures', () => {
    expect(f('##[error] expected 200 received 500')).not.toBe(f('##[error] expected 200 received 404'));
    expect(f('##[error] 12 MP case')).not.toBe(f('##[error] 24 MP case'));
  });

  it('two unrecognised excerpts in the same step do not share a fingerprint', () => {
    const a = failureHeadline(job('Unit', 'tsc', 'src/a.ts(3,1): error TS2345: bad'));
    const b = failureHeadline(job('Unit', 'tsc', 'src/b.ts(9,2): error TS2322: worse'));
    expect(a.source).toBe('tail-fallback');
    expect(f('src/a.ts(3,1): error TS2345: bad', 'Unit', 'tsc')).not.toBe(
      f('src/b.ts(9,2): error TS2322: worse', 'Unit', 'tsc')
    );
    expect(a.text).not.toBe(b.text);
  });

  it('records when there is no headline at all, because the fingerprint is then coarse', () => {
    const plan = planLedger({
      repo: REPO,
      workflowId: WF,
      observations: [obs(run(5, 'failure', 'a'), [job('Unit', 'Run tests', '')])],
    });
    expect(plan.findings).toContainEqual(expect.objectContaining({ kind: 'no-headline-fingerprint-is-coarse' }));
  });

  it('a product failure with a stray "The operation was canceled." or a globalTimeout config echo stays unknown', () => {
    const text = [
      '##[error]  1) [Google Chrome] › e2e/a.spec.ts:1:1 › case',
      'The operation was canceled.',
      'globalTimeout: 1800000 (playwright.config.ts)',
    ].join('\n');
    expect(classifyJob(job(LINUX_E2E, 'Run Playwright specs', text)).cls).toBe('unknown');
    const title = '##[error]  1) [Google Chrome] › e2e/a.spec.ts:1:1 › lost communication with the server banner shows';
    expect(classifyJob(job(LINUX_E2E, 'Run Playwright specs', title)).cls).toBe('unknown');
  });

  it('every infrastructure marker matches its real line and not a title or config echo containing the words (PEWORK-310)', () => {
    const phrases = [
      ['Timed out waiting 1800s for the test suite to run', false],
      ['The runner has received a shutdown signal', false],
      ['No hosted runner available', true],
      ['lost communication with the server', true],
      ['ENOSPC: no space left on device', true],
    ];
    const T = '##[error]  1) [Google Chrome] › e2e/a.spec.ts:1:1 › case';
    const cls = (text) => classifyJob(job(LINUX_E2E, 'Run Playwright specs', text)).cls;
    for (const [phrase, needsErrorPrefix] of phrases) {
      const real = needsErrorPrefix || phrase.startsWith('Timed') ? `##[error]${phrase}` : phrase;
      expect(cls(`${T}\n${real}`)).toBe('infrastructure');
      // a numbered test title that merely contains the words
      expect(cls(`${T} › ${phrase} banner\n##[error]  2) [Chrome] › x › ${phrase}`)).toBe('unknown');
      // a config / log echo that merely contains the words mid-line
      expect(cls(`${T}\nconfig echo: ${phrase}`)).toBe('unknown');
      // the words on a numbered failure line
      expect(cls(`##[error]  3) ${phrase}`)).toBe('unknown');
    }
  });

  it('platform comes from runner labels before the job name; shard-suffixed names share a kind', () => {
    expect(platformOf({ name: 'Cross-compile windows binary', labels: ['ubuntu-latest'] })).toBe('linux');
    expect(jobKindOf({ name: 'e2e-shard-3' })).toBe(jobKindOf({ name: 'e2e-shard-1' }));
    expect(jobKindOf({ name: '(odd) job 4' })).not.toBe('unnamed-job');
  });

  it('a hex-looking word is not a sha', () => {
    expect(normalizeLine('the defaced face')).toBe('the defaced face');
  });
});

describe('a repaired green must contain the failed commit (PEWORK-1470)', () => {
  const fp = testFingerprint('e2e/a.spec.ts > case');
  const episode = { id: 3, scope_key: 'main|linux|e2e', fingerprint: fp, last_seen_run_id: 20 };
  const failedRun = { run_id: 20, head_sha: 'bad', branch: 'main', conclusion: 'failure' };
  const green = (id, sha) => greenWith(id, sha, [LINUX_E2E], [fp]);
  const descends = (a, b) => a === 'bad' && b === 'fix';
  const plan = (observations, { openEpisodes = [episode], knownRuns = [failedRun], ...extra } = {}) =>
    planLedger({ repo: REPO, workflowId: WF, observations, ledger: { openEpisodes, knownRuns }, ...extra });
  const keptOpen = (result, reason) => {
    expect(fns(result, 'ci.close_episode')).toHaveLength(0);
    expect(result.findings).toContainEqual(
      expect.objectContaining({ kind: 'episode-close-candidate-needs-ancestry-evidence', reason, episode: 3, run: 30 })
    );
  };

  it('keeps the episode open for a newer green on an unrelated commit', () => {
    keptOpen(plan([green(30, 'other')], { isAncestor: descends }), 'not-a-known-descendant');
  });

  it('closes on a known descendant of the failed commit', () => {
    expect(fns(plan([green(30, 'fix')], { isAncestor: descends }), 'ci.close_episode')).toHaveLength(1);
  });

  it('closes on a later run of the same commit without an ancestry callback', () => {
    expect(fns(plan([green(30, 'bad')]), 'ci.close_episode')).toHaveLength(1);
  });

  it('keeps the episode open when ancestry is unknown', () => {
    keptOpen(plan([green(30, 'fix')]), 'ancestry-unavailable');
    for (const answer of [undefined, null, 'yes', 1]) {
      keptOpen(plan([green(30, 'fix')], { isAncestor: () => answer }), 'not-a-known-descendant');
    }
  });

  it('keeps the episode open, without aborting the plan, when the ancestry lookup fails', () => {
    const isAncestor = () => {
      throw new Error('git unavailable');
    };
    const result = plan([failLinux(25, 'bad'), green(30, 'fix')], {
      knownRuns: [failedRun, { run_id: 24, head_sha: 'old', branch: 'main', conclusion: 'success' }],
      isAncestor,
    });

    keptOpen(result, 'ancestry-error');
    expect(result.watermark).toBeDefined();
  });

  it.each([
    ['the failing run is not known', { knownRuns: [] }],
    ['the failing run has no SHA', { knownRuns: [{ ...failedRun, head_sha: undefined }] }],
    ['the episode records no last sighting', { openEpisodes: [{ ...episode, last_seen_run_id: undefined }] }],
    ['the failing run is not authoritative', { knownRuns: [{ ...failedRun, event: 'pull_request' }] }],
  ])('keeps the episode open when %s', (_label, ledger) => {
    keptOpen(plan([green(30, 'fix')], { ...ledger, isAncestor: () => true }), 'prior-failure-sha-unknown');
  });

  it('still needs the named fingerprint on a descendant green', () => {
    const result = plan([greenWith(30, 'fix', [LINUX_E2E])], { isAncestor: descends });

    expect(fns(result, 'ci.close_episode')).toHaveLength(0);
    expect(result.findings).toContainEqual(
      expect.objectContaining({ kind: 'episode-close-candidate-needs-fingerprint-evidence' })
    );
  });

  it('judges a green against the newest sighting, not the first one', () => {
    keptOpen(plan([failLinux(25, 'moved'), green(30, 'fix')], { isAncestor: descends }), 'not-a-known-descendant');
    // An older sighting that arrives late does not replace the newer failed commit.
    expect(
      fns(plan([failLinux(15, 'moved'), green(30, 'fix')], { isAncestor: descends }), 'ci.close_episode')
    ).toHaveLength(1);
  });

  it.each([
    ['an unrelated', false, 0],
    ['a descendant', true, 1],
  ])('gives %s green the same verdict in one batch and across batches', (_label, related, closes) => {
    const isAncestor = () => related;
    const together = plan([green(30, 'fix'), failLinux(20, 'bad')], { openEpisodes: [], knownRuns: [], isAncestor });
    const apart = plan([green(30, 'fix')], { isAncestor });

    expect(fns(together, 'ci.open_episode')).toHaveLength(1);
    expect(fns(together, 'ci.close_episode')).toHaveLength(closes);
    expect(fns(apart, 'ci.close_episode')).toHaveLength(closes);
  });

  it('does not let a later attempt that reports another commit suppress the late failure', () => {
    const rerun = green(30, 'other');
    rerun.run.attempt = 2;
    const result = plan([failLinux(30, 'bad'), rerun], { openEpisodes: [], knownRuns: [] });

    expect(fns(result, 'ci.open_episode')).toHaveLength(1);
    expect(result.findings).toContainEqual(
      expect.objectContaining({ kind: 'late-failure-coverage-unproven', reason: 'later-attempt-success' })
    );
  });
});
