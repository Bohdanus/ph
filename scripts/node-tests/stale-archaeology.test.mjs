import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gatherStaleArchaeology } from '../stale-archaeology.mjs';

const script = fileURLToPath(new URL('../stale-archaeology.mjs', import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'ph-stale-archaeology-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const write = (path, body) => writeFileSync(join(cwd, path), body);
  const commit = (subject, files) => {
    for (const [path, body] of Object.entries(files)) write(path, body);
    git('add', '--all');
    git('commit', '-qm', subject);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', join(cwd, 'no-hooks'));
  const root = commit('root', { 'common file.txt': 'before\n', 'worktree.txt': 'committed\n' });
  return { cwd, git, write, commit, root };
}

test('CLI separates cherry-equivalent and unmatched commits without modifying refs or working files', (t) => {
  const { cwd, git, commit, root, write } = fixture(t);
  git('switch', '-qc', 'task');
  const shared = commit('same patch on task', { 'common file.txt': 'after\n' });
  const taskOnly = commit('task-only patch', { 'task only.txt': 'unique\n' });
  git('switch', '-q', 'main');
  commit('main-only patch', { 'main only.txt': 'unique\n' });
  git('cherry-pick', shared);
  const baseOid = git('rev-parse', 'HEAD');
  const before = git('show-ref');
  const index = git('ls-files', '--stage');
  write('worktree.txt', 'local edit\n');
  const result = JSON.parse(
    execFileSync(process.execPath, [script, '--repo', cwd, '--base', 'refs/heads/main', '--head', 'task'], {
      encoding: 'utf8',
    })
  );

  assert.equal(result.relationship, 'diverged');
  assert.deepEqual(result.counts, { ahead: 2, behind: 2 });
  assert.equal(result.base.oid, baseOid);
  assert.notEqual(baseOid, shared);
  assert.deepEqual(result.mergeBases, [root]);
  assert.deepEqual(Object.fromEntries(result.commits.map(({ oid, classification }) => [oid, classification])), {
    [taskOnly]: 'no-equivalent-found',
    [shared]: 'patch-equivalent',
  });
  assert.deepEqual(
    result.paths.overlap.map(({ path }) => path),
    ['common file.txt']
  );
  assert.deepEqual(
    result.paths.headOnly.map(({ path }) => path),
    ['task only.txt']
  );
  assert.equal(result.paths.status, 'compared-net-tree-changes-not-conflicts');
  assert.ok(result.citations.includes(`commit:${shared}`));
  assert.ok(result.citations.includes(result.paths.overlap[0].ref));
  assert.equal(git('show-ref'), before);
  assert.equal(git('ls-files', '--stage'), index);
  assert.equal(readFileSync(join(cwd, 'worktree.txt'), 'utf8'), 'local edit\n');

  const limited = gatherStaleArchaeology({ cwd, base: 'main', head: 'task', limit: 1 });
  assert.equal(limited.commits.length, 1);
  assert.equal(limited.truncated.commits, true);
});

test('direct ancestry and merges are not confused with patch-equivalence', (t) => {
  const { cwd, git, commit } = fixture(t);
  git('branch', 'delivered');
  git('switch', '-qc', 'task');
  commit('task patch', { 'task.txt': 'one\n' });
  git('switch', '-q', 'main');
  commit('main patch', { 'main.txt': 'one\n' });
  git('switch', '-q', 'task');
  git('merge', '--no-ff', '-m', 'merge main', 'main');

  const contained = gatherStaleArchaeology({ cwd, base: 'main', head: 'delivered' });
  assert.equal(contained.relationship, 'head-contained-in-base');
  assert.deepEqual(contained.commits, []);
  const ahead = gatherStaleArchaeology({ cwd, base: 'main', head: 'task' });
  assert.equal(ahead.relationship, 'head-ahead-of-base');
  assert.equal(
    ahead.commits.find(({ subject }) => subject === 'merge main').classification,
    'merge-not-patch-compared'
  );
});

test('rejects option-like expressions, ambiguous refs, and incomplete shallow history', (t) => {
  const { cwd, git } = fixture(t);
  const args = { cwd, base: 'main', head: 'HEAD' };
  const invalid = spawnSync(process.execPath, [script, '--repo', cwd, '--base', '--help', '--head', 'HEAD'], {
    encoding: 'utf8',
  });
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.throws(() => gatherStaleArchaeology({ ...args, head: 'HEAD~1' }), /literal ref/);
  git('tag', 'main');
  assert.throws(() => gatherStaleArchaeology(args), /unambiguous/);
  git('tag', '-d', 'main');
  const clone = join(cwd, 'depth-one');
  git('clone', '--depth=1', '--no-local', '-q', '.', clone);
  assert.throws(() => gatherStaleArchaeology({ ...args, cwd: clone }), /Shallow history/);
});

test('ignores replacement objects when deciding whether a task is contained', (t) => {
  const { cwd, git, commit, root } = fixture(t);
  git('switch', '-qc', 'task');
  const actual = commit('task patch', { 'task.txt': 'one\n' });
  git('replace', actual, root);
  const out = gatherStaleArchaeology({ cwd, base: 'refs/heads/main', head: 'refs/heads/task' });
  assert.equal(out.relationship, 'head-ahead-of-base');
  assert.equal(out.commits[0].oid, actual);
  assert.equal(out.commits[0].subject, 'task patch');
  assert.deepEqual(
    out.paths.headOnly.map(({ path }) => path),
    ['task.txt']
  );
});
