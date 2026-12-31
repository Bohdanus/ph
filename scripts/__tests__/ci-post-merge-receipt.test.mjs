import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mapChangedPaths, pathMatches, planReceipt } from '../ci-post-merge-receipt.mjs';

// PEWORK-285. Job names and the 3x8 e2e matrix mirror the real ci.yml run 49111752710.
const { rules } = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'ci-post-merge', 'ph-contract.json'), 'utf8')
);
const SHA = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
const REPO = 'Bohdanus/ph';
const WF = 7;

const PLATFORMS = [
  ['linux', 'ubuntu-latest'],
  ['macos', 'macos-latest'],
  ['windows', 'windows-latest'],
];

/** Full job list of one attempt; `override(name)` can change a conclusion, `drop(name)` can remove a job. */
function jobs({ override = () => undefined, drop = () => false, extra = [] } = {}) {
  const list = [
    'validate-dispatch',
    'Capture main push boundary',
    'CI checks',
    'e2e-unit',
    'Windows platform tests (long)',
    'Windows platform tests (rest)',
    'audit',
  ].map((name) => ({ name, conclusion: 'success', status: 'completed', labels: [] }));
  for (const [p, os] of PLATFORMS) {
    for (let s = 1; s <= 8; s++) {
      list.push({
        name: `e2e (${p}, ${os}, ${s}, 8, 40, npm run test:e2e:install)`,
        conclusion: 'success',
        status: 'completed',
        labels: [],
      });
    }
  }
  return [...list, ...extra]
    .filter((j) => !drop(j.name))
    .map((j) => ({ ...j, conclusion: override(j.name) ?? j.conclusion }));
}

function obs({
  id = 1000,
  attempt = 1,
  sha = SHA,
  conclusion = 'success',
  status = 'completed',
  jobList = jobs(),
  complete = true,
  ...rest
} = {}) {
  return {
    run: {
      id,
      run_attempt: attempt,
      head_sha: sha,
      head_branch: 'main',
      event: 'push',
      status,
      conclusion,
      workflow_id: WF,
      repository_full_name: REPO,
      head_repository_full_name: REPO,
      ...rest,
    },
    jobs: jobList,
    jobsComplete: complete,
    jobsTotal: jobList?.length,
  };
}

const batch = (over = {}) => ({
  acceptedSha: SHA,
  originMainSha: SHA,
  mirrorMainSha: SHA,
  changedPaths: ['src/tools/brush.ts', 'e2e/brush.spec.ts'],
  reverted: false,
  ...over,
});

const plan = (over = {}) =>
  planReceipt({ repo: REPO, workflowId: WF, rules, batch: batch(), observations: [obs()], ...over });

describe('mapChangedPaths', () => {
  it('maps exact files, directory prefixes and reports unmapped paths', () => {
    const m = mapChangedPaths(['docs/a.md', 'src/x.ts', 'weird/unknown.bin'], rules);
    expect(m.invariants.map((i) => i.id)).toEqual(['browser-e2e', 'docs-only', 'static-and-unit', 'windows-platform']);
    expect(m.unmapped).toEqual(['weird/unknown.bin']);
    expect(pathMatches('*', 'anything')).toBe(true);
    expect(pathMatches('src/', 'srcx/a')).toBe(false);
  });
});

