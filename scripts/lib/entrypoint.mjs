import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Whether the module at `metaUrl` is the file Node was started on.
 *
 * Both sides are resolved to real paths. Node resolves the main module through
 * symlinks, so `import.meta.url` is always the real location, while
 * `process.argv[1]` keeps whatever spelling the caller typed. Comparing the two
 * directly is false when the script is reached through a symlinked directory or
 * file, and the guarded `main()` then never runs: the process exits 0 having done
 * nothing, which for a gate is a pass. Anything unresolvable is "not the entry
 * point", the same answer the old comparison gave.
 */
export function isEntryPoint(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return realpathSync.native(argv1) === realpathSync.native(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}
