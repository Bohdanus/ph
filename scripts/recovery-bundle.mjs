#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { isEntryPoint } from './lib/entrypoint.mjs';
import { readOperations } from './lib/git-operation-state.mjs';
import { assertSupportedPlatform } from './lib/platform.mjs';
import { publicationGraphEnv } from './lib/publication-git-graph.mjs';
import { assertNativeWslAdopt, assertNativeWslCaller } from './lib/wsl-task-fleet.mjs';

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const routing =
  /^GIT_(DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|QUARANTINE_PATH|SHALLOW_FILE|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/i;

function absent(path) {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    throw error;
  }
}

function inside(path, parent) {
  const sub = relative(parent, path);
  return sub === '' || (!sub.startsWith('../') && sub !== '..' && !isAbsolute(sub));
}

function nativeAbsolute(path, wslOptions) {
  if (!isAbsolute(path ?? '') || resolve(path) !== path) throw new Error('An absolute normalized path is required');
  assertNativeWslAdopt('/', path, wslOptions);
  return realpathSync(path);
}

function context({ branch, base, candidate, tree, scratch }, { env, run, wslOptions }) {
  assertSupportedPlatform({ env });
  if (Object.keys(env).some((key) => routing.test(key))) throw new Error('Recovery bundle requires clean Git routing');
  if (![base, candidate, tree].every((sha) => oid.test(sha ?? '') && sha.length === base.length))
    throw new Error('Full reviewed base, commit and tree pins are required');
  if (!branch || branch.toLowerCase() === 'main' || branch.startsWith('-'))
    throw new Error('A named non-main branch is required');
  const parent = nativeAbsolute(scratch, wslOptions);
  // Only local bundle/verification-repository transport. No lookup of missing
  // objects from a promisor remote and no inherited credential/config routing.
  const cleanEnv = publicationGraphEnv({
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: 'file',
    LC_ALL: 'C',
  });
  const runGit = (cwd, step, args, input) => {
    const result = run(
      'git',
      ['--no-optional-locks', '-c', 'core.commitGraph=false', '-c', 'maintenance.auto=false', ...args],
      { cwd, env: cleanEnv, input, encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }
    );
    if (result.status !== 0) throw new Error('Recovery bundle: ' + step + ' failed');
    return result.stdout.replace(/\n$/, '');
  };
  const git = (cwd, step, ...args) => runGit(cwd, step, args);
  const ref = 'refs/heads/' + branch;
  return { git, runGit, ref, parent, base, candidate, tree };
}

function checkCandidate(ctx, cwd, ref) {
  const { git, base, candidate, tree } = ctx;
  if (
    git(cwd, 'candidate commit', 'rev-parse', '--verify', ref + '^{commit}') !== candidate ||
    git(cwd, 'candidate tree', 'rev-parse', '--verify', ref + '^{tree}') !== tree
  )
    throw new Error('Recovery bundle: candidate does not match the reviewed commit and tree');
  if (git(cwd, 'shallow state', 'rev-parse', '--is-shallow-repository') !== 'false')
    throw new Error('Recovery bundle requires complete history');
  git(cwd, 'reviewed ancestry', 'merge-base', '--is-ancestor', base, candidate);
}

function checkBundle(ctx, cwd, bundle) {
  if (ctx.git(cwd, 'bundle refs', 'bundle', 'list-heads', bundle) !== ctx.candidate + ' ' + ctx.ref)
    throw new Error('Recovery bundle: expected exactly the reviewed candidate ref');
}

function fetchCandidate(ctx, cwd, source) {
  ctx.git(
    cwd,
    'candidate fetch',
    'fetch',
    '--no-tags',
    '--no-recurse-submodules',
    '--no-write-fetch-head',
    '--',
    source,
    ctx.ref + ':' + ctx.ref
  );
  checkCandidate(ctx, cwd, ctx.ref);
}

