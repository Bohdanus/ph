import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Board } from '../lib/agent-board/db.mjs';
import { formatReport, parseRoster, releaseBlocker, releaseMerged, releaseWorktree } from '../merge-release.mjs';

/**
 * These drive a REAL git repository with REAL worktrees and a REAL board.
 *
 * The subject of the whole script is a git fact — "is this branch on main" — and a stub
 * cannot falsify one. A test that handed `releaseWorktree` a fabricated `merged: true`
 * would pass no matter what the merge-base check did, which is the failure mode this file
 * exists to rule out. So every case below builds a repository, commits in it, and asks git.
 *
 * The budget is 20s because every test pays for a `git init`, a commit and a `worktree add`.
 * It is a BUDGET, not a threshold: it cannot turn a failing assertion green, it only decides
 * how long a test may run before the harness calls it. Measured at 3.7s for the file on a
 * warm machine, so this is 5x the real cost rather than a number tuned to today's load.
 */
vi.setConfig({ testTimeout: 20_000 });
vi.setConfig({ hookTimeout: 30_000 });

let dir;
let repo;
let boardDir;
let clock;
const openBoards = [];
const MERGE_RELEASE_CLI = join(import.meta.dirname, '../merge-release.mjs');

const git = (args, cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const isGitAncestor = (ancestor, descendant, cwd = repo) => {
  try {
    git(['merge-base', '--is-ancestor', ancestor, descendant], cwd);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
};

const identityFor = (agentId, worktree = repo, branch = agentId) => ({
  agentId,
  kind: 'kilo',
  worktree,
  branch,
  sessionId: `run-${agentId}`,
  pid: 4242,
  meta: {},
});

const boardFor = (agentId, worktree = repo) => {
  const board = new Board({ dir: boardDir, identity: identityFor(agentId, worktree), now: () => clock }).open();
  openBoards.push(board);
  return board;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'merge-release-test-'));
  repo = join(dir, 'repo');
  boardDir = join(dir, 'board');
  clock = Date.parse('2026-09-30T12:00:00.000Z');
  mkdirSync(repo, { recursive: true });

  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(repo, 'README.md'), 'base\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'base']);
});

afterEach(() => {
  while (openBoards.length > 0) openBoards.pop().close();
  rmSync(dir, { recursive: true, force: true });
});

/** A worktree on its own branch, optionally with a commit that is not on main. */
const makeWorktree = (name, { commit = false, dirty = false, fileName = 'file.txt' } = {}) => {
  const path = join(repo, '..', `wt-${name}`);
  git(['worktree', 'add', '-q', '-b', `feat/${name}`, path], repo);
  if (commit) {
    writeFileSync(join(path, fileName), `${name}\n`);
    execFileSync('git', ['add', '.'], { cwd: path });
    execFileSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-q', '-m', name], {
      cwd: path,
    });
  }
  if (dirty) writeFileSync(join(path, 'uncommitted.txt'), 'work in progress\n');
  return path;
};

describe('releaseBlocker — the facts a release requires', () => {
  const base = { base: 'main', worktreePath: repo, branch: 'feat/x' };

  it('refuses a worktree whose directory is gone', () => {
    expect(releaseBlocker({ ...base, exists: false })).toMatchObject({ code: 'directory-gone' });
    expect(releaseBlocker({ ...base, exists: false }).message).toMatch(/directory is gone/);
  });

  it('refuses a detached HEAD, which has no branch to have merged', () => {
    expect(releaseBlocker({ ...base, branch: null })).toMatchObject({ code: 'detached' });
    expect(releaseBlocker({ ...base, branch: null }).message).toMatch(/detached/);
  });

  it('refuses the base branch itself', () => {
    expect(releaseBlocker({ ...base, branch: 'main' })).toMatchObject({ code: 'base-branch' });
    expect(releaseBlocker({ ...base, branch: 'main' }).message).toMatch(/base branch/);
  });

  it('refuses a branch that is not on the base', () => {
    const path = makeWorktree('unmerged', { commit: true });
    const blocker = releaseBlocker({
      ...base,
      worktreePath: path,
      branch: 'feat/unmerged',
    });
    // The code is the stable half and the message the human half. Both are asserted because
    // `formatReport` buckets on the one and prints the other, so a change to either alone
    // is a change to what the report does.
    expect(blocker).toMatchObject({ code: 'not-on-base' });
    expect(blocker.message).toMatch(/not on main yet/);
  });

  it('refuses a merged branch whose working tree is dirty', () => {
    const path = makeWorktree('dirt', { commit: true, dirty: true });
    git(['merge', '-q', '--no-ff', '-m', 'land dirt', 'feat/dirt'], repo);
    const blocker = releaseBlocker({
      ...base,
      worktreePath: path,
      branch: 'feat/dirt',
      dirtyOutput: ' M uncommitted.txt',
    });
    expect(blocker).toMatchObject({ code: 'dirty' });
    expect(blocker.message).toMatch(/working tree is dirty/);
  });

  it('refuses a merged branch when working-tree status could not be read', () => {
    const path = makeWorktree('unreadable-status', { commit: true });
    git(['merge', '-q', '--no-ff', '-m', 'land unreadable status', 'feat/unreadable-status'], repo);
    expect(releaseBlocker({ ...base, worktreePath: path, branch: 'feat/unreadable-status' })).toMatchObject({
      code: 'status-unreadable',
    });
  });

  it('accepts a newly merged, clean worktree when the previous base is known', () => {
    const path = makeWorktree('ok', { commit: true });
    const previousBase = git(['rev-parse', 'main']);
    git(['merge', '-q', '--no-ff', '-m', 'land ok', 'feat/ok'], repo);
    expect(
      releaseBlocker({ ...base, worktreePath: path, branch: 'feat/ok', dirtyOutput: '', previousBase })
    ).toBeNull();
  });

  it('fails closed when the previous base transition is not supplied', () => {
    const path = makeWorktree('unknown-transition', { commit: true });
    git(['merge', '-q', '--no-ff', '-m', 'land unknown transition', 'feat/unknown-transition'], repo);
    expect(
      releaseBlocker({ ...base, worktreePath: path, branch: 'feat/unknown-transition', dirtyOutput: '' })
    ).toMatchObject({ code: 'base-transition-unproven' });
  });

  it('does not release an unmerged branch just because its tree matches an unrelated base advance', () => {
    const path = makeWorktree('identical-tree-unmerged', { commit: true, fileName: 'README.md' });
    const previousBase = git(['rev-parse', 'main']);
    const landedPath = makeWorktree('same-tree-landed', { fileName: 'README.md' });
    writeFileSync(join(landedPath, 'README.md'), 'identical-tree-unmerged\n');
    git(['add', 'README.md'], landedPath);
    git(['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-q', '-m', 'same tree landed'], landedPath);
    git(['merge', '-q', '--no-ff', '-m', 'land same tree', 'feat/same-tree-landed'], repo);
    const currentBase = git(['rev-parse', 'main']);

    expect(currentBase).not.toBe(previousBase);
    expect(git(['rev-parse', `${currentBase}^1`])).toBe(previousBase);
    expect(git(['rev-parse', 'feat/identical-tree-unmerged^{tree}'])).toBe(git(['rev-parse', `${currentBase}^{tree}`]));
    expect(git(['rev-parse', 'feat/same-tree-landed^{tree}'])).toBe(git(['rev-parse', `${currentBase}^{tree}`]));
    expect(isGitAncestor('feat/identical-tree-unmerged', currentBase)).toBe(false);
    expect(isGitAncestor('feat/same-tree-landed', currentBase)).toBe(true);

    expect(
      releaseBlocker({
        ...base,
        worktreePath: landedPath,
        branch: 'feat/same-tree-landed',
        dirtyOutput: '',
        previousBase,
        currentBase,
      })
    ).toBeNull();

    const blocker = releaseBlocker({
      ...base,
      worktreePath: path,
      branch: 'feat/identical-tree-unmerged',
      dirtyOutput: '',
      previousBase,
      currentBase,
    });
    expect(blocker).toMatchObject({ code: 'not-on-base' });
    expect(blocker.message).toMatch(/feat\/identical-tree-unmerged is not on main yet/);
  });

  it('distinguishes unreadable ancestry from a branch that is simply not merged', () => {
    expect(
      releaseBlocker({
        ...base,
        branch: 'feat/does-not-exist',
        dirtyOutput: '',
        previousBase: git(['rev-parse', 'main']),
      })
    ).toMatchObject({ code: 'ancestry-unreadable' });
  });
});

