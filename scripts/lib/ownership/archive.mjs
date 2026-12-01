import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function git(cwd, args, { env = process.env, timeout = 60_000 } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error('git ' + args.join(' ') + ': ' + result.error.message);
  if (result.status !== 0)
    throw new Error((result.stderr || result.stdout || 'git ' + args.join(' ') + ' failed').trim());
  return String(result.stdout ?? '').trim();
}

export function archiveRefFor({ branch, date = new Date() } = {}) {
  if (!branch || typeof branch !== 'string') throw new Error('archive needs a branch name');
  const day = date.toISOString().slice(0, 10).replace(/-/g, '');
  return 'refs/archive/' + day + '/' + branch;
}

function refExists(cwd, ref) {
  const result = spawnSync('git', ['show-ref', '--verify', '--quiet', ref], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  if (result.error) throw result.error;
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error('cannot verify archive ref ' + ref);
}

function archiveRef(cwd, baseRef, { branch, now, tree, parent }) {
  if (!refExists(cwd, baseRef)) return { ref: baseRef, reused: false };
  const existing = git(cwd, ['rev-parse', '--verify', baseRef + '^{commit}']);
  const existingTree = git(cwd, ['rev-parse', '--verify', existing + '^{tree}']);
  const parents = git(cwd, ['rev-list', '--parents', '-n', '1', existing]).split(/\s+/).slice(1);
  if (existingTree === tree && parents.length === 1 && parents[0] === parent) return { ref: baseRef, reused: true };
  const stamp = now
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(0, 14);
  return {
    ref:
      'refs/archive/' +
      now.toISOString().slice(0, 10).replace(/-/g, '') +
      '/' +
      branch +
      '-' +
      stamp +
      '-' +
      randomBytes(3).toString('hex'),
    reused: false,
  };
}

export function snapshotWorkingTreeTree({ worktreePath, head = null } = {}) {
  const actualHead = head ?? git(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const tempDir = mkdtempSync(join(tmpdir(), 'ph-worktree-tree-'));
  const env = {
    ...process.env,
    GIT_INDEX_FILE: join(tempDir, 'index'),
    GIT_WORK_TREE: worktreePath,
  };
  try {
    git(worktreePath, ['read-tree', actualHead], { env });
    git(worktreePath, ['add', '--all', '--', '.'], { env });
    const tree = git(worktreePath, ['write-tree'], { env });
    const currentHead = git(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (currentHead !== actualHead) throw new Error('worktree HEAD moved while its archive snapshot was being built');

    // A status check against this temporary index reports the intended staged
    // snapshot as dirty relative to HEAD. Refresh the temporary index a second
    // time instead: a changed tree proves the worktree moved while the first
    // snapshot was being assembled, while a matching tree preserves the caller's
    // real index and still detects changes between reads.
    git(worktreePath, ['add', '--all', '--', '.'], { env });
    const verifiedTree = git(worktreePath, ['write-tree'], { env });
    if (verifiedTree !== tree) throw new Error('worktree files changed while its archive snapshot was being built');
    return tree;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function createArchiveSnapshot({ worktreePath, branch, head = null, now = new Date() } = {}) {
  const actualHead = head ?? git(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const commonDir = git(worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const tree = snapshotWorkingTreeTree({ worktreePath, head: actualHead });
  {
    const commitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'PH Worktree Archive',
      GIT_AUTHOR_EMAIL: 'ph-worktree-archive@localhost',
      GIT_COMMITTER_NAME: 'PH Worktree Archive',
      GIT_COMMITTER_EMAIL: 'ph-worktree-archive@localhost',
      GIT_AUTHOR_DATE: now.toISOString(),
      GIT_COMMITTER_DATE: now.toISOString(),
    };
    const commit = git(
      worktreePath,
      [
        'commit-tree',
        tree,
        '-p',
        actualHead,
        '-m',
        'Archive working state for ' + branch + ' (' + now.toISOString() + ')',
      ],
      { env: commitEnv }
    );
    const baseRef = archiveRefFor({ branch, date: now });
    const selection = archiveRef(worktreePath, baseRef, { branch, now, tree, parent: actualHead });
    git(worktreePath, ['check-ref-format', selection.ref]);
    let finalRef = selection.ref;
    if (!selection.reused) {
      const format = git(worktreePath, ['rev-parse', '--show-object-format']);
      const zeros = '0'.repeat(format === 'sha256' ? 64 : 40);
      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          git(worktreePath, ['update-ref', finalRef, commit, zeros]);
          break;
        } catch (error) {
          if (!refExists(worktreePath, finalRef) || attempt === 7) throw error;
          const stamp = now
            .toISOString()
            .replace(/[-:.TZ]/g, '')
            .slice(0, 14);
          finalRef =
            'refs/archive/' +
            now.toISOString().slice(0, 10).replace(/-/g, '') +
            '/' +
            branch +
            '-' +
            stamp +
            '-' +
            randomBytes(4).toString('hex');
          git(worktreePath, ['check-ref-format', finalRef]);
        }
      }
    }
    return { ref: finalRef, commit, tree, parent: actualHead, worktreePath, commonDir, reused: selection.reused };
  }
}

export function pruneArchiveRefs({ cwd = process.cwd(), retentionDays = 90, nowMs = Date.now(), dryRun = false } = {}) {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    throw new Error('archive retention must be a positive number of days');
  }
  if (!Number.isFinite(nowMs)) throw new Error('archive pruning clock must be finite');
  const result = spawnSync(
    'git',
    ['for-each-ref', '--format=%(refname)%00%(creatordate:unix)%00%(objectname)', 'refs/archive'],
    {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || 'cannot enumerate archive refs').trim());
  const cutoffSeconds = Math.floor((nowMs - retentionDays * 24 * 60 * 60_000) / 1000);
  const fields = String(result.stdout ?? '').split('\0');
  const expired = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const ref = fields[index];
    const created = Number(fields[index + 1]);
    const object = fields[index + 2].trim();
    if (!ref.startsWith('refs/archive/') || !/^[0-9a-f]{40,64}$/i.test(object)) {
      throw new Error('git returned an invalid archive ref record');
    }
    if (Number.isFinite(created) && created > 0 && created <= cutoffSeconds) expired.push({ ref, object, created });
  }
  if (dryRun) return { dryRun: true, retentionDays, cutoffSeconds, expired, deleted: [] };

  const deleted = [];
  for (const entry of expired) {
    git(cwd, ['update-ref', '-d', entry.ref, entry.object]);
    deleted.push(entry.ref);
  }
  return { dryRun: false, retentionDays, cutoffSeconds, expired, deleted };
}

export function isArchiveNeeded({ worktreePath, tip, mainHead } = {}) {
  const status = git(worktreePath, ['status', '--porcelain=v1', '--untracked-files=all']);
  if (status) return { needed: true, reason: 'working-tree-changes' };
  if (!tip || !mainHead) return { needed: true, reason: 'unverified-branch-tip' };
  const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', tip, mainHead], {
    cwd: worktreePath,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  if (ancestor.error) throw ancestor.error;
  if (ancestor.status === 1) return { needed: true, reason: 'unlanded-commit' };
  if (ancestor.status !== 0) throw new Error('cannot determine whether the worktree tip is on main');
  return { needed: false, reason: 'clean-and-landed' };
}