export function exportRecoveryBundle(options, { env = process.env, run = spawnSync, wslOptions } = {}) {
  const ctx = context(options, { env, run, wslOptions });
  const source = nativeAbsolute(options.source, wslOptions);
  assertNativeWslCaller(source, { ...wslOptions, env });
  const { git, ref, parent } = ctx;
  git(parent, 'branch validation', 'check-ref-format', ref);
  if (git(source, 'source root', 'rev-parse', '--show-toplevel') !== source)
    throw new Error('Recovery bundle requires the selected source checkout root');
  const common = nativeAbsolute(
    git(source, 'source common directory', 'rev-parse', '--path-format=absolute', '--git-common-dir'),
    wslOptions
  );
  if (inside(parent, source) || inside(parent, dirname(common)))
    throw new Error('Recovery scratch must be outside the old checkout and its Git directory');
  checkCandidate(ctx, source, ref);
  const dir = mkdtempSync(join(parent, 'ph-recovery-bundle-'));
  const bundle = join(dir, 'candidate.bundle');
  // No exclusions or revision range: this is a portable complete-history
  // bundle, not a local clone, remote push or backup of uncommitted changes.
  git(source, 'bundle creation', 'bundle', 'create', bundle, ref);
  checkBundle(ctx, source, bundle);
  return { bundle, branch: options.branch, base: ctx.base, candidate: ctx.candidate, tree: ctx.tree };
}

function assertFreshTarget(ctx, root, { originDigest, mirrorDigest }, wslOptions, env) {
  const { git, base } = ctx;
  const gitDir = join(root, '.git');
  assertNativeWslCaller(root, { ...wslOptions, env });
  assertNativeWslAdopt('/', join(gitDir, 'objects'), wslOptions);
  if (
    realpathSync(gitDir) !== gitDir ||
    git(root, 'target root', 'rev-parse', '--show-toplevel') !== root ||
    git(root, 'target Git directory', 'rev-parse', '--absolute-git-dir') !== gitDir ||
    git(root, 'target common directory', 'rev-parse', '--path-format=absolute', '--git-common-dir') !== gitDir ||
    realpathSync(join(gitDir, 'objects')) !== join(gitDir, 'objects') ||
    !absent(join(gitDir, 'objects', 'info', 'alternates')) ||
    git(root, 'target shallow state', 'rev-parse', '--is-shallow-repository') !== 'false' ||
    git(root, 'target main checkout', 'symbolic-ref', 'HEAD') !== 'refs/heads/main' ||
    git(root, 'target local main', 'rev-parse', '--verify', 'HEAD^{commit}') !== base ||
    git(root, 'target origin main', 'rev-parse', '--verify', 'refs/remotes/origin/main^{commit}') !== base ||
    git(root, 'target branches', 'for-each-ref', '--format=%(refname)', 'refs/heads') !== 'refs/heads/main' ||
    readOperations(gitDir).length !== 0 ||
    git(root, 'target status', 'status', '--porcelain=v1', '--untracked-files=all') !== '' ||
    !absent(join(gitDir, 'worktrees'))
  )
    throw new Error('Recovery bundle requires a fresh independent clean canonical main clone');
  if (![originDigest, mirrorDigest].every((hash) => /^[0-9a-f]{64}$/.test(hash ?? '')) || originDigest === mirrorDigest)
    throw new Error('Distinct approved endpoint digests are required');
  for (const [remote, expected] of [
    ['origin', originDigest],
    ['mirror', mirrorDigest],
  ]) {
    const read = git(root, remote + ' endpoint', 'remote', 'get-url', '--all', remote);
    const write = git(root, remote + ' push endpoint', 'remote', 'get-url', '--push', '--all', remote);
    if (!read || /[\0\r\n]/.test(read) || read !== write || digest(read) !== expected)
      throw new Error('Recovery bundle: approved ' + remote + ' endpoint changed');
  }
}