describe('releaseWorktree — releases as the branch, and only the branch', () => {
  it('releases the merged branch’s own claim and its file lock', () => {
    const path = makeWorktree('mine', { commit: true });
    const previousBase = git(['rev-parse', 'main']);
    const board = boardFor('feat/mine', path);
    // The board mints its own ids, so the claim is made against what it hands back rather
    // than against an id this test chose.
    const id = board.createIssue({ title: 'issue one' }).id;
    board.claimIssue(id, { leaseMs: 60_000 });
    board.holdFiles([join(path, 'src/thing.ts')], { issueId: id, leaseMs: 60_000 });

    git(['merge', '-q', '--no-ff', '-m', 'land mine', 'feat/mine'], repo);

    const result = releaseWorktree(board, { worktreePath: path, branch: 'feat/mine', base: 'main', previousBase });
    expect(result.releasedClaims).toEqual([id]);
    expect(board.listIssues({ claimedBy: 'feat/mine' })).toEqual([]);
    // The issue pairing releases its lock without a second path-level release by this script.
    // The assertion is on the end state: the path is free for the next agent.
    expect(board.locksHeldBy('feat/mine')).toEqual([]);
    expect(board.liveLocks().map((l) => l.path)).toEqual([]);
  });

  it('leaves another agent’s claim on the same file alone, without force', () => {
    // The rule this script exists to respect: a merge must never take a file from an agent
    // that is still writing. `--force` would, because it skips the ownership check on
    // every row for the path.
    const path = makeWorktree('shared', { commit: true });
    const previousBase = git(['rev-parse', 'main']);
    const theirs = boardFor('other/agent', path);
    theirs.holdFiles([join(path, 'src/contested.ts')], { leaseMs: 60_000 });

    git(['merge', '-q', '--no-ff', '-m', 'land shared', 'feat/shared'], repo);

    const mine = boardFor('feat/shared', path);
    const result = releaseWorktree(mine, {
      worktreePath: path,
      branch: 'feat/shared',
      base: 'main',
      previousBase,
    });
    expect(result.releasedLocks ?? []).toEqual([]);
    // Still held, by the agent that took it. This is the assertion that would break first
    // if anyone reached for `--force`, because force skips the ownership check entirely.
    expect(theirs.locksHeldBy('other/agent').map((l) => l.path)).toEqual(['src/contested.ts']);
  });

  it('reports a foreign live lock retained while releasing a merged claim', () => {
    const path = makeWorktree('retained', { commit: true });
    const previousBase = git(['rev-parse', 'main']);
    const theirs = boardFor('other/agent', path);
    const id = theirs.createIssue({ title: 'shared issue' }).id;
    theirs.holdFiles(['src/contested.ts'], { issueId: id, leaseMs: 60_000 });

    const mine = boardFor('feat/retained', path);
    mine.claimIssue(id, { leaseMs: 60_000 });
    git(['merge', '-q', '--no-ff', '-m', 'land retained', 'feat/retained'], repo);

    const result = releaseWorktree(mine, {
      worktreePath: path,
      branch: 'feat/retained',
      base: 'main',
      previousBase,
    });

    expect(result.retainedLocks).toEqual([{ path: 'src/contested.ts', agent_id: 'other/agent' }]);
    expect(theirs.checkPath('src/contested.ts', { agent: 'someone-else' }).free).toBe(false);
    expect(formatReport([result]).join('\n')).toContain('foreign locks retained: src/contested.ts by other/agent');
  });

  it('reports a foreign live lock blocked by path-level release', () => {
    const path = makeWorktree('path-retained', { commit: true });
    const previousBase = git(['rev-parse', 'main']);
    const mine = boardFor('feat/path-retained', path);
    const theirs = boardFor('other/agent', path);
    mine.holdFiles(['src/contested.ts'], { leaseMs: 60_000 });
    theirs.holdFiles(['src/contested.ts'], { leaseMs: 60_000, force: true });

    git(['merge', '-q', '--no-ff', '-m', 'land path-retained', 'feat/path-retained'], repo);

    const result = releaseWorktree(mine, {
      worktreePath: path,
      branch: 'feat/path-retained',
      base: 'main',
      previousBase,
    });

    expect(result.releasedLocks).toEqual(['src/contested.ts']);
    expect(result.retainedLocks).toEqual([{ path: 'src/contested.ts', agent_id: 'other/agent' }]);
    expect(theirs.checkPath('src/contested.ts', { agent: 'someone-else' }).free).toBe(false);
    expect(formatReport([result]).join('\n')).toContain('foreign locks retained: src/contested.ts by other/agent');
  });

  it('refuses a claim another agent holds, rather than taking it', () => {
    // The contested-CLAIM half of the same rule the lock test above covers. A lock is
    // released per path; a claim is a whole issue, and `--force` on `releaseClaim` would
    // hand another agent's live issue back to the queue — the shape the repo forbids
    // outright. Without this case the force mutation went green, because a board in these
    // tests had no claim it did not own.
    const path = makeWorktree('contested-claim', { commit: true });
    const theirs = boardFor('other/agent', path);
    const id = theirs.createIssue({ title: 'theirs' }).id;
    theirs.claimIssue(id, { leaseMs: 60_000 });

    git(['merge', '-q', '--no-ff', '-m', 'land contested', 'feat/contested-claim'], repo);

    const mine = boardFor('feat/contested-claim', path);
    // A sweep of the merged worktree runs; the claim belongs to somebody else.
    const results = releaseMerged({ repoRoot: repo, base: 'main', board: mine });
    const row = results.find((r) => r.branch === 'feat/contested-claim');

    // Nothing of theirs was released, and the issue is still claimed by them.
    expect(row.releasedClaims ?? []).toEqual([]);
    expect(theirs.listIssues({ claimedBy: 'other/agent' }).map((c) => c.id)).toEqual([id]);
  });

  it('reports “nothing held” rather than inventing a release', () => {
    const path = makeWorktree('idle', { commit: true });
    const previousBase = git(['rev-parse', 'main']);
    git(['merge', '-q', '--no-ff', '-m', 'land idle', 'feat/idle'], repo);
    const result = releaseWorktree(boardFor('feat/idle', path), {
      worktreePath: path,
      branch: 'feat/idle',
      base: 'main',
      previousBase,
    });
    expect(result.skipped).toMatch(/nothing held/);
  });

  it('--dry-run reports what it would release and changes nothing', () => {
    const path = makeWorktree('dry', { commit: true });
    const previousBase = git(['rev-parse', 'main']);
    const board = boardFor('feat/dry', path);
    const id = board.createIssue({ title: 'issue two' }).id;
    board.claimIssue(id, { leaseMs: 60_000 });
    git(['merge', '-q', '--no-ff', '-m', 'land dry', 'feat/dry'], repo);

    const result = releaseWorktree(board, {
      worktreePath: path,
      branch: 'feat/dry',
      base: 'main',
      previousBase,
      dryRun: true,
    });
    expect(result.wouldRelease.claims).toEqual([id]);
    expect(board.listIssues({ claimedBy: 'feat/dry' }).map((c) => c.id)).toEqual([id]);
  });
});

