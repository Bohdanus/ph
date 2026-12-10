import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Run git in `cwd` with a fixed identity and no signing, so a developer's own git
 * configuration cannot change what the fixture repositories contain.
 */
export function git(cwd, args) {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=CI Test', '-c', 'user.email=ci-test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', windowsHide: true }
  );
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

export function makeTempDir(prefix = 'ph-ci-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

/**
 * A repository with `commits` linear commits on `main`. From commit number `badFrom` (1-based)
 * onward a file named `broken` exists, so `test ! -f broken` passes before `badFrom` and fails
 * from it, and the first bad commit is `shas[badFrom - 1]`.
 */
export function makeRepo({ commits = 5, badFrom = 3 } = {}) {
  const dir = makeTempDir('ph-ci-repo-');
  git(dir, ['init', '-q', '-b', 'main']);
  const shas = [];
  for (let n = 1; n <= commits; n++) {
    writeFileSync(join(dir, 'step.txt'), `${n}\n`);
    if (n >= badFrom) writeFileSync(join(dir, 'broken'), 'x\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', `commit ${n}`]);
    shas.push(git(dir, ['rev-parse', 'HEAD']).stdout);
  }
  return { dir, shas };
}

export function isBisecting(dir) {
  return git(dir, ['bisect', 'log']).status === 0;
}

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}
