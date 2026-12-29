import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { collectOrphanBranches, main, parseMergeTreeResult, report, scanOrphanBranches } from '../orphan-branches.mjs';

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
  g('branch', 'merged', 'main');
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

  it('still lists branches from a detached worktree, leaving out the detached commit itself', () => {
    // `git branch --no-merged` prints a "(HEAD detached ...)" row here, which the strict roster rejected.
    const root = fixture();
    try {
      const g = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
      const detached = join(root, 'detached-wt');
      g('worktree', 'add', '--quiet', '--detach', detached, 'main');
      execFileSync('git', ['commit', '--quiet', '--allow-empty', '-m', 'on no branch'], {
        cwd: detached,
        stdio: 'ignore',
      });
      const rows = collectOrphanBranches({ cwd: detached, base: 'main' });
      expect(rows.map((r) => r.name)).toEqual(['orphan']);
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
        expect(JSON.parse(String(write.mock.calls[0][0]))).toMatchObject({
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

describe('bounded orphan inspection', () => {
  const oid = (n) => String(n).padStart(40, 'a');
  const ok = (out) => ({ status: 0, stdout: Buffer.from(out) });
  function fixtureRunner({ failure, tick = () => {} } = {}) {
    const calls = [];
    const run = (command, args, options) => {
      calls.push({ command, args, options });
      tick(args);
      const failed = failure?.(args);
      if (failed) return failed;
      if (args[0] === 'show-ref') return ok('');
      if (args[0] === 'rev-parse') return ok(oid(1) + '\n');
      if (args[0] === 'worktree') return ok('worktree /repo\0HEAD ' + oid(1) + '\0branch refs/heads/main\0\0');
      if (args[0] === 'for-each-ref')
        return ok(
          ['c', 'a', 'b']
            .map((name, i) => 'refs/heads/' + name + '\t' + oid(i + 2) + '\t2026-01-02T00:00:00Z\n')
            .join('')
        );
      if (args[0] === 'rev-list') return ok('2\n');
      if (args[0] === 'merge-tree') return ok(oid(9) + '\0');
      throw new Error('Unexpected Git command');
    };
    return { run, calls };
  }

  it('counts all candidates with zero detail calls for limit zero', () => {
    const { run, calls } = fixtureRunner();
    const scan = scanOrphanBranches({ run, limit: 0 });
    expect(scan).toMatchObject({
      count: 3,
      inspected: 0,
      unknown: 0,
      incomplete: true,
      stopReason: 'limit-zero',
      ranking: 'inspected-only',
      branches: [],
    });
    expect(calls.map((c) => c.args[0])).toEqual(['show-ref', 'rev-parse', 'worktree', 'for-each-ref']);
  });

  it('ranks the full roster before applying the output limit when the scan completes', () => {
    const { run, calls } = fixtureRunner({
      failure: (args) =>
        args[0] === 'merge-tree' && args.at(-1) === oid(2)
          ? { status: 1, stdout: Buffer.from(oid(9) + '\0conflict\0') }
          : null,
    });
    const scan = scanOrphanBranches({ run, limit: 1 });
    expect(scan).toMatchObject({ count: 3, inspected: 3, unknown: 0, incomplete: false, ranking: 'complete' });
    expect(scan.branches.map((r) => r.name)).toEqual(['c']);
    expect(calls.filter((c) => c.args[0] === 'merge-tree')).toHaveLength(3);
    for (const { command, options } of calls) {
      expect(command).toBe('git');
      expect(options.timeout).toBeGreaterThan(0);
      expect(options.timeout).toBeLessThanOrEqual(5000);
      expect(options.maxBuffer).toBeGreaterThan(0);
    }
    const detail = calls.filter((c) => c.args[0] === 'rev-list' || c.args[0] === 'merge-tree');
    expect(detail.every(({ args }) => args.some((arg) => arg.includes(oid(1))))).toBe(true);
  });

  it('excludes every held branch in a multi-worktree roster', () => {
    const { run } = fixtureRunner({
      failure: (args) => {
        if (args[0] === 'worktree')
          return ok(
            'worktree /repo\0HEAD ' +
              oid(1) +
              '\0branch refs/heads/main\0\0' +
              'worktree /other path\0HEAD ' +
              oid(2) +
              '\0branch refs/heads/a\0\0' +
              'worktree /detached\0HEAD ' +
              oid(3) +
              '\0detached\0\0'
          );
      },
    });
    const scan = scanOrphanBranches({ run });
    expect(scan).toMatchObject({ count: 2, inspected: 2 });
    expect(scan.branches.map((r) => r.name).sort()).toEqual(['b', 'c']);
  });

  it('ranks unknown and conflicting branches before clean ones', () => {
    const { run } = fixtureRunner({
      failure: (args) => {
        if (args[0] !== 'merge-tree') return;
        if (args.at(-1) === oid(4)) return { status: 1, stdout: Buffer.from('broken') };
        if (args.at(-1) === oid(2)) return { status: 1, stdout: Buffer.from(oid(9) + '\0file\0') };
      },
    });
    const scan = scanOrphanBranches({ run, limit: 2 });
    expect(scan).toMatchObject({ count: 3, inspected: 3, unknown: 1, incomplete: true });
    expect(scan.branches.map((r) => [r.name, r.conflicts])).toEqual([
      ['b', -1],
      ['c', 1],
    ]);
  });

  it('accepts arbitrary worktree path bytes while matching UTF-8 branch names', () => {
    const { run } = fixtureRunner({
      failure: (args) => {
        if (args[0] === 'worktree')
          return {
            status: 0,
            stdout: Buffer.concat([
              Buffer.from('worktree /'),
              Buffer.from([0xff]),
              Buffer.from('\0HEAD ' + oid(1) + '\0branch refs/heads/a\0\0'),
            ]),
          };
      },
    });
    expect(scanOrphanBranches({ run })).toMatchObject({ count: 2, inspected: 2 });
    expect(
      scanOrphanBranches({ run })
        .branches.map((r) => r.name)
        .sort()
    ).toEqual(['b', 'c']);
  });

  it('refuses to hide a partial scan from legacy array callers', () => {
    const { run } = fixtureRunner();
    expect(() => collectOrphanBranches({ run, scanLimit: 2 })).toThrow(/incomplete/i);
    expect(collectOrphanBranches({ run, limit: 1 })).toHaveLength(3);
  });

  it('uses a deterministic prefix and labels partial ranking', () => {
    const { run, calls } = fixtureRunner();
    const scan = scanOrphanBranches({ run, scanLimit: 2 });
    expect(scan).toMatchObject({
      count: 3,
      inspected: 2,
      incomplete: true,
      stopReason: 'scan-limit',
      ranking: 'inspected-only',
    });
    expect(scan.branches.map((r) => r.name)).toEqual(['a', 'b']);
    expect(calls.filter((c) => c.args[0] === 'merge-tree')).toHaveLength(2);
    expect(report(scan.branches, { total: scan.count, scan })).toContain('Ranking covers inspected branches only');
  });

  it('keeps failed or malformed detail unknown and never invents a clean result', () => {
    const { run } = fixtureRunner({
      failure: (args) => {
        if (args[0] === 'rev-list') return { status: null, error: new Error('timeout') };
        if (args[0] === 'merge-tree') return ok('truncated');
      },
    });
    const scan = scanOrphanBranches({ run });
    expect(scan).toMatchObject({ count: 3, inspected: 3, unknown: 3, incomplete: true, stopReason: 'unknown-results' });
    expect(scan.ranking).toBe('unknown-first');
    expect(report(scan.branches, { total: scan.count, scan })).toContain('Unknown details are ranked first');
    expect(scan.branches.every((r) => r.ahead === -1 && r.behind === -1 && r.conflicts === -1)).toBe(true);
    expect(report(scan.branches, { total: scan.count, scan })).toContain('?    conflicts');
  });

  it('rejects suspicious detail output even when it resembles a valid result', () => {
    const { run } = fixtureRunner({
      failure: (args) => {
        if (args[0] === 'rev-list') return { status: 0, stdout: Buffer.from([0xb1, 0x0a]) };
        if (args[0] === 'merge-tree')
          return {
            status: 1,
            stdout: Buffer.from(oid(9) + '\0file\0'),
            stderr: Buffer.from('error: partial output'),
          };
      },
    });
    const scan = scanOrphanBranches({ run });
    expect(scan.unknown).toBe(3);
    expect(scan.ranking).toBe('unknown-first');
    expect(report(scan.branches, { total: scan.count, scan })).toContain('Unknown details are ranked first');
    expect(scan.branches.every((r) => r.ahead === -1 && r.behind === -1 && r.conflicts === -1)).toBe(true);
    const badTree = Buffer.concat([Buffer.alloc(40, 0xe1), Buffer.from('\0')]);
    expect(parseMergeTreeResult(0, badTree)).toBe(-1);
  });

  it('stops issuing commands after the deadline and marks unfinished detail unknown', () => {
    let clock = 0;
    const { run, calls } = fixtureRunner({
      tick: () => {
        clock += 1;
      },
    });
    const scan = scanOrphanBranches({ run, now: () => clock, timeoutMs: 5 });
    expect(scan).toMatchObject({ count: 3, inspected: 1, unknown: 1, incomplete: true, stopReason: 'deadline' });
    expect(scan.branches[0]).toMatchObject({ behind: 2, ahead: -1, conflicts: -1 });
    expect(calls).toHaveLength(5);
    expect(calls.at(-1).options.timeout).toBe(1);
  });

  it.each(['worktree', 'for-each-ref', 'rev-parse'])('fails closed on unreadable %s enumeration', (command) => {
    const { run } = fixtureRunner({
      failure: (args) => (args[0] === command ? { status: null, error: new Error('timeout') } : null),
    });
    expect(() => scanOrphanBranches({ run })).toThrow(/repository roster or base/);
  });

  it('rejects malformed or truncated rosters rather than claiming no orphans', () => {
    for (const [command, output] of [
      ['worktree', 'worktree /repo\0branch refs/heads/main\0'],
      ['for-each-ref', 'refs/heads/bad\tinvalid\t2026-01-02T00:00:00Z\n'],
      ['for-each-ref', 'refs/heads/a\t' + oid(2) + '\t2026-01-02T00:00:00Z'],
    ]) {
      const { run } = fixtureRunner({ failure: (args) => (args[0] === command ? ok(output) : null) });
      expect(() => scanOrphanBranches({ run })).toThrow(/roster/i);
    }
  });

  it.each([
    ['--scan-limit', '-1'],
    ['--scan-limit', '1001'],
    ['--timeout-ms', '0'],
    ['--timeout-ms', '120001'],
    ['--scan-limit=1'],
  ])('rejects invalid bounded options %s %s', (...args) => {
    expect(() => main(args, { cwd: '/nonexistent' })).toThrow(/scan-limit|timeout-ms/);
  });
});
