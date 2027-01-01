#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';

import { isEntryPoint } from './lib/entrypoint.mjs';
import { FULL_SHA } from './lib/landing/attempt-fence.mjs';
import { isNativeChatId } from './lib/native-chat-id.mjs';
import { readOwnerRecord } from './lib/ownership/index.mjs';
import { pinnedGit } from './lib/pinned-git-transport.mjs';
import { assertSupportedPlatform } from './lib/platform.mjs';
import { publicationGraphEnv } from './lib/publication-git-graph.mjs';
import { assertNativeWslAdopt, assertNativeWslCaller } from './lib/wsl-task-fleet.mjs';
import { readOperations } from './lib/git-operation-state.mjs';

const DIGEST = /^[0-9a-f]{64}$/;
const NOT_INDEPENDENT = 'Recovery landing requires an independent, registered main clone';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const routing =
  /^(GIT_(DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|QUARANTINE_PATH|SHALLOW_FILE|REPLACE_REF_BASE|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)|PH_LAND_HELD|PH_LANDING_TOKEN|ALLOW_MAIN_COMMIT)$/i;

function absent(path) {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    throw error;
  }
}

/**
 * A paid caller has prepared a fresh native clone from approved endpoints and
 * adopted the original reviewed branch with task:start. This is a handoff,
 * not a second landing authority, publisher, or old-clone repair facility.
 */
