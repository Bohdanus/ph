import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reviewPreviewCustody } from '../lib/review-preview-custody.mjs';

vi.setConfig({ testTimeout: 30_000 });

const roots = [];
function git(cwd, ...args) {
  return execFileSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  ).trim();
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'review-custody-'));
  roots.push(root);
  const repo = join(root, 'repo');
  git(root, 'init', '-b', 'main', repo);
  writeFileSync(join(repo, 'base.txt'), 'base');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  const mainSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', '-c', 'source');
  writeFileSync(join(repo, 'source.txt'), 'source');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'source');
  const sourceSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', 'main');
  const checkout = join(root, 'review');
  git(repo, 'worktree', 'add', '--detach', checkout, mainSha);
  git(checkout, 'merge', '--no-ff', '--no-commit', 'source');
  return { repo, checkout, sourceRef: 'refs/heads/source', sourceSha, mainSha };
}
function snapshot(f) {
  const dir = git(f.checkout, 'rev-parse', '--absolute-git-dir');
  return ['index', 'MERGE_HEAD', 'HEAD'].map((name) => readFileSync(join(dir, name)).toString('hex'));
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('read-only review preview custody', () => {
  it('receipts a prepared merge without changing its index or markers', () => {
    const f = fixture();
    const before = snapshot(f);
    const receipt = reviewPreviewCustody(f);
    expect(receipt.status).toBe('receipt-complete');
    expect(receipt.merge.heads).toEqual([f.sourceSha]);
    expect(receipt.indexTree).toBe(git(f.checkout, 'write-tree'));
    expect(receipt.inventory).toContainEqual({ kind: 'tracked', xy: 'A.', path: 'source.txt' });
    expect(snapshot(f)).toEqual(before);
  });

  it('flags dirty and untracked entries without returning their contents', () => {
    const f = fixture();
    writeFileSync(join(f.checkout, 'base.txt'), 'private changed content');
    writeFileSync(join(f.checkout, 'extra.txt'), 'private untracked content');
    const before = snapshot(f);
    const receipt = reviewPreviewCustody(f);
    expect(receipt.status).toBe('owner-intervention');
    expect(receipt.issues).toContain('worktree-not-clean');
    expect(receipt.untrackedHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(receipt)).not.toContain('private untracked content');
    expect(snapshot(f)).toEqual(before);
  });

  it.each(['--assume-unchanged', '--skip-worktree'])(
    'refuses a hidden modified file with %s without touching the index',
    (flag) => {
      const f = fixture();
      git(f.checkout, 'update-index', flag, 'base.txt');
      writeFileSync(join(f.checkout, 'base.txt'), 'hidden private change');
      const before = snapshot(f);
      const receipt = reviewPreviewCustody(f);
      expect(receipt.status).toBe('owner-intervention');
      expect(receipt.issues).toContain('index-visibility-unsupported');
      expect(readFileSync(join(f.checkout, 'base.txt'), 'utf8')).toBe('hidden private change');
      expect(snapshot(f)).toEqual(before);
    }
  );

  it('rejects moved pins, unregistered paths and missing merge markers', () => {
    const f = fixture();
    expect(reviewPreviewCustody({ ...f, sourceSha: f.mainSha }).issues).toContain('source-ref-mismatch');
    expect(reviewPreviewCustody({ ...f, checkout: join(f.checkout, 'missing') }).status).toBe('unknown');
    expect(reviewPreviewCustody({ ...f, checkout: f.repo }).issues).toContain('merge-head-absent');
  });

  it('does not certify a conflicted index', () => {
    const f = fixture();
    git(f.checkout, 'merge', '--abort');
    writeFileSync(join(f.checkout, 'base.txt'), 'other');
    git(f.checkout, 'add', '.');
    git(f.checkout, 'commit', '-m', 'diverge');
    git(f.repo, 'switch', 'source');
    writeFileSync(join(f.repo, 'base.txt'), 'source change');
    git(f.repo, 'add', '.');
    git(f.repo, 'commit', '-m', 'conflicting source');
    const sourceSha = git(f.repo, 'rev-parse', 'source');
    expect(() => git(f.checkout, 'merge', '--no-ff', '--no-commit', 'source')).toThrow();
    const receipt = reviewPreviewCustody({ ...f, sourceSha });
    expect(receipt.indexTree).toBeNull();
    expect(receipt.issues).toContain('index-conflicted');
  });
});
