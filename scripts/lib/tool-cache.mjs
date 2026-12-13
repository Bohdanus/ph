import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Where vite, vitest and tsc keep their caches, for one checkout.
 *
 * WHY THEY ARE NOT UNDER `node_modules`. Their defaults are: vite's `cacheDir` is `node_modules/.vite`
 * (vitest keeps its results cache beneath it), vitest 5's module cache is `node_modules/.vitest-cache`,
 * and the three tsconfigs used to put their buildinfo in `node_modules/.tmp`. A worktree whose
 * `node_modules` is a symlink is a shared toolchain (see docs/ORCHESTRATION.md), so every test run or
 * typecheck in any of those worktrees wrote into the one tree that belongs to another checkout, and
 * concurrent runs raced on the same small files. Nothing in a cache is a dependency, so the cost of
 * moving them is one cold run per checkout.
 *
 * WHERE THEY GO: `<checkout>/.vite/`. That is the directory Vite itself falls back to when it finds no
 * `node_modules`, and it is already gitignored, ignored by ESLint, and on the worktree-disposal
 * allowlist as regenerable, so a new top-level directory would only add three lists to keep in step.
 *
 * WHAT KEEPS THEM FRESH. Living in `node_modules` made a cache disappear with a reinstall. The vite and
 * module caches therefore sit under a fingerprint of the installed tree: `node_modules/.package-lock.json`,
 * which npm rewrites on every install, found the way Node finds `node_modules` (this directory, then
 * each ancestor). A changed install selects a different directory; the old one is dead weight that
 * disposal removes with the worktree. The tsc buildinfo needs no fingerprint: tsc validates it against
 * the compiler version and the content hash of every file it read.
 */
export const TOOL_CACHE_DIRNAME = '.vite';

/** The fingerprint used when no installed tree can be found at all. */
export const NO_INSTALL_FINGERPRINT = 'no-install';

const FINGERPRINT_LENGTH = 12;

/** A missing path component is an answer; any other failure to read is not, and must not be hidden. */
function readIfPresent(file) {
  try {
    return readFileSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
}

/**
 * Short hash of the npm-written record of what is installed, from the nearest `node_modules` at or
 * above `start`; {@link NO_INSTALL_FINGERPRINT} when there is none.
 */
export function installFingerprint(start) {
  let directory = path.resolve(start);
  for (;;) {
    const lock = readIfPresent(path.join(directory, 'node_modules', '.package-lock.json'));
    if (lock !== null) return createHash('sha256').update(lock).digest('hex').slice(0, FINGERPRINT_LENGTH);
    const parent = path.dirname(directory);
    if (parent === directory) return NO_INSTALL_FINGERPRINT;
    directory = parent;
  }
}

/**
 * Absolute cache locations for the checkout rooted at `root`. Every one is inside `root`, none is
 * inside a `node_modules`.
 *
 * - `vite`: Vite's `cacheDir` (vitest's results cache lives in its `vitest` subdirectory).
 * - `vitestModules`: vitest's `fsModuleCachePath`.
 * - `tsc`: the directory the three tsconfigs name for their buildinfo; it is a literal in the JSON,
 *   and `tool-cache.test.mjs` fails when they stop agreeing.
 */
export function toolCachePaths(root, { fingerprint = installFingerprint(root) } = {}) {
  const base = path.join(path.resolve(root), TOOL_CACHE_DIRNAME);
  return {
    base,
    fingerprint,
    vite: path.join(base, fingerprint, 'vite'),
    vitestModules: path.join(base, fingerprint, 'vitest-modules'),
    tsc: path.join(base, 'tsc'),
  };
}
