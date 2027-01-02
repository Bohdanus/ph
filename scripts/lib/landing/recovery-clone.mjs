import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { publicationGraphEnv } from '../publication-git-graph.mjs';

const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const digest = (endpoint) => createHash('sha256').update(endpoint).digest('hex');

function approvedEndpoint(endpoint) {
  if (
    typeof endpoint !== 'string' ||
    !endpoint ||
    endpoint.length > 2048 ||
    /[\u0000-\u001f\u007f]/.test(endpoint) ||
    endpoint.startsWith('-')
  ) {
    return false;
  }
  if (path.isAbsolute(endpoint)) return true;
  if (/\s/.test(endpoint)) return false;
  if (/^[\w.-]+@[\w.-]+:[\w.~/+-]+$/.test(endpoint)) return true;
  try {
    const url = new URL(endpoint);
    return (
      (url.protocol === 'https:' || url.protocol === 'ssh:') &&
      Boolean(url.hostname) &&
      !url.password &&
      (url.protocol !== 'https:' || !url.username) &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

function isolatedGitEnv(unusedConfig) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  return publicationGraphEnv({
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: unusedConfig,
    GIT_TERMINAL_PROMPT: '0',
  });
}

/**
 * Prepare an independent clone from caller-approved endpoints and immutable review pins.
 * The caller supplies a new target under native scratch and a published branch on one
 * of the two approved remotes. Failure preserves the new directory for inspection.
 */
export function prepareRecoveryClone({
  origin,
  mirror,
  candidateRemote = 'origin',
  branch,
  candidate,
  tree,
  base,
  target,
}) {
  if (!approvedEndpoint(origin) || !approvedEndpoint(mirror) || origin === mirror)
    throw new Error('Two distinct approved Git endpoints are required');
  if (candidateRemote !== 'origin' && candidateRemote !== 'mirror')
    throw new Error('Candidate remote must be origin or mirror');
  if (!branch || typeof branch !== 'string' || branch.length > 255 || /^(-|main$)/i.test(branch))
    throw new Error('A named non-main candidate branch is required');
  if (![candidate, tree, base].every((oid) => typeof oid === 'string' && oidPattern.test(oid)))
    throw new Error('Full candidate, tree and base object IDs are required');
  if (typeof target !== 'string' || !path.isAbsolute(target) || path.normalize(target) !== target)
    throw new Error('Recovery target must be an absolute normalized path under native scratch');

  const parent = realpathSync(path.dirname(target));
  const clone = path.join(parent, path.basename(target));
  const gitDir = path.join(clone, '.git');
  const env = isolatedGitEnv(path.join(gitDir, 'unused-global-config'));
  const git = (step, args, cwd = clone) => {
    const result = spawnSync('git', ['-c', 'http.followRedirects=false', ...args], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Git diagnostics can contain endpoint details or credential helper output.
    if (result.status !== 0) throw new Error(`Recovery clone: ${step} failed`);
    return result.stdout.trim();
  };

  const sourceRef = `refs/heads/${branch}`;
  mkdirSync(clone, { mode: 0o700 });
  git('candidate branch validation', ['check-ref-format', sourceRef], clone);
  git(
    'canonical clone',
    ['clone', '--no-local', '--no-checkout', '--single-branch', '--branch', 'main', '--template=', '--', origin, clone],
    parent
  );

  const objects = path.join(gitDir, 'objects');
  for (const [label, option, expected] of [
    ['worktree', '--show-toplevel', clone],
    ['private Git directory', '--git-dir', gitDir],
    ['common Git directory', '--git-common-dir', gitDir],
  ]) {
    if (realpathSync(git(label, ['rev-parse', '--path-format=absolute', option])) !== expected)
      throw new Error(`Recovery clone: unexpected ${label}`);
  }
  if (realpathSync(objects) !== objects || existsSync(path.join(objects, 'info', 'alternates')))
    throw new Error('Recovery clone: object store is not independent');
  if (git('main branch', ['symbolic-ref', 'HEAD']) !== 'refs/heads/main')
    throw new Error('Recovery clone: unexpected checked-out branch');
  if (git('canonical base', ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}']) !== base)
    throw new Error('Recovery clone: canonical main differs from the reviewed base');

  git('mirror registration', ['remote', 'add', '--', 'mirror', mirror]);
  for (const [remote, expected] of [
    ['origin', origin],
    ['mirror', mirror],
  ]) {
    const read = git(`${remote} fetch endpoint`, ['remote', 'get-url', '--all', remote]);
    const write = git(`${remote} push endpoint`, ['remote', 'get-url', '--push', '--all', remote]);
    if (read !== expected || write !== expected) throw new Error(`Recovery clone: ${remote} endpoint changed`);
  }

  const importedRef = 'refs/recovery/reviewed-candidate';
  git('candidate fetch', [
    'fetch',
    '--no-tags',
    '--no-recurse-submodules',
    '--no-write-fetch-head',
    '--',
    candidateRemote,
    `${sourceRef}:${importedRef}`,
  ]);
  if (git('candidate commit', ['rev-parse', '--verify', importedRef]) !== candidate)
    throw new Error('Recovery clone: candidate branch differs from the reviewed commit');
  if (git('candidate tree', ['rev-parse', '--verify', `${importedRef}^{tree}`]) !== tree)
    throw new Error('Recovery clone: candidate tree differs from the reviewed tree');
  git('reviewed base ancestry', ['merge-base', '--is-ancestor', base, candidate]);
  git('candidate branch registration', ['branch', '--', branch, candidate]);
  git('canonical checkout', ['reset', '--hard', base]);

  return {
    path: clone,
    gitDir,
    branch,
    candidate,
    tree,
    base,
    candidateRemote,
    endpointDigests: { origin: digest(origin), mirror: digest(mirror) },
  };
}
