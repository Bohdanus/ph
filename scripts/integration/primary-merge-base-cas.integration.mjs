// PEWORK-2431: disposable real-Git witness for merge-base drift after review.
// Run with: node --test scripts/integration/primary-merge-base-cas.integration.mjs
// No remote service or repo refs outside a private temporary directory are used.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

let root;
const run = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 15_000,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(root, 'missing-global-config'),
      GIT_AUTHOR_NAME: 'PEWORK-2431 fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'PEWORK-2431 fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      LC_ALL: 'C',
    },
  }).trim();

let primary;
let reviewer;
let B;
let H;
let C;
let reviewedMerge;
let mergedAfterAdvance;

function commitFile(cwd, path, text, message) {
  writeFileSync(join(cwd, path), text);
  run(cwd, 'add', '--', path);
  run(cwd, 'commit', '-m', message);
  return run(cwd, 'rev-parse', 'HEAD');
}
const tree = (cwd, sha) => run(cwd, 'rev-parse', `${sha}^{tree}`);
const parents = (cwd, sha) => run(cwd, 'rev-list', '--parents', '-n', '1', sha).split(' ').slice(1);
function checkout(cwd, branch, sha) {
  run(cwd, 'checkout', '-B', branch, sha);
}

before(() => {
  root = mkdtempSync(join(tmpdir(), 'ph-merge-base-cas-'));
  const bare = join(root, 'primary.git');
  primary = join(root, 'primary');
  reviewer = join(root, 'reviewer');
  run(root, 'init', '--bare', '--initial-branch=main', bare);
  run(root, 'clone', bare, primary);
  run(root, 'clone', bare, reviewer);
  B = commitFile(primary, 'base.txt', 'base\n', 'seed reviewed base B');
  run(primary, 'push', 'origin', 'HEAD:refs/heads/main');
  run(reviewer, 'fetch', 'origin', 'main');
  checkout(reviewer, 'reviewed-change', B);
  H = commitFile(reviewer, 'review.txt', 'reviewed change\n', 'candidate H');
  run(reviewer, 'push', 'origin', 'HEAD:refs/heads/reviewed-change');
  run(primary, 'fetch', 'origin', 'reviewed-change');

  // Capture the exact integrated tree reviewed at B. This local merge commit is fixture evidence only.
  checkout(primary, 'review-at-B', B);
  run(primary, 'merge', '--no-ff', '--no-edit', H);
  reviewedMerge = run(primary, 'rev-parse', 'HEAD');
  run(primary, 'push', 'origin', 'HEAD:refs/heads/review-at-B');

  // Independently advance primary from B to C while H remains byte-for-byte unchanged.
  checkout(primary, 'main', B);
  C = commitFile(primary, 'independent.txt', 'unrelated main change\n', 'advance primary B to C');
  run(primary, 'push', 'origin', 'HEAD:refs/heads/main');
  assert.equal(run(reviewer, 'rev-parse', 'reviewed-change'), H);

  // The host merge operation uses the current target tip C; it creates a valid but different tree.
  run(primary, 'merge', '--no-ff', '--no-edit', H);
  mergedAfterAdvance = run(primary, 'rev-parse', 'HEAD');
  run(primary, 'push', 'origin', 'HEAD:refs/heads/main');
  const result = {
    branch: 'main',
    reviewedBase: B,
    reviewedHead: H,
    reviewedMerge: { commit: reviewedMerge, parents: parents(primary, reviewedMerge), tree: tree(primary, reviewedMerge) },
    primaryBeforeMerge: C,
    actualMerge: {
      commit: mergedAfterAdvance,
      parents: parents(primary, mergedAfterAdvance),
      tree: tree(primary, mergedAfterAdvance),
      primaryTipAfter: run(primary, 'rev-parse', 'refs/remotes/origin/main'),
    },
  };
  writeFileSync(join(root, 'witness.json'), JSON.stringify(result, null, 2) + '\n');
  console.log('merge-base drift witness:', JSON.stringify(result, null, 2));
});

after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

test('with reviewed base B unchanged, reviewed integration tree is reproducible', () => {
  assert.deepEqual(parents(primary, reviewedMerge).sort(), [B, H].sort());
  assert.equal(run(primary, 'merge-base', B, H), B);
  assert.equal(run(primary, 'rev-parse', 'review-at-B'), reviewedMerge);
});

test('primary advancing B to C while H stays fixed changes merge parent and integrated tree', () => {
  assert.notEqual(B, C);
  assert.equal(run(reviewer, 'rev-parse', 'reviewed-change'), H);
  assert.deepEqual(parents(primary, mergedAfterAdvance).sort(), [C, H].sort());
  assert.notEqual(tree(primary, reviewedMerge), tree(primary, mergedAfterAdvance));
  assert.equal(run(primary, 'rev-parse', 'refs/remotes/origin/main'), mergedAfterAdvance);
});

test('head-only equality cannot authorize the reviewed tree after the base moved', () => {
  const reviewed = { base: B, head: H, tree: tree(primary, reviewedMerge) };
  const reread = { base: C, head: H, tree: tree(primary, mergedAfterAdvance) };
  assert.equal(reviewed.head, reread.head, 'expected_head_sha still matches');
  assert.notEqual(reviewed.base, reread.base, 'target branch changed after review');
  assert.notEqual(reviewed.tree, reread.tree, 'host integration is a different tree');
});
