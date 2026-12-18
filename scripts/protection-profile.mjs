#!/usr/bin/env node
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { dispatcher } from './lib/hook-dispatcher.mjs';
import { installHook } from './lib/install-hook.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  gitAt,
  profileLocation,
  readProfile,
  realDirectory,
  regularFile,
  executableHook,
  HOOK_NAMES,
  VALIDATION_HOOKS,
  profileHook,
  humanHook,
  scopedHumanHook,
  isIndependentHumanProfile,
  humanMachineAllowed,
  humanMachineEnableCommands,
  HUMAN_MACHINE_FILE,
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

function isOperatorTerminal() {
  return !(
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    Object.keys(process.env).some((key) => /^(CODEX_|KILO_|COPILOT_|CLAUDE_CODE_|CLAUDECODE$)/i.test(key))
  );
}

function assertOperator() {
  if (!isOperatorTerminal())
    throw new Error('protection changes require an operator terminal outside an agent session');
}

function askYesNo(prompt) {
  process.stdout.write(prompt);
  try {
    const buffer = Buffer.alloc(64);
    const length = readSync(0, buffer, 0, buffer.length, null);
    return /^y(es)?$/i.test(buffer.toString('utf8', 0, length).trim());
  } catch {
    return false;
  }
}

function runEnableCommands(commands) {
  for (const command of commands) {
    const result = spawnSync('sh', ['-c', command], { stdio: 'inherit' });
    if (result.status !== 0) throw new Error('machine opt-in command failed: ' + command);
  }
}

/**
 * Refuse unless the root-owned machine marker is valid, and say how to create it. The marker is the machine
 * administrator's opt-in, so this only ever offers to create it, never creates it silently: in a real terminal
 * outside an agent session it shows the two sudo commands and runs them on a "y" (sudo asks for the person's own
 * password, which an agent cannot give); anywhere else it fails with the same two commands to run by hand.
 * The collaborators are injectable for the tests; the marker check itself is unchanged.
 */
export function requireHumanMachine({
  allowed = humanMachineAllowed,
  operator = isOperatorTerminal,
  ask = askYesNo,
  run = runEnableCommands,
} = {}) {
  if (allowed()) return;
  const commands = humanMachineEnableCommands();
  const how =
    'this machine is not enabled for hook-free human clones: the root-owned marker ' +
    HUMAN_MACHINE_FILE +
    ' is missing or not valid. A machine administrator enables it once with:\n  ' +
    commands.join('\n  ') +
    '\nthen run npm run human again (see docs/HUMAN-WORKFLOW.md)';
  if (!operator()) throw new Error(how);
  if (!ask(how + '\n\nRun these commands now with sudo (it asks for your password)? [y/N] ')) throw new Error(how);
  run(commands);
  if (!allowed()) throw new Error('the machine marker is still missing or not valid after the commands ran');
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
    if (!regularFile(file) || !executableHook(file) || readFileSync(file, 'utf8') !== dispatcher(name)) {
      throw new Error(`custom or outdated shared hook requires review: ${name}`);
    }
  }
  return gate;
}

function checkPrivateHooks(dir, mode, omitted) {
  if (!realDirectory(dir)) return;
  const expected = mode === 'human' ? VALIDATION_HOOKS : HOOK_NAMES;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (
      !expected.includes(name) ||
      !regularFile(file) ||
      !executableHook(file) ||
      readFileSync(file, 'utf8') !== (mode === 'human' ? humanHook(name) : profileHook(name, omitted))
    ) {
      throw new Error(`custom or changed private hook requires review: ${file}`);
    }
  }
}

