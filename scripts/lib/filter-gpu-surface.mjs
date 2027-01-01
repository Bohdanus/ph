/**
 * The filter GPU file set and its digest (PEWORK-1029, audit B2).
 *
 * A qualification receipt (src/engine/verification/gpu-qualification-receipt.ts) is bound to the exact
 * content of the files that define GPU filter behaviour, not to a time. `surfaceDigest` is a SHA-256 over
 * the sorted `(path, mode, type, git object id)` of every tracked file the reviewed patterns below select,
 * read from `git ls-tree` of a revision. A git object id IS a content hash, so the digest:
 *   - is the same for the same content, whatever the commit, branch, clone or file mtime;
 *   - changes when any selected file changes, is added, removed, renamed or changes mode;
 *   - does not change when a file outside the set changes, or when a receipt is committed under
 *     `qualification/` (no pattern selects it);
 *   - changes when the pattern list itself changes (the list is part of the hashed header), so widening or
 *     narrowing the set cannot silently keep old receipts valid.
 *
 * The parsing, selection, digest and diff are pure (they take `git ls-tree -z` text); `readTreeEntries`
 * is the one function that runs git, read-only.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

import { FILTER_QUALIFICATION_SPECS } from '../../src/engine/verification/filter-qualification.ts';

export const SURFACE_DIGEST_SCHEMA = 'ph.filter-gpu-surface/1';

/**
 * The reviewed patterns. A pattern ending in `/**` selects every tracked file below that directory except
 * those under a `__tests__` directory (unit tests are not GPU behaviour); any other pattern is one exact path.
 * Adding a file here invalidates every receipt, on purpose.
 */
export const FILTER_GPU_SURFACE_PATTERNS = Object.freeze([
  // The filters: registry, contracts, CPU oracles and the WebGL2 runner (the only GLSL in the tree). Every
  // non-test file under src/filters is covered by this one pattern, so new filter modules (a lifecycle, a
  // dispatcher, a memory plan) join the surface without a list edit.
  'src/filters/**',
  // What src/filters imports from outside it (pinned by the import-closure test in
  // scripts/__tests__/filter-gpu-surface.test.mjs): Invert's pixels and its selection mask, the
  // colour-fringe and blend-mode helpers.
  'src/tools/invert.ts',
  'src/util/selection.ts',
  'src/util/selection-mask.ts',
  // Which region of the selection mask Invert reads: it decides which pixels Invert writes (PEWORK-2117).
  'src/util/selection-coverage.ts',
  // The size limit selection.ts refuses a feathered copy with: it decides what the selection code outputs
  // (PEWORK-1448).
  'src/util/raster-limits.ts',
  'src/util/defringe.ts',
  'src/util/blend-mode-registry.ts',
  // Imported by the filter memory plan and the budget-profile digest (PEWORK-1028): the plan's byte
  // arithmetic and the profile's content hash decide admission, so a change to them changes behaviour.
  'src/engine/memory/architecture-workspace-memory-ledger.ts',
  // Scoped live precompute accepts/refuses results based on the session token (PEWORK-1530).
  'src/engine/workspace/session-identity.ts',
  'src/util/sha256.ts',
  // The processors, hooks and components below are surface ENTRIES: the import-closure test starts from
  // src/filters/** and the classifier only, so their own imports (contexts, history, UI) are not followed.
  // Their GPU behaviour reaches pixels only through src/filters. A deliberate scope choice; see the brief.
  // The processors and tools that call them.
  'src/tools/filter.ts',
  'src/tools/toolProcessors.ts',
  'src/tools/sharpen.ts',
  'src/tools/blur.ts',
  'src/util/studio-filters.ts',
  'src/util/raster-filter-limit.ts',
  // The dialog and gallery paths a user drives.
  'src/hooks/useFilterDialog.ts',
  'src/hooks/useFilterGallery.ts',
  'src/hooks/filter-gallery-draft.ts',
  'src/hooks/filter-layer-raster.ts',
  'src/hooks/raster-command-refusal.ts',
  // Whether a filter runs at all: admission, the refusal the user sees, GPU state and the retry after a loss.
  'src/hooks/filter-run-admission.ts',
  'src/hooks/filter-gpu-refusal.ts',
  'src/hooks/useGpuState.ts',
  'src/hooks/useGpuRetryWhileRefused.ts',
  'src/components/FilterDialog/**',
  'src/components/ToolbarsRight/FilterGallery/**',
  // The qualification itself: what it runs, how it judges the renderer, and this definition.
  'playwright.filters-gpu.config.ts',
  'src/engine/verification/filter-qualification.ts',
  'src/engine/verification/webgl-renderer-record.ts',
  // The software-renderer name list the classifier reuses.
  'src/engine/backends/webgpu/f16-fidelity-probe.ts',
  // The filter-specific e2e helpers (gallery layers, processor probe); the filter suites drive the app through them.
  'e2e/helpers/filter-gallery-layers.ts',
  'e2e/helpers/filter-processor-probe.ts',
  'scripts/lib/filter-gpu-surface.mjs',
  ...FILTER_QUALIFICATION_SPECS,
]);

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MODE = /^[0-7]{6}$/;
const MAX_ENTRIES = 500_000;

