import { describe, it, expect, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../main-worktree-guard.mjs';

/**
 * The refusal prints a recipe for moving work out of the shared main checkout. This file
 * does not only read that recipe; it RUNS it, line by line as printed, in disposable
 * repositories, because the failures it guards against are about bytes and paths, not
 * wording: a fixed shared patch path another agent overwrites, a blanket staged diff that
 * carries someone else's file, a text-mode diff that loses a binary once the staged blob
 * is gone, an empty patch that leaves a stray branch, and a cleanup that removes the only
 * copy after a failed apply.
 *
 * Every repository, worktree and patch directory is created under a unique OS temporary
 * directory that the test removes; `TMPDIR` is pointed at that directory so the unique
 * patch directory the recipe makes lands there and nowhere else, and the Git environment
 * is cleaned of any `GIT_*` variable a hook may have exported. The refusal text itself is
 * produced with a working directory that is not a repository, so nothing here reads the
 * real checkout, its index or its refs. No network or database is touched.
 *
 * The recipe uses a POSIX shell (`mktemp`, `$(…)`, `"$VAR"`), which is also what the
 * hooks run under, so the cases that execute it are skipped on Windows rather than
 * rewritten for it. The text-only case runs everywhere.
 */
vi.setConfig({ testTimeout: 60_000 });

const POSIX = process.platform !== 'win32';

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'recipe test',
  GIT_AUTHOR_EMAIL: 'recipe@example.invalid',
  GIT_COMMITTER_NAME: 'recipe test',
  GIT_COMMITTER_EMAIL: 'recipe@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

/** The environment for every spawn: the parent's, minus anything Git was handed, plus ours. */
function cleanEnv(extra = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return { ...base, ...GIT_ENV, ...extra };
}

/** The refusal text exactly as the guard writes it to stderr, without reading any repository. */
function refusalText() {
  const chunks = [];
  run({
    cwd: tmpdir(),
    worktree: { isMainWorktree: true },
    env: {},
    err: { write: (chunk) => chunks.push(chunk) },
    exit: () => {},
  });
  return chunks.join('');
}

/**
 * The printed command block: the indented lines after "Move what you have already
 * written:" up to the first blank line that follows them.
 */
function printedRecipe() {
  const lines = refusalText().split('\n');
  const start = lines.findIndex((line) => line.includes('Move what you have already written:'));
  expect(start, 'the refusal must still introduce the recipe').toBeGreaterThanOrEqual(0);
  const commands = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('    ')) commands.push(line.trim());
    else if (commands.length > 0 && line.trim() === '') break;
  }
  expect(commands.length, 'the recipe must print commands').toBeGreaterThan(5);
  return commands;
}

/** Fill the placeholder the printed lines carry for the caller's own paths. */
function withPaths(commands, paths) {
  return commands.map((command) => command.replaceAll('<only your paths>', paths.join(' ')));
}

function git(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: cleanEnv() });
}

function mustGit(cwd, args) {
  const result = git(cwd, args);
  expect(result.status, `git ${args.join(' ')}: ${result.stderr}`).toBe(0);
  return result.stdout;
}

