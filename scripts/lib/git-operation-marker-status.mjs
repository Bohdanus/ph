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
 *   present  `statSync` succeeded, and `existsSync` agrees.
 *   unknown  anything else: EACCES/EPERM (reason `permission`), any other error code,
 *            including EIO, or an error with no code (reason `io`), `statSync` and
 *            `existsSync` disagreeing (reason `inconsistent`), or a git directory that
 *            is not confirmed readable at all, in which case NO marker is probed and no
 *            ENOENT can be believed.
 *
 * WHAT IT DOES NOT DO
 * -------------------
 * It only REPORTS. It takes no action on `unknown`, deletes nothing, resets nothing and
 * writes nothing; the only filesystem calls are `statSync`, `readdirSync` and
 * `existsSync`, and they are injectable (`options.fs`) so a test can supply the failures
 * a scratch directory cannot. What a consumer does with `unknown` (hold, retry, ask) is
 * the consumer's policy and is deliberately not decided here.
 *
 * AGREEMENT WITH `readOperations`
 * -------------------------------
 * The default marker table IS `OPERATION_MARKERS`, so a new marker added there is
 * probed here. Probing order, first-row-wins deduplication by operation name, the
 * `AUTO_MERGE` fallback (probed only when no primary marker is PRESENT, reported with
 * `operation: null`) and the final sort by operation name are the same as in
 * `readOperations`. For every state `existsSync` can see correctly the `operations`
 * list is entry-for-entry what `readOperations` returns, minus `value`. Two deliberate
 * differences: a git directory that does not exist or cannot be read is `unknown`
 * where `readOperations` returns `[]`, and `value` (the `MERGE_HEAD` target) is not
 * read, because reading it is a separate failure mode this probe does not report on.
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
 * `absent`. A consumer that wants "provably idle" must test `state === 'absent'`, never
 * `operations.length === 0`: an empty `operations` with a non-empty `unknown` is the
 * very shape `existsSync` collapses into "clean".
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { OPERATION_MARKERS } from './git-operation-state.mjs';

const DEFAULT_FS = { existsSync, readdirSync, statSync };

/** The marker `readOperations` falls back to when no primary marker is present. */
const AUTO_MERGE_MARKER = { operation: null, file: 'AUTO_MERGE' };

const PERMISSION_CODES = new Set(['EACCES', 'EPERM']);

/** `{ reason, code }` for a thrown filesystem error. */
function classifyError(error) {
  const code = typeof error?.code === 'string' ? error.code : null;
  return { reason: code !== null && PERMISSION_CODES.has(code) ? 'permission' : 'io', code };
}

/** Whether a marker table row names a directory or a file. */
const typeOf = (marker) => (marker.dir ? 'dir' : 'file');
const nameOf = (marker) => marker.file ?? marker.dir;

/**
 * Is `gitDir` a directory this process can list? `{ state: 'readable' }` or
 * `{ state: 'unknown', reason, code }`. Both `statSync` and `readdirSync` have to
 * succeed: stat alone proves it exists, not that an ENOENT from inside it is true.
 */
function confirmGitDir(gitDir, fs) {
  if (typeof gitDir !== 'string' || gitDir === '') {
    return { state: 'unknown', reason: 'not-provided', code: null };
  }
  let stat;
  try {
    stat = fs.statSync(gitDir);
  } catch (error) {
    const { reason, code } = classifyError(error);
    return { state: 'unknown', reason: code === 'ENOENT' ? 'missing' : reason, code };
  }
  if (!stat.isDirectory()) return { state: 'unknown', reason: 'not-a-directory', code: null };
  try {
    fs.readdirSync(gitDir);
  } catch (error) {
    const { reason, code } = classifyError(error);
    return { state: 'unknown', reason, code };
  }
  return { state: 'readable' };
}

/**
 * ONE marker's tri-state. Returns `{ state: 'present' | 'absent' }` or
 * `{ state: 'unknown', reason, code }`.
 *
 * `statSync` follows symlinks exactly as `existsSync` does, so a dangling link is
 * absent in both and the two probes keep agreeing. The second probe, `existsSync`, is a
 * cross-check and never the source of truth: if the two disagree something changed
 * between calls or the filesystem is lying, and either way the honest answer is
 * unknown.
 */
function probeMarker(gitDir, marker, fs) {
  const path = join(gitDir, nameOf(marker));
  let present;
  try {
    fs.statSync(path);
    present = true;
  } catch (error) {
    const { reason, code } = classifyError(error);
    if (code !== 'ENOENT') return { state: 'unknown', reason, code };
    present = false;
  }
  if (fs.existsSync(path) !== present) return { state: 'unknown', reason: 'inconsistent', code: null };
  return { state: present ? 'present' : 'absent' };
}

/**
 * Probe every operation marker in one git directory without collapsing failure into
 * absence. See the module comment for the result shape and the rules.
 *
 * @param {string} gitDir the per-worktree git directory (as `readOperations` takes it)
 * @param {{ fs?: object, markers?: object[] }} [options]
 *   `fs`: any subset of `{ existsSync, readdirSync, statSync }`, defaults from `node:fs`.
 *   `markers`: the marker table, defaults to `OPERATION_MARKERS`.
 */
export function probeOperationMarkers(gitDir, { fs = {}, markers = OPERATION_MARKERS } = {}) {
  const io = { ...DEFAULT_FS, ...fs };
  const gitDirStatus = confirmGitDir(gitDir, io);
  const result = { gitDir: gitDir ?? null, state: 'unknown', gitDirStatus, operations: [], unknown: [] };
  if (gitDirStatus.state !== 'readable') return result;

  const seen = new Set();
  const probeInto = (marker) => {
    const outcome = probeMarker(gitDir, marker, io);
    const base = { operation: marker.operation, marker: nameOf(marker), type: typeOf(marker) };
    if (outcome.state === 'present') {
      result.operations.push({ ...base, state: 'present' });
    } else if (outcome.state === 'unknown') {
      result.unknown.push({ ...base, state: 'unknown', reason: outcome.reason, code: outcome.code });
    }
    return outcome.state;
  };

  for (const marker of markers) {
    // First row wins per operation, as in readOperations. A row for an operation that
    // already PRESENT-matched is skipped, but a row that was only unknown does not
    // claim the name: its sibling row may still prove the operation present.
    if (seen.has(marker.operation)) continue;
    if (probeInto(marker) === 'present') seen.add(marker.operation);
  }
  if (result.operations.length === 0) probeInto(AUTO_MERGE_MARKER);

  result.operations.sort((a, b) => (a.operation ?? '').localeCompare(b.operation ?? ''));
  result.state = result.operations.length > 0 ? 'present' : result.unknown.length > 0 ? 'unknown' : 'absent';
  return result;
}