/**
 * Parses `git ls-tree -r -z --full-tree <rev>` output into `{ mode, type, oid, path }` entries.
 * Throws on any record that is not in that format: a digest over a half-read tree would be wrong silently.
 */
export function parseLsTree(text) {
  if (typeof text !== 'string') throw new TypeError('ls-tree output must be a string');
  const entries = [];
  for (const record of text.split('\0')) {
    if (record === '') continue;
    const tab = record.indexOf('\t');
    const head = tab < 0 ? [] : record.slice(0, tab).split(' ');
    const path = tab < 0 ? '' : record.slice(tab + 1);
    if (head.length !== 3 || !MODE.test(head[0]) || !/^(?:blob|tree|commit)$/.test(head[1]) || !OID.test(head[2]))
      throw new Error(`unexpected ls-tree record: ${JSON.stringify(record.slice(0, 120))}`);
    if (path === '' || path.startsWith('/')) throw new Error(`unexpected ls-tree path: ${JSON.stringify(path)}`);
    entries.push(Object.freeze({ mode: head[0], type: head[1], oid: head[2], path }));
    if (entries.length > MAX_ENTRIES) throw new Error('the tree has too many entries');
  }
  return entries;
}

/** Whether `path` is selected by `pattern` (see `FILTER_GPU_SURFACE_PATTERNS`). */
export function patternSelects(pattern, path) {
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -2);
    return path.startsWith(prefix) && path.length > prefix.length && !path.split('/').includes('__tests__');
  }
  return path === pattern;
}

/** Byte-order comparison of two strings (UTF-16 code-unit order equals UTF-8 byte order except for astral pairs; compare as bytes). */
const byBytes = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

/**
 * The surface of a tree: the selected entries sorted by path bytes, and the patterns that selected nothing
 * (a dead entry is a review defect: the file moved and the set silently shrank).
 */
export function selectSurface(entries, patterns = FILTER_GPU_SURFACE_PATTERNS) {
  const matched = new Set();
  const selected = [];
  for (const entry of entries) {
    let hit = false;
    for (const pattern of patterns) {
      if (patternSelects(pattern, entry.path)) {
        matched.add(pattern);
        hit = true;
      }
    }
    if (hit) selected.push(entry);
  }
  selected.sort((a, b) => byBytes(a.path, b.path));
  for (let i = 1; i < selected.length; i += 1)
    if (selected[i - 1].path === selected[i].path) throw new Error(`duplicate tree path ${selected[i].path}`);
  return {
    entries: Object.freeze(selected),
    unmatchedPatterns: Object.freeze(patterns.filter((pattern) => !matched.has(pattern))),
  };
}

/** The hashed text: a header naming the schema and the patterns, then one JSON-framed line per entry. */
export function surfaceDigestInput(selectedEntries, patterns = FILTER_GPU_SURFACE_PATTERNS) {
  const lines = [`${SURFACE_DIGEST_SCHEMA}\n`, `patterns ${JSON.stringify(patterns)}\n`];
  for (const entry of selectedEntries)
    lines.push(`${entry.mode} ${entry.type} ${entry.oid} ${JSON.stringify(entry.path)}\n`);
  return lines.join('');
}

/** `{ digest, entries, unmatchedPatterns }` for a tree's entries. Pure. */
export function computeSurfaceDigest(entries, patterns = FILTER_GPU_SURFACE_PATTERNS) {
  const surface = selectSurface(entries, patterns);
  const digest = createHash('sha256').update(surfaceDigestInput(surface.entries, patterns), 'utf8').digest('hex');
  return Object.freeze({ digest, entries: surface.entries, unmatchedPatterns: surface.unmatchedPatterns });
}

/** What changed between two surfaces: `{ path, change: 'added' | 'removed' | 'modified' }`, sorted by path. */
export function diffSurface(before, after) {
  const old = new Map(before.map((entry) => [entry.path, entry]));
  const now = new Map(after.map((entry) => [entry.path, entry]));
  const changes = [];
  for (const [path, entry] of now) {
    const previous = old.get(path);
    if (!previous) changes.push({ path, change: 'added' });
    else if (previous.oid !== entry.oid || previous.mode !== entry.mode || previous.type !== entry.type)
      changes.push({ path, change: 'modified' });
  }
  for (const path of old.keys()) if (!now.has(path)) changes.push({ path, change: 'removed' });
  return changes.sort((a, b) => byBytes(a.path, b.path));
}

/** A revision this module will pass to git: a full or abbreviated object id, `HEAD`, or a plain ref name. */
export function isSafeRevision(rev) {
  return (
    typeof rev === 'string' &&
    rev.length <= 200 &&
    !rev.startsWith('-') &&
    !rev.includes('..') &&
    /^(?:HEAD|[0-9a-f]{7,64}|[A-Za-z0-9][A-Za-z0-9._/-]*)$/.test(rev)
  );
}

/** Reads a revision's tree entries with `git ls-tree` (read-only). Throws when git fails or the revision is unsafe. */
export function readTreeEntries(rev = 'HEAD', { cwd = process.cwd(), run = execFileSync } = {}) {
  if (!isSafeRevision(rev)) throw new Error(`refusing revision ${JSON.stringify(String(rev).slice(0, 80))}`);
  const text = run('git', ['ls-tree', '-r', '-z', '--full-tree', rev], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return parseLsTree(text);
}
