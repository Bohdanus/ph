#!/usr/bin/env node
/**
 * Release claims and locks only for a clean worktree newly merged into the base branch.
 *
 * WHY A MERGE IS THE RIGHT TRIGGER
 * --------------------------------
 * A chat that has merged its branch to main and then stopped leaves its claims and file
 * locks behind, because nothing else ever took them back. They are leases, so they do
 * expire — but the expiry is measured in hours, and in the meantime every other agent is
 * refused the files that work actually finished on. The symptom is a board that reports a
 * file held by a task that no longer exists, and no command that will say so.
 *
 * A merge identifies the work whose claim is now complete, but a later merge must not
 * sweep every older branch already on main. The hook therefore runs only on the base
 * branch and considers branches added since this exact base transition. `ORIG_HEAD` must
 * agree with the base branch reflog; if either is stale or unavailable, the transition is
 * reported as unproven and nothing is released. Each branch is checked against the single
 * base-tip snapshot captured before the sweep, so another landing cannot widen this pass.
 * Board heartbeat age is not used: a quiet editor can be live without running a swarm command.
 *
 * WHY IT NEVER USES `--force`
 * ---------------------------
 * The repo's rule is that a sweep may reclaim what lapsed but may NOT take a file from an
 * agent that is still writing — only the operator stops a chat (the `releaseFiles()` policy,
 * enforced by withholding `force`). This script enumerates only claims and locks owned by
 * the newly merged branch. A different identity's row is refused by the board.
 *
 * So nothing is forced. Each release is made as the MERGED BRANCH'S OWN IDENTITY, which is
 * the same string the board already keys on (identity is the branch,
 * not a session or a pid). Releasing as the owner needs no force at all, and a claim held
 * by a DIFFERENT agent is refused rather than taken (the holder check in `releaseFiles()`).
 *
 * THE LOAD-BEARING PART IS THE ENUMERATION, NOT THE ABSENCE OF `force`, and the difference
 * is worth being exact about because the two are easy to confuse. Adding `force: true` to
 * the two release calls below does NOT make this unsafe: it is never reached, because the
 * work being released is selected by `claimedBy: branch` and `locksHeldBy(branch)`, so a
 * row belonging to another agent is never in the list. Both facts were measured, not
 * assumed — `force: true` leaves every test here green, and only widening the enumeration
 * to `listIssues({})` and `liveLocks()` turns two of them red. That is the mutation to
 * re-run if this is ever refactored, because it is the one that reaches another agent's
 * work.
 *
 * WHAT QUALIFIES
 * --------------
 * A worktree is released only when all of these hold:
 *
 * 1. The hook is running on the base branch. `ORIG_HEAD` must match the prior base tip in
 *    that branch's reflog; otherwise each branch is reported with an unproven transition
 *    and nothing is released. A task checkout that merely fast-forwarded from main cannot
 *    sweep the board.
 * 2. The branch is an ancestor of the captured current base tip but not the previous base.
 *    This limits the sweep to work introduced by this merge and excludes a later concurrent
 *    landing. Duplicate branch checkouts are also refused because the board keys by branch.
 * 3. Its working tree is clean. A branch can be merged and then have uncommitted work
 *    added on top — a follow-up fix on the same branch — and that work is NOT on main.
 *    An index flag that hides edits (assume-unchanged, skip-worktree) counts as not clean.
 * 4. It is still the same checkout, of the same branch, at the tip the roster showed. All of
 *    this is asked again before every release, and the first doubt stops the rest.
 * 5. The branch's own reflog shows that it MADE its tip: a commit, merge commit,
 *    cherry-pick, revert, `git am` or rebase. Ancestry cannot tell a landed branch from a
 *    worktree created at, or fast-forwarded to, the new tip for its next task. A branch that
 *    only adopted somebody else's commit, or has no reflog, stays held until its lease ends.
 * 6. No Git operation is unfinished there and no stash was taken on the branch. Both are
 *    work that is not on main and that a clean `git status` does not show.
 * 7. Its directory still exists. A registration whose directory is gone has nothing to
 *    release and is `doctor`'s business, not this script's.
 *
 * Failures are REPORTED AND SWALLOWED. A merge has already happened by the time a post-merge
 * hook runs, so there is no useful way to fail one, and a hook that can block a landing is a
 * hook that will eventually stop someone landing. Every error goes to stderr and the process
 * exits 0.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { Board, resolveBoardDir } from './lib/agent-board/db.mjs';

import { isEntryPoint } from './lib/entrypoint.mjs';
import { readOperations } from './lib/git-operation-state.mjs';
import { assertNativeWslAdopt, assertNativeWslCheckout, isWslRuntime } from './lib/wsl-task-fleet.mjs';

/** A hook or caller may export these, and they would point every query at another checkout. */
const REPOSITORY_OVERRIDES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_NAMESPACE',
];

