import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { collectOrphanBranches, main, parseMergeTreeResult, report } from '../orphan-branches.mjs';

vi.setConfig({ testTimeout: 20_000 });
const rmOptions = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };

/**
 * A repository with three unmerged branches: one whose worktree still exists, one whose
 * worktree is gone, and one already merged.
 */
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orphan-branches-')));
  const g = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  // Absolute only: `write(join(orphan, name))` would be joined twice and ENOENT.
  const write = (path, body) => writeFileSync(path, body);
  g('init', '--initial-branch=main', '--quiet');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  write(join(root, 'base.txt'), 'base\n');
  g('add', '-A');
  g('commit', '--quiet', '-m', 'base');

  const orphan = join(root, 'orphan-wt');
  g('worktree', 'add', '--quiet', '-b', 'orphan', orphan);
  write(join(orphan, 'orphan.txt'), 'orphan\n');
  execFileSync('git', ['add', '-A'], { cwd: orphan, stdio: 'ignore' });
  execFileSync('git', ['commit', '--quiet', '-m', 'orphan commit'], { cwd: orphan, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'remove', orphan], { cwd: root, stdio: 'ignore' });

  const held = join(root, 'held-wt');
  g('worktree', 'add', '--quiet', '-b', 'held', held);
  write(join(held, 'held.txt'), 'held\n');
  execFileSync('git', ['add', '-A'], { cwd: held, stdio: 'ignore' });
  execFileSync('git', ['commit', '--quiet', '-m', 'held commit'], { cwd: held, stdio: 'ignore' });

  write(join(root, 'base.txt'), 'main moves\n');
  g('add', '-A');
  g('commit', '--quiet', '-m', 'main moves on');
  return root;
}

