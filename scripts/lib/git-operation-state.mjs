/**
 * What git is doing RIGHT NOW, in every worktree, as git itself records it.
 * ------------------------------------------------------------------------
 * `MERGE-INTEGRITY-AUDIT.md` §1 calls this "the whole hazard class in one place",
 * and it is right about the hazard. A worktree with a merge in progress holds
 * resolution state that no commit records, no branch name carries, and `git status`
 * in the main checkout cannot see. The audit's own remedy was a human command:
 *
 *     find .git/worktrees -maxdepth 2 \( -name MERGE_HEAD -o -name rebase-merge \) -print
 *
 * which is the point. The incident was found by a person running a command no gate
 * runs. Nothing in `scripts/` or `.husky/` read a second worktree's GIT DIRECTORY:
 * `workingTreeState` runs `git status --porcelain` in every worktree, which answers a
 * different question about the FILES, and `merge-takeover-guard.mjs` reads its own
 * `MERGE_HEAD`. `rg 'MERGE_HEAD' scripts .husky` returning two guard files is therefore
 * not evidence that the state was covered — both read only the worktree they stand in.
 *
 * WHY NOT `git status`
 * --------------------
 * `git status` in a worktree reports its conflicts, and that is the whole of what
 * it is for. The question this module answers is different: of the fleet, which
 * worktrees are mid-operation, RIGHT NOW, while I am not looking at them. Answering
 * it needs the per-worktree git directory, which is `<common>/.git` for the primary
 * and `<common>/.git/worktrees/<name>` for a linked one, and the state files inside.
 *
 * WHY `SQUASH_MSG` IS HERE
 * -----------------------
 * `git merge --squash` writes NO `MERGE_HEAD`, so the marker that names a merge does
 * not exist for it. Measured: after a conflicting `git merge --squash`, resolving the
 * conflict and staging it, the git directory holds `AUTO_MERGE`, `MERGE_MSG` and
 * `SQUASH_MSG`, the porcelain status is a single `M`, and `git diff
 * --name-only --diff-filter=U` is empty. That is byte-for-byte the shape the
 * `MERGE_HEAD` row catches and the most dangerous one there is — a resolution staged,
 * uncommitted, and invisible — reached by a route the marker table did not cover.
 * `git commit` clears `SQUASH_MSG`, so it does not outlive the operation.
 *
 * WHY `BISECT_LOG` IS HERE
 * -----------------------
 * A bisect rewrites `HEAD` on every step. It is the one operation in this list that
 * can move a worktree off its branch without a commit, and `git status --porcelain`
 * reports it as nothing at all. It is also the operation most likely to be forgotten,
 * because a bisect that reached its answer leaves no conflict, no dirty file and no
 * branch movement behind — only a detached HEAD somebody has to remember to switch
 * back from. Measured: `git bisect start` with no good/bad already writes it.
 *
 * WHAT IS DELIBERATELY NOT HERE
 * ------------------------------
 * `AUTO_MERGE` — written by merge, cherry-pick AND revert, so it would report the
 * same operation three times under one marker. It is NOT a row in the table; instead
 * `readOperations` checks for it ONLY when no primary marker is found, reporting the
 * marker with `operation: null`. The marker alone cannot establish whether an
 * operation is active or stale, or identify which operation produced it. Keeping it
 * visible prevents silence from reading as clean without asserting activity.
 * `MERGE_MSG` — written before the conflict and, on the git measured here, removed
 * with `MERGE_HEAD`; either way a report keyed on it would be reporting a message
 * file rather than an operation.
 * `ORIG_HEAD`, `COMMIT_EDITMSG`, `MERGE_MODE`, `REBASE_HEAD`, `sequencer/` and the
 * rest of the `BISECT_*` family — each is either always accompanied by a row in this
 * table or does not survive the operation it belongs to.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathIdentityKey, samePath } from './path-identity.mjs';
import { isWslRuntime } from './wsl-task-fleet.mjs';

// Bound each Git diagnostic, not the entire fleet scan. SIGKILL avoids waiting
// for a process that ignores SIGTERM; an uninterruptible kernel I/O wait on a
// foreign filesystem still cannot be made safe by a synchronous timeout.
export const GIT_DIAGNOSTIC_TIMEOUT_MS = 15_000;
export const GIT_METADATA_MAX_BYTES = 8192;

function diagnosticGit(args, options, execute = execFileSync) {
  return execute('git', args, { ...options, timeout: GIT_DIAGNOSTIC_TIMEOUT_MS, killSignal: 'SIGKILL' });
}

function metadataError(message, code = 'EINVAL') {
  return Object.assign(new Error(message), { code });
}

/**
 * Read one small regular Git metadata file, never a known FIFO/device/link.
 * O_NOFOLLOW/O_NONBLOCK where supported, fstat the opened descriptor and read
 * at most cap + 1 bytes even if the file grows. This reduces TOCTOU exposure;
 * parent-directory replacement, remote mount I/O and platforms without these
 * flags are not a race-proof security boundary. Null means initial ENOENT only.
 */
