import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { freezeCheckout, freezeStatus, thawCheckout } from '../lib/landing/converge.mjs';
import { main as mainFreeze } from '../main-freeze.mjs';
import { resolvePaths } from '../main-landing.mjs';
import { registerMainWorktree } from '../main-worktree-guard.mjs';
import {
  commandFailure,
  MAX_FAILURE_REPORT_BYTES,
  parseArgs,
  provisionTask,
  sanitizeFailureText,
  serializeFailureReport,
  TaskProvisionError,
  main as taskMain,
} from '../task-start.mjs';
import { currentGitDir, readOwnerRecord } from '../lib/ownership/index.mjs';
import { acquire as acquirePhLock } from '../lib/ph-lock/index.mjs';

vi.setConfig({ testTimeout: 60_000 });

const roots = [];
const cleanupCallbacks = [];

function createRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ph-task-start-')));
  roots.push(root);
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Task Start Test');
  git('config', 'user.email', 'task-start@example.invalid');
  writeFileSync(join(root, '.gitignore'), '.kilo\n');
  writeFileSync(join(root, 'README.md'), 'base\\n');
  git('add', '.gitignore', 'README.md');
  git('commit', '-qm', 'base');
  expect(registerMainWorktree(root, { required: true })).toBe(true);
  return { root, git, commonDir: resolve(root, '.git') };
}

