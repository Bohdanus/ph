import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { samePath } from '../lib/path-identity.mjs';
import { thawCheckout } from '../lib/landing/converge.mjs';

import {
  canRecoverOrphanAutoMerge,
  createReplacementMainWorktree,
  land,
  main as mainLanding,
  watch,
} from '../main-landing.mjs';
import { decide, registerMainWorktree, resolveWorktree, run, OVERRIDE_VAR } from '../main-worktree-guard.mjs';

/**
 * This file's budget, and the reason it is not Vitest's default 5s.
 *
 * The spawns here are `git init` and `git worktree add` into a temp directory.
 * A Windows full-gate run took 73s for the path-reuse case, so the budget leaves
 * headroom without changing its assertions.
 * `scripts/__tests__/suite-budgets.test.mjs` derives which suites in this
 * directory need one — a file that spawns and declares none fails that guard,
 * which is how this file came to be included after being missed once.
 */
vi.setConfig({ testTimeout: 120_000 });

/**
 * Two things are under test, and the second is the one that cannot be read off
 * the source:
 *
 *  1. the RULES — which commits are refused — with no process and no repository,
 *     so the decision table is testable in microseconds;
 *  2. the INSTALLATION and the DETECTION — that `.husky/pre-commit` runs the
 *     guard, that the shared dispatcher that git actually invokes is present, and
 *     that `resolveWorktree` tells a main worktree from a linked one on a real
 *     repository.
 *
 * (2) is the one that can be silently absent. A guard that is written, tested and
 * never wired is a guard that does not exist, and a detection that answered
 * "main worktree" for every checkout would refuse every commit in the repository
 * — including the merges this guard exists to leave alone.
 */

const REPO_ROOT = realpathSync(join(import.meta.dirname, '..', '..'));