function installHumanProfile(loc, { previousHooksPath, previousProfile, noHooksDir, manifestPath, scope }) {
  if (existsSync(noHooksDir)) throw new Error('unowned ph-no-hooks path requires review');
  const humanDir = join(loc.gitDir, 'ph-human-hooks');
  if (realDirectory(humanDir)) throw new Error('unowned human hooks directory requires review');
  mkdirSync(humanDir, { mode: 0o700 });
  try {
    for (const name of HOOK_NAMES) writeAtomic(join(humanDir, name), scopedHumanHook(name), 0o755);
    const manifest = {
      configScope: 'worktree',
      humanGuard: 1,
      mode: 'human',
      gitDir: loc.gitDir,
      commonDir: loc.commonDir,
      hooks: [],
      previousHooksPath,
      previousProfile,
      hooksDir: humanDir,
    };
    writeAtomic(manifestPath, JSON.stringify(manifest) + '\n', 0o600);
    // Set the profile before the hooks path so an interrupt leaves a human
    // manifest whose active path still fails closed (identity mismatch)
    // instead of a disabled hooks path with an old profile.
    setConfig(loc.root, scope, 'ph.protectionProfile', 'human');
    setConfig(loc.root, scope, 'core.hooksPath', humanDir);
    return readProfile(loc.root);
  } catch (error) {
    // Restore the effective configuration before reverting the manifest. If a
    // rollback step fails or the process is interrupted, a human manifest with
    // restored settings fails closed instead of leaving hooks disabled
    // silently.
    setConfig(loc.root, scope, 'core.hooksPath', previousHooksPath);
    setConfig(loc.root, scope, 'ph.protectionProfile', previousProfile);
    rmSync(manifestPath, { force: true });
    try {
      for (const name of readdirSync(humanDir)) {
        const file = join(humanDir, name);
        if (!HOOK_NAMES.includes(name) || !regularFile(file) || readFileSync(file, 'utf8') !== scopedHumanHook(name))
          throw new Error('unexpected human hook requires review');
        rmSync(file);
      }
      rmdirSync(humanDir);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'profile setup failed; hook directory cleanup also failed: ' + cleanupError.message,
        { cause: error }
      );
    }
    throw error;
  }
}

