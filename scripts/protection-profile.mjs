#!/usr/bin/env node
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { dispatcher } from './lib/hook-dispatcher.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  gitAt,
  profileLocation,
  readProfile,
  realDirectory,
  regularFile,
  HOOK_NAMES,
  VALIDATION_HOOKS,
  profileHook,
  humanHook,
  verifyValidationHooks,
} from './lib/protection-profile.mjs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { samePath } from './lib/path-identity.mjs';

function setConfig(root, scope, key, value) {
  if (value === null) {
    const current = gitAt(root, ['config', scope, '--get', key], { optional: true });
    if (current !== null) gitAt(root, ['config', scope, '--unset-all', key]);
  } else gitAt(root, ['config', scope, '--replace-all', key, value]);
}

function writeAtomic(path, text, mode) {
  regularFile(path);
  const temp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, text, { flag: 'wx', mode });
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function assertOperator() {
  if (
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    Object.keys(process.env).some((key) => /^(CODEX_|KILO_|COPILOT_|CLAUDE_CODE_|CLAUDECODE$)/i.test(key))
  ) {
    throw new Error('profile changes require an operator terminal outside an agent session');
  }
}

function worktrees(root) {
  return gitAt(root, ['worktree', 'list', '--porcelain']).split(/\n\n/).filter(Boolean);
}

function enableWorktreeConfig(root) {
  const enabled = gitAt(root, ['config', '--local', '--bool', '--get', 'extensions.worktreeConfig'], {
    optional: true,
  });
  if (enabled === 'true') return;
  for (const key of ['core.worktree', 'core.bare']) {
    const value = gitAt(root, ['config', '--local', '--get', key], { optional: true });
    if ((key === 'core.worktree' && value !== null) || (key === 'core.bare' && value === 'true')) {
      throw new Error('nonstandard common Git configuration requires manual worktreeConfig migration');
    }
  }
  gitAt(root, ['config', '--local', 'extensions.worktreeConfig', 'true']);
}

function checkManagedGate(location) {
  const gate = join(location.commonDir, 'hooks-gate');
  if (!realDirectory(gate)) throw new Error('managed shared hooks directory missing');
  // A private hooksPath would also hide hooks outside our managed list.
  if (readdirSync(gate).some((name) => !HOOK_NAMES.includes(name))) {
    throw new Error('custom shared hooks require review before opting out');
  }
  for (const name of HOOK_NAMES) {
    const file = join(gate, name);
    if (!regularFile(file) || readFileSync(file, 'utf8') !== dispatcher(name)) {
      throw new Error(`custom or outdated shared hook requires review: ${name}`);
    }
  }
  return gate;
}

function removePrivateHooks(dir, mode, omitted) {
  checkPrivateHooks(dir, mode, omitted);
  if (!realDirectory(dir)) return;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (
      !regularFile(file) ||
      readFileSync(file, 'utf8') !== (mode === 'human' ? humanHook(name) : profileHook(name, omitted))
    ) {
      throw new Error('private hook changed during restore: ' + file);
    }
    rmSync(file);
  }
  // Never recursively delete a directory that may have acquired user files.
  rmdirSync(dir);
}

function checkPrivateHooks(dir, mode, omitted) {
  if (!realDirectory(dir)) return;
  const expected = mode === 'human' ? VALIDATION_HOOKS : HOOK_NAMES;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (
      !expected.includes(name) ||
      !regularFile(file) ||
      readFileSync(file, 'utf8') !== (mode === 'human' ? humanHook(name) : profileHook(name, omitted))
    ) {
      throw new Error(`custom or changed private hook requires review: ${file}`);
    }
  }
}

