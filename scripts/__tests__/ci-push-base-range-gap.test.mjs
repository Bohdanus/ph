import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectPushBase } from '../ci-push-base.mjs';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function history() {
  const cwd = mkdtempSync(join(tmpdir(), 'pe2460-range-gap-'));
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.name', 'Fixture');
  git(cwd, 'config', 'user.email', 'fixture@example.invalid');
  const commit = (name, parentContent) => {
    execFileSync('sh', ['-c', 'printf %s "$1" > state.txt', 'fixture', name], { cwd });
    git(cwd, 'add', 'state.txt');
    git(cwd, 'commit', '-qm', name);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  const A = commit('A', '');
  const B = commit('B', A);
  const C = commit('C', B);
  const D = commit('D', C);
  const isAncestor = (sha, of) => {
    try { git(cwd, 'merge-base', '--is-ancestor', sha, of); return true; }
    catch { return false; }
  };
  return { cwd, A, B, C, D, isAncestor };
}

test('a later isolated green range cannot prove an earlier queued push range (PEWORK-2460)', () => {
  const h = history();
  try {
    const runs = [
      { id: 'C-run', head_sha: h.C, rangeBase: h.B, conclusion: 'success' },
      { id: 'B-run', head_sha: h.B, conclusion: 'cancelled' },
    ];
    const result = selectPushBase({
      before: h.D,
      runs,
      isAncestor: h.isAncestor,
      checksPassed: (run) => run.id === 'C-run',
      floor: () => h.A,
    });

    // This is the current selector's exact result: it advances directly to C.
    // But C only checked B..C; the earlier A..B push was cancelled and remains
    // unqualified. A latest passing run is not a continuous coverage frontier.
    assert.deepEqual(result, { base: h.C, reason: 'last-passed-range-checks' });
    const earlierUnqualified = git(h.cwd, 'rev-list', h.B, `^${h.A}`).split('\n');
    const laterCovered = git(h.cwd, 'rev-list', h.C, `^${h.B}`).split('\n');
    assert.deepEqual(earlierUnqualified, [h.B]);
    assert.deepEqual(laterCovered, [h.C]);
    assert.equal(laterCovered.includes(h.B), false);
  } finally {
    rmSync(h.cwd, { recursive: true, force: true });
  }
});

test('a verified bootstrap range can advance only from its covered frontier', () => {
  const h = history();
  try {
    const result = selectPushBase({
      before: h.D,
      runs: [{ id: 'bootstrap', head_sha: h.D, rangeBase: h.A, conclusion: 'success' }],
      isAncestor: h.isAncestor,
      checksPassed: (run) => run.id === 'bootstrap',
      floor: () => h.A,
    });
    assert.deepEqual(result, { base: h.D, reason: 'last-passed-range-checks' });
    const bootstrapCovered = git(h.cwd, 'rev-list', h.D, `^${h.A}`).split('\n');
    assert.ok(bootstrapCovered.includes(h.B));
  } finally {
    rmSync(h.cwd, { recursive: true, force: true });
  }
});
