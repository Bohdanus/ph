/**
 * Installs the shared git hook entry points and points `core.hooksPath` at them.
 *
 * Runs from `npm install` through the `prepare` script. Idempotent and safe to
 * run by hand. A tarball build outside a git checkout prints a warning and exits
 * 0; inside the repository, failure to identify and persist the designated
 * main-worktree identity aborts setup because detached main would otherwise
 * lose protection.
 *
 * WHY THIS EXISTS INSTEAD OF HUSKY
 * -------------------------------
 * `core.hooksPath` is resolved against the root of whichever worktree git is
 * running in. husky's entry point is `.husky/_`, a directory husky generates
 * during `npm install` and keeps untracked via `.husky/_/.gitignore` (`*`).
 * So `core.hooksPath = .husky/_` resolves to a directory that does not exist in
 * any worktree created with `git worktree add`. Git then finds no hook, runs
 * nothing, and exits 0 — a commit gate that is skipped silently, with no
 * warning and nothing in the commit output to notice.
 *
 * On this repository that was 89 of 118 worktrees, while 96 of the same 118 had
 * a populated `node_modules`. The gate was therefore not "forgot to run npm
 * install" — it was skipped in the one-per-task worktree workflow AGENTS.md
 * mandates, in three quarters of every task in this repo, including the tasks
 * whose entire purpose was fixing failing tests.
 *
 * The fix is an entry point that lives in the common git dir, which every
 * worktree shares, so one install serves all of them. The tracked
 * `.husky/pre-commit` and `.husky/pre-push` are still what actually run, so a
 * worktree that changes the gate exercises its own version of it.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { dispatcher } from './lib/hook-dispatcher.mjs';
import { applySshKeepAlive } from './lib/ssh-keepalive.mjs';
import { assertHooksDirectory, installHook } from './lib/install-hook.mjs';
import { samePath } from './lib/path-identity.mjs';
import { assertNativeWslCheckout, assertNativeWslDesignation, assertNativeWslRoster } from './lib/wsl-task-fleet.mjs';
import { clearNoHooksMarker } from './install-no-hooks.mjs';
import { readProfile, HOOK_NAMES } from './lib/protection-profile.mjs';
import { refreshPrivateHooks } from './protection-profile.mjs';

import { registerMainWorktree } from './main-worktree-guard.mjs';

/**
 * The hooks installed here. Each one runs the worktree's own `.husky/<name>`.
 *
 * `post-merge` is the odd one out and the asymmetry is deliberate. `pre-commit`,
 * `commit-msg`, `pre-push` and `pre-merge-commit` GATE: they can stop work, and they do. `post-merge`
 * REPORTS: the merge is already recorded by the time it runs, so a failure in it could
 * not prevent anything and would only leave the operator with a landed merge and an
 * error. It is here to clear claims that the merge just made false — see
 * `scripts/merge-release.mjs`.
 *
 * `pre-merge-commit` is a worktree-local review gate. `reference-transaction` is the
 * shared-ref gate: it catches fast-forwards, resets, update-ref and other shapes that
 * bypass commit hooks, while allowing the reviewed CAS lander and no-op cleanup updates.
 */
