/**
 * `repo-state-gate.mjs` and the library behind it.
 * ---------------------------------------------
 * This is the guard for the hazard `MERGE-INTEGRITY-AUDIT.md` §1 calls "the whole
 * hazard class in one place": a worktree holding a merge, a rebase or a bisect keeps
 * that state in files no commit records, no branch name carries, and `git status` in
 * the main checkout cannot see. On 2026-10-04 a worktree in this repository held an
 * eight-path unresolved merge for hours, and the only reason anybody knew was that a
 * person ran the audit's `find .git/worktrees -name MERGE_HEAD` by hand.
 *
 * WHY REAL REPOSITORIES
 * ---------------------
 * The markers being detected are FILES THAT GIT CREATES, so a fixture that
 * hand-writes `MERGE_HEAD` proves only that this code reads a file it was told
 * about. Every case below therefore drives a real `git merge` that really conflicts
 * and then reads what git really wrote. The one thing NOT driven for real is the
 * failure of a git read, which a scratch repository cannot be made to do on demand;
 * that case injects the reader, and says so.
 *
 * WHY THE ASSERTIONS ARE ABOUT THE REMEDY
 * ---------------------------------------
 * The dangerous property of this state is not that it is invisible — that is a
 * reporting defect — but that the obvious command is destructive on the shape that
 * matters. `MERGE-INTEGRITY-AUDIT.md` §1 says it directly: a merge whose conflicts
 * were all resolved but never committed reports a clean tree, `git merge --abort`
 * throws the resolution away, and `git commit` lands whatever the tree holds. Both
 * are one command away. So the assertions below check WHICH remedy the report names
 * for which shape, not merely that something was printed.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative as relativePath } from 'node:path';
import { relativePathInside, samePath } from '../lib/path-identity.mjs';

import {
  OPERATION_MARKERS,
  GIT_DIAGNOSTIC_TIMEOUT_MS,
  GIT_METADATA_MAX_BYTES,
  readBoundedGitMetadata,
  abortCommand,
  findings,
  parseWorktreeListing,
  readOperations,
  resolveAdminDirFor,
  resolveCommonDir,
  resolveGitDir,
  scanRepository,
  unmergedPaths,
} from '../lib/git-operation-state.mjs';
import { registerMainWorktree } from '../main-worktree-guard.mjs';
import { mainCheckoutFindings, run } from '../repo-state-gate.mjs';

/**
 * Spawn-heavy: every case below builds one or more real repositories, and `git init`
 * plus `git merge` costs tens of milliseconds each against a 5s default. See the
 * sibling `suite-budgets.test.mjs` for why the number is pinned in both places.
 */
vi.setConfig({ testTimeout: 60_000 });

const created = [];

/** A temporary directory removed by the `afterEach` below, whatever the test did. */
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'repo-state-gate-'));
  created.push(dir);
  return dir;
}

/** Git's identity, so a commit does not depend on the developer's global config. */
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};

const EXPLICIT_BARE_ENV = {
  ...GIT_ENV,
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'safe.bareRepository',
  GIT_CONFIG_VALUE_0: 'explicit',
};

/** Run git and THROW unless it succeeded, for setup steps that must work. */
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV });

/**
 * A `git merge` that is EXPECTED to conflict, so its non-zero exit is not a failure.
 *
 * `spawnSync` rather than a caught `execFileSync` throw, because the assertion below
 * needs git's OWN stderr and an explicit `stdio` array does not put it on the thrown
 * error — the first version of this helper asserted against `''` and would have
 * passed on any failure at all, including "not a repository".
 *
 * The assertion is the point: a test that read the resulting state without checking
 * that the merge conflicted would still pass on a git that merged cleanly, which is
 * the one outcome under which `unmergedPaths` is empty and the suite is vacuous.
 */
function mergeThatConflicts(repo, ref) {
  const result = spawnSync('git', ['merge', ref], { cwd: repo, encoding: 'utf8', env: GIT_ENV });
  expect(result.status, `git merge ${ref} did not conflict, so the state this test needs was never created`).not.toBe(
    0
  );
  expect(`${result.stdout ?? ''}${result.stderr ?? ''}`).toMatch(/CONFLICT|Automatic merge failed/);
}

/**
 * A directory shaped like a worktree's git directory, holding `files`.
 *
 * For the one assertion that must be about the READER rather than about git: that it
 * consults `OPERATION_MARKERS` instead of a hard-coded list. A fixture written by
 * hand is legitimate here precisely because the claim is "this filename, when it
 * exists, is reported" — not "git creates this filename", which the cases above
 * prove for real.
 */
