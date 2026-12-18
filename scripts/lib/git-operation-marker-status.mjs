/**
 * A tri-state, read-only probe for Git operation markers.
 * -------------------------------------------------------
 * `readOperations` (git-operation-state.mjs) probes each marker with `existsSync`.
 * `existsSync` returns `false` for ENOENT and for EACCES, EPERM, EIO, ELOOP and every
 * other failure alike, so a marker that could not be READ is reported as "no operation
 * in progress". A worktree whose `MERGE_HEAD` sits behind an unreadable directory then
 * looks clean to every consumer that treats an empty list as clean.
 *
 * This module keeps the third answer. Per marker, and for the report as a whole:
 *
 *   absent   `statSync` threw ENOENT on a git directory that was CONFIRMED readable
 *            (it is a directory and `readdirSync` listed it), and `existsSync` agrees.
 *   present  `statSync` succeeded, and `existsSync` agrees. This holds even when the
 *            git directory could not be listed: a successful stat of the marker is
 *            direct evidence, and only the ENOENT side needs the listing.
 *   unknown  anything else: EACCES/EPERM (reason `permission`), any other error code,
 *            including EIO, or an error with no code (reason `io`), `statSync` and
 *            `existsSync` disagreeing or answering with something that is not a stat
 *            result (reason `inconsistent`), an ENOENT on a git directory that could
 *            not be listed (reason `git-dir-unreadable`), or a malformed marker row
 *            (reason `inconsistent`, `marker: null`).
 *
 * THE LISTING GAP (mode 0111 and 0311)
 * ------------------------------------
 * A git directory with execute but no read permission can be stat-ed through, so a
 * marker inside it IS visible to `existsSync` and to `readOperations`, yet it cannot be
 * listed. Refusing to probe at all would discard a present `MERGE_HEAD` that
 * `readOperations` finds. So when `statSync(gitDir)` confirms a directory and
 * `readdirSync(gitDir)` fails, every marker is still probed: a marker stat that
 * succeeds is `present`, an ENOENT is `unknown` (the listing that would have confirmed
 * it could not be read), and `gitDirStatus` carries the readdir failure's reason and
 * code so a consumer sees it. If the git directory cannot be confirmed to be a
 * directory at all, nothing is probed.
 *
 * WHAT IT DOES NOT DO
 * -------------------
 * It only REPORTS. It takes no action on `unknown`, deletes nothing, resets nothing and
 * writes nothing; the only filesystem calls are `statSync`, `readdirSync` and
 * `existsSync`, and they are injectable (`options.fs`) so a test can supply the failures
 * a scratch directory cannot. What a consumer does with `unknown` (hold, retry, ask) is
 * the consumer's policy and is deliberately not decided here.
 *
 * It does not throw from inside a probe either. A malformed injected `fs` (a function
 * missing or throwing, `statSync` returning a non-object, a result with no
 * `isDirectory`) and a malformed marker row become `unknown` entries. The one thrown
 * error is a `TypeError` for a `markers` option that is not an array, because that is
 * a caller bug no filesystem state can explain.
 *
 * AGREEMENT WITH `readOperations`
 * -------------------------------
 * The default marker table IS `OPERATION_MARKERS`, so a new marker added there is
 * probed here. Probing order, first-row-wins deduplication by operation name, the
 * `AUTO_MERGE` fallback (probed only when no primary marker is PRESENT, reported with
 * `operation: null`) and the final sort by operation name are the same as in
 * `readOperations`. For every state `existsSync` can see correctly the `operations`
 * list is entry-for-entry what `readOperations` returns, minus `value`. Every
 * deliberate difference, so none is a surprise:
 *
 *   - `value` (the `MERGE_HEAD` target) is not read; reading it is a separate failure
 *     mode this probe does not report on.
 *   - A missing `gitDir` argument (undefined, null, empty, not a string) is `unknown`
 *     (`not-provided`); `readOperations` returns `[]`.
 *     A truthy non-string `gitDir` (for example `5`) is the same `unknown`, where
 *     `readOperations` throws `ERR_INVALID_ARG_TYPE`.
 *   - A `gitDir` whose OWN stat fails with anything but ENOENT is `unknown` (`permission`
 *     for EACCES/EPERM, e.g. the parent directory is mode 000; `io` for ENOTDIR, ELOOP,
 *     a NUL byte in the path, ENAMETOOLONG); `readOperations` returns `[]` for them.
 *   - A git directory that does not exist is `unknown` (`missing`), and so is a
 *     DANGLING SYMLINK `gitDir`, whose stat is ENOENT; `readOperations` returns `[]`.
 *   - A `gitDir` that is a regular file is `unknown` (`not-a-directory`). That is the
 *     shape of a linked worktree's `.git` POINTER FILE (`gitdir: <path>`): passing the
 *     worktree's `.git` instead of the resolved git directory is a caller mistake, and
 *     `readOperations` answers `[]` for it.
 *   - ELOOP, ENOTDIR and every other non-ENOENT, non-permission error on a marker is
 *     `unknown` (`io`); `existsSync` makes them `false`, i.e. absent.
 *   - EACCES and EPERM on a marker are `unknown` (`permission`); `existsSync` makes
 *     them `false`.
 *   - When `readdirSync(gitDir)` fails, `gitDirStatus` is `unknown` with that failure
 *     and ENOENT markers are `unknown`, but present markers are still reported (see
 *     THE LISTING GAP). `readOperations` has no such state.
 *   - `statSync` and `existsSync` disagreeing is `unknown` (`inconsistent`); the
 *     legacy probe has only `existsSync`.
 *   - `type` is the marker TABLE's declared type (`file` or `dir`), not what is on
 *     disk: a directory named `MERGE_HEAD` is still present with `type: 'file'`, as
 *     `existsSync` also reports it present.
 *
 * RESULT SHAPE
 * ------------
 *   {
 *     gitDir,
 *     state: 'present' | 'unknown' | 'absent',
 *     gitDirStatus: { state: 'readable' } | { state: 'unknown', reason, code },
 *     operations: [{ operation, marker, type: 'file'|'dir', state: 'present' }],
 *     unknown:    [{ operation, marker, type, state: 'unknown', reason, code }],
 *   }
 *
 * `state` is `present` when any marker is present (a definite operation outranks a
 * marker that could not be read), else `unknown` when anything was unknown, else
 * `absent`; `gitDirStatus.state === 'unknown'` forces at least `unknown`. A consumer
 * that wants "provably idle" must test `state === 'absent'`, never
 * `operations.length === 0`: an empty `operations` with a non-empty `unknown` is the
 * very shape `existsSync` collapses into "clean".
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { OPERATION_MARKERS, readOperations } from './git-operation-state.mjs';

const DEFAULT_FS = { existsSync, readdirSync, statSync };

/** The marker `readOperations` falls back to when no primary marker is present. */
const AUTO_MERGE_MARKER = { operation: null, file: 'AUTO_MERGE' };

