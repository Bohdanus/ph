import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { scrubbedGitEnvironment } from '../lib/mutation-fixture.mjs';
import {
  createPrCommitReader,
  PR_CI_PATH,
  PR_CI_REQUIRED_JOBS,
  PR_CI_WORKFLOW_BLOB,
  observePrCiSnapshot,
  qualifyPrCi,
} from '../lib/pr-ci-qualification.mjs';

vi.setConfig({ testTimeout: 30_000 });

const repository = 'Bohdanus/ph';
const now = '2027-01-01T22:52:00Z';
const expiresAt = '2027-01-01T22:55:00Z';
const observedAt = '2027-01-01T22:50:00Z';
const repoId = 1432530569;
const workflowId = 395389467;
const runId = 53209162011;
const expected = {
  repository,
  repositoryId: repoId,
  canonicalRepository: 'canonical/ph',
  canonicalRepositoryId: 42,
  prNumber: 366,
  headRepositoryId: repoId,
  headRef: 'task/exact',
  workflowId,
  scope: 'hosted-full/1',
  publicationMode: 'legacy-paired',
  authorPrincipal: 'github-user:1',
};
let dir, B, H, M, B2, M2, readCommit;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ph-pr-ci-qualification-'));
  writeFileSync(join(dir, 'empty.gitconfig'), '');
  const env = {
    ...scrubbedGitEnvironment(process.env),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(dir, 'empty.gitconfig'),
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.hooksPath=' + join(dir, 'no-hooks'), ...args], {
      cwd: dir,
      env,
      encoding: 'utf8',
    }).trim();
  git('init', '-b', 'main');
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(dir, PR_CI_PATH), readFileSync(join(import.meta.dirname, '..', '..', PR_CI_PATH)));
  writeFileSync(join(dir, 'base.txt'), 'base');
  git('add', '.');
  git('commit', '-m', 'base');
  B = git('rev-parse', 'HEAD');
  git('checkout', '-b', 'feature-head');
  writeFileSync(join(dir, 'head.txt'), 'head');
  git('add', '.');
  git('commit', '-m', 'head');
  H = git('rev-parse', 'HEAD');
  git('checkout', '-b', 'merge-one', B);
  git('merge', '--no-ff', H, '-m', 'merge one');
  M = git('rev-parse', 'HEAD');
  git('checkout', 'main');
  writeFileSync(join(dir, 'base.txt'), 'base two');
  git('commit', '-am', 'base advances');
  B2 = git('rev-parse', 'HEAD');
  git('checkout', '-b', 'merge-two', B2);
  git('merge', '--no-ff', H, '-m', 'merge two');
  M2 = git('rev-parse', 'HEAD');
  const reader = createPrCommitReader(dir);
  const immutable = new Map([B, H, M, B2, M2].map((sha) => [sha, reader(sha)]));
  readCommit = (sha) => immutable.get(sha) ?? null;
}, 30_000);
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function fixture(base = B, merge = M) {
  const snapshot = {
    observedAt,
    expiresAt,
    runId,
    canonicalMain: { repositoryId: 42, ref: 'refs/heads/main', sha: base },
    pr: {
      repositoryId: repoId,
      number: 366,
      headRepositoryId: repoId,
      headRef: expected.headRef,
      state: 'open',
      merged: false,
      draft: false,
      mergeable: true,
      authorId: 1,
      baseRef: 'main',
      baseSha: base,
      headSha: H,
      mergeSha: merge,
    },
  };
  const detail = {
    id: runId,
    run_attempt: 1,
    run_number: 1558,
    workflow_id: workflowId,
    path: PR_CI_PATH,
    repository: { id: repoId },
    head_repository: { id: repoId },
    event: 'pull_request',
    head_sha: H,
    head_branch: expected.headRef,
    status: 'completed',
    conclusion: 'success',
    pull_requests: [
      {
        number: 366,
        head: { repo: { id: repoId }, ref: expected.headRef, sha: H },
        base: { repo: { id: repoId }, ref: 'main', sha: base },
      },
    ],
  };
  const runListing = { total_count: 1, workflow_runs: [structuredClone(detail)] };
  const jobs = [...PR_CI_REQUIRED_JOBS, 'Capture main push boundary', 'audit'].map((name, i) => ({
    id: 100 + i,
    run_id: runId,
    run_attempt: 1,
    head_sha: H,
    name,
    status: 'completed',
    conclusion: name === 'Capture main push boundary' ? 'skipped' : 'success',
  }));
  const jobListing = { total_count: jobs.length, jobs };
  const checkout = {
    kind: 'verified-run-checkout',
    repositoryId: repoId,
    prNumber: 366,
    runId,
    attempt: 1,
    sourceSha: merge,
    workflowSha: merge,
    sourceTree: readCommit(merge).tree,
    evidenceId: 'authenticated-source-proof/1',
    coveredJobIds: jobs.slice(0, PR_CI_REQUIRED_JOBS.length).map((j) => j.id),
  };
  const review = {
    status: 'approved',
    repositoryId: repoId,
    prNumber: 366,
    headRepositoryId: repoId,
    headRef: expected.headRef,
    headSha: H,
    headTree: readCommit(H).tree,
    baseRef: 'main',
    baseSha: base,
    baseTree: readCommit(base).tree,
    mergeSha: merge,
    mergeTree: readCommit(merge).tree,
    scope: expected.scope,
    authorPrincipal: expected.authorPrincipal,
    reviewerPrincipal: 'github-user:2',
    evidenceId: 'review/1',
  };
  return { snapshot, detail, runListing, jobListing, checkout, review, extraRuns: new Map() };
}

