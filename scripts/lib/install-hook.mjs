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
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, contents, { mode: 0o755 });
    chmodSync(temporary, 0o755);
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    // Windows will not replace a file another process holds open. A plain write
    // is the old behaviour and the only option there.
    if (process.platform !== 'win32') throw error;
    writeFileSync(file, contents);
    chmodSync(file, 0o755);
  }
}