function restoreProfile(loc, current, { privateDir, noHooksDir, manifestPath, scope }) {
  const { previousHooksPath, previousProfile } = current.manifest;
  const managed = join(loc.commonDir, 'hooks-gate');
  if (current.mode === 'human') {
    const records = gitAt(loc.root, ['worktree', 'list', '--porcelain', '-z'])
      .split('\0')
      .filter((entry) => entry.startsWith('worktree '))
      .map((entry) => entry.slice('worktree '.length));
    for (const root of records) {
      if (samePath(root, loc.root)) continue;
      const hooks = gitAt(root, ['config', '--get', 'core.hooksPath'], { optional: true });
      if (hooks && samePath(hooks, current.hooksDir)) {
        throw new Error('restore strict in each worktree using inherited human hooks before restoring the primary');
      }
    }
  }
  if (
    ![null, 'strict', 'agent'].includes(previousProfile) ||
    (previousHooksPath !== null &&
      (typeof previousHooksPath !== 'string' || !samePath(resolve(loc.root, previousHooksPath), managed)))
  ) {
    throw new Error('invalid previous protection settings; manual review required');
  }
  // The original standalone profile stored both keys in the common config and
  // used ph-profile-hooks. New profiles save only worktree-scope values, so
  // removing an override lets subsequent common-config changes propagate.
  const legacy =
    loc.primary &&
    current.mode === 'human' &&
    current.manifest.configScope === undefined &&
    current.manifest.hooksDir === undefined;
  const restoreScope = legacy ? '--local' : scope;
  const worktreeConfig =
    gitAt(loc.root, ['config', '--local', '--bool', '--get', 'extensions.worktreeConfig'], { optional: true }) ===
    'true';
  if ((current.manifest.configScope === 'worktree' || !loc.primary) && !worktreeConfig) {
    throw new Error('worktree config is disabled; manual review required');
  }
  if (current.hooksDir === noHooksDir && realDirectory(privateDir)) {
    throw new Error('unexpected private hooks directory; manual review required');
  }
  if (
    legacy &&
    (!loc.primary ||
      worktrees(loc.root).length !== 1 ||
      current.hooksDir !== privateDir ||
      gitAt(loc.root, ['config', '--local', '--get', 'core.hooksPath'], { optional: true }) !== privateDir ||
      gitAt(loc.root, ['config', '--local', '--get', 'ph.protectionProfile'], { optional: true }) !== 'human' ||
      (worktreeConfig &&
        (gitAt(loc.root, ['config', '--worktree', '--get', 'core.hooksPath'], { optional: true }) !== null ||
          gitAt(loc.root, ['config', '--worktree', '--get', 'ph.protectionProfile'], { optional: true }) !== null)))
  )
    throw new Error('legacy profile configuration changed; manual review required');
  if (!legacy && current.manifest.configScope !== undefined && current.manifest.configScope !== 'worktree') {
    throw new Error('unknown profile configuration scope');
  }
  // The intermediate human format saved effective values without recording
  // their scope. Preserve the active profile until an operator resolves any
  // non-null values whose original scope cannot be established.
  if (current.mode === 'human' && !legacy && current.manifest.configScope === undefined) {
    if (previousHooksPath !== null || previousProfile !== null)
      throw new Error('previous config scope is ambiguous; manual review required');
  }
  const priorHooks = gitAt(loc.root, ['config', restoreScope, '--get', 'core.hooksPath'], { optional: true });
  const priorMode = gitAt(loc.root, ['config', restoreScope, '--get', 'ph.protectionProfile'], { optional: true });
  setConfig(loc.root, restoreScope, 'core.hooksPath', previousHooksPath);
  // Keep an explicit strict mode during installation so the installer does
  // not interpret the still-present private files as an interrupted setup.
  setConfig(loc.root, restoreScope, 'ph.protectionProfile', 'strict');
  if (previousProfile === 'strict' || previousProfile === 'agent' || previousProfile === null) {
    const installer = fileURLToPath(new URL('./install-git-hooks.js', import.meta.url));
    // The installer writes common config if no hooks path is effective. Set
    // the managed path at the restoration scope first to keep siblings intact.
    const restoredEffective = gitAt(loc.root, ['config', '--get', 'core.hooksPath'], { optional: true });
    if (restoredEffective === null) {
      setConfig(loc.root, restoreScope, 'core.hooksPath', join(loc.commonDir, 'hooks-gate'));
    }
    const result =
      restoredEffective === null || restoredEffective === managed
        ? spawnSync(process.execPath, [installer], { cwd: loc.root, encoding: 'utf8' })
        : { status: 0 };
    if (result.status !== 0) {
      setConfig(loc.root, restoreScope, 'core.hooksPath', priorHooks);
      setConfig(loc.root, restoreScope, 'ph.protectionProfile', priorMode);
      throw new Error(
        'could not restore agent hooks: ' + (result.stderr || result.error?.message || 'installer failed')
      );
    }
    if (current.mode === 'human') {
      try {
        restoreCompilerGuard(loc.root);
      } catch (error) {
        setConfig(loc.root, restoreScope, 'core.hooksPath', priorHooks);
        setConfig(loc.root, restoreScope, 'ph.protectionProfile', priorMode);
        throw error;
      }
    }
  }
  setConfig(loc.root, restoreScope, 'ph.protectionProfile', previousProfile ?? null);
  if (current.manifest.humanGuard === 1) {
    for (const name of HOOK_NAMES) rmSync(join(current.hooksDir, name));
    rmdirSync(current.hooksDir);
  }
  if (current.hooksDir === noHooksDir) rmdirSync(noHooksDir);
  if (realDirectory(privateDir)) {
    checkPrivateHooks(privateDir, current.mode, current.hooks);
    for (const name of readdirSync(privateDir)) rmSync(join(privateDir, name));
    rmdirSync(privateDir);
  }
  rmSync(manifestPath, { force: true });
  return readProfile(loc.root);
}

function restoreCompilerGuard(root) {
  const compiler = fileURLToPath(new URL('./install-tsc-guard.mjs', import.meta.url));
  const restored = spawnSync(process.execPath, [compiler, '--restore-strict'], { cwd: root, encoding: 'utf8' });
  if (restored.status !== 0)
    throw new Error(
      'could not restore compiler guard: ' + (restored.stderr || restored.error?.message || 'installer failed')
    );
}

