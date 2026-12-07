import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Whether the module at `metaUrl` is the file Node was started on.
 *
 * Both sides are resolved to real paths. Node resolves the main module through
 * symlinks, so `import.meta.url` is always the real location, while
 * `process.argv[1]` keeps whatever spelling the caller typed. Comparing the two
 * directly is false when the script is reached through a symlinked directory or
 * file, and the guarded `main()` then never runs: the process exits 0 having done
 * nothing, which for a gate is a pass.
 *
 * If real-path resolution itself fails (some RAM disks, subst or network volumes
 * on Windows), the answer falls back to comparing the resolved spellings, case-
 * insensitively on Windows. That only adds `true` when argv[1] names exactly this
 * file, so an importer still gets `false`, and a script run from such a volume no
 * longer exits 0 having done nothing.
 */
export function isEntryPoint(
  metaUrl,
  argv1 = process.argv[1],
  { realpath = realpathSync.native, platform = process.platform } = {}
) {
  if (!argv1) return false;
  let modulePath;
  try {
    modulePath = fileURLToPath(metaUrl);
    return realpath(argv1) === realpath(modulePath);
  } catch {
    // A URL that is not a local file cannot be the entry point.
    if (modulePath === undefined) return false;
    const fold = (value) => (platform === 'win32' ? value.toLowerCase() : value);
    return fold(resolve(argv1)) === fold(resolve(modulePath));
  }
}
