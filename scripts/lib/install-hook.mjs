import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** What is at `target` itself, by `lstat`, so a link is seen as a link even when it dangles. */
function entryAt(target) {
  try {
    return lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function refuse(target, what) {
  throw new Error(
    `refusing to install hooks: ${target} is ${what}. It was left as it is; remove it and run the install again.`
  );
}

/**
 * Refuses a managed hooks directory that is another name for somewhere else: every hook written "into" a link or
 * a junction lands outside the directory this repository manages. A missing directory is fine.
 */
export function assertHooksDirectory(directory) {
  const entry = entryAt(directory);
  if (!entry) return;
  if (entry.isSymbolicLink()) refuse(directory, 'a symbolic link');
  if (!entry.isDirectory()) refuse(directory, 'not a directory');
}

/** Refuses a hook whose content or mode is shared with something else, since `chmod` would change that too. */
function assertHookFile(file) {
  const entry = entryAt(file);
  if (!entry) return;
  if (entry.isSymbolicLink()) refuse(file, 'a symbolic link');
  if (!entry.isFile()) refuse(file, 'not a regular file');
  if (entry.nlink > 1) refuse(file, 'hard linked to another name');
}

/**
 * Put `contents` at `file` without ever exposing a truncated hook.
 *
 * Every worktree's `prepare` rewrites these shared files, and another agent's
 * `git commit` may be executing one at that moment. `writeFileSync` truncates
 * first, so a concurrent run could read an empty or partial script, and an empty
 * script exits 0: the gate passes without running. Unchanged content is left
 * alone, and a changed hook is written beside the target and renamed over it,
 * which replaces the file in one step.
 *
 * A link or other alias at the file or its directory is refused rather than followed. The check is not atomic
 * with the write, so it covers what is already there, not a process swapping it in between.
 */
export function installHook(file, contents) {
  assertHooksDirectory(path.dirname(file));
  assertHookFile(file);
  try {
    if (readFileSync(file, 'utf8') === contents) {
      chmodSync(file, 0o755);
      return;
    }
  } catch {
    // Missing or unreadable: fall through and write it.
  }
  // An unpredictable name, created exclusively: a predictable `<file>.<pid>.tmp` could be pre-planted as a
  // symlink in the shared hooks directory, and a plain write would follow it and overwrite its target.
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let created = false;
  try {
    writeFileSync(temporary, contents, { mode: 0o755, flag: 'wx' });
    created = true;
    chmodSync(temporary, 0o755);
    renameSync(temporary, file);
  } catch (error) {
    if (created) rmSync(temporary, { force: true });
    // Windows will not replace a file another process holds open. A plain write
    // is the old behaviour and the only option there.
    if (process.platform !== 'win32') throw error;
    writeFileSync(file, contents);
    chmodSync(file, 0o755);
  }
}