describe('planReceipt: positive verification', () => {
  it('verifies a fully green run only with exact discovered-and-passed coverage', () => {
    const r = plan();
    expect(r.current).toMatchObject({ verdict: 'verified', runId: 1000, attempt: 1, flags: [] });
    expect(
      r.receipts[0].invariants
        .find((i) => i.id === 'browser-e2e')
        .requires.map((c) => [c.platform, c.discovered, c.passed])
    ).toEqual([
      ['linux', 8, 8],
      ['macos', 8, 8],
      ['windows', 8, 8],
    ]);
    expect(r.writes).toEqual([]);
  });

  it('does not verify a green run when a required shard job was skipped (skipped discovery)', () => {
    const skipped = jobs({
      override: (n) => (n.startsWith('e2e (macos') && n.includes(', 3, 8,') ? 'skipped' : undefined),
    });
    const r = plan({ observations: [obs({ jobList: skipped })] });
    expect(r.current.verdict).toBe('incomplete');
    expect(r.current.reasons).toContain('invariant-incomplete:browser-e2e');
  });

  it('does not verify a green run when a shard job is absent (fewer jobs than the contract expects)', () => {
    const missing = jobs({ drop: (n) => n.startsWith('e2e (windows') && n.includes(', 8, 8,') });
    const r = plan({ observations: [obs({ jobList: missing })] });
    expect(r.current.verdict).toBe('incomplete');
    const win = r.receipts[0].invariants
      .find((i) => i.id === 'browser-e2e')
      .requires.find((c) => c.platform === 'windows');
    expect(win).toMatchObject({ status: 'missing-jobs', discovered: 7, expected: 8 });
  });

  it('does not let a duplicated job listing inflate coverage', () => {
    const dup = jobs({ extra: [{ name: 'CI checks', conclusion: 'success', status: 'completed', labels: [] }] });
    expect(plan({ observations: [obs({ jobList: dup })] }).current.verdict).toBe('verified');
    const tooFew = jobs({
      drop: (n) => n === 'CI checks',
      extra: [{ name: 'e2e-unit', conclusion: 'success', status: 'completed' }],
    });
    expect(plan({ observations: [obs({ jobList: tooFew })] }).current.verdict).toBe('incomplete');
  });

  it('is `failed`, never verified, on a red run, and flags when the required invariants themselves passed', () => {
    const red = jobs({
      override: (n) => (n === 'E2E skip baseline' ? 'failure' : undefined),
      extra: [{ name: 'E2E skip baseline', conclusion: 'success', status: 'completed' }],
    });
    const r = plan({ observations: [obs({ conclusion: 'failure', jobList: red })] });
    expect(r.current.verdict).toBe('failed');
    expect(r.current.flags).toContain('required-invariants-passed-on-red-run');
    const hurt = jobs({
      override: (n) => (n.startsWith('e2e (windows') && n.includes(', 2, 8,') ? 'failure' : undefined),
    });
    const r2 = plan({ observations: [obs({ conclusion: 'failure', jobList: hurt })] });
    expect(r2.current.verdict).toBe('failed');
    expect(r2.current.flags).not.toContain('required-invariants-passed-on-red-run');
  });

  it('treats a cancelled run as incomplete and an in-flight run as pending', () => {
    expect(plan({ observations: [obs({ conclusion: 'cancelled' })] }).current).toMatchObject({ verdict: 'incomplete' });
    expect(plan({ observations: [obs({ status: 'in_progress', conclusion: null })] }).current).toMatchObject({
      verdict: 'pending',
    });
  });

  it('fails closed with a missing or truncated attempt job list (no newest-job fallback)', () => {
    expect(plan({ observations: [obs({ jobList: null })] }).current.reasons).toContain('attempt-job-list-missing');
    expect(plan({ observations: [obs({ complete: false })] }).current.reasons).toContain('attempt-job-list-incomplete');
    const o = obs();
    o.jobsTotal = o.jobs.length + 3;
    expect(plan({ observations: [o] }).current.verdict).toBe('incomplete');
  });
});