describe('the main landing watcher retries unreadable owner records', () => {
  it('continues after one transient read error and rechecks the lease', async () => {
    const lockDir = mkdtempSync(join(tmpdir(), 'main-landing-watch-owner-retry-'));
    const ownerPath = join(lockDir, 'owner.json');
    writeFileSync(ownerPath, '{not-json');
    const sleepCalls = [];

    try {
      const result = await watch({ lockDir }, 'active-lease', {
        sleep: async (milliseconds) => {
          sleepCalls.push(milliseconds);
          if (sleepCalls.length === 2) writeFileSync(ownerPath, JSON.stringify({ leaseId: 'replaced-lease' }));
        },
      });

      expect(result).toBe(0);
      expect(sleepCalls).toEqual([30_000, 500]);
      expect(readFileSync(join(lockDir, 'alert-failures.log'), 'utf8')).toMatch(/attempt 1\/3/);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  });

  it('stops after three consecutive owner-read errors', async () => {
    const lockDir = mkdtempSync(join(tmpdir(), 'main-landing-watch-owner-exhausted-'));
    writeFileSync(join(lockDir, 'owner.json'), '{not-json');
    const sleepCalls = [];

    try {
      const result = await watch({ lockDir }, 'active-lease', {
        sleep: async (milliseconds) => sleepCalls.push(milliseconds),
      });
      const failures = readFileSync(join(lockDir, 'alert-failures.log'), 'utf8');

      expect(result).toBe(1);
      expect(sleepCalls).toEqual([30_000, 500, 1_000]);
      expect(failures.match(/watcher readOwner failed/g)).toHaveLength(3);
      expect(failures).toContain('watcher: readOwner failed 3 consecutive times; exiting');
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  });
});

function runHook(dispatcher, args, options) {
  if (process.platform !== 'win32') return spawnSync(dispatcher, args, options);
  const gitExecPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  const gitRoot = resolve(gitExecPath, '..', '..', '..');
  return spawnSync(join(gitRoot, 'bin', 'sh.exe'), [dispatcher, ...args], options);
}

/** A `git` that cannot answer is the fail-open arm, and it is a real directory. */
function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

function runCommand(command, args, options) {
  return spawnSync(command, args, options);
}

function commonDir(cwd) {
  const raw = git(cwd, ['rev-parse', '--git-common-dir']);
  return raw === null ? null : resolve(cwd, raw);
}

describe('the main-worktree guard refuses a commit recorded in the main worktree', () => {
  it('refuses in the designated main worktree', () => {
    expect(decide({ worktree: { isMainWorktree: true } })).toEqual({ action: 'refuse' });
  });

  it('refuses in the primary checkout even when it has a task branch checked out', () => {
    expect(decide({ worktree: { isPrimaryWorktree: true, isMainWorktree: false, isProtectedWorktree: true } })).toEqual(
      {
        action: 'refuse',
      }
    );
  });

  it('allows in a linked worktree, which is where the rule says the work belongs', () => {
    expect(decide({ worktree: { isMainWorktree: false } })).toEqual({ action: 'allow', reason: 'linked worktree' });
  });

  it('allows when the operator asked for this commit on main by name', () => {
    expect(decide({ worktree: { isMainWorktree: true }, override: '1' })).toEqual({
      action: 'allow',
      reason: `${OVERRIDE_VAR}=1`,
    });
  });

  it('does not let the main-only override authorize a commit in the primary task checkout', () => {
    expect(
      decide({
        worktree: { isPrimaryWorktree: true, isMainWorktree: false, isProtectedWorktree: true },
        override: '1',
      })
    ).toEqual({ action: 'refuse' });
  });

  it('allows a landing only when reviewed parents, tree, and isolated index match', () => {
    const landing = {
      head: 'main-reviewed',
      incoming: 'candidate-reviewed',
      tree: 'candidate-tree',
      expectedMain: 'main-reviewed',
      expectedIncoming: 'candidate-reviewed',
      expectedTree: 'candidate-tree',
      expectedBranch: 'feature-reviewed',
      expectedChat: 'chat-reviewed',
      incomingCount: 1,
      isolatedIndex: true,
      reviewedSnapshot: true,
    };
    expect(decide({ worktree: { isMainWorktree: true }, landing })).toEqual({
      action: 'allow',
      reason: 'pinned merge landing',
    });
    expect(
      decide({ worktree: { isMainWorktree: true }, landing: { ...landing, incoming: 'other-candidate' } })
    ).toEqual({ action: 'refuse' });
    expect(decide({ worktree: { isMainWorktree: true }, landing: { ...landing, tree: 'changed-tree' } })).toEqual({
      action: 'refuse',
    });
    expect(decide({ worktree: { isMainWorktree: true }, landing: { ...landing, isolatedIndex: false } })).toEqual({
      action: 'refuse',
    });
    expect(decide({ worktree: { isMainWorktree: true }, landing: { ...landing, incoming: null } })).toEqual({
      action: 'refuse',
    });
    expect(decide({ worktree: { isMainWorktree: true }, landing: { ...landing, incomingCount: 2 } })).toEqual({
      action: 'refuse',
    });
  });

  it('treats every other value of the override as absent, including 0 and false', () => {
    // The trap this pins: a truthiness test reads `ALLOW_MAIN_COMMIT=0` as
    // permission, because in a language where `''` is falsy the string `'0'` is
    // true. So a spelling that LOOKS like a denial would behave as a bypass, and
    // the named exception would stop being a decision anyone made out loud.
    for (const override of ['', '0', 'false', 'no', 'true', 'yes', ' 1', '1 ']) {
      expect(decide({ worktree: { isMainWorktree: true }, override })).toEqual({ action: 'refuse' });
    }
  });

  it('allows when the worktree cannot be identified at all', () => {
    // Fail open on DETECTION, fail closed on POLICY. This guard is repo-scoped
    // and every checkout here is one git repository, so a git that will not
    // answer is a broken environment; blocking there trades a real gate for a
    // phantom one.
    expect(decide({ worktree: null })).toEqual({ action: 'allow', reason: 'undetectable' });
    expect(decide({})).toEqual({ action: 'allow', reason: 'undetectable' });
  });
});

describe('the refusal is a redirect, not an obstacle', () => {
  function refuseInMain() {
    const lines = [];
    let code = null;
    run({
      worktree: { isMainWorktree: true },
      env: {},
      err: { write: (chunk) => lines.push(chunk) },
      exit: (c) => {
        code = c;
      },
    });
    return { code, text: lines.join('') };
  }

  it('exits non-zero and writes the refusal to stderr', () => {
    const { code, text } = refuseInMain();
    expect(code).toBe(1);
    expect(text).toContain('refusing to record a commit in the primary or MAIN worktree');
  });

  it('names the override, the worktree command, and what not to reach for', () => {
    // An agent that hits a bare "no" commits anyway, from the same checkout, on
    // a branch nobody made. So the recipe is asserted as content, not as
    // sentiment: without a named way forward the guard only moves the failure.
    const { text } = refuseInMain();
    expect(text).toContain(`${OVERRIDE_VAR}=1`);
    expect(text).toContain('Chat: <native-session-id>');
    expect(text).toContain('git worktree add -b fix/task .kilo/worktrees/task');
    expect(text).toContain('Not git stash');
    // The allowed landing shape must be explicit, including the prepared merge state
    // and pins the hooks use to verify its parents and result tree.
    expect(text).toContain('--no-commit --no-ff');
    expect(text).toContain('MERGE_HEAD');
  });

  it('stays silent when it allows, so an ordinary commit in a worktree is quiet', () => {
    const lines = [];
    const result = run({
      worktree: { isMainWorktree: false },
      env: {},
      err: { write: (chunk) => lines.push(chunk) },
      exit: () => {
        throw new Error('the guard exited on a commit it allows');
      },
    });
    expect(result).toEqual({ refused: false, reason: 'linked worktree', code: null });
    expect(lines).toEqual([]);
  });
});

describe('the guard tells a main worktree from a linked one on a real repository', () => {
  let root;
  let linked;
  let mainLinked;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'main-worktree-guard-')));
    const init = ['-c', 'init.defaultBranch=main', 'init'];
    expect(git(root, init)).not.toBeNull();
    expect(git(root, ['config', 'user.name', 'Git Guard Test'])).not.toBeNull();
    expect(git(root, ['config', 'user.email', 'git-guard@example.invalid'])).not.toBeNull();
    writeFileSync(join(root, 'a.txt'), 'a\n');
    expect(git(root, ['add', 'a.txt'])).not.toBeNull();
    expect(git(root, ['commit', '-m', 'first'])).not.toBeNull();
    expect(git(root, ['branch', 'task/root'])).not.toBeNull();
    expect(git(root, ['checkout', 'task/root'])).not.toBeNull();
    expect(git(root, ['worktree', 'add', '-b', 'fix/task', join(root, 'wt')])).not.toBeNull();
    linked = join(root, 'wt');
    mainLinked = join(root, 'main-wt');
    expect(git(root, ['worktree', 'add', mainLinked, 'main'])).not.toBeNull();
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('protects a linked checkout of refs/heads/main, even when it is not Git’s primary worktree', () => {
    const worktree = resolveWorktree(mainLinked);
    expect(worktree).toMatchObject({ branchRef: 'refs/heads/main', isMainWorktree: true });
    expect(decide({ worktree })).toEqual({ action: 'refuse' });
  });

  it('does not let inspecting a preserved duplicate-main checkout steal replacement designation', () => {
    const replacement = join(root, 'replacement-main');
    try {
      expect(git(root, ['worktree', 'add', '--force', replacement, 'main'])).not.toBeNull();
      expect(registerMainWorktree(mainLinked, { required: true })).toBe(true);
      expect(registerMainWorktree(replacement, { required: true })).toBe(true);

      const preserved = resolveWorktree(mainLinked);
      expect(preserved).toMatchObject({ branchRef: 'refs/heads/main', isMainWorktree: true });
      expect(
        samePath(git(root, ['config', '--local', '--get', 'ph.mainWorktreePath']), realpathSync(replacement))
      ).toBe(true);
      expect(resolveWorktree(replacement)).toMatchObject({ branchRef: 'refs/heads/main', isMainWorktree: true });
      expect(
        samePath(git(root, ['config', '--local', '--get', 'ph.mainWorktreePath']), realpathSync(replacement))
      ).toBe(true);
    } finally {
      if (existsSync(replacement)) git(root, ['worktree', 'remove', '--force', replacement]);
      registerMainWorktree(mainLinked, { required: true });
    }
  });

  it('does not register a main checkout from a different common Git directory', () => {
    const foreign = realpathSync(mkdtempSync(join(tmpdir(), 'main-worktree-foreign-common-')));
    try {
      expect(git(foreign, ['init', '--quiet', '--initial-branch=main'])).not.toBeNull();
      const expectedCommonDir = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);

      expect(registerMainWorktree(foreign, { expectedCommonDir })).toBe(false);
      expect(git(foreign, ['config', '--local', '--get', 'ph.mainWorktreePath'])).toBeNull();
      const foreignGitDir = realpathSync(git(foreign, ['rev-parse', '--absolute-git-dir']));
      expect(existsSync(join(foreignGitDir, 'kilo-main-worktree-identity'))).toBe(false);
    } finally {
      rmSync(foreign, { recursive: true, force: true });
    }
  });

  it('creates a clean replacement landing checkout without changing the damaged checkout', async () => {
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'main-landing-replacement-')));
    try {
      mkdirSync(join(fixture, '.kilo', 'worktrees'), { recursive: true });
      writeFileSync(join(fixture, 'AGENTS.md'), '# test project\n');
      writeFileSync(join(fixture, '.kilo', 'marker'), 'test project\n');
      writeFileSync(join(fixture, '.gitignore'), '.kilo/worktrees/\n');
      writeFileSync(join(fixture, 'base.txt'), 'base\n');
      expect(git(fixture, ['init', '-q', '-b', 'main'])).not.toBeNull();
      expect(git(fixture, ['config', 'user.name', 'Git Guard Test'])).not.toBeNull();
      expect(git(fixture, ['config', 'user.email', 'git-guard@example.invalid'])).not.toBeNull();
      expect(git(fixture, ['add', '-A'])).not.toBeNull();
      expect(git(fixture, ['commit', '-qm', 'base'])).not.toBeNull();
      const mainSha = git(fixture, ['rev-parse', 'HEAD']);
      const mainTree = git(fixture, ['rev-parse', 'HEAD^{tree}']);

      expect(git(fixture, ['switch', '-qc', 'feature-lane'])).not.toBeNull();
      writeFileSync(join(fixture, 'feature.txt'), 'reviewed feature\n');
      expect(git(fixture, ['add', '-A'])).not.toBeNull();
      expect(git(fixture, ['commit', '-qm', 'feature'])).not.toBeNull();
      const incomingSha = git(fixture, ['rev-parse', 'HEAD']);
      const treeSha = git(fixture, ['rev-parse', 'HEAD^{tree}']);
      expect(git(fixture, ['switch', '-q', 'main'])).not.toBeNull();
      expect(git(fixture, ['switch', '-qc', 'task/root'])).not.toBeNull();
      const originalMainPath = join(fixture, '.kilo', 'worktrees', 'landing-main-original');
      expect(git(fixture, ['worktree', 'add', originalMainPath, 'main'])).not.toBeNull();
      expect(registerMainWorktree(originalMainPath, { required: true })).toBe(true);

      const commonDir = resolve(fixture, git(fixture, ['rev-parse', '--git-common-dir']));
      const mainGitDir = realpathSync(git(originalMainPath, ['rev-parse', '--absolute-git-dir']));
      const autoMergePath = join(mainGitDir, 'AUTO_MERGE');
      const indexPath = join(mainGitDir, 'index');
      const wipPath = join(originalMainPath, 'damaged-landing-wip.txt');
      writeFileSync(autoMergePath, mainTree + '\n');
      writeFileSync(wipPath, 'preserve this old landing state\n');
      const originalStatus = git(originalMainPath, ['status', '--porcelain']);
      const originalIndex = readFileSync(indexPath);
      const paths = {
        cwd: originalMainPath,
        commonDir,
        mainGitDir,
        mainPath: originalMainPath,
        lockDir: join(commonDir, 'main-landing-occupancy'),
        archiveDir: join(commonDir, 'main-landing-archive'),
      };
      const landingOptions = {
        'main-sha': mainSha,
        'incoming-sha': incomingSha,
        'tree-sha': treeSha,
        branch: 'feature-lane',
        chat: 'ses_0123456789ABCDEF0123456789',
      };
      const watcherPid = spawnSync(process.execPath, ['-e', '']).pid;
      expect(await land(paths, landingOptions, originalMainPath, { watcherStarter: async () => watcherPid })).toBe(75);
      const owner = JSON.parse(readFileSync(join(paths.lockDir, 'owner.json'), 'utf8'));
      expect(owner).toMatchObject({ autoMergeRecoveryReady: true, step: 'waiting for persistent orphan AUTO_MERGE' });
      // PEWORK-941: the landing records its watcher (and where it runs) so a later attempt can supervise it.
      expect(owner.watcher).toMatchObject({ pid: watcherPid, host: hostname(), platform: process.platform });
      expect(owner.watcherRestarts).toBe(0);
      const replacement = await createReplacementMainWorktree(paths, owner, {
        run: async (command, args, options) => {
          if (command !== 'git') {
            expect(command).toBe(process.execPath);
            expect(args[0]).toBe(join(REPO_ROOT, 'scripts/install-git-hooks.js'));
            expect(samePath(options.env.KILO_MAIN_LANDING_RECOVERY_PATH, owner.autoMergeRecoveryPath)).toBe(true);
          }
          const result = runCommand(command, args, { cwd: options.cwd, env: options.env, encoding: 'utf8' });
          if (command !== 'git' && result.status === 0) {
            const preserved = runCommand(process.execPath, [join(REPO_ROOT, 'scripts/install-git-hooks.js')], {
              cwd: originalMainPath,
              env: process.env,
              encoding: 'utf8',
            });
            expect(preserved.status).toBe(0);
          }
          options.onPid?.(null);
          return { code: result.status ?? 1, stderr: result.stderr };
        },
      });

      expect(samePath(replacement.mainPath, owner.autoMergeRecoveryPath)).toBe(true);
      expect(samePath(git(fixture, ['config', '--local', '--get', 'ph.mainWorktreePath']), replacement.mainPath)).toBe(
        true
      );
      expect(readFileSync(autoMergePath, 'utf8')).toBe(mainTree + '\n');
      expect(readFileSync(wipPath, 'utf8')).toBe('preserve this old landing state\n');
      expect(readFileSync(indexPath)).toEqual(originalIndex);
      expect(git(originalMainPath, ['status', '--porcelain'])).toBe(originalStatus);
      expect(git(originalMainPath, ['branch', '--show-current'])).toBe('main');
      expect(git(replacement.mainPath, ['status', '--porcelain'])).toBe('');
      expect(git(replacement.mainPath, ['branch', '--show-current'])).toBe('main');
      expect(git(replacement.mainPath, ['rev-parse', 'HEAD'])).toBe(mainSha);
      expect(
        samePath(
          git(replacement.mainPath, ['config', '--local', '--get', 'core.hooksPath']),
          join(commonDir, 'hooks-gate')
        )
      ).toBe(true);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  // This exercises 30 real ownership polls; on Windows the full-suite run can exceed the file budget.
  it('retries replacement creation after a fresh 15-minute orphan AUTO_MERGE observation', async () => {
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'main-landing-watch-retry-')));
    let replacementPath = null;
    try {
      mkdirSync(join(fixture, '.kilo', 'worktrees'), { recursive: true });
      writeFileSync(join(fixture, 'AGENTS.md'), '# test project\n');
      writeFileSync(join(fixture, '.kilo', 'marker'), 'test project\n');
      writeFileSync(join(fixture, '.gitignore'), '.kilo/worktrees/\n');
      writeFileSync(join(fixture, 'base.txt'), 'base\n');
      expect(git(fixture, ['init', '-q', '-b', 'main'])).not.toBeNull();
      expect(git(fixture, ['config', 'user.name', 'Git Guard Test'])).not.toBeNull();
      expect(git(fixture, ['config', 'user.email', 'git-guard@example.invalid'])).not.toBeNull();
      expect(git(fixture, ['add', '-A'])).not.toBeNull();
      expect(git(fixture, ['commit', '-qm', 'base'])).not.toBeNull();
      const mainSha = git(fixture, ['rev-parse', 'HEAD']);
      const mainTree = git(fixture, ['rev-parse', 'HEAD^{tree}']);

      expect(git(fixture, ['switch', '-qc', 'feature-lane'])).not.toBeNull();
      writeFileSync(join(fixture, 'feature.txt'), 'reviewed feature\n');
      expect(git(fixture, ['add', '-A'])).not.toBeNull();
      expect(git(fixture, ['commit', '-qm', 'feature'])).not.toBeNull();
      const incomingSha = git(fixture, ['rev-parse', 'HEAD']);
      const treeSha = git(fixture, ['rev-parse', 'HEAD^{tree}']);
      expect(git(fixture, ['switch', '-q', 'main'])).not.toBeNull();
      expect(git(fixture, ['switch', '-qc', 'task/root'])).not.toBeNull();

      const originalMainPath = join(fixture, '.kilo', 'worktrees', 'landing-main-original');
      expect(git(fixture, ['worktree', 'add', originalMainPath, 'main'])).not.toBeNull();
      expect(registerMainWorktree(originalMainPath, { required: true })).toBe(true);
      const commonDir = resolve(fixture, git(fixture, ['rev-parse', '--git-common-dir']));
      const mainGitDir = realpathSync(git(originalMainPath, ['rev-parse', '--absolute-git-dir']));
      const autoMergePath = join(mainGitDir, 'AUTO_MERGE');
      const indexPath = join(mainGitDir, 'index');
      const wipPath = join(originalMainPath, 'damaged-landing-wip.txt');
      writeFileSync(autoMergePath, mainTree + '\n');
      writeFileSync(wipPath, 'preserve this old landing state\n');
      const originalStatus = git(originalMainPath, ['status', '--porcelain']);
      const originalIndex = readFileSync(indexPath);
      const paths = {
        cwd: originalMainPath,
        commonDir,
        mainGitDir,
        mainPath: originalMainPath,
        lockDir: join(commonDir, 'main-landing-occupancy'),
        archiveDir: join(commonDir, 'main-landing-archive'),
      };
      const landingOptions = {
        'main-sha': mainSha,
        'incoming-sha': incomingSha,
        'tree-sha': treeSha,
        branch: 'feature-lane',
        chat: 'ses_0123456789ABCDEF0123456789',
      };
      expect(await land(paths, landingOptions, originalMainPath, { watcherStarter: async () => {} })).toBe(75);

      const ownerPath = join(paths.lockDir, 'owner.json');
      const owner = JSON.parse(readFileSync(ownerPath, 'utf8'));
      owner.owner.pid = 0x7fffffff;
      owner.owner.childPid = null;
      const observedSince = Date.parse(owner.autoMergeObservedSince);
      owner.autoMergeLastObservedAt = new Date(observedSince).toISOString();
      writeFileSync(ownerPath, JSON.stringify(owner, null, 2) + '\n');

      let clock = observedSince;
      let polls = 0;
      let worktreeCreationAttempts = 0;
      let landLockReleases = 0;
      const attemptedRecoveryPaths = [];
      let landedPins = null;
      let resetHeartbeatAt = null;
      const result = await watch(paths, owner.leaseId, {
        sleep: async (milliseconds) => {
          // Advance by one minute per poll while preserving the production continuity
          // window, which allows three polling intervals to be missed.
          clock += 2 * milliseconds;
          polls += 1;
          if (polls > 30) {
            const lastOwner = existsSync(ownerPath) ? readFileSync(ownerPath, 'utf8') : 'owner record missing';
            throw new Error(
              'watcher exceeded the two expected observation windows; attempts=' +
                worktreeCreationAttempts +
                '; owner=' +
                lastOwner
            );
          }
        },
        now: () => clock,
        selfProcessStartTokenImpl: () => 'fixture-self-process-token',
        canRecoverOrphanAutoMergeImpl: (owner, at) =>
          canRecoverOrphanAutoMerge(owner, at, { owner: false, child: false }),
        cleanMainImpl: () => false,
        notifyIfDueImpl: () => {},
        recoveryOptions: {
          acquireLandLock: async (scope) => {
            expect(scope).toBe('land');
            return {
              protected: true,
              registerGroup: async (pid) => pid === process.pid,
              release: async () => {
                landLockReleases += 1;
              },
            };
          },
          isDetachedWatcher: () => true,
          now: () => clock,
          startHeartbeat: () => null,
          note: () => {
            if (worktreeCreationAttempts === 1) {
              resetHeartbeatAt = JSON.parse(readFileSync(ownerPath, 'utf8')).heartbeatAt;
            }
          },
          runLanding: async (replacement, _activeOwner, pins) => {
            expect(samePath(replacement.mainPath, replacementPath)).toBe(true);
            landedPins = pins;
          },
          run: async (command, args, options) => {
            if (command === 'git') {
              if (args[2] === 'worktree' && args[3] === 'add') {
                worktreeCreationAttempts += 1;
                replacementPath = args[5];
                attemptedRecoveryPaths.push(replacementPath);
                if (worktreeCreationAttempts === 1) {
                  options.onPid?.(null);
                  return { code: 1 };
                }
              }
            } else {
              expect(command).toBe(process.execPath);
              expect(args[0]).toBe(join(REPO_ROOT, 'scripts/install-git-hooks.js'));
              expect(samePath(options.env.KILO_MAIN_LANDING_RECOVERY_PATH, replacementPath)).toBe(true);
            }

            const child = spawnSync(command, args, {
              cwd: options.cwd,
              env: options.env,
              encoding: 'utf8',
            });
            options.onPid?.(null);
            return { code: child.status ?? 1, stderr: child.stderr };
          },
        },
      });

      expect(result).toBe(0);
      expect(clock - observedSince).toBe(30 * 60_000);
      expect(polls).toBe(30);
      expect(resetHeartbeatAt).toBe(new Date(observedSince + 15 * 60_000).toISOString());
      expect(worktreeCreationAttempts).toBe(2);
      expect(landLockReleases).toBe(2);
      expect(attemptedRecoveryPaths[0]).not.toBe(attemptedRecoveryPaths[1]);
      expect(existsSync(attemptedRecoveryPaths[0])).toBe(false);
      expect(existsSync(attemptedRecoveryPaths[1])).toBe(true);
      expect(landedPins).toEqual({
        mainSha,
        incomingSha,
        treeSha,
        branch: 'feature-lane',
        chatId: 'ses_0123456789ABCDEF0123456789',
      });
      expect(git(originalMainPath, ['branch', '--show-current'])).toBe('main');
      expect(git(originalMainPath, ['status', '--porcelain'])).toBe(originalStatus);
      expect(readFileSync(autoMergePath, 'utf8')).toBe(mainTree + '\n');
      expect(readFileSync(wipPath, 'utf8')).toBe('preserve this old landing state\n');
      expect(readFileSync(indexPath)).toEqual(originalIndex);
      expect(git(replacementPath, ['status', '--porcelain'])).toBe('');
      expect(git(replacementPath, ['branch', '--show-current'])).toBe('main');
      expect(existsSync(ownerPath)).toBe(false);
    } finally {
      // The recovery wrapper freezes the replacement checkout after a clean landing.
      // Restore its recorded permissions before removing this temporary repository.
      if (
        replacementPath &&
        samePath(resolve(replacementPath, '..'), join(fixture, '.kilo', 'worktrees')) &&
        existsSync(join(replacementPath, '.git'))
      ) {
        const gitDir = git(replacementPath, ['rev-parse', '--absolute-git-dir']);
        if (!gitDir) throw new Error('cannot identify temporary replacement Git directory for thaw');
        if (existsSync(join(gitDir, 'ph-freeze.json'))) thawCheckout({ cwd: replacementPath, gitDir });
      }
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 240_000);

  it('retries transient watcher owner reads at startup and exits after the bounded retry limit', async () => {
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'main-landing-owner-read-retry-')));
    const stdoutWrite = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      writeFileSync(join(fixture, 'base.txt'), 'base\n');
      expect(git(fixture, ['init', '-q', '-b', 'main'])).not.toBeNull();
      expect(git(fixture, ['config', 'user.name', 'Git Guard Test'])).not.toBeNull();
      expect(git(fixture, ['config', 'user.email', 'git-guard@example.invalid'])).not.toBeNull();
      expect(git(fixture, ['add', '-A'])).not.toBeNull();
      expect(git(fixture, ['commit', '-qm', 'base'])).not.toBeNull();
      expect(registerMainWorktree(fixture, { required: true })).toBe(true);
      const commonDir = resolve(fixture, git(fixture, ['rev-parse', '--git-common-dir']));
      const lockDir = join(commonDir, 'main-landing-occupancy');
      mkdirSync(lockDir, { recursive: true });

      const retryDelays = [];
      const recoveringReader = vi
        .fn()
        .mockImplementationOnce(() => {
          throw new Error('temporary owner read error');
        })
        .mockImplementationOnce(() => ({ leaseId: 'lease-read-retry', mode: 'landing' }))
        .mockImplementationOnce(() => {
          throw new Error('temporary polling owner read error');
        })
        .mockImplementationOnce(() => ({ leaseId: 'replaced-lease', mode: 'landing' }));
      const recovered = await mainLanding(['watch', 'lease-read-retry'], {
        cwd: fixture,
        sleep: async (milliseconds) => retryDelays.push(milliseconds),
        readOwnerImpl: recoveringReader,
      });

      expect(recovered).toBe(0);
      expect(recoveringReader).toHaveBeenCalledTimes(4);
      expect(retryDelays).toEqual([500, 30_000, 500]);
      expect(stdoutWrite).toHaveBeenCalledWith('KILO_MAIN_LANDING_WATCHER_READY:lease-read-retry\n');
      expect(readFileSync(join(lockDir, 'alert-failures.log'), 'utf8')).toContain(
        'watcher readOwner failed (attempt 1/3): temporary polling owner read error'
      );

      const failureDelays = [];
      const failingReader = vi.fn(() => {
        throw new Error('owner remains unreadable');
      });
      const failed = await mainLanding(['watch', 'lease-read-retry'], {
        cwd: fixture,
        sleep: async (milliseconds) => failureDelays.push(milliseconds),
        readOwnerImpl: failingReader,
      });

      expect(failed).toBe(1);
      expect(failingReader).toHaveBeenCalledTimes(3);
      expect(failureDelays).toEqual([500, 1000]);
      expect(stdoutWrite).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(lockDir, 'alert-failures.log'), 'utf8')).toContain(
        'readOwner failed 3 consecutive times; exiting'
      );
    } finally {
      stdoutWrite.mockRestore();
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('keeps the designated checkout protected if its branch changes from main', () => {
    const original = resolveWorktree(mainLinked);
    expect(original).toMatchObject({ isMainWorktree: true, isDesignatedMainWorktree: true });

    const switchBranch = spawnSync('git', ['switch', '--quiet', '-c', 'feature-from-main'], {
      cwd: mainLinked,
      encoding: 'utf8',
    });
    expect(switchBranch.status, switchBranch.stderr).toBe(0);

    const switched = resolveWorktree(mainLinked);
    expect(switched).toMatchObject({
      branchRef: 'refs/heads/feature-from-main',
      isMainWorktree: false,
      isDesignatedMainWorktree: true,
      isProtectedWorktree: true,
    });
    expect(decide({ worktree: switched })).toEqual({ action: 'refuse' });

    const restoreMain = spawnSync('git', ['switch', '--quiet', 'main'], { cwd: mainLinked, encoding: 'utf8' });
    expect(restoreMain.status, restoreMain.stderr).toBe(0);
  });

  it('keeps the designated main checkout protected after HEAD is detached', () => {
    const beforeDetach = resolveWorktree(mainLinked);
    expect(beforeDetach).toMatchObject({ isMainWorktree: true, isDesignatedMainWorktree: true });
    expect(git(mainLinked, ['switch', '--detach'])).not.toBeNull();

    try {
      const detached = resolveWorktree(mainLinked);
      expect(detached).toMatchObject({
        branchRef: null,
        isPrimaryWorktree: false,
        isMainWorktree: false,
        isDesignatedMainWorktree: true,
        isProtectedWorktree: true,
      });
      expect(decide({ worktree: detached })).toEqual({ action: 'refuse' });
    } finally {
      const restoreMain = spawnSync('git', ['switch', '--quiet', 'main'], { cwd: mainLinked, encoding: 'utf8' });
      expect(restoreMain.status, restoreMain.stderr).toBe(0);
    }
  });

  it('protects the primary checkout and allows a feature-linked worktree', () => {
    const primary = resolveWorktree(root);
    expect(primary).toMatchObject({
      branchRef: 'refs/heads/task/root',
      isPrimaryWorktree: true,
      isMainWorktree: false,
      isProtectedWorktree: true,
    });
    expect(decide({ worktree: primary })).toEqual({ action: 'refuse' });

    const feature = resolveWorktree(linked);
    expect(feature).toMatchObject({
      branchRef: 'refs/heads/fix/task',
      isPrimaryWorktree: false,
      isMainWorktree: false,
      isProtectedWorktree: false,
    });
    expect(decide({ worktree: feature })).toEqual({ action: 'allow', reason: 'linked worktree' });
  });

  it('recognizes the designated main checkout with the guard command on a real worktree', () => {
    const mainPath = mainLinked;
    expect(resolveWorktree(mainPath)).toMatchObject({ branchRef: 'refs/heads/main', isMainWorktree: true });

    const check = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'main-worktree-guard.mjs')], {
      cwd: mainPath,
      encoding: 'utf8',
    });
    expect(check.status).toBe(1);
    expect(check.stderr).toContain('refusing to record a commit in the primary or MAIN worktree');
  });

  it('reports nothing outside a repository, rather than a guess', () => {
    const bare = realpathSync(mkdtempSync(join(tmpdir(), 'main-worktree-guard-bare-')));
    try {
      expect(resolveWorktree(bare)).toBeNull();
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe('the guard is actually installed', () => {
  it('registers the post-merge release hook, so a merge clears what it made false', () => {
    // Two separate things have to be true and neither implies the other: the tracked hook
    // file has to exist, and `core.hooksPath` has to have a dispatcher for it. A hook file
    // that is never installed is the silent failure this suite already exists to catch for
    // `pre-commit`, and it is quieter here — a merge would go on leaving claims behind and
    // nothing would say so.
    expect(existsSync(join(REPO_ROOT, '.husky', 'post-merge'))).toBe(true);
    const commonGitDir = commonDir(REPO_ROOT);
    expect(commonGitDir).not.toBeNull();
    expect(existsSync(join(commonGitDir, 'hooks-gate', 'post-merge'))).toBe(true);
  });

  it('does not let the post-merge hook stop a merge that already happened', () => {
    // A post-merge hook runs after the merge is recorded, so failing could not prevent
    // anything — it would only leave the operator with a landed merge and an error. The
    // `||` fallback and the absence of `set -e` are what make that true, and both are
    // load-bearing, so they are pinned rather than left to a reader's judgement.
    const hook = readFileSync(join(REPO_ROOT, '.husky', 'post-merge'), 'utf8');
    expect(hook).not.toMatch(/^\s*set -e\s*$/m);
    expect(hook).toMatch(/merge-release\.mjs\s*\|\|/);
  });

  it('runs from .husky/pre-commit, before the gate it would otherwise waste', () => {
    // The ordering is a claim the file's own comment makes, and it is worth
    // about nine seconds per refusal: `gate:commit` is lint-staged plus
    // `tsc -b` plus a production build, and lint-staged rewrites staged files
    // with `--fix` before the commit is ever called illegitimate.
    const hook = readFileSync(join(REPO_ROOT, '.husky', 'pre-commit'), 'utf8');
    const guardAt = hook.indexOf('main-worktree-guard.mjs');
    const gateAt = hook.indexOf('gate:commit');
    expect(guardAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(gateAt);
  });

  it('checks the final prepared landing message and installs the commit-msg gate', () => {
    const hook = readFileSync(join(REPO_ROOT, '.husky', 'commit-msg'), 'utf8');
    // The installer uses the shared hook list and dispatcher.
    const installer =
      readFileSync(join(REPO_ROOT, 'scripts', 'install-git-hooks.js'), 'utf8') +
      readFileSync(join(REPO_ROOT, 'scripts', 'lib', 'hook-dispatcher.mjs'), 'utf8');

    expect(hook).toContain('commit-reviewed-landing-message-guard.mjs "$1"');
    expect(installer).toContain('const HOOKS = HOOK_NAMES');
    const profiles = readFileSync(join(REPO_ROOT, 'scripts', 'lib', 'protection-profile.mjs'), 'utf8');
    expect(profiles).toMatch(/HOOK_NAMES = \[[^\]]*'commit-msg'/);
    expect(installer).toContain('normalise() {');
    expect(installer).toContain(String.raw`tr '\\\\' '/'`);
    expect(installer).toContain('$(normalise "$current_git_dir")');
  });

  it('installs a working commit-msg dispatcher and tolerates older linked worktrees', () => {
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'main-guard-hooks-')));
    try {
      const init = spawnSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: fixture, encoding: 'utf8' });
      expect(init.status).toBe(0);
      git(fixture, ['config', 'user.name', 'Hook Fixture']);
      git(fixture, ['config', 'user.email', 'hook-fixture@example.test']);
      writeFileSync(join(fixture, 'README.md'), 'hook fixture\n');
      git(fixture, ['add', 'README.md']);
      git(fixture, ['commit', '--quiet', '-m', 'fixture']);

      const configLock = join(fixture, '.git', 'config.lock');
      writeFileSync(configLock, '');
      const blockedInstall = spawnSync('node', [join(REPO_ROOT, 'scripts', 'install-git-hooks.js')], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(blockedInstall.status).not.toBe(0);
      rmSync(configLock);

      const install = spawnSync('node', [join(REPO_ROOT, 'scripts', 'install-git-hooks.js')], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(install.status).toBe(0);
      expect(
        samePath(
          realpathSync(git(fixture, ['config', '--local', '--get', 'ph.mainWorktreeGitDir'])),
          realpathSync(git(fixture, ['rev-parse', '--absolute-git-dir']))
        )
      ).toBe(true);
      expect(samePath(realpathSync(git(fixture, ['config', '--local', '--get', 'ph.mainWorktreePath'])), fixture)).toBe(
        true
      );

      // Upgrade the earlier path/gitdir-only registration while main is checked out.
      // An absent identity token must be seeded even when both old config values match.
      const mainGitDir = realpathSync(git(fixture, ['rev-parse', '--absolute-git-dir']));
      rmSync(join(mainGitDir, 'kilo-main-worktree-identity'), { force: true });
      git(fixture, ['config', '--local', '--unset', 'ph.mainWorktreeIdentity']);
      const upgradeInstall = spawnSync('node', [join(REPO_ROOT, 'scripts', 'install-git-hooks.js')], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(upgradeInstall.status, upgradeInstall.stderr).toBe(0);
      expect(git(fixture, ['config', '--local', '--get', 'ph.mainWorktreeIdentity'])).toMatch(/^[0-9a-f-]{36}$/i);
      expect(existsSync(join(mainGitDir, 'kilo-main-worktree-identity'))).toBe(true);

      const hooksPath = git(fixture, ['config', '--get', 'core.hooksPath']);
      expect(hooksPath).not.toBeNull();
      const dispatcher = resolve(fixture, hooksPath, 'commit-msg');
      expect(existsSync(dispatcher)).toBe(true);
      expect(readFileSync(dispatcher, 'utf8')).toContain('/.husky/commit-msg');
      const preCommitDispatcher = resolve(fixture, hooksPath, 'pre-commit');
      const preCommitDispatcherText = readFileSync(preCommitDispatcher, 'utf8');
      const beforeRecord = preCommitDispatcherText.indexOf('--record-prepared-merge-before');
      const trackedHook = preCommitDispatcherText.indexOf('sh -e "$hook" "$@"');
      const afterRecord = preCommitDispatcherText.indexOf('--record-prepared-merge-after');
      expect(beforeRecord).toBeGreaterThanOrEqual(0);
      expect(beforeRecord).toBeLessThan(trackedHook);
      expect(afterRecord).toBeGreaterThan(trackedHook);

      const mainCall = runHook(dispatcher, ['message-file'], { cwd: fixture, encoding: 'utf8' });
      expect(mainCall.status).toBe(1);
      expect(mainCall.stderr).toContain('commit-msg is missing');

      const detachedMain = spawnSync('git', ['switch', '--quiet', '--detach'], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(detachedMain.status, detachedMain.stderr).toBe(0);
      const detachedMainCall = runHook(dispatcher, ['message-file'], { cwd: fixture, encoding: 'utf8' });
      expect(detachedMainCall.status).toBe(1);
      expect(detachedMainCall.stderr).toContain('commit-msg is missing');

      const featureWorktree = join(fixture, 'feature-worktree');
      const featureCheckout = spawnSync(
        'git',
        ['worktree', 'add', '--quiet', '-b', 'feature', featureWorktree, 'main'],
        {
          cwd: fixture,
          encoding: 'utf8',
        }
      );
      expect(featureCheckout.status, featureCheckout.stderr).toBe(0);
      const reinstallWithSavedIdentity = spawnSync('node', [join(REPO_ROOT, 'scripts', 'install-git-hooks.js')], {
        cwd: featureWorktree,
        encoding: 'utf8',
      });
      expect(reinstallWithSavedIdentity.status, reinstallWithSavedIdentity.stderr).toBe(0);
      writeFileSync(join(featureWorktree, 'message-file'), 'Feature change\n');
      const featureCall = runHook(dispatcher, ['message-file'], { cwd: featureWorktree, encoding: 'utf8' });
      expect(featureCall.status).toBe(1);
      expect(featureCall.stderr).toContain('exactly one non-empty Chat: trailer');
      writeFileSync(join(featureWorktree, 'message-file'), 'Feature change\n\nChat: fixture-session\n');
      const attributedFeatureCall = runHook(dispatcher, ['message-file'], { cwd: featureWorktree, encoding: 'utf8' });
      expect(attributedFeatureCall.status).toBe(0);

      const scripts = join(fixture, 'scripts');
      mkdirSync(scripts);
      writeFileSync(
        join(scripts, 'commit-reviewed-landing-message-guard.mjs'),
        'import { readFileSync } from "node:fs";\n' +
          'if (readFileSync(process.argv[2], "utf8").includes("run-current-final-guard")) {\n' +
          '  process.stderr.write("designated main final guard evaluated the linked worktree\\n");\n' +
          '  process.exitCode = 1;\n' +
          '}\n'
      );
      writeFileSync(join(featureWorktree, 'message-file'), 'run-current-final-guard\n\nChat: fixture-session\n');
      const finalGuardCall = runHook(dispatcher, ['message-file'], { cwd: featureWorktree, encoding: 'utf8' });
      expect(finalGuardCall.status).toBe(1);
      expect(finalGuardCall.stderr).toContain('designated main final guard evaluated the linked worktree');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it.each([
    ['local', undefined],
    ['CI', 'true'],
  ])('refuses first-time hook installation when the linked main checkout is detached (%s)', (_environment, ci) => {
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'main-guard-detached-install-')));
    try {
      const init = spawnSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: fixture, encoding: 'utf8' });
      expect(init.status).toBe(0);
      git(fixture, ['config', 'user.name', 'Hook Fixture']);
      git(fixture, ['config', 'user.email', 'hook-fixture@example.test']);
      writeFileSync(join(fixture, 'README.md'), 'hook fixture\n');
      git(fixture, ['add', 'README.md']);
      git(fixture, ['commit', '--quiet', '-m', 'fixture']);
      git(fixture, ['branch', 'feature']);
      git(fixture, ['switch', '--quiet', 'feature']);

      const detachedMain = join(fixture, 'detached-main');
      const mainCheckout = spawnSync('git', ['worktree', 'add', '--quiet', detachedMain, 'main'], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(mainCheckout.status, mainCheckout.stderr).toBe(0);
      const detach = spawnSync('git', ['switch', '--quiet', '--detach'], { cwd: detachedMain, encoding: 'utf8' });
      expect(detach.status, detach.stderr).toBe(0);

      const install = spawnSync('node', [join(REPO_ROOT, 'scripts', 'install-git-hooks.js')], {
        cwd: fixture,
        encoding: 'utf8',
        env: { ...process.env, CI: ci },
      });
      expect(install.status).not.toBe(0);
      expect(install.stderr).toContain('cannot identify the designated main worktree');
      expect(git(detachedMain, ['config', '--local', '--get', 'ph.mainWorktreeGitDir'])).toBeNull();
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('allows first-time hook installation in CI without refs/heads/main checked out', () => {
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'main-guard-ci-install-')));
    try {
      const init = spawnSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: fixture, encoding: 'utf8' });
      expect(init.status).toBe(0);
      git(fixture, ['config', 'user.name', 'Hook Fixture']);
      git(fixture, ['config', 'user.email', 'hook-fixture@example.test']);
      writeFileSync(join(fixture, 'README.md'), 'hook fixture\n');
      git(fixture, ['add', 'README.md']);
      git(fixture, ['commit', '--quiet', '-m', 'fixture']);
      git(fixture, ['branch', 'feature']);
      git(fixture, ['switch', '--quiet', 'feature']);

      const install = spawnSync('node', [join(REPO_ROOT, 'scripts', 'install-git-hooks.js')], {
        cwd: fixture,
        encoding: 'utf8',
        env: { ...process.env, CI: 'true' },
      });
      expect(install.status, install.stderr).toBe(0);
      expect(install.stderr).toContain('running in CI without a refs/heads/main worktree');

      const hooksPath = git(fixture, ['config', '--get', 'core.hooksPath']);
      expect(hooksPath).not.toBeNull();
      const preCommitDispatcher = resolve(fixture, hooksPath, 'pre-commit');
      expect(existsSync(preCommitDispatcher)).toBe(true);
      expect(git(fixture, ['config', '--local', '--get', 'ph.mainWorktreeGitDir'])).toBeNull();
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('does not register a stale main path reused by another repository without a prunable marker', () => {
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'main-guard-prunable-reuse-')));
    try {
      const init = spawnSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: fixture, encoding: 'utf8' });
      expect(init.status).toBe(0);
      git(fixture, ['config', 'user.name', 'Hook Fixture']);
      git(fixture, ['config', 'user.email', 'hook-fixture@example.test']);
      git(fixture, ['commit', '--quiet', '--allow-empty', '-m', 'fixture']);
      git(fixture, ['switch', '--quiet', '-c', 'feature']);

      const reusedMainPath = join(fixture, 'reused-main');
      const mainCheckout = spawnSync('git', ['worktree', 'add', '--quiet', reusedMainPath, 'main'], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(mainCheckout.status, mainCheckout.stderr).toBe(0);

      rmSync(reusedMainPath, { recursive: true, force: true });
      const replacementInit = spawnSync('git', ['init', '--quiet', '--initial-branch=main', reusedMainPath], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(replacementInit.status, replacementInit.stderr).toBe(0);
      git(reusedMainPath, ['config', 'user.name', 'Foreign Fixture']);
      git(reusedMainPath, ['config', 'user.email', 'foreign-fixture@example.test']);
      git(reusedMainPath, ['commit', '--quiet', '--allow-empty', '-m', 'foreign']);

      const roster = git(fixture, ['worktree', 'list', '--porcelain']);
      expect(
        roster
          .split('\n')
          .some((line) => line.startsWith('worktree ') && samePath(line.slice('worktree '.length), reusedMainPath))
      ).toBe(true);
      expect(roster).toContain('branch refs/heads/main');
      expect(roster).not.toMatch(/\nprunable(?:\s|$)/);
      const reusedMainEntry = roster.split(/\r?\n\s*\r?\n/).find((entry) => {
        const worktreeLine = entry.split(/\r?\n/, 1)[0];
        return (
          worktreeLine?.startsWith('worktree ') && samePath(worktreeLine.slice('worktree '.length), reusedMainPath)
        );
      });
      expect(reusedMainEntry).toBeDefined();
      expect(reusedMainEntry).toContain('branch refs/heads/main');
      expect(reusedMainEntry).not.toMatch(/\nprunable(?:\s|$)/);

      const install = spawnSync('node', [join(REPO_ROOT, 'scripts', 'install-git-hooks.js')], {
        cwd: fixture,
        encoding: 'utf8',
        env: { ...process.env, CI: 'true' },
      });
      expect(install.status).not.toBe(0);
      expect(install.stderr).toContain('cannot identify the designated main worktree');
      expect(git(fixture, ['config', '--local', '--get', 'core.hooksPath'])).toBeNull();
      expect(git(reusedMainPath, ['config', '--local', '--get', 'ph.mainWorktreePath'])).toBeNull();
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('refuses CI hook installation when a linked checkout could be designated main but has no saved identity', () => {
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'main-guard-ci-linked-install-')));
    try {
      const init = spawnSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: fixture, encoding: 'utf8' });
      expect(init.status).toBe(0);
      git(fixture, ['config', 'user.name', 'Hook Fixture']);
      git(fixture, ['config', 'user.email', 'hook-fixture@example.test']);
      writeFileSync(join(fixture, 'README.md'), 'hook fixture\n');
      git(fixture, ['add', 'README.md']);
      git(fixture, ['commit', '--quiet', '-m', 'fixture']);
      git(fixture, ['branch', 'feature']);
      git(fixture, ['switch', '--quiet', 'feature']);

      const formerlyMain = join(fixture, 'formerly-main');
      const mainCheckout = spawnSync('git', ['worktree', 'add', '--quiet', formerlyMain, 'main'], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(mainCheckout.status, mainCheckout.stderr).toBe(0);
      const moveOffMain = spawnSync('git', ['switch', '--quiet', '-c', 'task/formerly-main'], {
        cwd: formerlyMain,
        encoding: 'utf8',
      });
      expect(moveOffMain.status, moveOffMain.stderr).toBe(0);

      const install = spawnSync('node', [join(REPO_ROOT, 'scripts', 'install-git-hooks.js')], {
        cwd: fixture,
        encoding: 'utf8',
        env: { ...process.env, CI: 'true' },
      });
      expect(install.status).not.toBe(0);
      expect(install.stderr).toContain('cannot identify the designated main worktree');
      expect(git(fixture, ['config', '--local', '--get', 'core.hooksPath'])).toBeNull();
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('keeps a recreated detached main path protected when its private gitdir changed', () => {
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'main-guard-reused-path-')));
    try {
      const init = spawnSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: fixture, encoding: 'utf8' });
      expect(init.status).toBe(0);
      git(fixture, ['config', 'user.name', 'Hook Fixture']);
      git(fixture, ['config', 'user.email', 'hook-fixture@example.test']);
      writeFileSync(join(fixture, 'README.md'), 'hook fixture\n');
      git(fixture, ['add', 'README.md']);
      git(fixture, ['commit', '--quiet', '-m', 'fixture']);
      git(fixture, ['branch', 'feature']);
      git(fixture, ['switch', '--quiet', 'feature']);

      const detachedMain = join(fixture, 'detached-main');
      const initialCheckout = spawnSync('git', ['worktree', 'add', '--quiet', detachedMain, 'main'], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(initialCheckout.status, initialCheckout.stderr).toBe(0);
      const initialInstall = spawnSync('node', [join(REPO_ROOT, 'scripts', 'install-git-hooks.js')], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(initialInstall.status, initialInstall.stderr).toBe(0);
      const hooksPath = git(fixture, ['config', '--get', 'core.hooksPath']);
      const dispatcher = resolve(fixture, hooksPath, 'commit-msg');
      const savedGitDir = realpathSync(git(detachedMain, ['rev-parse', '--absolute-git-dir']));
      const savedIdentity = git(fixture, ['config', '--local', '--get', 'ph.mainWorktreeIdentity']);
      expect(savedIdentity).toMatch(/^[0-9a-f-]{36}$/i);

      const detach = spawnSync('git', ['switch', '--quiet', '--detach'], { cwd: detachedMain, encoding: 'utf8' });
      expect(detach.status, detach.stderr).toBe(0);
      const remove = spawnSync('git', ['worktree', 'remove', '--force', detachedMain], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(remove.status, remove.stderr).toBe(0);
      const recreate = spawnSync('git', ['worktree', 'add', '--quiet', '--detach', detachedMain, 'main'], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(recreate.status, recreate.stderr).toBe(0);
      const recreatedGitDir = realpathSync(git(detachedMain, ['rev-parse', '--absolute-git-dir']));
      // Git may reuse the path-derived admin directory, so pin the stale identity
      // state explicitly instead of relying on the worktree name allocator.
      const staleGitDir =
        savedGitDir !== recreatedGitDir ? savedGitDir : join(fixture, '.git', 'worktrees', 'removed-main');
      expect(staleGitDir).not.toBe(recreatedGitDir);
      git(fixture, ['config', '--local', 'ph.mainWorktreeGitDir', staleGitDir]);

      const recreatedMain = resolveWorktree(detachedMain);
      expect(recreatedMain).toMatchObject({
        branchRef: null,
        isMainWorktree: false,
        isDesignatedMainWorktree: true,
        isProtectedWorktree: true,
      });
      expect(decide({ worktree: recreatedMain })).toEqual({ action: 'refuse' });

      const installWithStaleIdentity = spawnSync('node', [join(REPO_ROOT, 'scripts', 'install-git-hooks.js')], {
        cwd: fixture,
        encoding: 'utf8',
        env: { ...process.env, CI: undefined },
      });
      expect(installWithStaleIdentity.status).not.toBe(0);
      expect(installWithStaleIdentity.stderr).toContain('cannot identify the designated main worktree');

      writeFileSync(join(detachedMain, 'message-file'), 'Feature change\n\nChat: fixture-session\n');
      const staleDetachedMainCall = runHook(dispatcher, ['message-file'], { cwd: detachedMain, encoding: 'utf8' });
      expect(staleDetachedMainCall.status).toBe(1);
      expect(staleDetachedMainCall.stderr).toContain('cannot locate the designated main commit-msg guard');

      const removeRecreatedMain = spawnSync('git', ['worktree', 'remove', '--force', detachedMain], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(removeRecreatedMain.status, removeRecreatedMain.stderr).toBe(0);
      const reuseForFeature = spawnSync(
        'git',
        ['worktree', 'add', '--quiet', '-b', 'feature-reused', detachedMain, 'main'],
        {
          cwd: fixture,
          encoding: 'utf8',
        }
      );
      expect(reuseForFeature.status, reuseForFeature.stderr).toBe(0);
      const featureGitDir = realpathSync(git(detachedMain, ['rev-parse', '--absolute-git-dir']));
      // Model Git reusing the removed main worktree's path-derived admin directory:
      // the shared config still names the old main identity, but the recreated
      // feature worktree has no private marker proving it is that same checkout.
      git(fixture, ['config', '--local', 'ph.mainWorktreeGitDir', featureGitDir]);
      git(fixture, ['config', '--local', 'ph.mainWorktreeIdentity', savedIdentity]);
      rmSync(join(featureGitDir, 'kilo-main-worktree-identity'), { force: true });
      const featureAtOldMainPath = resolveWorktree(detachedMain);
      expect(featureAtOldMainPath).toMatchObject({
        branchRef: 'refs/heads/feature-reused',
        isDesignatedMainWorktree: false,
        isProtectedWorktree: false,
      });
      expect(decide({ worktree: featureAtOldMainPath })).toEqual({ action: 'allow', reason: 'linked worktree' });
      const staleGuardScripts = join(detachedMain, 'scripts');
      mkdirSync(staleGuardScripts, { recursive: true });
      writeFileSync(join(staleGuardScripts, 'commit-reviewed-landing-message-guard.mjs'), 'process.exit(0);\n');
      writeFileSync(join(detachedMain, 'message-file'), 'Feature change without attribution\n');
      const staleGuardSourceCall = runHook(dispatcher, ['message-file'], {
        cwd: detachedMain,
        encoding: 'utf8',
      });
      expect(staleGuardSourceCall.status).toBe(1);
      expect(staleGuardSourceCall.stderr).toContain('cannot locate the designated main commit-msg guard');
      writeFileSync(join(detachedMain, 'message-file'), 'Feature change\n\nChat: fixture-session\n');
      const featureAtOldMainPathCall = runHook(dispatcher, ['message-file'], {
        cwd: detachedMain,
        encoding: 'utf8',
      });
      expect(featureAtOldMainPathCall.status).toBe(1);
      expect(featureAtOldMainPathCall.stderr).toContain('cannot locate the designated main commit-msg guard');

      writeFileSync(join(detachedMain, 'feature-only.txt'), 'feature commit\n');
      git(detachedMain, ['add', 'feature-only.txt']);
      const featureCommit = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'feature-only'], {
        cwd: detachedMain,
        encoding: 'utf8',
      });
      expect(featureCommit.status, featureCommit.stderr).toBe(0);
      const featureTip = git(detachedMain, ['rev-parse', 'HEAD']);
      const removeFeatureWorktree = spawnSync('git', ['worktree', 'remove', '--force', detachedMain], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(removeFeatureWorktree.status, removeFeatureWorktree.stderr).toBe(0);
      const recreateDetachedFeature = spawnSync(
        'git',
        ['worktree', 'add', '--quiet', '--detach', detachedMain, featureTip],
        {
          cwd: fixture,
          encoding: 'utf8',
        }
      );
      expect(recreateDetachedFeature.status, recreateDetachedFeature.stderr).toBe(0);
      const detachedFeatureAtOldMainPath = resolveWorktree(detachedMain);
      expect(detachedFeatureAtOldMainPath).toMatchObject({
        branchRef: null,
        isDesignatedMainWorktree: true,
        isProtectedWorktree: true,
      });
      expect(decide({ worktree: detachedFeatureAtOldMainPath })).toEqual({ action: 'refuse' });
      writeFileSync(join(detachedMain, 'message-file'), 'Feature change\n\nChat: fixture-session\n');
      const detachedFeatureAtOldMainPathCall = runHook(dispatcher, ['message-file'], {
        cwd: detachedMain,
        encoding: 'utf8',
      });
      expect(detachedFeatureAtOldMainPathCall.status).toBe(1);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('finds a moved detached main identity after its old path is reused', () => {
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'main-guard-moved-')));
    try {
      const init = spawnSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: fixture, encoding: 'utf8' });
      expect(init.status).toBe(0);
      git(fixture, ['config', 'user.name', 'Hook Fixture']);
      git(fixture, ['config', 'user.email', 'hook-fixture@example.test']);
      writeFileSync(join(fixture, 'README.md'), 'hook fixture\n');
      git(fixture, ['add', 'README.md']);
      git(fixture, ['commit', '--quiet', '-m', 'fixture']);
      git(fixture, ['branch', 'feature']);
      git(fixture, ['switch', '--quiet', 'feature']);

      const oldMainPath = join(fixture, 'designated-main-old');
      const movedMainPath = join(fixture, 'designated-main-moved');
      const mainCheckout = spawnSync('git', ['worktree', 'add', '--quiet', oldMainPath, 'main'], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(mainCheckout.status, mainCheckout.stderr).toBe(0);
      const install = spawnSync('node', [join(REPO_ROOT, 'scripts', 'install-git-hooks.js')], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(install.status, install.stderr).toBe(0);
      const detachMain = spawnSync('git', ['switch', '--quiet', '--detach'], {
        cwd: oldMainPath,
        encoding: 'utf8',
      });
      expect(detachMain.status, detachMain.stderr).toBe(0);
      const moveMain = spawnSync('git', ['worktree', 'move', oldMainPath, movedMainPath], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(moveMain.status, moveMain.stderr).toBe(0);
      const reuseOldPath = spawnSync('git', ['worktree', 'add', '--quiet', '--detach', oldMainPath, 'main'], {
        cwd: fixture,
        encoding: 'utf8',
      });
      expect(reuseOldPath.status, reuseOldPath.stderr).toBe(0);

      const reinstall = spawnSync('node', [join(REPO_ROOT, 'scripts', 'install-git-hooks.js')], {
        cwd: fixture,
        encoding: 'utf8',
        env: { ...process.env, CI: 'true' },
      });
      expect(reinstall.status, reinstall.stderr).toBe(0);
      expect(samePath(git(fixture, ['config', '--local', '--get', 'ph.mainWorktreePath']), movedMainPath)).toBe(true);
      const movedMainWorktree = resolveWorktree(movedMainPath);
      expect(movedMainWorktree).toMatchObject({ isDesignatedMainWorktree: true, isProtectedWorktree: true });
      expect(decide({ worktree: movedMainWorktree }).action).toBe('refuse');

      const movedScripts = join(movedMainPath, 'scripts');
      mkdirSync(movedScripts);
      writeFileSync(
        join(movedScripts, 'commit-reviewed-landing-message-guard.mjs'),
        'process.stderr.write("moved designated main guard evaluated\\n"); process.exitCode = 1;\n'
      );
      const dispatcher = resolve(fixture, git(fixture, ['config', '--get', 'core.hooksPath']), 'commit-msg');
      writeFileSync(join(fixture, 'message-file'), 'sentinel\n\nChat: fixture-session\n');
      const finalGuardCall = runHook(dispatcher, ['message-file'], { cwd: fixture, encoding: 'utf8' });
      expect(finalGuardCall.status).toBe(1);
      expect(finalGuardCall.stderr).toContain('moved designated main guard evaluated');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('rechecks a prepared merge after lint-staged can rewrite the index', () => {
    const hook = readFileSync(join(REPO_ROOT, '.husky', 'pre-commit'), 'utf8');
    const gates = [...hook.matchAll(/npm run --silent gate:commit(?::light)?$/gm)].map((match) => match.index);
    const takeoverChecks = [...hook.matchAll(/node scripts\/merge-takeover-guard\.mjs/g)].map((match) => match.index);
    const mainGuardChecks = [...hook.matchAll(/node scripts\/main-worktree-guard\.mjs/g)].map((match) => match.index);

    expect(gates).toHaveLength(2);
    expect(takeoverChecks).toHaveLength(4);
    expect(mainGuardChecks).toHaveLength(2);
    for (const gateAt of gates) {
      expect(takeoverChecks[1]).toBeLessThan(gateAt);
      expect(mainGuardChecks[0]).toBeLessThan(gateAt);
      expect(takeoverChecks[2]).toBeGreaterThan(gateAt);
      expect(mainGuardChecks[1]).toBeGreaterThan(gateAt);
    }
  });

  it('has a shared entry point for git to find, so the gate is not skipped in a worktree', () => {
    // The whole reason `core.hooksPath` points into the common git dir instead
    // of `.husky/_`: that path does not exist in a worktree made with
    // `git worktree add`, so git finds no hook, runs nothing and exits 0 — a
    // commit gate skipped silently. A guard inherits that failure exactly, so its
    // installation is asserted rather than assumed. `npm ci` runs `prepare`,
    // which writes it.
    const commonGitDir = commonDir(REPO_ROOT);
    expect(commonGitDir).not.toBeNull();
    expect(existsSync(join(commonGitDir, 'hooks-gate', 'pre-commit'))).toBe(true);
  });
});