export function readBoundedGitMetadata(path, io = fs, { raw = false } = {}) {
  let before;
  try {
    before = io.lstatSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!before.isFile() || before.size > GIT_METADATA_MAX_BYTES) {
    // A directory keeps the code a plain read would report.
    throw metadataError('not a bounded regular Git metadata file', before.isDirectory?.() ? 'EISDIR' : undefined);
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = io.openSync(path, flags);
  try {
    const opened = io.fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.size > GIT_METADATA_MAX_BYTES ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    ) {
      throw metadataError('Git metadata changed before open');
    }
    const buffer = Buffer.alloc(GIT_METADATA_MAX_BYTES + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = io.readSync(fd, buffer, used, buffer.length - used, null);
      if (count === 0) break;
      used += count;
    }
    if (used > GIT_METADATA_MAX_BYTES) throw metadataError('Git metadata grew past the read bound');
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, used));
    } catch {
      throw metadataError('invalid UTF-8 in Git metadata');
    }
    if (text.includes('\0')) throw metadataError('NUL in Git metadata');
    return raw ? text : text.trim();
  } finally {
    io.closeSync(fd);
  }
}

// A visible Windows/drive-mounted path under WSL must not be synchronously
// traversed by this global diagnostic. Alias/foreign mount discovery is the
// separate WSL native-fleet preflight; this only handles obvious spellings.
function knownForeignPath(path) {
  return isWslRuntime() && (/^[a-z]:[\\/]|^\\\\/i.test(path) || /^\/mnt\/[a-z](?:\/|$)/i.test(path));
}

/** Why a listed worktree is reported without being opened, or null when it can be. */
function untraversableReason(path) {
  if (knownForeignPath(path)) {
    return 'worktree names a foreign WSL path; not traversed (check a Windows checkout with Windows Git and Node, docs/WINDOWS-GOTCHAS.md)';
  }
  // Git before 2.48 prints a damaged registration's content as the path.
  return path && isAbsolute(path) ? null : 'Git listed it without an absolute path';
}

/**
 * Where git records each operation, and what to call it.
 *
 * `file` is a marker the mere existence of which means the operation is in
 * progress; `dir` is the same for a directory, which `git am` and `git rebase` both
 * use. The table is data rather than a chain of `if (existsSync(...))` calls in a
 * caller because the set of files git maintains is the part that grows between
 * versions, and a caller that hard-codes it has to be edited every time.
 *
 * `value: true` names the one file whose CONTENTS are worth reporting. Only one row
 * carries it, deliberately: an earlier version had `MERGE_HEAD` as a bare existence
 * check and a second `merge` row carrying the value, and the dedup filled the gap
 * from whichever came second — so a real merge reported its target as "Merge branch
 * 'theirs'\n\n# Conflicts: …" instead of the sha. The most useful fact in the report
 * has to come from the file that holds it, and a table with two rows for one
 * operation is a table that can disagree with itself.
 */
export const OPERATION_MARKERS = [
  { operation: 'merge', file: 'MERGE_HEAD', value: true },
  { operation: 'squash', file: 'SQUASH_MSG' },
  { operation: 'cherry-pick', file: 'CHERRY_PICK_HEAD' },
  { operation: 'revert', file: 'REVERT_HEAD' },
  { operation: 'rebase', dir: 'rebase-merge' },
  { operation: 'rebase', dir: 'rebase-apply' },
  { operation: 'bisect', file: 'BISECT_LOG' },
];

/**
 * What a marker file's contents add to the report.
 *
 * `MERGE_HEAD` holds the sha being merged in, which is the single most useful fact
 * in the report: it names the commit an unattended `git commit` would land alongside
 * this worktree's own.
 *
 * Only for a `file` marker; a row carrying both `dir` and `value` has no value.
 * Refuse oversized or nonregular metadata before reading it.
 */
const MAX_VALUE_CHARS = 40;

/** Trim a marker file's contents to one readable line, or null when unusable. */
function readMarkerValue(gitDir, marker) {
  if (!marker.value || marker.dir) return null;
  try {
    const trimmed = readBoundedGitMetadata(join(gitDir, marker.file));
    if (!trimmed) return null;
    return trimmed.length > MAX_VALUE_CHARS ? `${trimmed.slice(0, MAX_VALUE_CHARS)}…` : trimmed;
  } catch {
    // Fail-OPEN for the value and fail-CLOSED for the operation: the row is still
    // reported, so a reader is still told something is in progress, and only the
    // target line is missing. Losing the target is recoverable; losing the warning is
    // the failure this module exists to prevent.
    return null;
  }
}

/**
 * Git operation markers in ONE worktree, given its git directory.
 *
 * PURE WITH RESPECT TO THE FILESYSTEM, and separated from `scanRepository` so a
 * test can build a directory shape on disk and read it without a repository, a git
 * binary, or a network. That matters more here than it looks: the marker set is the
 * part of this module most likely to be wrong, because it is the part that has to
 * track git, and a test that needs `git init` to check a filename cannot check the
 * filename.
 *
 * Deduplicated by operation name, and SORTED, because `rebase-apply` and
 * `rebase-merge` can both be present and a report that says "rebase" twice reads as
 * two problems where there is one. The FIRST row wins, which keeps the marker named
 * in the report stable for a given operation.
 *
 * Returns `[]` for a directory that is not a git directory at all, which is the
 * fail-open arm: a reader that cannot place a worktree reports nothing rather than
 * throwing, so one unreadable directory cannot hide the others. That is a statement
 * about `readOperations` alone — `scanRepository` does NOT fail open, and must not,
 * because a report that cannot say "I could not look" says "clean" instead.
 */