export function verifyRecoveryLanding(options, { cwd, env }) {
  assertSupportedPlatform();
  for (const key of Object.keys(env)) {
    if (routing.test(key)) throw new Error('Recovery landing requires a clean repository-routing environment');
  }
  if (![options.mainSha, options.incomingSha, options.treeSha].every((sha) => FULL_SHA.test(sha ?? '')))
    throw new Error('Full reviewed base, incoming and tree pins are required');
  if (!/^PEWORK-[0-9]+$/.test(options.ticket ?? '') || !isNativeChatId(options.chat))
    throw new Error('The original ticket and native chat are required');
  if (!options.branch || options.branch === 'main' || options.branch.startsWith('-'))
    throw new Error('The original non-main branch is required');
  if (
    ![options.originDigest, options.mirrorDigest].every((digest) => DIGEST.test(digest ?? '')) ||
    options.originDigest === options.mirrorDigest
  )
    throw new Error('Distinct approved origin and mirror endpoint digests are required');
  if (!isAbsolute(options.sourceWorktree ?? '')) throw new Error('Absolute adopted source path is required');
  if (options.ordinary) {
    if (env.PH_LANDING_REQUIRE_FENCE === '1') throw new Error('This runtime requires the managed landing fence');
  } else if (!isAbsolute(env.PH_LANDING_FENCE_ADAPTER ?? '')) {
    throw new Error('An absolute approved landing authority path is required for ticketed recovery');
  }
  assertNativeWslCaller(cwd, { env });
  assertNativeWslAdopt(cwd, options.sourceWorktree);
  const root = realpathSync(cwd);
  const gitDir = join(root, '.git');
  // A linked worktree's .git is a file: refuse here, before anything looks beneath it.
  if (!lstatSync(gitDir).isDirectory()) throw new Error(NOT_INDEPENDENT);
  const source = realpathSync(options.sourceWorktree);
  assertNativeWslCaller(source, { env });
  assertNativeWslAdopt(root, join(gitDir, 'objects'));
  assertNativeWslAdopt(root, tmpdir());
  const graphEnv = publicationGraphEnv({ ...env, GIT_TERMINAL_PROMPT: '0' });
  const git = (where, label, ...args) => {
    const result = spawnSync('git', ['--no-optional-locks', '-c', 'http.followRedirects=false', ...args], {
      cwd: where,
      env: graphEnv,
      timeout: 60_000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.status !== 0) throw new Error('Recovery landing: ' + label + ' failed');
    return result.stdout.replace(/\n$/, '');
  };
  if (
    git(root, 'main root', 'rev-parse', '--show-toplevel') !== root ||
    git(root, 'private Git directory', 'rev-parse', '--absolute-git-dir') !== gitDir ||
    git(root, 'common Git directory', 'rev-parse', '--path-format=absolute', '--git-common-dir') !== gitDir ||
    git(root, 'main designation', 'config', '--local', '--get', 'ph.mainWorktreePath') !== root ||
    git(root, 'Git directory designation', 'config', '--local', '--get', 'ph.mainWorktreeGitDir') !== gitDir ||
    realpathSync(join(gitDir, 'objects')) !== join(gitDir, 'objects') ||
    !absent(join(gitDir, 'objects', 'info', 'alternates')) ||
    git(root, 'shallow state', 'rev-parse', '--is-shallow-repository') !== 'false'
  )
    throw new Error(NOT_INDEPENDENT);

  if (
    git(root, 'main checkout', 'symbolic-ref', 'HEAD') !== 'refs/heads/main' ||
    git(root, 'local base', 'rev-parse', '--verify', 'HEAD^{commit}') !== options.mainSha
  )
    throw new Error('Recovery landing: local main differs from the reviewed base');
  git(root, 'branch validation', 'check-ref-format', 'refs/heads/' + options.branch);
  const sourceGitDir = git(source, 'source Git directory', 'rev-parse', '--absolute-git-dir');
  if (
    git(source, 'source root', 'rev-parse', '--show-toplevel') !== source ||
    git(source, 'source common directory', 'rev-parse', '--path-format=absolute', '--git-common-dir') !== gitDir ||
    dirname(sourceGitDir) !== join(gitDir, 'worktrees') ||
    git(source, 'source branch', 'symbolic-ref', 'HEAD') !== 'refs/heads/' + options.branch ||
    git(source, 'source HEAD', 'rev-parse', '--verify', 'HEAD^{commit}') !== options.incomingSha ||
    git(source, 'source tree', 'rev-parse', '--verify', 'HEAD^{tree}') !== options.treeSha
  )
    throw new Error('Recovery landing: adopted source does not match the reviewed branch, commit and tree');
  const owner = readOwnerRecord(sourceGitDir, { worktreePath: source, branch: options.branch });
  if (!owner || owner.nativeChatId !== options.chat)
    throw new Error('Recovery landing: source owner does not match the original native chat');
  if (
    readOperations(sourceGitDir).length > 0 ||
    git(source, 'source status', 'status', '--porcelain=v1', '--untracked-files=all') !== ''
  )
    throw new Error('Recovery landing: preserve unfinished work in the adopted source');
  git(root, 'reviewed ancestry', 'merge-base', '--is-ancestor', options.mainSha, options.incomingSha);

  // The trusted fresh clone is single-writer. Pin each exact configured
  // endpoint and use the approved origin's live main as the review base.
  let originEndpoint;
  for (const [remote, expected] of [
    ['origin', options.originDigest],
    ['mirror', options.mirrorDigest],
  ]) {
    const fetch = git(root, remote + ' fetch endpoint', 'remote', 'get-url', '--all', remote);
    const push = git(root, remote + ' push endpoint', 'remote', 'get-url', '--push', '--all', remote);
    if (!fetch || /[\0\r\n]/.test(fetch) || fetch !== push || sha256(fetch) !== expected)
      throw new Error('Recovery landing: approved ' + remote + ' endpoint changed');
    if (remote === 'origin') originEndpoint = fetch;
  }
  let main;
  try {
    main = pinnedGit(['ls-remote', '--exit-code', '--', originEndpoint, 'refs/heads/main'], {
      cwd: root,
      env: graphEnv,
      strictRead: true,
    });
  } catch {
    throw new Error('Recovery landing: live canonical main read failed');
  }
  if (main !== options.mainSha + '\trefs/heads/main')
    throw new Error('Recovery landing: canonical main moved; synchronize and re-review before landing');
  return { root, graphEnv };
}

export function main(argv = process.argv.slice(2), { cwd = process.cwd(), env = process.env } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'main-sha': { type: 'string' },
      'incoming-sha': { type: 'string' },
      'tree-sha': { type: 'string' },
      branch: { type: 'string' },
      chat: { type: 'string' },
      ticket: { type: 'string' },
      'source-worktree': { type: 'string' },
      'origin-digest': { type: 'string' },
      'mirror-digest': { type: 'string' },
      'confirm-paid-actor': { type: 'boolean' },
      'confirm-ordinary-recovery': { type: 'boolean' },
    },
  });
  if (!values['confirm-paid-actor']) throw new Error('Recovery landing requires a confirmed paid actor');
  const pins = {
    mainSha: values['main-sha'],
    incomingSha: values['incoming-sha'],
    treeSha: values['tree-sha'],
    branch: values.branch,
    chat: values.chat,
    ticket: values.ticket,
    sourceWorktree: values['source-worktree'],
    originDigest: values['origin-digest'],
    mirrorDigest: values['mirror-digest'],
    ordinary: values['confirm-ordinary-recovery'] === true,
  };
  const { root, graphEnv } = verifyRecoveryLanding(pins, { cwd, env });
  // Reuse the ordinary supervisor, CAS, guarded reference-transaction hook,
  // postflight, with a ticket fence when managed. Ordinary recovery is the
  // pre-existing non-ticketed CAS path, selected explicitly by the current
  // paid owner after verifying the King claim/review and publisher handoff.
  // Never downgrade in response to a failed authority read or CAS.
  if (pins.ordinary) {
    console.log(
      '[recovery-land] ordinary protected CAS; caller confirmed current King claim/review for ' + pins.ticket
    );
  }
  const result = spawnSync(
    process.execPath,
    [
      join(import.meta.dirname, 'main-landing.mjs'),
      'land',
      '--main-sha',
      pins.mainSha,
      '--incoming-sha',
      pins.incomingSha,
      '--tree-sha',
      pins.treeSha,
      '--branch',
      pins.branch,
      '--chat',
      pins.chat,
      ...(pins.ordinary ? [] : ['--ticket', pins.ticket]),
    ],
    {
      cwd: root,
      env: { ...graphEnv, PH_LANDING_MODE: 'cas', ...(pins.ordinary ? {} : { PH_LANDING_REQUIRE_FENCE: '1' }) },
      stdio: 'inherit',
    }
  );
  if (result.error || result.status === null)
    throw new Error('Recovery landing outcome unknown; inspect the preserved clone before retrying');
  return result.status;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
