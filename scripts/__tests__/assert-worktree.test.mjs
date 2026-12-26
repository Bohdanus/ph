import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkoutAllowed } from '../assert-worktree.mjs';

describe('checkout policy', () => {
  it('uses the build allowance for both build and dist lifecycle hooks', () => {
    const source = readFileSync(resolve('package.json'), 'utf8');
    const scripts = JSON.parse(source).scripts;
    expect(source.match(/^\s*"predist"\s*:/gm)).toHaveLength(1);
    expect(scripts.prebuild).toBe('node scripts/assert-worktree.mjs --build');
    expect(scripts.predist).toBe('node scripts/assert-worktree.mjs --dist');
  });

  it('allows builds in the primary checkout without allowing other guarded commands there', () => {
    const primary = { designatedMain: false, primaryCheckout: true };
    expect(checkoutAllowed(primary, 'build')).toBe(true);
    expect(checkoutAllowed(primary, 'dist')).toBe(true);
    expect(checkoutAllowed(primary)).toBe(false);
    expect(checkoutAllowed(primary, 'test')).toBe(false);
  });

  it('keeps the designated main protected and permits task worktrees', () => {
    for (const purpose of [undefined, 'build', 'dist']) {
      expect(checkoutAllowed({ designatedMain: true, primaryCheckout: false }, purpose)).toBe(false);
      expect(checkoutAllowed({ designatedMain: false, primaryCheckout: false }, purpose)).toBe(true);
    }
  });
});

function withFleet(test) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ph-assert-worktree-')));
  const primary = join(root, 'primary');
  const main = join(root, 'main');
  const task = join(root, 'task');
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith('GIT_') && key !== 'CI' && key !== 'PH_ALLOW_MAIN_NPM'
      )
    ),
    GIT_CONFIG_GLOBAL: join(root, 'empty-global-config'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (cwd, ...args) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git(root, 'init', '-q', '-b', 'primary', primary);
    git(primary, 'config', 'user.name', 'Fixture');
    git(primary, 'config', 'user.email', 'fixture@example.invalid');
    git(primary, 'config', 'core.hooksPath', join(root, 'unused-hooks'));
    writeFileSync(join(primary, 'file.txt'), 'base\n');
    git(primary, 'add', 'file.txt');
    git(primary, 'commit', '-qm', 'base');
    git(primary, 'worktree', 'add', '-q', '-b', 'main', main);
    git(primary, 'worktree', 'add', '-q', '-b', 'task/test', task);
    const mainGitDir = git(main, 'rev-parse', '--absolute-git-dir');
    git(primary, 'config', 'ph.mainWorktreePath', main);
    git(primary, 'config', 'ph.mainWorktreeGitDir', mainGitDir);
    const guard = (cwd, purpose) => {
      execFileSync(
        process.execPath,
        [fileURLToPath(new URL('../assert-worktree.mjs', import.meta.url)), ...(purpose ? ['--' + purpose] : [])],
        { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      );
      return true;
    };
    test({ root, primary, main, task, mainGitDir, git, guard });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('guard against stale main registration', () => {
  it('allows the task gate after registered main moves, without changing its registration or dirty files', () => {
    withFleet(({ root, primary, main, task, mainGitDir, git, guard }) => {
      const moved = join(root, 'moved-main');
      git(primary, 'worktree', 'move', main, moved);
      writeFileSync(join(moved, 'file.txt'), 'unpublished main edit\n');
      writeFileSync(join(moved, 'untracked.txt'), 'keep me\n');
      const status = git(moved, 'status', '--porcelain');
      const config = readFileSync(join(primary, '.git', 'config'), 'utf8');
      expect(guard(task)).toBe(true);
      expect(git(moved, 'status', '--porcelain')).toBe(status);
      expect(readFileSync(join(moved, 'file.txt'), 'utf8')).toBe('unpublished main edit\n');
      expect(readFileSync(join(moved, 'untracked.txt'), 'utf8')).toBe('keep me\n');
      expect(readFileSync(join(primary, '.git', 'config'), 'utf8')).toBe(config);
      expect(git(moved, 'rev-parse', '--absolute-git-dir')).toBe(mainGitDir);
    });
  });

  it('still protects moved registered main by private Git directory even off the main branch', () => {
    withFleet(({ root, primary, main, git, guard }) => {
      const moved = join(root, 'moved-main');
      git(primary, 'worktree', 'move', main, moved);
      git(moved, 'switch', '-qc', 'recovery-inspection');
      expect(() => guard(moved)).toThrow(/must run in a task worktree/);
      expect(() => guard(moved, 'build')).toThrow(/must run in a task worktree/);
    });
  });

  it('still protects the actual main branch when both saved registration paths are missing', () => {
    withFleet(({ root, primary, main, task, git, guard }) => {
      git(primary, 'config', 'ph.mainWorktreePath', join(root, 'missing-main'));
      git(primary, 'config', 'ph.mainWorktreeGitDir', join(root, 'missing-gitdir'));
      expect(guard(task)).toBe(true);
      expect(() => guard(main)).toThrow(/must run in a task worktree/);
      expect(() => guard(primary)).toThrow(/must run in a task worktree/);
      expect(guard(primary, 'build')).toBe(true);
    });
  });

  it('protects the registered path and allows an ordinary named or detached task checkout', () => {
    withFleet(({ root, primary, main, task, git, guard }) => {
      git(main, 'switch', '-qc', 'recovery-inspection');
      git(primary, 'config', 'ph.mainWorktreeGitDir', join(root, 'missing-gitdir'));
      expect(() => guard(main)).toThrow(/must run in a task worktree/);
      expect(guard(task)).toBe(true);
      git(task, 'switch', '-q', '--detach');
      expect(guard(task)).toBe(true);
    });
  });
});