function checkoutEnv() {
  const env = { ...process.env };
  for (const name of REPOSITORY_OVERRIDES) delete env[name];
  return env;
}

/**
 * Run git and return trimmed stdout, or null when git could not answer.
 *
 * Null rather than a throw on every failure: a missing worktree directory, a detached HEAD
 * and a repository mid-rebase all make some `git` subcommand fail, and none of them should
 * stop a merge. The caller treats null as "not releasable", which is the safe direction.
 */
function git(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      env: checkoutEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function wslCheckoutBlocker(cwd, options, { roster = false } = {}) {
  try {
    assertNativeWslCheckout(cwd, {
      ...options,
      env: checkoutEnv(),
      roster,
      warn: (message) => {
        throw new Error(message);
      },
    });
    return null;
  } catch (error) {
    return {
      code: roster ? 'wsl-roster-preflight' : 'wsl-checkout-preflight',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function wslPathBlocker(repoRoot, target, options, code) {
  try {
    assertNativeWslAdopt(repoRoot, target, options);
    return null;
  } catch (error) {
    return {
      code,
      message: `WSL path preflight refused: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function wslRosterBlocker(repoRoot, commonDir, options) {
  if (!options.wsl) return null;
  const code = 'wsl-roster-preflight';
  if (!commonDir) return { code, message: 'the native Git common directory could not be established' };
  const directory = path.join(commonDir, 'worktrees');
  const refused = wslPathBlocker(repoRoot, directory, options, code);
  if (refused) return refused;

  // Cleanup needs a complete enumeration. The shared helper can ignore a directory
  // Git would skip, but we need to distinguish unavailable metadata from no linked worktrees.
  const io = options.io ?? { accessSync, statSync };
  try {
    if (!io.statSync(directory).isDirectory()) return { code, message: 'the worktree roster is not a directory' };
    io.accessSync(directory, constants.R_OK | constants.X_OK);
  } catch (error) {
    if (error?.code !== 'ENOENT') return { code, message: 'the worktree roster directory cannot be read' };
  }
  return wslCheckoutBlocker(repoRoot, options, { roster: true });
}

function skippedCleanup(worktree, branch, { code, message }) {
  return { worktree: path.basename(worktree), branch: branch ?? '(unknown)', skipCode: code, skipped: message };
}

/** Untrimmed stdout for one checkout, so that paths and NUL records survive; null on failure. */
function gitRaw(args, cwd) {
  try {
    // A file system monitor answers for the working tree, and a stale one hides edits.
    return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd,
      env: checkoutEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/** One value on stdout, without only the newline git adds after it. */
const gitValue = (args, cwd) => gitRaw(args, cwd)?.replace(/\n$/, '') ?? null;

/**
 * Parsed `git worktree list --porcelain -z`, or null when it is not a well formed roster. A
 * repository always lists at least its own checkout, so an empty one is malformed too.
 */
export function parseRoster(text) {
  if (typeof text !== 'string' || !text.endsWith('\0\0')) return null;
  const records = [];
  for (const block of text.slice(0, -2).split('\0\0')) {
    const [first, ...fields] = block.split('\0');
    if (!first.startsWith('worktree ') || first === 'worktree ') return null;
    const value = (name) => fields.find((field) => field.startsWith(`${name} `))?.slice(name.length + 1) ?? null;
    const head = value('HEAD');
    if (!head && !fields.includes('bare')) return null;
    // `refs/heads/fix/x` -> `fix/x`, which is the form the board stores as an agent id.
    const branch = value('branch')?.replace(/^refs\/heads\//, '') ?? null;
    records.push({ path: first.slice('worktree '.length), head, branch });
  }
  return records;
}

const readRoster = (repoRoot) => parseRoster(gitRaw(['worktree', 'list', '--porcelain', '-z'], repoRoot));

function commonDirOf(cwd) {
  const dir = gitValue(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  return dir && existsSync(dir) ? realpathSync.native(dir) : null;
}

/** The checkout rooted at exactly `worktreePath`, or null when it cannot be established. */
function checkoutIdentity(worktreePath, commonDir) {
  const top = gitValue(['rev-parse', '--show-toplevel'], worktreePath);
  const gitDir = gitValue(['rev-parse', '--path-format=absolute', '--git-dir'], worktreePath);
  const common = commonDirOf(worktreePath);
  if (!top || !gitDir || !common || !existsSync(top)) return null;
  if (realpathSync.native(top) !== realpathSync.native(worktreePath)) return null;
  if (commonDir && common !== commonDir) return null;
  return [realpathSync.native(top), gitDir, common].join('\0');
}

/** Reflog actions that create a commit, unlike `branch:`, `reset:` or a fast-forward. */
const COMMIT_MADE =
  /^(?:commit(?: \([^)]*\))?: |(?:cherry-pick|revert|am): (?!fast-forward$)|(?:merge|pull)\b.*: Merge made by )/;

/**
 * Whether the branch's own reflog records it making `tip`.
 *
 * A rebase counts only when it moved the branch somewhere other than the commit it was
 * rebased onto; a rebase with nothing to replay is a fast-forward by another name.
 */
function madeOwnTip({ branch, tip, worktreePath }) {
  const log = gitRaw(
    ['log', '-g', '--no-show-signature', '--format=%H %gs', `refs/heads/${branch}`, '--'],
    worktreePath
  );
  if (!tip || !log) return false;
  const entries = log.split('\n').map((line) => {
    const space = line.indexOf(' ');
    return space < 0 ? { sha: line, action: '' } : { sha: line.slice(0, space), action: line.slice(space + 1) };
  });
  return entries.some(({ sha, action }, index) => {
    if (sha !== tip || entries[index + 1]?.sha === sha) return false;
    const rebasedOnto = /\(finish\): \S+ onto ([0-9a-f]+)$/.exec(action)?.[1];
    return rebasedOnto ? rebasedOnto !== sha : COMMIT_MADE.test(action);
  });
}

/** Work a clean `git status` hides: an unfinished Git operation, or a stash from this branch. */
function hiddenWorkBlocker(branch, cwd) {
  const gitDir = gitValue(['rev-parse', '--path-format=absolute', '--git-dir'], cwd);
  if (!gitDir) return { code: 'operation-unreadable', message: `${branch} Git operation state could not be read` };
  // A lone AUTO_MERGE (`operation: null`) is routinely left behind by finished rebases.
  // `sequencer` outlives CHERRY_PICK_HEAD when a stopped pick is reset with picks still left.
  const operation =
    readOperations(gitDir).find((found) => found.operation)?.operation ??
    (existsSync(path.join(gitDir, 'sequencer')) ? 'cherry-pick or revert sequence' : null);
  if (operation) {
    return { code: 'operation-in-progress', message: `${branch} has an unfinished ${operation}` };
  }
  // All worktrees share one stash, so match the branch Git wrote into the entry.
  const stashes = gitRaw(['stash', 'list', '--no-show-signature', '--format=%gs%n%s'], cwd);
  if (stashes === null) return { code: 'stash-unreadable', message: `${branch} stash could not be read` };
  if (stashes.split('\n').some((line) => line.startsWith(`WIP on ${branch}: `) || line.startsWith(`On ${branch}: `))) {
    return { code: 'stashed-work', message: `${branch} has work in the stash` };
  }
  return null;
}

/**
 * Why this checkout is no longer provably `branch` at the pinned tip with every change
 * visible, or null. Asked again before each release, because a release is not taken back.
 */
function custodyBlocker(pin) {
  const { worktreePath, branch, tip, commonDir, wslPreflight } = pin;
  const refused = wslCheckoutBlocker(worktreePath, wslPreflight);
  if (refused) return refused;
  const identity = checkoutIdentity(worktreePath, commonDir);
  pin.identity ??= identity;
  if (!identity || identity !== pin.identity) {
    return { code: 'identity-changed', message: `${branch}: its directory is not the checkout that was examined` };
  }
  if (gitValue(['symbolic-ref', '--quiet', 'HEAD'], worktreePath) !== `refs/heads/${branch}`) {
    return { code: 'head-changed', message: `${branch} is no longer checked out there` };
  }
  if (!tip || gitValue(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], worktreePath) !== tip) {
    return { code: 'tip-moved', message: `${branch} moved after it was examined` };
  }
  // A merge that keeps our side leaves the status empty while it is still unfinished.
  // Asked of the file, because a tag or branch named MERGE_HEAD would answer a revision query.
  const mergeHead = gitValue(['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'], worktreePath);
  if (mergeHead === null || existsSync(mergeHead)) {
    return { code: 'merge-in-progress', message: `${branch} has a merge in progress` };
  }
  const index = gitRaw(['ls-files', '-v', '-z'], worktreePath);
  if (index === null) return { code: 'index-unreadable', message: `${branch} index could not be read` };
  // `H` is an ordinary tracked file. Lower case is assume-unchanged, `S` skip-worktree.
  if (index.split('\0').some((entry) => entry !== '' && !entry.startsWith('H '))) {
    return { code: 'index-flags', message: `${branch} has index entries that can hide changes (git ls-files -v)` };
  }
  const status = dirtyState(worktreePath);
  if (status === null) return { code: 'status-unreadable', message: `${branch} working-tree status could not be read` };
  if (status !== '') return { code: 'dirty', message: `${branch} working tree is dirty` };
  return hiddenWorkBlocker(branch, worktreePath);
}

function isAncestor(ancestor, descendant, cwd) {
  const result = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd,
    env: checkoutEnv(),
    stdio: 'ignore',
  });
  if (result.error || result.signal || result.status === null) return null;
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  return null;
}

function previousBaseForMerge(repoRoot, base, baseTip) {
  const recordedPreviousBase = git(['rev-parse', '--verify', '--end-of-options', 'ORIG_HEAD^{commit}'], repoRoot);
  const reflogPreviousBase = git(['rev-parse', '--verify', '--end-of-options', `${base}@{1}^{commit}`], repoRoot);
  if (
    !recordedPreviousBase ||
    recordedPreviousBase !== reflogPreviousBase ||
    isAncestor(recordedPreviousBase, baseTip, repoRoot) !== true
  ) {
    return null;
  }
  return recordedPreviousBase;
}

/**
 * Why this worktree is or is not releasable. Null means releasable.
 *
 * Returns `{ code, message }` rather than the message alone, because the message is
 * prose with the branch and the base interpolated into it — which is right for a human
 * and useless for counting. A repository with thirty worktrees has a different message
 * for every one of them, so a report that grouped on the string printed thirty lines
 * where four would do. `code` is the stable half, and it is what `formatReport` buckets on.
 */
export function releaseBlocker({
  worktreePath,
  branch,
  base,
  dirtyOutput = null,
  exists = true,
  previousBase = null,
  currentBase = base,
  duplicateBranch = false,
  tip = null,
  readDirty = null,
}) {
  if (!exists) return { code: 'directory-gone', message: 'the worktree directory is gone' };
  if (!branch) {
    return { code: 'detached', message: 'HEAD is detached, so there is no branch to have merged' };
  }
  if (branch === base) return { code: 'base-branch', message: 'this is the base branch itself' };
  if (duplicateBranch) {
    return { code: 'duplicate-branch-worktree', message: `${branch} is checked out in multiple worktrees` };
  }
  // The pinned commit when there is one; otherwise the branch ref, never a tag of the same name.
  const subject = tip ?? `refs/heads/${branch}`;
  const merged = isAncestor(subject, currentBase, worktreePath);
  if (merged === null) {
    return { code: 'ancestry-unreadable', message: `Git could not verify whether ${branch} is on ${base}` };
  }
  if (!merged) {
    return { code: 'not-on-base', message: `${branch} is not on ${base} yet` };
  }
  // Read here, so that the many branches that are not on the base cost no status run.
  const status = readDirty ? readDirty() : dirtyOutput;
  if (typeof status !== 'string') {
    return { code: 'status-unreadable', message: `${branch} working-tree status could not be read` };
  }
  if (status !== '') {
    return { code: 'dirty', message: `${branch} is on ${base} but its working tree is dirty` };
  }
  if (!previousBase) {
    return { code: 'base-transition-unproven', message: `the previous ${base} tip could not be established` };
  }
  const wasOnPreviousBase = isAncestor(subject, previousBase, worktreePath);
  if (wasOnPreviousBase === null) {
    return {
      code: 'previous-ancestry-unreadable',
      message: `Git could not verify whether ${branch} was already on ${base}`,
    };
  }
  if (wasOnPreviousBase)
    return { code: 'already-on-base', message: `${branch} was already on ${base} before this merge` };
  return null;
}

/** `git status --porcelain` for a worktree, or null when git could not answer. */
function dirtyState(worktreePath) {
  // Stated outright, so that a repository setting cannot hide untracked or submodule changes.
  return gitRaw(['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'], worktreePath);
}

/**
 * Release one worktree's claims and locks, as that branch.
 *
 * Returns a record of what was released and which foreign locks remain, or `{ skipped }`
 * with the reason it was not eligible. It never throws: a claim held by another agent is
 * left alone by the board's own check, and that is a refusal rather than an error.
 */
export function releaseWorktree(
  board,
  {
    worktreePath,
    branch,
    base,
    currentBase = base,
    dryRun = false,
    previousBase = null,
    duplicateBranch = false,
    tip = null,
    commonDir = null,
    wslPreflight,
  }
) {
  const refused = wslCheckoutBlocker(worktreePath, wslPreflight);
  if (refused) return skippedCleanup(worktreePath, branch, refused);
  const pin = {
    worktreePath,
    branch,
    commonDir,
    wslPreflight,
    tip:
      tip ??
      (branch ? gitValue(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], worktreePath) : null),
    identity: null,
  };
  const blocker = releaseBlocker({
    worktreePath,
    branch,
    base,
    currentBase,
    previousBase,
    duplicateBranch,
    tip: pin.tip,
    readDirty: () => dirtyState(worktreePath),
  });

  // Queried even when a blocker stopped the release, because "was NOT released" is only
  // actionable when the reader can see what is still being held. Without it the skip was
  // bare, and the case that matters most was indistinguishable from the case that does
  // not. Tree equality cannot prove that this branch was part of the base transition, so
  // an unmerged branch stays held and the report must show its claims and locks.
  //
  // Guarded on `branch`, not just on the blocker: `listIssues` treats a falsy `claimedBy`
  // as "no filter" (its own parameter default), so asking for a detached HEAD's holdings would name
  // every claim on the board as that worktree's.
  const claims = branch ? board.listIssues({ claimedBy: branch }) : [];
  const locks = branch ? board.locksHeldBy(branch) : [];
  const skip = ({ code, message }) => {
    const still = branch ? board.listIssues({ claimedBy: branch }) : [];
    const stillLocked = branch ? board.locksHeldBy(branch) : [];
    return {
      worktree: path.basename(worktreePath),
      branch,
      skipped: message,
      skipCode: code,
      held: { claims: still.map((c) => c.id), locks: stillLocked.map((l) => l.path) },
    };
  };
  if (blocker) return skip(blocker);

  if (claims.length === 0 && locks.length === 0) {
    return {
      worktree: path.basename(worktreePath),
      branch,
      skipped: 'nothing held',
      skipCode: 'nothing-held',
    };
  }
  const doubt = custodyBlocker(pin);
  if (doubt) return skip(doubt);
  // Asked once: custody holds the branch to this tip from here on.
  if (!madeOwnTip(pin)) {
    return skip({ code: 'no-landed-work', message: `${branch} has no record of making the commit it is on` });
  }
  if (dryRun) {
    return {
      worktree: path.basename(worktreePath),
      branch,
      wouldRelease: { claims: claims.map((c) => c.id), locks: locks.map((l) => l.path) },
    };
  }

  const releasedClaims = [];
  const releasedLocks = [];
  const retainedLocks = new Map();
  // A claim release can free its files too, so custody is asked before every call of either kind.
  let lost = null;
  const noteReleased = (paths = []) => {
    for (const p of paths) if (!releasedLocks.includes(p)) releasedLocks.push(p);
  };
  const releaseOne = (release) => {
    if (lost) return;
    try {
      lost = custodyBlocker(pin);
      if (lost) return;
      release();
    } catch (error) {
      // Another agent taking a claim, or a busy board. What was already released stays reported.
      lost = { code: 'board-refused', message: error instanceof Error ? error.message : String(error) };
    }
  };
  for (const claim of claims) {
    releaseOne(() => {
      const result = board.releaseClaim(claim.id, { agent: branch, reason: `merged into ${base}` });
      if (result.released) releasedClaims.push(claim.id);
      noteReleased(result.files_released);
      for (const lock of result.files_retained ?? []) {
        retainedLocks.set(`${lock.agent_id}\0${lock.path}`, lock);
      }
    });
  }
  // Release by path as the owner. `releaseFiles` reports and skips foreign rows without force.
  for (const lock of locks) {
    releaseOne(() => {
      const result = board.releaseFiles([lock.path], { agent: branch });
      noteReleased(result.released);
      for (const retained of result.blocked ?? []) {
        retainedLocks.set(`${retained.agent_id}\0${retained.path}`, retained);
      }
    });
  }
  if (lost && releasedClaims.length === 0 && releasedLocks.length === 0) return skip(lost);
  return {
    worktree: path.basename(worktreePath),
    branch,
    releasedClaims,
    releasedLocks,
    retainedLocks: [...retainedLocks.values()],
    ...(lost ? { stopped: lost.message } : {}),
  };
}

/**
 * Release every eligible worktree under `repoRoot`.
 *
 * Exported separately from the CLI so a test can drive it against a temp repository with a
 * real board, rather than asserting against a hand-built stub of one.
 */
export function releaseMerged({
  repoRoot = process.cwd(),
  base = 'main',
  dryRun = false,
  board = null,
  transition = null,
  roster = readRoster,
  wslPreflight,
} = {}) {
  const wslOptions = { ...wslPreflight, wsl: wslPreflight?.wsl ?? isWslRuntime() };
  const initialRefusal = wslCheckoutBlocker(repoRoot, wslOptions);
  if (initialRefusal) return [skippedCleanup(repoRoot, null, initialRefusal)];
  const currentBranch = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], repoRoot);
  // A pinned transition names both tips, so it does not depend on which branch this
  // checkout has attached (a detached designated main is supported) or on ORIG_HEAD.
  if (!transition && currentBranch !== base) {
    return [
      {
        worktree: path.basename(repoRoot),
        branch: currentBranch ?? '(detached)',
        skipped: `post-merge ran outside the ${base} branch`,
        skipCode: 'outside-base-branch',
      },
    ];
  }

  let baseTip;
  let previousBase;
  if (transition) {
    const tip = git(['rev-parse', '--verify', '--end-of-options', `${transition.newBase}^{commit}`], repoRoot);
    const previous = git(
      ['rev-parse', '--verify', '--end-of-options', `${transition.previousBase}^{commit}`],
      repoRoot
    );
    const currentBase = git(['rev-parse', '--verify', '--end-of-options', `refs/heads/${base}^{commit}`], repoRoot);
    const firstParent = tip ? git(['rev-parse', '--verify', '--end-of-options', `${tip}^1`], repoRoot) : null;
    // The claim is released only for a branch this exact landing brought in, so the
    // pinned tips must still describe the current single landing: the previous tip is
    // the new commit's first parent, and the new tip equals the current base.
    if (!tip || !previous || !currentBase || tip !== currentBase || firstParent !== previous) {
      return [
        {
          worktree: path.basename(repoRoot),
          branch: currentBranch ?? '(detached)',
          skipped: `the pinned ${base} transition is not a step on ${base}`,
          skipCode: 'pinned-transition-invalid',
        },
      ];
    }
    baseTip = tip;
    previousBase = previous;
  } else {
    baseTip = git(['rev-parse', `${base}^{commit}`], repoRoot);
    if (!baseTip) {
      return [
        {
          worktree: path.basename(repoRoot),
          branch: currentBranch,
          skipped: `the ${base} tip could not be read`,
          skipCode: 'base-unreadable',
        },
      ];
    }
    previousBase = previousBaseForMerge(repoRoot, base, baseTip);
  }

  // The optional cleanup is the first step that needs to list sibling worktrees.
  const commonDir = commonDirOf(repoRoot);
  const rosterRefusal = wslRosterBlocker(repoRoot, commonDir, wslOptions);
  if (rosterRefusal) return [skippedCleanup(repoRoot, currentBranch, rosterRefusal)];
  const worktrees = roster(repoRoot);
  if (!worktrees) {
    return [
      {
        worktree: path.basename(repoRoot),
        branch: currentBranch ?? '(detached)',
        skipped: 'the worktree roster could not be read or parsed, so no worktree was examined',
        skipCode: 'roster-unreadable',
      },
    ];
  }
  // Recheck the roster and its returned paths before opening the board or probing a checkout.
  const changedRoster = wslRosterBlocker(repoRoot, commonDir, wslOptions);
  if (changedRoster) return [skippedCleanup(repoRoot, currentBranch, changedRoster)];
  for (const worktree of worktrees) {
    const refused = wslPathBlocker(repoRoot, worktree.path, wslOptions, 'wsl-roster-preflight');
    if (refused) return [skippedCleanup(worktree.path, worktree.branch, refused)];
  }
  let owned = board;
  if (!owned) {
    // Use the same common directory as the worktree sweep on WSL. Resolving it again with
    // inherited hook overrides could select metadata outside the checkout just checked.
    const boardDir = wslOptions.wsl
      ? process.env.AGENT_BOARD_DIR || (commonDir && path.join(commonDir, 'agent-board'))
      : resolveBoardDir({ cwd: repoRoot });
    if (!boardDir) {
      return [
        skippedCleanup(repoRoot, currentBranch, {
          code: 'wsl-board-preflight',
          message: 'the native Git common directory for the board could not be established',
        }),
      ];
    }
    owned = new Board({ dir: boardDir });
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const refused = wslPathBlocker(process.cwd(), owned.path + suffix, wslOptions, 'wsl-board-preflight');
      if (refused) return [skippedCleanup(repoRoot, currentBranch, refused)];
    }
    // A hook can run in a checkout with no board. Cleanup never creates one.
    owned.open({ create: false });
  }
  const results = [];
  const branchCounts = new Map();
  for (const worktree of worktrees) {
    if (worktree.branch) branchCounts.set(worktree.branch, (branchCounts.get(worktree.branch) ?? 0) + 1);
  }
  for (const worktree of worktrees) {
    const refused = wslPathBlocker(repoRoot, worktree.path, wslOptions, 'wsl-roster-preflight');
    if (refused) {
      results.push(skippedCleanup(worktree.path, worktree.branch, refused));
      break;
    }
    // Existence is checked here rather than inside `releaseWorktree` because a missing
    // directory has to be answered before `git status` is run inside it: the whole point
    // of that branch is that there is nothing left to ask.
    if (!existsSync(worktree.path)) {
      results.push({
        worktree: path.basename(worktree.path),
        branch: worktree.branch,
        skipped: 'the worktree directory is gone',
        skipCode: 'directory-gone',
      });
      continue;
    }
    const sweep = () =>
      releaseWorktree(owned, {
        worktreePath: worktree.path,
        branch: worktree.branch,
        base,
        currentBase: baseTip,
        dryRun,
        previousBase,
        duplicateBranch: Boolean(worktree.branch && branchCounts.get(worktree.branch) > 1),
        tip: worktree.head,
        commonDir,
        wslPreflight: wslOptions,
      });
    try {
      results.push(sweep());
    } catch (error) {
      results.push({
        worktree: path.basename(worktree.path),
        branch: worktree.branch,
        skipped: `could not be examined: ${error instanceof Error ? error.message : String(error)}`,
        skipCode: 'examine-failed',
      });
    }
  }
  return results;
}

/**
 * The human-readable report, as an array of lines.
 *
 * Split in two on purpose. A repository with thirty-odd worktrees produces a `skipped`
 * for nearly all of them, and `nothing held` is the normal answer rather than news — so
 * printing one line each buried the two outcomes that need a human. This names every
 * worktree that HOLDS something and was not released, with the reason, and reduces the
 * rest to counts by reason.
 *
 * Exported separately from the CLI so a test can drive it over hand-built results, which
 * is the part with the arithmetic in it.
 */
export function formatReport(results, { dryRun = false } = {}) {
  const lines = [];
  const released = results.filter((r) => !r.skipped);
  for (const r of released) {
    const what = [
      r.releasedClaims?.length ? `claims ${r.releasedClaims.join(', ')}` : null,
      r.releasedLocks?.length ? `${r.releasedLocks.length} lock(s)` : null,
      r.retainedLocks?.length
        ? `foreign locks retained: ${r.retainedLocks.map((lock) => `${lock.path} by ${lock.agent_id}`).join(', ')}`
        : null,
      r.stopped ? `STOPPED before finishing: ${r.stopped}` : null,
    ]
      .filter(Boolean)
      .join(', ');
    lines.push(`merge-release: ${r.branch} — ${what}`);
  }

  const skipped = results.filter((r) => r.skipped);
  const incompleteCodes = [
    'roster-unreadable',
    'examine-failed',
    'wsl-checkout-preflight',
    'wsl-roster-preflight',
    'wsl-board-preflight',
  ];
  for (const r of skipped.filter((row) => incompleteCodes.includes(row.skipCode))) {
    lines.push(`merge-release: INCOMPLETE — ${r.branch}: ${r.skipped}; claims stay held`);
  }
  const heldBack = skipped.filter((r) => (r.held?.claims.length ?? 0) + (r.held?.locks.length ?? 0) > 0);
  if (heldBack.length > 0) {
    lines.push(`merge-release: ${heldBack.length} worktree(s) still HOLD something and were NOT released:`);
    for (const r of heldBack) {
      const what = [
        r.held.claims.length ? `${r.held.claims.length} claim(s)` : null,
        r.held.locks.length ? `${r.held.locks.length} lock(s)` : null,
      ]
        .filter(Boolean)
        .join(', ');
      lines.push(`merge-release:   ${r.branch} (${r.worktree}) — ${r.skipped}; still holds ${what}`);
    }
  }

  const quiet = skipped.filter((r) => !heldBack.includes(r));
  if (quiet.length > 0) {
    // Bucketed on `skipCode`, never on `skipped`: the message interpolates the branch, so
    // every unmerged worktree carries a different one and grouping on it prints a line each.
    // `skipCode` is absent only on a row this module did not build, and those fall together.
    const byReason = new Map();
    for (const r of quiet) {
      const key = r.skipCode ?? r.skipped;
      byReason.set(key, (byReason.get(key) ?? 0) + 1);
    }
    const summary = [...byReason].map(([reason, n]) => `${n} ${reason}`).join(', ');
    lines.push(`merge-release: ${quiet.length} skipped — ${summary}`);
  }

  lines.push(
    `merge-release: ${dryRun ? 'would release' : 'released'} ${released.length} of ${results.length} worktree(s)`
  );
  return lines;
}

function main() {
  const args = process.argv.slice(2);
  const flag = (name) => args.includes(`--${name}`);
  const baseArg = args.indexOf('--base');
  const base = baseArg >= 0 && args[baseArg + 1] ? args[baseArg + 1] : 'main';
  const dryRun = flag('dry-run');
  const json = flag('json');
  const readOption = (name) => {
    const option = `--${name}`;
    const matches = args.flatMap((arg, index) => (arg === option || arg.startsWith(`${option}=`) ? [index] : []));
    if (matches.length > 1) throw new Error(`--${name} may be provided only once`);
    if (matches.length === 0) return null;
    const argument = args[matches[0]];
    const value = argument === option ? args[matches[0] + 1] : argument.slice(option.length + 1);
    if (!value || value.startsWith('--')) throw new Error(`--${name} requires a commit`);
    return value;
  };
  let transition;
  try {
    const previousBase = readOption('previous-base');
    const newBase = readOption('new-base');
    if ((previousBase === null) !== (newBase === null)) {
      throw new Error('--previous-base and --new-base must be provided together');
    }
    transition = previousBase === null ? null : { previousBase, newBase };
  } catch (error) {
    console.error(`merge-release: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  let results;
  try {
    results = releaseMerged({ repoRoot: process.cwd(), base, dryRun, transition });
  } catch (err) {
    // Reported, not thrown. The merge is already recorded; refusing to finish over a
    // bookkeeping failure would be a much worse outcome than a stale lock.
    console.error(`merge-release: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }

  if (json) {
    console.log(JSON.stringify(results, null, 2));
    return 0;
  }
  for (const line of formatReport(results, { dryRun })) console.log(line);
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = main();
}
