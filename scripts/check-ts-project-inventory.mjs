#!/usr/bin/env node
/**
 * Does some tsconfig project include every tracked TypeScript file?
 *
 * The CI step this replaces compared `git ls-files` display text with `tsc -b --listFiles` lines. Git
 * quotes a tracked path that has non-ASCII bytes (core.quotePath, on by default), so a valid file such
 * as `src/café.ts` was printed as `"src/caf\303\251.ts"`, never matched the tsc line, and was reported
 * as uncovered even though tsc had type-checked it.
 *
 * This module reads tracked paths with NUL framing (`git ls-files -z`, never quoted) and compares exact
 * repo-relative paths. It folds nothing: no Unicode normalisation, no case folding, no trimming. The
 * only normalisation is the documented one for a Windows checkout (see `pathMode`).
 *
 * A path that the line-oriented `tsc --listFiles` format cannot represent (one containing a newline or
 * a carriage return) is reported as unsupported instead of being proved covered, because the line that
 * tsc printed for it is indistinguishable from several other lines.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Tracked paths from `git ls-files -z`: NUL-terminated, never quoted. A name that is not valid UTF-8
 * cannot be told apart from another by its decoded text (two different bad bytes both become U+FFFD),
 * so it is returned in `undecodable` as hex and never compared.
 */
export function parseGitLsFilesZ(buffer) {
  if (buffer.length > 0 && buffer[buffer.length - 1] !== 0) {
    throw new Error('git ls-files -z output is not NUL-terminated, so it was cut short');
  }
  const paths = [];
  const undecodable = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0) continue;
    if (index === start) throw new Error('git ls-files -z output holds an empty path');
    const bytes = buffer.subarray(start, index);
    try {
      paths.push(strictUtf8.decode(bytes));
    } catch {
      undecodable.push(bytes.toString('hex'));
    }
    start = index + 1;
  }
  return { paths, undecodable };
}

const unsupportedReason = (path) => (/[\n\r]/.test(path) ? 'contains a newline or carriage return' : null);

/**
 * True when a slash-separated path has a `node_modules` directory segment. A name that only contains the
 * text (`my_node_modules_x`) is not a dependency path.
 */
export function isDependencyPath(path) {
  return path.split('/').slice(0, -1).includes('node_modules');
}

/**
 * The files tsc reported, as repo-relative paths.
 *
 * `pathMode: 'posix'` (default) takes every character literally: a backslash is a legal filename
 * character. `pathMode: 'windows'` is for a Windows checkout, where tsc prints forward slashes but the
 * root may be given with backslashes or a differently cased drive letter: backslashes become slashes in
 * the root and in each line, and the root prefix (a filesystem location, case-insensitive there) is
 * compared without case. The part after the root stays exact.
 *
 * Returns `{ included, outside }`. `included` holds the repo-relative paths of project-owned files.
 * `outside` holds the lines that do not start with the root, so a caller can show them.
 *
 * A line whose path has a `node_modules` directory segment is a dependency, not a project file. It is
 * dropped (never put in `included`, and not in `outside` either) because this module is an inventory of
 * tracked files, and no tracked file can be a dependency. It never reads type errors, so dropping hides
 * none. A workspace package linked into node_modules by a symlink is project-owned: tsc prints its real
 * path (outside node_modules), so it is kept in `included`, or in `outside` when it lives outside the
 * root. See `isDependencyPath`.
 */
export function parseTscList(text, root, { pathMode = 'posix' } = {}) {
  const windows = pathMode === 'windows';
  const fold = (value) => (windows ? value.replace(/\\/g, '/') : value);
  let prefix = fold(root);
  if (!prefix.endsWith('/')) prefix += '/';
  const comparablePrefix = windows ? prefix.toLowerCase() : prefix;
  const included = new Set();
  const outside = [];
  for (const rawLine of text.split('\n')) {
    // tsc on Windows ends lines with CRLF. Only a single trailing CR is a line ending.
    const line = fold(rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine);
    if (line === '') continue;
    const head = windows ? line.slice(0, prefix.length).toLowerCase() : line.slice(0, prefix.length);
    if (head !== comparablePrefix) {
      outside.push(line);
      continue;
    }
    const relative = line.slice(prefix.length);
    if (isDependencyPath(relative)) continue;
    included.add(relative);
  }
  return { included, outside };
}

/**
 * Tracked files that no project includes (`uncovered`), and tracked files this format cannot prove
 * either way (`unsupported`, with the reason).
 */
export function compareInventory({ tracked, included }) {
  const uncovered = [];
  const unsupported = [];
  for (const path of tracked) {
    const reason = unsupportedReason(path);
    if (reason !== null) unsupported.push({ path, reason });
    else if (!included.has(path)) uncovered.push(path);
  }
  return { uncovered, unsupported };
}

function trackedTypeScript(root) {
  const output = execFileSync(
    'git',
    ['-C', root, '-c', 'core.quotePath=false', 'ls-files', '-z', '--', '*.ts', '*.tsx'],
    {
      maxBuffer: 256 * 1024 * 1024,
    }
  );
  return parseGitLsFilesZ(output);
}

/**
 * `readTracked(root)` returns what `parseGitLsFilesZ` returns. It defaults to the real `git ls-files -z`; a test
 * passes a reader of recorded bytes where the host cannot create the file name in a working tree (a name with a
 * newline cannot exist on Windows), so the exact refusal path still runs there.
 */
export function main(argv, { log = console.log, error = console.error, readTracked = trackedTypeScript } = {}) {
  const option = (name) => {
    const index = argv.indexOf(name);
    return index === -1 ? null : (argv[index + 1] ?? null);
  };
  const root = option('--root');
  const listFile = option('--tsc-list');
  const pathMode = option('--path-mode') ?? 'posix';
  if (!root || !listFile || (pathMode !== 'posix' && pathMode !== 'windows')) {
    error(
      'usage: check-ts-project-inventory.mjs --root <repo> --tsc-list <file from tsc -b --listFiles> [--path-mode posix|windows]'
    );
    return 2;
  }
  const { paths: tracked, undecodable } = readTracked(root);
  const { included, outside } = parseTscList(readFileSync(listFile, 'utf8'), root, { pathMode });
  const { uncovered, unsupported } = compareInventory({ tracked, included });
  for (const hex of undecodable) unsupported.push({ path: `bytes:${hex}`, reason: 'is not valid UTF-8' });
  for (const line of outside.filter((entry) => !isDependencyPath(entry))) {
    error(`!UNPREFIXED ${line}`);
  }
  if (unsupported.length > 0) {
    error('::error::Tracked TypeScript paths this check cannot verify (tsc --listFiles prints one path per line):');
    for (const entry of unsupported) error(`${JSON.stringify(entry.path)}: ${entry.reason}`);
  }
  if (uncovered.length > 0) {
    error('::error::Tracked TypeScript files that no tsconfig project includes:');
    for (const path of uncovered) error(path);
  }
  if (unsupported.length > 0 || uncovered.length > 0) return 1;
  log(`All ${tracked.length} tracked TypeScript files are type-checked by some project.`);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
