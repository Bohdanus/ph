import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { assessPath, auditCommit, auditMerges, parseRawDiff } from '../audit-merge-loss.mjs';

vi.setConfig({ testTimeout: 60_000 });

const directories = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function blob(text, mode = '100644') {
  return { mode, data: Buffer.from(text) };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'merge-loss-'));
  directories.push(dir);
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-02T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-02T00:00:00Z',
  };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  const commit = (text, parents = []) => {
    writeFileSync(join(dir, 'file.txt'), text);
    git('add', 'file.txt');
    const tree = git('write-tree');
    return git('commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent]), '-m', 'fixture');
  };
  const base = commit('base\n');
  const left = commit('base\nleft\n', [base]);
  const right = commit('base\nright\n', [base]);
  const merge = commit('base\nleft\nresolution\n', [left, right]);
  return { dir, git, merge, left, right, env, commit };
}

describe('historical merge loss audit', () => {
  it('detects partial losses and restored deletions while tolerating reordered lines', () => {
    expect(assessPath(blob('a\nb\n'), blob('a\nc\n'), blob('b\na\n'))).toMatchObject({
      missingLines: 1,
      restoredLines: 1,
    });
    expect(assessPath(blob('a\n'), blob('a\nb\n'), blob('b\na\n'))).toMatchObject({
      missingLines: 0,
      restoredLines: 0,
    });
  });

  it('accounts for repeated lines without treating retained copies as changes', () => {
    expect(assessPath(blob('a\n'), blob('a\na\n'), blob('a\n')).missingLines).toBe(1);
    expect(assessPath(blob('a\na\n'), blob('a\n'), blob('a\n')).restoredLines).toBe(0);
    expect(assessPath(blob('a\na\n'), blob('a\n'), blob('a\na\n')).restoredLines).toBe(1);
  });

  it('reports whole paths, mode changes, and unassessable binary content', () => {
    expect(assessPath(null, blob('x'), null).missingPath).toBe(1);
    expect(assessPath(blob('x'), null, blob('x')).restoredPath).toBe(1);
    expect(assessPath(blob('x'), blob('x', '100755'), blob('x')).modeLost).toBe(1);
    expect(assessPath(blob('x'), blob('\0x'), blob('y')).unassessed).toBe(true);
    expect(assessPath(null, null, null).missingLines).toBe(0);
  });

  it('rejects malformed raw diff records', () => {
    expect(parseRawDiff(Buffer.alloc(0)).size).toBe(0);
    expect(() => parseRawDiff(Buffer.from('bad\0path\0'))).toThrow();
    expect(() => parseRawDiff(Buffer.from('unterminated'))).toThrow();
  });

  it('finds a mixed resolution in real Git without changing the index or refs', () => {
    const { dir, git, merge } = fixture();
    const snapshot = () => [git('for-each-ref'), git('write-tree'), git('status', '--porcelain')];
    const before = snapshot();
    const report = auditMerges({ cwd: dir, ref: merge, since: '2000-01-01' });
    expect(report).toMatchObject({ total: 1, scanned: 1, truncated: false, unassessed: 0, incomplete: [] });
    expect(report.ranked).toHaveLength(1);
    expect(report.ranked[0].findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ parent: 2, path: 'file.txt', missingLines: 1 })])
    );
    expect(snapshot()).toEqual(before);
  });

  it('validates input and exits nonzero for an incomplete CLI scan', () => {
    const { dir, git, merge } = fixture();
    expect(() => auditMerges({ cwd: dir, ref: merge, since: 'bad' })).toThrow();
    expect(() => auditMerges({ cwd: dir, ref: merge, limit: 0 })).toThrow();
    const second = git(
      'commit-tree',
      git('write-tree'),
      '-p',
      merge,
      '-p',
      git('rev-parse', merge + '^1'),
      '-m',
      'second'
    );
    const cli = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, '../audit-merge-loss.mjs'),
        '--ref',
        second,
        '--since',
        '2000-01-01',
        '--limit',
        '1',
        '--json',
      ],
      { cwd: dir, encoding: 'utf8' }
    );
    expect(cli.status).toBe(2);
    expect(JSON.parse(cli.stdout)).toMatchObject({ truncated: true, scanned: 1, total: 2 });
  });

  it('inspects single-parent deletions separately and rejects merges', () => {
    const { dir, merge, left, commit } = fixture();
    const deletion = commit('replacement\n', [left]);
    expect(auditCommit({ cwd: dir, ref: deletion }).findings).toEqual([
      { path: 'file.txt', removedLines: 2, removedPath: 0 },
    ]);
    expect(() => auditCommit({ cwd: dir, ref: merge })).toThrow('exactly one parent');
  });

  it('does not prune newer-dated ancestors behind an older-dated commit', () => {
    const { dir, git, merge, env } = fixture();
    env.GIT_COMMITTER_DATE = '2020-01-01T00:00:00Z';
    const older = git('commit-tree', git('write-tree'), '-p', merge, '-m', 'older');
    expect(auditMerges({ cwd: dir, ref: older, since: '2025-01-01' }).total).toBe(1);
  });

  it('keeps crisscross merge bases separate and reports the ambiguity', () => {
    const { dir, merge, left, right, commit } = fixture();
    const otherMerge = commit('base\nright\n', [right, left]);
    const tip = commit('base\nresolved\n', [merge, otherMerge]);
    const report = auditMerges({ cwd: dir, ref: tip, since: '2000-01-01' });
    expect(report.incomplete).toEqual([{ merge: tip, reason: 'multiple merge bases' }]);
    expect(report.ambiguous).toHaveLength(1);
    expect(report.ambiguous[0].alternatives.map((item) => item.base).sort()).toEqual([left, right].sort());
  });
});
