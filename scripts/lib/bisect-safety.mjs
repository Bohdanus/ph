import { execFileSync } from 'node:child_process';

import { isEntryPoint } from './entrypoint.mjs';

const git = (root, args, input) =>
  execFileSync('git', args, { cwd: root, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

const paths = (output) => output.split('\0').filter(Boolean);

/**
 * `git status` does not look at an index entry marked assume-unchanged or skip-worktree, so a modified file behind either
 * flag passes every cleanliness check, stays in place from checkout to checkout and can get an innocent commit blamed.
 * A sparse checkout is refused too: the tests would judge commits on a tree with files left out. `core.ignorestat` makes
 * git set assume-unchanged itself at the next checkout. Flags and settings are the user's, so nothing here changes one.
 */
export function assertNoHiddenIndexEntries(root) {
  const setting = (name) => git(root, ['config', '--default', 'false', '--bool', name]).trim() === 'true';
  if (setting('core.ignorestat')) {
    throw new Error(
      'core.ignorestat is true, so git marks the files it checks out assume-unchanged and git status cannot see changes ' +
        'to them; refusing to move the checkout. Bisect in a separate clean clone without that setting.'
    );
  }
  // `ls-files -v` tags an assume-unchanged entry with a lower-case letter and a skip-worktree one with `S` (`s`: both).
  const hidden = paths(git(root, ['ls-files', '-v', '-z'])).filter(
    (entry) => entry[0] === 'S' || entry[0] !== entry[0].toUpperCase()
  );
  if (!hidden.length) return;
  const [tag, path] = [hidden[0][0], JSON.stringify(hidden[0].slice(2))];
  const others = hidden.length > 1 ? ` (${hidden.length - 1} more entries are flagged)` : '';
  const why =
    tag === 'S' && setting('core.sparseCheckout')
      ? `skip-worktree by sparse checkout${others}, so tests would run on a partial tree and git status cannot vouch for it; ` +
        'refusing to move the checkout. Bisect in a separate full clone.'
      : `${tag === 'S' ? 'skip-worktree' : 'assume-unchanged'}${others}, so git status cannot see changes to it; ` +
        'refusing to move the checkout. Bisect in a separate clean clone.';
  throw new Error(`Index entry ${path} is marked ${why} This runner never clears index flags.`);
}

/**
 * Git may overwrite ignored files during bisect checkout. Conservatively check every path
 * present in the starting trees or changed anywhere in the range before allowing a move.
 * Recheck after each test, since the test itself may have created an untracked file.
 */
export function assertBisectCheckoutSafe(root, { good, bad, originalCommit }) {
  assertNoHiddenIndexEntries(root);
  if (git(root, ['status', '--porcelain', '--untracked-files=no']).trim()) {
    throw new Error('Tracked files changed; refusing to move the checkout');
  }
  const commits = git(root, ['rev-list', '--max-count=2001', `${good}..${bad}`])
    .trim()
    .split('\n')
    .filter(Boolean);
  if (commits.length > 2000)
    throw new Error(
      'Bisect range exceeds the safe checkout inspection limit of 2000 commits; bisect a narrower range or in a clone'
    );
  const revisions = [...new Set([good, originalCommit, ...commits])];
  const tracked = new Set([
    ...paths(git(root, ['ls-tree', '-r', '--name-only', '-z', good])),
    ...paths(git(root, ['ls-tree', '-r', '--name-only', '-z', originalCommit])),
    ...paths(
      git(
        root,
        ['diff-tree', '--stdin', '--root', '-m', '-r', '--no-commit-id', '--name-only', '--no-renames', '-z'],
        revisions.join('\n') + '\n'
      )
    ),
  ]);
  const ignoreCase =
    process.platform === 'win32' ||
    git(root, ['config', '--default', 'false', '--bool', 'core.ignorecase']).trim() === 'true';
  const normalize = (path) => (ignoreCase ? path.toLowerCase() : path);
  const files = new Set([...tracked].map(normalize));
  const directories = new Set();
  for (const file of files) {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/'));
  }
  const others = [
    ...paths(git(root, ['ls-files', '--others', '--exclude-standard', '-z'])),
    ...paths(git(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'])),
  ];
  for (const path of others) {
    const name = normalize(path);
    const parts = name.split('/');
    if (
      files.has(name) ||
      directories.has(name) ||
      parts.some((_, i) => i > 0 && files.has(parts.slice(0, i).join('/')))
    ) {
      throw new Error(`Bisect checkout could overwrite untracked or ignored path: ${path}`);
    }
  }
}

// Run by `bisect-guarded.sh` between Git's steps. Anything but a clean pass exits 128, which aborts the bisect: a
// guard that never ran (reached through a symlinked directory, say) or was given too few arguments must not look safe.
if (isEntryPoint(import.meta.url)) {
  const [root, good, bad, originalCommit] = process.argv.slice(2);
  try {
    if (!root || !good || !bad || !originalCommit) throw new Error('missing arguments: <root> <good> <bad> <original>');
    assertBisectCheckoutSafe(root, { good, bad, originalCommit });
  } catch (error) {
    console.error(`ci-bisect: unsafe checkout: ${error.message}`);
    process.exitCode = 128;
  }
}
