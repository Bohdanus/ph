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
 * WHERE THEY GO: `<checkout>/.vite/`, as vite's `cacheDir` itself, with the other two beneath it. That is
 * the directory Vite falls back to when it finds no `node_modules`, and it is already gitignored, ignored by
 * ESLint and on the worktree-disposal allowlist, so a new top-level directory would only add three lists to
 * keep in step. Everything being under `cacheDir` matters in one more place: Vite's dev server always ignores
 * `<cacheDir>/**`, so the module cache and the buildinfo do not feed its file watcher (they used to be under
 * `node_modules`, which it ignores too).
 *
 * WHAT KEEPS THEM FRESH. Nothing here. Both tools already invalidate themselves when the installed tree
 * changes: vitest hashes `node_modules/.package-lock.json` into its module-cache metadata and clears the cache
 * when it differs, vite folds the same hash into its optimised-dependency cache, and tsc validates its buildinfo
 * against the compiler version and the content of every file it read. An earlier version keyed the directories
 * on that hash as well; it was redundant, and it hid the cache from vitest's own pruning and left one directory
 * per install behind.
 *
 * WHAT THIS DOES NOT COVER, ON PURPOSE. Vite's config loader still writes a transient bundled copy of each config
 * to `node_modules/.vite-temp/` while it loads it (deleted again once loaded, so only the empty directory
 * remains). No config key moves it; only the `--configLoader runner` flag does, and the npm scripts, hooks and a
 * bare `npx vitest` do not pass it. It is a short-lived file, not a cache, and is stated here rather than hidden.
 *
 * A FROZEN CHECKOUT. The designated main checkout is frozen read-only between landings, and a frozen root cannot gain
 * a new entry, so `freezeCheckout` (scripts/lib/landing/converge.mjs) creates `.vite` first. That is best-effort and
 * never fails a freeze: a main frozen before this existed has no `.vite` until its next thaw and freeze, and vitest
 * run there before then fails creating it, naming the path.
 */
export const TOOL_CACHE_DIRNAME = '.vite';

/**
 * Absolute cache locations for the checkout rooted at `root`. Every one is inside `root`, none is inside a
 * `node_modules`, and all are inside `vite`.
 *
 * - `vite`: Vite's `cacheDir` (vitest's results cache lives in its `vitest` subdirectory).
 * - `vitestModules`: vitest's `fsModuleCachePath`.
 * - `tsc`: the directory the tsconfigs name for their buildinfo; it is a literal in the JSON, and
 *   `tool-cache.test.mjs` fails when they stop agreeing.
 */
export function toolCachePaths(root) {
  const base = path.join(path.resolve(root), TOOL_CACHE_DIRNAME);
  return {
    base,
    vite: base,
    vitestModules: path.join(base, 'vitest-modules'),
    tsc: path.join(base, 'tsc'),
  };
}