export function importRecoveryBundle(
  options,
  { env = process.env, run = spawnSync, wslOptions, removeVerifier = rmSync } = {}
) {
  const ctx = context(options, { env, run, wslOptions });
  const root = nativeAbsolute(options.target, wslOptions);
  const bundle = nativeAbsolute(options.bundle, wslOptions);
  if (!lstatSync(bundle).isFile()) throw new Error('Recovery bundle must be a regular local file');
  const { git, ref, parent, base, candidate, tree } = ctx;
  if (inside(parent, root) || inside(bundle, root))
    throw new Error('Recovery bundle and verification scratch must be outside the new checkout');
  git(parent, 'branch validation', 'check-ref-format', ref);
  assertFreshTarget(ctx, root, options, wslOptions, env);
  // An empty verification repo cannot accidentally satisfy an incremental
  // bundle's prerequisites using objects from canonical main.
  const verify = mkdtempSync(join(parent, 'ph-recovery-verify-'));
  git(
    verify,
    'verification repository',
    'init',
    '--bare',
    '--template=',
    '--object-format=' + (candidate.length === 40 ? 'sha1' : 'sha256')
  );
  checkBundle(ctx, verify, bundle);
  git(verify, 'self-contained bundle verification', 'bundle', 'verify', bundle);
  fetchCandidate(ctx, verify, bundle);
  git(verify, 'complete object verification', 'fsck', '--full', '--no-reflogs', '--no-dangling', candidate);
  assertFreshTarget(ctx, root, options, wslOptions, env);
  // Transfer objects without a destination ref, tags, or FETCH_HEAD. Recheck
  // custody after the transfer and create the branch only if still absent.
  git(
    root,
    'candidate object transfer',
    'fetch',
    '--no-tags',
    '--no-recurse-submodules',
    '--no-write-fetch-head',
    '--refmap=',
    '--',
    verify,
    ref
  );
  checkCandidate(ctx, root, candidate);
  assertFreshTarget(ctx, root, options, wslOptions, env);
  try {
    ctx.runGit(
      root,
      'create absent reviewed branch at unchanged base',
      ['update-ref', '--no-deref', '--stdin'],
      `verify refs/heads/main ${base}\nverify refs/remotes/origin/main ${base}\ncreate ${ref} ${candidate}\n`
    );
  } catch (error) {
    // A timeout or lost result can occur after Git committed. Never tell the caller it is safe to retry.
    throw new Error(
      'Recovery bundle: create absent reviewed branch outcome unknown; inspect target ref and base before retry',
      {
        cause: error,
      }
    );
  }
  let cleanupPending;
  try {
    removeVerifier(verify, { recursive: true, force: true });
  } catch {
    // The branch exists. Preserve that receipt even if the private verifier could not be removed.
    cleanupPending = { path: verify, message: 'Verifier cleanup failed' };
  }
  return {
    target: root,
    branch: options.branch,
    base,
    candidate,
    tree,
    endpointDigests: { origin: options.originDigest, mirror: options.mirrorDigest },
    ...(cleanupPending ? { cleanupPending } : {}),
  };
}

export function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  const { values } = parseArgs({
    args,
    options: {
      branch: { type: 'string' },
      base: { type: 'string' },
      candidate: { type: 'string' },
      tree: { type: 'string' },
      scratch: { type: 'string' },
      source: { type: 'string' },
      target: { type: 'string' },
      bundle: { type: 'string' },
      'origin-digest': { type: 'string' },
      'mirror-digest': { type: 'string' },
      'confirm-paid-actor': { type: 'boolean' },
    },
  });
  if (!values['confirm-paid-actor']) throw new Error('Recovery bundle requires a confirmed paid actor');
  const options = { ...values, originDigest: values['origin-digest'], mirrorDigest: values['mirror-digest'] };
  const result =
    command === 'export' ? exportRecoveryBundle(options) : command === 'import' ? importRecoveryBundle(options) : null;
  if (!result) throw new Error('Use recovery-bundle export or import');
  console.log(JSON.stringify(result));
}

if (isEntryPoint(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