describe('releaseMerged — the whole sweep a merge triggers', () => {
  it('releases a merged worktree and skips an unmerged one', () => {
    const landed = makeWorktree('landed', { commit: true });
    const pending = makeWorktree('pending', { commit: true });
    const board = boardFor('sweeper', repo);
    const landedId = board.createIssue({ title: 'landed' }).id;
    const pendingId = board.createIssue({ title: 'pending' }).id;
    boardFor('feat/landed', landed).claimIssue(landedId, { leaseMs: 60_000 });
    boardFor('feat/pending', pending).claimIssue(pendingId, { leaseMs: 60_000 });

    git(['merge', '-q', '--no-ff', '-m', 'land it', 'feat/landed'], repo);

    const results = releaseMerged({ repoRoot: repo, base: 'main', board });
    const byBranch = Object.fromEntries(results.map((r) => [r.branch, r]));

    expect(byBranch['feat/landed'].releasedClaims).toEqual([landedId]);
    expect(byBranch['feat/pending'].skipped).toMatch(/not on main yet/);
    // The pending task keeps its claim, which is the whole point of gating on git facts.
    expect(board.listIssues({ claimedBy: 'feat/pending' }).map((c) => c.id)).toEqual([pendingId]);
  });

  it('recognizes a fast-forward base transition from the reflog', () => {
    const candidate = makeWorktree('fast-forward', { commit: true });
    const owner = boardFor('feat/fast-forward', candidate);
    const id = owner.createIssue({ title: 'fast-forward landing' }).id;
    owner.claimIssue(id, { leaseMs: 60_000 });

    git(['merge', '--ff-only', 'feat/fast-forward'], repo);
    const results = releaseMerged({ repoRoot: repo, base: 'main', board: owner });
    const row = results.find((result) => result.branch === 'feat/fast-forward');

    expect(row.releasedClaims).toEqual([id]);
    expect(owner.listIssues({ claimedBy: 'feat/fast-forward' })).toEqual([]);
  });

  describe('a pinned transition, as a compare-and-swap landing supplies it', () => {
    // A CAS landing moves main with update-ref and runs no merge in the checkout, so
    // ORIG_HEAD still names something older and the hook-style proof is unavailable.
    const landByUpdateRef = (branch) => {
      const previous = git(['rev-parse', 'main']);
      const next = git(['rev-parse', branch]);
      git(['update-ref', 'refs/heads/main', next, previous]);
      return { previous, next };
    };

    it('releases the landed branch’s claim and leaves a branch that has not landed', () => {
      const landed = makeWorktree('cas-landed', { commit: true });
      const pending = makeWorktree('cas-pending', { commit: true, fileName: 'other.txt' });
      const landedOwner = boardFor('feat/cas-landed', landed);
      const pendingOwner = boardFor('feat/cas-pending', pending);
      const landedId = landedOwner.createIssue({ title: 'cas landing' }).id;
      const pendingId = pendingOwner.createIssue({ title: 'not landed' }).id;
      landedOwner.claimIssue(landedId, { leaseMs: 60_000 });
      pendingOwner.claimIssue(pendingId, { leaseMs: 60_000 });
      const { previous, next } = landByUpdateRef('feat/cas-landed');

      // Without the transition the release cannot prove the step and holds the claim.
      const unproven = releaseMerged({ repoRoot: repo, base: 'main', board: landedOwner });
      expect(unproven.find((r) => r.branch === 'feat/cas-landed')).toMatchObject({
        skipCode: 'base-transition-unproven',
      });
      expect(landedOwner.listIssues({ claimedBy: 'feat/cas-landed' }).map((i) => i.id)).toEqual([landedId]);

      const results = releaseMerged({
        repoRoot: repo,
        base: 'main',
        board: landedOwner,
        transition: { previousBase: previous, newBase: next },
      });
      const byBranch = Object.fromEntries(results.map((r) => [r.branch, r]));

      expect(byBranch['feat/cas-landed'].releasedClaims).toEqual([landedId]);
      expect(byBranch['feat/cas-pending']).toMatchObject({ skipCode: 'not-on-base' });
      expect(landedOwner.listIssues({ claimedBy: 'feat/cas-landed' })).toEqual([]);
      expect(pendingOwner.listIssues({ claimedBy: 'feat/cas-pending' }).map((i) => i.id)).toEqual([pendingId]);
    });

    it('works when the designated main checkout is detached', () => {
      const landed = makeWorktree('cas-detached', { commit: true });
      const owner = boardFor('feat/cas-detached', landed);
      const id = owner.createIssue({ title: 'detached main landing' }).id;
      owner.claimIssue(id, { leaseMs: 60_000 });
      git(['checkout', '-q', '--detach'], repo);
      const { previous, next } = landByUpdateRef('feat/cas-detached');

      const results = releaseMerged({
        repoRoot: repo,
        base: 'main',
        board: owner,
        transition: { previousBase: previous, newBase: next },
      });

      expect(results.find((r) => r.branch === 'feat/cas-detached').releasedClaims).toEqual([id]);
    });

    it('skips a branch that was already on main before this landing', () => {
      const older = makeWorktree('cas-older', { commit: true });
      const newer = makeWorktree('cas-newer', { commit: true, fileName: 'newer.txt' });
      const olderOwner = boardFor('feat/cas-older', older);
      const newerOwner = boardFor('feat/cas-newer', newer);
      const olderId = olderOwner.createIssue({ title: 'landed earlier' }).id;
      const newerId = newerOwner.createIssue({ title: 'landing now' }).id;
      olderOwner.claimIssue(olderId, { leaseMs: 60_000 });
      newerOwner.claimIssue(newerId, { leaseMs: 60_000 });
      git(['merge', '-q', '--no-ff', '-m', 'land older branch', 'feat/cas-older'], repo);
      const previous = git(['rev-parse', 'main']);
      // A landing commit with main and the branch as parents, written without a merge in the checkout.
      const tree = git(['merge-tree', '--write-tree', previous, 'feat/cas-newer']);
      const merged = git(['commit-tree', tree, '-p', previous, '-p', 'feat/cas-newer', '-m', 'cas land newer']);
      git(['update-ref', 'refs/heads/main', merged, previous]);

      const results = releaseMerged({
        repoRoot: repo,
        base: 'main',
        board: newerOwner,
        transition: { previousBase: previous, newBase: merged },
      });
      const byBranch = Object.fromEntries(results.map((r) => [r.branch, r]));

      expect(byBranch['feat/cas-older']).toMatchObject({ skipCode: 'already-on-base' });
      expect(byBranch['feat/cas-newer'].releasedClaims).toEqual([newerId]);
      expect(olderOwner.listIssues({ claimedBy: 'feat/cas-older' }).map((i) => i.id)).toEqual([olderId]);
    });

    it('refuses a transition that is not a step on main and releases nothing', () => {
      const landed = makeWorktree('cas-bogus', { commit: true });
      const owner = boardFor('feat/cas-bogus', landed);
      const id = owner.createIssue({ title: 'bogus transition' }).id;
      owner.claimIssue(id, { leaseMs: 60_000 });
      const { previous, next } = landByUpdateRef('feat/cas-bogus');

      for (const transition of [
        { previousBase: next, newBase: previous }, // backwards
        { previousBase: previous, newBase: '0'.repeat(40) }, // unknown commit
      ]) {
        const results = releaseMerged({ repoRoot: repo, base: 'main', board: owner, transition });
        expect(results).toHaveLength(1);
        expect(results[0]).toMatchObject({ skipCode: 'pinned-transition-invalid' });
      }
      expect(owner.listIssues({ claimedBy: 'feat/cas-bogus' }).map((i) => i.id)).toEqual([id]);
    });

    it('requires the pinned new base to be the current tip and the previous base to be its first parent', () => {
      git(['commit', '--allow-empty', '-q', '-m', 'advance base before CAS']);
      const landed = makeWorktree('cas-exact-tip', { commit: true });
      const owner = boardFor('feat/cas-exact-tip', landed);
      const id = owner.createIssue({ title: 'exact transition' }).id;
      owner.claimIssue(id, { leaseMs: 60_000 });
      const { previous, next } = landByUpdateRef('feat/cas-exact-tip');
      const tree = git(['rev-parse', `${next}^{tree}`]);
      const later = git(['commit-tree', tree, '-p', next, '-m', 'later main tip']);
      git(['update-ref', 'refs/heads/main', later, next]);

      const staleTip = releaseMerged({
        repoRoot: repo,
        base: 'main',
        board: owner,
        transition: { previousBase: previous, newBase: next },
      });
      expect(staleTip).toMatchObject([{ skipCode: 'pinned-transition-invalid' }]);

      const earlier = git(['rev-parse', `${previous}^1`]);
      const nonAdjacent = releaseMerged({
        repoRoot: repo,
        base: 'main',
        board: owner,
        transition: { previousBase: earlier, newBase: later },
      });
      expect(nonAdjacent).toMatchObject([{ skipCode: 'pinned-transition-invalid' }]);

      const spanningResults = releaseMerged({
        repoRoot: repo,
        base: 'main',
        board: owner,
        transition: { previousBase: previous, newBase: later },
      });

      expect(spanningResults).toMatchObject([{ skipCode: 'pinned-transition-invalid' }]);
      expect(owner.listIssues({ claimedBy: 'feat/cas-exact-tip' }).map((issue) => issue.id)).toEqual([id]);
    });

    it('returns a nonzero exit code for malformed pinned transition arguments', () => {
      for (const args of [
        ['--previous-base'],
        ['--previous-base', 'a'.repeat(40), '--new-base'],
        ['--previous-base', 'a'.repeat(40), '--new-base', 'b'.repeat(40), '--new-base', 'c'.repeat(40)],
        ['--previous-base='],
        ['--previous-base=' + 'a'.repeat(40), '--previous-base=' + 'b'.repeat(40), '--new-base=' + 'c'.repeat(40)],
      ]) {
        const result = spawnSync(process.execPath, [MERGE_RELEASE_CLI, ...args], {
          cwd: repo,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        expect(result.status).toBe(2);
        expect(result.stderr).toContain('merge-release:');
      }
    });
  });

  it('never releases the main worktree’s own claim', () => {
    const board = boardFor('main', repo);
    const id = board.createIssue({ title: 'main work' }).id;
    board.claimIssue(id, { leaseMs: 60_000 });
    const results = releaseMerged({ repoRoot: repo, base: 'main', board });
    const mainRow = results.find((r) => r.branch === 'main');
    expect(mainRow.skipped).toMatch(/base branch/);
    expect(board.listIssues({ claimedBy: 'main' }).map((c) => c.id)).toEqual([id]);
  });

  it('does not sweep from a task worktree that fast-forwarded from main', () => {
    const landed = makeWorktree('older-landed', { commit: true });
    const taskPath = join(repo, '..', 'wt-task-sync');
    git(['worktree', 'add', '-q', '-b', 'task/sync', taskPath, 'main'], repo);

    const owner = boardFor('feat/older-landed', landed);
    const id = owner.createIssue({ title: 'older landed task' }).id;
    owner.claimIssue(id, { leaseMs: 60_000 });
    owner.holdFiles([join(landed, 'src/older.ts')], { issueId: id, leaseMs: 60_000 });

    git(['merge', '-q', '--no-ff', '-m', 'land older branch', 'feat/older-landed'], repo);
    git(['merge', '-q', 'main'], taskPath);

    const results = releaseMerged({ repoRoot: taskPath, base: 'main', board: owner });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ skipCode: 'outside-base-branch' });
    expect(owner.listIssues({ claimedBy: 'feat/older-landed' }).map((issue) => issue.id)).toEqual([id]);
    expect(owner.locksHeldBy('feat/older-landed')).toHaveLength(1);
  });

  it('skips an older already-merged branch during a later main merge', () => {
    const older = makeWorktree('older', { commit: true });
    const olderOwner = boardFor('feat/older', older);
    const olderId = olderOwner.createIssue({ title: 'already merged' }).id;
    olderOwner.claimIssue(olderId, { leaseMs: 60_000 });
    olderOwner.holdFiles([join(older, 'src/older.ts')], { issueId: olderId, leaseMs: 60_000 });
    git(['merge', '-q', '--no-ff', '-m', 'land older branch', 'feat/older'], repo);

    const newer = makeWorktree('newer', { commit: true });
    const newerOwner = boardFor('feat/newer', newer);
    const newerId = newerOwner.createIssue({ title: 'new merge' }).id;
    newerOwner.claimIssue(newerId, { leaseMs: 60_000 });
    git(['merge', '-q', '--no-ff', '-m', 'land newer branch', 'feat/newer'], repo);

    const results = releaseMerged({ repoRoot: repo, base: 'main', board: newerOwner });
    const byBranch = Object.fromEntries(results.map((result) => [result.branch, result]));

    expect(byBranch['feat/older']).toMatchObject({ skipCode: 'already-on-base' });
    expect(byBranch['feat/newer'].releasedClaims).toEqual([newerId]);
    expect(olderOwner.listIssues({ claimedBy: 'feat/older' }).map((issue) => issue.id)).toEqual([olderId]);
    expect(olderOwner.locksHeldBy('feat/older')).toHaveLength(1);
    expect(newerOwner.listIssues({ claimedBy: 'feat/newer' })).toEqual([]);
  });

  it('fails closed when ORIG_HEAD disagrees with the base reflog', () => {
    const candidate = makeWorktree('stale-orig-head', { commit: true });
    const owner = boardFor('feat/stale-orig-head', candidate);
    const id = owner.createIssue({ title: 'must stay held without a proven merge transition' }).id;
    owner.claimIssue(id, { leaseMs: 60_000 });
    git(['merge', '-q', '--no-ff', '-m', 'land stale ORIG_HEAD test', 'feat/stale-orig-head'], repo);

    git(['update-ref', 'ORIG_HEAD', git(['rev-parse', 'feat/stale-orig-head'])]);
    const results = releaseMerged({ repoRoot: repo, base: 'main', board: owner });
    const row = results.find((result) => result.branch === 'feat/stale-orig-head');

    expect(row).toMatchObject({ skipCode: 'base-transition-unproven' });
    expect(owner.listIssues({ claimedBy: 'feat/stale-orig-head' }).map((issue) => issue.id)).toEqual([id]);
  });

  it('releases a pinned-style prepared merge only after its commit lands on the base', () => {
    const candidate = makeWorktree('prepared', { commit: true });
    const owner = boardFor('feat/prepared', candidate);
    const id = owner.createIssue({ title: 'prepared landing' }).id;
    owner.claimIssue(id, { leaseMs: 60_000 });

    git(['merge', '--no-commit', '--no-ff', '--no-edit', 'feat/prepared'], repo);
    const prepared = releaseMerged({ repoRoot: repo, base: 'main', board: owner });
    const preparedRow = prepared.find((result) => result.branch === 'feat/prepared');
    expect(preparedRow).toMatchObject({ skipCode: 'not-on-base' });
    expect(owner.listIssues({ claimedBy: 'feat/prepared' }).map((issue) => issue.id)).toEqual([id]);

    git(['commit', '-q', '-m', 'record prepared landing'], repo);
    expect(git(['rev-parse', 'ORIG_HEAD'])).toBe(git(['rev-parse', 'main@{1}']));
    const committed = releaseMerged({ repoRoot: repo, base: 'main', board: owner });
    const committedRow = committed.find((result) => result.branch === 'feat/prepared');

    expect(committedRow.releasedClaims).toEqual([id]);
    expect(owner.listIssues({ claimedBy: 'feat/prepared' })).toEqual([]);
  });

  it('pins eligibility to the base tip captured before a concurrent later landing', () => {
    const first = makeWorktree('snapshot-first', { commit: true, fileName: 'snapshot-first.txt' });
    const later = makeWorktree('snapshot-later', { commit: true, fileName: 'snapshot-later.txt' });
    const firstOwner = boardFor('feat/snapshot-first', first);
    const laterOwner = boardFor('feat/snapshot-later', later);
    const firstId = firstOwner.createIssue({ title: 'first snapshot landing' }).id;
    const laterId = laterOwner.createIssue({ title: 'later concurrent landing' }).id;
    firstOwner.claimIssue(firstId, { leaseMs: 60_000 });
    laterOwner.claimIssue(laterId, { leaseMs: 60_000 });
    git(['merge', '-q', '--no-ff', '-m', 'land first snapshot branch', 'feat/snapshot-first'], repo);

    const originalListIssues = firstOwner.listIssues.bind(firstOwner);
    let concurrentMergeStarted = false;
    firstOwner.listIssues = (filters) => {
      if (!concurrentMergeStarted) {
        concurrentMergeStarted = true;
        git(['merge', '-q', '--no-ff', '-m', 'land concurrent later branch', 'feat/snapshot-later'], repo);
      }
      return originalListIssues(filters);
    };

    const results = releaseMerged({ repoRoot: repo, base: 'main', board: firstOwner });
    const byBranch = Object.fromEntries(results.map((result) => [result.branch, result]));

    expect(byBranch['feat/snapshot-first'].releasedClaims).toEqual([firstId]);
    expect(byBranch['feat/snapshot-later']).toMatchObject({ skipCode: 'not-on-base' });
    expect(laterOwner.listIssues({ claimedBy: 'feat/snapshot-later' }).map((issue) => issue.id)).toEqual([laterId]);
  });

  it('refuses release when one branch is checked out in multiple worktrees', () => {
    const candidate = makeWorktree('duplicated-branch', { commit: true });
    const duplicate = join(repo, '..', 'wt-duplicated-branch-again');
    git(['worktree', 'add', '-q', '--force', duplicate, 'feat/duplicated-branch'], repo);
    const owner = boardFor('feat/duplicated-branch', candidate);
    const id = owner.createIssue({ title: 'duplicate branch worktree claim' }).id;
    owner.claimIssue(id, { leaseMs: 60_000 });
    git(['merge', '-q', '--no-ff', '-m', 'land duplicated branch', 'feat/duplicated-branch'], repo);

    const results = releaseMerged({ repoRoot: repo, base: 'main', board: owner });
    const duplicateRows = results.filter((result) => result.branch === 'feat/duplicated-branch');

    expect(duplicateRows).toHaveLength(2);
    expect(duplicateRows.every((result) => result.skipCode === 'duplicate-branch-worktree')).toBe(true);
    expect(owner.listIssues({ claimedBy: 'feat/duplicated-branch' }).map((issue) => issue.id)).toEqual([id]);
  });

  it('survives a repository with no board at all', () => {
    // A hook runs on every merge, including in a checkout that never ran `swarm`. It must
    // report and move on rather than fail a merge that has already been recorded.
    const path = makeWorktree('noboard', { commit: true });
    git(['merge', '-q', '--no-ff', '-m', 'land noboard', 'feat/noboard'], repo);
    expect(() => releaseMerged({ repoRoot: repo, base: 'main', board: undefined })).toThrow(); // no board dir yet — the CLI layer catches this, and the test pins that it throws here
  });
});