describe('a branch nobody holds', () => {
  it('reports an unmerged branch with no worktree and skips one that has it', () => {
    const root = fixture();
    try {
      const rows = collectOrphanBranches({ cwd: root, base: 'main' });
      // The branch whose worktree was removed is the whole point: it is invisible to
      // worktree-inventory, repo-state and dispose, all of which are per-worktree.
      expect(rows.map((r) => r.name)).toEqual(['orphan']);
      expect(rows[0].ahead).toBe(1);
      expect(rows[0].conflicts).toBe(0);
    } finally {
      rmSync(root, rmOptions);
    }
  });

  it('counts a conflicting path from BOTH of git phrasings', () => {
    // `modify/delete` prints "deleted in X and modified in Y", never "Merge conflict in".
    // A regex that reads only the first phrasing undercounts the class that has no marker.
    const root = fixture();
    try {
      const g = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
      const orphan = join(root, 'orphan2-wt');
      g('worktree', 'add', '--quiet', '-b', 'orphan2', orphan);
      // Every one of these runs INSIDE the worktree. Run against `root` they land on main, and
      // the fixture then asserts nothing at all — which is exactly what the first version of this
      // test did, and why it passed vacuously on a branch that had no commit on it.
      const inOrphan = (...args) => execFileSync('git', args, { cwd: orphan, stdio: 'ignore' });
      rmSync(join(orphan, 'base.txt'), { force: true });
      inOrphan('add', '-A');
      inOrphan('commit', '--quiet', '-m', 'branch deletes base.txt');
      // `--force`: the branch deleted a tracked file, so the worktree is dirty and `remove`
      // alone refuses. The point of the fixture is the branch outliving its worktree, which is
      // what a `rm -rf` would fake by leaving the worktree REGISTERED.
      g('worktree', 'remove', '--force', orphan);
      writeFileSync(join(root, 'base.txt'), 'main edits it\n');
      g('add', '-A');
      g('commit', '--quiet', '-m', 'main edits base.txt');

      const rows = collectOrphanBranches({ cwd: root, base: 'main' });
      const orphan2 = rows.find((r) => r.name === 'orphan2');
      expect(orphan2).toBeTruthy();
      expect(orphan2.conflicts).toBeGreaterThan(0);
    } finally {
      rmSync(root, rmOptions);
    }
  });

  it('says so plainly when there is nothing to report', () => {
    expect(report([], { base: 'main' })).toMatch(/^orphan-branches: none\./);
  });

  it('prints valid JSON for the machine-readable report', () => {
    const root = fixture();
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      expect(main(['--json', '--limit', '1'], { cwd: root })).toBe(0);
      expect(JSON.parse(String(write.mock.calls[0][0]))).toMatchObject({
        base: 'main',
        count: 1,
        branches: [{ name: 'orphan' }],
      });
    } finally {
      write.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs as a directly invoked CLI with a Windows file path', () => {
    const root = fixture();
    try {
      const scriptPath = resolve(process.cwd(), 'scripts/orphan-branches.mjs');
      const stdout = execFileSync(process.execPath, [scriptPath, '--json'], {
        cwd: root,
        encoding: 'utf8',
      });
      expect(JSON.parse(stdout)).toMatchObject({
        base: 'main',
        count: 1,
        branches: [{ name: 'orphan' }],
      });
    } finally {
      rmSync(root, rmOptions);
    }
  });

  it('states that it retires nothing', () => {
    const text = report([{ name: 'x', base: 'main', lastCommit: '2026-10-05', behind: 3, ahead: 1, conflicts: 2 }], {
      base: 'main',
    });
    // A report that also acted would be a second `dispose` with none of dispose's checks.
    expect(text).toMatch(/Nothing here is retired by this command/);
    expect(text).toMatch(/x\s+2\s+conflicts\s+3\s+behind/);
  });

  it('keeps total count separate from limited JSON branches', () => {
    const root = fixture();
    try {
      const g = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
      const extra = join(root, 'extra-wt');
      g('worktree', 'add', '--quiet', '-b', 'orphan-extra', extra);
      writeFileSync(join(extra, 'extra.txt'), 'extra\n');
      execFileSync('git', ['add', '-A'], { cwd: extra, stdio: 'ignore' });
      execFileSync('git', ['commit', '--quiet', '-m', 'orphan-extra commit'], { cwd: extra, stdio: 'ignore' });
      g('worktree', 'remove', extra);
      const rows = collectOrphanBranches({ cwd: root, base: 'main' });
      expect(rows).toHaveLength(2);

      const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      try {
        expect(main(['--json', '--limit', '1'], { cwd: root })).toBe(0);
        expect(JSON.parse(String(write.mock.calls[0][0]))).toEqual({
          base: 'main',
          count: rows.length,
          branches: rows.slice(0, 1),
        });
      } finally {
        write.mockRestore();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('structured conflict inventory', () => {
  it('does not report a rename/rename conflict as clean', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'orphan-rename-')));
    const g = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    try {
      g('init', '--initial-branch=main', '--quiet');
      g('config', 'user.email', 't@t');
      g('config', 'user.name', 't');
      writeFileSync(join(root, 'old.txt'), 'unchanged content\n'.repeat(30));
      g('add', '-A');
      g('commit', '--quiet', '-m', 'base');
      g('switch', '--quiet', '-c', 'side');
      g('mv', 'old.txt', 'side.txt');
      g('commit', '--quiet', '-m', 'side rename');
      g('switch', '--quiet', 'main');
      g('mv', 'old.txt', 'main.txt');
      g('commit', '--quiet', '-m', 'main rename');
      const rows = collectOrphanBranches({ cwd: root });
      expect(rows.find((row) => row.name === 'side').conflicts).toBeGreaterThan(0);
    } finally {
      rmSync(root, rmOptions);
    }
  });

  it.each(['-1', '1.5', '1e3', '10001', '--json', ''])(
    'rejects invalid limits before reading a repository: %s',
    (limit) => {
      expect(() => main(['--limit', limit], { cwd: '/nonexistent' })).toThrow(/limit/i);
    }
  );
});

describe('merge-tree result validation', () => {
  const tree = 'a'.repeat(40) + '\0';
  it('distinguishes a clean tree, conflict paths, and an unknown result', () => {
    expect(parseMergeTreeResult(0, Buffer.from(tree))).toBe(0);
    expect(parseMergeTreeResult(1, Buffer.from(tree + 'old\0new\0old\0'))).toBe(2);
    expect(parseMergeTreeResult(1, Buffer.from(tree))).toBe(-1);
    expect(parseMergeTreeResult(1, Buffer.from(''))).toBe(-1);
    expect(parseMergeTreeResult(2, Buffer.from(tree + 'file\0'))).toBe(-1);
    expect(parseMergeTreeResult(0, Buffer.from(tree + 'file\0'))).toBe(-1);
    expect(parseMergeTreeResult(1, Buffer.from(tree + 'unterminated'))).toBe(-1);
    expect(parseMergeTreeResult(1, Buffer.from(tree + '\0'))).toBe(-1);
  });

  it('keeps distinct non-UTF-8 paths distinct', () => {
    const output = Buffer.concat([Buffer.from(tree), Buffer.from([0xfe, 0, 0xff, 0])]);
    expect(parseMergeTreeResult(1, output)).toBe(2);
  });

  it('reports binary conflicts without changing refs, the index tree, or working files', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'orphan-binary-')));
    const g = (...args) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    try {
      g('init', '--initial-branch=main', '--quiet');
      g('config', 'user.email', 't@t');
      g('config', 'user.name', 't');
      writeFileSync(join(root, 'caf\u00e9 file.bin'), Buffer.from([0, 1, 2]));
      g('add', '-A');
      g('commit', '--quiet', '-m', 'base');
      g('switch', '--quiet', '-c', 'side');
      writeFileSync(join(root, 'caf\u00e9 file.bin'), Buffer.from([0, 3, 4]));
      g('commit', '--quiet', '-am', 'side');
      g('switch', '--quiet', 'main');
      writeFileSync(join(root, 'caf\u00e9 file.bin'), Buffer.from([0, 5, 6]));
      g('commit', '--quiet', '-am', 'main');
      // A tag with the branch name must not change which tip is inspected.
      g('tag', 'side', 'main');
      g('tag', 'main', 'refs/heads/side');
      const refs = g('show-ref');
      const index = g('write-tree');
      const status = g('status', '--porcelain=v1');
      expect(collectOrphanBranches({ cwd: root }).find((row) => row.name === 'side').conflicts).toBe(1);
      expect(g('show-ref')).toBe(refs);
      expect(g('write-tree')).toBe(index);
      expect(g('status', '--porcelain=v1')).toBe(status);
    } finally {
      rmSync(root, rmOptions);
    }
  });

  it('reports a directory/file conflict from Git inventory', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'orphan-directory-')));
    const g = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    try {
      g('init', '--initial-branch=main', '--quiet');
      g('config', 'user.email', 't@t');
      g('config', 'user.name', 't');
      writeFileSync(join(root, 'base'), 'base');
      g('add', '-A');
      g('commit', '--quiet', '-m', 'base');
      g('switch', '--quiet', '-c', 'side');
      mkdirSync(join(root, 'collision'));
      writeFileSync(join(root, 'collision', 'child'), 'side');
      g('add', '-A');
      g('commit', '--quiet', '-m', 'directory');
      g('switch', '--quiet', 'main');
      writeFileSync(join(root, 'collision'), 'main');
      g('add', '-A');
      g('commit', '--quiet', '-m', 'file');
      expect(collectOrphanBranches({ cwd: root }).find((row) => row.name === 'side').conflicts).toBeGreaterThan(0);
    } finally {
      rmSync(root, rmOptions);
    }
  });

  it('reports an unrelated history as unknown rather than clean', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'orphan-unrelated-')));
    const g = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    try {
      g('init', '--initial-branch=main', '--quiet');
      g('config', 'user.email', 't@t');
      g('config', 'user.name', 't');
      writeFileSync(join(root, 'base'), 'base');
      g('add', '-A');
      g('commit', '--quiet', '-m', 'base');
      g('switch', '--quiet', '--orphan', 'unrelated');
      writeFileSync(join(root, 'other'), 'other');
      g('add', '-A');
      g('commit', '--quiet', '-m', 'unrelated');
      g('switch', '--quiet', 'main');
      const row = collectOrphanBranches({ cwd: root }).find((item) => item.name === 'unrelated');
      expect(row.conflicts).toBe(-1);
      expect(report([row])).toContain('?    conflicts');
      expect(() => collectOrphanBranches({ cwd: root, base: 'missing-ref' })).toThrow();
    } finally {
      rmSync(root, rmOptions);
    }
  });

  it('does not claim there are no orphan branches when the limit is zero', () => {
    const root = fixture();
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      expect(main(['--limit', '0'], { cwd: root })).toBe(0);
      const text = String(write.mock.calls[0][0]);
      expect(text).toContain('1 branch(es)');
      expect(text).toContain('No branches shown');
      expect(text).not.toContain('orphan-branches: none');
      expect(main(['--json', '--limit', '0'], { cwd: root })).toBe(0);
      expect(JSON.parse(String(write.mock.calls[1][0]))).toMatchObject({ count: 1, branches: [] });
    } finally {
      write.mockRestore();
      rmSync(root, rmOptions);
    }
  });

  it.each([['--limit'], ['--limit', '1', '--limit', '2'], ['--limit=2']])(
    'rejects malformed limit arguments %s',
    (...args) => expect(() => main(args, { cwd: '/nonexistent' })).toThrow(/limit/i)
  );
});