function makeGitDirWith(files) {
  const dir = join(scratch(), 'gitdir');
  mkdirSync(dir, { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    if (contents !== null) writeFileSync(join(dir, name), contents);
  }
  return dir;
}

/** Run git and return its status, for a step whose failure IS the state under test. */
function gitAllowingExit(cwd, ...args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
}

/**
 * A repository with one commit, so a merge has something to conflict over.
 *
 * `--initial-branch` rather than a first branch and a rename: the branch name is
 * load-bearing below, because `scanRepository` reports it and the report prints it.
 */
function makeRepo() {
  const dir = scratch();
  git(dir, 'init', '--initial-branch=main');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@example.invalid');
  writeFileSync(join(dir, 'f.txt'), 'base\n');
  git(dir, 'add', 'f.txt');
  git(dir, 'commit', '-m', 'base');
  return dir;
}

function makeBareRepo(name) {
  const dir = join(scratch(), name);
  const result = spawnSync('git', ['init', '--quiet', '--bare', dir], { encoding: 'utf8', env: GIT_ENV });
  expect(result.status, result.stderr).toBe(0);
  return dir;
}

/** A branch that edits `f.txt` differently from `main`, so merging it conflicts. */
function addConflictingBranch(repo, name) {
  git(repo, 'checkout', '-b', name);
  writeFileSync(join(repo, 'f.txt'), 'theirs\n');
  git(repo, 'commit', '-am', 'theirs');
  git(repo, 'checkout', 'main');
  writeFileSync(join(repo, 'f.txt'), 'ours\n');
  git(repo, 'commit', '-am', 'ours');
  return repo;
}

/** A linked worktree at `path`, checked out on a branch of its own. */
function addWorktree(repo, name) {
  const path = join(scratch(), name);
  git(repo, 'worktree', 'add', '-b', `wt/${name}`, path);
  return path;
}

afterEach(() => {
  while (created.length > 0) rmSync(created.pop(), { recursive: true, force: true });
});

/** Capture both streams and the exit code, so the assertions read what an operator reads. */
function report(recordsOrCwd, options = {}) {
  const out = [];
  const err = [];
  const cwd = typeof recordsOrCwd === 'function' ? undefined : recordsOrCwd;
  const records = typeof recordsOrCwd === 'function' ? recordsOrCwd() : null;
  // The returned `code` is the whole signal now — there is no exit to intercept, because
  // `run` sets `process.exitCode` and returns rather than cutting itself off mid-write.
  const result = run({
    ...options,
    cwd,
    scan: records === null ? undefined : () => ({ ok: true, reason: null, worktrees: records }),
    out: { write: (s) => out.push(s) },
    err: { write: (s) => err.push(s) },
  });
  return { out: out.join(''), err: err.join(''), code: result.code };
}

describe('readOperations reads what git actually writes', () => {
  it('reports a merge in progress, and names the commit being merged in', () => {
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    mergeThatConflicts(repo, 'theirs');

    // The refusal-free direction: a conflicting merge exits non-zero, and this test
    // needs the state that failure leaves behind rather than the failure itself.
    const operations = readOperations(resolveGitDir(repo));
    expect(existsSync(join(resolveGitDir(repo), 'AUTO_MERGE'))).toBe(true);
    expect(operations).toEqual([
      { operation: 'merge', marker: 'MERGE_HEAD', value: git(repo, 'rev-parse', 'theirs').trim() },
    ]);
    expect(report(repo).err).toContain('in progress: merge  [MERGE_HEAD]');
  });

  it('reports the paths the index cannot resolve, which porcelain calls modifications', () => {
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    mergeThatConflicts(repo, 'theirs');

    // The same fact through the two readers, side by side, because the whole defect
    // is that they disagree: `git status --porcelain` prints `UU f.txt`, and every
    // parser in `worktree-inventory` treats a non-`??` line as modified.
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' })).toContain('UU f.txt');
    expect(unmergedPaths(repo)).toEqual(['f.txt']);
  });

  it('keeps unresolved index paths blocking when no operation marker remains', () => {
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    mergeThatConflicts(repo, 'theirs');
    const gitDir = resolveGitDir(repo);
    rmSync(join(gitDir, 'MERGE_HEAD'), { force: true });
    rmSync(join(gitDir, 'AUTO_MERGE'), { force: true });

    const r = report(repo);

    expect(readOperations(gitDir)).toEqual([]);
    expect(unmergedPaths(repo)).toEqual(['f.txt']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('unmerged in the index: 1 path(s)');
    expect(r.err).toContain('no operation marker');
  });

  it('reports nothing for a worktree with no operation in progress', () => {
    const repo = makeRepo();
    expect(readOperations(resolveGitDir(repo))).toEqual([]);
    expect(unmergedPaths(repo)).toEqual([]);
  });

  it('reports a rebase in progress under one name, whichever directory git uses', () => {
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    // `rebase-merge` is what `git rebase` writes; `rebase-apply` is what `git am`
    // writes. Both are reported as `rebase`, and a directory rather than a file is
    // what each of them is — a reader that checked for a FILE would find neither.
    for (const dir of ['rebase-merge', 'rebase-apply']) {
      mkdirSync(join(resolveGitDir(repo), dir), { recursive: true });
      expect(readOperations(resolveGitDir(repo)).map((o) => o.operation)).toEqual(['rebase']);
      rmSync(join(resolveGitDir(repo), dir), { recursive: true, force: true });
    }
  });

  it('reports a bisect, which porcelain calls a clean detached HEAD', () => {
    const repo = makeRepo();
    writeFileSync(join(resolveGitDir(repo), 'BISECT_LOG'), 'git bisect start\n');
    expect(readOperations(resolveGitDir(repo))).toEqual([{ operation: 'bisect', marker: 'BISECT_LOG', value: null }]);
  });

  it('reports a cherry-pick and a revert, each driven by real git', () => {
    // Both rows existed in the table with NO assertion at all — removing either one
    // failed nothing. The first attempt at this test hand-wrote the marker files, which
    // its own comment said would prove nothing, and a review caught it; so the marker
    // here is produced by actually starting the sequence. `git cherry-pick --quit` and
    // `git revert --quit` are what clear it again, so the shape does not leak into the
    // next case.
    const repo = makeRepo();

    git(repo, 'checkout', '-b', 'source');
    writeFileSync(join(repo, 'f.txt'), 'theirs\n');
    git(repo, 'commit', '-am', 'theirs');
    const theirs = git(repo, 'rev-parse', 'HEAD').trim();

    git(repo, 'checkout', 'main');
    writeFileSync(join(repo, 'f.txt'), 'ours\n');
    git(repo, 'commit', '-am', 'ours');

    // A cherry-pick onto a line that already touched the same file conflicts, which is
    // the state where git writes the marker.
    gitAllowingExit(repo, 'cherry-pick', theirs);
    expect(readOperations(resolveGitDir(repo)).map((o) => o.operation)).toEqual(['cherry-pick']);
    gitAllowingExit(repo, 'cherry-pick', '--quit');

    // A revert needs a line the inverse patch cannot apply to, which one divergent
    // commit supplies: the first attempt reverted straight onto the commit that
    // conflicted the cherry-pick and it applied CLEANLY, so the marker was absent and
    // the assertion below was reading nothing.
    writeFileSync(join(repo, 'f.txt'), 'third\n');
    git(repo, 'commit', '-am', 'third');
    gitAllowingExit(repo, 'revert', '--no-edit', theirs);
    expect(readOperations(resolveGitDir(repo)).map((o) => o.operation)).toEqual(['revert']);
    gitAllowingExit(repo, 'revert', '--quit');

    expect(readOperations(resolveGitDir(repo))).toEqual([]);
  });

  it('reports nothing for a worktree that has finished and been cleaned up', () => {
    // The false-positive direction, driven for real rather than asserted: a merge
    // that was completed and aborted must leave no marker, or every finished merge
    // in the repository would be reported forever.
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    mergeThatConflicts(repo, 'theirs');
    git(repo, 'merge', '--abort');
    expect(readOperations(resolveGitDir(repo))).toEqual([]);
    expect(unmergedPaths(repo)).toEqual([]);
  });

  it('does not report MERGE_MSG on its own, because that file outlives the merge', () => {
    const repo = makeRepo();
    writeFileSync(join(resolveGitDir(repo), 'MERGE_MSG'), 'Merge branch x\n');
    // `MERGE_MSG` is written before the conflict and is the file git leaves behind
    // after `git merge --abort`. Reporting it would make every aborted merge in the
    // repository look like an operation in progress — which is precisely how a
    // report like this gets ignored.
    expect(readOperations(resolveGitDir(repo))).toEqual([]);
  });

  it('reports AUTO_MERGE as an unpaired marker with no identified operation', () => {
    // The interrupted-merge shape: `AUTO_MERGE` and `MERGE_MSG` present with no
    // `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, or any rebase/bisect marker.
    // A hand-written fixture is legitimate here because the claim is "this file,
    // when present alone, is reported" — not "git creates this file", which the
    // real-merge cases above prove for the primary markers.
    expect(readOperations(makeGitDirWith({ AUTO_MERGE: 'resolve in f.txt\n', MERGE_MSG: 'Merge branch x\n' }))).toEqual(
      [{ operation: null, marker: 'AUTO_MERGE', value: null }]
    );
  });

  it('prefers a primary operation marker and does not add the AUTO_MERGE fallback', () => {
    expect(
      readOperations(
        makeGitDirWith({
          AUTO_MERGE: 'resolved tree\n',
          MERGE_HEAD: 'deadbeef\n',
        })
      )
    ).toEqual([{ operation: 'merge', marker: 'MERGE_HEAD', value: 'deadbeef' }]);
  });

  it('reports nothing for a directory that is not a git directory', () => {
    expect(readOperations(null)).toEqual([]);
    expect(readOperations(scratch())).toEqual([]);
    expect(readOperations('/nowhere/at/all')).toEqual([]);
  });

  it('consults the marker table rather than a hard-coded list', () => {
    // A mutation review replaced `readOperations`'s table loop with a literal copy of
    // the same seven rows and this test PASSED, because it read `OPERATION_MARKERS[0]`
    // — `MERGE_HEAD`, the first row a hard-coded list would also contain. It proved the
    // table has a first entry, not that the reader consults it.
    //
    // So this pushes a row git has never written onto the exported table and asserts
    // the reader reports it. A hard-coded list cannot see a row added after it was
    // written; this one can. Popped in a `finally` because the table is module state and
    // a leaked row would make every later case in this file report a phantom operation.
    const before = readOperations(makeGitDirWith({ GIT_EDITOR_HINT: null }));
    expect(before).toEqual([]);

    OPERATION_MARKERS.push({ operation: 'probe', file: 'PROBE_MARKER', value: true });
    try {
      expect(readOperations(makeGitDirWith({ PROBE_MARKER: 'probe-sha' }))).toEqual([
        { operation: 'probe', marker: 'PROBE_MARKER', value: 'probe-sha' },
      ]);
      // And the abort mapping follows the new row, so a row added to the table cannot
      // arrive without a remedy decision.
      expect(abortCommand({ operation: 'probe', marker: 'PROBE_MARKER' })).toBe('git probe --abort');
    } finally {
      OPERATION_MARKERS.pop();
    }
    expect(readOperations(makeGitDirWith({ PROBE_MARKER: 'probe-sha' }))).toEqual([]);
    expect(OPERATION_MARKERS.every((m) => m.file ?? m.dir)).toBe(true);
  });
});

describe('abortCommand names a command that exists', () => {
  it('uses the real abort flag for merge, cherry-pick and revert', () => {
    expect(abortCommand({ operation: 'merge', marker: 'MERGE_HEAD' })).toBe('git merge --abort');
    expect(abortCommand({ operation: 'cherry-pick', marker: 'CHERRY_PICK_HEAD' })).toBe('git cherry-pick --abort');
    expect(abortCommand({ operation: 'revert', marker: 'REVERT_HEAD' })).toBe('git revert --abort');
  });

  it('distinguishes `git am` from `git rebase`, because they do not share a remedy', () => {
    // Both rows of the table are operation `rebase`, and an earlier version took the
    // operation NAME, so `rebase-apply` — which `git am` writes — was told to run
    // `git rebase --abort`. Checked against the real binary rather than from memory:
    // this string is what an operator copies, and the failure mode is a fatal.
    expect(abortCommand({ operation: 'rebase', marker: 'rebase-merge' })).toBe('git rebase --abort');
    expect(abortCommand({ operation: 'rebase', marker: 'rebase-apply' })).toBe('git am --abort');
  });

  it('returns null for a squash, because git has no command that abandons one', () => {
    // Measured on a real conflicted `git merge --squash`: `git merge --abort` answers
    // "fatal: There is no merge to abort (MERGE_HEAD missing)" and `git squash` is not
    // a command. `null` says there is no remedy, which is actionable; any string here
    // would be a command to copy that fatals.
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    const result = spawnSync('git', ['merge', '--squash', 'theirs'], { cwd: repo, encoding: 'utf8', env: GIT_ENV });
    expect(`${result.stdout ?? ''}${result.stderr ?? ''}`).toMatch(/CONFLICT|Automatic merge failed/);
    writeFileSync(join(repo, 'f.txt'), 'a resolution nobody reviewed\n');
    git(repo, 'add', 'f.txt');
    expect(readOperations(resolveGitDir(repo)).map((o) => o.operation)).toEqual(['squash']);
    expect(() => git(repo, 'merge', '--abort')).toThrow(/no merge to abort/);
    expect(abortCommand({ operation: 'squash', marker: 'SQUASH_MSG' })).toBeNull();
  });

  it('uses `git bisect reset`, because `git bisect --abort` is not a command', () => {
    // Checked against the real binary rather than from memory, because a remedy that
    // does not work is worse than none: this string is what a reader copies.
    const repo = makeRepo();
    expect(() => git(repo, 'bisect', '--abort')).toThrow();
    expect(spawnSync('git', ['bisect', 'reset'], { cwd: repo, encoding: 'utf8' }).status).toBe(0);
  });

  it('is asserted for EVERY operation the table can report', () => {
    // The mutation that motivated this: replacing `abortCommand('bisect')` with the
    // wrong answer failed NOTHING, because the one test that proves `git bisect
    // --abort` does not exist never called the function. So this pins the output of
    // every reachable input rather than a hand-picked few, which is what makes a
    // change to the table or to the mapping fail here.
    expect(OPERATION_MARKERS.map((m) => abortCommand({ operation: m.operation, marker: m.file ?? m.dir }))).toEqual([
      'git merge --abort',
      null,
      'git cherry-pick --abort',
      'git revert --abort',
      'git rebase --abort',
      'git am --abort',
      'git bisect reset',
    ]);
  });

  it('returns null for an unpaired marker with no identified operation', () => {
    // AUTO_MERGE has no primary marker to establish which operation it came from.
    // `abortCommand` must not guess at a destructive recovery command.
    expect(abortCommand({ operation: null, marker: 'AUTO_MERGE' })).toBeNull();
    expect(abortCommand({ operation: null })).toBeNull();
    expect(abortCommand()).toBeNull();
  });
});

describe('scanRepository covers every registered worktree, not one', () => {
  it('includes a linked worktree beside the primary, with its own git directory', () => {
    const repo = makeRepo();
    const path = addWorktree(repo, 'linked');

    const found = scanRepository(repo).worktrees;
    expect(found).toHaveLength(2);
    expect(found.some((worktree) => samePath(worktree.path, repo))).toBe(true);
    expect(found.some((worktree) => samePath(worktree.path, path))).toBe(true);

    // Compare directory identity because Git and Node can spell the same Windows
    // checkout through its long and 8.3 path forms.
    // `samePath` handles those spellings; non-Windows still checks canonical paths.
    if (process.platform !== 'win32') {
      const asPaths = (entries) => entries.map((w) => realpathSync(w.path)).sort();
      expect(asPaths(found)).toEqual([realpathSync(repo), realpathSync(path)].sort());
    }
    const primary = found.find((worktree) => samePath(worktree.path, repo));
    const linked = found.find((worktree) => samePath(worktree.path, path));
    if (process.platform !== 'win32') {
      const realpathPrimary = found.find((w) => realpathSync(w.path) === realpathSync(repo));
      const realpathLinked = found.find((w) => realpathSync(w.path) === realpathSync(path));
      expect(realpathPrimary).toBe(primary);
      expect(realpathLinked).toBe(linked);
    }
    expect(found.find((worktree) => samePath(worktree.path, repo))).toBe(primary);
    expect(found.find((worktree) => samePath(worktree.path, path))).toBe(linked);
    // The primary's git dir is the repository's own; a linked worktree's is a
    // directory INSIDE it. A reader that assumed the first form for both would read
    // every linked worktree's state out of the shared `.git`, which is the primary's.
    expect(primary.gitDir).not.toBe(linked.gitDir);
    expect(relativePathInside(primary.gitDir, linked.gitDir)?.startsWith('worktrees/')).toBe(true);
    if (process.platform !== 'win32') {
      expect(linked.gitDir.startsWith(`${primary.gitDir}/worktrees/`)).toBe(true);
    }
    const normalizedPrimaryGitDir = primary.gitDir.replace(/\\/g, '/');
    expect(linked.gitDir.replace(/\\/g, '/').startsWith(`${normalizedPrimaryGitDir}/worktrees/`)).toBe(true);
    expect(linked.branch).toBe('wt/linked');
  });

  it('finds a merge in a linked worktree while the primary is clean', () => {
    // The case the incident was: the merge is in one worktree and the reader stands
    // in another. A reader scoped to `process.cwd()` reports nothing, correctly and
    // uselessly.
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    const path = addWorktree(repo, 'linked');
    mergeThatConflicts(path, 'theirs');

    expect(unmergedPaths(repo)).toEqual([]);
    const found = findings(scanRepository(repo).worktrees);
    expect(found).toHaveLength(1);
    expect(found[0].name).toBe('linked');
    expect(found[0].unmerged).toEqual(['f.txt']);
    expect(found[0].operations.map((o) => o.operation)).toEqual(['merge']);
  });

  it('reports a registration whose directory is gone, WITH the operations git left behind', () => {
    // The disposal case. `rm -rf` on a worktree mid-merge is what a runaway session
    // does, and `git worktree prune` then deletes `.git/worktrees/<name>/` with no
    // reflog entry and nothing for `git fsck` to recover. An earlier version reported
    // such a worktree as `operations: []` — arguing that reporting it beat dropping
    // it — and then dropped it one line later in `findings`, so the net behaviour was
    // the thing it argued against.
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    const path = addWorktree(repo, 'linked');
    git(path, 'checkout', '-B', 'wt/linked');
    mergeThatConflicts(path, 'theirs');
    rmSync(path, { recursive: true, force: true });

    const gone = scanRepository(repo).worktrees.find((w) => w.name === 'linked');
    expect(gone).toMatchObject({ present: false, readError: null });
    expect(gone.operations.map((o) => o.operation)).toEqual(['merge']);
    expect(findings([gone])).toHaveLength(1);
  });

  it('cannot report a registration whose git directory git itself has dropped', () => {
    // The limit of the roster, asserted rather than glossed: with BOTH the worktree
    // directory and its git directory gone, `git worktree list` omits the entry, so
    // there is nothing for `scanRepository` to report. That is git's contract for the
    // one query this module builds on, and the reason the worktree-directory-only case
    // above — where the git directory survives — is the one that matters: those state
    // files are what `git worktree prune` is about to delete, and they are still there
    // to be read.
    const repo = makeRepo();
    const path = addWorktree(repo, 'linked');
    rmSync(path, { recursive: true, force: true });
    rmSync(join(repo, '.git', 'worktrees', 'linked'), { recursive: true, force: true });
    expect(scanRepository(repo).worktrees.map((w) => w.name)).not.toContain('linked');
    expect(scanRepository(repo).worktrees).toHaveLength(1);

    // And the record shape the surviving case falls back to when nothing is readable
    // at all, which `findings` must still surface rather than treat as clean.
    const unreadable = {
      name: 'linked',
      path: '/gone',
      branch: null,
      present: false,
      gitDir: null,
      operations: [],
      unmerged: [],
      readError: 'the worktree directory and its git directory are both gone',
    };
    expect(findings([unreadable])).toHaveLength(1);
  });
});

describe('it fails closed on what it could not read', () => {
  it('refuses rather than reporting an unreadable repository as clean', () => {
    // The most dangerous arm of the whole module: `git worktree list` failing used to
    // yield exit 0 and the word "clean", so a stripped `.git`, a wrong `workdir` or a
    // transient git failure all produced a clean bill of health.
    const scanned = scanRepository(join(tmpdir(), 'definitely-not-a-repository-here'));
    expect(scanned.ok).toBe(false);
    expect(scanned.worktrees).toEqual([]);
  });

  it('reports a roster it could not read through `run`, on stderr, with exit 1', () => {
    const out = [];
    const err = [];
    const result = run({
      cwd: join(tmpdir(), 'definitely-not-a-repository-here'),
      out: { write: (s) => out.push(s) },
      err: { write: (s) => err.push(s) },
    });
    expect(result.code).toBe(1);
    expect(result.ok).toBe(false);
    expect(err.join('')).toContain('could not be read');
    expect(out.join('')).not.toContain('clean');
  });

  it('keeps reporting the rest when ONE worktree cannot be described', () => {
    // `readError` is a finding in its own right, and the other worktrees are still
    // reported: a reader that aborted on the first unreadable registration would hide
    // the merge that matters most behind the registration that could not be read.
    const readable = {
      name: 'ok',
      path: '/ok',
      branch: 'b',
      present: true,
      operations: [{ operation: 'merge', marker: 'MERGE_HEAD', value: 'abc' }],
      unmerged: ['f.txt'],
      readError: null,
    };
    const unreadable = {
      name: 'broken',
      path: '/broken',
      branch: null,
      present: true,
      operations: [],
      unmerged: [],
      readError: 'exit 129',
    };
    expect(findings([readable, unreadable])).toHaveLength(2);
    expect(findings([unreadable])[0]).toMatchObject({ name: 'broken', readError: 'exit 129', destructive: false });
  });
});

describe('findings separates the two shapes that need opposite remedies', () => {
  it('names a destructive abort only when there is an abortable operation', () => {
    const repo = makeRepo();
    const path = addWorktree(repo, 'linked');
    const unmergedOnly = {
      name: 'linked',
      path,
      branch: 'wt/linked',
      present: true,
      operations: [],
      unmerged: ['f.txt'],
    };
    // Unmerged paths with no marker is a real shape: `MERGE_HEAD` removed by hand,
    // or an `am` whose queue is gone. `git merge --abort` does nothing for it, so
    // the report has to say so rather than implying an abort would clean it up.
    expect(findings([unmergedOnly])[0]).toMatchObject({ destructive: false });

    const mergeInProgress = {
      ...unmergedOnly,
      operations: [{ operation: 'merge', marker: 'MERGE_HEAD', value: 'abc' }],
    };
    expect(findings([mergeInProgress])[0]).toMatchObject({ destructive: true });
  });

  it('does not call an unpaired AUTO_MERGE marker destructive, because no operation is identified', () => {
    // The interrupted-merge shape: AUTO_MERGE present without a primary marker.
    // `findings` must still include the worktree (it has unmerged paths), but it
    // must not print a `CAREFUL: … DISCARDS` block, because `abortCommand` returns
    // null for the marker-only finding and no specific discard command exists.
    const markerOnly = {
      name: 'w',
      path: '/w',
      branch: null,
      present: true,
      operations: [{ operation: null, marker: 'AUTO_MERGE', value: null }],
      unmerged: ['f.txt'],
      readError: null,
    };
    const f = findings([markerOnly])[0];
    expect(f).toMatchObject({ destructive: false });
    expect(f.operations).toHaveLength(1);
    expect(f.operations[0].marker).toBe('AUTO_MERGE');
  });

  it('does not call a bisect destructive, because there is nothing to discard', () => {
    const bisect = {
      name: 'w',
      path: '/w',
      branch: null,
      present: true,
      operations: [{ operation: 'bisect', marker: 'BISECT_LOG', value: null }],
      unmerged: [],
    };
    expect(findings([bisect])[0]).toMatchObject({ destructive: false });
  });

  it('leaves a clean worktree out of the findings', () => {
    expect(findings([{ name: 'w', path: '/w', present: true, operations: [], unmerged: [], readError: null }])).toEqual(
      []
    );
  });

  it('keeps a registration whose directory is gone but whose merge is still recorded', () => {
    // The reversal of the earlier behaviour, and the reason it is a finding at all:
    // the worktree is unreadable AS A DIRECTORY, but its git directory still holds the
    // `MERGE_HEAD` that `git worktree prune` is about to delete.
    const gone = {
      name: 'gone',
      path: '/gone',
      branch: null,
      present: false,
      operations: [{ operation: 'merge', marker: 'MERGE_HEAD', value: 'abc' }],
      unmerged: [],
      readError: null,
    };
    expect(findings([gone])).toHaveLength(1);
    expect(findings([gone])[0]).toMatchObject({ destructive: true });
  });
});

describe('the report says which remedy applies, and warns about the destructive one', () => {
  it('reports a clean repository without printing a hazard', () => {
    const repo = makeRepo();
    const r = report(repo);
    expect(r.code).toBe(0);
    expect(r.out).toContain('clean');
    expect(r.err).toBe('');
  });

  it('warns that aborting a resolved merge throws the resolution away', () => {
    // The audit's own case: conflicts all resolved, nothing committed. `git commit`
    // lands an unattended resolution and `git merge --abort` destroys it, so a
    // report that printed only "1 worktree is mid-merge" would be sending the reader
    // to choose between two bad outcomes with no information.
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    mergeThatConflicts(repo, 'theirs');
    writeFileSync(join(repo, 'f.txt'), 'a resolution nobody reviewed\n');
    git(repo, 'add', 'f.txt');

    const r = report(repo);
    expect(r.code).toBe(1);
    expect(r.err).toContain('CAREFUL');
    expect(r.err).toContain('DISCARDS resolution state');
    expect(r.err).toContain('git merge --abort');
    // The resolved index has nothing unmerged left, which is exactly why the
    // warning has to come from the operation marker rather than from the path count.
    expect(r.err).not.toContain('unmerged in the index');
    expect(unmergedPaths(repo)).toEqual([]);
  });

  it('names unmerged paths and reports AUTO_MERGE as an unpaired marker', () => {
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    const path = addWorktree(repo, 'linked');
    // The merge is started IN the linked worktree, so the conflict belongs to it, and
    // then `MERGE_HEAD` is removed by hand — the shape a half-finished `git merge
    // --quit`, a hand-unwound merge, or an `am` with a gone queue leaves behind.
    // `AUTO_MERGE` survives this removal, so the report identifies the marker
    // without claiming that it proves an active operation.
    git(path, 'checkout', '-B', 'wt/linked');
    mergeThatConflicts(path, 'theirs');
    rmSync(join(resolveGitDir(path), 'MERGE_HEAD'), { force: true });

    const r = report(repo);
    expect(r.code).toBe(1);
    // The marker IS detected — AUTO_MERGE is present even with no primary marker.
    expect(r.err).toContain('AUTO_MERGE');
    expect(r.err).toContain('AUTO_MERGE marker has no primary operation marker');
    expect(r.err).toMatch(
      /A marker does not\s+identify its owner or prove that its owner has stopped or that the marker is stale/
    );
    expect(r.err).not.toContain('orphan');
    expect(r.err).not.toContain('mid-operation');
    expect(r.err).toContain('f.txt');
    // No abort command is named for a marker without an identified operation, so no destructive
    // warning fires — the operator is told to decide by hand.
    expect(r.err).not.toContain('CAREFUL');
    expect(r.err).not.toContain('DISCARDS resolution state');
    expect(r.err).toMatch(/decide by hand/);
    expect(r.err).not.toContain('repo:state:recover-auto-merge');
  });

  it('keeps default repo state blocking and prints guarded recovery preflight for an AUTO_MERGE-only marker', () => {
    const repo = makeRepo();
    const path = addWorktree(repo, 'linked');
    const tree = git(path, 'rev-parse', 'HEAD^{tree}');
    writeFileSync(join(resolveGitDir(path), 'AUTO_MERGE'), `${tree}\n`);

    const r = report(repo);
    expect(r.code).toBe(1);
    expect(r.err).not.toContain('in progress:');
    expect(r.err).toContain('AUTO_MERGE marker has no primary operation marker');
    expect(r.err).toContain('identify the designated main path with `npm run main:landing -- status --json`');
    expect(r.err).toContain('do not choose by branch name alone');
    expect(r.err).toContain("from that target worktree's root");
    expect(r.err).toContain('keeping the current directory at this target worktree root');
    expect(r.err).toContain(
      'node "<absolute-main-worktree>/scripts/recover-stale-auto-merge.mjs" --expected-head "$(git rev-parse HEAD)"'
    );
    expect(r.err).toContain('Do not use an npm script from this target');
    expect(r.err).not.toContain('npm run repo:state:recover-auto-merge');
    expect(r.err).toContain('--preserve-matching-worktree preflight');
    expect(r.err).toContain('--preserve-divergent-worktree preflight');
    expect(r.err).toContain(
      '--preserve-divergent-worktree preflight only when at least one unstaged tracked path differs from both HEAD and AUTO_MERGE. Multiple qualifying paths are allowed'
    );
    expect(r.err).toContain('differences confined to separate paths and untracked-only changes do not qualify');
    expect(r.err).toContain('original --expected-head plus these three printed values');
    expect(r.err).toContain('--expected-worktree-content-sha256');
    expect(r.err).toContain('refs/recovery/auto-merge/<HEAD>/<TREE>');
    expect(r.err).toContain('before removing AUTO_MERGE');
    expect(r.err).toContain('does not edit files or the index');
    expect(r.err).toContain('full root/descendant owner family is stopped');
    expect(r.err).toContain('live-session overlay');
    expect(r.err).toContain('process tree/open files');
    expect(r.err).toContain('board for target writers or locks');
    expect(r.err).toContain('manual assertion');
    expect(r.err).toContain('--confirm-owner-stopped');
  });

  it('does not print the recovery command for an AUTO_MERGE on main', () => {
    const repo = makeRepo();
    const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
    writeFileSync(join(resolveGitDir(repo), 'AUTO_MERGE'), `${tree}\n`);

    const r = report(repo);
    expect(r.code).toBe(1);
    expect(r.err).toContain('AUTO_MERGE');
    expect(r.err).not.toContain('repo:state:recover-auto-merge');
  });

  it('serializes AUTO_MERGE-only findings without claiming an operation is in progress', () => {
    const repo = makeRepo();
    const path = addWorktree(repo, 'linked');
    const tree = git(path, 'rev-parse', 'HEAD^{tree}');
    writeFileSync(join(resolveGitDir(path), 'AUTO_MERGE'), `${tree}\n`);

    const result = spawnSync(process.execPath, [join(import.meta.dirname, '../repo-state-gate.mjs'), '--json'], {
      cwd: repo,
      encoding: 'utf8',
      env: GIT_ENV,
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      scanned: 2,
      ok: true,
      findings: [
        {
          operations: [{ operation: null, marker: 'AUTO_MERGE', value: null }],
        },
      ],
    });
  });

  it('keeps unrelated worktree operations visible without blocking a pinned landing scope', () => {
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    addWorktree(repo, 'candidate');
    const unrelated = addWorktree(repo, 'unrelated');
    mergeThatConflicts(unrelated, 'theirs');
    expect(report(repo).code).toBe(1);

    const r = report(repo, {
      landing: {
        sourceBranch: 'wt/candidate',
        mainPath: realpathSync(repo),
        mainGitDir: resolveGitDir(repo),
        mainIdentity: 'test-main-identity',
      },
    });

    expect(r.code).toBe(0);
    expect(r.out).toContain('landing scope clear for wt/candidate');
    expect(r.out).toContain('1 unrelated finding(s) remain reported and untouched');
    if (process.platform !== 'win32') {
      expect(r.err).toContain(unrelated.replaceAll('\\', '/'));
    }
    const reportedPaths = r.err
      .split(/\r?\n/)
      .filter((line) => line.startsWith('    '))
      .map((line) => line.trim())
      .filter((path) => samePath(path, unrelated));
    expect(reportedPaths).toHaveLength(1);
    expect(r.err).toContain('unrelated worktree; preserved and non-blocking');
    expect(r.err).toContain('MERGE_HEAD');
  });

  it('reports an unrelated unpaired AUTO_MERGE marker while allowing the scoped landing', () => {
    const repo = makeRepo();
    addWorktree(repo, 'candidate');
    const unrelated = addWorktree(repo, 'unrelated');
    const marker = join(resolveGitDir(unrelated), 'AUTO_MERGE');
    writeFileSync(marker, `${git(unrelated, 'rev-parse', 'HEAD^{tree}').trim()}\n`);

    const r = report(repo, {
      landing: {
        sourceBranch: 'wt/candidate',
        mainPath: realpathSync(repo),
        mainGitDir: resolveGitDir(repo),
        mainIdentity: 'test-main-identity',
      },
    });

    expect(r.code).toBe(0);
    expect(r.err).toContain('AUTO_MERGE marker has no primary operation marker');
    expect(r.err).toContain('unrelated worktree; preserved and non-blocking');
    expect(existsSync(marker)).toBe(true);
  });

  it('does not let a preserved non-designated main worktree veto the registered main landing checkout', () => {
    const records = [
      {
        name: 'registered-main',
        path: '/registered-main',
        branch: 'main',
        present: true,
        gitDir: '/registered-main/.git',
        operations: [],
        unmerged: [],
      },
      {
        name: 'candidate',
        path: '/candidate',
        branch: 'wt/candidate',
        present: true,
        gitDir: '/candidate/.git',
        operations: [],
        unmerged: [],
      },
      {
        name: 'preserved-main',
        path: '/preserved-main',
        branch: 'main',
        present: true,
        gitDir: '/preserved-main/.git',
        operations: [{ operation: null, marker: 'AUTO_MERGE', value: null }],
        unmerged: [],
      },
    ];
    const r = run({
      landing: {
        sourceBranch: 'wt/candidate',
        mainPath: '/registered-main',
        mainGitDir: '/registered-main/.git',
        mainIdentity: 'test-main-identity',
      },
      scan: () => ({ ok: true, reason: null, roster: records.length, worktrees: records }),
      out: { write: () => {} },
      err: { write: () => {} },
    });

    expect(r.code).toBe(0);
    expect(r.landing?.unrelated).toEqual([{ name: 'preserved-main', path: '/preserved-main' }]);
  });

  it('blocks a landing when multiple roster records reuse the registered main path', () => {
    const worktrees = [
      {
        name: 'registered-main',
        path: '/registered-main',
        branch: 'main',
        present: true,
        gitDir: '/registered-main/.git',
        operations: [],
        unmerged: [],
      },
      {
        name: 'reused-main-path',
        path: '/registered-main',
        branch: 'main',
        present: true,
        gitDir: '/different/.git',
        operations: [],
        unmerged: [],
      },
      {
        name: 'candidate',
        path: '/candidate',
        branch: 'wt/candidate',
        present: true,
        gitDir: '/candidate/.git',
        operations: [],
        unmerged: [],
      },
    ];
    const result = run({
      landing: {
        sourceBranch: 'wt/candidate',
        mainPath: '/registered-main',
        mainGitDir: '/registered-main/.git',
        mainIdentity: 'test-main-identity',
      },
      scan: () => ({ ok: true, reason: null, roster: worktrees.length, worktrees }),
      out: { write: () => {} },
      err: { write: () => {} },
    });

    expect(result.code).toBe(1);
    expect(result.landing?.ready).toBe(false);
    expect(result.landing?.errors).toContain(
      'registered main checkout does not match one present main worktree in the repository scan'
    );
  });

  it('matches a registered main checkout reached through a filesystem alias', () => {
    const root = scratch();
    const mainPath = join(root, 'main');
    const mainAlias = join(root, 'main-alias');
    mkdirSync(mainPath);
    symlinkSync(mainPath, mainAlias, process.platform === 'win32' ? 'junction' : 'dir');

    const output = [];
    const r = run({
      landing: {
        sourceBranch: 'wt/candidate',
        mainPath,
        mainGitDir: join(mainPath, '.git'),
        mainIdentity: 'test-main-identity',
      },
      scan: () => ({
        ok: true,
        reason: null,
        roster: 2,
        worktrees: [
          {
            name: 'registered-main',
            path: mainAlias,
            branch: 'main',
            present: true,
            gitDir: join(mainAlias, '.git'),
            operations: [],
            unmerged: [],
          },
          {
            name: 'candidate',
            path: join(root, 'candidate'),
            branch: 'wt/candidate',
            present: true,
            gitDir: join(root, 'candidate', '.git'),
            operations: [],
            unmerged: [],
          },
        ],
      }),
      out: { write: (text) => output.push(text) },
      err: { write: () => {} },
    });

    expect(r.code).toBe(0);
    expect(output.join('')).toContain('landing scope clear for wt/candidate');
  });

  it('blocks a landing when its candidate branch has an operation in progress', () => {
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    const candidate = addWorktree(repo, 'candidate');
    mergeThatConflicts(candidate, 'theirs');

    const r = report(repo, {
      landing: {
        sourceBranch: 'wt/candidate',
        mainPath: realpathSync(repo),
        mainGitDir: resolveGitDir(repo),
        mainIdentity: 'test-main-identity',
      },
    });

    expect(r.code).toBe(1);
    expect(r.out).toContain('landing scope BLOCKED for wt/candidate');
    expect(r.err).toContain('BLOCKS selected landing');
  });

  it('blocks main landing recovery when its saved identity marker does not match', () => {
    const repo = makeRepo();
    addWorktree(repo, 'candidate');
    const mainPath = realpathSync(repo);
    const mainGitDir = resolveGitDir(repo);
    const identity = 'registered-main-identity';
    git(repo, 'config', '--local', 'ph.mainWorktreePath', mainPath);
    git(repo, 'config', '--local', 'ph.mainWorktreeGitDir', mainGitDir);
    git(repo, 'config', '--local', 'ph.mainWorktreeIdentity', identity);
    writeFileSync(join(mainGitDir, 'kilo-main-worktree-identity'), 'stale-main-identity\n');
    writeFileSync(join(mainGitDir, 'AUTO_MERGE'), `${git(repo, 'rev-parse', 'HEAD^{tree}').trim()}\n`);

    const script = join(import.meta.dirname, '../repo-state-gate.mjs');
    const args = [script, '--for-landing', 'wt/candidate'];
    const mismatch = spawnSync(process.execPath, args, { cwd: repo, encoding: 'utf8', env: GIT_ENV });
    expect(mismatch.status).toBe(1);
    expect(mismatch.stdout).toContain('landing scope BLOCKED');
    expect(mismatch.stdout).toContain('registered main identity does not match its private Git directory');
    expect(mismatch.stdout).not.toContain('designated-main orphan AUTO_MERGE is delegated');

    writeFileSync(join(mainGitDir, 'kilo-main-worktree-identity'), `${identity}\n`);
    const matching = spawnSync(process.execPath, args, { cwd: repo, encoding: 'utf8', env: GIT_ENV });
    expect(matching.status, matching.stdout + '\n' + matching.stderr).toBe(0);
    expect(matching.stdout).toContain('designated-main orphan AUTO_MERGE is delegated');

    rmSync(join(mainGitDir, 'kilo-main-worktree-identity'), { force: true });
    const missing = spawnSync(process.execPath, args, { cwd: repo, encoding: 'utf8', env: GIT_ENV });
    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain('registered main identity marker is unavailable');
    expect(missing.stdout).not.toContain('designated-main orphan AUTO_MERGE is delegated');
  });

  it('blocks designated-main operations but delegates its orphan AUTO_MERGE shape to main:landing', () => {
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    addWorktree(repo, 'candidate');
    mergeThatConflicts(repo, 'theirs');

    const blocked = report(repo, {
      landing: {
        sourceBranch: 'wt/candidate',
        mainPath: realpathSync(repo),
        mainGitDir: resolveGitDir(repo),
        mainIdentity: 'test-main-identity',
      },
    });
    expect(blocked.code).toBe(1);
    expect(blocked.err).toContain('BLOCKS selected landing');

    git(repo, 'merge', '--abort');
    const marker = join(resolveGitDir(repo), 'AUTO_MERGE');
    writeFileSync(marker, `${git(repo, 'rev-parse', 'HEAD^{tree}').trim()}\n`);
    const recovery = report(repo, {
      landing: {
        sourceBranch: 'wt/candidate',
        mainPath: realpathSync(repo),
        mainGitDir: resolveGitDir(repo),
        mainIdentity: 'test-main-identity',
      },
    });
    expect(recovery.code).toBe(0);
    expect(recovery.out).toContain('designated-main orphan AUTO_MERGE');
    expect(existsSync(marker)).toBe(true);
  });

  it('keeps an unrelated marker-only AUTO_MERGE visible without blocking a pinned landing scope', () => {
    const repo = makeRepo();
    addWorktree(repo, 'candidate');
    const unrelated = addWorktree(repo, 'unrelated');
    const tree = git(unrelated, 'rev-parse', 'HEAD^{tree}');
    writeFileSync(join(resolveGitDir(unrelated), 'AUTO_MERGE'), `${tree}\n`);

    const r = report(repo, {
      landing: {
        sourceBranch: 'wt/candidate',
        mainPath: realpathSync(repo),
        mainGitDir: resolveGitDir(repo),
        mainIdentity: 'test-main-identity',
      },
    });

    expect(r.code).toBe(0);
    expect(r.out).toContain('landing scope clear for wt/candidate');
    expect(r.err).toContain('AUTO_MERGE marker has no primary operation marker');
    expect(r.err).toContain('LANDING SCOPE: unrelated worktree; preserved and non-blocking');
  });

  it('blocks a selected candidate whose only operation marker is AUTO_MERGE', () => {
    const repo = makeRepo();
    const candidate = addWorktree(repo, 'candidate');
    const tree = git(candidate, 'rev-parse', 'HEAD^{tree}');
    writeFileSync(join(resolveGitDir(candidate), 'AUTO_MERGE'), `${tree}\n`);

    const r = report(repo, {
      landing: {
        sourceBranch: 'wt/candidate',
        mainPath: realpathSync(repo),
        mainGitDir: resolveGitDir(repo),
        mainIdentity: 'test-main-identity',
      },
    });

    expect(r.code).toBe(1);
    expect(r.out).toContain('landing scope BLOCKED for wt/candidate');
    expect(r.err).toContain('AUTO_MERGE marker has no primary operation marker');
    expect(r.err).toContain('BLOCKS selected landing');
  });

  it('emits findings as JSON with no prose mixed in', () => {
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    mergeThatConflicts(repo, 'theirs');

    const out = [];
    const err = [];
    const code = run({
      cwd: repo,
      json: true,
      out: { write: (s) => out.push(s) },
      err: { write: (s) => err.push(s) },
      // No `exit` argument: `run` sets `process.exitCode` and returns, so there is
      // nothing to stub. A stub left here asserts a seam the code deliberately does not
      // have — see `run`'s docstring for why.
    }).code;

    expect(code).toBe(1);
    // A caller parsing this cannot also be reading a warning it did not ask for.
    expect(err).toEqual([]);
    const doc = JSON.parse(out.join(''));
    expect(doc.scanned).toBe(1);
    expect(doc.findings[0]).toMatchObject({
      name: expect.any(String),
      operations: [{ operation: 'merge' }],
      unmerged: ['f.txt'],
    });
  });
});

describe("the third review's findings, pinned", () => {
  it('finds the administrative directory of a dot-prefixed worktree, whose name git sanitises', () => {
    // Git rewrites a LEADING `.` to `-` in the administrative directory name, so
    // `basename(path)` is the wrong key for every dot-prefixed worktree. The first
    // version of this lookup derived `<common>/worktrees/<basename>`, which does not
    // exist for these — and reported `readError`, the same "could not look" it uses for
    // a worktree that really is gone. The match is made against the `gitdir` file's
    // contents instead, so it cannot depend on a naming rule.
    const repo = makeRepo();
    const dir = join(scratch(), '.hidden');
    git(repo, 'worktree', 'add', '-b', 'wt/dot', dir);
    expect(basename(resolveAdminDirFor(resolveCommonDir(repo), dir))).toBe('-hidden');
    expect(resolveAdminDirFor(resolveCommonDir(repo), dir)).not.toBeNull();
  });

  it("does not match one worktree's administrative directory to another", () => {
    const repo = makeRepo();
    const a = addWorktree(repo, 'one');
    const b = addWorktree(repo, 'two');
    expect(resolveAdminDirFor(resolveCommonDir(repo), a)).not.toBe(resolveAdminDirFor(resolveCommonDir(repo), b));
    expect(resolveAdminDirFor(resolveCommonDir(repo), join(scratch(), 'never-existed'))).toBeNull();
  });

  it('refuses rather than reporting an empty roster as clean', () => {
    // The previous version of this case asserted `ok: true` and
    // `worktrees.length > 0` — the opposite of its own title — and its `findings([])`
    // line could not fail, because `findings` filters. Neither drove the
    // `entries.length === 0` branch the name promises.
    //
    // Driving it needs a git whose `worktree list` succeeds and answers with nothing,
    // which no real repository does. So the roster reader is driven directly, and the
    // scan's own empty-parse guard is asserted on the real repository as a floor.
    expect(parseWorktreeListing('')).toEqual([]);
    // Attributes before any `worktree` record must not INVENT one. The first version of
    // this case expected `[{ path: null }]` here, which would have made a lost record
    // look like a worktree at the filesystem root.
    expect(parseWorktreeListing('detached\0bare\0')).toEqual([]);
    expect(parseWorktreeListing('HEAD abc123\0branch refs/heads/main\0')).toEqual([]);

    const scanned = scanRepository(makeRepo());
    expect(scanned.ok).toBe(true);
    expect(scanned.worktrees).toHaveLength(1);
  });

  it('records an unmerged read that failed instead of throwing out of the scan', () => {
    // `unmergedPaths` throws on a non-zero exit by design, and `scanRepository` has to
    // catch it: the first version let it escape, which killed the report for every
    // worktree over one unreadable registration and contradicted the module's own
    // docstring.
    //
    // A mutation review DELETED that try/catch and this test still passed, because the
    // body drove a healthy merge and asserted `readError === null` — which is what a
    // guarded healthy read returns too. So it now drives a FAILING reader, which is
    // what the guard exists for; deleting the guard makes it throw.
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    const path = addWorktree(repo, 'linked');
    git(path, 'checkout', '-B', 'wt/linked');
    mergeThatConflicts(path, 'theirs');

    const boom = () => {
      throw new Error('Command failed: git diff --name-only --diff-filter=U -z');
    };
    const worktrees = scanRepository(repo, { unmergedOf: boom }).worktrees;
    const found = worktrees.find((worktree) => samePath(worktree.path, path));
    expect(found).toBeDefined();
    if (!found) throw new Error('scan did not report the linked worktree');
    if (process.platform !== 'win32') {
      const realpathFound = worktrees.find((w) => realpathSync(w.path) === realpathSync(path));
      expect(realpathFound).toBe(found);
    }
    expect(samePath(found.path, path)).toBe(true);
    // The operation is still known — that is the point of recording rather than throwing.
    expect(found.operations.map((o) => o.operation)).toEqual(['merge']);
    expect(found.unmerged).toEqual([]);
    expect(found.readError).toMatch(/diff-filter=U/);
    // And it survives into the report, rather than the worktree being lost.
    expect(findings([found])).toHaveLength(1);
  });

  it('names a discard command that discards, and never `git bisect reset`', () => {
    // The CAREFUL line regressed once: it went back to filtering operations rather than
    // reusing `destructive`, so a bisect beside a merge printed `git bisect reset` under a
    // heading saying it DISCARDS resolution state. Restoring the old filter failed zero
    // tests, which is why this is pinned on the OUTPUT rather than on the implementation.
    const both = {
      name: 'w',
      path: '/w',
      branch: null,
      present: true,
      operations: [
        { operation: 'bisect', marker: 'BISECT_LOG', value: null },
        { operation: 'merge', marker: 'MERGE_HEAD', value: 'abc123' },
      ],
      unmerged: ['f.txt'],
      readError: null,
    };
    const r = report(() => [both]);
    expect(r.err).toContain('CAREFUL');
    expect(r.err).toContain('git merge --abort');
    expect(r.err).not.toContain('git bisect reset');
  });

  it('advises on a squash beside a bisect, where the earlier branch gave up', () => {
    // The else-branch used `every(op => abortCommand(op) === null)`, which a bisect
    // fails because it returns a string — so this shape printed no advice at all.
    const shape = {
      name: 'w',
      path: '/w',
      branch: null,
      present: true,
      operations: [
        { operation: 'squash', marker: 'SQUASH_MSG', value: null },
        { operation: 'bisect', marker: 'BISECT_LOG', value: null },
      ],
      unmerged: [],
      readError: null,
    };
    const r = report(() => [shape]);
    expect(r.err).not.toContain('CAREFUL');
    expect(r.err).toMatch(/decide by hand/);
  });

  it('advises on a bisect alone, which has no discard command to name', () => {
    const bisect = {
      name: 'w',
      path: '/w',
      branch: null,
      present: true,
      operations: [{ operation: 'bisect', marker: 'BISECT_LOG', value: null }],
      unmerged: [],
      readError: null,
    };
    expect(report(() => [bisect]).err).toMatch(/decide by hand/);
  });

  it('says which operation git cannot abandon, and does not claim there is no marker', () => {
    const squash = {
      name: 'w',
      path: '/w',
      branch: null,
      present: true,
      operations: [{ operation: 'squash', marker: 'SQUASH_MSG', value: null }],
      unmerged: ['f.txt'],
      readError: null,
    };
    const r = report(() => [squash]);
    expect(r.err).toMatch(/None of these has a command that would discard/);
    expect(r.err).not.toContain('git squash --abort');
  });
});

describe('the roster cannot be trusted on its own', () => {
  // Windows ignores POSIX chmod mode bits, so this cannot hide the admin directory there.
  it.skipIf(process.platform === 'win32')(
    'reports a worktree whose administrative directory git can no longer describe',
    () => {
      // Found by a review with a single `chmod`, and it is the worst failure this module
      // can have: `chmod 000 <gitdir>/worktrees/<name>` makes `git worktree list
      // --porcelain` OMIT the registration entirely — the roster silently shrank from
      // three entries to two — while `MERGE_HEAD` sat in the directory that had just
      // become unreadable. The report said "clean" and exited 0, which is the one output
      // this module exists to never produce, and it falsified both `scanRepository`'s
      // docstring and the sentence in `docs/ORCHESTRATION.md` about reporting a worktree
      // it could not describe as unreadable rather than clean.
      //
      // `chmod` rather than a stub because the whole point is that git's OWN roster
      // command loses the entry; an injected reader could only prove the cross-check runs,
      // not that it has anything to catch.
      const repo = addConflictingBranch(makeRepo(), 'theirs');
      const path = addWorktree(repo, 'hidden');
      git(path, 'checkout', '-B', 'wt/hidden');
      mergeThatConflicts(path, 'theirs');

      const before = scanRepository(repo).worktrees;
      expect(before.map((w) => w.name)).toContain('hidden');

      const adminDir = join(repo, '.git', 'worktrees', 'hidden');
      chmodSync(adminDir, 0o000);
      try {
        // git itself has now lost it. Asserted, because the rest of the case means nothing
        // if the roster were still complete.
        expect(
          spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' }).stdout
        ).not.toContain('hidden\n');

        const after = scanRepository(repo);
        const found = after.worktrees.find((w) => w.name === 'hidden');
        expect(found, 'the cross-check must re-add what git dropped').toBeDefined();
        // A `chmod 000` makes the state genuinely unreadable, so the honest answer is NOT
        // a recovered `MERGE_HEAD` — it is "here is a registration, and I could not read
        // it". Claiming the merge was found when it was not would be the same defect in
        // the opposite direction.
        expect(found.operations).toEqual([]);
        // The message names the read that actually failed. It used to be inferred from
        // `readdirSync`, which at mode 0111 throws while the markers read perfectly — so
        // it printed "its git state could not be read" directly above the `MERGE_HEAD`
        // it had just read.
        expect(found.readError).toMatch(/gitdir file could not be read/);
        const reported = findings(after.worktrees);
        expect(reported).toHaveLength(1);
        expect(reported[0].name).toBe('hidden');
      } finally {
        chmodSync(adminDir, 0o755);
      }
    }
  );

  // Windows filenames cannot contain newlines; POSIX CI exercises this Git-roster edge case.
  it.skipIf(process.platform === 'win32')(
    'round-trips a worktree path containing a newline, which the roster does not quote',
    () => {
      // `git worktree list --porcelain` does NOT quote its paths, so a worktree at
      // `…/wt\nwith-newline` came back as two records and the path was truncated at the
      // newline. The live worktree then read as absent, the tool stated as FACT that git
      // had dropped state still sitting on disk, and the record for the worktree actually
      // holding the merge never existed. This is the trap `unmergedPaths` documents for
      // `git status --porcelain`, in the same module, and the first version had both.
      const repo = addConflictingBranch(makeRepo(), 'theirs');
      const path = join(scratch(), 'wt\nwith-newline');
      git(repo, 'worktree', 'add', '-qb', 'wt/newline', path);
      git(path, 'checkout', '-q', '-B', 'wt/newline');
      mergeThatConflicts(path, 'theirs');

      const found = scanRepository(repo).worktrees.find((w) => w.path.includes('\n'));
      expect(found, 'the newline path must survive parsing').toBeDefined();
      expect(found.path).toBe(realpathSync(path));
      expect(samePath(found.path, path)).toBe(true);
      expect(found.present).toBe(true);
      expect(found.operations.map((o) => o.operation)).toEqual(['merge']);
      expect(found.unmerged).toEqual(['f.txt']);
    }
  );

  it('reports how many administrative directories the roster accounted for', () => {
    // The cross-check needs a floor to compare against, and a reader that wants to know
    // whether every admin directory was matched gets it here rather than by counting.
    const scanned = scanRepository(makeRepo());
    // One admin directory per LINKED worktree; the primary has none of its own.
    expect(scanned.roster).toBe(scanned.worktrees.length);
    expect(scanned.adminDirs).toBe(0);
  });

  it('does not run the work-tree-only probe against a bare repository', () => {
    // A bare repository is a first-class git layout — what a mirror lives in — and its
    // only roster entry has no working tree, so `git diff --diff-filter=U` answers
    // "fatal: this operation must be run in a work tree" on every run. The tool was
    // therefore permanently red in a valid configuration, which is this module's own
    // stated reason for not being a hook: a report that is always red gets bypassed.
    const bare = makeBareRepo('mirror.git');
    const scanned = scanRepository(bare);
    expect(scanned.ok).toBe(true);
    expect(scanned.worktrees).toHaveLength(1);
    expect(scanned.worktrees[0].bare).toBe(true);
    expect(scanned.worktrees[0].readError).toBeNull();
    expect(findings(scanned.worktrees)).toEqual([]);
  });

  it('still reports an operation in a bare repository, because that state is readable', () => {
    // The probe is skipped, not the reading: `MERGE_HEAD` in a bare git directory is
    // still `MERGE_HEAD`.
    const bare = makeBareRepo('mid-merge.git');
    writeFileSync(join(bare, 'MERGE_HEAD'), 'deadbeef');
    const scanned = scanRepository(bare);
    expect(scanned.worktrees[0].operations).toEqual([{ operation: 'merge', marker: 'MERGE_HEAD', value: 'deadbeef' }]);
    expect(findings(scanned.worktrees)).toHaveLength(1);
  });

  it('scans bare repositories when Git requires them to be named explicitly', () => {
    const bare = makeBareRepo('explicit-only.git');
    writeFileSync(join(bare, 'MERGE_HEAD'), 'deadbeef');

    const implicit = spawnSync('git', ['worktree', 'list', '--porcelain', '-z'], {
      cwd: bare,
      encoding: 'utf8',
      env: EXPLICIT_BARE_ENV,
    });
    expect(implicit.status).not.toBe(0);

    const result = spawnSync(process.execPath, [join(import.meta.dirname, '../repo-state-gate.mjs'), '--json'], {
      cwd: bare,
      encoding: 'utf8',
      env: EXPLICIT_BARE_ENV,
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      scanned: 1,
      ok: true,
      findings: [
        {
          operations: [{ operation: 'merge', marker: 'MERGE_HEAD', value: 'deadbeef' }],
        },
      ],
    });
  });
});

describe('the cross-check must not invent worktrees either', () => {
  it('resolves a relative gitdir, which `git worktree add --relative-paths` writes', () => {
    // A CRITICAL found by an adversarial review. `--relative-paths` is a documented
    // configuration, and git writes a RELATIVE path into the administrative
    // directory's `gitdir` — measured as `../../../rel/.git`, relative to the ADMIN
    // DIRECTORY. Taking `dirname()` of it verbatim yields `../../../rel`, which never
    // matches a roster entry, so the cross-check invented a false orphan on a healthy
    // repository: the report told the operator a live worktree was gone and unreadable,
    // permanently, and `records` exceeded the roster so the worktree was counted twice.
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    const relative = join(scratch(), 'rel');
    const add = spawnSync('git', ['worktree', 'add', '-q', '--relative-paths', '-b', 'wt/rel', relative], {
      cwd: repo,
      encoding: 'utf8',
      env: GIT_ENV,
    });
    const hasRelativeWriter = add.status === 0;
    if (!hasRelativeWriter) {
      expect(`${add.stdout ?? ''}${add.stderr ?? ''}`).toMatch(/unknown option[\s\S]*relative-paths/);
      git(repo, 'worktree', 'add', '-q', '-b', 'wt/rel', relative);
    }
    git(relative, 'checkout', '-q', '-B', 'wt/rel');
    mergeThatConflicts(relative, 'theirs');

    const adminDir = join(repo, '.git', 'worktrees', 'rel');
    const adminGitdir = join(adminDir, 'gitdir');
    if (!hasRelativeWriter) {
      // Apple Git 2.39 predates both the writer and the roster reader for this shape.
      // Build the same administrative link after Git has created the real worktree and
      // conflict, then exercise our resolver directly instead of asking that old Git to
      // parse a format it does not support.
      writeFileSync(adminGitdir, `${relativePath(adminDir, join(relative, '.git'))}\n`);
    }

    // The precondition, asserted: the administrative link really is relative here.
    const gitdir = readFileSync(adminGitdir, 'utf8').trim();
    expect(isAbsolute(gitdir)).toBe(false);

    const resolved = resolveAdminDirFor(resolveCommonDir(repo), relative);
    if (process.platform !== 'win32') {
      expect(realpathSync(resolved)).toBe(realpathSync(adminDir));
    }
    expect(samePath(resolved, adminDir)).toBe(true);
    expect(readOperations(resolved).map((o) => o.operation)).toEqual(['merge']);

    if (hasRelativeWriter) {
      const scanned = scanRepository(repo);
      // No invented record, and no double count.
      expect(scanned.worktrees).toHaveLength(scanned.roster);
      const found = scanned.worktrees.find((w) => w.name === 'rel');
      expect(found.present).toBe(true);
      expect(found.readError).toBeNull();
      expect(found.operations.map((o) => o.operation)).toEqual(['merge']);
      expect(findings(scanned.worktrees)).toHaveLength(1);
    }
  });

  it('does not report a stray directory under the admin root as a lost worktree', () => {
    // A directory with no `gitdir` file is not a worktree git dropped from its roster —
    // it is a directory that is not a worktree: an interrupted `git worktree add`, a temp
    // directory, an editor artefact. Calling it a lost registration asserts git's intent
    // that was never measured, and it made a healthy repository permanently red.
    const repo = makeRepo();
    mkdirSync(join(repo, '.git', 'worktrees', 'stray'), { recursive: true });

    const scanned = scanRepository(repo);
    expect(scanned.worktrees).toHaveLength(scanned.roster);
    expect(findings(scanned.worktrees)).toEqual([]);
  });

  it('does not claim a directory whose git state it did read is unreadable', () => {
    // The previous message inferred readability from `readdirSync`, which throws at mode
    // 0111 while the markers read perfectly — so it printed "its git state could not be
    // read" directly above the `MERGE_HEAD` it had just read. A claim about a read that
    // succeeded is worse than no claim.
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    const path = addWorktree(repo, 'locked');
    git(path, 'checkout', '-B', 'wt/locked');
    mergeThatConflicts(path, 'theirs');
    chmodSync(join(repo, '.git', 'worktrees', 'locked'), 0o111);
    try {
      const found = scanRepository(repo).worktrees.find((w) => w.name === 'locked');
      // Mode 0111 is execute-only: `readdirSync` throws, `readFileSync` of a known name
      // does not. So the state IS read and the message must not deny it.
      expect(found.operations.map((o) => o.operation)).toEqual(['merge']);
      // `null` here is the point: nothing failed, so nothing is claimed.
      expect(found.readError ?? '').not.toMatch(/could not be read/);
    } finally {
      chmodSync(join(repo, '.git', 'worktrees', 'locked'), 0o755);
    }
  });

  it('reports two administrative directories claiming one worktree as unresolvable', () => {
    // A Set cannot see this: the second directory's state is then read by nothing at
    // all. Measured, a `gitdir` naming an already-claimed worktree produced no finding
    // and its `MERGE_HEAD` was never read — real merge state, in a directory git does
    // not list, invisible. The worktree's own `.git` link identifies the authoritative
    // directory; a duplicate must be reported separately so its markers cannot be hidden.
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    const path = addWorktree(repo, 'one');
    git(path, 'checkout', '-B', 'wt/one');
    mergeThatConflicts(path, 'theirs');

    const twin = join(repo, '.git', 'worktrees', 'twin');
    mkdirSync(twin, { recursive: true });
    writeFileSync(join(twin, 'gitdir'), `${join(path, '.git')}\n`);
    writeFileSync(join(twin, 'MERGE_HEAD'), 'deadbeef\n');

    const scanned = scanRepository(repo);
    const reported = findings(scanned.worktrees);
    const duplicate = scanned.worktrees.find((worktree) => samePath(worktree.gitDir, twin));
    expect(duplicate).toMatchObject({
      name: 'twin',
      operations: [{ operation: 'merge', marker: 'MERGE_HEAD', value: 'deadbeef' }],
    });
    expect(reported).toContainEqual(
      expect.objectContaining({
        name: 'twin',
        operations: [{ operation: 'merge', marker: 'MERGE_HEAD', value: 'deadbeef' }],
        readError: expect.stringContaining('administrative directories claim this worktree'),
      })
    );
    expect(reported.some((f) => f.operations.length > 0)).toBe(true);
  });

  it('keeps locked and prunable, which the -z rewrite had been discarding', () => {
    // `locked` is what stops `git worktree prune` deleting the resolution state this tool
    // exists to protect, so dropping it drops the answer to "is this about to be
    // destroyed". `prunable` is the state `dispose-worktree.mjs` refuses on.
    expect(parseWorktreeListing('worktree /w\0locked because in use\0')).toEqual([
      { path: '/w', locked: 'because in use' },
    ]);
    expect(parseWorktreeListing('worktree /w\0locked\0')).toEqual([{ path: '/w', locked: true }]);
    expect(parseWorktreeListing('worktree /w\0prunable gitdir file points to non-existent location\0')).toEqual([
      { path: '/w', prunableReason: 'gitdir file points to non-existent location' },
    ]);
  });

  it('carries bare on every record shape, not only on the present one', () => {
    // Three record shapes exist and `bare` was on one of them, so a single absent
    // worktree changed the key set a `--json` consumer sees.
    const repo = makeRepo();
    const path = addWorktree(repo, 'gone');
    rmSync(path, { recursive: true, force: true });
    const shapes = scanRepository(repo).worktrees;
    for (const shape of shapes) expect(Object.hasOwn(shape, 'bare')).toBe(true);
  });
});

/**
 * A report that only LOOKS must not write.
 *
 * `git status` and `git diff` both refresh the index's cached stat data and rewrite the
 * file under `index.lock` when an entry is stat-stale. Nothing is staged by that, but a
 * concurrent `git add` or `git commit` in the worktree being looked at can fail on the
 * lock. `--no-optional-locks` stops `status` doing it; `diff` ignores the flag and
 * `GIT_OPTIONAL_LOCKS=0` alike, so the unmerged-path read is `ls-files --unmerged`.
 */
describe('read-only reporting leaves every index byte-identical', () => {
  const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

  /**
   * Make `f.txt` stat-stale without changing a byte of it: an mtime an hour old no longer
   * matches the entry the index recorded, and is not racily close to the index's own
   * timestamp, so a refresh MUST rewrite the index.
   */
  function makeStatStale(worktree) {
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(join(worktree, 'f.txt'), past, past);
  }

  /** The control: if a plain `git status` does not rewrite this index, the fixture proves nothing. */
  function expectFixtureCanShowARewrite(worktree, indexFile, before) {
    git(worktree, 'status', '--porcelain=v1');
    expect(sha(indexFile), 'fixture is vacuous: a plain git status did not rewrite the stale index').not.toBe(before);
  }

  it('scanRepository reads unmerged paths from every worktree without rewriting its index', () => {
    const repo = makeRepo();
    const linked = addWorktree(repo, 'linked');
    makeStatStale(repo);
    makeStatStale(linked);
    const mainIndex = join(resolveGitDir(repo), 'index');
    const linkedIndex = join(resolveGitDir(linked), 'index');
    const before = { main: sha(mainIndex), linked: sha(linkedIndex) };

    const scan = scanRepository(repo);

    expect(scan.worktrees.map((w) => w.readError)).toEqual([null, null]);
    expect(existsSync(`${mainIndex}.lock`)).toBe(false);
    expect(sha(mainIndex)).toBe(before.main);
    expect(sha(linkedIndex)).toBe(before.linked);
    expectFixtureCanShowARewrite(repo, mainIndex, before.main);
    expectFixtureCanShowARewrite(linked, linkedIndex, before.linked);
  });

  it('the designated-main status probe does not rewrite the main checkout index', () => {
    const repo = makeRepo();
    expect(registerMainWorktree(repo, { required: true })).toBe(true);
    // Scan BEFORE making the file stale, so this case measures only the main-checkout
    // status probe and not the per-worktree unmerged read covered above.
    const worktrees = scanRepository(repo).worktrees;
    makeStatStale(repo);
    const indexFile = join(resolveGitDir(repo), 'index');
    const before = sha(indexFile);

    const found = mainCheckoutFindings(repo, worktrees);

    // The content is unchanged, so the probe must report nothing dirty; an unknown
    // finding would mean the status probe never ran and the comparison is vacuous.
    expect(found.map((finding) => finding.name)).not.toContain('main-checkout-unknown');
    expect(found.map((finding) => finding.name)).not.toContain('main-checkout-dirty');
    expect(sha(indexFile)).toBe(before);
    expectFixtureCanShowARewrite(repo, indexFile, before);
  });
});

describe('unmergedPaths returns exactly what `git diff --name-only --diff-filter=U` returned', () => {
  /** The reader this module used to run, kept here as the oracle for path parity. */
  const diffUnmerged = (cwd) => git(cwd, 'diff', '--name-only', '--diff-filter=U', '-z').split('\0').filter(Boolean);

  /** A merge in which every one of `paths` conflicts as both-modified. */
  function conflictOn(paths) {
    const repo = makeRepo();
    const put = (path, text) => {
      mkdirSync(join(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), text);
    };
    for (const path of paths) put(path, 'base\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'paths');
    git(repo, 'checkout', '-qb', 'theirs');
    for (const path of paths) put(path, 'theirs\n');
    git(repo, 'commit', '-qam', 'theirs');
    git(repo, 'checkout', '-q', 'main');
    for (const path of paths) put(path, 'ours\n');
    git(repo, 'commit', '-qam', 'ours');
    mergeThatConflicts(repo, 'theirs');
    return repo;
  }

  it('lists a nested path once, root-relative, from the root and from a subdirectory', () => {
    const nested = 'dir/sub/deep.txt';
    const repo = conflictOn([nested, 'top.txt']);
    const subdir = join(repo, 'dir', 'sub');

    // Three index stages per path: the raw listing repeats each one, the reader must not.
    expect(git(repo, 'ls-files', '--unmerged', '-z').split('\0').filter(Boolean)).toHaveLength(6);
    expect(unmergedPaths(repo)).toEqual([nested, 'top.txt']);
    expect(unmergedPaths(repo)).toEqual(diffUnmerged(repo));
    // From a subdirectory the old reader still answered for the whole tree, relative to
    // the root; `--full-name` and `:/` are what keep `ls-files` doing the same.
    expect(diffUnmerged(subdir)).toEqual([nested, 'top.txt']);
    expect(unmergedPaths(subdir)).toEqual(diffUnmerged(subdir));
  });

  // Windows filenames cannot contain tabs or newlines.
  it.skipIf(process.platform === 'win32')('keeps a path containing a tab and a newline verbatim', () => {
    const odd = 'dir/we\tird\nname.txt';
    const repo = conflictOn([odd, 'dir/plain.txt']);

    expect(unmergedPaths(repo)).toEqual(diffUnmerged(repo));
    expect(unmergedPaths(repo)).toContain(odd);
    expect(unmergedPaths(join(repo, 'dir'))).toEqual(diffUnmerged(repo));
  });

  // `ls-files --unmerged` prints a mode, an object id, a stage and the path for EVERY conflict
  // stage (up to three per path), about five times the bytes of the one-path-per-record `diff`
  // form. `execFileSync` defaults to a 1 MiB `maxBuffer`, which that output outgrows at roughly
  // 3,200 conflicted paths where the `diff` form needed roughly 18,000; the read then threw
  // ENOBUFS and every caller treated a big-but-ordinary conflicted merge as an unreadable state.
  it('returns every path of a conflicted merge whose raw listing is larger than 1 MiB', () => {
    const paths = Array.from(
      { length: 4000 },
      (_, index) => `src/generated/conflict-directory/file-${String(index).padStart(5, '0')}.txt`
    );
    const repo = conflictOn(paths);

    // The premise: the raw listing really is past the default buffer, and the `diff` form
    // (the oracle) would have fit in it. Without this the case would pass on any buffer.
    const raw = execFileSync('git', ['ls-files', '--unmerged', '--full-name', '-z', '--', ':/'], {
      cwd: repo,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    expect(Buffer.byteLength(raw)).toBeGreaterThan(1024 * 1024);
    expect(Buffer.byteLength(diffUnmerged(repo).join('\0'))).toBeLessThan(1024 * 1024);

    expect(unmergedPaths(repo)).toEqual(paths);
    expect(unmergedPaths(repo)).toEqual(diffUnmerged(repo));
  });
});

describe('a landing scope blocks only on the selected source and the registered main checkout', () => {
  const landingFor = (repo, sourceBranch = 'wt/candidate') => ({
    sourceBranch,
    mainPath: realpathSync(repo),
    mainGitDir: resolveGitDir(repo),
    mainIdentity: 'test-main-identity',
  });

  /** The scoped report with its structured result, which `report` drops. */
  function scoped(repo, options = {}) {
    const out = [];
    const err = [];
    const result = run({
      cwd: repo,
      out: { write: (text) => out.push(text) },
      err: { write: (text) => err.push(text) },
      ...options,
      landing: options.landing ?? landingFor(repo),
    });
    return { out: out.join(''), err: err.join(''), code: result.code, landing: result.landing };
  }

  /** Every file under the given directories, by relative name and content, so a read-only run can be proven read-only. */
  function fingerprint(...dirs) {
    return dirs.map((dir) =>
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const file = join(entry.parentPath, entry.name);
          return `${relativePath(dir, file)}\u0000${createHash('sha256').update(readFileSync(file)).digest('hex')}`;
        })
        .sort()
    );
  }

  const unrelatedPaths = (r) => r.landing.unrelated.map(({ path }) => path);

  it('lets a detached sibling in a real bisect, which has no branch, stand beside the landing', () => {
    const repo = makeRepo();
    addWorktree(repo, 'candidate');
    const sibling = join(scratch(), 'detached');
    git(repo, 'worktree', 'add', '--detach', sibling);
    git(sibling, 'bisect', 'start');
    expect(existsSync(join(resolveGitDir(sibling), 'BISECT_LOG'))).toBe(true);
    expect(report(repo).code).toBe(1);
    const before = fingerprint(sibling, resolveGitDir(sibling));

    const r = scoped(repo);

    expect(r.code).toBe(0);
    expect(r.out).toContain('landing scope clear for wt/candidate');
    expect(r.err).toContain('BISECT_LOG');
    expect(r.err).toContain('unrelated worktree; preserved and non-blocking');
    expect(unrelatedPaths(r).some((path) => samePath(path, sibling))).toBe(true);
    expect(fingerprint(sibling, resolveGitDir(sibling))).toEqual(before);
  });

  it('lets a detached sibling mid-rebase on the same commit as the candidate stand beside the landing', () => {
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    const candidate = addWorktree(repo, 'candidate');
    const sibling = join(scratch(), 'same-tip');
    git(repo, 'worktree', 'add', '--detach', sibling, 'main');
    expect(git(sibling, 'rev-parse', 'HEAD')).toBe(git(candidate, 'rev-parse', 'HEAD'));
    expect(gitAllowingExit(sibling, 'rebase', 'theirs').status).not.toBe(0);
    expect(existsSync(join(resolveGitDir(sibling), 'rebase-merge'))).toBe(true);
    const before = fingerprint(sibling, resolveGitDir(sibling));

    const r = scoped(repo);

    expect(r.code).toBe(0);
    expect(r.err).toContain('rebase');
    expect(unrelatedPaths(r).some((path) => samePath(path, sibling))).toBe(true);
    expect(fingerprint(sibling, resolveGitDir(sibling))).toEqual(before);
  });

  it('lets a named sibling with a dirty merge and an untracked file stand beside the landing', () => {
    const repo = addConflictingBranch(makeRepo(), 'theirs');
    addWorktree(repo, 'candidate');
    const sibling = addWorktree(repo, 'dirty');
    mergeThatConflicts(sibling, 'theirs');
    writeFileSync(join(sibling, 'notes.txt'), 'unsaved\n');
    const before = fingerprint(sibling, resolveGitDir(sibling));

    const r = scoped(repo);

    expect(r.code).toBe(0);
    expect(r.err).toContain('MERGE_HEAD');
    expect(fingerprint(sibling, resolveGitDir(sibling))).toEqual(before);
  });

  it('lets a sibling whose private git directory cannot be read stand beside the landing', () => {
    const repo = makeRepo();
    addWorktree(repo, 'candidate');
    const sibling = addWorktree(repo, 'unreadable');
    rmSync(join(resolveGitDir(sibling), 'HEAD'));
    const unreadable = report(repo);
    expect(unreadable.code).toBe(1);
    expect(unreadable.err).toContain('NOT READ');

    const r = scoped(repo);

    expect(r.code).toBe(0);
    expect(r.out).toContain('landing scope clear for wt/candidate');
    expect(r.err).toContain('NOT READ');
    expect(r.landing.unrelated.map(({ name }) => name)).toEqual(['unreadable']);
    expect(r.landing.blockers).toEqual([]);
  });

  it('lets a sibling whose registration is malformed stand beside the landing', () => {
    const repo = makeRepo();
    addWorktree(repo, 'candidate');
    const sibling = addWorktree(repo, 'malformed');
    const admin = resolveGitDir(sibling);
    rmSync(join(admin, 'gitdir'));
    mkdirSync(join(admin, 'gitdir'));

    const r = scoped(repo);

    expect(r.code).toBe(0);
    expect(r.err).toContain('NOT READ');
    expect(r.err).toContain('could not be read (EISDIR)');
    expect(r.landing.unrelated.map(({ name }) => name)).toEqual(['malformed']);
    expect(r.landing.blockers).toEqual([]);
    expect(existsSync(join(admin, 'gitdir'))).toBe(true);
  });

  it('lets an injected unreadable sibling with no branch stand beside the landing', () => {
    const base = { operations: [], unmerged: [], present: true };
    const worktrees = [
      { ...base, name: 'registered-main', path: '/registered-main', branch: 'main', gitDir: '/registered-main/.git' },
      { ...base, name: 'candidate', path: '/candidate', branch: 'wt/candidate', gitDir: '/candidate/.git' },
      {
        ...base,
        name: 'unknown',
        path: '/unknown',
        branch: null,
        present: false,
        gitDir: '/unknown/.git',
        readError: 'administrative directory could not be described',
      },
    ];

    const r = scoped('/registered-main', {
      landing: {
        sourceBranch: 'wt/candidate',
        mainPath: '/registered-main',
        mainGitDir: '/registered-main/.git',
        mainIdentity: 'test-main-identity',
      },
      scan: () => ({ ok: true, reason: null, roster: worktrees.length, worktrees }),
    });

    expect(r.code).toBe(0);
    expect(r.err).toContain('unknown');
    expect(r.err).toContain('NOT READ');
    expect(r.landing.unrelated).toEqual([{ name: 'unknown', path: '/unknown' }]);
    expect(r.landing.blockers).toEqual([]);
  });

  describe('still blocks what the landing actually depends on', () => {
    const healthy = (overrides = {}) => {
      const base = { operations: [], unmerged: [], present: true, readError: null };
      return [
        { ...base, name: 'registered-main', path: '/registered-main', branch: 'main', gitDir: '/registered-main/.git' },
        { ...base, name: 'candidate', path: '/candidate', branch: 'wt/candidate', gitDir: '/candidate/.git' },
      ].map((record) => ({ ...record, ...(overrides[record.name] ?? {}) }));
    };
    const landing = {
      sourceBranch: 'wt/candidate',
      mainPath: '/registered-main',
      mainGitDir: '/registered-main/.git',
      mainIdentity: 'test-main-identity',
    };
    const through = (worktrees, over = {}) =>
      scoped('/registered-main', {
        landing,
        scan: () => ({ ok: true, reason: null, roster: worktrees.length, worktrees }),
        ...over,
      });

    it('blocks a selected source that cannot be read', () => {
      const r = through(healthy({ candidate: { readError: 'its HEAD could not be read' } }));

      expect(r.code).toBe(1);
      expect(r.landing.blockers).toEqual([{ name: 'candidate', path: '/candidate' }]);
      expect(r.err).toContain('BLOCKS selected landing');
    });

    it('blocks a selected source with an operation in progress', () => {
      const r = through(
        healthy({ candidate: { operations: [{ operation: 'rebase', marker: 'rebase-merge', value: null }] } })
      );

      expect(r.code).toBe(1);
      expect(r.landing.blockers).toEqual([{ name: 'candidate', path: '/candidate' }]);
    });

    it('blocks when no worktree is on the source branch', () => {
      const r = through(healthy(), {
        landing: { ...landing, sourceBranch: 'wt/missing' },
      });

      expect(r.code).toBe(1);
      expect(r.landing.errors).toContain('source branch does not identify exactly one present, non-bare worktree');
    });

    it('blocks when the source checkout is detached, so no record identifies it', () => {
      const r = through(healthy({ candidate: { branch: null } }));

      expect(r.code).toBe(1);
      expect(r.landing.errors).toContain('source branch does not identify exactly one present, non-bare worktree');
    });

    it('blocks a registered main checkout that cannot be read', () => {
      const r = through(healthy({ 'registered-main': { readError: 'its index could not be read' } }));

      expect(r.code).toBe(1);
      expect(r.landing.errors.join(' ')).toContain('registered main checkout could not be read');
    });

    it('blocks a registered main checkout with an operation in progress', () => {
      const r = through(
        healthy({ 'registered-main': { operations: [{ operation: 'merge', marker: 'MERGE_HEAD', value: null }] } })
      );

      expect(r.code).toBe(1);
      expect(r.landing.blockers).toEqual([{ name: 'registered-main', path: '/registered-main' }]);
    });

    it('blocks without naming a branchless sibling when no source branch was given', () => {
      const r = through(
        [
          ...healthy(),
          {
            operations: [],
            unmerged: [],
            present: true,
            name: 'bisect',
            path: '/bisect',
            branch: null,
            gitDir: '/bisect/.git',
            readError: null,
          },
        ].map((record) =>
          record.name === 'bisect'
            ? { ...record, operations: [{ operation: 'bisect', marker: 'BISECT_LOG', value: null }] }
            : record
        ),
        { landing: { ...landing, sourceBranch: null } }
      );

      expect(r.code).toBe(1);
      expect(r.landing.errors).toContain('source branch must identify a non-main candidate branch');
      expect(r.landing.blockers).toEqual([]);
      expect(r.landing.unrelated).toEqual([{ name: 'bisect', path: '/bisect' }]);
    });

    it('blocks every record that claims the source branch or shares its path when more than one does', () => {
      const claim = { operations: [], unmerged: [], present: true, readError: null };
      const worktrees = [
        ...healthy(),
        {
          ...claim,
          name: 'twin',
          path: '/twin',
          branch: 'wt/candidate',
          gitDir: '/twin/.git',
          operations: [{ operation: 'merge', marker: 'MERGE_HEAD', value: null }],
        },
        {
          ...claim,
          name: 'ghost',
          path: undefined,
          branch: 'wt/candidate',
          gitDir: '/ghost/.git',
          readError: 'unreadable',
        },
        { ...claim, name: 'shadow', path: '/twin', branch: null, gitDir: '/shadow/.git', readError: 'unreadable' },
        { ...claim, name: 'bystander', path: '/bystander', branch: null, gitDir: '/bystander/.git', readError: 'x' },
      ];

      const r = through(worktrees);

      expect(r.code).toBe(1);
      expect(r.landing.errors).toContain('source branch does not identify exactly one present, non-bare worktree');
      expect(r.landing.blockers.map(({ name }) => name).sort()).toEqual(['ghost', 'shadow', 'twin']);
      expect(r.landing.unrelated).toEqual([{ name: 'bystander', path: '/bystander' }]);
    });

    it('blocks a main identity that was not verified', () => {
      const r = through(healthy(), { landing: { ...landing, mainIdentity: '' } });

      expect(r.code).toBe(1);
      expect(r.landing.errors).toContain('registered main identity was not verified against its private Git directory');
    });

    it('blocks a record that reuses the selected source checkout path, whatever branch it claims', () => {
      const worktrees = [
        ...healthy(),
        {
          operations: [],
          unmerged: [],
          present: true,
          name: 'shadow',
          path: '/candidate',
          branch: null,
          gitDir: '/shadow/.git',
          readError: 'its HEAD could not be read',
        },
      ];

      const r = through(worktrees);

      expect(r.code).toBe(1);
      expect(r.landing.blockers).toEqual([{ name: 'shadow', path: '/candidate' }]);
    });
  });
});

describe('bounded diagnostic metadata reads (PEWORK-1508)', () => {
  function fakeMetadata(
    bytes,
    { kind = 'file', size = bytes.length, openedKind = kind, changed = false, missing = false, openError = null } = {}
  ) {
    const calls = [];
    let offset = 0;
    const stat = (type, ino = 7) => ({ isFile: () => type === 'file', size, dev: 1, ino });
    const io = {
      lstatSync() {
        calls.push('lstat');
        if (missing) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return stat(kind);
      },
      openSync() {
        calls.push('open');
        if (openError) throw openError;
        return 42;
      },
      fstatSync() {
        calls.push('fstat');
        return stat(openedKind, changed ? 8 : 7);
      },
      readSync(fd, target, start, length) {
        calls.push('read');
        expect(fd).toBe(42);
        expect(start + length).toBeLessThanOrEqual(GIT_METADATA_MAX_BYTES + 1);
        // Model short reads, too, not just a single read returning all bytes.
        const count = Math.min(37, bytes.length - offset, length);
        bytes.copy(target, start, offset, offset + count);
        offset += count;
        return count;
      },
      closeSync(fd) {
        expect(fd).toBe(42);
        calls.push('close');
      },
    };
    return { io, calls };
  }

  it.each(['fifo', 'device', 'directory', 'symlink', 'unknown'])('refuses %s before open or read', (kind) => {
    const { io, calls } = fakeMetadata(Buffer.from('not read'), { kind });
    expect(() => readBoundedGitMetadata('synthetic', io)).toThrow(/bounded regular/);
    expect(calls).toEqual(['lstat']);
  });

  it('refuses an oversized regular file before open', () => {
    const { io, calls } = fakeMetadata(Buffer.alloc(0), { size: GIT_METADATA_MAX_BYTES + 1 });
    expect(() => readBoundedGitMetadata('synthetic', io)).toThrow(/bounded regular/);
    expect(calls).toEqual(['lstat']);
  });

  it('keeps initial missing and empty metadata distinct from a failed open', () => {
    const missing = fakeMetadata(Buffer.alloc(0), { missing: true });
    expect(readBoundedGitMetadata('synthetic', missing.io)).toBeNull();
    expect(missing.calls).toEqual(['lstat']);
    const empty = fakeMetadata(Buffer.alloc(0));
    expect(readBoundedGitMetadata('synthetic', empty.io)).toBe('');
    expect(empty.calls.at(-1)).toBe('close');
    const gone = fakeMetadata(Buffer.alloc(0), { openError: Object.assign(new Error('raced'), { code: 'ENOENT' }) });
    expect(() => readBoundedGitMetadata('synthetic', gone.io)).toThrow(/raced/);
  });

  it('preserves bounded relative and newline-containing native paths', () => {
    const { io, calls } = fakeMetadata(Buffer.from('../../../path\nwith spaces/.git\n'));
    expect(readBoundedGitMetadata('synthetic', io)).toBe('../../../path\nwith spaces/.git');
    expect(calls.at(-1)).toBe('close');
  });

  it('reads at most the cap plus one byte even if the opened file grows', () => {
    const { io, calls } = fakeMetadata(Buffer.alloc(GIT_METADATA_MAX_BYTES + 1, 65), { size: 12 });
    expect(() => readBoundedGitMetadata('synthetic', io)).toThrow(/grew past/);
    expect(calls.at(-1)).toBe('close');
    const exact = fakeMetadata(Buffer.alloc(GIT_METADATA_MAX_BYTES, 65));
    expect(readBoundedGitMetadata('synthetic', exact.io)).toHaveLength(GIT_METADATA_MAX_BYTES);
  });

  it.each([{ changed: true }, { openedKind: 'fifo' }])('refuses changed descriptor before read: %j', (options) => {
    const { io, calls } = fakeMetadata(Buffer.from('x'), options);
    expect(() => readBoundedGitMetadata('synthetic', io)).toThrow(/changed before open/);
    expect(calls).toEqual(['lstat', 'open', 'fstat', 'close']);
  });

  it.each([Buffer.from([0xc3, 0x28]), Buffer.from('path\0tail')])(
    'rejects invalid metadata bytes and closes',
    (bytes) => {
      const { io, calls } = fakeMetadata(bytes);
      expect(() => readBoundedGitMetadata('synthetic', io)).toThrow(/invalid UTF-8|NUL/);
      expect(calls.at(-1)).toBe('close');
    }
  );

  it('bounds a stuck roster subprocess and does not repeat it through bare fallback', () => {
    const executions = [];
    const result = scanRepository('/synthetic', {
      gitExec(command, args, options) {
        executions.push({ command, args, options });
        throw Object.assign(new Error('injected timeout'), { code: 'ETIMEDOUT' });
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'git worktree list timed out', worktrees: [] });
    expect(executions).toHaveLength(1);
    expect(executions[0].options).toMatchObject({ timeout: GIT_DIAGNOSTIC_TIMEOUT_MS, killSignal: 'SIGKILL' });
  });

  it('bounds the explicit bare fallback too', () => {
    const executions = [];
    const result = scanRepository('/synthetic', {
      gitExec(command, args, options) {
        executions.push({ command, args, options });
        throw Object.assign(new Error('injected failure'), { code: executions.length === 1 ? 'EINVAL' : 'ETIMEDOUT' });
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'git worktree list failed', worktrees: [] });
    expect(executions).toHaveLength(2);
    expect(executions[1].options).toMatchObject({ timeout: GIT_DIAGNOSTIC_TIMEOUT_MS, killSignal: 'SIGKILL' });
  });

  it.each(['worktree\0', 'worktree \0', 'worktree relative\0', 'worktree /truncated'])(
    'reports malformed roster output without scanning paths: %j',
    (listing) => {
      const result = scanRepository('/synthetic', { gitExec: () => listing });
      expect(result).toMatchObject({ ok: false, worktrees: [] });
    }
  );

  const oid = 'a'.repeat(40);
  const whole = `worktree /repo\0HEAD ${oid}\0branch refs/heads/main\0\0`;
  it.each([
    ['a path and nothing else', 'worktree /repo\0'],
    ['a record with no HEAD', 'worktree /repo\0\0'],
    ['a HEAD that is not an object id', 'worktree /repo\0HEAD bad\0branch refs/heads/main\0\0'],
    ['both a branch and detached', `worktree /repo\0HEAD ${oid}\0branch refs/heads/main\0detached\0\0`],
    ['a branch with no name', `worktree /repo\0HEAD ${oid}\0branch \0\0`],
    ['bare with a HEAD', `worktree /repo\0bare\0HEAD ${oid}\0\0`],
    ['no end of record', `worktree /repo\0HEAD ${oid}\0detached\0`],
    ['two paths in one record', `worktree /repo\0HEAD ${oid}\0detached\0worktree /other\0\0`],
    ['a good record and then a cut one', `${whole}worktree /other\0`],
  ])('refuses a listing with %s', (_, listing) => {
    const result = scanRepository('/synthetic', { gitExec: () => listing });
    expect(result).toEqual({
      ok: false,
      reason: 'git worktree list produced malformed worktree records',
      detail: expect.stringMatching(/record/),
      worktrees: [],
    });
  });

  it('reports a whole record without an absolute path on that worktree, not on the listing', () => {
    const repo = makeRepo();
    const extra = `worktree relative\0HEAD ${oid}\0detached\0\0`;

    const scanned = scanRepository(repo, {
      gitExec: (command, args, options) => execFileSync(command, args, options) + extra,
    });

    expect(scanned.ok).toBe(true);
    const relative = scanned.worktrees.find((worktree) => worktree.path === 'relative');
    expect(relative).toMatchObject({ readError: 'Git listed it without an absolute path' });
  });

  it('accepts what git prints for unborn, detached, locked and damaged worktrees', () => {
    const repo = makeRepo();
    const base = dirname(repo);
    const at = (name) => join(base, `${basename(repo)}-${name}`);
    git(repo, 'worktree', 'add', '--detach', at('detached'));
    git(repo, 'worktree', 'add', '-b', 'locked', at('with space'));
    git(repo, 'worktree', 'lock', '--reason', 'two\nlines', at('with space'));
    git(repo, 'worktree', 'add', '-b', 'damaged', at('damaged'));
    const head = join(repo, '.git', 'worktrees', basename(at('damaged')), 'HEAD');
    const current = git(repo, 'rev-parse', 'HEAD').trim();

    // A cut object id prints as a partial, non-zero id with neither a branch nor `detached`.
    for (const damage of ['garbage', 'abc', current.slice(0, -1), `${current}junk`]) {
      writeFileSync(head, `${damage}\n`);
      const scanned = scanRepository(repo);
      expect(scanned.ok, damage).toBe(true);
      expect(scanned.worktrees).toHaveLength(4);
    }
    const unborn = scratch();
    git(unborn, 'init', '--initial-branch=main');
    expect(scanRepository(unborn).ok).toBe(true);
  });
});