function qualify(f = fixture(), overrides = {}) {
  const getJson = (endpoint) => {
    if (endpoint === `repos/${repository}/actions/runs?head_sha=${H}&per_page=100`) return f.runListing;
    if (endpoint === `repos/${repository}/actions/runs/${runId}`) return f.detail;
    if (endpoint === `repos/${repository}/actions/runs/${runId}/attempts/${f.detail.run_attempt}/jobs?per_page=100`)
      return f.jobListing;
    for (const [id, extra] of f.extraRuns) {
      if (endpoint === `repos/${repository}/actions/runs/${id}`) return extra.detail;
      if (endpoint === `repos/${repository}/actions/runs/${id}/attempts/${extra.detail.run_attempt}/jobs?per_page=100`)
        return extra.jobs;
    }
    throw new Error('unexpected GET');
  };
  return qualifyPrCi({
    expected,
    snapshot: f.snapshot,
    clock: () => now,
    getJson,
    readCommit,
    getCheckoutProof: () => f.checkout,
    review: f.review,
    ...overrides,
  });
}

describe('exact PR CI qualification', () => {
  it('proves one exact tested current merge, not a publication', () => {
    expect(readCommit(M)).toMatchObject({ sha: M, parents: [B, H], workflowBlob: PR_CI_WORKFLOW_BLOB });
    const result = qualify();
    expect(result).toMatchObject({
      status: 'exact-ready',
      publicationAuthorized: false,
      requiresPairedPublication: true,
      baseSha: B,
      headSha: H,
      mergeSha: M,
      mergeTree: readCommit(M).tree,
      runId,
      attempt: 1,
      expiresAt,
    });
    expect(result.jobs).toHaveLength(28);
  });
  it('refuses old green on the same head after actual main advances, accepts exact new proof', () => {
    expect(readCommit(M2).tree).not.toBe(readCommit(M).tree);
    const old = fixture();
    old.snapshot.canonicalMain.sha = B2;
    expect(qualify(old).status).toBe('stale-scope');
    old.snapshot.pr.baseSha = B2;
    old.snapshot.pr.mergeSha = M2;
    expect(qualify(old).status).not.toBe('exact-ready');
    expect(qualify(fixture(B2, M2)).status).toBe('exact-ready');
  });
  it('preserves canonical-only mode without granting publication or changing legacy pair', () => {
    const canonical = {
      ...expected,
      publicationMode: 'canonical-only',
      canonicalRepository: repository,
      canonicalRepositoryId: repoId,
    };
    const f = fixture();
    f.snapshot.canonicalMain.repositoryId = repoId;
    expect(qualify(f, { expected: canonical })).toMatchObject({
      status: 'exact-ready',
      publicationAuthorized: false,
      requiresPairedPublication: false,
    });
    expect(qualify(fixture(), { expected: { ...expected, publicationMode: 'canonical-only' } }).status).not.toBe(
      'exact-ready'
    );
  });
  it('recognizes the actual sampled PR366 queued and stale-base evidence as unqualified', () => {
    const f = fixture();
    Object.assign(f.snapshot.pr, {
      headSha: '9af49f65b4f83a1bf15723ceb5d3d32cc6ef095d',
      baseSha: '6470f1cb86496ab93ccbfc0f95872bb018bd04ab',
      mergeSha: '1ed2d6cf78d13938097da1941fd59a5d2b251df8',
    });
    f.snapshot.canonicalMain.sha = 'd22bb002c4a1e5c4d06126ca7bde1e7ff99e174e';
    expect(qualify(f)).toMatchObject({ status: 'stale-scope', publicationAuthorized: false });
  });
  it.each([
    [
      'old merge with new base',
      (f) => {
        f.snapshot.canonicalMain.sha = B2;
        f.snapshot.pr.baseSha = B2;
      },
    ],
    [
      'wrong tree',
      (f) => {
        f.checkout.sourceTree = readCommit(M2).tree;
      },
    ],
    [
      'new head stale CI',
      (f) => {
        f.snapshot.pr.headSha = B2;
      },
    ],
    [
      'missing checkout',
      (f) => {
        f.checkout = null;
      },
    ],
    [
      'run-name title only',
      (f) => {
        f.detail.name = 'CI @ ' + M;
        f.checkout = null;
      },
    ],
    [
      'draft after green',
      (f) => {
        f.snapshot.pr.draft = true;
      },
    ],
    [
      'foreign repo',
      (f) => {
        f.detail.repository.id = 99;
      },
    ],
    [
      'wrong PR',
      (f) => {
        f.detail.pull_requests[0].number = 367;
      },
    ],
    [
      'wrong head repo',
      (f) => {
        f.detail.head_repository.id = 99;
      },
    ],
    [
      'wrong head ref',
      (f) => {
        f.detail.head_branch = 'elsewhere';
      },
    ],
    [
      'wrong event',
      (f) => {
        f.detail.event = 'push';
      },
    ],
    [
      'wrong workflow',
      (f) => {
        f.detail.workflow_id += 1;
        f.runListing.workflow_runs[0].workflow_id += 1;
      },
    ],
    [
      'wrong workflow path',
      (f) => {
        f.detail.path = '.github/workflows/other.yml';
      },
    ],
    [
      'stale attempt',
      (f) => {
        f.detail.run_attempt = 2;
        f.runListing.workflow_runs[0].run_attempt = 2;
        for (const job of f.jobListing.jobs) job.run_attempt = 2;
      },
    ],
    [
      'review stale',
      (f) => {
        f.review.headSha = B;
      },
    ],
    [
      'review wrong base',
      (f) => {
        f.review.baseSha = B2;
      },
    ],
    [
      'review wrong scope',
      (f) => {
        f.review.scope = 'unrelated';
      },
    ],
    [
      'self review',
      (f) => {
        f.review.reviewerPrincipal = expected.authorPrincipal;
      },
    ],
    [
      'truncated jobs',
      (f) => {
        f.jobListing.total_count += 1;
      },
    ],
    [
      'truncated runs',
      (f) => {
        f.runListing.total_count += 1;
      },
    ],
    [
      'duplicate job id',
      (f) => {
        f.jobListing.jobs[1].id = f.jobListing.jobs[0].id;
      },
    ],
    [
      'duplicate run id',
      (f) => {
        f.runListing.workflow_runs.push(f.detail);
        f.runListing.total_count += 1;
      },
    ],
    [
      'missing aggregate',
      (f) => {
        f.jobListing.jobs = f.jobListing.jobs.filter((j) => j.name !== 'ci');
        f.jobListing.total_count = f.jobListing.jobs.length;
      },
    ],
    [
      'skipped unit shard',
      (f) => {
        f.jobListing.jobs.find((j) => j.name.startsWith('Unit tests')).conclusion = 'skipped';
      },
    ],
    [
      'canceled e2e shard',
      (f) => {
        f.jobListing.jobs.find((j) => j.name.startsWith('e2e (windows')).conclusion = 'cancelled';
      },
    ],
    [
      'empty inventory',
      (f) => {
        f.jobListing = { total_count: 0, jobs: [] };
      },
    ],
    [
      'duplicate name',
      (f) => {
        f.jobListing.jobs[1].name = f.jobListing.jobs[0].name;
      },
    ],
    [
      'missing run PR association',
      (f) => {
        f.detail.pull_requests = [];
      },
    ],
    [
      'wrong source SHA',
      (f) => {
        f.checkout.sourceSha = H;
      },
    ],
    [
      'wrong workflow SHA',
      (f) => {
        f.checkout.workflowSha = H;
      },
    ],
    [
      'wrong run ID in provenance',
      (f) => {
        f.checkout.runId += 1;
      },
    ],
    [
      'stale snapshot',
      (f) => {
        f.snapshot.expiresAt = observedAt;
      },
    ],
  ])('refuses %s', (_, mutate) => {
    const f = fixture();
    mutate(f);
    expect(qualify(f).status).not.toBe('exact-ready');
  });
  it.each(['queued', 'failure', 'success', 'ambiguous'])(
    'refuses older green when newer matching run is %s',
    (outcome) => {
      const f = fixture();
      const newer = structuredClone(f.detail);
      newer.id += 1;
      newer.run_number += outcome === 'ambiguous' ? 0 : 1;
      newer.status = outcome === 'queued' ? 'queued' : 'completed';
      newer.conclusion = outcome === 'queued' ? null : outcome === 'ambiguous' ? 'success' : outcome;
      f.runListing.workflow_runs.push(structuredClone(newer));
      f.runListing.total_count += 1;
      f.extraRuns.set(newer.id, { detail: newer, jobs: { total_count: 0, jobs: [] } });
      expect(qualify(f).status).not.toBe('exact-ready');
    }
  );
  it('refuses checkout coverage missing a shard or repeating another job', () => {
    const f = fixture();
    f.checkout.coveredJobIds.pop();
    expect(qualify(f).status).not.toBe('exact-ready');
    f.checkout.coveredJobIds.push(f.checkout.coveredJobIds[0]);
    expect(qualify(f).status).not.toBe('exact-ready');
  });
  it('supports independently verified King agents sharing GitHub credentials', () => {
    const f = fixture();
    const authorPrincipal = 'king-agent:11111111-1111-4111-8111-111111111111';
    f.review.authorPrincipal = authorPrincipal;
    f.review.reviewerPrincipal = 'king-agent:22222222-2222-4222-8222-222222222222';
    expect(qualify(f, { expected: { ...expected, authorPrincipal } }).status).toBe('exact-ready');
    f.review.reviewerPrincipal = authorPrincipal;
    expect(qualify(f, { expected: { ...expected, authorPrincipal } }).status).not.toBe('exact-ready');
  });
  it('acquires actual canonical main independently from PR metadata and refuses partial responses', () => {
    const getJson = (path) =>
      ({
        'repos/canonical/ph': { id: 42 },
        'repos/canonical/ph/git/ref/heads/main': { ref: 'refs/heads/main', object: { type: 'commit', sha: B2 } },
        'repos/Bohdanus/ph/pulls/366': {
          number: 366,
          head: { repo: { id: repoId }, ref: expected.headRef, sha: H },
          base: { repo: { id: repoId }, ref: 'main', sha: B },
          merge_commit_sha: M,
          state: 'open',
          merged: false,
          draft: false,
          mergeable: true,
          user: { id: 1 },
        },
      })[path];
    const snapshot = observePrCiSnapshot({ expected, runId, getJson, clock: () => observedAt });
    expect(snapshot).toMatchObject({ canonicalMain: { sha: B2 }, pr: { baseSha: B, headSha: H, mergeSha: M } });
    expect(qualify(fixture(), { snapshot }).status).toBe('stale-scope');
    expect(observePrCiSnapshot({ expected, runId, getJson: () => ({}), clock: () => observedAt })).toBeNull();
  });
  it('refuses a receipt that expires during provenance verification', () => {
    let calls = 0;
    expect(qualify(fixture(), { clock: () => (calls++ === 0 ? now : expiresAt) })).toMatchObject({
      status: 'unknown',
      reason: 'snapshot-expired-during-qualification',
    });
  });
  it('refuses conflicting PR identity between listing and detail', () => {
    const f = fixture();
    f.runListing.workflow_runs[0].pull_requests[0].base.sha = B2;
    expect(qualify(f).status).not.toBe('exact-ready');
  });
  it('distinguishes pending and red from a verified product failure', () => {
    const f = fixture();
    f.detail.status = f.runListing.workflow_runs[0].status = 'queued';
    f.detail.conclusion = f.runListing.workflow_runs[0].conclusion = null;
    f.jobListing = { jobs: [], total_count: 0 };
    expect(qualify(f).status).toBe('ci-waiting');
    f.detail.status = f.runListing.workflow_runs[0].status = 'completed';
    f.detail.conclusion = f.runListing.workflow_runs[0].conclusion = 'failure';
    expect(qualify(f).status).toBe('ci-failed-unattributed');
  });
  it('refuses missing Git object, absent parent proof and workflow contract changes', () => {
    expect(qualify(fixture(), { readCommit: () => null }).status).not.toBe('exact-ready');
    for (const change of [{ parents: [] }, { workflowBlob: 'a'.repeat(40) }]) {
      expect(
        qualify(fixture(), { readCommit: (sha) => (sha === M ? { ...readCommit(sha), ...change } : readCommit(sha)) })
          .status
      ).not.toBe('exact-ready');
    }
  });
});