const simulatedMountInfo =
  '1 0 0:1 / / rw - ext4 /dev/root rw\n2 1 0:2 / /merge-release-fixture-mount rw - 9p drvfs rw';

it('reports incomplete cleanup for a foreign caller before reading the worktree roster or board', () => {
  const roster = vi.fn();
  const board = { listIssues: vi.fn(), locksHeldBy: vi.fn() };
  const io = { lstatSync: vi.fn(() => ({ isSymbolicLink: () => false })) };
  const result = releaseMerged({
    repoRoot: '/merge-release-fixture-mount/not-a-native-checkout',
    roster,
    board,
    dryRun: true,
    wslPreflight: { wsl: true, mountInfo: simulatedMountInfo, io },
  });
  expect(result).toMatchObject([{ skipCode: 'wsl-checkout-preflight' }]);
  expect(io.lstatSync.mock.calls.flat()).not.toContain('/merge-release-fixture-mount');
  expect(roster).not.toHaveBeenCalled();
  expect(board.listIssues).not.toHaveBeenCalled();
  expect(formatReport(result, { dryRun: true }).join('\n')).toMatch(/INCOMPLETE.*claims stay held/);
});

describe.skipIf(process.platform === 'win32')('post-merge cleanup under the WSL preflight', () => {
  function landed() {
    const branch = 'feat/wsl-preflight';
    const checkout = makeWorktree('wsl-preflight', { commit: true });
    const previousBase = git(['rev-parse', 'main']);
    git(['merge', '-q', '--no-ff', '-m', 'land wsl-preflight', branch]);
    const transition = { previousBase, newBase: git(['rev-parse', 'main']) };
    const board = boardFor(branch, checkout);
    const id = board.createIssue({ title: 'hold during incomplete cleanup' }).id;
    board.claimIssue(id, { leaseMs: 60_000 });
    board.holdFiles([join(checkout, 'src/held.ts')], { issueId: id, leaseMs: 60_000 });
    const firstRoster = () =>
      parseRoster(execFileSync('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: repo, encoding: 'utf8' }));
    const gitDir = git(['rev-parse', '--absolute-git-dir'], checkout);
    const wslPreflight = { wsl: true, mountInfo: simulatedMountInfo };
    return { board, branch, checkout, firstRoster, gitDir, id, transition, wslPreflight };
  }

  it.each(['gitdir', 'HEAD', 'locked'])('defers cleanup when the roster has an unreadable %s marker', (name) => {
    const { board, branch, gitDir, id, transition, wslPreflight } = landed();
    const roster = vi.fn();
    const marker = join(gitDir, name);
    const io = {
      ...fs,
      statSync: (file) => (file === marker ? { isFile: () => false, isDirectory: () => false } : fs.statSync(file)),
      readFileSync: vi.fn(fs.readFileSync),
    };
    const result = releaseMerged({ repoRoot: repo, board, transition, roster, wslPreflight: { ...wslPreflight, io } });
    expect(result).toMatchObject([{ skipCode: 'wsl-roster-preflight' }]);
    expect(roster).not.toHaveBeenCalled();
    expect(io.readFileSync.mock.calls.some(([file]) => file === marker)).toBe(false);
    expect(board.listIssues({ claimedBy: branch }).map((issue) => issue.id)).toEqual([id]);
    expect(board.locksHeldBy(branch)).toHaveLength(1);
    expect(git(['rev-parse', 'main'])).toBe(transition.newBase);
  });

  it('rechecks native roster metadata after listing it, before considering releases', () => {
    const { board, branch, firstRoster, gitDir, id, transition, wslPreflight } = landed();
    let listed = false;
    const roster = vi.fn(() => {
      const records = firstRoster();
      listed = true;
      return records;
    });
    const backlink = join(gitDir, 'gitdir');
    const io = {
      ...fs,
      readFileSync: (file, ...args) =>
        listed && file === backlink
          ? '/merge-release-fixture-mount/retired-checkout/.git\n'
          : fs.readFileSync(file, ...args),
      lstatSync: vi.fn(fs.lstatSync),
    };
    const result = releaseMerged({ repoRoot: repo, board, transition, roster, wslPreflight: { ...wslPreflight, io } });
    expect(roster).toHaveBeenCalledOnce();
    expect(result).toMatchObject([{ skipCode: 'wsl-roster-preflight' }]);
    expect(io.lstatSync.mock.calls.some(([file]) => file.startsWith('/merge-release-fixture-mount'))).toBe(false);
    expect(board.listIssues({ claimedBy: branch }).map((issue) => issue.id)).toEqual([id]);
    expect(board.locksHeldBy(branch)).toHaveLength(1);
  });

  it('reports an inaccessible roster as incomplete before listing any worktrees', () => {
    const { board, branch, gitDir, id, transition, wslPreflight } = landed();
    const roster = vi.fn();
    const directory = join(gitDir, '..');
    const io = {
      ...fs,
      accessSync: (file, mode) => {
        if (file === directory) throw Object.assign(new Error('unreadable roster'), { code: 'EACCES' });
        fs.accessSync(file, mode);
      },
    };
    const result = releaseMerged({ repoRoot: repo, board, transition, roster, wslPreflight: { ...wslPreflight, io } });
    expect(result).toMatchObject([
      { skipCode: 'wsl-roster-preflight', skipped: expect.stringContaining('directory cannot be read') },
    ]);
    expect(roster).not.toHaveBeenCalled();
    expect(board.listIssues({ claimedBy: branch }).map((issue) => issue.id)).toEqual([id]);
    expect(board.locksHeldBy(branch)).toHaveLength(1);
  });

  it('keeps claims when native roster metadata is incomplete', () => {
    const { board, branch, gitDir, id, transition, wslPreflight } = landed();
    const roster = vi.fn();
    const backlink = join(gitDir, 'gitdir');
    const io = { ...fs, readFileSync: (file, ...args) => (file === backlink ? '' : fs.readFileSync(file, ...args)) };
    const result = releaseMerged({ repoRoot: repo, board, transition, roster, wslPreflight: { ...wslPreflight, io } });
    expect(result).toMatchObject([
      { skipCode: 'wsl-roster-preflight', skipped: expect.stringContaining('incomplete') },
    ]);
    expect(roster).not.toHaveBeenCalled();
    expect(board.listIssues({ claimedBy: branch }).map((issue) => issue.id)).toEqual([id]);
    expect(board.locksHeldBy(branch)).toHaveLength(1);
  });

  it('rechecks each worktree before probing it after a prior board read', () => {
    const { board, branch, checkout, id, transition, wslPreflight } = landed();
    let examinedMain = false;
    const fakeLink = realpathSync(checkout);
    const io = {
      ...fs,
      lstatSync: vi.fn((file) =>
        examinedMain && file === fakeLink ? { isSymbolicLink: () => true } : fs.lstatSync(file)
      ),
      readlinkSync: (file) =>
        examinedMain && file === fakeLink ? '/merge-release-fixture-mount/retired-checkout' : fs.readlinkSync(file),
    };
    const realList = board.listIssues.bind(board);
    vi.spyOn(board, 'listIssues').mockImplementation((opts) => {
      if (opts.claimedBy === 'main') examinedMain = true;
      return realList(opts);
    });
    try {
      const result = releaseMerged({ repoRoot: repo, board, transition, wslPreflight: { ...wslPreflight, io } });
      expect(result.find((row) => row.branch === branch)).toMatchObject({ skipCode: 'wsl-roster-preflight' });
      expect(io.lstatSync.mock.calls.some(([file]) => file.startsWith('/merge-release-fixture-mount'))).toBe(false);
      expect(board.listIssues({ claimedBy: branch }).map((issue) => issue.id)).toEqual([id]);
      expect(board.locksHeldBy(branch)).toHaveLength(1);
    } finally {
      vi.mocked(board.listIssues).mockRestore();
    }
  });

  it('defers before opening a configured board if its database resolves to a Windows mount', () => {
    const { board, branch, id, transition, wslPreflight } = landed();
    const boardFile = join(realpathSync(boardDir), 'board.db');
    const io = {
      ...fs,
      lstatSync: vi.fn((file) => (file === boardFile ? { isSymbolicLink: () => true } : fs.lstatSync(file))),
      readlinkSync: (file) =>
        file === boardFile ? '/merge-release-fixture-mount/retired-board/board.db' : fs.readlinkSync(file),
    };
    vi.stubEnv('AGENT_BOARD_DIR', boardDir);
    const open = vi.spyOn(Board.prototype, 'open');
    try {
      const result = releaseMerged({ repoRoot: repo, transition, wslPreflight: { ...wslPreflight, io } });
      expect(result).toMatchObject([{ skipCode: 'wsl-board-preflight' }]);
      expect(open).not.toHaveBeenCalled();
      expect(io.lstatSync.mock.calls.some(([file]) => file.startsWith('/merge-release-fixture-mount'))).toBe(false);
      expect(board.listIssues({ claimedBy: branch }).map((issue) => issue.id)).toEqual([id]);
    } finally {
      open.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('opens the board for the examined common directory despite an inherited Git override', () => {
    boardDir = join(repo, '.git', 'agent-board');
    clock = Date.now();
    const { branch, id, transition, wslPreflight } = landed();
    const unrelated = join(dir, 'unrelated-git');
    mkdirSync(unrelated);
    vi.stubEnv('AGENT_BOARD_DIR', '');
    vi.stubEnv('GIT_COMMON_DIR', unrelated);
    const openBoard = Board.prototype.open;
    const open = vi.spyOn(Board.prototype, 'open').mockImplementation(function (options) {
      const board = openBoard.call(this, options);
      openBoards.push(board);
      return board;
    });
    try {
      const results = releaseMerged({ repoRoot: repo, transition, wslPreflight });
      expect(results.find((result) => result.branch === branch)).toMatchObject({
        releasedClaims: [id],
        releasedLocks: ['src/held.ts'],
      });
    } finally {
      open.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('releases the eligible claim and lock with a native roster and current pinned transition', () => {
    const { board, branch, id, transition, wslPreflight } = landed();
    const results = releaseMerged({ repoRoot: repo, board, transition, wslPreflight });
    expect(results.find((result) => result.branch === branch)).toMatchObject({
      releasedClaims: [id],
      releasedLocks: ['src/held.ts'],
    });
    expect(board.locksHeldBy(branch)).toEqual([]);
  });
});

describe('release custody — the checkout must still be what was examined', () => {
  /** A merged, clean branch holding one claim and one file lock. */
  const landed = (name, options = {}) => {
    const path = makeWorktree(name, { commit: true, ...options });
    const previousBase = git(['rev-parse', 'main']);
    git(['merge', '-q', '--no-ff', '-m', `land ${name}`, `feat/${name}`], repo);
    const board = boardFor(`feat/${name}`, path);
    const id = board.createIssue({ title: 'custody' }).id;
    board.claimIssue(id, { leaseMs: 60_000 });
    board.holdFiles([join(path, 'src/held.ts')], { issueId: id, leaseMs: 60_000 });
    const request = { worktreePath: path, branch: `feat/${name}`, base: 'main', previousBase };
    return { id, path, board, previousBase, request };
  };
  const held = (board, name) => ({
    claims: board.listIssues({ claimedBy: `feat/${name}` }).length,
    locks: board.locksHeldBy(`feat/${name}`).length,
  });
  /** The board, with something happening to the repository during one of its calls. */
  const interfering = (board, method, happen) => {
    const calls = [];
    const wrapped = {};
    for (const name of ['listIssues', 'locksHeldBy', 'releaseClaim', 'releaseFiles']) {
      wrapped[name] = (...args) => {
        calls.push(name);
        const result = board[name](...args);
        if (name === method && calls.filter((call) => call === name).length === 1) happen();
        return result;
      };
    }
    return { board: wrapped, calls };
  };

  it.each(['--assume-unchanged', '--skip-worktree'])('keeps everything when %s can hide an edit', (flag) => {
    const { path, board, request } = landed('hidden');
    git(['update-index', flag, 'file.txt'], path);
    writeFileSync(join(path, 'file.txt'), 'follow-up that never landed\n');
    expect(git(['status', '--porcelain'], path)).toBe('');

    expect(releaseWorktree(board, request)).toMatchObject({ skipCode: 'index-flags' });
    expect(held(board, 'hidden')).toEqual({ claims: 1, locks: 1 });
  });

  it('sees untracked work that the repository configuration hides', () => {
    const { path, board, request } = landed('untracked');
    git(['config', 'status.showUntrackedFiles', 'no']);
    writeFileSync(join(path, 'new-work.txt'), 'not landed\n');

    expect(releaseWorktree(board, request)).toMatchObject({ skipCode: 'dirty' });
    expect(held(board, 'untracked')).toEqual({ claims: 1, locks: 1 });
  });

  it.each([
    ['the checkout switches branch', (path) => git(['switch', '-q', '-c', 'feat/elsewhere'], path), 'head-changed'],
    ['the branch advances', (path) => git(['commit', '-q', '--allow-empty', '-m', 'follow-up'], path), 'tip-moved'],
  ])('releases nothing when %s after it was examined', (_what, happen, skipCode) => {
    const { path, board, request } = landed('moving');
    const run = interfering(board, 'locksHeldBy', () => happen(path));

    expect(releaseWorktree(run.board, request)).toMatchObject({ skipCode });
    expect(run.calls).not.toContain('releaseClaim');
    expect(run.calls).not.toContain('releaseFiles');
    expect(held(board, 'moving')).toEqual({ claims: 1, locks: 1 });
  });

  it('stops at the first doubt and reports only what it completed', () => {
    const { id, path, board, request } = landed('partial');
    const run = interfering(board, 'releaseClaim', () => writeFileSync(join(path, 'late.txt'), 'late\n'));

    const result = releaseWorktree(run.board, request);

    expect(result).toMatchObject({ releasedClaims: [id], releasedLocks: ['src/held.ts'] });
    expect(result.stopped).toMatch(/dirty/);
    expect(run.calls).not.toContain('releaseFiles');
    expect(formatReport([result]).join('\n')).toMatch(/STOPPED before finishing/);
  });

  it('stops when work goes into the stash between two releases', () => {
    const { path, board, request } = landed('stashing');
    const run = interfering(board, 'releaseClaim', () => {
      writeFileSync(join(path, 'file.txt'), 'follow-up\n');
      git(['stash', 'push', '-q'], path);
    });

    expect(releaseWorktree(run.board, request).stopped).toMatch(/work in the stash/);
    expect(run.calls).not.toContain('releaseFiles');
  });

  it('does not promise in a dry run what it would refuse', () => {
    const { path, board, request } = landed('dry');
    git(['update-index', '--assume-unchanged', 'file.txt'], path);

    expect(releaseWorktree(board, { ...request, dryRun: true })).toMatchObject({ skipCode: 'index-flags' });
  });

  it('is not misled by a tag named MERGE_HEAD', () => {
    const { id, board, request } = landed('marker');
    git(['tag', 'MERGE_HEAD', 'main']);

    expect(releaseWorktree(board, request)).toMatchObject({ releasedClaims: [id] });
  });

  it('does not take a file system monitor word that nothing changed', () => {
    const { path, board, request } = landed('monitor');
    const monitor = join(dir, 'silent-monitor.sh');
    writeFileSync(monitor, '#!/bin/sh\nprintf "token\\0"\n', { mode: 0o755 });
    git(['config', 'core.fsmonitor', monitor]);
    git(['status'], path);
    git(['status'], path);
    writeFileSync(join(path, 'file.txt'), 'follow-up the monitor does not mention\n');

    expect(releaseWorktree(board, request)).toMatchObject({ skipCode: 'dirty' });
    expect(held(board, 'monitor')).toEqual({ claims: 1, locks: 1 });
  });

  it('refuses an unfinished merge that leaves the status empty', () => {
    const { path, board, request } = landed('merging');
    git(['switch', '-q', '-c', 'side'], path);
    git(['commit', '-q', '--allow-empty', '-m', 'side'], path);
    git(['switch', '-q', 'feat/merging'], path);
    git(['merge', '-q', '-s', 'ours', '--no-commit', '--no-ff', 'side'], path);

    expect(releaseWorktree(board, request)).toMatchObject({ skipCode: 'merge-in-progress' });
    expect(held(board, 'merging')).toEqual({ claims: 1, locks: 1 });
  });

  it('sees a changed submodule that is configured to be ignored', () => {
    const library = join(dir, 'library');
    mkdirSync(library);
    git(['init', '-q', '-b', 'main'], library);
    writeFileSync(join(library, 'lib.txt'), 'v1\n');
    git(['add', '.'], library);
    git(['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-q', '-m', 'v1'], library);
    const path = makeWorktree('sub');
    git(['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library, 'library'], path);
    git(['commit', '-q', '-m', 'add library'], path);
    const previousBase = git(['rev-parse', 'main']);
    git(['merge', '-q', '--no-ff', '-m', 'land sub', 'feat/sub'], repo);
    const board = boardFor('feat/sub', path);
    board.claimIssue(board.createIssue({ title: 'sub' }).id, { leaseMs: 60_000 });
    git(['config', 'submodule.library.ignore', 'all']);
    writeFileSync(join(path, 'library', 'lib.txt'), 'not landed\n');

    const result = releaseWorktree(board, { worktreePath: path, branch: 'feat/sub', base: 'main', previousBase });

    expect(result).toMatchObject({ skipCode: 'dirty' });
  });

  /** A separate repository with the same branch at the same tip. */
  const cloneOf = (name) => {
    const clone = join(dir, `clone-${name}`);
    git(['clone', '-q', '--branch', `feat/${name}`, repo, clone], dir);
    return clone;
  };

  it('refuses a checkout of another repository standing at the path', () => {
    const { board, request } = landed('foreign');
    const worktreePath = cloneOf('foreign');
    const commonDir = realpathSync.native(join(repo, '.git'));

    const currentBase = git(['rev-parse', 'main']);

    expect(releaseWorktree(board, { ...request, worktreePath, commonDir, currentBase })).toMatchObject({
      skipCode: 'identity-changed',
    });
    expect(held(board, 'foreign')).toEqual({ claims: 1, locks: 1 });
  });

  it('stops when another checkout takes the path between two releases', () => {
    const { path, board, request } = landed('swapped');
    const clone = cloneOf('swapped');
    request.currentBase = git(['rev-parse', 'main']);
    const run = interfering(board, 'releaseClaim', () => {
      renameSync(path, `${path}-moved`);
      renameSync(clone, path);
    });

    const result = releaseWorktree(run.board, request);

    expect(result.stopped).toMatch(/not the checkout that was examined/);
    expect(run.calls).not.toContain('releaseFiles');
  });

  it('refuses a branch that moved between the roster and its turn', () => {
    const { path, board, previousBase } = landed('late');
    const transition = { previousBase, newBase: git(['rev-parse', 'main']) };
    const roster = () => {
      const records = parseRoster(
        execFileSync('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: repo, encoding: 'utf8' })
      );
      git(['commit', '-q', '--allow-empty', '-m', 'follow-up'], path);
      return records;
    };

    const results = releaseMerged({ repoRoot: repo, board, transition, roster });

    expect(results.find((r) => r.branch === 'feat/late')).toMatchObject({ skipCode: 'tip-moved' });
    expect(held(board, 'late')).toEqual({ claims: 1, locks: 1 });
  });

  it('asks about the branch, not a tag of the same name', () => {
    const path = makeWorktree('tagged', { commit: true });
    git(['tag', 'feat/tagged', 'main']);

    expect(releaseBlocker({ worktreePath: path, branch: 'feat/tagged', base: 'main' })).toMatchObject({
      code: 'not-on-base',
    });
  });

  it('reports the files a claim release freed', () => {
    const { path, board, request } = landed('freed');
    const run = interfering(board, 'releaseClaim', () => writeFileSync(join(path, 'late.txt'), 'late\n'));

    expect(releaseWorktree(run.board, request).releasedLocks).toEqual(['src/held.ts']);
  });

  it('keeps the report of what was released when the board refuses the rest', () => {
    const { id, board, request } = landed('refused');
    const second = board.createIssue({ title: 'second' }).id;
    board.claimIssue(second, { leaseMs: 60_000 });
    let calls = 0;
    const wrapped = {
      listIssues: (...args) => board.listIssues(...args),
      locksHeldBy: (...args) => board.locksHeldBy(...args),
      releaseFiles: (...args) => board.releaseFiles(...args),
      releaseClaim: (...args) => {
        calls += 1;
        if (calls > 1) throw new Error('database is locked');
        return board.releaseClaim(...args);
      },
    };

    const result = releaseWorktree(wrapped, request);

    expect(result.releasedClaims).toHaveLength(1);
    expect([id, second]).toContain(result.releasedClaims[0]);
    expect(result.stopped).toBe('database is locked');
  });

  it('goes on to the other worktrees when one cannot be examined', () => {
    const { board, previousBase } = landed('broken');
    const wrapped = {
      listIssues: () => {
        throw new Error('database is locked');
      },
      locksHeldBy: (...args) => board.locksHeldBy(...args),
    };

    const results = releaseMerged({
      repoRoot: repo,
      board: wrapped,
      transition: { previousBase, newBase: git(['rev-parse', 'main']) },
    });

    expect(results).toHaveLength(2);
    expect(results.find((r) => r.branch === 'feat/broken')).toMatchObject({ skipCode: 'examine-failed' });
    expect(formatReport(results).join('\n')).toMatch(/INCOMPLETE — feat\/broken: .*database is locked/);
  });

  // Only a case-insensitive file system can name one directory two ways.
  it.runIf(existsSync(tmpdir().toUpperCase()))('accepts a worktree path that differs only in case', () => {
    const { id, path, board, request } = landed('cased');

    expect(releaseWorktree(board, { ...request, worktreePath: path.replace('wt-cased', 'WT-CASED') })).toMatchObject({
      releasedClaims: [id],
    });
  });

  it('refuses a directory that is not the root of its own checkout', () => {
    const { path, board, request } = landed('nested');
    const inner = join(path, 'inner');
    mkdirSync(inner);

    expect(releaseWorktree(board, { ...request, worktreePath: inner })).toMatchObject({
      skipCode: 'identity-changed',
    });
  });

  it('releases from a worktree whose path has spaces and a newline', () => {
    // Windows file names cannot hold a newline or end in a space.
    const odd = join(dir, process.platform === 'win32' ? ' odd name' : ' odd name\nsecond line ');
    git(['worktree', 'add', '-q', '-b', 'feat/odd', odd], repo);
    writeFileSync(join(odd, 'file.txt'), 'odd\n');
    git(['add', '.'], odd);
    git(['commit', '-q', '-m', 'odd'], odd);
    const previousBase = git(['rev-parse', 'main']);
    git(['merge', '-q', '--no-ff', '-m', 'land odd', 'feat/odd'], repo);
    const board = boardFor('feat/odd', odd);
    const id = board.createIssue({ title: 'odd' }).id;
    board.claimIssue(id, { leaseMs: 60_000 });

    const results = releaseMerged({
      repoRoot: repo,
      board,
      transition: { previousBase, newBase: git(['rev-parse', 'main']) },
    });

    expect(results.find((r) => r.branch === 'feat/odd')).toMatchObject({ releasedClaims: [id] });
  });

  it('asks each worktree about itself when the caller exported GIT_DIR', () => {
    const { id, board, request } = landed('exported');
    // main moves on, so this worktree read against the main checkout's index looks changed.
    writeFileSync(join(repo, 'later.txt'), 'later\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'later']);
    vi.stubEnv('GIT_DIR', join(repo, '.git'));
    try {
      expect(releaseWorktree(board, request)).toMatchObject({ releasedClaims: [id] });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reports an unreadable roster as incomplete instead of as an empty one', () => {
    const { board, previousBase } = landed('roster');

    const results = releaseMerged({
      repoRoot: repo,
      board,
      transition: { previousBase, newBase: git(['rev-parse', 'main']) },
      roster: () => null,
    });

    expect(results).toMatchObject([{ skipCode: 'roster-unreadable' }]);
    expect(formatReport(results).join('\n')).toMatch(/INCOMPLETE/);
    expect(held(board, 'roster')).toEqual({ claims: 1, locks: 1 });
  });

  it.each([
    ['nothing', ''],
    ['a cut off record', 'worktree /a\0HEAD abc\0'],
    ['a record with no HEAD', 'worktree /a\0branch refs/heads/x\0\0'],
    ['a record with no path', 'HEAD abc\0\0'],
  ])('rejects a roster that is %s', (_what, text) => {
    expect(parseRoster(text)).toBeNull();
  });

  // Each value points Git at something that is not this checkout, so a call that kept it would stop or misread.
  it.each([
    ['GIT_INDEX_FILE', () => join(dir, 'no-such-index')],
    ['GIT_WORK_TREE', () => join(dir, 'no-such-tree')],
    ['GIT_COMMON_DIR', () => join(dir, 'no-such-common')],
    ['GIT_OBJECT_DIRECTORY', () => join(dir, 'no-such-objects')],
  ])('asks each worktree about itself when the caller exported %s', (name, value) => {
    const { id, board, request } = landed(`exported-${name.toLowerCase()}`);
    vi.stubEnv(name, value());
    try {
      expect(releaseWorktree(board, request)).toMatchObject({ releasedClaims: [id] });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses, in the whole sweep, a checkout of another repository standing at the roster path', () => {
    const { board, previousBase } = landed('swept-foreign');
    const clone = cloneOf('swept-foreign');
    const roster = () =>
      parseRoster(execFileSync('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: repo, encoding: 'utf8' })).map(
        (record) => (record.branch === 'feat/swept-foreign' ? { ...record, path: clone } : record)
      );

    const results = releaseMerged({
      repoRoot: repo,
      board,
      transition: { previousBase, newBase: git(['rev-parse', 'main']) },
      roster,
    });

    expect(results.find((r) => r.branch === 'feat/swept-foreign')).toMatchObject({ skipCode: 'identity-changed' });
    expect(held(board, 'swept-foreign')).toEqual({ claims: 1, locks: 1 });
  });

  it('reports a roster entry whose directory no longer exists, in the whole sweep', () => {
    const { board, previousBase } = landed('vanished');
    const roster = () => [
      { path: join(dir, 'nowhere'), head: git(['rev-parse', 'feat/vanished']), branch: 'feat/vanished' },
    ];

    const results = releaseMerged({
      repoRoot: repo,
      board,
      transition: { previousBase, newBase: git(['rev-parse', 'main']) },
      roster,
    });

    expect(results).toMatchObject([{ skipCode: 'directory-gone' }]);
    expect(held(board, 'vanished')).toEqual({ claims: 1, locks: 1 });
  });

  // Git answering "no" is not the same as Git failing to answer. Each case makes one query fail and expects the
  // claim to stay, with the reason the code names. The shim passes everything else to the real Git.
  describe.skipIf(process.platform === 'win32')('when Git cannot answer one question', () => {
    const shim = (failing, { afterCalls = 0 } = {}) => {
      const original = process.env.PATH;
      const bin = join(dir, 'shim-bin');
      mkdirSync(bin, { recursive: true });
      const counter = join(dir, 'shim-count');
      writeFileSync(
        join(bin, 'git'),
        [
          '#!/bin/sh',
          'for arg in "$@"; do',
          `  if [ "$arg" = "${failing}" ]; then`,
          `    n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${counter}"`,
          `    if [ $n -gt ${afterCalls} ]; then exit 1; fi`,
          '  fi',
          'done',
          `PATH='${original}' exec git "$@"`,
          '',
        ].join('\n'),
        { mode: 0o755 }
      );
      vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    };

    it.each([
      ['ls-files', 0, 'index-unreadable'],
      ['stash', 0, 'stash-unreadable'],
      ['--git-path', 0, 'merge-in-progress'],
      ['status', 1, 'status-unreadable'],
    ])('keeps everything when `%s` fails after %i good call(s)', (failing, afterCalls, skipCode) => {
      const { board, request } = landed(`shim-${skipCode}`);
      shim(failing, { afterCalls });
      try {
        expect(releaseWorktree(board, request)).toMatchObject({ skipCode });
      } finally {
        vi.unstubAllEnvs();
      }
      expect(held(board, `shim-${skipCode}`)).toEqual({ claims: 1, locks: 1 });
    });
  });

  it('exits 0 and says why when the board cannot be opened, so that a landed merge is never blocked', () => {
    const result = spawnSync(process.execPath, [MERGE_RELEASE_CLI], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, AGENT_BOARD_DIR: join(dir, 'no-such-board') },
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/^merge-release: /m);
  });

  it('prints a dry run as JSON and changes nothing', () => {
    clock = Date.now();
    const { id, board, previousBase } = landed('cli');
    const result = spawnSync(
      process.execPath,
      [
        MERGE_RELEASE_CLI,
        '--dry-run',
        '--json',
        '--previous-base',
        previousBase,
        '--new-base',
        git(['rev-parse', 'main']),
      ],
      { cwd: repo, encoding: 'utf8', env: { ...process.env, AGENT_BOARD_DIR: boardDir } }
    );

    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout);
    expect(rows.find((row) => row.branch === 'feat/cli')).toMatchObject({
      wouldRelease: { claims: [id], locks: ['src/held.ts'] },
    });
    expect(held(board, 'cli')).toEqual({ claims: 1, locks: 1 });
  });
});

describe('releaseMerged — ancestry alone does not prove a worktree’s work landed', () => {
  const claimFor = (branch, path) => {
    const owner = boardFor(branch, path);
    const id = owner.createIssue({ title: branch }).id;
    owner.claimIssue(id, { leaseMs: 60_000 });
    return { owner, id };
  };
  const sweep = (board, branch) =>
    releaseMerged({ repoRoot: repo, base: 'main', board }).find((result) => result.branch === branch);
  const expectHeld = ({ owner, id }, branch, skipCode) => {
    expect(sweep(owner, branch)).toMatchObject({ skipCode, held: { claims: [id] } });
    expect(owner.listIssues({ claimedBy: branch }).map((issue) => issue.id)).toEqual([id]);
  };

  it.each(['--no-ff', '--ff-only'])('holds a fresh worktree created at the new base tip after a %s landing', (mode) => {
    const landed = claimFor('feat/landed', makeWorktree('landed', { commit: true }));
    git(['merge', '-q', mode, 'feat/landed']);
    const fresh = claimFor('feat/fresh', makeWorktree('fresh'));

    expectHeld(fresh, 'feat/fresh', 'no-landed-work');
    // The same sweep still released the branch that did land.
    expect(landed.owner.listIssues({ claimedBy: 'feat/landed' })).toEqual([]);
  });

  it('holds a worktree stacked on the landed branch that has no commit of its own', () => {
    makeWorktree('landed', { commit: true });
    const path = join(repo, '..', 'wt-stacked');
    git(['worktree', 'add', '-q', '-b', 'feat/stacked', path, 'feat/landed']);
    const stacked = claimFor('feat/stacked', path);
    git(['merge', '-q', '--no-ff', '-m', 'land', 'feat/landed']);

    expectHeld(stacked, 'feat/stacked', 'no-landed-work');
  });

  it.each([
    ['merge', '--ff-only', 'main'],
    ['rebase', 'main'],
    ['reset', '-q', '--hard', 'main'],
  ])('holds an idle worktree moved to the new base tip by git %s', (...command) => {
    const path = makeWorktree('idle');
    makeWorktree('landed', { commit: true });
    git(['merge', '-q', '--no-ff', '-m', 'land', 'feat/landed']);
    git(command, path);
    expect(git(['rev-parse', 'feat/idle'])).toBe(git(['rev-parse', 'main']));

    expectHeld(claimFor('feat/idle', path), 'feat/idle', 'no-landed-work');
  });

  it('holds a landed branch whose reflog is gone', () => {
    const path = makeWorktree('no-reflog', { commit: true });
    git(['merge', '-q', '--no-ff', '-m', 'land', 'feat/no-reflog']);
    git(['reflog', 'expire', '--expire=all', 'refs/heads/feat/no-reflog']);

    expectHeld(claimFor('feat/no-reflog', path), 'feat/no-reflog', 'no-landed-work');
  });

  it.each([
    ['rebase', 'main'],
    ['merge', '-q', '--no-edit', 'main'],
    ['cherry-pick', 'main'],
    ['commit', '-q', '--amend', '-m', 'amended: again'],
  ])('releases a landed branch whose tip was made by git %s', (...command) => {
    const path = makeWorktree('worked', { commit: true });
    writeFileSync(join(repo, 'base.txt'), 'base advance\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'advance base']);
    git(command, path);
    git(['merge', '-q', '--no-ff', '-m', 'land', 'feat/worked']);
    const { owner, id } = claimFor('feat/worked', path);

    expect(sweep(owner, 'feat/worked').releasedClaims).toEqual([id]);
  });

  it.each([[[]], [['-m', 'follow-up']]])('holds a landed branch with follow-up work in the stash (%j)', (message) => {
    const path = makeWorktree('stashed', { commit: true });
    git(['merge', '-q', '--no-ff', '-m', 'land', 'feat/stashed']);
    writeFileSync(join(path, 'file.txt'), 'follow-up\n');
    git(['stash', 'push', '-q', ...message], path);

    expectHeld(claimFor('feat/stashed', path), 'feat/stashed', 'stashed-work');
  });

  it('ignores a stash taken on another branch, since every worktree shares one stash', () => {
    const path = makeWorktree('mine', { commit: true });
    const other = makeWorktree('mine-too', { commit: true, fileName: 'other.txt' });
    writeFileSync(join(other, 'other.txt'), 'pending on feat/mine: not really\n');
    git(['stash', 'push', '-q', '-m', 'On feat/mine: quoted'], other);
    git(['merge', '-q', '--no-ff', '-m', 'land', 'feat/mine']);
    const { owner, id } = claimFor('feat/mine', path);

    expect(sweep(owner, 'feat/mine').releasedClaims).toEqual([id]);
  });

  it('holds a landed branch with an empty cherry-pick in progress', () => {
    const path = makeWorktree('picking', { commit: true });
    git(['merge', '-q', '--no-ff', '-m', 'land', 'feat/picking']);
    expect(spawnSync('git', ['cherry-pick', 'feat/picking'], { cwd: path }).status).not.toBe(0);
    expect(git(['status', '--porcelain'], path)).toBe('');

    expectHeld(claimFor('feat/picking', path), 'feat/picking', 'operation-in-progress');
  });

  it('holds a landed branch whose cherry-pick sequence has picks left', () => {
    const path = makeWorktree('sequence', { commit: true });
    const own = git(['rev-parse', 'HEAD'], path);
    writeFileSync(join(repo, 'later.txt'), 'later\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'later pick']);
    const later = git(['rev-parse', 'main']);
    git(['merge', '-q', '--no-ff', '-m', 'land', 'feat/sequence']);
    expect(spawnSync('git', ['cherry-pick', own, later], { cwd: path }).status).not.toBe(0);
    // Resetting the stopped pick clears CHERRY_PICK_HEAD but keeps the remaining sequence.
    git(['reset', '-q'], path);
    expect(git(['status', '--porcelain'], path)).toBe('');

    expectHeld(claimFor('feat/sequence', path), 'feat/sequence', 'operation-in-progress');
  });

  it('holds a landed branch with a failed git am in progress', () => {
    const path = makeWorktree('mailing', { commit: true });
    git(['merge', '-q', '--no-ff', '-m', 'land', 'feat/mailing']);
    const patch = join(dir, 'own.patch');
    writeFileSync(patch, `${git(['format-patch', '-1', '--stdout', 'feat/mailing'])}\n`);
    expect(spawnSync('git', ['am', patch], { cwd: path }).status).not.toBe(0);
    expect(git(['status', '--porcelain'], path)).toBe('');

    expectHeld(claimFor('feat/mailing', path), 'feat/mailing', 'operation-in-progress');
  });

  it('holds a branch that committed earlier and was then reset onto the new base tip', () => {
    const path = makeWorktree('abandoned', { commit: true });
    makeWorktree('landed', { commit: true, fileName: 'landed.txt' });
    git(['merge', '-q', '--no-ff', '-m', 'land', 'feat/landed']);
    git(['reset', '-q', '--hard', 'main'], path);
    expect(git(['rev-parse', 'feat/abandoned'])).toBe(git(['rev-parse', 'main']));

    expectHeld(claimFor('feat/abandoned', path), 'feat/abandoned', 'no-landed-work');
  });

  it.each([
    ['am', (path, patch) => git(['am', '-q', patch], path)],
    ['revert', (path) => git(['revert', '--no-edit', 'HEAD'], path)],
  ])('releases a landed branch whose tip was made by git %s', (name, make) => {
    const source = makeWorktree('source', { commit: true, fileName: 'source.txt' });
    const patch = join(dir, 'source.patch');
    writeFileSync(patch, `${git(['format-patch', '-1', '--stdout', 'feat/source'], source)}\n`);
    const path = makeWorktree('made', { commit: true });
    if (name === 'am') git(['reset', '-q', '--hard', 'main'], path);
    make(path, patch);
    git(['merge', '-q', '--no-ff', '-m', 'land', 'feat/made']);
    const { owner, id } = claimFor('feat/made', path);

    expect(sweep(owner, 'feat/made').releasedClaims).toEqual([id]);
  });

  it('holds a worktree whose tip is a cherry-pick that only fast-forwarded to a commit on main', () => {
    const path = makeWorktree('adopting');
    makeWorktree('landed', { commit: true });
    git(['merge', '-q', '--ff-only', 'feat/landed']);
    git(['cherry-pick', '--ff', 'main'], path);
    expect(git(['rev-parse', 'feat/adopting'])).toBe(git(['rev-parse', 'main']));

    expectHeld(claimFor('feat/adopting', path), 'feat/adopting', 'no-landed-work');
  });

  it.each([
    ['merge', 'pull'],
    ['rebase', 'pull --rebase'],
  ])('releases a landed branch brought up to date by a git %s that Git logged as `%s`', (command, action) => {
    const path = makeWorktree('pulled', { commit: true });
    writeFileSync(join(repo, 'base.txt'), 'base advance\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'advance base']);
    vi.stubEnv('GIT_REFLOG_ACTION', action);
    try {
      git(command === 'merge' ? ['merge', '-q', '--no-edit', 'main'] : ['rebase', 'main'], path);
    } finally {
      vi.unstubAllEnvs();
    }
    git(['merge', '-q', '--no-ff', '-m', 'land', 'feat/pulled']);
    const { owner, id } = claimFor('feat/pulled', path);

    expect(sweep(owner, 'feat/pulled').releasedClaims).toEqual([id]);
  });
});

describe('the post-merge hook when main is a linked worktree', () => {
  // Git exports GIT_DIR to a hook that runs in a linked worktree, so any git call that
  // inherits it reads main's own state whatever its cwd is. Only a real hook shows that.
  it.each([
    ['--no-ff', 'idle', null],
    ['--no-ff', 'picking', 'an unfinished cherry-pick'],
    ['--ff-only', 'idle', null],
    ['--ff-only', 'picking', 'an unfinished cherry-pick'],
  ])('judges the candidate by its own git directory: %s, %s', (mode, state, reason) => {
    git(['checkout', '-q', '-b', 'parking']);
    const main = join(dir, 'main-linked');
    git(['worktree', 'add', '-q', main, 'main']);
    const path = makeWorktree('hooked', { commit: true });
    if (state === 'picking') {
      expect(spawnSync('git', ['cherry-pick', 'feat/hooked'], { cwd: path }).status).not.toBe(0);
    }
    // The hook is its own process on the real clock, so the lease must be live by it.
    clock = Date.now();
    const owner = boardFor('feat/hooked', path);
    const id = owner.createIssue({ title: 'hooked' }).id;
    owner.claimIssue(id, { leaseMs: 3_600_000 });

    const hooks = join(dir, 'hooks');
    mkdirSync(hooks);
    writeFileSync(
      join(hooks, 'post-merge'),
      `#!/bin/sh\necho "GIT_DIR=$GIT_DIR"\nexec "${process.execPath}" "${MERGE_RELEASE_CLI}"\n`,
      { mode: 0o755 }
    );
    const merge = spawnSync('git', ['-c', `core.hooksPath=${hooks}`, 'merge', mode, '--no-edit', 'feat/hooked'], {
      cwd: main,
      encoding: 'utf8',
      env: { ...process.env, AGENT_BOARD_DIR: boardDir },
    });
    const output = `${merge.stdout}${merge.stderr}`;
    expect(merge.status, output).toBe(0);
    expect(output).toMatch(/GIT_DIR=.*worktrees.main-linked/);

    const held = owner.listIssues({ claimedBy: 'feat/hooked' }).map((issue) => issue.id);
    expect(held, output).toEqual(reason ? [id] : []);
    if (reason) expect(output).toContain(reason);
  });
});

describe('formatReport — the report the hook actually prints', () => {
  const text = (results, opts) => formatReport(results, opts).join('\n');

  it('names a released worktree and counts it', () => {
    const out = text([{ worktree: 'wt', branch: 'feat/landed', releasedClaims: ['a'], releasedLocks: ['x', 'y'] }]);
    expect(out).toContain('feat/landed — claims a, 2 lock(s)');
    expect(out).toContain('released 1 of 1 worktree(s)');
  });

  it('reports foreign live locks retained during a release', () => {
    const out = text([
      {
        worktree: 'wt',
        branch: 'feat/landed',
        releasedClaims: ['a'],
        releasedLocks: [],
        retainedLocks: [{ path: 'src/held.ts', agent_id: 'other/agent' }],
      },
    ]);
    expect(out).toContain('foreign locks retained: src/held.ts by other/agent');
  });

  it('says the dry run would release rather than that it released', () => {
    const out = text([{ worktree: 'wt', branch: 'feat/dry', wouldRelease: { claims: ['a'], locks: [] } }], {
      dryRun: true,
    });
    expect(out).toContain('would release 1 of 1 worktree(s)');
    expect(out).not.toContain('released 1 of');
  });

  it('reports a worktree that still holds something but was not released', () => {
    // The case a bare `skipped` string could not express, and the reason the skip is worth
    // reading: a branch landed by SQUASH merge reports `not on main yet` forever, because
    // `--is-ancestor` is false for it permanently.
    const out = text([
      {
        worktree: 'wt',
        branch: 'feat/squashed',
        skipped: 'feat/squashed is not on main yet',
        skipCode: 'not-on-base',
        held: { claims: ['a', 'b'], locks: ['src/x.ts'] },
      },
      { worktree: 'other', branch: 'feat/quiet', skipped: 'nothing held', skipCode: 'nothing-held' },
    ]);
    expect(out).toContain('1 worktree(s) still HOLD something and were NOT released:');
    expect(out).toContain('feat/squashed (wt) — feat/squashed is not on main yet; still holds 2 claim(s), 1 lock(s)');
    expect(out).toContain('1 skipped — 1 nothing-held');
  });

  it('reduces the ordinary skips to counts instead of a line each', () => {
    const out = text([
      { worktree: 'a', branch: 'a', skipped: 'nothing held', skipCode: 'nothing-held' },
      { worktree: 'b', branch: 'b', skipped: 'nothing held', skipCode: 'nothing-held' },
      {
        worktree: 'c',
        branch: 'c',
        skipped: 'the worktree directory is gone',
        skipCode: 'directory-gone',
      },
    ]);
    expect(out).toContain('3 skipped — 2 nothing-held, 1 directory-gone');
    expect(out).not.toContain('HOLD something');
    expect(out).toContain('released 0 of 3 worktree(s)');
  });

  it('collapses different branches that share a reason into one bucket', () => {
    // The reason the grouping is on `skipCode` and not on the message: the message names
    // the branch, so thirty unmerged worktrees are thirty distinct strings. Measured on
    // this repository, which is where the report first printed one line per worktree.
    const out = text(
      ['feat/a', 'feat/b', 'docs/c'].map((branch) => ({
        worktree: branch,
        branch,
        skipped: `${branch} is not on main yet`,
        skipCode: 'not-on-base',
      }))
    );
    expect(out).toContain('3 skipped — 3 not-on-base');
    expect(out.split('\n')).toHaveLength(2);
  });

  it('survives a result with no `held` field', () => {
    // `releaseMerged` builds the gone-directory row without one, so a report that read
    // `held` unconditionally would throw on a row its own sibling produces.
    expect(() => text([{ worktree: 'wt', branch: 'feat/x', skipped: 'the worktree directory is gone' }])).not.toThrow();
  });
});

describe('parseRoster — the NUL separated roster round-trips what Git wrote', () => {
  const record = (...fields) => `${fields.join('\0')}\0\0`;
  const sha = 'a'.repeat(40);

  it.each([
    ['a newline', 'a\nb'],
    ['a trailing space', 'trailing '],
    ['a leading space', ' leading'],
    ['a quote', 'say "hi"'],
    ['an apostrophe', "it's"],
    ['a backslash', 'back\\slash'],
    ['a tab', 'tab\there'],
    ['unicode', 'ünï-日本-é\u0301'],
    ['a glob and a substitution', '*?[x]$(touch pwn)'],
    ['the field names themselves', 'branch refs/heads/evil\nHEAD deadbeef'],
  ])('keeps a path with %s literally', (_what, name) => {
    const text = record(`worktree /w/${name}`, `HEAD ${sha}`, 'branch refs/heads/feat/x');
    expect(parseRoster(text)).toEqual([{ path: `/w/${name}`, head: sha, branch: 'feat/x' }]);
  });

  it('reads every kind of record in one roster, in order', () => {
    const text =
      record('worktree /main', `HEAD ${sha}`, 'branch refs/heads/main') +
      record('worktree /detached', `HEAD ${sha}`, 'detached') +
      record('worktree /locked', `HEAD ${sha}`, 'branch refs/heads/fix/l', 'locked on a usb\nstick') +
      record(
        'worktree /prunable',
        `HEAD ${sha}`,
        'branch refs/heads/fix/p',
        'prunable gitdir file points to non-existent location'
      ) +
      record('worktree /bare.git', 'bare');
    expect(parseRoster(text)).toEqual([
      { path: '/main', head: sha, branch: 'main' },
      { path: '/detached', head: sha, branch: null },
      { path: '/locked', head: sha, branch: 'fix/l' },
      { path: '/prunable', head: sha, branch: 'fix/p' },
      { path: '/bare.git', head: null, branch: null },
    ]);
  });

  it('does not let a lock reason that looks like a field become the branch', () => {
    const text = record('worktree /w', `HEAD ${sha}`, 'detached', 'locked branch refs/heads/evil');
    expect(parseRoster(text)).toEqual([{ path: '/w', head: sha, branch: null }]);
  });

  it('strips only the leading refs/heads/, so a branch that is itself named like one stays whole', () => {
    const text = record('worktree /w', `HEAD ${sha}`, 'branch refs/heads/refs/heads/x');
    expect(parseRoster(text)[0].branch).toBe('refs/heads/x');
  });

  it.each([
    ['a record with an empty path', record('worktree ', `HEAD ${sha}`, 'branch refs/heads/x')],
    ['a missing final terminator', `worktree /a\0HEAD ${sha}\0branch refs/heads/x\0`],
    ['a roster cut in the middle of a record', `worktree /a\0HEAD ${sha}\0branch refs/heads/x\0\0worktree /b\0HEA`],
    ['a line oriented roster', `worktree /a\nHEAD ${sha}\nbranch refs/heads/x\n\n`],
    ['a non-string', undefined],
  ])('rejects %s', (_what, text) => {
    expect(parseRoster(text)).toBeNull();
  });
});