describe('planReceipt: batch gates', () => {
  it('blocks verification on an unknown path and on empty changed paths', () => {
    const r = plan({ batch: batch({ changedPaths: ['src/a.ts', 'mystery/file.bin'] }) });
    expect(r.current).toMatchObject({ verdict: 'incomplete' });
    expect(r.current.reasons).toContain('unknown-path:mystery/file.bin');
    expect(r.current.flags).toContain('ci-green-but-batch-blocked');
    expect(plan({ batch: batch({ changedPaths: [] }) }).current.reasons).toContain('no-changed-paths');
  });

  it('blocks on origin/mirror mismatch, unknown publication and an unpublished batch', () => {
    expect(plan({ batch: batch({ mirrorMainSha: NEXT }) }).current.reasons).toContain('origin-mirror-mismatch');
    expect(plan({ batch: batch({ mirrorMainSha: undefined }) }).current.reasons).toContain('publication-unknown');
    const isAncestor = (a, b) => a === b;
    expect(plan({ batch: batch({ originMainSha: NEXT, mirrorMainSha: NEXT }), isAncestor }).current.reasons).toContain(
      'batch-not-published'
    );
  });

  it('is superseded, not verified, when the batch was merged then reverted', () => {
    const r = plan({ isReverted: (sha) => sha === SHA });
    expect(r.current).toMatchObject({ verdict: 'superseded', reasons: ['merged-then-reverted'] });
  });

  it('ignores runs of other shas, other events and other workflows', () => {
    const r = plan({
      observations: [
        obs({ id: 1, sha: NEXT }),
        obs({ id: 2, event: 'pull_request' }),
        obs({ id: 3, workflow_id: 99 }),
        obs({ id: 4, head_repository_full_name: 'fork/ph' }),
      ],
    });
    expect(r.current).toMatchObject({ verdict: 'incomplete', reasons: expect.any(Array) });
    expect(r.receipts.map((x) => x.outcome).sort()).toEqual([
      'not-applicable',
      'not-authoritative',
      'not-authoritative',
      'not-authoritative',
    ]);
    expect(r.current.verdict).not.toBe('verified');
  });
});

