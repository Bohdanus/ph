#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';

import { isCi } from './lib/ci-flag.mjs';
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

function configPath(cwd, name) {
  const result = spawnSync('git', ['config', '--local', '--path', '--get', name], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status === 1) return null;
  if (result.status !== 0) throw new Error((result.stderr || 'cannot read ' + name).trim());
  const value = result.stdout.trim();
  return value ? realpathSync(value) : null;
}

export function inspectWorktree(cwd = process.cwd()) {
  const top = realpathSync(git(cwd, 'rev-parse', '--show-toplevel'));
  const commonDir = realpathSync(git(top, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const currentGitDir = realpathSync(git(top, 'rev-parse', '--path-format=absolute', '--absolute-git-dir'));
  const mainPath = configPath(top, 'ph.mainWorktreePath');
  const designatedMain = mainPath !== null && samePath(top, mainPath);
  const primaryCheckout = samePath(currentGitDir, commonDir);
  return { top, commonDir, currentGitDir, mainPath, designatedMain, primaryCheckout };
}

/** Builds may write ignored output in the primary checkout, provided it is not the designated main. */
export function checkoutAllowed({ designatedMain, primaryCheckout }, purpose) {
  return !designatedMain && (!primaryCheckout || purpose === 'build');
}

export function assertWorktree({ cwd = process.cwd(), env = process.env, write = console.error, purpose } = {}) {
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
    throw new Error(
      'npm scripts that write or build must run in a task worktree. Run npm run task:start -- <slug>, then use that worktree.'
    );
  }
  return { ok: true, ...state };
}

export function main() {
  try {
    const result = assertWorktree({ purpose: process.argv.includes('--build') ? 'build' : undefined });
    if (result.skipped) process.stdout.write('[assert-worktree] skipped in CI\n');
    return 0;
  } catch (error) {
    process.stderr.write('assert-worktree: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  }
}

if (isEntryPoint(import.meta.url)) process.exitCode = main();
