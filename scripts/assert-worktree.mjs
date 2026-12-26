#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

import { isCi } from './lib/ci-flag.mjs';
import {
  entryKind,
  hasNoHooksMarker,
  inspect as inspectNoHooksInstall,
  isGeneratedLauncher,
  REMAINING_HOOKS,
  REMOVED_HOOKS,
} from './install-no-hooks.mjs';
import { samePath } from './lib/path-identity.mjs';
import { touchActivity } from './lib/ownership/index.mjs';
import { isIndependentHumanProfile, readProfile } from './lib/protection-profile.mjs';

import { isEntryPoint } from './lib/entrypoint.mjs';
function git(cwd, ...args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error((result.stderr || result.stdout || 'git ' + args.join(' ') + ' failed').trim());
  return String(result.stdout ?? '').trim();
}

function optionalGit(cwd, ...args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status === 1) return null;
  if (result.status !== 0) throw new Error((result.stderr || 'git ' + args.join(' ') + ' failed').trim());
  return String(result.stdout ?? '').trim() || null;
}

export function inspectWorktree(cwd = process.cwd()) {
  const top = realpathSync(git(cwd, 'rev-parse', '--show-toplevel'));
  const commonDir = realpathSync(git(top, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const currentGitDir = realpathSync(git(top, 'rev-parse', '--path-format=absolute', '--absolute-git-dir'));
  // Only the checkout being used must resolve. A missing registered main path
  // is a recovery issue, not permission to stop another task's gate or push.
  const mainPath = optionalGit(top, 'config', '--local', '--path', '--get', 'ph.mainWorktreePath');
  const mainGitDir = optionalGit(top, 'config', '--local', '--path', '--get', 'ph.mainWorktreeGitDir');
  const branchRef = optionalGit(top, 'symbolic-ref', '--quiet', 'HEAD');
  const designatedMain =
    branchRef === 'refs/heads/main' || samePath(top, mainPath) || samePath(currentGitDir, mainGitDir);
  const primaryCheckout = samePath(currentGitDir, commonDir);
  return { top, commonDir, currentGitDir, mainPath, designatedMain, primaryCheckout };
}

/** Builds may write ignored output in the primary checkout, provided it is not the designated main. */
export function checkoutAllowed({ designatedMain, primaryCheckout }, purpose) {
  return !designatedMain && (!primaryCheckout || ['build', 'dist'].includes(purpose));
}

function hasNoHooksOptOut(cwd) {
  try {
    const layout = inspectNoHooksInstall({ root: cwd, afterInstall: true });
    const removedHooksAreAbsent = REMOVED_HOOKS.every((name) => entryKind(join(layout.hooksDir, name)) === 'missing');
    const remainingHooksAreGenerated = REMAINING_HOOKS.every((name) => {
      const hook = join(layout.hooksDir, name);
      if (entryKind(hook) !== 'file' || !isGeneratedLauncher(readFileSync(hook, 'utf8'), name)) return false;
      // Git ignores non-executable hooks on POSIX. Windows Git handles launchers differently.
      if (process.platform !== 'win32') accessSync(hook, constants.X_OK);
      return true;
    });
    return hasNoHooksMarker(layout.commonDir) && removedHooksAreAbsent && remainingHooksAreGenerated;
  } catch {
    return false;
  }
}

export function assertWorktree({
  cwd = process.cwd(),
  env = process.env,
  write = console.error,
  purpose,
  allowNoHooksBuild = false,
} = {}) {
  if (isCi(env)) return { ok: true, skipped: 'ci' };
  if (isIndependentHumanProfile(readProfile(cwd))) return { ok: true, profile: 'human' };
  const state = inspectWorktree(cwd);
  try {
    touchActivity({ cwd: state.top });
  } catch (error) {
    throw new Error(
      'cannot update worktree activity marker: ' + (error instanceof Error ? error.message : String(error))
    );
  }
  if (env.PH_ALLOW_MAIN_NPM === '1') {
    write('[assert-worktree] WARNING: PH_ALLOW_MAIN_NPM=1 bypasses the main checkout guard.');
    return { ok: true, bypassed: true, ...state };
  }
  if (!checkoutAllowed(state, purpose)) {
    if (allowNoHooksBuild && state.primaryCheckout && hasNoHooksOptOut(state.top)) {
      return { ok: true, noHooksBuild: true, ...state };
    }
    throw new Error(
      'npm scripts that write or build must run in a task worktree. Run npm run task:start -- <slug>, then use that worktree.'
    );
  }
  return { ok: true, ...state };
}

export function main() {
  try {
    const result = assertWorktree({
      purpose: process.argv.includes('--dist') ? 'dist' : process.argv.includes('--build') ? 'build' : undefined,
      allowNoHooksBuild:
        (process.argv.includes('--build') || process.argv.includes('--dist')) &&
        ['prebuild', 'predist'].includes(process.env.npm_lifecycle_event),
    });
    if (result.skipped) process.stdout.write('[assert-worktree] skipped in CI\n');
    if (result.noHooksBuild)
      process.stdout.write('[assert-worktree] build allowed in this single-worktree nohooks clone\n');
    return 0;
  } catch (error) {
    process.stderr.write('assert-worktree: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  }
}

if (isEntryPoint(import.meta.url)) process.exitCode = main();