const HOOKS = HOOK_NAMES;

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function hasLinkedWorktree(records, commonDir) {
  const canonicalCommonDir = realpathSync(commonDir);
  return records.some((record) => {
    if (!record.trim()) return false;
    const recordPath = record.match(/^worktree (.+)$/m)?.[1];
    if (!recordPath) return true;
    try {
      const actualPath = realpathSync(recordPath);
      const actualGitDir = realpathSync(
        execFileSync('git', ['-C', actualPath, 'rev-parse', '--path-format=absolute', '--absolute-git-dir'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim()
      );
      return actualGitDir !== canonicalCommonDir;
    } catch {
      // An existing but unreadable linked checkout is still ambiguous.
      return existsSync(recordPath);
    }
  });
}

function isMainRecord(record) {
  return /(?:^|\n)branch refs\/heads\/main(?:\n|$)/.test(record) && !/(?:^|\n)prunable(?:\s|$)/.test(record);
}

function worktreePath(record) {
  return record.match(/^worktree (.+)$/m)?.[1] ?? null;
}

function isCurrentMainCheckout(recordPath, commonDir) {
  try {
    const actualPath = realpathSync(recordPath);
    const actualCommonDir = realpathSync(
      git(['-C', actualPath, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
    );
    const actualBranch = git(['-C', actualPath, 'symbolic-ref', '--quiet', '--short', 'HEAD']);
    return actualBranch === 'main' && samePath(actualCommonDir, realpathSync(commonDir));
  } catch {
    return false;
  }
}

function registeredMainWorktree(records, commonDir) {
  try {
    const savedPath = git(['config', '--local', '--get', 'ph.mainWorktreePath']);
    const savedGitDir = git(['config', '--local', '--get', 'ph.mainWorktreeGitDir']);
    assertNativeWslDesignation(savedPath, savedGitDir);
    const registeredPath = realpathSync(savedPath);
    const registeredGitDir = realpathSync(savedGitDir);
    const registeredIdentity = git(['config', '--local', '--get', 'ph.mainWorktreeIdentity']);
    if (!registeredIdentity) return null;

    const mainRecord = records.find((record) => {
      const recordPath = worktreePath(record);
      if (!isMainRecord(record) || !recordPath) return false;
      return samePath(realpathSync(recordPath), registeredPath);
    });
    if (!mainRecord) return null;

    const actualGitDir = realpathSync(
      git(['-C', registeredPath, 'rev-parse', '--path-format=absolute', '--absolute-git-dir'])
    );
    const actualCommonDir = realpathSync(
      git(['-C', registeredPath, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
    );
    if (!samePath(actualGitDir, registeredGitDir) || !samePath(actualCommonDir, realpathSync(commonDir))) return null;
    return readFileSync(path.join(actualGitDir, 'kilo-main-worktree-identity'), 'utf8').trim() === registeredIdentity
      ? registeredPath
      : null;
  } catch {
    return null;
  }
}

function chooseMainWorktree(records, commonDir) {
  const mainRecords = records.filter(isMainRecord);
  const recoveryPath = process.env.KILO_MAIN_LANDING_RECOVERY_PATH;
  if (recoveryPath) {
    const currentPath = realpathSync(git(['rev-parse', '--show-toplevel']));
    const currentBranch = git(['symbolic-ref', '--quiet', 'HEAD']);
    const currentCommonDir = realpathSync(git(['rev-parse', '--path-format=absolute', '--git-common-dir']));
    if (
      currentBranch !== 'refs/heads/main' ||
      !samePath(currentPath, realpathSync(recoveryPath)) ||
      !samePath(currentCommonDir, realpathSync(commonDir)) ||
      !mainRecords.some((record) => {
        const recordPath = worktreePath(record);
        return recordPath && samePath(realpathSync(recordPath), currentPath);
      })
    ) {
      throw new Error('the recovery path is not the current main worktree in this repository');
    }
    return currentPath;
  }

  if (mainRecords.length === 1) {
    const recordPath = worktreePath(mainRecords[0]);
    return recordPath && isCurrentMainCheckout(recordPath, commonDir) ? realpathSync(recordPath) : null;
  }
  if (mainRecords.length > 1) {
    // A forced duplicate branch is ambiguous; preserve the saved identity unless recovery explicitly selects its checkout.
    const registeredPath = registeredMainWorktree(records, commonDir);
    if (registeredPath) return registeredPath;
    throw new Error('multiple main worktrees exist but the saved designated-main identity is unavailable');
  }
  return null;
}

// Records the designated main worktree, found among the worktrees Git lists.
function registerMainFromRoster(commonDir) {
  const records = git(['worktree', 'list', '--porcelain']).split('\n\n');
  const mainPath = chooseMainWorktree(records, commonDir);
  const hasLinkedCheckout = !mainPath && hasLinkedWorktree(records, commonDir);
  if (mainPath && !registerMainWorktree(mainPath, { required: true, expectedCommonDir: commonDir })) {
    throw new Error(`could not persist the designated main worktree identity for ${mainPath}`);
  }
  if (!mainPath && process.env.CI === 'true' && !hasLinkedCheckout) {
    // A single-worktree CI checkout has no secondary checkout to mistake for
    // designated main. Keep the primary checkout's protection; skip only the
    // missing registration that would otherwise block hook installation.
    console.warn(
      'gate: running in CI without a refs/heads/main worktree; installing hooks without main-worktree identity registration.'
    );
  } else if (!mainPath) {
    let registeredPath = null;
    let registeredGitDir = null;
    let registeredIdentity = null;
    try {
      registeredPath = git(['config', '--local', '--get', 'ph.mainWorktreePath']);
      registeredGitDir = git(['config', '--local', '--get', 'ph.mainWorktreeGitDir']);
      registeredIdentity = git(['config', '--local', '--get', 'ph.mainWorktreeIdentity']);
    } catch {
      // A first install with detached main has no saved identity to fall back to.
    }
    assertNativeWslDesignation(registeredPath, registeredGitDir);
    let canonicalRegisteredPath = null;
    try {
      if (registeredPath) canonicalRegisteredPath = realpathSync(registeredPath);
    } catch {
      // The registered worktree may have moved; its private marker can identify it below.
    }
    let registeredRecord = canonicalRegisteredPath
      ? records.find((record) => {
          const recordPath = record.match(/^worktree (.+)$/m)?.[1];
          try {
            return (
              /(?:^|\n)detached(?:\n|$)/.test(record) &&
              recordPath &&
              realpathSync(recordPath) === canonicalRegisteredPath
            );
          } catch {
            return false;
          }
        })
      : null;
    if (registeredIdentity && registeredGitDir) {
      for (const record of records) {
        if (!/(?:^|\n)detached(?:\n|$)/.test(record)) continue;
        const recordPath = record.match(/^worktree (.+)$/m)?.[1];
        if (!recordPath) continue;
        try {
          const actualPath = realpathSync(recordPath);
          const actualGitDir = realpathSync(
            execFileSync('git', ['-C', actualPath, 'rev-parse', '--path-format=absolute', '--absolute-git-dir'], {
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
            }).trim()
          );
          const identityPath = path.join(actualGitDir, 'kilo-main-worktree-identity');
          if (
            actualGitDir === realpathSync(registeredGitDir) &&
            existsSync(identityPath) &&
            readFileSync(identityPath, 'utf8').trim() === registeredIdentity
          ) {
            canonicalRegisteredPath = actualPath;
            registeredRecord = record;
            break;
          }
        } catch {
          // A stale or moved nonmatching worktree is not identity proof.
        }
      }
    }
    let registeredIdentityMatches = false;
    let validatedDetachedMainPath = null;
    if (registeredPath && registeredGitDir && registeredRecord) {
      try {
        const actualPath = realpathSync(registeredRecord.match(/^worktree (.+)$/m)[1]);
        const actualGitDir = realpathSync(
          execFileSync('git', ['-C', actualPath, 'rev-parse', '--path-format=absolute', '--absolute-git-dir'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          }).trim()
        );
        const actualCommonDir = realpathSync(
          execFileSync('git', ['-C', actualPath, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          }).trim()
        );
        const actualIdentity = readFileSync(path.join(actualGitDir, 'kilo-main-worktree-identity'), 'utf8').trim();
        registeredIdentityMatches =
          Boolean(registeredIdentity) &&
          actualIdentity === registeredIdentity &&
          actualPath === canonicalRegisteredPath &&
          actualGitDir === realpathSync(registeredGitDir) &&
          actualCommonDir === realpathSync(commonDir);
        if (registeredIdentityMatches) validatedDetachedMainPath = actualPath;
      } catch {
        // A stale path or identity is not proof that the protected checkout remains available.
      }
    }
    if (!registeredIdentityMatches) {
      throw new Error(
        'cannot identify the designated main worktree: keep refs/heads/main checked out during the first hook install, or restore its saved identity'
      );
    }
    if (
      !registerMainWorktree(validatedDetachedMainPath, {
        required: true,
        allowDetached: true,
        expectedCommonDir: commonDir,
      })
    ) {
      throw new Error(`could not migrate the detached main worktree identity for ${validatedDetachedMainPath}`);
    }
  }
}

function main() {
  // A landing re-runs this to refresh the dispatchers for the main worktree it has already verified, so an unrelated
  // sibling must not stop it.
  const landingRefresh = process.env.KILO_MAIN_LANDING_HOOK_REFRESH === '1';
  // Before the first Git command, which on WSL can hang on a checkout or sibling worktree on a Windows mount.
  assertNativeWslCheckout(process.cwd(), { roster: !landingRefresh });
  let commonDir;
  try {
    commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  } catch {
    console.warn('gate: not a git checkout, skipping hook install.');
    return;
  }

  const profile = readProfile(process.cwd());
  if (profile.inheritedHuman) {
    throw new Error('restore the inherited human profile to strict in this worktree before installing hooks');
  }
  if (profile.mode === 'human') {
    console.log('gate: human profile retained');
    return;
  }
  if (profile.mode === 'linked') {
    refreshPrivateHooks(process.cwd());
    console.log('gate: refreshed private linked-worktree hooks');
    return;
  }
  // Again for the directory Git settled on, before it is enumerated.
  let listable = true;
  try {
    assertNativeWslRoster(commonDir);
  } catch (error) {
    if (!landingRefresh) throw error;
    // Nothing is listed or registered, which would both reach every sibling.
    console.warn(`gate: ${error.message} Refreshing the hook dispatchers only.`);
    listable = false;
  }
  if (listable) registerMainFromRoster(commonDir);

  // Before the hooks-path early return below, so an install that already has
  // the right hooks path still gets the keepalive on its next run.
  const keepAlive = applySshKeepAlive(git);
  if (keepAlive.action === 'set') {
    console.log(`gate: core.sshCommand set to keep-alive ssh (${keepAlive.value})`);
  } else if (keepAlive.action === 'warn') {
    console.warn(
      `gate: core.sshCommand is set to ${JSON.stringify(keepAlive.value)} with no ServerAliveInterval; ` +
        'git-over-SSH may drop while the pre-push gate runs. Add ServerAliveInterval to it, or unset it to get the default.'
    );
  }

  const hooksDir = path.join(commonDir, 'hooks-gate');
  // Before `mkdirSync`, which accepts a link to a directory and fails obscurely on a dangling one.
  assertHooksDirectory(hooksDir);
  mkdirSync(hooksDir, { recursive: true });

  let current = null;
  try {
    current = git(['config', '--get', 'core.hooksPath']);
  } catch {
    // Not set, or set to an empty value.
  }

  // Written before the early return below: a dispatcher whose template changed
  // has to be refreshed even when the path is already correct.
  for (const name of HOOKS) installHook(path.join(hooksDir, name), dispatcher(name));
  clearNoHooksMarker(commonDir);

  if (current === hooksDir) {
    console.log(`gate: refreshed ${HOOKS.join(', ')} at ${hooksDir} (core.hooksPath unchanged)`);
    return;
  }

  git(['config', 'core.hooksPath', hooksDir]);
  console.log(
    `gate: core.hooksPath ${current === null ? '(unset)' : current} -> ${hooksDir}` +
      (current === '.husky/_' ? '  [was the per-worktree husky path, which worktrees do not have]' : '')
  );
}

main();