const PERMISSION_CODES = new Set(['EACCES', 'EPERM']);

/** `{ reason, code }` for a thrown filesystem error (or any other thrown value). */
function classifyError(error) {
  let code = null;
  try {
    code = typeof error?.code === 'string' ? error.code : null;
  } catch {
    // A thrown value whose `code` getter throws has no readable code: it is an `io` failure with no code.
    code = null;
  }
  return { reason: code !== null && PERMISSION_CODES.has(code) ? 'permission' : 'io', code };
}

const unknownOutcome = (reason, code = null) => ({ state: 'unknown', reason, code });

/** The name and declared type of a marker row, or null when the row is malformed. */
function describeMarker(marker) {
  if (marker === null || typeof marker !== 'object') return null;
  const hasFile = marker.file !== undefined && marker.file !== null;
  const hasDir = marker.dir !== undefined && marker.dir !== null;
  if (hasFile === hasDir) return null; // neither, or both: the row names no single marker
  const name = hasFile ? marker.file : marker.dir;
  if (typeof name !== 'string' || name === '') return null;
  return { name, type: hasDir ? 'dir' : 'file' };
}

/**
 * What is known about `gitDir`: `{ status, probeMarkers }`.
 *
 * `status` is `{ state: 'readable' }` only when `statSync` reports a directory AND
 * `readdirSync` lists it. `probeMarkers` is true whenever the stat confirmed a
 * directory, so a failed listing still lets markers be probed (see THE LISTING GAP);
 * it is false for everything where no marker answer could be trusted.
 */
function confirmGitDir(gitDir, fs) {
  if (typeof gitDir !== 'string' || gitDir === '') {
    return { status: unknownOutcome('not-provided'), probeMarkers: false };
  }
  let stat;
  try {
    stat = fs.statSync(gitDir);
  } catch (error) {
    const { reason, code } = classifyError(error);
    return { status: unknownOutcome(code === 'ENOENT' ? 'missing' : reason, code), probeMarkers: false };
  }
  let isDirectory;
  try {
    if (stat === null || typeof stat !== 'object' || typeof stat.isDirectory !== 'function') {
      return { status: unknownOutcome('inconsistent'), probeMarkers: false };
    }
    isDirectory = stat.isDirectory();
  } catch (error) {
    return { status: unknownOutcome('io', classifyError(error).code), probeMarkers: false };
  }
  if (!isDirectory) return { status: unknownOutcome('not-a-directory'), probeMarkers: false };
  try {
    fs.readdirSync(gitDir);
  } catch (error) {
    const { reason, code } = classifyError(error);
    return { status: unknownOutcome(reason, code), probeMarkers: true };
  }
  return { status: { state: 'readable' }, probeMarkers: true };
}