afterEach(() => {
  for (const cleanup of cleanupCallbacks.splice(0)) {
    try {
      cleanup();
    } catch {}
  }
  for (const root of roots.splice(0)) {
    try {
      thawCheckout({ cwd: root, gitDir: join(root, '.git') });
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

describe('task worktree provisioning', () => {
  const chat = '01a21228-64ff-7793-bf7b-8c317cc72601';
  const otherChat = '01a21870-c1f5-7a21-b6a2-7230fe4b244a';

  function reviewedOptions(repo) {
    return {
      cwd: repo.root,
      slug: 'reviewed-snapshot',
      base: repo.git('rev-parse', 'HEAD'),
      expectTree: repo.git('rev-parse', 'HEAD^{tree}'),
      host: 'codex',
      nativeChatId: chat,
      install: vi.fn(() => 'ok'),
      installDeps: vi.fn(),
    };
  }

  it('keeps the exact reviewed commit and tree when creating and reusing a matching task worktree', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    const created = await provisionTask(options);
    const reused = await provisionTask(options);

    expect(created).toMatchObject({ created: true, baseSha: options.base });
    expect(reused).toMatchObject({ created: false, baseSha: options.base, worktreePath: created.worktreePath });
    expect(repo.git('-C', created.worktreePath, 'rev-parse', 'HEAD')).toBe(options.base);
    expect(repo.git('-C', reused.worktreePath, 'rev-parse', 'HEAD')).toBe(options.base);
    expect(repo.git('-C', created.worktreePath, 'rev-parse', 'HEAD^{tree}')).toBe(options.expectTree);
    expect(options.installDeps).toHaveBeenCalledTimes(2);
  });

  it('rejects a wrong review tree before creating a worktree or running installation', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    const before = repo.git('worktree', 'list', '--porcelain');

    await expect(provisionTask({ ...options, expectTree: 'a'.repeat(40) })).rejects.toThrow('reviewed tree');

    expect(repo.git('worktree', 'list', '--porcelain')).toBe(before);
    expect(options.install).not.toHaveBeenCalled();
    expect(options.installDeps).not.toHaveBeenCalled();
  });

  it('rejects a same-owner task reused at a different commit even when the tree is identical', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    const created = await provisionTask(options);
    repo.git('-C', created.worktreePath, 'commit', '--allow-empty', '-qm', 'advanced task');
    expect(repo.git('-C', created.worktreePath, 'rev-parse', 'HEAD^{tree}')).toBe(options.expectTree);
    const advanced = repo.git('-C', created.worktreePath, 'rev-parse', 'HEAD');
    options.install.mockClear();
    options.installDeps.mockClear();

    await expect(provisionTask(options)).rejects.toThrow('no longer matches the reviewed');

    expect(repo.git('-C', created.worktreePath, 'rev-parse', 'HEAD')).toBe(advanced);
    expect(options.install).not.toHaveBeenCalled();
    expect(options.installDeps).not.toHaveBeenCalled();
  });

  it('preserves a dirty reviewed checkout and refuses to reinstall hooks and dependencies', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    const created = await provisionTask(options);
    repo.git('-C', created.worktreePath, 'update-index', '--force-remove', 'README.md');
    const before = repo.git('-C', created.worktreePath, 'status', '--porcelain');
    options.install.mockClear();
    options.installDeps.mockClear();

    await expect(provisionTask(options)).rejects.toThrow('reviewed task checkout must be clean');

    expect(before).toContain('D  README.md');
    expect(repo.git('-C', created.worktreePath, 'status', '--porcelain')).toBe(before);
    expect(options.install).not.toHaveBeenCalled();
    expect(options.installDeps).not.toHaveBeenCalled();
  });

  it.each(['--assume-unchanged', '--skip-worktree'])('refuses a reviewed checkout with %s entries', async (flag) => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    const created = await provisionTask(options);
    repo.git('-C', created.worktreePath, 'update-index', flag, 'README.md');
    expect(repo.git('-C', created.worktreePath, 'status', '--porcelain')).toBe('');
    options.install.mockClear();
    options.installDeps.mockClear();

    await expect(provisionTask(options)).rejects.toThrow('hidden index entries');

    expect(options.install).not.toHaveBeenCalled();
    expect(options.installDeps).not.toHaveBeenCalled();
  });

  it('reports drift after dependencies run and preserves the changed checkout', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    options.installDeps.mockImplementation((worktree) => {
      repo.git('-C', worktree, 'commit', '--allow-empty', '-qm', 'advanced during install');
    });

    const failure = await provisionTask(options).catch((error) => error);

    expect(failure).toMatchObject({ stage: 'dependencies', message: expect.stringContaining('no longer matches') });
    expect(repo.git('-C', failure.receipt.worktreePath, 'log', '-1', '--format=%s')).toBe('advanced during install');
  });

  it('reports tracked-file drift during dependency installation and does not authorize a retry', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    const created = await provisionTask(options);
    const trackedFile = join(created.worktreePath, 'README.md');
    options.installDeps.mockImplementation(() => writeFileSync(trackedFile, 'changed during install\n'));

    const failure = await provisionTask(options).catch((error) => error);

    expect(failure).toMatchObject({
      stage: 'dependencies',
      message: expect.stringContaining('reviewed task checkout must be clean'),
      receipt: {
        worktreePath: created.worktreePath,
        nextAction: 'preserve-for-actual-owner',
      },
    });
    expect(readFileSync(trackedFile, 'utf8')).toBe('changed during install\n');
    expect(repo.git('-C', created.worktreePath, 'rev-parse', 'HEAD')).toBe(options.base);
    expect(repo.git('-C', created.worktreePath, 'rev-parse', 'HEAD^{tree}')).toBe(options.expectTree);
  });

  it.each(['removed', 'replaced'])(
    'refuses pinned provisioning when the owner receipt is %s during dependencies',
    async (change) => {
      const repo = createRepo();
      const options = reviewedOptions(repo);
      const created = await provisionTask(options);
      const ownerGitDir = currentGitDir(created.worktreePath);
      const originalOwner = readOwnerRecord(ownerGitDir, {
        worktreePath: created.worktreePath,
        branch: created.branch,
      });
      const ownerPath = join(ownerGitDir, 'ph-owner.json');
      options.installDeps.mockImplementation(() => {
        if (change === 'removed') {
          rmSync(ownerPath);
        } else {
          writeFileSync(
            ownerPath,
            JSON.stringify({ ...originalOwner, id: '0'.repeat(32), token: '1'.repeat(32) }, null, 2) + '\n'
          );
        }
      });

      const failure = await provisionTask(options).catch((error) => error);

      expect(failure).toMatchObject({
        stage: 'dependencies',
        message: expect.stringContaining('owner receipt changed or is unreadable'),
        receipt: {
          worktreePath: created.worktreePath,
          nextAction: 'preserve-for-actual-owner',
        },
      });
      expect(repo.git('-C', created.worktreePath, 'rev-parse', 'HEAD')).toBe(options.base);
      expect(repo.git('-C', created.worktreePath, 'rev-parse', 'HEAD^{tree}')).toBe(options.expectTree);
      if (change === 'removed') {
        expect(existsSync(ownerPath)).toBe(false);
      } else {
        expect(
          readOwnerRecord(ownerGitDir, { worktreePath: created.worktreePath, branch: created.branch })
        ).toMatchObject({
          id: '0'.repeat(32),
          token: '1'.repeat(32),
        });
      }
    }
  );

  function beginNoDiffMerge(repo, options, worktree) {
    const incoming = repo.git('commit-tree', options.expectTree, '-p', options.base, '-m', 'empty incoming commit');
    repo.git('-C', worktree, 'merge', '--no-ff', '--no-commit', incoming);
    expect(repo.git('-C', worktree, 'rev-parse', 'HEAD')).toBe(options.base);
    expect(repo.git('-C', worktree, 'rev-parse', 'HEAD^{tree}')).toBe(options.expectTree);
    expect(repo.git('-C', worktree, '--no-optional-locks', 'status', '--porcelain')).toBe('');
    expect(repo.git('-C', worktree, 'rev-parse', 'MERGE_HEAD')).toBe(incoming);
    return incoming;
  }

  it('refuses reuse of a reviewed checkout in a no-diff merge, preserving owner, index and marker', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    const created = await provisionTask(options);
    const worktree = created.worktreePath;
    const incoming = beginNoDiffMerge(repo, options, worktree);
    const gitDir = currentGitDir(worktree);
    const index = readFileSync(join(gitDir, 'index'));
    const owner = readFileSync(join(gitDir, 'ph-owner.json'));
    options.install.mockClear();
    options.installDeps.mockClear();

    await expect(provisionTask(options)).rejects.toThrow('unfinished Git operation');

    expect(repo.git('-C', worktree, 'rev-parse', 'MERGE_HEAD')).toBe(incoming);
    expect(readFileSync(join(gitDir, 'index'))).toEqual(index);
    expect(readFileSync(join(gitDir, 'ph-owner.json'))).toEqual(owner);
    expect(options.install).not.toHaveBeenCalled();
    expect(options.installDeps).not.toHaveBeenCalled();
  });

  it('reports a partial provisioning receipt when a no-diff merge starts during dependencies', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    let incoming;
    options.installDeps.mockImplementation((worktree) => {
      incoming = beginNoDiffMerge(repo, options, worktree);
    });

    const failure = await provisionTask(options).catch((error) => error);

    expect(failure).toMatchObject({
      stage: 'dependencies',
      message: expect.stringContaining('unfinished Git operation'),
    });
    expect(repo.git('-C', failure.receipt.worktreePath, 'rev-parse', 'MERGE_HEAD')).toBe(incoming);
  });

  it('refuses a private Git directory change during dependencies and preserves the changed pointer', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    const created = await provisionTask(options);
    const expectedGitDir = currentGitDir(created.worktreePath);
    const replacementGitDir = join(repo.root, '.kilo', 'copied-task-git-dir');
    const pointer = join(created.worktreePath, '.git');
    options.installDeps.mockImplementation((worktreePath) => {
      cpSync(expectedGitDir, replacementGitDir, { recursive: true });
      writeFileSync(join(replacementGitDir, 'commondir'), repo.commonDir + '\n');
      writeFileSync(join(replacementGitDir, 'gitdir'), pointer + '\n');
      writeFileSync(pointer, 'gitdir: ' + replacementGitDir + '\n');
    });

    const failure = await provisionTask(options).catch((error) => error);

    expect(failure).toMatchObject({
      stage: 'dependencies',
      message: expect.stringContaining('Git directory or worktree changed'),
      receipt: { worktreePath: created.worktreePath },
    });
    expect(readFileSync(pointer, 'utf8')).toBe('gitdir: ' + replacementGitDir + '\n');
    expect(realpathSync(currentGitDir(created.worktreePath))).toBe(realpathSync(replacementGitDir));
    expect(repo.git('-C', created.worktreePath, 'rev-parse', 'HEAD')).toBe(options.base);
    expect(repo.git('-C', created.worktreePath, 'rev-parse', 'HEAD^{tree}')).toBe(options.expectTree);
  });

  it('refuses a common Git directory change during dependencies and preserves the checkout', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    const created = await provisionTask(options);
    const gitDir = currentGitDir(created.worktreePath);
    const replacementCommonDir = join(repo.root, '.kilo', 'copied-common-dir');
    cpSync(repo.commonDir, replacementCommonDir, { recursive: true });
    options.installDeps.mockImplementation(() => {
      writeFileSync(join(gitDir, 'commondir'), replacementCommonDir + '\n');
    });

    const failure = await provisionTask(options).catch((error) => error);

    expect(failure).toMatchObject({
      stage: 'dependencies',
      message: expect.stringContaining('does not use the designated common Git directory'),
      receipt: { nextAction: 'preserve-for-actual-owner' },
    });
    expect(readFileSync(join(gitDir, 'commondir'), 'utf8')).toBe(replacementCommonDir + '\n');
    expect(repo.git('-C', created.worktreePath, 'rev-parse', 'HEAD')).toBe(options.base);
    expect(repo.git('-C', created.worktreePath, 'rev-parse', 'HEAD^{tree}')).toBe(options.expectTree);
  });

  it('refuses an unreadable registration backlink discovered during dependencies', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    const created = await provisionTask(options);
    const unknownAdminDir = join(repo.commonDir, 'worktrees', 'unreadable-registration');
    options.installDeps.mockImplementation(() => {
      mkdirSync(unknownAdminDir, { recursive: true });
      symlinkSync(join(created.worktreePath, '.git'), join(unknownAdminDir, 'gitdir'));
    });

    const failure = await provisionTask(options).catch((error) => error);

    expect(failure).toMatchObject({
      stage: 'dependencies',
      message: expect.stringContaining('not the unique registered directory'),
      receipt: { nextAction: 'preserve-for-actual-owner' },
    });
    expect(existsSync(join(unknownAdminDir, 'gitdir'))).toBe(true);
    expect(options.installDeps).toHaveBeenCalledTimes(2);
  });

  it('refuses a copied private Git directory that was substituted before pinned reuse', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    const created = await provisionTask(options);
    const registeredGitDir = currentGitDir(created.worktreePath);
    const replacementGitDir = join(repo.root, '.kilo', 'unregistered-task-git-dir');
    const pointer = join(created.worktreePath, '.git');
    cpSync(registeredGitDir, replacementGitDir, { recursive: true });
    writeFileSync(join(replacementGitDir, 'commondir'), repo.commonDir + '\n');
    writeFileSync(join(replacementGitDir, 'gitdir'), pointer + '\n');
    writeFileSync(pointer, 'gitdir: ' + replacementGitDir + '\n');
    options.install.mockClear();
    options.installDeps.mockClear();

    const failure = await provisionTask(options).catch((error) => error);

    expect(failure).toMatchObject({
      message: expect.stringContaining('private Git directory does not match its registration'),
      receipt: { nextAction: 'preserve-for-actual-owner' },
    });
    expect(readFileSync(pointer, 'utf8')).toBe('gitdir: ' + replacementGitDir + '\n');
    expect(options.install).not.toHaveBeenCalled();
    expect(options.installDeps).not.toHaveBeenCalled();
  });

  it('rejects inherited index routing before acquiring a lock for a reviewed checkout', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    const acquireLock = vi.fn();
    vi.stubEnv('GIT_INDEX_FILE', join(repo.root, 'alternate-index'));
    try {
      await expect(provisionTask({ ...options, acquireLock })).rejects.toThrow('inherited Git routing: GIT_INDEX_FILE');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(acquireLock).not.toHaveBeenCalled();
    expect(options.install).not.toHaveBeenCalled();
  });

  it('rejects inherited global Git config before it can hide tracked mode drift', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    const acquireLock = vi.fn();
    const configPath = join(repo.root, 'reviewed-gitconfig');
    writeFileSync(configPath, '[core]\n\tfilemode = false\n');
    vi.stubEnv('GIT_CONFIG_GLOBAL', configPath);
    try {
      await expect(provisionTask({ ...options, acquireLock })).rejects.toThrow(
        'inherited Git routing: GIT_CONFIG_GLOBAL'
      );
    } finally {
      vi.unstubAllEnvs();
    }
    expect(acquireLock).not.toHaveBeenCalled();
    expect(options.install).not.toHaveBeenCalled();
  });

  it('accepts a CLI tree pin but refuses symbolic base names and adoption for pinned provisioning', async () => {
    const repo = createRepo();
    const options = reviewedOptions(repo);
    expect(
      parseArgs(['recovered-snapshot', '--base', options.base, '--expect-tree', options.expectTree])
    ).toMatchObject({
      base: options.base,
      expectTree: options.expectTree,
    });
    const acquireLock = vi.fn();
    await expect(provisionTask({ ...options, base: 'main', acquireLock })).rejects.toThrow('full lowercase');
    await expect(provisionTask({ ...options, adopt: repo.root, acquireLock })).rejects.toThrow('task slug');
    expect(acquireLock).not.toHaveBeenCalled();
  });

  it('rejects an explicit foreign adoption before acquiring the lock', async () => {
    const repo = createRepo();
    const acquireLock = vi.fn();
    const checkAdopt = vi.fn(() => {
      throw new Error('foreign adoption');
    });
    await expect(
      provisionTask({
        cwd: repo.root,
        adopt: '/mnt/c/old',
        host: 'codex',
        nativeChatId: chat,
        acquireLock,
        checkAdopt,
      })
    ).rejects.toThrow('foreign adoption');
    expect(checkAdopt).toHaveBeenCalledWith(repo.root, '/mnt/c/old');
    expect(acquireLock).not.toHaveBeenCalled();
  });

  it('rechecks explicit adoption under the lock and releases on rotation', async () => {
    const repo = createRepo();
    const release = vi.fn();
    const acquireLock = vi.fn(async () => ({ protected: true, release }));
    const checkAdopt = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error('adoption rotated');
      });
    const resolveDesignation = vi.fn();
    await expect(
      provisionTask({
        cwd: repo.root,
        adopt: 'native/task',
        host: 'codex',
        nativeChatId: chat,
        acquireLock,
        checkAdopt,
        checkFleet: () => {},
        resolveDesignation,
        verifyRelease: async () => true,
      })
    ).rejects.toThrow('adoption rotated');
    expect(checkAdopt).toHaveBeenCalledTimes(2);
    expect(resolveDesignation).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('refuses a foreign fleet before acquiring the land lock', async () => {
    const repo = createRepo();
    const acquireLock = vi.fn();
    const checkFleet = vi.fn(() => {
      throw new Error('foreign fleet');
    });
    await expect(
      provisionTask({ cwd: repo.root, slug: 'foreign', host: 'codex', nativeChatId: chat, acquireLock, checkFleet })
    ).rejects.toThrow('foreign fleet');
    expect(acquireLock).not.toHaveBeenCalled();
    expect(checkFleet).toHaveBeenCalledTimes(1);
  });

  it('rechecks the fleet under the land lock and releases it after rotation', async () => {
    const repo = createRepo();
    const release = vi.fn();
    const acquireLock = vi.fn(async () => ({ protected: true, release }));
    const checkFleet = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error('rotated to foreign fleet');
      });
    const resolveDesignation = vi.fn();
    await expect(
      provisionTask({
        cwd: repo.root,
        slug: 'rotation',
        host: 'codex',
        nativeChatId: chat,
        acquireLock,
        checkFleet,
        resolveDesignation,
        verifyRelease: async () => true,
      })
    ).rejects.toThrow('rotated to foreign fleet');
    expect(checkFleet).toHaveBeenCalledTimes(2);
    expect(resolveDesignation).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('receipts a hook failure and resumes only the exact owned worktree', async () => {
    const repo = createRepo();
    const options = { cwd: repo.root, slug: 'partial-hooks', host: 'codex', nativeChatId: chat };
    const failure = await provisionTask({
      ...options,
      install: () => {
        throw new Error('injected hook failure');
      },
      installDeps: () => {
        throw new Error('dependencies must not run');
      },
    }).catch((error) => error);
    expect(failure).toBeInstanceOf(TaskProvisionError);
    expect(failure.stage).toBe('hooks');
    const receipt = failure.receipt;
    expect(receipt).toMatchObject({
      branch: 'task/partial-hooks-' + new Date().toISOString().slice(0, 10).replace(/-/g, ''),
      baseSha: repo.git('rev-parse', 'main'),
      headSha: repo.git('rev-parse', 'main'),
      ownerStatus: 'verified',
      owner: { host: 'codex', matchesRequestedOwner: true },
      completedStages: ['worktree', 'owner'],
      nextAction: 'retry-exact-worktree-with-same-owner',
    });
    const owner = readOwnerRecord(currentGitDir(receipt.worktreePath), {
      worktreePath: receipt.worktreePath,
      branch: receipt.branch,
    });
    expect(receipt.owner.id).toBe(owner.id);
    expect(repo.git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2);
    const resumed = await provisionTask({ ...options, install: () => 'ok', installDeps: () => {} });
    expect(resumed).toMatchObject({
      worktreePath: receipt.worktreePath,
      branch: receipt.branch,
      ownerId: owner.id,
      created: false,
    });
    expect(repo.git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2);
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.commonDir })).toBe('frozen');
    expect(repo.git('status', '--porcelain=v1')).toBe('');
  });

  it('receipts dependency failure after releasing the real landing lock', async () => {
    const repo = createRepo();
    let released = false;
    const failure = await provisionTask({
      cwd: repo.root,
      slug: 'partial-deps',
      host: 'codex',
      nativeChatId: chat,
      deps: 'ci',
      acquireLock: async (...args) => {
        const lock = await acquirePhLock(...args);
        return {
          protected: lock.protected,
          release: async () => {
            await lock.release();
            released = true;
          },
        };
      },
      install: () => 'ok',
      installDeps: () => {
        expect(released).toBe(true);
        throw new Error('injected npm ci failure');
      },
    }).catch((error) => error);
    expect(failure).toBeInstanceOf(TaskProvisionError);
    expect(failure.stage).toBe('dependencies');
    expect(failure.receipt).toMatchObject({
      ownerStatus: 'verified',
      owner: { matchesRequestedOwner: true },
      completedStages: ['worktree', 'owner', 'hooks', 'lock-released'],
    });
    const lock = await acquirePhLock('land', { cwd: repo.root, command: 'test-after-failure', log: () => {} });
    expect(lock.protected).toBe(true);
    await lock.release();
    expect(repo.git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2);
  });

  it('leaves foreign ownership intact and refuses an ambiguous unregistered path', async () => {
    const repo = createRepo();
    const options = { cwd: repo.root, slug: 'foreign-task', host: 'codex', nativeChatId: chat };
    const first = await provisionTask({ ...options, install: () => 'ok', installDeps: () => {} });
    const failure = await provisionTask({
      ...options,
      nativeChatId: otherChat,
      install: () => {
        throw new Error('must not install');
      },
      installDeps: () => {},
    }).catch((error) => error);
    expect(failure).toBeInstanceOf(TaskProvisionError);
    expect(failure.stage).toBe('owner');
    expect(failure.receipt).toMatchObject({
      worktreePath: first.worktreePath,
      ownerStatus: 'verified',
      owner: { id: first.ownerId, matchesRequestedOwner: false },
      nextAction: 'preserve-for-actual-owner',
    });
    const ambiguous = join(repo.root, '.kilo', 'worktrees', 'ambiguous-task');
    mkdirSync(ambiguous);
    const refused = await provisionTask({
      ...options,
      slug: 'ambiguous-task',
      install: () => 'ok',
      installDeps: () => {},
    }).catch((error) => error);
    expect(refused.stage).toBe('worktree');
    expect(refused.receipt).toBeNull();
    expect(existsSync(ambiguous)).toBe(true);
    expect(repo.git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2);
  });

  it('does not invent a receipt before creation or reclaim an ownerless task', async () => {
    const repo = createRepo();
    const options = { cwd: repo.root, host: 'codex', nativeChatId: chat, install: () => 'ok', installDeps: () => {} };
    const early = await provisionTask({ ...options, slug: 'bad-base', base: 'missing-ref' }).catch((error) => error);
    expect(early).toBeInstanceOf(TaskProvisionError);
    expect(early).toMatchObject({ stage: 'preflight', receipt: null });
    const date = new Date('2026-12-15T12:00:00Z');
    const path = join(repo.root, '.kilo', 'worktrees', 'ownerless-task');
    mkdirSync(join(repo.root, '.kilo', 'worktrees'), { recursive: true });
    repo.git('worktree', 'add', '-q', '-b', 'task/ownerless-task-20261215', path, 'main');
    const refused = await provisionTask({ ...options, slug: 'ownerless-task', now: date }).catch((error) => error);
    expect(refused).toMatchObject({
      stage: 'owner',
      receipt: { worktreePath: path, ownerStatus: 'absent', owner: null, nextAction: 'preserve-for-actual-owner' },
    });
    expect(readOwnerRecord(currentGitDir(path))).toBeNull();
  });

  it('preserves a newly created worktree when ownership cannot be recorded', async () => {
    const repo = createRepo();
    const options = { cwd: repo.root, slug: 'failed-owner', host: 'codex', nativeChatId: 'invalid' };
    const failure = await provisionTask({ ...options, install: () => 'ok', installDeps: () => {} }).catch(
      (error) => error
    );
    expect(failure).toMatchObject({
      stage: 'owner',
      receipt: {
        baseSha: repo.git('rev-parse', 'main'),
        ownerStatus: 'absent',
        owner: null,
        completedStages: ['worktree'],
        nextAction: 'preserve-for-actual-owner',
      },
    });
    expect(readOwnerRecord(currentGitDir(failure.receipt.worktreePath))).toBeNull();
    const retry = await provisionTask({
      ...options,
      nativeChatId: chat,
      install: () => 'ok',
      installDeps: () => {},
    }).catch((error) => error);
    expect(retry).toMatchObject({ stage: 'owner', receipt: { ownerStatus: 'absent' } });
    expect(repo.git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2);
  });

  it('reports the actual adopted HEAD and leaves the original base unknown', async () => {
    const repo = createRepo();
    const path = join(repo.root, '.kilo', 'worktrees', 'adopted-branch');
    mkdirSync(join(repo.root, '.kilo', 'worktrees'), { recursive: true });
    repo.git('worktree', 'add', '-q', '-b', 'agent/adopted-branch', path, 'main');
    writeFileSync(join(path, 'change.txt'), 'change\n');
    execFileSync('git', ['add', 'change.txt'], { cwd: path });
    execFileSync('git', ['commit', '-qm', 'change'], { cwd: path });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path, encoding: 'utf8' }).trim();
    const failure = await provisionTask({
      cwd: repo.root,
      adopt: path,
      host: 'codex',
      nativeChatId: chat,
      install: () => {
        throw new Error('hook');
      },
      installDeps: () => {},
    }).catch((error) => error);
    expect(failure).toMatchObject({
      stage: 'hooks',
      receipt: {
        worktreePath: path,
        branch: 'agent/adopted-branch',
        baseSha: null,
        requestedBaseSha: repo.git('rev-parse', 'main'),
        headSha: head,
        ownerStatus: 'verified',
        nextAction: 'retry-exact-worktree-with-same-owner',
      },
    });
    expect(head).not.toBe(repo.git('rev-parse', 'main'));
    expect(repo.git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2);
  });

  it('refuses reuse when a native chat identity is missing', async () => {
    const repo = createRepo();
    const options = {
      cwd: repo.root,
      slug: 'no-chat',
      host: 'codex',
      nativeChatId: null,
      install: () => 'ok',
      installDeps: () => {},
    };
    const first = await provisionTask(options);
    const failure = await provisionTask(options).catch((error) => error);
    expect(failure).toMatchObject({
      stage: 'owner',
      receipt: {
        worktreePath: first.worktreePath,
        owner: { id: first.ownerId, matchesRequestedOwner: false },
        nextAction: 'preserve-for-actual-owner',
      },
    });
    const adopt = await provisionTask({ ...options, slug: null, adopt: first.worktreePath }).catch((error) => error);
    expect(adopt).toMatchObject({ stage: 'owner', receipt: { owner: { id: first.ownerId } } });
    expect(repo.git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2);
  });

  it('preserves the original failure when releasing the land lock also fails', async () => {
    const repo = createRepo();
    const failure = await provisionTask({
      cwd: repo.root,
      slug: 'release-failure',
      host: 'codex',
      nativeChatId: chat,
      acquireLock: async (...args) => {
        const lock = await acquirePhLock(...args);
        return {
          protected: lock.protected,
          release: async () => {
            await lock.release();
            throw new Error('release uncertain');
          },
        };
      },
      install: () => {
        throw new Error('hook failed');
      },
      installDeps: () => {
        throw new Error('must not install dependencies');
      },
    }).catch((error) => error);
    expect(failure).toMatchObject({
      message: 'hook failed',
      stage: 'hooks',
      releaseError: 'release uncertain',
      receipt: { nextAction: 'preserve-until-land-lock-is-verified', completedStages: ['worktree', 'owner'] },
    });
    const lock = await acquirePhLock('land', { cwd: repo.root, command: 'test-after-release-error', log: () => {} });
    expect(lock.protected).toBe(true);
    await lock.release();
  });

  it('does not install dependencies when release returns with the keeper still holding the slot', async () => {
    const repo = createRepo();
    const installDeps = vi.fn();
    let held;
    try {
      const failure = await provisionTask({
        cwd: repo.root,
        slug: 'unconfirmed-release',
        host: 'codex',
        nativeChatId: chat,
        deps: 'ci',
        acquireLock: async (...args) => {
          held = await acquirePhLock(...args);
          return { protected: held.protected, release: async () => {} };
        },
        install: () => 'ok',
        installDeps,
      }).catch((error) => error);
      expect(failure).toMatchObject({
        stage: 'lock-release',
        message: 'land lock release could not be confirmed',
        receipt: {
          nextAction: 'preserve-until-land-lock-is-verified',
          completedStages: ['worktree', 'owner', 'hooks'],
        },
      });
      expect(installDeps).not.toHaveBeenCalled();
    } finally {
      if (held) await held.release();
    }
  });

  it('preserves the receipt when the released slot is free but the keeper reports failure', async () => {
    const repo = createRepo();
    const installDeps = vi.fn();
    const failure = await provisionTask({
      cwd: repo.root,
      slug: 'false-release',
      host: 'codex',
      nativeChatId: chat,
      deps: 'ci',
      acquireLock: async (...args) => {
        const lock = await acquirePhLock(...args);
        return {
          protected: lock.protected,
          release: async () => {
            await lock.release();
            return false;
          },
        };
      },
      install: () => 'ok',
      installDeps,
    }).catch((error) => error);
    expect(failure).toMatchObject({
      stage: 'lock-release',
      message: 'land lock release could not be confirmed',
      receipt: { nextAction: 'preserve-until-land-lock-is-verified', completedStages: ['worktree', 'owner', 'hooks'] },
    });
    expect(installDeps).not.toHaveBeenCalled();
    const lock = await acquirePhLock('land', { cwd: repo.root, command: 'test-after-false-release', log: () => {} });
    expect(lock.protected).toBe(true);
    await lock.release();
  });

  it('reports a release failure after successful hooks without starting dependencies', async () => {
    const repo = createRepo();
    const installDeps = vi.fn();
    const failure = await provisionTask({
      cwd: repo.root,
      slug: 'release-only',
      host: 'codex',
      nativeChatId: chat,
      acquireLock: async (...args) => {
        const lock = await acquirePhLock(...args);
        return {
          protected: lock.protected,
          release: async () => {
            await lock.release();
            throw new Error('release uncertain');
          },
        };
      },
      install: () => 'ok',
      installDeps,
    }).catch((error) => error);
    expect(failure).toMatchObject({
      message: 'release uncertain',
      stage: 'lock-release',
      receipt: { nextAction: 'preserve-until-land-lock-is-verified', completedStages: ['worktree', 'owner', 'hooks'] },
    });
    expect(installDeps).not.toHaveBeenCalled();
  });

  it('reports partial failures as JSON with a nonzero exit and keeps success output compatible', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const error = new TaskProvisionError(new Error('hook failed'), 'hooks', { worktreePath: '/verified' });
      expect(
        await taskMain(['example', '--json'], {
          provision: async () => {
            throw error;
          },
        })
      ).toBe(1);
      expect(JSON.parse(String(stdout.mock.calls[0][0]))).toEqual({
        ok: false,
        error: 'hook failed',
        stage: 'hooks',
        receipt: { worktreePath: '/verified' },
      });
      stdout.mockClear();
      const result = { ok: true, worktreePath: '/verified', branch: 'task/example', baseSha: 'abc', ownerId: 'owner' };
      expect(await taskMain(['example', '--json'], { provision: async () => result })).toBe(0);
      expect(JSON.parse(String(stdout.mock.calls[0][0]))).toEqual(result);
      stdout.mockClear();
      expect(await taskMain(['example'], { provision: async () => result })).toBe(0);
      expect(stdout.mock.calls.map(([value]) => String(value)).join('')).toContain('PH_WORKTREE=/verified\n');
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it('is idempotent for a slug even when it is rerun on a later date', async () => {
    const repo = createRepo();
    const install = () => 'hooks installed';
    const first = await provisionTask({
      cwd: repo.root,
      slug: 'steady-task',
      host: 'codex',
      nativeChatId: chat,
      now: new Date('2026-11-28T12:00:00.000Z'),
      install,
      installDeps: () => {},
    });
    const second = await provisionTask({
      cwd: repo.root,
      slug: 'steady-task',
      host: 'codex',
      nativeChatId: chat,
      now: new Date('2026-12-02T12:00:00.000Z'),
      install,
      installDeps: () => {},
    });

    expect(first).toMatchObject({ created: true, adopted: false, branch: 'task/steady-task-20261128' });
    expect(second).toMatchObject({ created: false, adopted: false, branch: first.branch, ownerId: first.ownerId });
    expect(second.worktreePath).toBe(first.worktreePath);
    expect(repo.git('status', '--porcelain=v1')).toBe('');
  });

  it('adopts only an already registered non-main worktree', async () => {
    const repo = createRepo();
    const adoptedPath = join(repo.root, '.kilo', 'worktrees', 'host-created');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'agent/host-created', adoptedPath, 'main'], {
      cwd: repo.root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const adopted = await provisionTask({
      cwd: repo.root,
      adopt: adoptedPath,
      host: 'copilot',
      nativeChatId: null,
      install: () => 'hooks installed',
      installDeps: () => {},
    });

    expect(adopted).toMatchObject({ created: false, adopted: true, branch: 'agent/host-created' });
    expect(adopted.worktreePath).toBe(adoptedPath);
    await expect(
      provisionTask({
        cwd: repo.root,
        adopt: join(repo.root, 'not-registered'),
        host: 'codex',
        nativeChatId: null,
        install: () => '',
        installDeps: () => {},
      })
    ).rejects.toThrow(/not a live worktree/);
  });

  it('rejects a symlinked .kilo task container without writing outside the checkout', async () => {
    const repo = createRepo();
    const outside = mkdtempSync(join(tmpdir(), 'ph-task-start-outside-'));
    roots.push(outside);
    symlinkSync(outside, join(repo.root, '.kilo'));

    await expect(
      provisionTask({
        cwd: repo.root,
        slug: 'symlink-container',
        host: 'codex',
        nativeChatId: null,
        install: () => 'hooks installed',
        installDeps: () => {},
      })
    ).rejects.toThrow(/not a real directory/);

    expect(readdirSync(outside)).toEqual([]);
    expect(repo.git('worktree', 'list', '--porcelain')).not.toContain('symlink-container');
    expect(freezeStatus({ cwd: repo.root, gitDir: join(repo.root, '.git') })).toBe('thawed');
  });

  it('creates a missing ignored task container and refreezes the main mirror', async () => {
    const repo = createRepo();
    freezeCheckout({ cwd: repo.root, gitDir: join(repo.root, '.git') });
    chmodSync(repo.root, 0o755);
    rmSync(join(repo.root, '.kilo'), { recursive: true, force: true });
    chmodSync(repo.root, 0o555);

    const result = await provisionTask({
      cwd: repo.root,
      slug: 'restore-freeze',
      host: 'codex',
      nativeChatId: null,
      install: () => 'hooks installed',
      installDeps: () => {},
    });

    expect(result.created).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(join(repo.root, '.kilo')).mode & 0o077).toBe(0);
      expect(statSync(join(repo.root, '.kilo', 'worktrees')).mode & 0o077).toBe(0);
    }
    expect(readdirSync(join(repo.root, '.kilo', 'worktrees'))).toContain('restore-freeze');
    expect(freezeStatus({ cwd: repo.root, gitDir: join(repo.root, '.git') })).toBe('frozen');
    expect(() => writeFileSync(join(repo.root, 'stray.txt'), 'blocked\n')).toThrow();
  });

  it('refuses provisioning when the landing lock is unavailable', async () => {
    const repo = createRepo();
    const install = vi.fn(() => 'hooks installed');
    const installDeps = vi.fn();
    const release = vi.fn();
    await expect(
      provisionTask({
        cwd: repo.root,
        slug: 'lock-unavailable',
        host: 'codex',
        nativeChatId: null,
        acquireLock: async () => ({ protected: false, release }),
        install,
        installDeps,
      })
    ).rejects.toThrow(/land lock is unavailable/);

    expect(release).toHaveBeenCalledOnce();
    expect(install).not.toHaveBeenCalled();
    expect(installDeps).not.toHaveBeenCalled();
    expect(repo.git('worktree', 'list', '--porcelain')).not.toContain('lock-unavailable');
    expect(freezeStatus({ cwd: repo.root, gitDir: join(repo.root, '.git') })).toBe('thawed');
  });

  it('re-reads the designated main after acquiring the landing lock', async () => {
    const repo = createRepo();
    const replacementPath = realpathSync(mkdtempSync(join(tmpdir(), 'ph-task-start-replacement-')));
    let replacementGitDir = null;
    cleanupCallbacks.push(() => {
      if (replacementGitDir) {
        try {
          thawCheckout({ cwd: replacementPath, gitDir: replacementGitDir });
        } catch {}
      }
      rmSync(replacementPath, { recursive: true, force: true });
    });
    execFileSync('git', ['worktree', 'add', '--force', '-q', replacementPath, 'main'], {
      cwd: repo.root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    replacementGitDir = execFileSync('git', ['-C', replacementPath, 'rev-parse', '--absolute-git-dir'], {
      encoding: 'utf8',
    }).trim();
    expect(registerMainWorktree(repo.root, { required: true })).toBe(true);
    const oldReadme = 'preserve the old designated checkout\n';
    writeFileSync(join(repo.root, 'README.md'), oldReadme);
    const oldIndex = readFileSync(join(repo.commonDir, 'index'));
    const oldHead = repo.git('rev-parse', 'HEAD');
    const oldWorktreeRoots = repo.git('worktree', 'list', '--porcelain');

    const release = vi.fn(async () => {});
    const result = await provisionTask({
      cwd: repo.root,
      slug: 'after-designation-switch',
      host: 'codex',
      nativeChatId: null,
      verifyRelease: async () => true,
      acquireLock: async () => {
        // Model recovery winning the same serialized lane while task:start waits.
        expect(registerMainWorktree(replacementPath, { required: true })).toBe(true);
        return { protected: true, release };
      },
      install: () => 'hooks installed',
      installDeps: () => {},
    });

    expect(result.worktreePath).toBe(
      realpathSync(join(replacementPath, '.kilo', 'worktrees', 'after-designation-switch'))
    );
    expect(result.baseSha).toBe(repo.git('rev-parse', 'refs/heads/main'));
    expect(repo.git('status', '--porcelain=v1', '--untracked-files=all')).toContain('README.md');
    expect(readFileSync(join(repo.root, 'README.md'), 'utf8')).toBe(oldReadme);
    expect(readFileSync(join(repo.commonDir, 'index'))).toEqual(oldIndex);
    expect(repo.git('rev-parse', 'HEAD')).toBe(oldHead);
    const updatedWorktrees = repo.git('worktree', 'list', '--porcelain');
    for (const oldRecord of oldWorktreeRoots.split(/\n\n/).filter(Boolean)) {
      expect(updatedWorktrees.split(/\n\n/)).toContain(oldRecord);
    }
    expect(updatedWorktrees).not.toContain(join(repo.root, '.kilo', 'worktrees', 'after-designation-switch'));
    expect(release).toHaveBeenCalledOnce();
    expect(freezeStatus({ cwd: replacementPath, gitDir: replacementGitDir })).toBe('frozen');
  });

  describe('designation re-check before creation', () => {
    const lockOf = (events) => ({
      protected: true,
      release: async () => {
        events.push('release');
      },
    });

    function createRotatableBare() {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'ph-task-start-rotate-')));
      roots.push(root);
      const commonDir = join(root, 'repo.git');
      const seedPath = join(root, 'seed');
      const mainA = join(root, 'main-a');
      const mainB = join(root, 'main-b');
      const caller = join(root, 'caller');
      const sh = (cwd, ...args) =>
        execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      sh(root, 'init', '--bare', '-q', '-b', 'main', commonDir);
      sh(root, 'init', '-q', '-b', 'main', seedPath);
      sh(seedPath, 'config', 'user.name', 'Rotate Test');
      sh(seedPath, 'config', 'user.email', 'rotate@example.invalid');
      writeFileSync(join(seedPath, '.gitignore'), '.kilo\n');
      writeFileSync(join(seedPath, 'README.md'), 'base\n');
      sh(seedPath, 'add', '.gitignore', 'README.md');
      sh(seedPath, 'commit', '-qm', 'base');
      const baseSha = sh(seedPath, 'rev-parse', 'HEAD');
      sh(root, '--git-dir', commonDir, 'fetch', '-q', seedPath, 'main');
      sh(root, '--git-dir', commonDir, 'update-ref', 'refs/heads/main', baseSha);
      sh(root, '--git-dir', commonDir, 'worktree', 'add', '-q', mainA, 'main');
      expect(registerMainWorktree(mainA, { required: true })).toBe(true);
      sh(mainA, 'worktree', 'add', '-q', '-b', 'agent/caller', caller, 'main');
      const gitDirOf = (path) => sh(path, 'rev-parse', '--absolute-git-dir');
      const mainAGitDir = gitDirOf(mainA);
      cleanupCallbacks.push(() => thawCheckout({ cwd: mainA, gitDir: mainAGitDir }));

      // Move the designation from main-a to main-b the way a recovery rotation does.
      const rotate = () => {
        thawCheckout({ cwd: mainA, gitDir: mainAGitDir });
        sh(caller, 'worktree', 'remove', '--force', mainA);
        sh(caller, 'worktree', 'add', '-q', mainB, 'main');
        sh(mainB, 'config', '--local', '--unset', 'ph.mainWorktreeIdentity');
        expect(registerMainWorktree(mainB, { required: true })).toBe(true);
        cleanupCallbacks.push(() => thawCheckout({ cwd: mainB, gitDir: gitDirOf(mainB) }));
      };
      return { sh, mainA, mainB, caller, rotate };
    }

    it('refuses when the designation identity changes after readiness, and creates nothing', async () => {
      const repo = createRepo();
      const events = [];
      let calls = 0;
      await expect(
        provisionTask({
          cwd: repo.root,
          slug: 'swapped',
          host: 'codex',
          nativeChatId: null,
          verifyRelease: async () => true,
          acquireLock: async () => lockOf(events),
          resolveDesignation: (cwd) => {
            calls += 1;
            const paths = resolvePaths(cwd);
            return calls === 1 ? paths : { ...paths, mainIdentity: 'a-different-registration' };
          },
          install: () => 'hooks installed',
          installDeps: () => {},
        })
      ).rejects.toMatchObject({ code: 'ERR_STALE_DESIGNATION' });
      expect(repo.git('worktree', 'list', '--porcelain')).not.toContain('swapped');
      expect(repo.git('branch', '--list', 'task/swapped-*')).toBe('');
      expect(events).toEqual(['release']);
    });

    // The designation is the clone (commonDir), the checkout (mainGitDir, mainPath) and its identity marker; each
    // part alone must make the second read stale, or "designation" quietly shrinks to whatever the other parts say.
    it.each([
      ['commonDir', (paths, elsewhere) => ({ ...paths, commonDir: elsewhere })],
      ['mainGitDir', (paths, elsewhere) => ({ ...paths, mainGitDir: elsewhere })],
      ['mainPath', (paths, elsewhere) => ({ ...paths, mainPath: elsewhere })],
    ])('refuses when only the %s of the designation changes, and creates nothing', async (field, change) => {
      const repo = createRepo();
      // An existing, different directory, so a path comparison that resolves real paths still sees two places.
      const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'ph-task-start-elsewhere-')));
      roots.push(elsewhere);
      const events = [];
      let calls = 0;
      await expect(
        provisionTask({
          cwd: repo.root,
          slug: `swap-${field.toLowerCase()}`,
          host: 'codex',
          nativeChatId: null,
          verifyRelease: async () => true,
          acquireLock: async () => lockOf(events),
          resolveDesignation: (cwd) => {
            calls += 1;
            const paths = resolvePaths(cwd);
            return calls === 1 ? paths : change(paths, elsewhere);
          },
          install: () => 'hooks installed',
          installDeps: () => {},
        })
      ).rejects.toMatchObject({ code: 'ERR_STALE_DESIGNATION' });
      expect(calls).toBe(2);
      expect(repo.git('worktree', 'list', '--porcelain')).not.toContain('swap-');
      expect(repo.git('branch', '--list', 'task/swap-*')).toBe('');
      expect(events).toEqual(['release']);
    });

    it('re-reads the designation only after the main is made ready and the task container exists', async () => {
      const repo = createRepo();
      const containerRoot = join(repo.root, '.kilo');
      const seenAtRead = [];
      await expect(
        provisionTask({
          cwd: repo.root,
          slug: 'late-recheck',
          host: 'codex',
          nativeChatId: null,
          verifyRelease: async () => true,
          verifyRelease: async () => true,
          acquireLock: async () => lockOf([]),
          resolveDesignation: (cwd) => {
            // What ensureMainReady and its beforeFreeze container setup leave behind, as seen at each read.
            seenAtRead.push({
              container: existsSync(containerRoot),
              frozen: freezeStatus({ cwd: repo.root, gitDir: repo.commonDir }),
            });
            const paths = resolvePaths(cwd);
            return seenAtRead.length === 1 ? paths : { ...paths, mainIdentity: 'rotated-while-main-was-made-ready' };
          },
          install: () => 'hooks installed',
          installDeps: () => {},
        })
      ).rejects.toMatchObject({ code: 'ERR_STALE_DESIGNATION' });
      expect(seenAtRead).toHaveLength(2);
      expect(seenAtRead[0].container).toBe(false); // the fixture starts without a task container
      // The re-check is the second read, and it happens after the readiness work, not right after the first read.
      expect(seenAtRead[1].container).toBe(true);
    });

    it('fails closed when the designation has no identity marker, before or after the lock', async () => {
      for (const missingAt of [1, 2, 'both']) {
        const repo = createRepo();
        const events = [];
        let calls = 0;
        await expect(
          provisionTask({
            cwd: repo.root,
            slug: `noid-${missingAt}`,
            host: 'codex',
            nativeChatId: null,
            verifyRelease: async () => true,
            acquireLock: async () => lockOf(events),
            resolveDesignation: (cwd) => {
              calls += 1;
              const paths = resolvePaths(cwd);
              return calls === missingAt || missingAt === 'both' ? { ...paths, mainIdentity: null } : paths;
            },
            install: () => 'hooks installed',
            installDeps: () => {},
          })
        ).rejects.toMatchObject({ code: 'ERR_STALE_DESIGNATION' });
        expect(repo.git('worktree', 'list', '--porcelain')).not.toContain('noid-');
        expect(events).toEqual(['release']);
      }
    });

    it('does not call a different spelling of the same main path stale', async () => {
      const repo = createRepo();
      const alias = `${repo.root}-alias`;
      symlinkSync(repo.root, alias);
      cleanupCallbacks.push(() => rmSync(alias, { force: true }));
      let calls = 0;
      const created = await provisionTask({
        cwd: repo.root,
        slug: 'aliased',
        host: 'codex',
        nativeChatId: null,
        verifyRelease: async () => true,
        acquireLock: async () => lockOf([]),
        resolveDesignation: (cwd) => {
          calls += 1;
          const paths = resolvePaths(cwd);
          return calls === 1 ? paths : { ...paths, mainPath: alias };
        },
        install: () => 'hooks installed',
        installDeps: () => {},
      });
      expect(created.created).toBe(true);
    });

    it('refuses with the real resolver when the checkout is replaced at the same path and git directory', async () => {
      const { sh, mainA, caller } = createRotatableBare();
      const events = [];
      let reads = 0;
      await expect(
        provisionTask({
          cwd: caller,
          slug: 'same-path',
          host: 'codex',
          nativeChatId: null,
          verifyRelease: async () => true,
          acquireLock: async () => lockOf(events),
          resolveDesignation: (cwd) => {
            reads += 1;
            if (reads === 2) {
              const before = resolvePaths(cwd);
              // Replace main-a in place: same path, same git directory name, a freshly generated identity.
              thawCheckout({ cwd: mainA, gitDir: before.mainGitDir });
              sh(caller, 'worktree', 'remove', '--force', mainA);
              sh(caller, 'worktree', 'add', '-q', mainA, 'main');
              sh(mainA, 'config', '--local', '--unset', 'ph.mainWorktreeIdentity');
              expect(registerMainWorktree(mainA, { required: true })).toBe(true);
              cleanupCallbacks.push(() => thawCheckout({ cwd: mainA, gitDir: before.mainGitDir }));
              const after = resolvePaths(cwd);
              expect(after.mainPath).toBe(before.mainPath);
              expect(after.mainGitDir).toBe(before.mainGitDir);
              expect(after.mainIdentity).not.toBe(before.mainIdentity);
            }
            return resolvePaths(cwd);
          },
          install: () => 'hooks installed',
          installDeps: () => {},
        })
      ).rejects.toMatchObject({ code: 'ERR_STALE_DESIGNATION' });
      expect(reads).toBe(2);
      expect(events).toEqual(['release']);
      expect(sh(caller, 'worktree', 'list', '--porcelain')).not.toContain('same-path');
    });

    it('fails safe, creating nothing, when started from the checkout that was retired during the wait', async () => {
      const { sh, mainA, caller, rotate } = createRotatableBare();
      const events = [];
      await expect(
        provisionTask({
          cwd: mainA,
          slug: 'from-retired',
          host: 'codex',
          nativeChatId: null,
          verifyRelease: async () => true,
          acquireLock: async () => {
            rotate();
            return lockOf(events);
          },
          install: () => 'hooks installed',
          installDeps: () => {},
        })
      ).rejects.toThrow(/no longer exists/);
      expect(events).toEqual(['release']);
      expect(sh(caller, 'worktree', 'list', '--porcelain')).not.toContain('from-retired');
    });
  });

  it('probes the designated main state without rewriting its index', async () => {
    // The main-state probe is a read: `git status` without `--no-optional-locks`, and
    // `git diff` in any form, rewrite the index under `index.lock` when an entry is
    // merely stat-stale. An existing owner record makes provisioning refuse right after
    // the probe, before anything that is allowed to write.
    const repo = createRepo();
    mkdirSync(join(repo.commonDir, 'main-landing-occupancy'));
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(join(repo.root, 'README.md'), past, past);
    const indexFile = join(repo.commonDir, 'index');
    const sha = () => createHash('sha256').update(readFileSync(indexFile)).digest('hex');
    const before = sha();
    const release = vi.fn();

    await expect(
      provisionTask({
        cwd: repo.root,
        slug: 'readonly-probe',
        host: 'codex',
        nativeChatId: null,
        acquireLock: async () => ({ protected: true, release }),
        install: () => 'hooks installed',
        installDeps: () => {},
      })
    ).rejects.toThrow(/existing landing owner record/);

    expect(release).toHaveBeenCalledOnce();
    expect(sha()).toBe(before);
    // Control: the fixture really is stale, so a plain `git status` does rewrite it.
    repo.git('status', '--porcelain=v1');
    expect(sha(), 'fixture is vacuous: a plain git status did not rewrite the stale index').not.toBe(before);
  });

  it('refuses direct mirror freezing when the landing lock is unprotected', async () => {
    const repo = createRepo();
    const release = vi.fn();
    const result = await mainFreeze(['freeze'], {
      cwd: repo.root,
      acquireLock: async () => ({ protected: false, release }),
    });

    expect(result).toBe(1);
    expect(release).toHaveBeenCalledOnce();
    expect(freezeStatus({ cwd: repo.root, gitDir: join(repo.root, '.git') })).toBe('thawed');
  });

  it('keeps new worktrees under the primary checkout when started from a task worktree', async () => {
    const repo = createRepo();
    const sourcePath = join(repo.root, '.kilo', 'worktrees', 'source');
    const parent = join(repo.root, '.kilo', 'worktrees');
    mkdirSync(parent, { recursive: true });
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'agent/source', sourcePath, 'main'], {
      cwd: repo.root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const created = await provisionTask({
      cwd: sourcePath,
      slug: 'child-task',
      host: 'codex',
      nativeChatId: null,
      install: () => 'hooks installed',
      installDeps: () => {},
    });

    expect(created.worktreePath).toBe(join(repo.root, '.kilo', 'worktrees', 'child-task'));
    expect(created.worktreePath).not.toContain(join(sourcePath, '.kilo'));
  });

  it('anchors provisioning to the registered main mirror in a bare clone', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ph-task-start-bare-')));
    roots.push(root);
    const commonDir = join(root, 'repo.git');
    const seedPath = join(root, 'seed');
    const mainPath = join(root, 'main-checkout');
    const sourcePath = join(mainPath, '.kilo', 'worktrees', 'source-worktree');
    execFileSync('git', ['init', '--bare', '-q', '-b', 'main', commonDir], { cwd: root });
    execFileSync('git', ['init', '-q', '-b', 'main', seedPath], { cwd: root });
    const seedGit = (...args) =>
      execFileSync('git', args, { cwd: seedPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    seedGit('config', 'user.name', 'Task Start Bare Test');
    seedGit('config', 'user.email', 'task-start-bare@example.invalid');
    writeFileSync(join(seedPath, '.gitignore'), '.kilo\n');
    writeFileSync(join(seedPath, 'README.md'), 'base\n');
    seedGit('add', '.gitignore', 'README.md');
    seedGit('commit', '-qm', 'base');
    const baseSha = seedGit('rev-parse', 'HEAD');
    execFileSync('git', ['--git-dir', commonDir, 'fetch', '-q', seedPath, 'main'], { cwd: root });
    execFileSync('git', ['--git-dir', commonDir, 'update-ref', 'refs/heads/main', baseSha], { cwd: root });
    execFileSync('git', ['--git-dir', commonDir, 'worktree', 'add', '-q', mainPath, 'main'], { cwd: root });
    expect(registerMainWorktree(mainPath, { required: true })).toBe(true);
    const mainGitDir = execFileSync('git', ['-C', mainPath, 'rev-parse', '--absolute-git-dir'], {
      encoding: 'utf8',
    }).trim();
    const taskContainer = join(mainPath, '.kilo', 'worktrees');
    mkdirSync(taskContainer, { recursive: true });
    execFileSync('git', ['-C', mainPath, 'worktree', 'add', '-q', '-b', 'agent/source', sourcePath, 'main'], {
      cwd: mainPath,
    });
    cleanupCallbacks.push(() => thawCheckout({ cwd: mainPath, gitDir: mainGitDir }));

    const created = await provisionTask({
      cwd: sourcePath,
      slug: 'bare-child',
      host: 'codex',
      nativeChatId: null,
      verifyRelease: async () => true,
      acquireLock: async () => ({ protected: true, release: async () => {} }),
      install: () => 'hooks installed',
      installDeps: () => {},
    });

    expect(created.worktreePath).toBe(join(mainPath, '.kilo', 'worktrees', 'bare-child'));
    expect(created.worktreePath).not.toContain(join(sourcePath, '.kilo'));
    expect(freezeStatus({ cwd: mainPath, gitDir: mainGitDir })).toBe('frozen');
  });

  it('parses the documented task-start options and rejects conflicting modes', () => {
    expect(
      parseArgs(['steady-task', '--host', 'kilo', '--deps', 'none', '--chat', 'ses_0123456789ABCDEFGHijklmnop'])
    ).toMatchObject({
      slug: 'steady-task',
      host: 'kilo',
      deps: 'none',
      nativeChatId: 'ses_0123456789ABCDEFGHijklmnop',
    });
    expect(() => parseArgs(['steady-task', '--adopt', '/tmp/another'])).toThrow(/either a slug or --adopt/);
  });
});