/** A repository with one commit holding `a.txt` and `other.txt`. */
function makeFixture(scratch, name) {
  const repo = join(scratch, name);
  mkdirSync(repo, { recursive: true });
  mustGit(repo, ['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n');
  writeFileSync(join(repo, 'other.txt'), 'other\n');
  mustGit(repo, ['add', 'a.txt', 'other.txt']);
  mustGit(repo, ['commit', '-q', '-m', 'base']);
  return repo;
}

/**
 * Run printed commands in one POSIX shell inside `repo`, stopping at the first failure
 * the way a person following them with `set -e` would. The shell prints the patch
 * directory afterwards, so the test can look at what the recipe left behind.
 */
function runCommands(repo, scratch, commands, extraEnv = {}) {
  const script = ['set -e', ...commands, 'printf "PATCH_DIR=%s\\n" "$PATCH_DIR"'].join('\n');
  const result = spawnSync('bash', ['-c', script], {
    cwd: repo,
    encoding: 'utf8',
    env: cleanEnv({ TMPDIR: scratch, ...extraEnv }),
  });
  const match = /^PATCH_DIR=(.*)$/m.exec(result.stdout ?? '');
  return { ...result, patchDir: match ? match[1] : '' };
}

/** Everything before the worktree is created, and from there on. */
function splitAtWorktree(commands) {
  const at = commands.findIndex((command) => command.startsWith('git worktree add'));
  expect(at, 'the recipe must create the worktree').toBeGreaterThan(0);
  return { before: commands.slice(0, at), after: commands.slice(at) };
}

const BINARY = Buffer.from([0, 1, 2, 13, 10, 255, 254, 0, 0, 92, 110, 13, 13, 10, 128, 0]);

describe('the printed patch recipe', () => {
  it('no longer points every agent at one fixed, shared patch file, and keeps the patch on disk', () => {
    const text = refusalText();
    expect(text).not.toContain('/tmp/task.patch');
    expect(text).toContain('--binary --full-index');
    expect(text).toContain('mktemp -d');
    // The default has to be a real-disk directory: /tmp is often memory backed.
    expect(text).toContain('${TMPDIR:-/var/tmp}');
  });
});

describe.skipIf(!POSIX)('the printed patch recipe, run as printed, carries exactly the intended bytes', () => {
  it('moves a text change and a binary file byte for byte, even after the staged blobs are pruned', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'guard-recipe-'));
    try {
      const repo = makeFixture(scratch, 'main-checkout');
      writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
      writeFileSync(join(repo, 'bin.dat'), BINARY);
      const { before, after } = splitAtWorktree(withPaths(printedRecipe(), ['a.txt', 'bin.dat']));

      const prepared = runCommands(repo, scratch, before);
      expect(prepared.status, prepared.stderr).toBe(0);

      // Another agent resets the shared index and a prune runs before the worktree is
      // made: the staged blobs are gone from the object database, so only a patch that
      // carries the binary data itself can rebuild the file.
      mustGit(repo, ['reset', '-q']);
      mustGit(repo, ['prune', '--expire=now']);

      const rest = runCommands(repo, scratch, after, { PATCH_DIR: prepared.patchDir });
      expect(rest.status, rest.stderr).toBe(0);

      const worktree = join(repo, '.kilo', 'worktrees', 'task');
      expect(readFileSync(join(worktree, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
      expect(Buffer.compare(readFileSync(join(worktree, 'bin.dat')), BINARY)).toBe(0);
      expect(mustGit(worktree, ['log', '-1', '--format=%B']).trim()).toContain('Chat: <native-session-id>');
      expect(mustGit(worktree, ['show', '--stat', '--format=', 'HEAD']).split('\n').filter(Boolean)).toHaveLength(3);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('names somebody else’s staged file, leaves it staged, and keeps it out of the patch', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'guard-recipe-'));
    try {
      const repo = makeFixture(scratch, 'main-checkout');
      // Another agent staged this in the shared index before the recipe ran.
      writeFileSync(join(repo, 'other.txt'), 'other, edited by somebody else\n');
      mustGit(repo, ['add', 'other.txt']);
      writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nmine\n');

      const result = runCommands(repo, scratch, withPaths(printedRecipe(), ['a.txt']));
      expect(result.status, result.stderr).toBe(0);
      // The listing the recipe starts with is where a person sees a path that is not theirs,
      // before their own `git add` makes it indistinguishable.
      expect(result.stdout.split('\n')).toContain('other.txt');

      const worktree = join(repo, '.kilo', 'worktrees', 'task');
      expect(readFileSync(join(worktree, 'a.txt'), 'utf8')).toBe('one\ntwo\nmine\n');
      expect(readFileSync(join(worktree, 'other.txt'), 'utf8')).toBe('other\n');
      expect(mustGit(worktree, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe('a.txt');
      // …and the shared index still holds it, untouched.
      expect(mustGit(repo, ['diff', '--cached', '--name-only']).split('\n')).toContain('other.txt');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('gives two runs sharing one TMPDIR two patch directories, and neither overwrites the other', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'guard-recipe-'));
    try {
      const first = makeFixture(scratch, 'checkout-one');
      const second = makeFixture(scratch, 'checkout-two');
      writeFileSync(join(first, 'a.txt'), 'one\ntwo\nSENTINEL-FIRST\n');
      writeFileSync(join(second, 'a.txt'), 'one\ntwo\nSENTINEL-SECOND\n');
      const { before } = splitAtWorktree(withPaths(printedRecipe(), ['a.txt']));

      // Both runs share the same TMPDIR, as two agents on one machine do.
      const one = runCommands(first, scratch, before);
      const two = runCommands(second, scratch, before);
      expect(one.status, one.stderr).toBe(0);
      expect(two.status, two.stderr).toBe(0);

      expect(one.patchDir).not.toBe('');
      expect(two.patchDir).not.toBe(one.patchDir);
      expect(one.patchDir.startsWith(scratch)).toBe(true);
      const patchOne = readFileSync(join(one.patchDir, 'task.patch'), 'utf8');
      const patchTwo = readFileSync(join(two.patchDir, 'task.patch'), 'utf8');
      expect(patchOne).toContain('SENTINEL-FIRST');
      expect(patchOne).not.toContain('SENTINEL-SECOND');
      expect(patchTwo).toContain('SENTINEL-SECOND');
      expect(patchTwo).not.toContain('SENTINEL-FIRST');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('keeps the exact patch when the apply fails, and does not commit anything', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'guard-recipe-'));
    try {
      const repo = makeFixture(scratch, 'main-checkout');
      writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nmine\n');
      writeFileSync(join(repo, 'bin.dat'), BINARY);
      const { before, after } = splitAtWorktree(withPaths(printedRecipe(), ['a.txt', 'bin.dat']));

      const prepared = runCommands(repo, scratch, before);
      expect(prepared.status, prepared.stderr).toBe(0);
      const patchPath = join(prepared.patchDir, 'task.patch');
      const patchBefore = readFileSync(patchPath);

      // The base moves under the patch before the worktree is made from it: the same
      // path now has a different preimage, so the apply must refuse.
      mustGit(repo, ['restore', '--staged', 'a.txt', 'bin.dat']);
      writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nsomebody else landed this\n');
      mustGit(repo, ['add', 'a.txt']);
      mustGit(repo, ['commit', '-q', '-m', 'main moved']);

      const rest = runCommands(repo, scratch, after, { PATCH_DIR: prepared.patchDir });
      expect(rest.status).not.toBe(0);
      expect(rest.stderr).toMatch(/patch does not apply|patch failed/);
      expect(existsSync(patchPath)).toBe(true);
      expect(Buffer.compare(readFileSync(patchPath), patchBefore)).toBe(0);
      const worktree = join(repo, '.kilo', 'worktrees', 'task');
      expect(mustGit(worktree, ['log', '--format=%s']).trim()).toBe('main moved\nbase');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('stops on an empty patch before it creates a branch or a worktree', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'guard-recipe-'));
    try {
      const repo = makeFixture(scratch, 'main-checkout');
      // The named path has nothing staged (a typo, or an unquoted path with a space), so
      // the diff succeeds with zero bytes.
      const result = runCommands(repo, scratch, withPaths(printedRecipe(), ['a.txt']));
      expect(result.status).not.toBe(0);
      expect(existsSync(join(repo, '.kilo', 'worktrees', 'task'))).toBe(false);
      expect(mustGit(repo, ['branch', '--list', 'fix/task']).trim()).toBe('');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('refuses to write a patch to a bare path when the lines are not run in one shell', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'guard-recipe-'));
    try {
      const repo = makeFixture(scratch, 'main-checkout');
      writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nmine\n');
      mustGit(repo, ['add', 'a.txt']);
      const diffLine = withPaths(printedRecipe(), ['a.txt']).filter((line) =>
        line.startsWith('git diff --cached --binary')
      );
      expect(diffLine).toHaveLength(1);

      // PATCH_DIR is a shell variable: a line run alone, or after a failed mktemp, sees it
      // empty and must not turn "$PATCH_DIR/task.patch" into "/task.patch".
      const result = runCommands(repo, scratch, diffLine, { PATCH_DIR: '' });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('run these lines in one shell');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
