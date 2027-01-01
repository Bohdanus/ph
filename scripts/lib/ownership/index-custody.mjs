import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { samePath } from '../path-identity.mjs';

const REDIRECTS = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'];

function gitRead(cwd, args, allowed = [0]) {
  if (REDIRECTS.some((key) => process.env[key])) {
    throw new Error('disposal index cannot be verified with Git path overrides');
  }
  const result = spawnSync('git', args, {
    cwd,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    encoding: 'buffer',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000,
    windowsHide: true,
  });
  if (result.error || !allowed.includes(result.status)) {
    throw new Error('cannot verify disposal index with git ' + args[0]);
  }
  return result;
}

function indexIdentity(cwd) {
  const entries = gitRead(cwd, ['ls-files', '--stage', '-z']).stdout;
  const flags = gitRead(cwd, ['ls-files', '-v', '-z']).stdout;
  // A normal tracked entry starts with H. Lowercase tags mean assume-unchanged,
  // S means skip-worktree, and other tags include unmerged entries.
  for (const record of flags.toString('binary').split('\0')) {
    if (record && !record.startsWith('H ')) {
      throw new Error('disposal refuses hidden or unmerged index entries');
    }
  }
  return createHash('sha256')
    .update(entries)
    .update(Buffer.from([0]))
    .update(flags)
    .digest('hex');
}

/**
 * Conservative disposal admission. Distinct staged content is refused because
 * the working-tree archive does not anchor it. This reads the logical index
 * without refreshing it or writing Git objects.
 */
export function captureDisposalIndex({ worktreePath, head }) {
  const root = gitRead(worktreePath, ['rev-parse', '--show-toplevel']).stdout.toString('utf8').trim();
  if (!samePath(root, worktreePath)) throw new Error('disposal index belongs to a different worktree');
  const actualHead = gitRead(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}']).stdout.toString('utf8').trim();
  if (!head || actualHead !== head) throw new Error('disposal HEAD changed before index verification');
  const identity = indexIdentity(worktreePath);
  const staged = gitRead(
    worktreePath,
    [
      'diff',
      '--cached',
      '--quiet',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      '--ita-visible-in-index',
      head,
      '--',
    ],
    [0, 1]
  );
  if (staged.status !== 0) throw new Error('disposal refuses staged changes absent from the working-tree archive');
  if (indexIdentity(worktreePath) !== identity) throw new Error('disposal index changed during verification');
  return { head: actualHead, identity };
}

// Recheck immediately before the destructive boundary. Like other filesystem
// preflights this cannot prevent a concurrent writer after the final check.
export function assertDisposalIndexUnchanged({ worktreePath, head, captured }) {
  const fresh = captureDisposalIndex({ worktreePath, head });
  if (!captured || fresh.head !== captured.head || fresh.identity !== captured.identity) {
    throw new Error('disposal index changed after verification; preserving the worktree');
  }
}