describe('failure report hardening', () => {
  const chat = '01a21228-64ff-7793-bf7b-8c317cc72601';
  const baseOptions = (repo, extra = {}) => ({
    cwd: repo.root,
    slug: 'hardened',
    host: 'codex',
    nativeChatId: chat,
    now: new Date('2026-12-15T12:00:00Z'),
    install: () => 'ok',
    installDeps: () => {},
    ...extra,
  });
  const worktreeCount = (repo) => repo.git('worktree', 'list', '--porcelain').match(/^worktree /gm).length;
  const failureOf = (promise) =>
    promise.then(
      () => {
        throw new Error('expected provisioning to fail');
      },
      (error) => error
    );
  /** Runs the CLI entry point against a fixture repository and captures what it writes. */
  async function runCli(repo, argv, extra = {}) {
    const out = [];
    const err = [];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((text) => (out.push(String(text)), true));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((text) => (err.push(String(text)), true));
    try {
      const code = await taskMain(argv, {
        provision: (options) => provisionTask({ ...baseOptions(repo, extra), ...options, cwd: repo.root }),
      });
      return { code, stdout: out.join(''), stderr: err.join('') };
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  }

  it.each([null, undefined, 0, ''])(
    'treats a thrown %j as a failure with a receipt, never as success',
    async (thrown) => {
      const repo = createRepo();
      const installDeps = vi.fn();
      const hooks = await failureOf(
        provisionTask(
          baseOptions(repo, {
            slug: 'falsy-hooks',
            install: () => {
              throw thrown;
            },
            installDeps,
          })
        )
      );
      expect(hooks).toBeInstanceOf(TaskProvisionError);
      expect(hooks.cause).toBe(thrown);
      expect(hooks).toMatchObject({
        stage: 'hooks',
        message: 'non-Error value thrown: ' + String(thrown),
        receipt: { ownerStatus: 'verified', completedStages: ['worktree', 'owner'] },
      });
      expect(installDeps).not.toHaveBeenCalled();
      const deps = await failureOf(
        provisionTask(
          baseOptions(repo, {
            slug: 'falsy-deps',
            deps: 'ci',
            installDeps: () => {
              throw thrown;
            },
          })
        )
      );
      expect(deps).toMatchObject({
        stage: 'dependencies',
        receipt: { completedStages: ['worktree', 'owner', 'hooks', 'lock-released'] },
      });
      const release = await failureOf(
        provisionTask(
          baseOptions(repo, {
            slug: 'falsy-release',
            acquireLock: async (...args) => {
              const lock = await acquirePhLock(...args);
              return {
                protected: lock.protected,
                release: async () => {
                  await lock.release();
                  throw thrown;
                },
              };
            },
          })
        )
      );
      expect(release).toMatchObject({
        stage: 'lock-release',
        receipt: { nextAction: 'preserve-until-land-lock-is-verified' },
      });
      const early = await failureOf(
        provisionTask(
          baseOptions(repo, {
            slug: 'falsy-early',
            resolveDesignation: () => {
              throw thrown;
            },
          })
        )
      );
      expect(early).toMatchObject({ stage: 'preflight', receipt: null });
      expect(early.cause).toBe(thrown);
      expect(worktreeCount(repo)).toBe(4);
      const lock = await acquirePhLock('land', { cwd: repo.root, command: 'test-after-falsy', log: () => {} });
      expect(lock.protected).toBe(true);
      await lock.release();
    }
  );

  it('keeps the receipt when the thrown value cannot be described', async () => {
    const repo = createRepo();
    const toStringThrows = {
      toString() {
        throw new Error('toString exploded');
      },
    };
    const messageThrows = new Error('hidden');
    Object.defineProperty(messageThrows, 'message', {
      get() {
        throw new Error('getter exploded');
      },
    });
    const codeThrows = new Error('plain text');
    Object.defineProperty(codeThrows, 'code', {
      get() {
        throw new Error('code exploded');
      },
    });
    for (const [slug, hostile, text] of [
      ['to-string', toStringThrows, 'unprintable failure'],
      ['message', messageThrows, 'unprintable failure'],
      ['code', codeThrows, 'plain text'],
    ]) {
      const failure = await failureOf(
        provisionTask(
          baseOptions(repo, {
            slug: 'hostile-' + slug,
            install: () => {
              throw hostile;
            },
          })
        )
      );
      expect(failure).toBeInstanceOf(TaskProvisionError);
      expect(failure.cause).toBe(hostile);
      expect(failure).toMatchObject({ stage: 'hooks', message: text, receipt: { ownerStatus: 'verified' } });
    }
    const run = await runCli(repo, ['hostile-to-string', '--json', '--chat', chat], {
      install: () => {
        throw toStringThrows;
      },
    });
    expect(run.code).toBe(1);
    expect(JSON.parse(run.stdout)).toMatchObject({ ok: false, error: 'unprintable failure', stage: 'hooks' });
    const quiet = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const unprintable = await taskMain(['x'], {
        provision: async () => {
          throw toStringThrows;
        },
      });
      expect(unprintable).toBe(1);
      expect(quiet.mock.calls.map(([text]) => String(text)).join('')).toBe('task:start: unprintable failure\n');
    } finally {
      quiet.mockRestore();
    }
  });

  it('awaits asynchronous installers and treats their rejection as a failed stage', async () => {
    const repo = createRepo();
    const late = await provisionTask(
      baseOptions(repo, {
        slug: 'late-hooks',
        install: () => new Promise((resolveLate) => setTimeout(() => resolveLate('late hooks'), 40)),
      })
    );
    expect(late.hookOutput).toBe('late hooks');
    const rejectedHooks = await failureOf(
      provisionTask(
        baseOptions(repo, { slug: 'rejected-hooks', install: () => Promise.reject(new Error('async hook failure')) })
      )
    );
    expect(rejectedHooks).toMatchObject({
      stage: 'hooks',
      message: 'async hook failure',
      receipt: { ownerStatus: 'verified' },
    });
    let finished = false;
    await provisionTask(
      baseOptions(repo, {
        slug: 'late-deps',
        deps: 'ci',
        installDeps: () =>
          new Promise((resolveLate) =>
            setTimeout(() => {
              finished = true;
              resolveLate();
            }, 40)
          ),
      })
    );
    expect(finished).toBe(true);
    const rejectedDeps = await failureOf(
      provisionTask(
        baseOptions(repo, {
          slug: 'rejected-deps',
          deps: 'ci',
          installDeps: () => Promise.reject(new Error('async deps failure')),
        })
      )
    );
    expect(rejectedDeps).toMatchObject({ stage: 'dependencies', message: 'async deps failure' });
  });

  it('reports a checkout that left its branch without claiming it, and never a stranger at the slug path', async () => {
    const repo = createRepo();
    const drifted = await failureOf(
      provisionTask(
        baseOptions(repo, {
          slug: 'drifting',
          install: (path) => {
            repo.git('-C', path, 'checkout', '-q', '-b', 'drifted/elsewhere');
            throw new Error('hook failed after drift');
          },
        })
      )
    );
    expect(drifted).toMatchObject({
      stage: 'hooks',
      receipt: {
        branch: 'drifted/elsewhere',
        expectedBranch: 'task/drifting-20261215',
        branchDrift: true,
        ownerStatus: 'unknown',
        owner: null,
        nextAction: 'preserve-for-actual-owner',
      },
    });
    const stranger = join(repo.root, '.kilo', 'worktrees', 'stranger');
    repo.git('worktree', 'add', '-q', '-b', 'agent/not-this-task', stranger, 'main');
    const refused = await failureOf(provisionTask(baseOptions(repo, { slug: 'stranger' })));
    expect(refused).toMatchObject({ stage: 'worktree', receipt: null });
    expect(worktreeCount(repo)).toBe(3);
  });

  it('prints a sanitised, bounded --json failure, names the failing command and writes no success line', async () => {
    const repo = createRepo();
    const leak = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const run = await runCli(repo, ['cmd-failure', '--json', '--chat', chat], {
      install: () => {
        throw commandFailure(
          'install-git-hooks',
          { status: 3, stderr: 'hooks broke token=' + leak + ' in /Users/someone/secret/dir\n', stdout: '' },
          'x'
        );
      },
    });
    expect(run.code).toBe(1);
    expect(run.stdout).not.toContain(leak);
    expect(run.stdout).not.toContain('/Users/someone');
    expect(Buffer.byteLength(run.stdout)).toBeLessThanOrEqual(MAX_FAILURE_REPORT_BYTES);
    const report = JSON.parse(run.stdout);
    expect(report).toMatchObject({
      ok: false,
      stage: 'hooks',
      failure: { command: 'install-git-hooks', exitStatus: 3 },
      receipt: { ownerStatus: 'verified' },
    });
    expect(report.error).toBe('hooks broke token=<redacted> in <path>');
    expect(run.stdout).not.toContain('PH_WORKTREE=');
    const leakyRelease = await runCli(repo, ['cmd-failure', '--json', '--chat', chat], {
      install: () => {
        throw new Error('hook failed');
      },
      acquireLock: async (...args) => {
        const lock = await acquirePhLock(...args);
        return {
          protected: lock.protected,
          release: async () => {
            await lock.release();
            throw new Error('release failed password: ' + leak + ' at /Users/someone/lock');
          },
        };
      },
    });
    expect(leakyRelease.code).toBe(1);
    expect(leakyRelease.stdout).not.toContain(leak);
    expect(leakyRelease.stdout).not.toContain('/Users/someone');
    expect(JSON.parse(leakyRelease.stdout)).toMatchObject({
      releaseError: 'release failed password: <redacted> at <path>',
    });
    const text = await runCli(repo, ['cmd-failure2', '--chat', chat], {
      install: () => {
        throw new Error('plain');
      },
    });
    expect(text).toMatchObject({ code: 1, stdout: '' });
    expect(text.stderr).not.toContain('PH_WORKTREE=');
    expect(commandFailure('npm ci', { status: 1, stderr: '', stdout: 'out' }, 'fallback')).toMatchObject({
      message: 'out',
      command: 'npm ci',
      exitStatus: 1,
    });
    const implausible = new TaskProvisionError(
      Object.assign(new Error('x'), { command: 'rm -rf /; echo "$(id)"', exitStatus: 999 }),
      'hooks',
      null
    );
    expect(implausible.failure).toEqual({ command: null, exitStatus: null });
  });

  it('bounds the whole --json failure report whatever the path, branch and text hold', () => {
    const huge = 'q"\u{1F600}\\'.repeat(2000);
    const receipt = {
      worktreePath: '/' + '"'.repeat(1900),
      branch: 'agent/' + '\u{1F600}'.repeat(200),
      nextAction: 'preserve-for-actual-owner',
      completedStages: ['worktree', 'owner'],
    };
    for (const report of [
      {
        ok: false,
        error: huge,
        stage: 'hooks',
        receipt,
        releaseError: huge,
        failure: { command: 'npm ci', exitStatus: 1 },
      },
      {
        ok: false,
        error: 'short',
        stage: 'x'.repeat(5000),
        receipt: { ...receipt, nextAction: huge },
        releaseError: huge,
      },
      { ok: false, error: huge, stage: null, receipt: null },
    ]) {
      const text = serializeFailureReport(report);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_FAILURE_REPORT_BYTES);
      expect(JSON.parse(text)).toMatchObject({ ok: false });
    }
    const clipped = JSON.parse(serializeFailureReport({ ok: false, error: huge, stage: 'hooks', receipt }));
    expect(clipped).toMatchObject({
      truncated: true,
      stage: 'hooks',
      receipt: { nextAction: 'preserve-for-actual-owner' },
    });
    expect(clipped.receipt.worktreePath.startsWith('/"')).toBe(true);
    expect(clipped.receipt.worktreePath.endsWith('...[truncated]')).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(clipped.receipt.worktreePath))).toBeLessThanOrEqual(1002);
    const small = { ok: false, error: 'e', stage: 'hooks', receipt: { worktreePath: '/v' } };
    expect(serializeFailureReport(small)).toBe(JSON.stringify(small, null, 2) + '\n');
  });

  describe('main() failure output', () => {
    /** Runs main() with a provision stub that throws `thrown` and captures stdout, stderr and the exit code. */
    async function runThrowing(thrown, argv = ['slug', '--chat', chat]) {
      const out = [];
      const err = [];
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((text) => (out.push(String(text)), true));
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((text) => (err.push(String(text)), true));
      try {
        const code = await taskMain(argv, {
          provision: async () => {
            throw thrown;
          },
        });
        return { code, stdout: out.join(''), stderr: err.join('') };
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }
    }

    it('sanitises and bounds the stderr line in --json mode', async () => {
      const leak = 'hunter2xyzQ';
      const thrown = new Error('clone failed password: ' + leak + ' at /Users/someone/x ' + 'w '.repeat(2000));
      const result = await runThrowing(thrown, ['slug', '--chat', chat, '--json']);
      expect(result.code).toBe(1);
      expect(result.stderr).not.toContain(leak);
      expect(result.stderr).not.toContain('/Users/someone');
      expect(result.stderr.startsWith('task:start: clone failed password: <redacted> at <path> ')).toBe(true);
      expect(result.stderr.length).toBeLessThanOrEqual('task:start: '.length + 500 + '...[truncated]'.length + 1);
    });

    it('keeps the text-mode stderr line byte-identical to the raw message', async () => {
      const sha = '0123456789abcdef0123456789abcdef01234567';
      const message = [
        "fatal: '/work/.kilo/worktrees/x' is a missing but locked worktree;",
        'lock file /repo/.git/ph/main.lock held by ' + sha,
        '\tat designated main /repo',
      ].join('\n');
      const result = await runThrowing(new Error(message), ['slug', '--chat', chat]);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('task:start: ' + message + '\n');
    });

    it('keeps the preserved worktree path in the stderr line', async () => {
      const receipt = { worktreePath: '/work/.kilo/worktrees/keep-me', branch: 'b', nextAction: 'preserve' };
      const thrown = new TaskProvisionError(
        new Error('hook failed in /work/.kilo/worktrees/keep-me/a.txt'),
        'hooks',
        receipt
      );
      for (const argv of [
        ['slug', '--chat', chat, '--json'],
        ['slug', '--chat', chat],
      ]) {
        const result = await runThrowing(thrown, argv);
        expect(result.stderr).toContain('task:start: hook failed in /work/.kilo/worktrees/keep-me/a.txt\n');
      }
    });

    it('leaves a plain non-secret Error message on stderr byte-for-byte', async () => {
      const plain = 'git worktree add failed: branch already exists';
      for (const argv of [
        ['slug', '--chat', chat, '--json'],
        ['slug', '--chat', chat],
      ]) {
        const result = await runThrowing(new Error(plain), argv);
        expect(result.code).toBe(1);
        expect(result.stderr).toBe('task:start: ' + plain + '\n');
      }
    });

    it('still prints one fallback JSON line and exits 1 when describing the throw fails', async () => {
      const hostile = new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error('trap');
          },
        }
      );
      const circular = { worktreePath: '/w', branch: 'b', nextAction: 'n' };
      circular.self = circular;
      const bigint = { worktreePath: '/w', branch: 'b', nextAction: 'n', size: 10n };
      for (const thrown of [
        hostile,
        new TaskProvisionError(new Error('x'), 'hooks', circular),
        new TaskProvisionError(new Error('x'), 'hooks', bigint),
      ]) {
        const json = await runThrowing(thrown, ['slug', '--chat', chat, '--json']);
        expect(json.code).toBe(1);
        expect(json.stdout).toBe('{"ok":false,"truncated":true}\n');
        expect(json.stderr.split('\n').filter(Boolean)).toHaveLength(1);
        expect(json.stderr.length).toBeLessThan(600);
        const text = await runThrowing(thrown, ['slug', '--chat', chat]);
        expect(text.code).toBe(1);
        expect(text.stdout).toBe('');
        expect(text.stderr.startsWith('task:start: ')).toBe(true);
        // A receipt that cannot be serialised is still printable as the preserved-worktree line plus the message.
        expect(text.stderr.split('\n').filter(Boolean).length).toBeLessThanOrEqual(2);
        expect(text.stderr.length).toBeLessThan(1200);
      }
    });
  });

  describe('sanitised failure text', () => {
    const noEnv = { env: {} };
    it.each([
      [
        'classic token prefixes',
        'ghp_abcdefghijklmnopqrstuvwxyz0123456789 npm_abcdefghijklmnopqrstuvwxyz0123456789 xoxb-123456789012-abcdefghijkl sk-ant-api03-AbCdEfGhIjKlMnOpQrStUv glpat-abcdefghij1234567890 AKIAIOSFODNN7EXAMPLE',
      ],
      ['bare JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSM'],
      ['Bearer and Basic', 'Bearer abc123tokenvalueXYZ Basic dXNlcjpwYXNzd29yZA=='],
      ['Authorization header', 'Authorization: Digest username=bob response=abc123short'],
      ['--flag value', 'tool --password hunter2xyzQ --api-key shortone'],
      ['spaced assignment', 'PASSWORD = hunter2xyzQ client_secret = hunter2xyzQ'],
      ['colon form', 'password: hunter2xyzQ api_key: "my secret value"'],
      ['JSON member', '{"token":"hunter2xyzQ","password" : "hunter2xyzQ"}'],
      ['URL credentials', 'https://user:hunter2xyzQ@example.com/repo.git postgres://admin:hunter2xyzQ@db:5432/x'],
      ['npmrc auth', '//registry.npmjs.org/:_authToken=hunter2xyzQ'],
      ['private key block', '-----BEGIN PRIVATE KEY----- hunter2xyzQ -----END PRIVATE KEY-----'],
      ['slack webhook', 'https://hooks.slack.com/services/T000/B000/hunter2xyzQ'],
      ['kilo chat id', 'chat ses_ABCDEFGHIJKLMNOPQRSTUVWXYZ'],
    ])('redacts %s', (_label, text) => {
      const out = sanitizeFailureText(text, noEnv);
      for (const secret of [
        'ghp_abcdef',
        'npm_abcdef',
        'xoxb-1234',
        'sk-ant-api03',
        'glpat-abc',
        'AKIAIOSFODNN7',
        'eyJhbGci',
        'abc123tokenvalueXYZ',
        'dXNlcjpw',
        'abc123short',
        'hunter2xyzQ',
        'shortone',
        'my secret value',
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      ]) {
        expect(out).not.toContain(secret);
      }
      expect(out).toContain('<redacted>');
    });

    it.each([
      ['pwd assignment', 'login pwd=hunter2xyzQ done', 'hunter2xyzQ'],
      ['--pass flag', 'tool --pass hunter2xyzQ --verbose', 'hunter2xyzQ'],
      ['sshpass -p', 'sshpass -p hunter2xyzQ ssh host', 'hunter2xyzQ'],
      ['sshpass -p with other flags', 'sshpass -v -p hunter2xyzQ ssh host', 'hunter2xyzQ'],
      ['curl -u', 'curl -u admin:hunter2xyzQ https://example.com/api', 'hunter2xyzQ'],
      ['bare -u user:pass', 'tool -u admin:hunter2xyzQ --x', 'hunter2xyzQ'],
      ['bare user:pass@host', 'connect admin:hunter2xyzQ@db.example.com failed', 'hunter2xyzQ'],
      ['glued -u user:pass', 'curl -uadmin:hunter2xyzQ https://example.com', 'hunter2xyzQ'],
      ['-u with empty user', 'curl -u:hunter2xyzQ https://example.com', 'hunter2xyzQ'],
      ['--passphrase flag', 'gpg --passphrase hunter2xyzQ --batch', 'hunter2xyzQ'],
      ['passphrase assignment', 'passphrase=hunter2xyzQ', 'hunter2xyzQ'],
      ['Bearer with colon', 'sent Bearer: hunter2xyzQ here', 'hunter2xyzQ'],
      ['Cookie later pairs', 'Cookie: a=one; b=hunter2xyzQ; c=other', 'hunter2xyzQ'],
      ['Cookie last pair', 'Cookie: a=one; b=two; c=hunter2xyzQ', 'hunter2xyzQ'],
      ['Set-Cookie later pairs', 'Set-Cookie: sid=one; Path=/; theme=hunter2xyzQ; HttpOnly', 'hunter2xyzQ'],
    ])('also redacts %s', (_label, text, secret) => {
      const out = sanitizeFailureText(text, noEnv);
      expect(out).not.toContain(secret);
      expect(out).toContain('<redacted>');
    });

    it('keeps text near the new redactions readable', () => {
      expect(sanitizeFailureText('Cookie: a=1; b=2 then failed to parse', noEnv)).toBe(
        'Cookie: <redacted> then failed to parse'
      );
      expect(sanitizeFailureText('git push -u origin feature/x && git branch --passthrough', noEnv)).toBe(
        'git push -u origin feature/x && git branch --passthrough'
      );
      expect(sanitizeFailureText('at 12:30 on host a@b.example', noEnv)).toBe('at 12:30 on host a@b.example');
    });

    const HEX = '0123456789abcdef0123456789abcdef01234567';
    const HEX2 = 'fedcba9876543210fedcba9876543210fedcba98';

    it.each([
      ['HEAD is now at', 'HEAD is now at ' + HEX + ' fix thing'],
      ['commit', 'commit ' + HEX + ' failed'],
      ['range', 'diff ' + HEX + '..' + HEX2 + ' failed'],
      ['three-dot range', 'diff ' + HEX + '...' + HEX2 + ' failed'],
      ['rev-parse arrow', 'rev-parse HEAD -> ' + HEX],
      ['merge', 'merge ' + HEX + ' conflicted'],
      ['short-sha range start', 'abc1234..' + HEX],
    ])('keeps a commit SHA readable in git context: %s', (_label, text) => {
      expect(sanitizeFailureText(text, noEnv)).toBe(text);
    });

    it.each([
      'token ' + HEX,
      'export GH_TOKEN ' + HEX,
      'password is ' + HEX,
      'API key ' + HEX + ' leaked',
      'login ' + HEX,
      'npm config set //registry.example.com/:_authToken ' + HEX,
      'secret ' + HEX,
      'GITHUB_TOKEN ' + HEX,
      'commit token ' + HEX,
      'HEAD is now at the secret ' + HEX,
      'commit login ' + HEX,
      'commit bearer ' + HEX,
      'checkout token ' + 'x'.repeat(40) + ' ' + HEX,
    ])('redacts a 40-hex run without git context or with a secret word before it: %s', (text) => {
      const out = sanitizeFailureText(text, noEnv);
      expect(out).not.toContain(HEX);
      expect(out).toContain('<redacted>');
    });

    it('still redacts mixed-case and 39 or 41 character hex runs in git context', () => {
      for (const run of [HEX.toUpperCase(), HEX.slice(0, 39), HEX + '8']) {
        expect(sanitizeFailureText('commit ' + run, noEnv)).toBe('commit <redacted>');
      }
    });

    it('redacts numeric user:pass in userinfo and -u positions, including the former ratio shapes', () => {
      for (const text of [
        'connect 123:456@host.example',
        'connect 1:2@x.y',
        'ratio 3:4@host',
        'curl -u 12:345 https://x.example',
        'tool -u 16:9 x',
      ]) {
        expect(sanitizeFailureText(text, noEnv)).toContain('<redacted>');
      }
      expect(sanitizeFailureText('curl -u 12:345 https://x.example', noEnv)).not.toContain('345');
      expect(sanitizeFailureText('ffmpeg -ar 16:9 in.mp4 and 3:4 crop', noEnv)).toBe(
        'ffmpeg -ar 16:9 in.mp4 and 3:4 crop'
      );
    });

    it.each([
      ['mysql', 'mysql -u root -phunter2xyzQ appdb'],
      ['upper-case command', 'MySQL -u root -phunter2xyzQ appdb'],
      ['mysqldump', 'mysqldump -hdb -uroot -phunter2xyzQ appdb'],
      ['mysqladmin', 'mysqladmin -u root -phunter2xyzQ status'],
      ['mariadb quoted', 'mariadb -u root -p"hunter2xyzQ" appdb'],
      ['mycli', 'mycli -u root -phunter2xyzQ appdb'],
      ['mysql.exe', 'mysql.exe -u root -phunter2xyzQ appdb'],
      ['mariadb.exe', 'mariadb.exe -u root -phunter2xyzQ appdb'],
      ['mariadb-dump', 'mariadb-dump -u root -phunter2xyzQ appdb'],
      ['upper-case -P', 'mysql -u root -Phunter2xyzQ appdb'],
      ['12-token prefix', 'mysql --a1 --a2 --a3 --a4 --a5 --a6 --a7 --a8 --a9 --a10 --a11 -phunter2xyzQ appdb'],
      [
        'command earlier in a pipeline',
        'cat dump.sql | mysql --one --two --three --four --five --six --seven --eight --nine -u root -phunter2xyzQ',
      ],
    ])('redacts glued mysql -p: %s', (_label, text) => {
      const out = sanitizeFailureText(text, noEnv);
      expect(out).not.toContain('hunter2xyzQ');
      expect(out).toContain('<redacted>');
    });

    it('keeps a bare git object id and its neighbours exact while other long tokens stay redacted (PEWORK-940)', () => {
      const sha = '07dd275e2069f065cc4ed291199200ae50812550';
      expect(sanitizeFailureText(`commit ${sha} not found`, noEnv)).toBe(`commit ${sha} not found`);
      expect(sanitizeFailureText('key ' + 'a1B2'.repeat(10), noEnv)).toBe('key <redacted>');
      expect(sanitizeFailureText('hex ' + sha + '0', noEnv)).toBe('hex <redacted>');
      expect(sanitizeFailureText('mysql -u root -ps3cret mydb failed', noEnv)).toBe(
        'mysql -u root -p<redacted> mydb failed'
      );
    });

    it('treats a spaced mysql -p value as the database name and a -p without a mysql command as plain text', () => {
      expect(sanitizeFailureText('mysql -u root -p appdb failed', noEnv)).toBe('mysql -u root -p appdb failed');
      expect(sanitizeFailureText('mkdir -pv some/dir', noEnv)).toBe('mkdir -pv some/dir');
    });

    it('keeps branch names, worktree paths and SHAs in nextAction untouched', () => {
      const worktree = '/work/.kilo/worktrees/pw-940';
      const text = 'preserve: ' + worktree + ' branch task/pework-940-x-20261217 at 1eeb56bb6a1c -u origin/main';
      expect(sanitizeFailureText(text, { env: {}, worktreePath: worktree })).toBe(text);
    });

    it('keeps file:/// URLs readable while still redacting the path', () => {
      expect(sanitizeFailureText('open file:///Users/someone/secret.txt failed', noEnv)).toBe(
        'open file://<path> failed'
      );
      expect(sanitizeFailureText('see /Users/someone/secret.txt', noEnv)).toBe('see <path>');
    });

    it('stays linear on 500 KB repeats of the new shapes', () => {
      const started = performance.now();
      for (const unit of [
        'pwd=',
        '--pass ',
        'sshpass -p ',
        'sshpass -v -v -v ',
        'curl -u ',
        '-u a:',
        'a:b@',
        'a:',
        'Bearer: ',
        'Cookie: a=1;',
        'Set-Cookie: ',
        'a=1; ',
        'file:///',
      ]) {
        const out = sanitizeFailureText(unit.repeat(Math.ceil(500_000 / unit.length)), noEnv);
        expect(out.length).toBeLessThanOrEqual(500 + '...[truncated]'.length);
      }
      expect(performance.now() - started).toBeLessThan(30_000);
    });

    it('keeps the preserved worktree path, masks other paths and the live value of sensitive variables', () => {
      const worktree = '/work/.kilo/worktrees/keep-me';
      const out = sanitizeFailureText(
        `cannot write ${worktree}/a.txt and /home/someone/.ssh/id_rsa C:\\Users\\x\\y with zzLiveSecret99 here`,
        {
          worktreePath: worktree,
          env: { MY_PRIVATE_THING: 'zzLiveSecret99', HARMLESS_NAME: 'visible-value' },
        }
      );
      expect(out).toBe(`cannot write ${worktree}/a.txt and <path> <path> with <redacted> here`);
    });

    it('collapses escape sequences and control characters to one bounded line', () => {
      expect(sanitizeFailureText('\u001b[31mred\u001b[0m a\nb\u0007c\td', noEnv)).toBe('red a b c d');
      const clipped = sanitizeFailureText('word '.repeat(5000), noEnv);
      expect(clipped.length).toBeLessThanOrEqual(500 + '...[truncated]'.length);
      expect(clipped.endsWith('...[truncated]')).toBe(true);
    });

    it('stays linear on hostile 500 KB inputs', () => {
      const started = performance.now();
      for (const unit of [
        'token',
        'password: ',
        'a=',
        '"',
        'Bearer ',
        'https://',
        '--token ',
        '"a":"',
        'a:',
        'A1_'.repeat(11) + ' ',
        '-----BEGIN A-----',
        'password="',
        'password=\\"',
        '"token":[',
        '"Cookie: a="',
        'Authorization: x\n ',
      ]) {
        const out = sanitizeFailureText(unit.repeat(Math.ceil(500_000 / unit.length)), noEnv);
        expect(out.length).toBeLessThanOrEqual(500 + '...[truncated]'.length);
      }
      expect(performance.now() - started).toBeLessThan(30_000);
    });
  });
});
