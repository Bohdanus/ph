import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkoutAllowed, inspectWorktree } from '../assert-worktree.mjs';

vi.setConfig({ testTimeout: 30_000 });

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

/** `mainName` and `taskName` are directory names under the fixture root, so a test can make two differ only by whitespace. */
function withFleet(test, { mainName = 'main', taskName = 'task' } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ph-assert-worktree-')));
  const primary = join(root, 'primary');
  const main = join(root, mainName);
  const task = join(root, taskName);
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
    // Only the record terminator comes off: a path may end in whitespace.
    execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\n$/, '');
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
      execFileSync(process.execPath, [resolve('scripts/assert-worktree.mjs'), ...(purpose ? ['--' + purpose] : [])], {
        cwd,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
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

  it.each([
    [
      'unset',
      (git, primary) =>
        ['ph.mainWorktreePath', 'ph.mainWorktreeGitDir'].forEach((key) => git(primary, 'config', '--unset', key)),
    ],
    [
      'empty',
      (git, primary) =>
        ['ph.mainWorktreePath', 'ph.mainWorktreeGitDir'].forEach((key) => git(primary, 'config', key, '')),
    ],
  ])('treats a registration that is %s as no registration, not as the current directory', (_label, clear) => {
    withFleet(({ primary, main, task, git, guard }) => {
      clear(git, primary);
      expect(guard(task)).toBe(true);
      expect(() => guard(main)).toThrow(/must run in a task worktree/);
    });
  });

  it('does not protect an unregistered single clone on main, which is the only checkout it has', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ph-assert-worktree-single-')));
    try {
      const git = (...args) =>
        execFileSync('git', args, {
          cwd: root,
          env: { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'none'), GIT_CONFIG_NOSYSTEM: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      git('init', '-q', '-b', 'main');
      const state = inspectWorktree(root);
      expect(state.designatedMain).toBe(false);
      expect(state.primaryCheckout).toBe(true);
      expect(checkoutAllowed(state, 'build')).toBe(true);
      expect(checkoutAllowed(state)).toBe(false);
      // Any registration, even a stale one, makes the branch the protected main again.
      git('config', 'ph.mainWorktreePath', join(root, 'gone'));
      expect(inspectWorktree(root).designatedMain).toBe(true);
      git('config', '--unset', 'ph.mainWorktreePath');
      git('config', 'ph.mainWorktreeGitDir', join(root, 'gone-gitdir'));
      expect(inspectWorktree(root).designatedMain).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // A path may legally begin or end in whitespace; trimming it names another directory (PEWORK-1580). Windows does not
  // keep a trailing space in a directory name, so there the name differs from its neighbour by a leading one.
  const PADDED_MAIN = process.platform === 'win32' ? ' main' : 'main ';
  describe.each([
    ['is missing', (root) => join(root, 'gone')],
    ['is the space-suffixed main', (_root, main) => main],
  ])(
    'a task and a main whose directory names differ only by a space at an end, with the registered path that %s',
    (_label, registered) => {
      const options = { mainName: PADDED_MAIN, taskName: 'main' };

      it('classifies each checkout by its own path', () => {
        withFleet(({ root, primary, main, task, mainGitDir, git, guard }) => {
          git(primary, 'config', 'ph.mainWorktreePath', registered(root, main));
          const mainLayout = inspectWorktree(main);
          const taskLayout = inspectWorktree(task);
          // Git and the temporary directory can use different Windows names for the same path.
          const mainTop = realpathSync.native(mainLayout.top);
          const taskTop = realpathSync.native(taskLayout.top);
          expect(mainTop).toBe(realpathSync.native(main));
          expect(taskTop).toBe(realpathSync.native(task));
          expect(mainTop).not.toBe(taskTop);
          expect(mainLayout.designatedMain).toBe(true);
          expect(taskLayout.designatedMain).toBe(false);
          expect(() => guard(main)).toThrow(/must run in a task worktree/);
          expect(guard(task)).toBe(true);
          expect(git(main, 'rev-parse', '--absolute-git-dir')).toBe(mainGitDir);
        }, options);
      });
    }
  );
});