export function readOperations(gitDir) {
  if (!gitDir) return [];
  const seen = new Set();
  const found = [];
  for (const marker of OPERATION_MARKERS) {
    const path = join(gitDir, marker.file ?? marker.dir);
    if (!existsSync(path)) continue;
    if (seen.has(marker.operation)) continue;
    seen.add(marker.operation);
    found.push({
      operation: marker.operation,
      marker: marker.file ?? marker.dir,
      value: readMarkerValue(gitDir, marker),
    });
  }

  // FALLBACK: surface an unpaired AUTO_MERGE marker. `AUTO_MERGE` is written by
  // merge, cherry-pick AND revert, so it cannot distinguish them and is not in the
  // table. With all primary markers absent, the marker alone cannot tell us whether
  // an operation is incomplete or the marker is stale. Keep the finding visible so
  // the worktree is not reported clean; leave `operation` null and let the owner-aware
  // recovery procedure decide what the artifact means. `abortCommand` returns null
  // when no operation is identified. Only fires when found.length is 0, so a real
  // merge/cherry-pick/revert is always named correctly first.
  if (found.length === 0 && existsSync(join(gitDir, 'AUTO_MERGE'))) {
    found.push({ operation: null, marker: 'AUTO_MERGE', value: null });
  }

  return found.sort((a, b) => (a.operation ?? '').localeCompare(b.operation ?? ''));
}

/**
 * The command that abandons an operation, or `null` when git has none.
 *
 * Takes an OPERATION OBJECT — one entry of what `readOperations` returns — and never
 * a bare name, because the two rebase rows do not share a remedy and the squash row has
 * none. An earlier version accepted both and took the name when given one, so
 * `rebase-apply` — which `git am` writes — was told to run `git rebase --abort`.
 * Measured on `git am`: that exits 128 with "It looks like 'git am' is in progress.
 * Cannot rebase." A report built on the operation name alone handed out a command that
 * fatals, on the same table row whose special case for `bisect` existed precisely
 * because a remedy that does not work is worse than none.
 *
 * `null` is the general form of that principle, not a special case for one row:
 *
 * - `bisect` has no `--abort` at all; its command is `git bisect reset`, verified
 *   against the binary.
 * - `squash` has NO abandon command. `git merge --squash` writes no `MERGE_HEAD`, so
 *   `git merge --abort` answers "fatal: There is no merge to abort (MERGE_HEAD
 *   missing)", and `git squash` is not a command. The only thing that discards the
 *   staged resolution is `git reset --hard`, which is not something to hand an
 *   operator as a remedy. So this returns `null` and the caller says there is no
 *   command, which is the truth and is actionable — commit it or reset by hand.
 */
export function abortCommand(operation) {
  // A marker-only entry has no identified operation. Returning a guessed command
  // would be unsafe, so this returns null and the caller advises by hand.
  if (typeof operation?.operation !== 'string') return null;
  if (operation.operation === 'bisect') return 'git bisect reset';
  // `rebase-apply` is `git am`, whose abandon is `git am --abort`.
  if (operation.operation === 'rebase')
    return operation.marker === 'rebase-apply' ? 'git am --abort' : 'git rebase --abort';
  // Measured: neither `git merge --abort` nor `git squash --abort` works here.
  if (operation.operation === 'squash') return null;
  return `git ${operation.operation} --abort`;
}

/** 256 MiB: room for several hundred thousand conflicted paths, still a finite ceiling. */
const UNMERGED_LISTING_MAX_BYTES = 256 * 1024 * 1024;

/**
 * The paths this worktree's INDEX cannot resolve: `git ls-files --unmerged`.
 *
 * This is the signal every parser in this repository is missing. `workingTreeState`
 * counts a non-`??` porcelain line as modified, so a `UU` path is an ordinary
 * modification and a conflict is indistinguishable from an edit; and the shape the
 * audit calls most dangerous — conflicts RESOLVED in the working tree but not STAGED
 * — is byte-identical to a staged edit under that parser too. Compared against
 * `git ls-files -u` on every conflicted shape built for this module, the path sets
 * are identical, including `UD` and a path unmerged in the index whose file is gone
 * from the working tree.
 *
 * `-z` because a path may contain a newline and a NUL-separated read is the only one
 * of the two in play that cannot be wrong about where a path ends. Verified on a path
 * containing one: this returns it verbatim where `git status --porcelain` returns the
 * quoted form.
 *
 * WHY `ls-files --unmerged` AND NOT `diff --name-only --diff-filter=U`. The two return
 * the same paths on every conflicted shape built for this module, so the choice is not
 * about what they find. It is that this is a READ, and `git diff` is not: it refreshes
 * the index's cached stat data and rewrites the file under `index.lock` whenever any
 * entry is stat-stale, and neither `--no-optional-locks` nor `GIT_OPTIONAL_LOCKS=0`
 * stops it (measured on git 2.43 and 2.50; `git status` honours both). A scan runs
 * this against EVERY worktree, so the `diff` form rewrote every index in the
 * repository, including ones whose owner was mid-`git add`, which then failed on the
 * lock. `ls-files` opens the index and never writes it. A refresh stages nothing, so
 * this does not explain staged paths appearing; it is why a report must not be able
 * to collide with a writer.
 *
 * `--full-name` and the `:/` pathspec keep what `diff --name-only` gave: paths
 * relative to the work-tree root, for the whole tree, whatever directory `cwd` is in.
 * Each record is `<mode> <object> <stage>\t<path>` and a path appears once per conflict
 * stage (up to three), so the result is de-duplicated in first-seen order.
 *
 * `maxBuffer` IS RAISED because that listing is about five times the bytes of the
 * one-path-per-record `diff` form, and `execFileSync` stops at 1 MiB by default. Measured
 * with 4000 conflicted paths of about 58 characters: `diff --name-only` printed about
 * 231 kB, `ls-files --unmerged` about 1.29 MB, which threw ENOBUFS here and made every
 * caller treat an ordinary (if large) conflicted merge as an unreadable state. The
 * ceiling fell from roughly 18,000 conflicted paths to roughly 3,200 for no reason a
 * caller could act on.
 *
 * THROWS on a non-zero exit, deliberately. The caller decides whether that is fatal
 * — `scanRepository` records it and carries on, `readOperationState` records it as a
 * refusal — and a reader that swallowed it here would make those two callers agree
 * by being unable to tell.
 */
