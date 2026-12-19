import { randomBytes } from 'node:crypto';
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

/**
 * Put `contents` at `file` without ever exposing a truncated hook.
 *
 * Every worktree's `prepare` rewrites these shared files, and another agent's
 * `git commit` may be executing one at that moment. `writeFileSync` truncates
 * first, so a concurrent run could read an empty or partial script, and an empty
 * script exits 0: the gate passes without running. Unchanged content is left
 * alone, and a changed hook is written beside the target and renamed over it,
 * which replaces the file in one step.
 */
export function installHook(file, contents) {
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