// A conditional include matches the primary Git directory only. New linked
// worktrees retain their common managed hooks even if created later.
function humanIncludeKey(loc) {
  return `includeIf.gitdir:${loc.gitDir.split('\\').join('/')}.path`;
}

function installHumanClone(loc) {
  requireHumanMachine();
  const records = worktrees(loc.root);
  if (!loc.primary || records.length !== 1) throw new Error('human mode requires a standalone clone');
  const dir = join(loc.gitDir, 'ph-human-empty-hooks');
  const config = join(loc.gitDir, 'ph-human-clone.config');
  const manifest = join(loc.gitDir, 'ph-protection-profile.json');
  const key = humanIncludeKey(loc);
  const enabled = gitAt(loc.root, ['config', '--local', '--bool', '--get', 'extensions.worktreeConfig'], {
    optional: true,
  });
  const scope = enabled === 'true' ? '--worktree' : '--local';
  if (
    existsSync(dir) ||
    existsSync(config) ||
    existsSync(manifest) ||
    gitAt(loc.root, ['config', scope, '--get', key], { optional: true }) !== null
  )
    throw new Error('existing human profile files require review');
  const effective = gitAt(loc.root, ['config', '--get', 'core.hooksPath'], { optional: true });
  if (effective !== null && !samePath(resolve(loc.root, effective), join(loc.commonDir, 'hooks-gate')))
    throw new Error('custom hooks path requires review');
  if (effective === null) {
    const native = join(loc.commonDir, 'hooks');
    if (realDirectory(native) && readdirSync(native).some((name) => !name.endsWith('.sample')))
      throw new Error('custom native hooks require review');
    const installer = fileURLToPath(new URL('./install-git-hooks.js', import.meta.url));
    const result = spawnSync(process.execPath, [installer], { cwd: loc.root, encoding: 'utf8' });
    if (result.status !== 0) throw new Error('could not install shared hooks: ' + result.stderr);
  }
  checkManagedGate(loc);
  const worktreeHooks =
    enabled === 'true'
      ? gitAt(loc.root, ['config', '--worktree', '--get', 'core.hooksPath'], { optional: true })
      : null;
  if (worktreeHooks !== null && !samePath(resolve(loc.root, worktreeHooks), join(loc.commonDir, 'hooks-gate')))
    throw new Error('existing worktree hooks path requires review');
  mkdirSync(dir, { mode: 0o700 });
  try {
    writeAtomic(config, '', 0o600);
    gitAt(loc.root, ['config', '--file', config, 'core.hooksPath', dir]);
    gitAt(loc.root, ['config', '--file', config, 'ph.humanClone', 'true']);
    writeAtomic(
      manifest,
      JSON.stringify({
        mode: 'human',
        humanGuard: 2,
        gitDir: loc.gitDir,
        commonDir: loc.commonDir,
        hooksDir: dir,
        includeScope: scope,
      }) + '\n',
      0o600
    );
    gitAt(loc.root, ['config', scope, '--add', key, config]);
    const profile = readProfile(loc.root);
    const compiler = fileURLToPath(new URL('./install-tsc-guard.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [compiler], { cwd: loc.root, encoding: 'utf8' });
    if (result.status !== 0) throw new Error('could not restore compiler: ' + result.stderr);
    return profile;
  } catch (error) {
    const value = gitAt(loc.root, ['config', scope, '--get', key], { optional: true });
    if (value === config) gitAt(loc.root, ['config', scope, '--unset-all', key]);
    rmSync(manifest, { force: true });
    rmSync(config, { force: true });
    rmdirSync(dir);
    throw error;
  }
}

function restoreHumanClone(loc, manifestData) {
  const config = join(loc.gitDir, 'ph-human-clone.config');
  const dir = join(loc.gitDir, 'ph-human-empty-hooks');
  const manifest = join(loc.gitDir, 'ph-protection-profile.json');
  const key = humanIncludeKey(loc);
  const scope = manifestData.includeScope;
  const enabled = gitAt(loc.root, ['config', '--local', '--bool', '--get', 'extensions.worktreeConfig'], {
    optional: true,
  });
  const values = (enabled === 'true' ? ['--local', '--worktree'] : ['--local']).flatMap((s) => {
    try {
      return gitAt(loc.root, ['config', s, '--get-all', key]).split('\n');
    } catch {
      return [];
    }
  });
  const entries = gitAt(loc.root, ['config', '--file', config, '--no-includes', '--get-regexp', '.*']);
  const expected = gitAt(loc.root, [
    'config',
    '--file',
    config,
    '--get-regexp',
    '^(core\\.hookspath|ph\\.humanclone)$',
  ]);
  if (
    values.length !== 1 ||
    values[0] !== config ||
    entries !== expected ||
    expected !== `core.hookspath ${dir}\nph.humanclone true` ||
    readdirSync(dir).length !== 0
  )
    throw new Error('human clone configuration changed; manual review required');
  if (
    !['--local', '--worktree'].includes(scope) ||
    gitAt(loc.root, ['config', scope, '--get', key], { optional: true }) !== config ||
    !regularFile(config)
  )
    throw new Error('human clone configuration changed; manual review required');
  gitAt(loc.root, ['config', scope, '--unset-all', key]);
  try {
    restoreCompilerGuard(loc.root);
  } catch (error) {
    gitAt(loc.root, ['config', scope, '--add', key, config]);
    throw error;
  }
  rmSync(manifest);
  rmSync(config);
  rmdirSync(dir);
  return readProfile(loc.root);
}

/** Local hooks are workflow safeguards, not a security boundary. */
export function changeProfile(cwd, action, omitted = []) {
  const loc = profileLocation(cwd);
  const current = readProfile(loc.root, { allowUnguardedHuman: ['nohuman', 'strict', 'agent'].includes(action) });
  if (action === 'status') return current;
  if (action !== 'human' && !(current.manifest?.humanGuard === 2 && ['nohuman', 'strict', 'agent'].includes(action)))
    assertOperator();
  if (current.manifest?.humanGuard === 2) {
    if (action === 'human' && !omitted.length) return current;
    if (['nohuman', 'strict', 'agent'].includes(action) && !omitted.length)
      return restoreHumanClone(loc, current.manifest);
    throw new Error('restore strict before changing the human clone profile');
  }
  if (action === 'human') {
    requireHumanMachine();
    if (omitted.length) throw new Error('hook selection is only valid for linked');
    if (!loc.primary) throw new Error('human mode requires a standalone clone');
    if (current.mode === 'human') {
      const restored = restoreProfile(loc, current, {
        privateDir: join(loc.gitDir, 'ph-profile-hooks'),
        noHooksDir: join(loc.gitDir, 'ph-no-hooks'),
        manifestPath: join(loc.gitDir, 'ph-protection-profile.json'),
        scope: '--worktree',
      });
      if (restored.mode !== 'strict' && restored.mode !== 'agent')
        throw new Error('could not restore previous profile');
    }
    return installHumanClone(loc);
  }
  if (action === 'guarded-human') {
    if (!humanMachineAllowed()) throw new Error('this machine is not enabled for human profiles');
    if (!isIndependentHumanProfile({ ...loc, mode: 'human' }))
      throw new Error('guarded human mode requires an independent unregistered clone');
    verifyValidationHooks(loc.root, VALIDATION_HOOKS);
    action = 'human';
  }
  if (current.inheritedHuman) {
    if (!['strict', 'nohuman'].includes(action) || omitted.length)
      throw new Error('restore inherited human settings with strict first');
    enableWorktreeConfig(loc.root);
    const gate = checkManagedGate(loc);
    const hooks = gitAt(loc.root, ['config', '--worktree', '--get', 'core.hooksPath'], { optional: true });
    const mode = gitAt(loc.root, ['config', '--worktree', '--get', 'ph.protectionProfile'], { optional: true });
    try {
      setConfig(loc.root, '--worktree', 'core.hooksPath', gate);
      setConfig(loc.root, '--worktree', 'ph.protectionProfile', 'strict');
      restoreCompilerGuard(loc.root);
      return readProfile(loc.root);
    } catch (error) {
      setConfig(loc.root, '--worktree', 'core.hooksPath', hooks);
      setConfig(loc.root, '--worktree', 'ph.protectionProfile', mode);
      throw error;
    }
  }
  if (action === 'nohuman') {
    if (omitted.length) throw new Error('hook selection is only valid for linked');
    if (current.mode === 'linked') throw new Error('use strict to restore a linked-worktree profile');
    if (current.mode !== 'human') return current;
    action = 'strict';
  }
  if (!['human', 'linked', 'strict', 'agent'].includes(action)) throw new Error('unknown profile action');
  if (action === 'human' && !isIndependentHumanProfile({ ...loc, mode: 'human' })) {
    throw new Error('human mode requires an independent unregistered clone; use linked for scoped hook selection');
  }
  if (action === 'human') verifyValidationHooks(loc.root, VALIDATION_HOOKS);
  if (new Set(omitted).size !== omitted.length || omitted.some((name) => !VALIDATION_HOOKS.includes(name))) {
    throw new Error('only pre-commit and pre-push may be selected');
  }
  if (action === 'linked' && omitted.length === 0) throw new Error('select at least one validation hook');
  if (action !== 'linked' && omitted.length) throw new Error('hook selection is only valid for linked');
  const enabled = gitAt(loc.root, ['config', '--local', '--bool', '--get', 'extensions.worktreeConfig'], {
    optional: true,
  });
  if (enabled !== 'true') enableWorktreeConfig(loc.root);
  const scope = '--worktree';
  const privateDir = join(loc.gitDir, 'ph-profile-hooks');
  const noHooksDir = join(loc.gitDir, 'ph-no-hooks');
  const manifestPath = join(loc.gitDir, 'ph-protection-profile.json');

  if (current.mode === 'human' || current.mode === 'linked') {
    if (current.manifest.humanGuard !== 1) checkPrivateHooks(privateDir, current.mode, current.hooks);
    if (action === current.mode && JSON.stringify(omitted) === JSON.stringify(current.hooks)) return current;
    if (action === 'human') return current;
    if (action !== 'strict' && action !== 'agent') throw new Error('restore strict before changing opt-out');
    return restoreProfile(loc, current, { privateDir, noHooksDir, manifestPath, scope });
  }
  if (action === 'strict' || action === 'agent') {
    setConfig(loc.root, scope, 'ph.protectionProfile', action);
    return readProfile(loc.root);
  }
  const readPrevious = (key) => {
    return gitAt(loc.root, ['config', scope, '--get', key], { optional: true });
  };
  const previousHooksPath = readPrevious('core.hooksPath');
  const previousProfile = readPrevious('ph.protectionProfile');
  if (realDirectory(privateDir) || regularFile(manifestPath)) throw new Error('unowned profile files already exist');
  if (action === 'human') {
    const gate = join(loc.commonDir, 'hooks-gate');
    const effective = gitAt(loc.root, ['config', '--get', 'core.hooksPath'], { optional: true });
    if (effective !== null && !samePath(resolve(loc.root, effective), gate)) {
      throw new Error('custom hooks path requires review');
    }
    const nativeHooks = join(loc.commonDir, 'hooks');
    if (
      effective === null &&
      realDirectory(nativeHooks) &&
      readdirSync(nativeHooks).some((name) => !name.endsWith('.sample'))
    ) {
      throw new Error('custom native hooks require review');
    }
    // Future linked worktrees inherit the common configuration. Install the
    // shared gate before enabling the private operator hooks, even in a fresh
    // clone that has not run prepare yet.
    if (realDirectory(gate)) checkManagedGate(loc);
    else {
      mkdirSync(gate, { mode: 0o700 });
      for (const name of HOOK_NAMES) installHook(join(gate, name), dispatcher(name));
    }
    if (effective === null) gitAt(loc.root, ['config', '--local', 'core.hooksPath', gate]);
    return installHumanProfile(loc, {
      previousHooksPath,
      previousProfile,
      noHooksDir,
      manifestPath,
      scope,
    });
  }
  verifyValidationHooks(loc.root, omitted);
  if (loc.primary) throw new Error('linked opt-out requires a linked task worktree');
  const records = worktrees(loc.root);
  if (records.length < 2) throw new Error('linked opt-out requires a linked task worktree');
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
  const effective = gitAt(loc.root, ['config', '--get', 'core.hooksPath'], { optional: true });
  if (effective === null || !samePath(resolve(loc.root, effective), gate))
    throw new Error('custom hooks path requires review');
  for (const key of ['core.worktree', 'core.bare']) {
    const value = gitAt(loc.root, ['config', '--local', '--get', key], { optional: true });
    if ((key === 'core.worktree' && value !== null) || (key === 'core.bare' && value === 'true')) {
      throw new Error('nonstandard common Git configuration requires manual worktreeConfig migration');
    }
  }
  if (previousHooksPath !== null) throw new Error('existing worktree hooks path requires review');
  mkdirSync(privateDir, { mode: 0o700 });
  const installed = [];
  let manifestWritten = false;
  let configured = false;
  try {
    for (const name of HOOK_NAMES) {
      writeAtomic(join(privateDir, name), profileHook(name, omitted), 0o755);
      installed.push(name);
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
    setConfig(loc.root, scope, 'core.hooksPath', privateDir);
    configured = true;
    setConfig(loc.root, scope, 'ph.protectionProfile', action);
    return readProfile(loc.root);
  } catch (error) {
    if (configured) setConfig(loc.root, scope, 'core.hooksPath', previousHooksPath);
    setConfig(loc.root, scope, 'ph.protectionProfile', previousProfile);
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

// Re-evaluate topology for every hook. A standalone clone can acquire linked
// worktrees after provisioning, at which point its shared refs need the gate.
export function runHumanHook(name, args = [], cwd = process.cwd()) {
  if (!HOOK_NAMES.includes(name)) throw new Error('unknown hook');
  const profile = readProfile(cwd);
  if (!profile.inheritedHuman && (profile.mode !== 'human' || profile.manifest.humanGuard !== 1))
    throw new Error('invalid human hook profile');
  const shared = profile.inheritedHuman || !isIndependentHumanProfile(profile);
  if (!shared && (name === 'pre-commit' || name === 'pre-push')) verifyValidationHooks(profile.root, [name]);
  const runShared = (input) => {
    const gate = join(profile.commonDir, 'hooks-gate', name);
    if (!regularFile(gate) || !executableHook(gate) || readFileSync(gate, 'utf8') !== dispatcher(name))
      throw new Error('shared hook missing or changed; restore the managed gate');
    const result = spawnSync('sh', [gate, ...args], {
      cwd: profile.root,
      ...(input === undefined ? { stdio: 'inherit' } : { input, stdio: ['pipe', 'inherit', 'inherit'] }),
    });
    if (result.error) throw result.error;
    return result.status ?? 1;
  };
  if (name === 'pre-push') {
    const input = readFileSync(0, 'utf8');
    const lines = input.trimEnd().split('\n');
    if (!input.trim() || lines.some((line) => !/^\S+ [0-9a-f]{40} \S+ [0-9a-f]{40}$/i.test(line)))
      throw new Error('invalid push input');
    if (lines.some((line) => line.split(' ')[2] === 'refs/heads/main')) {
      throw new Error('human main publication requires the approved paired publisher in the agent checkout');
    }
    return shared ? runShared(input) : 0;
  }
  if (shared) return runShared();
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  try {
    const [action = 'status', ...hooks] = process.argv.slice(2);
    if (action === 'run-human-hook') {
      const [name, ...args] = hooks;
      process.exitCode = runHumanHook(name, args);
    } else if (action === 'check-hooks') {
      verifyValidationHooks(process.cwd(), hooks);
    } else {
      const result = action === 'status' ? readProfile(process.cwd()) : changeProfile(process.cwd(), action, hooks);
      console.log(JSON.stringify(result, null, 2));
    }
  } catch (error) {
    console.error('protection-profile: ' + error.message);
    process.exitCode = 1;
  }
}
