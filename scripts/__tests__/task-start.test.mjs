import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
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
import { parseArgs, provisionTask, TaskProvisionError, main as taskMain } from '../task-start.mjs';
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
