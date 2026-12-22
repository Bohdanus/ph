import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const git = (root, args, input) =>
  execFileSync('git', args, { cwd: root, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

const paths = (output) => output.split('\0').filter(Boolean);

/**
 * Git may overwrite ignored files during bisect checkout. Conservatively check every path
 * present in the starting trees or changed anywhere in the range before allowing a move.
 * Recheck after each test, since the test itself may have created an untracked file.
 */
export function assertBisectCheckoutSafe(root, { good, bad, originalCommit }) {
  if (git(root, ['status', '--porcelain', '--untracked-files=no']).trim()) {
    throw new Error('Tracked files changed; refusing to move the checkout');
  }
  const commits = git(root, ['rev-list', '--max-count=2001', `${good}..${bad}`])
    .trim()
    .split('\n')
    .filter(Boolean);
  if (commits.length > 2000) throw new Error('Bisect range exceeds the safe checkout inspection limit');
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assertBisectCheckoutSafe(process.argv[2], {
      good: process.argv[3],
      bad: process.argv[4],
      originalCommit: process.argv[5],
    });
  } catch (error) {
    console.error(`ci-bisect: unsafe checkout: ${error.message}`);
    process.exitCode = 128;
  }
}