describe('planReceipt: attempts, duplicates and ordering', () => {
  const failedA1 = obs({
    attempt: 1,
    conclusion: 'failure',
    jobList: jobs({ override: (n) => (n === 'audit' ? 'failure' : undefined) }),
  });
  const greenA2 = obs({ attempt: 2 });

  it('keeps each attempt as its own receipt; passing attempt 2 never rewrites attempt 1', () => {
    const r = plan({ observations: [failedA1, greenA2] });
    expect(r.receipts.map((x) => [x.attempt, x.outcome])).toEqual([
      [1, 'failed'],
      [2, 'verified'],
    ]);
    expect(r.current).toMatchObject({ verdict: 'verified', attempt: 2, flags: ['passed-on-rerun'] });
    expect(new Set(r.receipts.map((x) => x.receiptKey)).size).toBe(2);
  });

  it('a delayed attempt-1 analysis arriving after attempt 2 cannot displace attempt 2', () => {
    const early = plan({ observations: [greenA2, failedA1] });
    const late = plan({ observations: [failedA1, greenA2] });
    expect(early).toEqual(late);
    expect(early.current.attempt).toBe(2);
  });

  it('a newer attempt still running gates the verdict instead of falling back to an older pass', () => {
    const r = plan({
      observations: [obs({ attempt: 1 }), obs({ attempt: 2, status: 'in_progress', conclusion: null })],
    });
    expect(r.current).toMatchObject({ verdict: 'pending', attempt: 2 });
  });

  it('a cancelled newer attempt does not erase an earlier decided green attempt', () => {
    const r = plan({ observations: [obs({ attempt: 1 }), obs({ attempt: 2, conclusion: 'cancelled' })] });
    expect(r.current).toMatchObject({ verdict: 'verified', attempt: 1 });
  });

  it('collapses identical duplicate deliveries and refuses to choose between conflicting ones', () => {
    const same = plan({ observations: [obs(), obs()] });
    expect(same.receipts).toHaveLength(1);
    expect(same.findings).toEqual([{ type: 'duplicate-observation', key: '1000#1', copies: 2 }]);
    const conflict = plan({ observations: [obs(), obs({ conclusion: 'failure' })] });
    expect(conflict.findings[0].type).toBe('conflicting-duplicate');
    expect(conflict.current.verdict).toBe('incomplete');
  });

  it('is deterministic: repeated and reordered input gives identical output', () => {
    const input = [failedA1, greenA2, obs({ id: 900, attempt: 1, conclusion: 'cancelled' })];
    const a = JSON.stringify(plan({ observations: input }));
    expect(JSON.stringify(plan({ observations: [...input].reverse() }))).toBe(a);
    expect(JSON.stringify(plan({ observations: input }))).toBe(a);
  });

  it('does not mutate its input', () => {
    const input = { repo: REPO, workflowId: WF, rules, batch: batch(), observations: [greenA2, failedA1] };
    const before = JSON.stringify(input);
    planReceipt(input);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('planReceipt: descendant runs', () => {
  const descRun = obs({ id: 2000, sha: NEXT });
  const isAncestor = (a, b) => a === b || (a === SHA && b === NEXT);

  it('a descendant run verifies only when everything it added is known and outside the required invariants', () => {
    const touching = plan({
      batch: batch({ changedSinceByHead: { [NEXT]: ['src/tools/other.ts'] } }),
      observations: [descRun],
      isAncestor,
    });
    expect(touching.current).toMatchObject({ verdict: 'incomplete', reasons: ['descendant-touches-invariant-paths'] });
    const unknown = plan({
      batch: batch({ changedSinceByHead: { [NEXT]: ['LICENSE'] } }),
      observations: [descRun],
      isAncestor,
    });
    expect(unknown.current).toMatchObject({ verdict: 'incomplete', reasons: ['descendant-adds-unmapped-path'] });
    const docs = plan({
      batch: batch({ changedSinceByHead: { [NEXT]: ['docs/x.md'] } }),
      observations: [descRun],
      isAncestor,
    });
    expect(docs.current).toMatchObject({ verdict: 'verified', flags: ['verified-on-descendant'] });
  });

  it('a descendant with unknown added changes cannot verify', () => {
    const r = plan({ observations: [descRun], isAncestor });
    expect(r.current.reasons).toContain('descendant-changes-unknown');
  });
});

// Findings from the independent review of 63d957a29. Each case failed on that commit.
describe('planReceipt: fail-closed hardening', () => {
  const j = (name, conclusion = 'success') => ({ name, conclusion, status: 'completed', labels: [] });
  const tinyRules = [{ id: 'x', match: ['src/'], requires: [{ kind: 'ci checks', count: 1 }] }];
  const tiny = (jobList, over = {}) =>
    plan({ rules: tinyRules, batch: batch({ changedPaths: ['src/a.ts'] }), observations: [obs({ jobList })], ...over });

  it('a failed duplicate of a required job name can never be hidden by listing order', () => {
    const a = tiny([j('CI checks', 'failure'), j('CI checks', 'success')]);
    const b = tiny([j('CI checks', 'success'), j('CI checks', 'failure')]);
    expect(a.current.verdict).not.toBe('verified');
    expect(b.current.verdict).not.toBe('verified');
    expect(a.receipts[0].invariants).toEqual(b.receipts[0].invariants);
    expect(tiny([j('CI checks'), j('CI checks')]).current.verdict).toBe('verified');
  });

  it('without an injected check, publication needs exact equality and revert state must be explicit', () => {
    const unrelated = 'c'.repeat(40);
    const unprovable = plan({ batch: batch({ originMainSha: unrelated, mirrorMainSha: unrelated }) });
    expect(unprovable.current.reasons).toContain('publication-unverifiable');
    const noRevertInfo = plan({ batch: batch({ reverted: undefined }) });
    expect(noRevertInfo.current.reasons).toContain('revert-status-unknown');
    expect(plan({ batch: batch({ reverted: true }) }).current.verdict).toBe('superseded');
    expect(plan().current.verdict).toBe('verified'); // exact equality + explicit revert flag is enough
  });

  it('descendant changes are keyed per head: one head vouching cannot cover another', () => {
    const headB = 'd'.repeat(40);
    const isAncestor = (x, y) => x === y || x === SHA;
    const r = plan({
      batch: batch({ changedSinceByHead: { [headB]: ['docs/x.md'] } }),
      observations: [obs({ id: 3000, sha: NEXT })],
      isAncestor,
    });
    expect(r.current.reasons).toContain('descendant-changes-unknown');
    const ok = plan({
      batch: batch({ changedSinceByHead: { [NEXT]: ['docs/x.md'] } }),
      observations: [obs({ id: 3000, sha: NEXT })],
      isAncestor,
    });
    expect(ok.current.verdict).toBe('verified');
  });

  it('an invariant with no requirements, or a requirement without a count, never passes vacuously', () => {
    const empty = [{ id: 'x', match: ['src/'], requires: [] }];
    const r = plan({ rules: empty, batch: batch({ changedPaths: ['src/a.ts'] }) });
    expect(r.current.verdict).toBe('incomplete');
    expect(r.current.reasons).toContain('invalid-rule:x');
    const noCount = [{ id: 'y', match: ['src/'], requires: [{ kind: 'ci checks' }] }];
    expect(plan({ rules: noCount, batch: batch({ changedPaths: ['src/a.ts'] }) }).current.verdict).toBe('incomplete');
    const noMatch = [{ id: 'z', requires: [{ kind: 'ci checks', count: 1 }] }, ...tinyRules];
    expect(() => plan({ rules: noMatch, batch: batch({ changedPaths: ['src/a.ts'] }) })).not.toThrow();
    expect(plan({ rules: noMatch, batch: batch({ changedPaths: ['src/a.ts'] }) }).current.reasons).toContain(
      'invalid-rule:z'
    );
  });

  it('a run with identity fields missing, or on another branch, cannot verify', () => {
    for (const drop of [
      'workflow_id',
      'event',
      'repository_full_name',
      'head_repository_full_name',
      'head_branch',
      'head_sha',
    ]) {
      const o = obs();
      delete o.run[drop];
      const r = plan({ observations: [o] });
      expect(r.current.verdict, drop).not.toBe('verified');
    }
    const noId = obs();
    delete noId.run.id;
    expect(plan({ observations: [noId] }).current.verdict).not.toBe('verified');
    const feature = plan({ observations: [obs({ head_branch: 'feature/x' })] });
    expect(feature.current.verdict).not.toBe('verified');
    expect(feature.receipts[0].reasons).toContain('quarantined:branch:feature/x');
  });

  it('duplicate observations that differ in completeness or job totals conflict, in any arrival order', () => {
    const complete = obs();
    const partial = obs({ complete: false });
    const a = plan({ observations: [complete, partial] });
    const b = plan({ observations: [partial, complete] });
    expect(a).toEqual(b);
    expect(a.findings[0].type).toBe('conflicting-duplicate');
    expect(a.current.verdict).toBe('incomplete');
    const c1 = obs({ conclusion: 'failure' });
    const c2 = obs();
    expect(plan({ observations: [c1, c2] })).toEqual(plan({ observations: [c2, c1] }));
  });

  it('review findings: duplicates differing only in a judged identity field conflict (PEWORK-285)', () => {
    for (const over of [
      { event: 'workflow_dispatch' },
      { workflow_id: WF + 1 },
      { repository_full_name: 'other/ph' },
      { head_repository_full_name: 'fork/ph' },
    ]) {
      const a = plan({ observations: [obs(), obs(over)] });
      const b = plan({ observations: [obs(over), obs()] });
      expect(a).toEqual(b);
      expect(a.findings[0].type).toBe('conflicting-duplicate');
      expect(a.current.verdict).toBe('incomplete');
    }
  });

  it('review findings: a duplicate rule id is an invalid contract, never first-wins (PEWORK-285)', () => {
    const dup = [
      ...rules,
      { id: rules[0].id, match: rules[0].match, requires: [{ kind: 'job', name: 'must-exist-job', count: 1 }] },
    ];
    const r = plan({ rules: dup });
    expect(r.current.verdict).toBe('incomplete');
    expect(r.current.reasons).toContain(`duplicate-rule-id:${rules[0].id}`);
    expect(plan({ rules }).current.reasons.some((x) => x.startsWith('duplicate-rule-id'))).toBe(false);
  });

  it('review findings: a run with no attempt field and a non-string rule pattern fail closed (PEWORK-285)', () => {
    const noAttempt = obs({ attempt: 2 });
    delete noAttempt.run.run_attempt;
    const r = plan({ observations: [noAttempt] });
    expect(r.current.verdict).not.toBe('verified');
    expect(r.receipts[0].reasons).toContain('run-identity-missing:run_attempt');
    const bad = [{ id: 'x', match: [5], requires: [{ kind: 'job', name: 'a', count: 1 }] }];
    expect(() => plan({ rules: bad })).not.toThrow();
    expect(plan({ rules: bad }).current.reasons).toContain('invalid-rule:x');
  });

  it('a non-boolean isReverted answer is unknown, not "not reverted" (PEWORK-285 close item 1)', () => {
    for (const answer of [undefined, null, 'no', 0]) {
      const r = plan({ isReverted: () => answer });
      expect(r.current.verdict).toBe('incomplete');
      expect(r.current.reasons).toContain('revert-status-unknown');
    }
    expect(plan({ isReverted: () => false }).current.reasons).not.toContain('revert-status-unknown');
  });

  it('review findings: throwing injected helpers and a non-array observation list fail closed (PEWORK-285)', () => {
    const boom = () => {
      throw new Error('git unavailable');
    };
    const rev = plan({ isReverted: boom });
    expect(rev.current.verdict).toBe('incomplete');
    expect(rev.current.reasons).toContain('revert-status-unknown');
    const anc = plan({ isAncestor: boom });
    expect(anc.current.verdict).toBe('incomplete');
    expect(anc.current.reasons).toContain('batch-not-published');
    const desc = plan({
      isAncestor: boom,
      observations: [obs({ sha: NEXT })],
      batch: batch({ originMainSha: NEXT, mirrorMainSha: NEXT }),
    });
    expect(desc.current.verdict).toBe('incomplete');
    const notList = plan({ observations: { 0: obs() } });
    expect(notList.current.verdict).toBe('incomplete');
    expect(notList.current.reasons).toContain('observations-invalid');
  });

  it('review findings: a 9th e2e shard is unexpected-jobs and blocks verification (PEWORK-285)', () => {
    const ninth = {
      name: 'e2e (linux, ubuntu-latest, 9, 8, 40, npm run test:e2e:install)',
      conclusion: 'success',
      status: 'completed',
      labels: [],
    };
    const r = plan({ observations: [obs({ jobList: jobs({ extra: [ninth] }) })] });
    expect(r.current.verdict).not.toBe('verified');
    const statuses = r.receipts[0].invariants.flatMap((i) => i.requires.map((q) => q.status));
    expect(statuses).toContain('unexpected-jobs');
  });

  it('review findings: an OLDER in-flight run never gates a newer decided one (PEWORK-285)', () => {
    const older = obs({ id: 900, status: 'in_progress', conclusion: null });
    const newer = obs({ id: 1000 });
    expect(plan({ observations: [older, newer] }).current.verdict).toBe('verified');
    // an older attempt of the same run still running does not gate a decided newer attempt
    const a1 = obs({ id: 1000, attempt: 1, status: 'in_progress', conclusion: null });
    const a2 = obs({ id: 1000, attempt: 2 });
    expect(plan({ observations: [a1, a2] }).current.verdict).toBe('verified');
    // control: a NEWER run in flight does gate
    const later = obs({ id: 1100, status: 'in_progress', conclusion: null });
    expect(plan({ observations: [newer, later] }).current.verdict).toBe('pending');
  });

  it('review findings: only an integer attempt >= 1 can verify, and an empty rule pattern is invalid (PEWORK-285)', () => {
    for (const bad of [0, '', -1, 1.5, 'abc', ' ', true, '1.0', ' 2 ', '0x2', [2], '01', '+2']) {
      const r = plan({ observations: [obs({ attempt: bad })] });
      expect(r.current.verdict, `attempt ${JSON.stringify(bad)}`).not.toBe('verified');
      expect(r.receipts[0].reasons).toContain('run-attempt-invalid');
    }
    expect(plan({ observations: [obs({ attempt: 3 })] }).current.verdict).toBe('verified');
    expect(plan({ observations: [obs({ attempt: '2' })] }).current.verdict).toBe('verified');
    expect(plan({ observations: [obs({ attempt: '10' })] }).current.verdict).toBe('verified');
    const empty = [{ id: 'e', match: [''], requires: [{ kind: 'job', name: 'a', count: 1 }] }];
    expect(plan({ rules: empty }).current.reasons).toContain('invalid-rule:e');
  });

  it('malformed input fails closed instead of throwing', () => {
    expect(() => plan({ observations: [obs({ jobList: [null, j('CI checks')] })] })).not.toThrow();
    expect(plan({ observations: [obs({ jobList: [null, j('CI checks')] })] }).current.verdict).not.toBe('verified');
    expect(plan({ observations: [{ jobs: [] }, null] }).current.verdict).toBe('incomplete');
    expect(planReceipt({ repo: REPO, workflowId: WF, rules, observations: [] }).current.reasons).toEqual([
      'batch-missing',
    ]);
    expect(plan({ batch: batch({ changedPaths: 'src/a.ts' }) }).current.reasons).toContain('changed-paths-invalid');
    const noTotal = obs();
    delete noTotal.jobsTotal;
    expect(plan({ observations: [noTotal] }).current.reasons).toContain('attempt-job-total-missing');
  });
});

describe('planReceipt: a job passes only with completed status and success conclusion (PEWORK-1815)', () => {
  const NAME = 'CI checks';
  // One required job rewritten on an otherwise green, completed run.
  const withJob = (patch) => jobs().map((j) => (j.name === NAME ? { ...j, ...patch } : j));
  const unfinished = [
    ['in_progress with success', { status: 'in_progress' }],
    ['queued with success', { status: 'queued' }],
    ['no status with success', { status: undefined }],
    ['null status with success', { status: null }],
    ['status success and no conclusion', { status: 'success', conclusion: undefined }],
    ['status success and a null conclusion', { status: 'success', conclusion: null }],
    ['completed with no conclusion', { conclusion: null }],
  ];
  const coverage = (r) => r.receipts[0].invariants.find((i) => i.id === 'static-and-unit').requires;

  it('verifies the unmodified control', () => {
    expect(plan({ observations: [obs({ jobList: withJob({}) })] }).current.verdict).toBe('verified');
  });

  it.each(unfinished)('does not verify a required job that is %s', (_label, patch) => {
    const r = plan({ observations: [obs({ jobList: withJob(patch) })] });
    expect(r.current.verdict).toBe('incomplete');
    expect(r.current.reasons).toContain('invariant-incomplete:static-and-unit');
    expect(coverage(r).filter((c) => c.status === 'not-passed')).toEqual([
      expect.objectContaining({ discovered: 1, passed: 0 }),
    ]);
  });

  it.each(unfinished)('a duplicate listing that is %s is the worst one, in either order', (_label, patch) => {
    const bad = withJob(patch).find((j) => j.name === NAME);
    for (const jobList of [
      [...jobs(), bad],
      [bad, ...jobs()],
    ]) {
      expect(plan({ observations: [obs({ jobList })] }).current.verdict).toBe('incomplete');
    }
  });

  it('a failure conclusion stays a failure whatever the status says', () => {
    for (const status of ['completed', 'in_progress', undefined]) {
      const r = plan({ observations: [obs({ jobList: withJob({ status, conclusion: 'failure' }) })] });
      expect(coverage(r).map((c) => c.status)).toContain('failed');
    }
  });

  it('observations that differ only in a job status conflict instead of collapsing', () => {
    const done = obs();
    const running = obs({ jobList: withJob({ status: 'in_progress' }) });
    const a = plan({ observations: [done, running] });
    expect(a).toEqual(plan({ observations: [running, done] }));
    expect(a.findings[0].type).toBe('conflicting-duplicate');
    expect(a.current.verdict).toBe('incomplete');
  });
});
