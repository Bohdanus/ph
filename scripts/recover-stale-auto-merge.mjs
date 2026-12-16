#!/usr/bin/env node
/**
 * Remove only a provably stale AUTO_MERGE marker from the current task worktree.
 * Git has no abort command for an orphan marker. This is deliberately narrower
 * than resetting or repairing a worktree: it never changes the index or files.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolvePaths } from './main-landing.mjs';
import { samePath } from './lib/path-identity.mjs';

import { isEntryPoint } from './lib/entrypoint.mjs';
const USAGE = `Usage:
  node scripts/recover-stale-auto-merge.mjs --expected-head <full-sha> [--apply --confirm-owner-stopped]
  node scripts/recover-stale-auto-merge.mjs --expected-head <full-sha> --preserve-matching-worktree
  node scripts/recover-stale-auto-merge.mjs --expected-head <full-sha> --preserve-matching-worktree --expected-auto-merge-tree <full-sha> --expected-worktree-status-sha256 <sha256> --expected-worktree-content-sha256 <sha256> --apply --confirm-owner-stopped
  node scripts/recover-stale-auto-merge.mjs --expected-head <full-sha> --preserve-divergent-worktree
  node scripts/recover-stale-auto-merge.mjs --expected-head <full-sha> --preserve-divergent-worktree --expected-auto-merge-tree <full-sha> --expected-worktree-status-sha256 <sha256> --expected-worktree-content-sha256 <sha256> --apply --confirm-owner-stopped
  node scripts/recover-stale-auto-merge.mjs --expected-head <full-sha> --preserve-clean-worktree
  node scripts/recover-stale-auto-merge.mjs --expected-head <full-sha> --preserve-clean-worktree --expected-auto-merge-tree <full-sha> --expected-worktree-status-sha256 <sha256> --expected-worktree-content-sha256 <sha256> --expected-index-entries-sha256 <sha256> --apply --confirm-owner-stopped
  node scripts/recover-stale-auto-merge.mjs --expected-head <full-sha> --preserve-staged-worktree
  node scripts/recover-stale-auto-merge.mjs --expected-head <full-sha> --preserve-staged-worktree --expected-auto-merge-tree <full-sha> --expected-worktree-status-sha256 <sha256> --expected-worktree-content-sha256 <sha256> --expected-index-entries-sha256 <sha256> --apply --confirm-owner-stopped

Default is a read-only preflight. Recovery only unlinks AUTO_MERGE when it is the
only operation marker and the worktree is conflict-free. Without a preserve mode,
the worktree must be clean and the marker tree must equal HEAD^{tree}. Clean preserve
mode pins a clean index and worktree when the marker tree differs. Staged preserve
mode pins stage-0 entries with no unstaged tracked changes and anchors the staged tree.
Invoke a reviewed copy by absolute path while keeping the target worktree as the
process working directory. Verify the designated-main registration for every target
and refuse the designated main worktree and primary Git checkout, regardless of branch.
A detached target is allowed only when that registration verifies. Do not run a
package script from the target. Apply only after independently confirming the target's
owner has stopped. Matching and divergent preserve modes require the index to match
HEAD. Matching mode also requires tracked files to equal AUTO_MERGE. Divergent mode
requires one unstaged tracked path to differ from both HEAD and AUTO_MERGE. All
preserve modes recheck the supplied HEAD, marker-tree, worktree-status and
worktree-content pins before removing AUTO_MERGE. Preserve modes never reset, stage,
or edit tracked or untracked files. Owner-stop, process, overlay, and board checks
remain manual and mandatory.
`;

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function gitBuffer(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function statusSha256(root) {
  return createHash('sha256')
    .update(gitBuffer(['status', '--porcelain=v2', '-z', '--untracked-files=all'], root))
    .digest('hex');
}

function indexEntriesSha256(root) {
  return createHash('sha256')
    .update(gitBuffer(['ls-files', '--stage', '-z'], root))
    .digest('hex');
}

function autoMergeRecoveryRef(head, tree) {
  return `refs/recovery/auto-merge/${head}/${tree}`;
}

function stagedIndexRecoveryRef(head, tree) {
  return `refs/recovery/auto-merge-index/${head}/${tree}`;
}

function assertDirectRecoveryRef(root, ref) {
  const result = spawnSync('git', ['symbolic-ref', '--quiet', '--no-recurse', ref], {
    cwd: root,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || (result.status !== 0 && result.status !== 1))
    throw new Error(`Cannot inspect recovery ref ${ref}: ${result.error?.message ?? result.stderr}`);
  if (result.status === 0) throw new Error(`Recovery ref ${ref} is symbolic; refusing to follow it.`);
}

function readRefObjectId(root, ref) {
  assertDirectRecoveryRef(root, ref);
  const rows = git(['for-each-ref', '--format=%(refname)%09%(objectname)', ref], root)
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t'));
  const exact = rows.filter(([name]) => name === ref);
  if (exact.length > 1) throw new Error(`Recovery ref ${ref} is ambiguous.`);
  return exact[0]?.[1]?.toLowerCase() ?? null;
}

function ensureAutoMergeRecoveryRef(root, proof) {
  if (!proof.recoveryRef) return null;
  let created = false;
  let existing = readRefObjectId(root, proof.recoveryRef);
  if (existing && existing !== proof.autoMergeTree)
    throw new Error(
      `Recovery ref ${proof.recoveryRef} points to ${existing}, not AUTO_MERGE tree ${proof.autoMergeTree}.`
    );
  if (!existing) {
    try {
      git(
        ['update-ref', '--no-deref', proof.recoveryRef, proof.autoMergeTree, '0'.repeat(proof.autoMergeTree.length)],
        root
      );
      created = true;
    } catch (error) {
      // Another process may have installed the exact same anchor after preflight.
      // update-ref's zero old-value prevents replacing a different ref value.
      existing = readRefObjectId(root, proof.recoveryRef);
      if (existing !== proof.autoMergeTree) throw error;
    }
  }
  const recorded = readRefObjectId(root, proof.recoveryRef);
  if (recorded !== proof.autoMergeTree || git(['cat-file', '-t', recorded], root) !== 'tree')
    throw new Error(`Could not verify durable AUTO_MERGE tree ref ${proof.recoveryRef}.`);
  return { name: proof.recoveryRef, created };
}

function ensureStagedIndexRecoveryRef(root, proof) {
  if (!proof.preserveStagedWorktree) return null;
  const entriesBefore = indexEntriesSha256(root);
  if (entriesBefore !== proof.indexEntriesSha256)
    throw new Error('The staged index changed after preflight; refusing to anchor a different index.');
  // write-tree may rewrite the index's cache-tree extension. Work on an
  // isolated copy and verify its entries before deriving the durable tree.
  const indexPath = git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], root);
  const temporary = mkdtempSync(join(tmpdir(), 'ph-recovery-index-'));
  let indexTree;
  try {
    const snapshot = join(temporary, 'index');
    copyFileSync(indexPath, snapshot);
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_INDEX_FILE: snapshot };
    const snapshotGit = (args) =>
      execFileSync('git', args, {
        cwd: root,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    const snapshotRecords = snapshotGit(['ls-files', '--stage', '-z']);
    const snapshotEntries = createHash('sha256').update(snapshotRecords).digest('hex');
    if (snapshotEntries !== proof.indexEntriesSha256)
      throw new Error('The copied index does not match the pinned entries.');
    indexTree = snapshotGit(['write-tree']).toString('utf8').trim().toLowerCase();
    // An intent-to-add entry can be omitted by write-tree. Require the tree
    // to represent every pinned stage-zero entry.
    const treeRecords = snapshotGit(['ls-tree', '-r', '-z', '--full-tree', indexTree])
      .toString('latin1')
      .split('\0')
      .filter(Boolean)
      .map((record) => {
        const match = /^(\d+) (?:blob|commit) ([a-f0-9]+)\t([\s\S]*)$/.exec(record);
        if (!match) throw new Error('Cannot verify the staged recovery tree.');
        return `${match[1]} ${match[2]} 0\t${match[3]}`;
      })
      .sort();
    const indexRecords = snapshotRecords.toString('latin1').split('\0').filter(Boolean).sort();
    if (JSON.stringify(treeRecords) !== JSON.stringify(indexRecords))
      throw new Error('The staged recovery tree does not represent every index entry.');
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  if (git(['cat-file', '-t', indexTree], root) !== 'tree')
    throw new Error('Could not create a durable tree from the staged index.');
  const entriesAfter = indexEntriesSha256(root);
  if (entriesAfter !== proof.indexEntriesSha256)
    throw new Error('The staged index changed while its recovery tree was being created.');

  const ref = stagedIndexRecoveryRef(proof.head, indexTree);
  let created = false;
  let existing = readRefObjectId(root, ref);
  if (existing && existing !== indexTree)
    throw new Error(`Staged-index recovery ref ${ref} points to ${existing}, not ${indexTree}.`);
  if (!existing) {
    try {
      git(['update-ref', '--no-deref', ref, indexTree, '0'.repeat(indexTree.length)], root);
      created = true;
    } catch (error) {
      existing = readRefObjectId(root, ref);
      if (existing !== indexTree) throw error;
    }
  }
  const recorded = readRefObjectId(root, ref);
  if (recorded !== indexTree || git(['cat-file', '-t', recorded], root) !== 'tree')
    throw new Error(`Could not verify staged-index recovery ref ${ref}.`);
  return { name: ref, tree: indexTree, created };
}

function nulDelimitedPaths(buffer) {
  const paths = [];
  let start = 0;
  for (let index = 0; index <= buffer.length; index += 1) {
    if (index !== buffer.length && buffer[index] !== 0) continue;
    const pathBytes = buffer.subarray(start, index);
    start = index + 1;
    if (!pathBytes.length) continue;
    const path = pathBytes.toString('utf8');
    if (!Buffer.from(path, 'utf8').equals(pathBytes))
      throw new Error('Cannot pin preserved worktree content for a path with invalid UTF-8 encoding.');
    paths.push(path);
  }
  return paths;
}

function worktreeContentStateSha256(root, { allTracked = false } = {}) {
  const trackedPaths = nulDelimitedPaths(
    gitBuffer(['diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', 'HEAD', '--'], root)
  );
  const untrackedPaths = nulDelimitedPaths(gitBuffer(['ls-files', '--others', '--exclude-standard', '-z'], root));
  const indexedPaths = allTracked ? nulDelimitedPaths(gitBuffer(['ls-files', '--cached', '-z'], root)) : [];
  const paths = [...new Set([...trackedPaths, ...indexedPaths, ...untrackedPaths])].sort();
  const hash = createHash('sha256');
  const checkedDirectories = new Set();

  for (const relativePath of paths) {
    // Git paths use forward slashes. Refuse symlink ancestors before opening
    // files, including paths deleted from the index but still listed by diff.
    const components = relativePath.split('/');
    if (components.some((part) => !part || part === '.' || part === '..'))
      throw new Error(`Cannot pin unsafe worktree path: ${relativePath}`);
    let directory = root;
    for (const component of components.slice(0, -1)) {
      directory = join(directory, component);
      if (checkedDirectories.has(directory)) continue;
      let directoryStat;
      try {
        directoryStat = lstatSync(directory);
      } catch (error) {
        if (error.code === 'ENOENT') break;
        throw error;
      }
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink())
        throw new Error(`Cannot pin worktree path through non-directory ancestor: ${relativePath}`);
      checkedDirectories.add(directory);
    }
    const absolutePath = resolve(root, relativePath);
    const pathBytes = Buffer.from(relativePath, 'utf8');
    const pathLength = Buffer.alloc(4);
    pathLength.writeUInt32BE(pathBytes.length);
    hash.update(pathLength);
    hash.update(pathBytes);
    let stat;
    try {
      stat = lstatSync(absolutePath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      hash.update('missing\0');
      continue;
    }
    hash.update(`${(stat.mode & 0o7777).toString(8)}\0`);
    if (stat.isSymbolicLink()) {
      hash.update('symlink\0');
      hash.update(readlinkSync(absolutePath, { encoding: 'buffer' }));
      hash.update('\0');
    } else if (stat.isFile()) {
      hash.update('file\0');
      hash.update(hashFileContents(absolutePath));
      hash.update('\0');
    } else {
      throw new Error(`Cannot pin preserved worktree content for non-file path: ${relativePath}`);
    }
  }

  return hash.digest('hex');
}

function hashFileContents(path) {
  const fileHash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(64 * 1024);
  const descriptor = openSync(path, 'r');
  try {
    while (true) {
      const bytesRead = readSync(descriptor, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      fileHash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    closeSync(descriptor);
  }
  return fileHash.digest();
}

function parseArgs(argv) {
  let expectedHead = null;
  let expectedAutoMergeTree = null;
  let expectedWorktreeStatusSha256 = null;
  let expectedWorktreeContentSha256 = null;
  let expectedIndexEntriesSha256 = null;
  let preserveMatchingWorktree = false;
  let preserveDivergentWorktree = false;
  let preserveCleanWorktree = false;
  let preserveStagedWorktree = false;
  let apply = false;
  let ownerStopped = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--expected-head' && argv[i + 1]) expectedHead = argv[++i];
    else if (argv[i] === '--expected-auto-merge-tree' && argv[i + 1]) expectedAutoMergeTree = argv[++i];
    else if (argv[i] === '--expected-worktree-status-sha256' && argv[i + 1]) expectedWorktreeStatusSha256 = argv[++i];
    else if (argv[i] === '--expected-worktree-content-sha256' && argv[i + 1]) expectedWorktreeContentSha256 = argv[++i];
    else if (argv[i] === '--expected-index-entries-sha256' && argv[i + 1]) expectedIndexEntriesSha256 = argv[++i];
    else if (argv[i] === '--preserve-matching-worktree') preserveMatchingWorktree = true;
    else if (argv[i] === '--preserve-divergent-worktree') preserveDivergentWorktree = true;
    else if (argv[i] === '--preserve-clean-worktree') preserveCleanWorktree = true;
    else if (argv[i] === '--preserve-staged-worktree') preserveStagedWorktree = true;
    else if (argv[i] === '--apply') apply = true;
    else if (argv[i] === '--confirm-owner-stopped') ownerStopped = true;
    else throw new Error(`Unknown or incomplete argument: ${argv[i]}\n${USAGE}`);
  }
  if (!expectedHead || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(expectedHead))
    throw new Error(`A full --expected-head object ID is required.\n${USAGE}`);
  if (expectedAutoMergeTree && !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(expectedAutoMergeTree))
    throw new Error(`A full --expected-auto-merge-tree object ID is required.\n${USAGE}`);
  if (expectedWorktreeStatusSha256 && !/^[a-f\d]{64}$/i.test(expectedWorktreeStatusSha256))
    throw new Error(`A full --expected-worktree-status-sha256 digest is required.\n${USAGE}`);
  if (expectedWorktreeContentSha256 && !/^[a-f\d]{64}$/i.test(expectedWorktreeContentSha256))
    throw new Error(`A full --expected-worktree-content-sha256 digest is required.\n${USAGE}`);
  if (expectedIndexEntriesSha256 && !/^[a-f\d]{64}$/i.test(expectedIndexEntriesSha256))
    throw new Error(`A full --expected-index-entries-sha256 digest is required.\n${USAGE}`);
  if (
    [preserveMatchingWorktree, preserveDivergentWorktree, preserveCleanWorktree, preserveStagedWorktree].filter(Boolean)
      .length > 1
  )
    throw new Error('Choose only one worktree preservation mode.\n');
  const preserveWorktree =
    preserveMatchingWorktree || preserveDivergentWorktree || preserveCleanWorktree || preserveStagedWorktree;
  if (
    !preserveWorktree &&
    (expectedAutoMergeTree ||
      expectedWorktreeStatusSha256 ||
      expectedWorktreeContentSha256 ||
      expectedIndexEntriesSha256)
  )
    throw new Error('Worktree pins require a worktree preservation mode.\n');
  if (
    preserveWorktree &&
    apply &&
    (!expectedAutoMergeTree || !expectedWorktreeStatusSha256 || !expectedWorktreeContentSha256)
  )
    throw new Error('--apply with a worktree preservation mode requires all three worktree pins.\n');
  if ((preserveStagedWorktree || preserveCleanWorktree) && apply && !expectedIndexEntriesSha256)
    throw new Error('--apply with clean or staged preserve mode requires --expected-index-entries-sha256.\n');
  if (!preserveStagedWorktree && !preserveCleanWorktree && expectedIndexEntriesSha256)
    throw new Error(
      '--expected-index-entries-sha256 requires --preserve-clean-worktree or --preserve-staged-worktree.\n'
    );
  if (apply && !ownerStopped) throw new Error('--apply requires --confirm-owner-stopped.\n');
  if (ownerStopped && !apply) throw new Error('--confirm-owner-stopped is only valid with --apply.\n');
  return {
    expectedHead: expectedHead.toLowerCase(),
    expectedAutoMergeTree: expectedAutoMergeTree?.toLowerCase() ?? null,
    expectedWorktreeStatusSha256: expectedWorktreeStatusSha256?.toLowerCase() ?? null,
    expectedWorktreeContentSha256: expectedWorktreeContentSha256?.toLowerCase() ?? null,
    expectedIndexEntriesSha256: expectedIndexEntriesSha256?.toLowerCase() ?? null,
    preserveMatchingWorktree,
    preserveDivergentWorktree,
    preserveCleanWorktree,
    preserveStagedWorktree,
    apply,
    ownerStopped,
  };
}

function inspect(cwd, options) {
  const root = resolve(git(['rev-parse', '--show-toplevel'], cwd));
  if (git(['rev-parse', '--show-prefix'], cwd) !== '') throw new Error(`Run from the worktree root: ${root}`);
  if (!samePath(cwd, root)) throw new Error(`Run from the worktree root: ${root}`);
  const branch = git(['branch', '--show-current'], root);
  if (branch === 'main') throw new Error('Refusing recovery on the main branch.');

  let head;
  try {
    head = git(['rev-parse', '--verify', 'HEAD'], root).toLowerCase();
  } catch {
    throw new Error('Refusing recovery from a detached or unborn HEAD.');
  }
  if (head !== options.expectedHead) throw new Error(`HEAD changed: expected ${options.expectedHead}, found ${head}.`);

  const gitDir = resolve(git(['rev-parse', '--absolute-git-dir'], root));
  const commonDir = resolve(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root));
  if (options.preserveStagedWorktree && git(['rev-parse', '--shared-index-path'], root))
    throw new Error('Split indexes are not supported for staged recovery.');
  if (samePath(gitDir, commonDir)) throw new Error('Refusing recovery from the primary Git checkout.');

  let paths;
  try {
    paths = resolvePaths(root);
  } catch (error) {
    const targetKind = branch ? 'worktree' : 'detached worktree';
    throw new Error(
      `Refusing recovery from an unverified ${targetKind}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (samePath(gitDir, paths.mainGitDir)) throw new Error('Refusing recovery on the designated main worktree.');
  const marker = join(gitDir, 'AUTO_MERGE');
  const markerStat = lstatSync(marker);
  if (!markerStat.isFile() || markerStat.isSymbolicLink()) throw new Error('AUTO_MERGE is not a regular file.');

  // Be stricter than the operation inventory: companion files can remain after
  // their primary marker is lost, so any surviving operation state blocks recovery.
  const operationMarkers = [
    'MERGE_HEAD',
    'MERGE_MSG',
    'MERGE_MODE',
    'SQUASH_MSG',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'REBASE_HEAD',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
    'BISECT_LOG',
  ];
  const present = operationMarkers.filter((name) => {
    try {
      lstatSync(join(gitDir, name));
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  });
  if (present.length) throw new Error(`Other Git operation markers remain: ${present.join(', ')}.`);

  const unmerged = gitBuffer(['diff', '--name-only', '-z', '--diff-filter=U'], root);
  if (unmerged.length)
    throw new Error(`Index has unresolved paths (${unmerged.toString('utf8').split('\0').filter(Boolean).length}).`);
  const status = gitBuffer(['status', '--porcelain=v2', '-z', '--untracked-files=all'], root);
  const worktreeStatusSha256 = createHash('sha256').update(status).digest('hex');

  const autoMergeTree = readFileSync(marker, 'utf8').trim().toLowerCase();
  if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(autoMergeTree))
    throw new Error('AUTO_MERGE does not contain a full object ID.');
  if (git(['cat-file', '-t', autoMergeTree], root) !== 'tree')
    throw new Error('AUTO_MERGE does not name an available tree object.');
  const headTree = git(['rev-parse', 'HEAD^{tree}'], root).toLowerCase();
  if (options.expectedAutoMergeTree && autoMergeTree !== options.expectedAutoMergeTree)
    throw new Error(`AUTO_MERGE tree changed: expected ${options.expectedAutoMergeTree}, found ${autoMergeTree}.`);
  if (options.expectedWorktreeStatusSha256 && worktreeStatusSha256 !== options.expectedWorktreeStatusSha256)
    throw new Error(
      `Worktree status changed: expected ${options.expectedWorktreeStatusSha256}, found ${worktreeStatusSha256}.`
    );

  let trackedDiffPaths = [];
  let worktreeContentSha256 = null;
  let indexEntriesSha256Value = null;
  let recoveryRef = null;
  let recoveryRefExists = false;
  if (options.preserveCleanWorktree) {
    if (status.length) throw new Error('Clean preserve mode requires a clean worktree and index.');
    if (autoMergeTree === headTree)
      throw new Error('Clean preserve mode requires AUTO_MERGE to differ from HEAD^{tree}.');
    const flaggedIndexEntries = gitBuffer(['ls-files', '-v', '-z'], root)
      .toString('utf8')
      .split('\0')
      .filter((entry) => /^[a-z] /.test(entry) || entry.startsWith('S '));
    if (flaggedIndexEntries.length)
      throw new Error(
        'Index contains assume-unchanged or skip-worktree paths; tracked file comparison is not reliable.'
      );
    indexEntriesSha256Value = indexEntriesSha256(root);
    if (options.expectedIndexEntriesSha256 && indexEntriesSha256Value !== options.expectedIndexEntriesSha256)
      throw new Error(
        `Index entries changed: expected ${options.expectedIndexEntriesSha256}, found ${indexEntriesSha256Value}.`
      );
  } else if (options.preserveMatchingWorktree || options.preserveDivergentWorktree || options.preserveStagedWorktree) {
    if (!status.length) throw new Error('Preserve mode requires dirty work that must remain in the worktree.');
    const flaggedIndexEntries = gitBuffer(['ls-files', '-v', '-z'], root)
      .toString('utf8')
      .split('\0')
      .filter((entry) => /^[a-z] /.test(entry) || entry.startsWith('S '));
    if (flaggedIndexEntries.length)
      throw new Error(
        'Index contains assume-unchanged or skip-worktree paths; tracked file comparison is not reliable.'
      );
    const staged = gitBuffer(['diff', '--cached', '--name-only', '-z', 'HEAD', '--'], root);
    const unstaged = gitBuffer(
      ['diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', '--'],
      root
    );
    if (options.preserveStagedWorktree) {
      if (!staged.length) throw new Error('Staged preserve mode requires at least one staged path relative to HEAD.');
      if (unstaged.length)
        throw new Error(
          `Staged preserve mode refuses unstaged tracked changes (${nulDelimitedPaths(unstaged).length} path(s)).`
        );
      indexEntriesSha256Value = indexEntriesSha256(root);
      if (options.expectedIndexEntriesSha256 && indexEntriesSha256Value !== options.expectedIndexEntriesSha256)
        throw new Error(
          `Index entries changed: expected ${options.expectedIndexEntriesSha256}, found ${indexEntriesSha256Value}.`
        );
    } else if (staged.length) {
      throw new Error(
        `Index has staged changes; this preserve mode requires the index to match HEAD (${nulDelimitedPaths(staged).length} path(s)).`
      );
    }
    trackedDiffPaths = nulDelimitedPaths(
      gitBuffer(
        ['diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', autoMergeTree, '--'],
        root
      )
    );
    if (options.preserveMatchingWorktree && trackedDiffPaths.length)
      throw new Error(`Tracked worktree differs from AUTO_MERGE tree (${trackedDiffPaths.length} path(s)).`);
    if (options.preserveDivergentWorktree && !trackedDiffPaths.length)
      throw new Error('Divergent preserve mode requires tracked work that differs from AUTO_MERGE.');
    if (options.preserveDivergentWorktree) {
      const headDiffPaths = nulDelimitedPaths(
        gitBuffer(['diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', 'HEAD', '--'], root)
      );
      const headDiffSet = new Set(headDiffPaths);
      const changedAgainstBoth = trackedDiffPaths.filter((path) => headDiffSet.has(path));
      if (!changedAgainstBoth.length)
        throw new Error(
          'Divergent preserve mode requires the same unstaged tracked path to differ from both HEAD and AUTO_MERGE.'
        );
    }
    // `git write-tree` creates an object, so staged-index anchoring is deferred
    // to apply. Preflight remains read-only and pins the exact stage entries.
  } else {
    if (status.length) throw new Error('Worktree is not clean; preserve its changes before recovery.');
    if (autoMergeTree !== headTree)
      throw new Error(`AUTO_MERGE tree differs from HEAD^{tree}: ${autoMergeTree} != ${headTree}.`);
  }
  if (
    options.preserveMatchingWorktree ||
    options.preserveDivergentWorktree ||
    options.preserveCleanWorktree ||
    options.preserveStagedWorktree
  ) {
    worktreeContentSha256 = worktreeContentStateSha256(root, {
      allTracked: options.preserveCleanWorktree || options.preserveStagedWorktree,
    });
    if (options.expectedWorktreeContentSha256 && worktreeContentSha256 !== options.expectedWorktreeContentSha256)
      throw new Error(
        `Worktree content changed: expected ${options.expectedWorktreeContentSha256}, found ${worktreeContentSha256}.`
      );
    recoveryRef = autoMergeRecoveryRef(head, autoMergeTree);
    const existingRecoveryRef = readRefObjectId(root, recoveryRef);
    if (existingRecoveryRef && existingRecoveryRef !== autoMergeTree)
      throw new Error(
        `Recovery ref ${recoveryRef} points to ${existingRecoveryRef}, not AUTO_MERGE tree ${autoMergeTree}.`
      );
    recoveryRefExists = existingRecoveryRef === autoMergeTree;
  }

  return {
    branch: branch || '(detached)',
    head,
    headTree,
    marker,
    markerDev: markerStat.dev,
    markerIno: markerStat.ino,
    autoMergeTree,
    worktreeStatusSha256,
    worktreeContentSha256,
    indexEntriesSha256: indexEntriesSha256Value,
    recoveryRef,
    recoveryRefExists,
    preserveMatchingWorktree: options.preserveMatchingWorktree,
    preserveDivergentWorktree: options.preserveDivergentWorktree,
    preserveCleanWorktree: options.preserveCleanWorktree,
    preserveStagedWorktree: options.preserveStagedWorktree,
    trackedDiffCount: trackedDiffPaths.length,
  };
}

export function run(argv = process.argv.slice(2), cwd = process.cwd(), write = console.log) {
  try {
    const overrides = [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_COMMON_DIR',
      'GIT_INDEX_FILE',
      'GIT_NAMESPACE',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      'GIT_PREFIX',
    ].filter((name) => process.env[name] !== undefined);
    if (overrides.length) throw new Error(`Git repository overrides are not allowed: ${overrides.join(', ')}.`);
    const options = parseArgs(argv);
    let proof = inspect(cwd, options);
    if (!options.apply) {
      const kind = proof.preserveMatchingWorktree
        ? 'PRESERVING-WIP PREFLIGHT'
        : proof.preserveDivergentWorktree
          ? 'PRESERVING-DIVERGENT-WIP PREFLIGHT'
          : proof.preserveCleanWorktree
            ? 'PRESERVING-CLEAN-WORKTREE PREFLIGHT'
            : proof.preserveStagedWorktree
              ? 'PRESERVING-STAGED-WIP PREFLIGHT'
              : 'SAFE PREFLIGHT ONLY';
      const preserveWorktree =
        proof.preserveMatchingWorktree ||
        proof.preserveDivergentWorktree ||
        proof.preserveCleanWorktree ||
        proof.preserveStagedWorktree;
      const detail = preserveWorktree
        ? ` AUTO_MERGE tree=${proof.autoMergeTree} recovery-ref=${proof.recoveryRef} worktree-status-sha256=${proof.worktreeStatusSha256} worktree-content-sha256=${proof.worktreeContentSha256}${proof.preserveDivergentWorktree ? ` tracked-diff-paths=${proof.trackedDiffCount}` : ''}${proof.preserveCleanWorktree || proof.preserveStagedWorktree ? ` index-entries-sha256=${proof.indexEntriesSha256}` : ''}.`
        : ` AUTO_MERGE tree=${proof.autoMergeTree}.`;
      write(
        `${kind}: branch=${proof.branch} HEAD=${proof.head}.${detail}\n` +
          (preserveWorktree
            ? `No files or refs changed. To apply, repeat with this exact --expected-head and all three worktree pins from this output${proof.preserveCleanWorktree || proof.preserveStagedWorktree ? ' plus --expected-index-entries-sha256' : ''}, --apply, and --confirm-owner-stopped; recovery creates or verifies the durable tree ref${proof.preserveStagedWorktree ? ' and staged-index tree ref' : ''}, then removes only AUTO_MERGE.`
            : 'No files changed. After confirming the worktree owner has stopped, rerun with --apply --confirm-owner-stopped.')
      );
      return 0;
    }

    // Preserve the marker tree before unlinking it, then recheck every worktree
    // predicate and the marker identity immediately before the marker mutation.
    const initialProof = inspect(cwd, options);
    const recovery = ensureAutoMergeRecoveryRef(cwd, initialProof);
    const stagedIndexRecovery = ensureStagedIndexRecoveryRef(cwd, initialProof);
    proof = inspect(cwd, options);
    if (
      proof.markerDev !== initialProof.markerDev ||
      proof.markerIno !== initialProof.markerIno ||
      proof.autoMergeTree !== initialProof.autoMergeTree ||
      proof.head !== initialProof.head ||
      proof.worktreeStatusSha256 !== initialProof.worktreeStatusSha256 ||
      proof.worktreeContentSha256 !== initialProof.worktreeContentSha256 ||
      proof.indexEntriesSha256 !== initialProof.indexEntriesSha256 ||
      (recovery && readRefObjectId(cwd, recovery.name) !== proof.autoMergeTree) ||
      (stagedIndexRecovery && readRefObjectId(cwd, stagedIndexRecovery.name) !== stagedIndexRecovery.tree)
    )
      throw new Error(
        'AUTO_MERGE, its durable tree ref, or the pinned worktree changed after preflight; refusing to remove the marker.'
      );
    const currentStat = lstatSync(proof.marker);
    if (
      !currentStat.isFile() ||
      currentStat.isSymbolicLink() ||
      currentStat.dev !== proof.markerDev ||
      currentStat.ino !== proof.markerIno
    )
      throw new Error('AUTO_MERGE changed after preflight; refusing to remove it.');
    const currentTree = readFileSync(proof.marker, 'utf8').trim().toLowerCase();
    if (currentTree !== proof.autoMergeTree)
      throw new Error('AUTO_MERGE changed after preflight; refusing to remove it.');
    unlinkSync(proof.marker);
    const headAfter = git(['rev-parse', '--verify', 'HEAD'], cwd).toLowerCase();
    const stagedAfter = gitBuffer(['diff', '--cached', '--name-only', '-z', 'HEAD', '--'], cwd);
    const indexEntriesAfter =
      proof.preserveStagedWorktree || proof.preserveCleanWorktree ? indexEntriesSha256(cwd) : null;
    const statusAfter = statusSha256(cwd);
    const contentAfter =
      proof.preserveMatchingWorktree ||
      proof.preserveDivergentWorktree ||
      proof.preserveCleanWorktree ||
      proof.preserveStagedWorktree
        ? worktreeContentStateSha256(cwd, {
            allTracked: proof.preserveCleanWorktree || proof.preserveStagedWorktree,
          })
        : null;
    const recoveryRefAfter = recovery ? readRefObjectId(cwd, recovery.name) : null;
    const stagedIndexRefAfter = stagedIndexRecovery ? readRefObjectId(cwd, stagedIndexRecovery.name) : null;
    if (
      headAfter !== proof.head ||
      (proof.preserveStagedWorktree || proof.preserveCleanWorktree
        ? indexEntriesAfter !== proof.indexEntriesSha256
        : stagedAfter.length > 0) ||
      statusAfter !== proof.worktreeStatusSha256 ||
      contentAfter !== proof.worktreeContentSha256 ||
      (recovery && recoveryRefAfter !== proof.autoMergeTree) ||
      (stagedIndexRecovery && stagedIndexRefAfter !== stagedIndexRecovery.tree)
    )
      throw new Error(
        'AUTO_MERGE was removed, but the worktree changed concurrently; recovery did not edit files or the index.'
      );
    write(
      proof.preserveMatchingWorktree
        ? `Removed orphan AUTO_MERGE from ${proof.branch}; tracked work matched the marker; ${recovery.created ? 'created' : 'verified'} durable tree ref ${recovery.name}; HEAD, index, and worktree files were unchanged.`
        : proof.preserveDivergentWorktree
          ? `Removed orphan AUTO_MERGE from ${proof.branch}; divergent tracked work was preserved; ${recovery.created ? 'created' : 'verified'} durable tree ref ${recovery.name}; HEAD, index, and worktree files were unchanged.`
          : proof.preserveCleanWorktree
            ? `Removed orphan AUTO_MERGE from ${proof.branch}; clean worktree and index were preserved; ${recovery.created ? 'created' : 'verified'} durable tree ref ${recovery.name}; HEAD, index entries, and worktree files were unchanged.`
            : proof.preserveStagedWorktree
              ? `Removed orphan AUTO_MERGE from ${proof.branch}; staged work was preserved; ${recovery.created ? 'created' : 'verified'} marker-tree ref ${recovery.name}; ${stagedIndexRecovery.created ? 'created' : 'verified'} staged-index ref ${stagedIndexRecovery.name}; HEAD, index entries, and worktree files were unchanged.`
              : `Removed stale AUTO_MERGE from ${proof.branch}; HEAD and index were unchanged.`
    );
    return 0;
  } catch (error) {
    write(`Refusing stale AUTO_MERGE recovery: ${error.message}`);
    return 1;
  }
}

if (isEntryPoint(import.meta.url)) process.exitCode = run();