export function unmergedPaths(cwd) {
  const out = diagnosticGit(['ls-files', '--unmerged', '--full-name', '-z', '--', ':/'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: UNMERGED_LISTING_MAX_BYTES,
  });
  // A path may itself contain a tab, so split each record at the FIRST one only.
  const paths = out
    .split('\0')
    .filter(Boolean)
    .map((record) => record.slice(record.indexOf('\t') + 1));
  return [...new Set(paths)];
}

/**
 * The absolute git directory of a worktree, or null when git will not say.
 *
 * `--absolute-git-dir` rather than `--git-dir` because the relative form is resolved
 * against the CURRENT directory, so the same call from two worktrees returns two
 * paths into the same directory and a string comparison reports a linked worktree
 * where there is none. `main-worktree-guard.mjs` documents this same trap and
 * reaches for `realpathSync` on both sides for the same reason.
 */
export function resolveGitDir(cwd) {
  try {
    return diagnosticGit(['rev-parse', '--absolute-git-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

/** The shared `.git` directory every worktree's own directory hangs off. */
export function resolveCommonDir(cwd) {
  try {
    return diagnosticGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * The entries under `<common>/worktrees`, or WHY they could not be read.
 *
 * `readError` IS NOT OPTIONAL, and returning a bare `[]` for both "there are none" and
 * "I could not look" is the exact defect this module exists to prevent — one level up
 * from where it was found. Measured: `chmod 000 <gitdir>/worktrees` makes this function
 * return `[]`, the cross-check finds no orphans, and the report says "clean" with exit 0
 * while `MERGE_HEAD` sits in the directory that just became unreadable. `[]` is also
 * what the previous version returned, and its own docstring said so.
 *
 * A SYMLINK to a directory is included. `entry.isDirectory()` is false for one, which
 * silently removed the directory from the cross-check; `statSync` follows the link, and
 * a broken link is an error rather than an absence.
 */
function adminDirs(commonDir) {
  const root = join(commonDir, 'worktrees');
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    // `ENOENT` IS NOT AN ERROR: git creates `<common>/worktrees` only when there is a
    // LINKED worktree, so a repository with none has no such directory and that is the
    // normal case — including every repository in this suite's own fixtures. Treating it
    // as unreadable flagged every clean repository with a synthetic orphan, which is how
    // the first attempt at this fix turned "read nothing" into a permanent false alarm.
    // Only a directory that EXISTS and cannot be read is a finding, and that is
    // `EACCES`, `EPERM`, or a path that is not a directory at all.
    if (error?.code === 'ENOENT') return { dirs: [], readError: null };
    return {
      dirs: [],
      readError: `the administrative directory ${root} exists but could not be read (${error?.code ?? error?.message ?? 'unknown'})`,
    };
  }
  const dirs = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      dirs.push(path);
      continue;
    }
    if (!entry.isSymbolicLink()) continue;
    try {
      if (statSync(path).isDirectory()) dirs.push(path);
    } catch {
      // A broken symlink where an admin directory should be is itself unreadable state.
      dirs.push(path);
    }
  }
  return { dirs, readError: null };
}

/**
 * The git directory of a worktree WHOSE OWN DIRECTORY IS GONE, by matching, not by name.
 *
 * WHY NOT `<common>/worktrees/<basename>`. Because git does not name the administrative
 * directory after the worktree. It sanitises: a LEADING `.` becomes `-`, measured on
 * the git here — a worktree at `.hidden` gets the administrative directory `-hidden`, and
 * one at `.a.b` gets `-a.b`, while `a.b.c` keeps its name. So `basename(path)` is wrong
 * for every dot-prefixed worktree, and the derived path does not exist. An earlier
 * version of this function derived that path and its comment claimed it was "the only
 * place it can be"; for those names it silently produced `readError`, which is the same
 * "reported clean without having established it" class this module exists to remove.
 *
 * So the match is made against the CONTENT instead. Every administrative directory
 * holds a `gitdir` file naming the absolute path of that worktree's `.git` file, so
 * `dirname()` of its contents is the worktree path, and comparing that to the path git
 * listed needs no naming rule at all — it cannot be wrong about a sanitisation this
 * function has never heard of.
 *
 * Returns null when no administrative directory claims that path, which is the honest
 * answer: git has dropped it, or it was never a linked worktree.
 */
export function resolveAdminDirFor(commonDir, worktreePath) {
  if (!commonDir || knownForeignPath(worktreePath)) return null;
  const wanted = realpathIfPresent(worktreePath) ?? worktreePath;
  for (const record of adminDirRecords(commonDir).dirs) {
    if (record.owner !== null && samePath(realpathIfPresent(record.owner) ?? record.owner, wanted)) return record.path;
  }
  return null;
}

/**
 * One pass over the administrative directories, recording what each one CLAIMS.
 *
 * Built once and shared, because the cross-check and the absent-worktree lookup were
 * each enumerating and each reading every `gitdir` — measured at 95 directories that is
 * two `readFileSync` per directory for one answer, and the two answers could disagree.
 *
 * `owner` is the WORKTREE path, resolved. NOT always the same as `dirname(contents)`:
 * `git worktree add --relative-paths` writes a RELATIVE path into `gitdir`, measured as
 * `../../../rel/.git`, and a relative `gitdir` is relative to the ADMINISTRATIVE
 * DIRECTORY. Taking `dirname()` of it verbatim yields `../../../rel`, which resolves
 * against the caller's cwd rather than the admin directory, never matches a roster
 * entry, and so produced a false orphan on a perfectly healthy repository — the report
 * told the operator a live worktree was gone and unreadable, permanently, on a
 * documented git configuration.
 *
 * `readError` per record is the error that ACTUALLY happened, so a message can never
 * claim a read failed that succeeded. The previous version inferred readability from
 * `readdirSync`, which at mode 0111 throws while the markers read perfectly — so it
 * printed "its git state could not be read" immediately above the `MERGE_HEAD` it had
 * just read.
 */
function adminDirRecords(commonDir) {
  const { dirs, readError } = adminDirs(commonDir);
  return {
    readError,
    dirs: dirs.map((dir) => {
      let contents;
      try {
        contents = readBoundedGitMetadata(join(dir, 'gitdir'));
      } catch (error) {
        // Only initial ENOENT is a normal stray directory. Disappearance after
        // lstat or any other read failure remains an unreadable diagnostic.
        // EINVAL is this module's own refusal, so its sentence says which one.
        const why =
          error?.code === 'EINVAL' ? `EINVAL: ${error.message}` : (error?.code ?? error?.message ?? 'unknown');
        return { path: dir, owner: null, readError: `its gitdir file could not be read (${why})` };
      }
      if (contents === null || contents === '') {
        // A directory with an EMPTY gitdir file is not a worktree git manages. Reporting
        // it as one is how a stray directory — an interrupted `git worktree add`, a temp
        // dir, an editor artefact — turned a healthy repository permanently red.
        return { path: dir, owner: null, readError: null, notAWorktree: true };
      }
      const absolute = isAbsolute(contents) ? contents : resolve(dir, contents);
      if (knownForeignPath(contents) || knownForeignPath(absolute)) {
        return { path: dir, owner: null, readError: 'its gitdir file names a foreign WSL path; not traversed' };
      }
      return { path: dir, owner: dirname(absolute), readError: null };
    }),
  };
}

/** `realpathSync` when the path exists, and null when it does not — never a throw. */
function realpathIfPresent(path) {
  if (knownForeignPath(path)) return null;
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** One record of `git worktree list --porcelain -z`, its NUL-ended lines without the empty one. */
function isWholeWorktreeRecord(record) {
  const [first, ...lines] = record.split('\0');
  if (!first.startsWith('worktree ') || lines.some((line) => line.startsWith('worktree '))) return false;
  const heads = lines.filter((line) => line === 'HEAD' || line.startsWith('HEAD '));
  const refs = lines.filter((line) => line === 'detached' || line === 'branch' || line.startsWith('branch '));
  if (lines.includes('bare')) return heads.length === 0 && refs.length === 0;
  if (heads.length !== 1 || !/^HEAD (?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(heads[0])) return false;
  // A worktree whose HEAD Git cannot resolve has neither, and its id is zero or whatever part of
  // one was read. That is damage to report for that worktree, not a broken listing.
  return refs.length === 0 || (refs.length === 1 && (refs[0] === 'detached' || refs[0].length > 'branch '.length));
}

/**
 * What shows that the listing is not one Git printed in full, or null. Every line ends in NUL and
 * an empty line ends each record; a record is its path, then either `bare`, or one `HEAD` object id
 * with at most one of `branch` and `detached`. Other attributes (`locked`, `prunable`, whatever a
 * later Git adds) are not judged here.
 */
function brokenWorktreeListing(listing) {
  if (!listing.endsWith('\0\0')) return 'the listing stops in the middle of a record';
  const broken = listing
    .slice(0, -2)
    .split('\0\0')
    .find((record) => !isWholeWorktreeRecord(record));
  return broken === undefined ? null : `Git cannot have printed this record: ${JSON.stringify(broken.split('\0'))}`;
}

/**
 * Parse `git worktree list --porcelain -z` into records.
 *
 * `-z` IS NOT OPTIONAL, and the version without it had two defects a review drove out
 * with real repositories:
 *
 * `git worktree list --porcelain` does NOT quote its paths. A worktree at
 * `…/wt\nwith-newline` came back as two lines, so `listing.split('\n')` produced the
 * path `…/wt` — truncated at the newline, naming a directory that does not exist. The
 * live worktree then read as `present: false` with `readError`, the tool stated as fact
 * that git had dropped state still sitting on disk, and the record for the worktree that
 * actually held the merge never existed. This is the same trap `unmergedPaths` documents
 * for `git status --porcelain`, in the same file, a few dozen lines away.
 *
 * With `-z` every record is NUL-terminated and a path round-trips verbatim, newline and
 * all. Verified on the git here for newline, space and non-ASCII paths.
 *
 * `bare` is read because a bare repository is a first-class git layout — what a mirror
 * lives in — and its only roster entry has no working tree, so the unmerged-path read
 * answers "fatal: this operation must be run in a work tree" forever.
 * Without this the tool was permanently red in a valid configuration, which is how a
 * report gets bypassed.
 */
export function parseWorktreeListing(listing) {
  const entries = [];
  let current = null;
  for (const record of listing.split('\0')) {
    if (record === '') continue;
    const sep = record.indexOf(' ');
    const key = sep === -1 ? record : record.slice(0, sep);
    const value = sep === -1 ? null : record.slice(sep + 1);
    if (key === 'worktree') {
      if (current) entries.push(current);
      current = { path: value };
    } else if (current && key === 'branch') {
      current.branch = value?.replace('refs/heads/', '');
    } else if (current && record === 'detached') {
      current.detached = true;
    } else if (current && record === 'bare') {
      current.bare = true;
    } else if (current && key === 'locked') {
      // `locked` is what stops `git worktree prune` deleting the very resolution state
      // this tool exists to protect, so discarding it discards the answer to "is this
      // state about to be destroyed". `prunable` is the state `dispose-worktree.mjs`
      // refuses on. Both were dropped because this parser only ever handled four keys,
      // and the `-z` rewrite made the omission read as an oversight rather than as the
      // parser it was.
      current.locked = value === null || value === '' ? true : value;
    } else if (current && key === 'prunable') {
      current.prunableReason = value === null || value === '' ? true : value;
    }
  }
  if (current) entries.push(current);
  return entries;
}

/**
 * The administrative directories that NO roster entry claims.
 *
 * This is the cross-check that closes the hole a review found by `chmod`. When an admin
 * directory cannot be read, `git worktree list --porcelain` does not report the
 * registration AT ALL — measured: `chmod 000 .git/worktrees/<name>` removes the entry,
 * and the roster shrank from three worktrees to two while `MERGE_HEAD` sat in the
 * directory that had just become unreadable. The report then said "clean" and exited 0,
 * which is the one output this module exists to never produce, and it falsified both its
 * own docstring and the sentence in `docs/ORCHESTRATION.md` that says a worktree it could
 * not describe is reported unreadable rather than clean.
 *
 * So the roster is not trusted on its own. Every entry under `<common>/worktrees` is
 * matched against it by the worktree its own `gitdir` file names, and an admin directory
 * no entry claims becomes a record — read for operations, and carrying a `readError`
 * when nothing can claim it. The count is also returned, so a caller can tell "the roster
 * is shorter than the directories on disk" from "it is not".
 *
 * The primary worktree has no admin directory of its own, so a matching count is
 * `adminDirs.length === roster entries - 1`.
 */
function unclaimedAdminDirs(commonDir, entries) {
  // `commonDir` null means git would not say, which is the same failure as a directory
  // it could not read: reported, not folded into "there were none".
  if (!commonDir)
    return {
      orphans: [],
      readError: 'git rev-parse --git-common-dir failed, so the administrative directories could not be enumerated',
    };

  const scanned = adminDirRecords(commonDir);

  // Group by filesystem identity, not path spelling: Git and Node can name one
  // Windows directory through a long path and an 8.3 alias. Keep every admin path in
  // the group because two admin directories claiming one worktree is still ambiguous.
  const owners = new Map();
  for (const record of scanned.dirs) {
    if (record.owner === null) continue;
    const key = realpathIfPresent(record.owner) ?? record.owner;
    const identity = pathIdentityKey(key);
    if (!owners.has(identity)) owners.set(identity, { owner: key, paths: [] });
    owners.get(identity).paths.push(record.path);
  }

  const orphans = [];
  for (const record of scanned.dirs) {
    // A directory with no `gitdir` file, or an empty one, is NOT a worktree git dropped
    // from its roster. It is a directory that is not a worktree: an interrupted
    // `git worktree add`, a temp directory, an editor artefact. Reporting it as a lost
    // registration asserts git's intent that was never measured, and it made a healthy
    // repository permanently red.
    if (record.notAWorktree === true) continue;

    const ownerKey = record.owner === null ? null : (realpathIfPresent(record.owner) ?? record.owner);
    const ownerGroup = ownerKey === null ? null : (owners.get(pathIdentityKey(ownerKey)) ?? null);
    const registeredEntry =
      ownerKey === null
        ? null
        : (entries.find(
            (entry) => !knownForeignPath(entry.path) && samePath(realpathIfPresent(entry.path) ?? entry.path, ownerKey)
          ) ?? null);
    if (registeredEntry && ownerGroup?.paths.length === 1) continue;

    if (registeredEntry && ownerGroup && ownerGroup.paths.length > 1) {
      // The roster names worktrees, not their administrative directories. For a
      // present worktree, its own `.git` link identifies which admin directory is
      // authoritative; every extra directory claiming it must still be inspected for
      // operation markers. If the worktree is gone or its link cannot be read, report
      // every claimant because selecting one would hide state without evidence.
      if (ownerGroup.canonicalGitDir === undefined) {
        ownerGroup.canonicalGitDir = existsSync(ownerKey) ? resolveGitDir(ownerKey) : null;
      }
      const canonicalGitDir = ownerGroup.canonicalGitDir;
      if (canonicalGitDir && samePath(record.path, canonicalGitDir)) continue;
      const ambiguity = canonicalGitDir
        ? `${ownerGroup.paths.length} administrative directories claim this worktree; this directory is not its .git target`
        : `${ownerGroup.paths.length} administrative directories claim this worktree, but its .git target cannot be established`;
      orphans.push({ gitDir: record.path, owner: record.owner, readError: ambiguity });
      continue;
    }

    // A single admin directory is accounted for only when its owner appears in the
    // roster. Merely finding itself in the owners map does not make it registered.
    orphans.push({
      gitDir: record.path,
      owner: record.owner,
      // The message names the read that ACTUALLY failed. Never deny a successful read.
      readError:
        record.readError ??
        'git worktree list does not report this administrative directory, so the worktree is not in the roster',
    });
  }

  return { orphans, readError: scanned.readError };
}

/**
 * Every registered worktree, and what git is doing in each.
 *
 * `git worktree list --porcelain` for the roster rather than walking
 * `.git/worktrees/`, because the directory listing is not the roster: it omits the
 * primary worktree entirely, and a report that cannot see the checkout every other
 * worktree was derived from is not a report about the repository.
 *
 * A registration whose directory is gone is still reported, WITH its operations read
 * from the git directory git left behind. That is found by {@link resolveAdminDirFor},
 * which matches the administrative directory's own `gitdir` file rather than deriving
 * a name — see there for why a derived name is wrong. It matters because
 * `git worktree prune` deletes those state files with no reflog entry and nothing for
 * `git fsck` to recover, so a merge that is invisible there is a merge that is gone.
 * An earlier version reported such a worktree as `operations: []` on the reasoning that
 * reporting it was better than dropping it — and then dropped it, one line later, in
 * `findings`, so the net behaviour was the thing it argued against.
 *
 * `readError` is a FIELD on every record, and it is populated rather than thrown,
 * because the two failure modes are different: a worktree git will not describe is
 * a fact about the repository, and a reader that aborted on it would suppress the
 * other 157. A non-null `readError` is itself a finding, so "I could not look here"
 * can never be reported as "clean here".
 *
 * ONE SPAWN PER WORKTREE is the price of `resolveGitDir`, and it is paid here rather
 * than in a caller: this is an on-demand command, and correctness of the
 * worktree-name-to-gitdir mapping is not something to re-derive.
 *
 * Returns `{ ok: false, reason }` when the roster itself could not read, or read as
 * empty, so the caller can refuse rather than report an empty repository as clean. The
 * second condition is not reachable on the git measured — a repository always lists at
 * least its primary — but an empty parse is the same shape as an unreadable one, and
 * this module's whole argument is that it does not report health it has not
 * established.
 */
export function scanRepository(cwd = process.cwd(), { unmergedOf = unmergedPaths, gitExec = execFileSync } = {}) {
  let listing;
  try {
    listing = diagnosticGit(
      ['worktree', 'list', '--porcelain', '-z'],
      {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
      gitExec
    );
  } catch (error) {
    if (error?.code === 'ETIMEDOUT') {
      return { ok: false, reason: 'git worktree list timed out', detail: error.message, worktrees: [] };
    }
    try {
      // `safe.bareRepository=explicit` disables repository discovery from inside a
      // bare repository; naming its git directory explicitly keeps bare scans usable.
      listing = diagnosticGit(
        [`--git-dir=${cwd}`, 'worktree', 'list', '--porcelain', '-z'],
        {
          cwd,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        },
        gitExec
      );
    } catch (fallbackError) {
      return {
        ok: false,
        reason: 'git worktree list failed',
        detail: `${error?.message ?? String(error)}\nExplicit git-directory lookup failed: ${fallbackError?.message ?? String(fallbackError)}`,
        worktrees: [],
      };
    }
  }

  const entries = parseWorktreeListing(listing);
  if (entries.length === 0) {
    return {
      ok: false,
      reason: 'git worktree list produced no worktree records',
      detail: `\`git worktree list --porcelain -z\` answered with no \`worktree\` record in: ${JSON.stringify(listing)}`,
      worktrees: [],
    };
  }
  const broken = brokenWorktreeListing(listing);
  if (broken) {
    return {
      ok: false,
      reason: 'git worktree list produced malformed worktree records',
      detail: broken,
      worktrees: [],
    };
  }
  const bareRoot =
    entries.length === 1 &&
    entries[0].bare === true &&
    !knownForeignPath(entries[0].path) &&
    samePath(realpathIfPresent(entries[0].path) ?? entries[0].path, realpathIfPresent(cwd) ?? cwd);
  const commonDir = bareRoot ? entries[0].path : resolveCommonDir(cwd);

  // Every admin directory the roster did not account for, read as records below. This
  // is what a `chmod` on an admin directory produces — a registration git can no longer
  // describe, holding state it can no longer be asked about — and it is invisible in the
  // roster itself.
  const cross = unclaimedAdminDirs(commonDir, entries);
  const orphans = cross.orphans.map((orphan) => ({
    name: basename(orphan.gitDir),
    path: orphan.owner ?? `(administrative directory ${orphan.gitDir}, whose gitdir file is unreadable)`,
    branch: null,
    detached: false,
    present: orphan.owner === null ? false : existsSync(orphan.owner),
    gitDir: orphan.gitDir,
    operations: readOperations(orphan.gitDir),
    unmerged: [],
    readError: orphan.readError,
  }));

  return {
    ok: true,
    reason: null,
    worktrees: [
      // One synthetic record when the administrative directories could not be read at
      // all, so the report says so rather than reporting a count it never obtained.
      ...(cross.readError === null
        ? []
        : [
            {
              name: '(administrative directories)',
              path: commonDir,
              branch: null,
              detached: false,
              bare: false,
              present: false,
              gitDir: null,
              operations: [],
              unmerged: [],
              readError: cross.readError,
            },
          ]),
      ...entries.map((entry) => {
        const name = basename(entry.path);
        const untraversable = untraversableReason(entry.path);
        if (untraversable) {
          return {
            name,
            path: entry.path,
            branch: entry.branch ?? null,
            detached: entry.detached === true,
            bare: entry.bare === true,
            present: false,
            gitDir: null,
            operations: [],
            unmerged: [],
            readError: untraversable,
          };
        }
        const present = existsSync(entry.path);

        if (!present) {
          const gitDir = resolveAdminDirFor(commonDir, entry.path);
          return {
            name,
            path: entry.path,
            branch: entry.branch ?? null,
            detached: entry.detached === true,
            bare: entry.bare === true,
            locked: entry.locked ?? false,
            prunableReason: entry.prunableReason ?? null,
            present: false,
            gitDir,
            operations: readOperations(gitDir),
            unmerged: [],
            readError: gitDir
              ? null
              : 'no administrative directory claims this worktree, so its git directory is gone too',
          };
        }

        const gitDir = entry.bare === true ? entry.path : resolveGitDir(entry.path);
        let unmerged = [];
        let readError = gitDir === null ? 'git rev-parse --absolute-git-dir failed' : null;
        // A bare repository's only entry has no working tree, so the work-tree-only query
        // answers "fatal: this operation must be run in a work tree" every time. Its
        // operation state is still readable from the git directory, so only the probe is
        // skipped.
        const bare = entry.bare === true;
        if (!bare) {
          try {
            unmerged = unmergedOf(entry.path);
          } catch (error) {
            // Recorded, not thrown. The operations are still known, and a report that
            // lost the whole worktree over an unreadable index would hide the merge that
            // matters most.
            readError = readError ?? error?.message ?? String(error);
          }
        }
        return {
          name,
          path: entry.path,
          branch: entry.branch ?? null,
          detached: entry.detached === true,
          bare,
          locked: entry.locked ?? false,
          prunableReason: entry.prunableReason ?? null,
          present: true,
          gitDir,
          operations: readOperations(gitDir),
          unmerged,
          readError,
        };
      }),
      ...orphans,
    ],
    // Reported, not enforced: a roster shorter than the directories on disk is the fact
    // the cross-check exists to surface, and a caller that wants to know whether every
    // admin directory was accounted for reads it here. `null` means "not counted",
    // which is deliberately distinct from `0` — a review found `adminDirs()` returning
    // `[]` for an unreadable `<common>/worktrees` and that `0` being reported as a
    // count, so "read nothing" was being reported as "read zero".
    adminDirs: commonDir ? adminDirs(commonDir).dirs.length : null,
    adminDirsReadError: cross.readError,
    roster: entries.length,
  };
}

/**
 * The worktrees a reader has to act on, and nothing else.
 *
 * A worktree with an operation in progress and a worktree with unmerged index
 * entries are DIFFERENT problems with different remedies, and a single boolean
 * cannot carry both: `git merge --abort` on a worktree whose conflicts are already
 * resolved throws the resolution away, which is the one outcome the operator must be
 * warned about rather than invited into. So the finding keeps both lists, and the
 * report says which remedy applies to which.
 *
 * A `readError` is a finding with nothing else set, because that is the only shape
 * in which "no operation in progress" would be an answer nobody established.
 */
export function findings(worktrees) {
  return worktrees
    .filter((w) => (w.operations?.length ?? 0) > 0 || (w.unmerged?.length ?? 0) > 0 || Boolean(w.readError))
    .map((w) => ({
      name: w.name,
      path: w.path,
      branch: w.branch,
      present: w.present,
      operations: w.operations ?? [],
      unmerged: w.unmerged ?? [],
      readError: w.readError ?? null,
      // Whether an abandon command would DISCARD work, named separately so a report
      // can warn about it. Derived from `abortCommand` rather than from the
      // operation's name, because an operation with no abandon command has nothing to
      // warn about and an operation whose command is `git bisect reset` discards
      // nothing — both of which a name-based test would get backwards.
      destructive: (w.operations ?? []).some((o) => abortCommand(o) !== null && o.operation !== 'bisect'),
    }));
}