/** Provisioning is an operator action. Local hooks are not a security boundary. */
export function changeProfile(cwd, action, omitted = []) {
  assertOperator();
  const loc = profileLocation(cwd);
  const current = readProfile(loc.root);
  if (action === 'status') return current;
  if (action === 'nohuman') {
    if (omitted.length) throw new Error('hook selection is only valid for linked');
    if (current.mode === 'linked') throw new Error('use strict to restore a linked-worktree profile');
    if (current.mode !== 'human') return current;
    action = 'strict';
  }
  if (!['human', 'linked', 'strict', 'agent'].includes(action)) throw new Error('unknown profile action');
  if (new Set(omitted).size !== omitted.length || omitted.some((name) => !VALIDATION_HOOKS.includes(name))) {
    throw new Error('only pre-commit and pre-push may be selected');
  }
  if (action === 'linked' && omitted.length === 0) throw new Error('select at least one validation hook');
  if (action !== 'linked' && omitted.length) throw new Error('hook selection is only valid for linked');
  const enabled = gitAt(loc.root, ['config', '--local', '--bool', '--get', 'extensions.worktreeConfig'], {
    optional: true,
  });
  const scope = loc.primary ? '--local' : '--worktree';
  const privateDir = join(loc.gitDir, 'ph-profile-hooks');
  const manifestPath = join(loc.gitDir, 'ph-protection-profile.json');
  if (current.mode === 'human' || current.mode === 'linked') {
    checkPrivateHooks(privateDir, current.mode, current.hooks);
    if (action === current.mode && JSON.stringify(omitted) === JSON.stringify(current.hooks)) return current;
    if (!['strict', 'agent'].includes(action)) throw new Error('restore strict before changing opt-out');
    if (
      current.mode === 'human' &&
      gitAt(loc.root, ['symbolic-ref', '--quiet', 'HEAD'], { optional: true }) !== 'refs/heads/main'
    ) {
      throw new Error('switch the standalone clone to main before restoring agent protections');
    }
    const previous = current.manifest.previousHooksPath;
    setConfig(loc.root, scope, 'core.hooksPath', previous);
    // Keep an explicit strict mode during installation so the installer does
    // not interpret the still-present private files as an interrupted setup.
    setConfig(loc.root, scope, 'ph.protectionProfile', action === 'strict' ? 'strict' : action);
    if (current.mode === 'human') {
      const installer = fileURLToPath(new URL('./install-git-hooks.js', import.meta.url));
      const result = spawnSync(process.execPath, [installer], { cwd: loc.root, encoding: 'utf8' });
      if (result.status !== 0) {
        setConfig(loc.root, scope, 'core.hooksPath', current.hooksDir);
        setConfig(loc.root, scope, 'ph.protectionProfile', 'human');
        throw new Error(
          'could not restore agent hooks: ' + (result.stderr || result.error?.message || 'installer failed')
        );
      }
    }
    if (action === 'strict') setConfig(loc.root, scope, 'ph.protectionProfile', current.manifest.previousProfile);
    removePrivateHooks(privateDir, current.mode, current.hooks);
    rmSync(manifestPath);
    return readProfile(loc.root);
  }
  if (action === 'strict' || action === 'agent') {
    // Without the extension, Git aliases --worktree to --local and would
    // silently change the configuration of every sibling.
    if (!loc.primary && enabled !== 'true') enableWorktreeConfig(loc.root);
    setConfig(loc.root, scope, 'ph.protectionProfile', action);
    return readProfile(loc.root);
  }
  const records = worktrees(loc.root);
  const previousHooksPath = loc.primary
    ? gitAt(loc.root, ['config', '--local', '--get', 'core.hooksPath'], { optional: true })
    : enabled === 'true'
      ? gitAt(loc.root, ['config', '--worktree', '--get', 'core.hooksPath'], { optional: true })
      : null;
  const previousProfile = loc.primary
    ? gitAt(loc.root, ['config', '--local', '--get', 'ph.protectionProfile'], { optional: true })
    : enabled === 'true'
      ? gitAt(loc.root, ['config', '--worktree', '--get', 'ph.protectionProfile'], { optional: true })
      : null;
  const effective = gitAt(loc.root, ['config', '--get', 'core.hooksPath'], { optional: true });
  if (realDirectory(privateDir) || regularFile(manifestPath)) throw new Error('unowned profile files already exist');
  if (action === 'human') {
    verifyValidationHooks(loc.root, VALIDATION_HOOKS);
    if (
      !loc.primary ||
      records.length !== 1 ||
      gitAt(loc.root, ['config', '--local', '--get', 'ph.mainWorktreeIdentity'], { optional: true }) !== null ||
      gitAt(loc.root, ['config', '--local', '--get', 'ph.mainWorktreePath'], { optional: true }) !== null
    ) {
      throw new Error('human requires a fresh independent clone without agent main registration');
    }
    if (effective !== null) throw new Error('human requires an unconfigured hooks path; inspect existing hooks first');
    const nativeHooks = join(loc.commonDir, 'hooks');
    if (realDirectory(nativeHooks)) {
      for (const name of readdirSync(nativeHooks)) {
        // Git's shipped *.sample files are inert. Preserve every other hook,
        // including hooks outside the six managed entry points.
        if (!name.endsWith('.sample')) throw new Error('custom native hook requires review: ' + name);
      }
    }
  } else {
    verifyValidationHooks(loc.root, omitted);
    if (loc.primary || records.length < 2) throw new Error('linked opt-out requires a linked task worktree');
    const mainPath = gitAt(loc.root, ['config', '--local', '--get', 'ph.mainWorktreePath'], { optional: true });
    const mainGitDir = gitAt(loc.root, ['config', '--local', '--get', 'ph.mainWorktreeGitDir'], { optional: true });
    const mainIdentity = gitAt(loc.root, ['config', '--local', '--get', 'ph.mainWorktreeIdentity'], { optional: true });
    const branch = gitAt(loc.root, ['symbolic-ref', '--quiet', 'HEAD'], { optional: true });
    // A detached designated checkout can move while retaining its private Git
    // directory and identity. The saved path alone cannot identify it.
    const identityFile = join(loc.gitDir, 'kilo-main-worktree-identity');
    const identityMatches =
      mainIdentity && regularFile(identityFile) && readFileSync(identityFile, 'utf8').trim() === mainIdentity;
    if (
      (mainPath && samePath(mainPath, loc.root)) ||
      (mainGitDir && samePath(mainGitDir, loc.gitDir)) ||
      identityMatches ||
      branch === 'refs/heads/main'
    ) {
      throw new Error('designated main cannot opt out');
    }
    const gate = checkManagedGate(loc);
    if (effective === null || !samePath(resolve(loc.root, effective), gate))
      throw new Error('custom hooks path requires review');
    for (const key of ['core.worktree', 'core.bare']) {
      const value = gitAt(loc.root, ['config', '--local', '--get', key], { optional: true });
      if ((key === 'core.worktree' && value !== null) || (key === 'core.bare' && value === 'true')) {
        throw new Error('nonstandard common Git configuration requires manual worktreeConfig migration');
      }
    }
    if (previousHooksPath !== null) throw new Error('existing worktree hooks path requires review');
  }
  if (!loc.primary) enableWorktreeConfig(loc.root);
  const targetScope = loc.primary ? '--local' : '--worktree';
  mkdirSync(privateDir, { mode: 0o700 });
  const installed = [];
  let manifestWritten = false;
  let configured = false;
  try {
    if (action === 'human') {
      for (const name of VALIDATION_HOOKS) {
        writeAtomic(join(privateDir, name), humanHook(name), 0o755);
        installed.push(name);
      }
    }
    if (action === 'linked') {
      for (const name of HOOK_NAMES) {
        writeAtomic(join(privateDir, name), profileHook(name, omitted), 0o755);
        installed.push(name);
      }
    }
    writeAtomic(
      manifestPath,
      JSON.stringify({
        mode: action,
        gitDir: loc.gitDir,
        commonDir: loc.commonDir,
        hooks: omitted,
        previousHooksPath,
        previousProfile,
      }) + '\n',
      0o600
    );
    manifestWritten = true;
    setConfig(loc.root, targetScope, 'core.hooksPath', privateDir);
    configured = true;
    setConfig(loc.root, targetScope, 'ph.protectionProfile', action);
    return readProfile(loc.root);
  } catch (error) {
    if (configured) setConfig(loc.root, targetScope, 'core.hooksPath', previousHooksPath);
    setConfig(loc.root, targetScope, 'ph.protectionProfile', previousProfile);
    for (const name of installed) {
      const file = join(privateDir, name);
      if (
        regularFile(file) &&
        readFileSync(file, 'utf8') === (action === 'human' ? humanHook(name) : profileHook(name, omitted))
      )
        rmSync(file);
    }
    // Preserve any unexpected files for operator inspection.
    if (readdirSync(privateDir).length === 0) rmdirSync(privateDir);
    if (manifestWritten && regularFile(manifestPath)) rmSync(manifestPath);
    throw error;
  }
}

export function refreshPrivateHooks(cwd) {
  const profile = readProfile(cwd);
  if (profile.mode !== 'linked') return;
  checkManagedGate(profile);
  checkPrivateHooks(profile.hooksDir, 'linked', profile.hooks);
  for (const name of HOOK_NAMES) {
    writeAtomic(join(profile.hooksDir, name), profileHook(name, profile.hooks), 0o755);
  }
}

if (isEntryPoint(import.meta.url)) {
  try {
    const [action = 'status', ...hooks] = process.argv.slice(2);
    if (action === 'check-hooks') {
      verifyValidationHooks(process.cwd(), hooks);
    } else {
      if (action !== 'status') assertOperator();
      const result = action === 'status' ? readProfile(process.cwd()) : changeProfile(process.cwd(), action, hooks);
      console.log(JSON.stringify(result, null, 2));
    }
  } catch (error) {
    console.error('protection-profile: ' + error.message);
    process.exitCode = 1;
  }
}