/**
 * ONE marker's tri-state. Returns `{ state: 'present' | 'absent' }` or
 * `{ state: 'unknown', reason, code }`. Never throws.
 *
 * `statSync` follows symlinks exactly as `existsSync` does, so a dangling link is
 * absent in both and the two probes keep agreeing. The second probe, `existsSync`, is a
 * cross-check and never the source of truth: if the two disagree something changed
 * between calls or the filesystem is lying, and either way the honest answer is
 * unknown. `listed` is whether the git directory listing was confirmed: without it an
 * ENOENT is not believed.
 */
function probeMarker(gitDir, name, fs, listed) {
  const path = join(gitDir, name);
  let present;
  try {
    const stat = fs.statSync(path);
    if (stat === null || typeof stat !== 'object') return unknownOutcome('inconsistent');
    present = true;
  } catch (error) {
    const { reason, code } = classifyError(error);
    if (code !== 'ENOENT') return unknownOutcome(reason, code);
    present = false;
  }
  let exists;
  try {
    exists = Boolean(fs.existsSync(path));
  } catch (error) {
    const { reason, code } = classifyError(error);
    return unknownOutcome(reason, code);
  }
  if (exists !== present) return unknownOutcome('inconsistent');
  if (!present && !listed) return unknownOutcome('git-dir-unreadable', 'ENOENT');
  return { state: present ? 'present' : 'absent' };
}

/**
 * Probe every operation marker in one git directory without collapsing failure into
 * absence. See the module comment for the result shape and the rules.
 *
 * @param {string} gitDir the per-worktree git directory (as `readOperations` takes it)
 * @param {{ fs?: object, markers?: object[] }} [options]
 *   `fs`: any subset of `{ existsSync, readdirSync, statSync }`, defaults from `node:fs`.
 *   `markers`: the marker table, defaults to `OPERATION_MARKERS`; anything but an
 *   array throws a `TypeError`.
 */
export function probeOperationMarkers(gitDir, options) {
  const { fs, markers } = options ?? {};
  if (markers !== undefined && !Array.isArray(markers)) {
    throw new TypeError('probeOperationMarkers: options.markers must be an array of marker rows');
  }
  const table = markers ?? OPERATION_MARKERS;
  const io = { ...DEFAULT_FS, ...(fs !== null && typeof fs === 'object' ? fs : {}) };

  const { status: gitDirStatus, probeMarkers } = confirmGitDir(gitDir, io);
  const result = {
    gitDir: typeof gitDir === 'string' ? gitDir : null,
    state: 'unknown',
    gitDirStatus,
    operations: [],
    unknown: [],
  };
  if (!probeMarkers) return result;
  const listed = gitDirStatus.state === 'readable';

  const seen = new Set();
  const probeInto = (marker) => {
    const described = describeMarker(marker);
    if (described === null) {
      const operation = typeof marker?.operation === 'string' ? marker.operation : null;
      result.unknown.push({
        operation,
        marker: null,
        type: null,
        state: 'unknown',
        reason: 'inconsistent',
        code: null,
      });
      return 'unknown';
    }
    const outcome = probeMarker(gitDir, described.name, io, listed);
    const base = { operation: marker.operation ?? null, marker: described.name, type: described.type };
    if (outcome.state === 'present') {
      result.operations.push({ ...base, state: 'present' });
    } else if (outcome.state === 'unknown') {
      result.unknown.push({ ...base, state: 'unknown', reason: outcome.reason, code: outcome.code });
    }
    return outcome.state;
  };

  for (const marker of table) {
    // First row wins per operation, as in readOperations. A row for an operation that
    // already PRESENT-matched is skipped, but a row that was only unknown does not
    // claim the name: its sibling row may still prove the operation present.
    if (marker !== null && typeof marker === 'object' && seen.has(marker.operation)) continue;
    if (probeInto(marker) === 'present') seen.add(marker.operation);
  }
  if (result.operations.length === 0) probeInto(AUTO_MERGE_MARKER);

  const key = (entry) => String(entry.operation ?? '');
  result.operations.sort((a, b) => key(a).localeCompare(key(b)));
  result.state = result.operations.length > 0 ? 'present' : result.unknown.length > 0 ? 'unknown' : 'absent';
  return result;
}

/**
 * Read operation details for a destructive action. Refuse when the marker probe
 * cannot establish a readable state or when the two reads disagree.
 */
export function readOperationsForSafety(gitDir, { probe = probeOperationMarkers, read = readOperations } = {}) {
  const result = probe(gitDir);
  if (result.gitDirStatus.state !== 'readable' || result.unknown.length > 0) {
    const reason = result.unknown[0]?.reason ?? result.gitDirStatus.reason ?? 'unknown';
    throw new Error(`Git operation markers are unreadable: ${reason}`);
  }
  const operations = read(gitDir);
  if (result.operations.some((marker) => !operations.some((operation) => operation.marker === marker.marker))) {
    throw new Error('Git operation markers changed while being read');
  }
  return operations;
}
