#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import { ensureOwnerRecord, readOwnerRecord, currentGitDir, currentBranch } from './lib/ownership/index.mjs';
import { samePath } from './lib/path-identity.mjs';
import {
  convergeCheckout,
  ensureTaskWorktreeContainer,
  freezeCheckout,
  freezeStatus,
  thawCheckout,
} from './lib/landing/converge.mjs';
import { readOperations, unmergedPaths } from './lib/git-operation-state.mjs';
import { acquire as acquirePhLock } from './lib/ph-lock/index.mjs';
import { assertSupportedPlatform } from './lib/platform.mjs';
import { resolvePaths } from './main-landing.mjs';

import { isEntryPoint } from './lib/entrypoint.mjs';
import { readProfile } from './lib/protection-profile.mjs';
function run(command, args, { cwd, env = process.env, timeout = 60_000 } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error(command + ' ' + args.join(' ') + ': ' + result.error.message);
  return { status: result.status ?? 1, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
}

function git(cwd, ...args) {
  const result = run('git', args, { cwd });
  if (result.status !== 0)
    throw new Error((result.stderr || result.stdout || 'git ' + args.join(' ') + ' failed').trim());
  return result.stdout.trim();
}

export function parseWorktrees(output) {
  const records = [];
  let record = null;
  for (const field of String(output).split('\0').filter(Boolean)) {
    if (field.startsWith('worktree ')) {
      if (record) records.push(record);
      record = { path: field.slice('worktree '.length), branch: null, head: null, locked: null, prunable: null };
      continue;
    }
    if (!record) throw new Error('git worktree list returned a field before its first worktree');
    if (field.startsWith('HEAD ')) record.head = field.slice(5);
    else if (field.startsWith('branch ')) record.branch = field.slice(7);
    else if (field === 'detached') record.detached = true;
    else if (field === 'bare') record.bare = true;
    else if (field === 'locked') record.locked = true;
    else if (field.startsWith('locked ')) record.locked = field.slice(7);
    else if (field === 'prunable') record.prunable = true;
    else if (field.startsWith('prunable ')) record.prunable = field.slice(9);
  }
  if (record) records.push(record);
  return records;
}

function currentWorktrees(cwd) {
  return parseWorktrees(git(cwd, 'worktree', 'list', '--porcelain', '-z'));
}

function sameExistingPath(left, right) {
  try {
    return samePath(realpathSync(left), realpathSync(right));
  } catch {
    return false;
  }
}

function mainStatus(paths) {
  // Read-only on purpose; see `mainGitState` in main-landing.mjs for why the unmerged
  // paths do not come from `git diff`.
  const status = run(
    'git',
    ['-C', paths.mainPath, '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'],
    { cwd: paths.mainPath }
  );
  if (status.status !== 0) throw new Error((status.stderr || status.stdout || 'main status failed').trim());
  let unmerged;
  try {
    unmerged = unmergedPaths(paths.mainPath);
  } catch (error) {
    throw new Error(String(error?.stderr || error?.message || 'unmerged-path check failed').trim());
  }
  return {
    dirty: status.stdout.trim().length > 0,
    operations: readOperations(paths.mainGitDir),
    unmerged,
    occupied: existsSync(paths.lockDir),
  };
}

function ensureMainReady(cwd, paths, { beforeFreeze = () => {} } = {}) {
  const records = currentWorktrees(cwd);
  const mainRecords = records.filter((record) => record.branch === 'refs/heads/main' && !record.prunable);
  const designated = records.find((record) => sameExistingPath(record.path, paths.mainPath));
  if (!designated || !mainRecords.some((record) => sameExistingPath(record.path, paths.mainPath))) {
    throw new Error('registered designated main path is not a live refs/heads/main worktree');
  }
  const status = mainStatus(paths);
  if (status.dirty || status.operations.length > 0 || status.unmerged.length > 0) {
    throw new Error(
      'designated main has Git changes or an operation in progress; preserve it and resolve that state first'
    );
  }
  if (status.occupied)
    throw new Error('designated main has an existing landing owner record; resolve it before provisioning');

  const mainSha = git(paths.mainPath, 'rev-parse', '--verify', 'refs/heads/main^{commit}');
  const checkoutHead = git(paths.mainPath, 'rev-parse', '--verify', 'HEAD^{commit}');
  const freeze = freezeStatus({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
  if (checkoutHead !== mainSha) {
    const converged = convergeCheckout({
      cwd: paths.mainPath,
      gitDir: paths.mainGitDir,
      commonDir: paths.commonDir,
      oldSha: checkoutHead,
      newSha: mainSha,
    });
    if (!converged.ok) throw new Error('main converge failed: ' + converged.reason);
    if (git(paths.mainPath, 'rev-parse', 'HEAD') !== git(paths.mainPath, 'rev-parse', 'refs/heads/main')) {
      throw new Error('main converge returned without updating the mirror');
    }
  }
  try {
    beforeFreeze({ freeze });
  } catch (error) {
    // The only expected temporary thaw is for creating the ignored task container
    // when .kilo itself does not exist. Restore the frozen mirror if setup fails.
    if (freeze === 'frozen' && freezeStatus({ cwd: paths.mainPath, gitDir: paths.mainGitDir }) !== 'frozen') {
      try {
        freezeCheckout({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
      } catch (freezeError) {
        throw new AggregateError([error, freezeError], 'task container setup and main mirror re-freeze both failed');
      }
    }
    throw error;
  }
  if (freezeStatus({ cwd: paths.mainPath, gitDir: paths.mainGitDir }) !== 'frozen') {
    freezeCheckout({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
  }
  return { mainSha, status };
}
function validateSlug(slug) {
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,47}$/.test(slug)) {
    throw new Error(
      'slug must start with a lowercase letter or digit and contain only lowercase letters, digits, dot, underscore, or hyphen (max 48 characters)'
    );
  }
  return slug;
}

function resolveBaseSha(cwd, base, mainSha) {
  if (base === 'main') return mainSha;
  if (!/^[A-Za-z0-9._/-]+$/.test(base) || base.startsWith('-')) throw new Error('base must be a Git ref name');
  return git(cwd, 'rev-parse', '--verify', '--end-of-options', base + '^{commit}');
}

function installHooks(worktreePath) {
  const script = join(import.meta.dirname, 'install-git-hooks.js');
  const result = run(process.execPath, [script], { cwd: worktreePath });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || 'hook installation failed').trim());
  return result.stdout.trim();
}

function installDependencies(worktreePath, mode) {
  if (mode === 'none') return;
  const wrapper = join(import.meta.dirname, 'ph-heavy.mjs');
  const result = run(process.execPath, [wrapper, 'task-start-deps', '--', 'npm', 'ci'], {
    cwd: worktreePath,
    timeout: 30 * 60_000,
  });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || 'npm ci failed').trim());
}

/** What identifies the designated main checkout: the clone, the checkout and its private identity marker. */
function designationOf(paths) {
  // Fail closed: without a generation identity two designations cannot be told apart.
  if (typeof paths.mainIdentity !== 'string' || paths.mainIdentity === '') {
    throw staleDesignation('the designated main has no identity marker; no task worktree was created.');
  }
  return {
    commonDir: paths.commonDir,
    mainGitDir: paths.mainGitDir,
    mainPath: paths.mainPath,
    mainIdentity: paths.mainIdentity,
  };
}

function staleDesignation(message) {
  const error = new Error(`ERR_STALE_DESIGNATION: ${message} Re-run task:start.`);
  error.code = 'ERR_STALE_DESIGNATION';
  return error;
}

function sameDesignation(left, right) {
  return (
    left.commonDir === right.commonDir &&
    left.mainGitDir === right.mainGitDir &&
    left.mainIdentity === right.mainIdentity &&
    (left.mainPath === right.mainPath || sameExistingPath(left.mainPath, right.mainPath))
  );
}

function assertDesignationUnchanged(resolveDesignation, repoRoot, expected) {
  if (!sameDesignation(designationOf(resolveDesignation(repoRoot)), expected)) {
    throw staleDesignation(
      'the designated main checkout changed while task:start held the land lock; no task worktree was created.'
    );
  }
}

// The lock handle may return after sending SIGTERM without observing keeper
// exit. Probe the single land slot with the same nonblocking keeper protocol.
// A busy or unreadable slot is inconclusive, including when another owner wins it.
async function confirmLandReleased(repoRoot) {
  try {
    const commonDir = git(repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    const lockRoot = process.env.PH_LOCK_DIR ? resolve(process.env.PH_LOCK_DIR) : join(commonDir, 'ph-locks');
    const slot = join(lockRoot, 'land-0.lock');
    const keeper = join(import.meta.dirname, 'lib', 'ph-lock', 'keeper.pl');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const probe = run('perl', [keeper, '--probe', slot], { cwd: repoRoot, timeout: 5_000 });
      if (probe.status === 0 && probe.stdout.trim() === 'STALE') return true;
      if (attempt < 2) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
  } catch {
    // An unavailable probe cannot confirm release.
  }
  return false;
}

// A failed setup may have left a real worktree behind. Only report facts that
// can be rechecked against Git's registration and the private owner record.
function partialReceipt(repoRoot, progress, host, nativeChatId) {
  const { worktreePath, branch } = progress;
  if (!worktreePath || !branch) return null;
  try {
    const stat = lstatSync(worktreePath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const path = realpathSync(worktreePath);
    const record = currentWorktrees(repoRoot).find(
      (entry) =>
        !entry.prunable && !entry.bare && entry.branch === 'refs/heads/' + branch && sameExistingPath(entry.path, path)
    );
    if (!record || currentBranch(path) !== branch) return null;
    const headSha = git(path, 'rev-parse', '--verify', 'HEAD^{commit}');
    if (record.head !== headSha) return null;
    let owner = null;
    let ownerStatus = 'unknown';
    try {
      const existing = readOwnerRecord(currentGitDir(path), { worktreePath: path, branch });
      ownerStatus = existing ? 'verified' : 'absent';
      if (existing) {
        owner = {
          id: existing.id,
          host: existing.host,
          matchesRequestedOwner:
            nativeChatId !== null && existing.host === host && existing.nativeChatId === nativeChatId,
        };
      }
    } catch {
      // An unreadable or invalid record cannot authorize a retry.
    }
    return {
      worktreePath: path,
      branch,
      baseSha: progress.created ? progress.baseSha : null,
      requestedBaseSha: progress.baseSha,
      headSha,
      ownerStatus,
      owner,
      completedStages: [...progress.completed],
      nextAction: owner?.matchesRequestedOwner ? 'retry-exact-worktree-with-same-owner' : 'preserve-for-actual-owner',
    };
  } catch {
    return null;
  }
}

export class TaskProvisionError extends Error {
  constructor(error, stage, receipt) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
    this.name = 'TaskProvisionError';
    if (error && typeof error === 'object' && 'code' in error) this.code = error.code;
    this.stage = stage;
    this.receipt = receipt;
    this.releaseError = null;
  }
}

export async function provisionTask({
  cwd = process.cwd(),
  slug = null,
  base = 'main',
  host = 'codex',
  nativeChatId = process.env.PH_NATIVE_CHAT_ID || null,
  adopt = null,
  deps = 'none',
  now = new Date(),
  install = installHooks,
  installDeps = installDependencies,
  acquireLock = acquirePhLock,
  verifyRelease = confirmLandReleased,
  resolveDesignation = resolvePaths,
} = {}) {
  assertSupportedPlatform({ commandName: 'task:start' });
  if (!['kilo', 'codex', 'copilot'].includes(host)) throw new Error('host must be kilo, codex, or copilot');
  if (!['ci', 'none'].includes(deps)) throw new Error('deps must be ci or none');
  if (adopt === null) validateSlug(slug);

  const repoRoot = realpathSync(git(cwd, 'rev-parse', '--show-toplevel'));
  if (readProfile(repoRoot).mode === 'human') {
    throw new Error('standalone human clones cannot provision agent worktrees; use the agent clone');
  }
  const lock = await acquireLock('land', {
    cwd: repoRoot,
    command: 'task:start',
    log: (line) => process.stderr.write(line + '\n'),
  });
  if (!lock?.protected) {
    await lock?.release?.();
    throw new Error('land lock is unavailable; refusing to change the main mirror or provision a task');
  }

  let result;
  let primaryFailure = null;
  const progress = {
    stage: 'preflight',
    worktreePath: null,
    branch: null,
    baseSha: null,
    created: false,
    completed: [],
  };
  try {
    // Recovery may replace the registered main checkout while this task:start
    // invocation waits for the land lane. Resolve its path only after the lock
    // is ours, so provisioning cannot continue with a stale checkout path.
    if (!existsSync(repoRoot)) {
      throw new Error(
        'task:start was started from a checkout that no longer exists (the designated main may have rotated while it waited for the land lock). Re-run task:start from a live worktree.'
      );
    }
    const paths = resolveDesignation(repoRoot);
    const designation = designationOf(paths);
    // In a bare clone, every checkout is a linked worktree, so none has its
    // git-dir equal to the common dir. Anchor new task worktrees to the
    // registered main mirror instead of nesting them under the caller.
    const worktreeRoot = realpathSync(paths.mainPath);
    const { mainSha } = ensureMainReady(repoRoot, paths, {
      beforeFreeze: ({ freeze }) => {
        if (adopt !== null) return;
        const kiloRoot = join(worktreeRoot, '.kilo');
        if (!existsSync(kiloRoot) && freeze === 'frozen' && sameExistingPath(worktreeRoot, paths.mainPath)) {
          // The root directory itself is frozen; temporarily thaw it so the ignored .kilo parent can be created.
          thawCheckout({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
        }
        ensureTaskWorktreeContainer(worktreeRoot);
      },
    });
    // ensureMainReady and the container setup above run git; confirm the designation is still the one we resolved before creating anything.
    assertDesignationUnchanged(resolveDesignation, repoRoot, designation);
    const baseSha = resolveBaseSha(repoRoot, base, mainSha);
    progress.baseSha = baseSha;
    const records = currentWorktrees(repoRoot);
    let worktreePath;
    let branch;
    let created = false;
    if (adopt !== null) {
      if (slug !== null) throw new Error('use either a slug or --adopt <path>, not both');
      if (!isAbsolute(adopt)) adopt = resolve(repoRoot, adopt);
      const requestedPath = isAbsolute(adopt) ? adopt : resolve(repoRoot, adopt);
      if (!existsSync(requestedPath)) throw new Error('--adopt path is not a live worktree in this Git repository');
      worktreePath = realpathSync(requestedPath);
      const record = records.find((entry) => sameExistingPath(entry.path, worktreePath));
      if (!record || record.prunable || record.bare)
        throw new Error('--adopt path is not a live worktree in this Git repository');
      if (!record.branch || record.branch === 'refs/heads/main')
        throw new Error('--adopt requires a non-main branch worktree');
      branch = record.branch.slice('refs/heads/'.length);
      Object.assign(progress, { stage: 'worktree', worktreePath, branch });
    } else {
      const date = now.toISOString().slice(0, 10).replace(/-/g, '');
      branch = 'task/' + slug + '-' + date;
      const parent = join(worktreeRoot, '.kilo', 'worktrees');
      worktreePath = join(parent, slug);
      Object.assign(progress, { stage: 'worktree', worktreePath, branch });
      if (existsSync(worktreePath)) {
        const metadata = lstatSync(worktreePath);
        if (!metadata.isDirectory() || metadata.isSymbolicLink())
          throw new Error('task worktree path exists and is not a real directory');
        const record = records.find((entry) => sameExistingPath(entry.path, worktreePath));
        const expectedPrefix = 'refs/heads/task/' + slug + '-';
        if (
          !record ||
          record.prunable ||
          !record.branch?.startsWith(expectedPrefix) ||
          !/^[0-9]{8}$/.test(record.branch.slice(expectedPrefix.length))
        ) {
          throw new Error('task path already exists but is not a registered task worktree for this slug');
        }
        branch = record.branch.slice('refs/heads/'.length);
        progress.branch = branch;
      } else {
        const createdWorktree = run('git', ['worktree', 'add', '-b', branch, worktreePath, baseSha], {
          cwd: repoRoot,
        });
        if (createdWorktree.status !== 0)
          throw new Error((createdWorktree.stderr || createdWorktree.stdout || 'git worktree add failed').trim());
        created = true;
        progress.created = true;
      }
    }

    const canonicalWorktree = realpathSync(worktreePath);
    const worktreeBranch = currentBranch(canonicalWorktree);
    if (worktreeBranch !== branch) throw new Error('worktree branch changed during provisioning');
    progress.completed.push('worktree');
    progress.stage = 'owner';
    const worktreeGitDir = currentGitDir(canonicalWorktree);
    if (!created) {
      const existingOwner = readOwnerRecord(worktreeGitDir, { worktreePath: canonicalWorktree, branch });
      if (!existingOwner && adopt === null) {
        throw new Error('existing task worktree has no verified owner record; preserve it for explicit recovery');
      }
      if (existingOwner && (!nativeChatId || !existingOwner.nativeChatId)) {
        throw new Error('existing task worktree has no verifiable chat identity; preserve it for its actual owner');
      }
    }
    const owner = ensureOwnerRecord({
      worktreePath: canonicalWorktree,
      gitDir: worktreeGitDir,
      branch: worktreeBranch,
      host,
      nativeChatId,
      now,
    });
    if (owner.host !== host || owner.nativeChatId !== nativeChatId)
      throw new Error('owner record does not match the requested chat');
    progress.completed.push('owner');
    progress.stage = 'hooks';
    const hookOutput = install(canonicalWorktree);
    progress.completed.push('hooks');
    result = {
      ok: true,
      worktreePath: canonicalWorktree,
      branch: worktreeBranch,
      baseSha: created ? baseSha : git(canonicalWorktree, 'rev-parse', 'HEAD'),
      ownerId: owner.id,
      host: owner.host,
      created,
      adopted: adopt !== null,
      dependencies: deps,
      hookOutput,
    };
    progress.stage = 'lock-release';
  } catch (error) {
    primaryFailure = new TaskProvisionError(
      error,
      progress.stage,
      partialReceipt(repoRoot, progress, host, nativeChatId)
    );
    throw primaryFailure;
  } finally {
    try {
      await lock.release();
      if (!(await verifyRelease(repoRoot))) throw new Error('land lock release could not be confirmed');
    } catch (error) {
      const failure =
        primaryFailure ??
        new TaskProvisionError(error, 'lock-release', partialReceipt(repoRoot, progress, host, nativeChatId));
      if (failure.receipt) failure.receipt.nextAction = 'preserve-until-land-lock-is-verified';
      if (primaryFailure) {
        failure.releaseError = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      } else {
        throw failure;
      }
    }
  }
  progress.completed.push('lock-released');
  progress.stage = 'dependencies';
  // npm ci can take a long time; keep it outside the landing lane.
  try {
    installDeps(result.worktreePath, deps);
  } catch (error) {
    throw new TaskProvisionError(error, progress.stage, partialReceipt(repoRoot, progress, host, nativeChatId));
  }
  return result;
}

export function parseArgs(argv) {
  const options = { slug: null, base: 'main', host: 'codex', adopt: null, deps: 'none', json: false, chat: null };
  const args = [...argv];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const take = (name) => {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error(name + ' needs a value');
      return value;
    };
    if (arg === '--help' || arg === '-h') return { ...options, help: true };
    if (arg === '--json') options.json = true;
    else if (arg === '--base') options.base = take(arg);
    else if (arg === '--host') options.host = take(arg);
    else if (arg === '--adopt') options.adopt = take(arg);
    else if (arg === '--deps') options.deps = take(arg);
    else if (arg === '--chat') options.chat = take(arg);
    else if (arg.startsWith('--')) throw new Error('unknown option: ' + arg);
    else if (options.slug === null) options.slug = arg;
    else throw new Error('unexpected argument: ' + arg);
  }
  if (options.adopt && options.slug) throw new Error('use either a slug or --adopt <path>, not both');
  if (!options.adopt && !options.slug) throw new Error('provide a slug or --adopt <path>');
  if (options.chat !== null) options.nativeChatId = options.chat;
  return options;
}

const USAGE = [
  'Usage: npm run task:start -- <slug> [--base main] [--host kilo|codex|copilot] [--deps ci|none] [--chat <native-id>] [--json]',
  '       npm run task:start -- --adopt <registered-worktree-path> [--host kilo|codex|copilot] [--deps ci|none] [--chat <native-id>] [--json]',
  '',
  'Creates or adopts a task worktree from the verified designated main SHA, installs shared Git hooks, and writes its owner record. Dependencies are not installed unless --deps ci is selected. PH_NATIVE_CHAT_ID or --chat may supply a validated host-native ID; IDs are never guessed.',
  '',
].join('\n');

export async function main(argv = process.argv.slice(2), { provision = provisionTask } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write('task:start: ' + (error instanceof Error ? error.message : String(error)) + '\n' + USAGE);
    return 2;
  }
  try {
    const result = await provision({
      ...options,
      nativeChatId: options.nativeChatId ?? process.env.PH_NATIVE_CHAT_ID ?? null,
    });
    if (options.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    else {
      process.stdout.write('PH_WORKTREE=' + result.worktreePath + '\n');
      process.stdout.write('Branch=' + result.branch + '\nBase=' + result.baseSha + '\nOwner=' + result.ownerId + '\n');
      if (result.created) process.stdout.write('Created task worktree.\n');
      else if (result.adopted) process.stdout.write('Adopted registered worktree.\n');
      else process.stdout.write('Reused existing task worktree.\n');
      if (result.hookOutput) process.stdout.write(result.hookOutput + '\n');
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.json) {
      const failure = {
        ok: false,
        error: message.slice(0, 500),
        stage: error instanceof TaskProvisionError ? error.stage : null,
        receipt: error instanceof TaskProvisionError ? error.receipt : null,
        ...(error instanceof TaskProvisionError && error.releaseError ? { releaseError: error.releaseError } : {}),
      };
      process.stdout.write(JSON.stringify(failure, null, 2) + '\n');
    } else if (error instanceof TaskProvisionError && error.receipt) {
      process.stderr.write(
        'task:start: preserved worktree ' + error.receipt.worktreePath + ' (' + error.receipt.nextAction + ')\n'
      );
    }
    if (!options.json && error instanceof TaskProvisionError && error.releaseError) {
      process.stderr.write('task:start: land lock release: ' + error.releaseError + '\n');
    }
    process.stderr.write('task:start: ' + message + '\n');
    return 1;
  }
}
if (isEntryPoint(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  });
}
