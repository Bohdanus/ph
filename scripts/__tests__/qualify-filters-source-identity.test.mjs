import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { check, local } from '../qualify-filters.mjs';

vi.setConfig({ testTimeout: 15_000 });

/**
 * PEWORK-1265: `git status` is how `qualify-filters local` decides the worktree is a commit, and an
 * assume-unchanged or skip-worktree flag makes `git status` print nothing for a file whose bytes differ from
 * HEAD. These tests drive the real command against a DISPOSABLE git repository with an injected runner (no GPU,
 * no browser), so the only thing under test is what the command believes about the files it is about to run.
 */

const LABEL_ENV = 'PH_QUALIFY_MACHINE_LABEL';
const env = Object.freeze({ [LABEL_ENV]: 'test-box' });

const SURFACE_FILE = 'src/filters/example-filter.ts';
const OTHER_FILE = 'docs/notes.txt';

const roots = [];

function git(root, ...args) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function write(root, file, text) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'qualify-identity-'));
  roots.push(root);
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'qualify@example.invalid');
  git(root, 'config', 'user.name', 'Qualify Test');
  write(root, SURFACE_FILE, 'export const filter = 1;\n');
  write(root, OTHER_FILE, 'notes\n');
  write(root, 'src/tools/invert.ts', 'export const invert = 1;\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'initial');
  return root;
}

/** Runs `local` with the console silenced and returns what it returned and what it said. */
function runLocal(root, runQualification) {
  const errors = [];
  const logs = [];
  vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(args.join(' ')));
  vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
  const status = local({ root, env, runQualification });
  return { status, errors, logs };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (roots.length > 0) rmSync(roots.pop(), { recursive: true, force: true });
});

describe('qualify-filters local: what the worktree is proven to be', () => {
  it('runs the qualification on a clean worktree with no hidden flags', () => {
    const root = makeRepo();
    const runner = vi.fn(() => ({ status: 0 }));

    const { status, errors } = runLocal(root, runner);

    expect(runner).toHaveBeenCalledOnce();
    expect(runner.mock.calls[0][0].root).toBe(root);
    // No report was written by the stand-in runner, so there is no receipt; that is a failed run (1), not a refusal (2).
    expect(status).toBe(1);
    expect(errors.join('\n')).not.toContain('refused');
  });

  it('still refuses an ordinary visible change before the run', () => {
    const root = makeRepo();
    write(root, SURFACE_FILE, 'export const filter = 2;\n');
    const runner = vi.fn(() => ({ status: 0 }));

    const { status, errors } = runLocal(root, runner);

    expect(status).toBe(2);
    expect(runner).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain(SURFACE_FILE);
  });

  it('still refuses an ordinary untracked file before the run', () => {
    const root = makeRepo();
    write(root, 'src/filters/new-filter.ts', 'export const added = 1;\n');
    const runner = vi.fn(() => ({ status: 0 }));

    expect(runLocal(root, runner).status).toBe(2);
    expect(runner).not.toHaveBeenCalled();
  });

  it.each([
    ['assume-unchanged', '--assume-unchanged'],
    ['skip-worktree', '--skip-worktree'],
  ])('refuses a modified surface source hidden by %s, which git status cannot see', (_name, flag) => {
    const root = makeRepo();
    git(root, 'update-index', flag, SURFACE_FILE);
    write(root, SURFACE_FILE, 'export const filter = "edited after the flag";\n');
    // The premise of the whole ticket: status really is silent about the edit.
    expect(git(root, 'status', '--porcelain=v1').trim()).toBe('');
    const runner = vi.fn(() => ({ status: 0 }));

    const { status, errors } = runLocal(root, runner);

    expect(status).toBe(2);
    expect(runner).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain(SURFACE_FILE);
  });

  it('refuses an UNMODIFIED flagged surface source too, because status cannot tell it from a modified one', () => {
    const root = makeRepo();
    git(root, 'update-index', '--assume-unchanged', SURFACE_FILE);
    const runner = vi.fn(() => ({ status: 0 }));

    const { status, errors } = runLocal(root, runner);

    expect(status).toBe(2);
    expect(runner).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain('qualification surface source');
  });

  it('refuses a non-surface file whose flag hides a difference from HEAD', () => {
    const root = makeRepo();
    git(root, 'update-index', '--skip-worktree', OTHER_FILE);
    write(root, OTHER_FILE, 'locally edited notes\n');
    const runner = vi.fn(() => ({ status: 0 }));

    const { status, errors } = runLocal(root, runner);

    expect(status).toBe(2);
    expect(runner).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain('hides a difference from HEAD');
  });

  it('allows a flagged non-surface file that still matches HEAD, so the refusal stays narrow', () => {
    const root = makeRepo();
    git(root, 'update-index', '--assume-unchanged', OTHER_FILE);
    const runner = vi.fn(() => ({ status: 0 }));

    const { status, errors } = runLocal(root, runner);

    expect(runner).toHaveBeenCalledOnce();
    // The stand-in runner wrote no report, so the run ends as a failed run (1) with no receipt, never as a refusal (2).
    expect(status).toBe(1);
    expect(errors.join('\n')).toContain('NO RECEIPT written');
    expect(errors.join('\n')).not.toContain('refused');
    expect(errors.join('\n')).not.toContain('hides a difference');
  });

  it('compares raw bytes, so a line-ending conversion cannot be normalised back onto HEAD', () => {
    const root = makeRepo();
    write(root, '.gitattributes', '* text=auto\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'attributes');
    git(root, 'update-index', '--assume-unchanged', OTHER_FILE);
    // Same text, CRLF endings: `git hash-object` with clean filters would map this back to HEAD's blob.
    write(root, OTHER_FILE, 'notes\r\n');
    expect(git(root, 'status', '--porcelain=v1').trim()).toBe('');
    const runner = vi.fn(() => ({ status: 0 }));

    const { status, errors } = runLocal(root, runner);

    expect(status).toBe(2);
    expect(runner).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain('hides a difference from HEAD');
  });

  it('refuses a skip-worktree flagged file that is absent from the worktree while HEAD has it', () => {
    const root = makeRepo();
    git(root, 'update-index', '--skip-worktree', OTHER_FILE);
    rmSync(join(root, OTHER_FILE));
    const runner = vi.fn(() => ({ status: 0 }));

    expect(runLocal(root, runner).status).toBe(2);
    expect(runner).not.toHaveBeenCalled();
  });

  it('refuses more flagged paths than it can prove one by one, rather than inspecting an unbounded list', () => {
    const root = makeRepo();
    for (let index = 0; index < 201; index += 1) write(root, `docs/bulk/file-${index}.txt`, `${index}\n`);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'bulk');
    const files = [];
    for (let index = 0; index < 201; index += 1) files.push(`docs/bulk/file-${index}.txt`);
    git(root, 'update-index', '--assume-unchanged', ...files);
    const runner = vi.fn(() => ({ status: 0 }));

    const { status, errors } = runLocal(root, runner);

    expect(status).toBe(2);
    expect(runner).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain('201 tracked paths');
  });
});

describe('qualify-filters local: what changes while the run is in progress', () => {
  it.each([
    ['a flag set on a surface source', (root) => git(root, 'update-index', '--assume-unchanged', SURFACE_FILE)],
    [
      'a surface source edited and then hidden',
      (root) => {
        write(root, SURFACE_FILE, 'export const filter = "changed during the run";\n');
        git(root, 'update-index', '--skip-worktree', SURFACE_FILE);
      },
    ],
    [
      'a non-surface file edited and then hidden',
      (root) => {
        write(root, OTHER_FILE, 'changed during the run\n');
        git(root, 'update-index', '--assume-unchanged', OTHER_FILE);
      },
    ],
    [
      'a flag set on a file that still matches HEAD',
      (root) => git(root, 'update-index', '--assume-unchanged', OTHER_FILE),
    ],
  ])('writes no receipt when the run causes %s', (_name, interfere) => {
    const root = makeRepo();
    const runner = vi.fn(({ root: where }) => {
      interfere(where);
      return { status: 0 };
    });

    const { status, errors } = runLocal(root, runner);

    expect(runner).toHaveBeenCalledOnce();
    expect(status).toBe(1);
    expect(errors.join('\n')).toContain('NO RECEIPT written');
    expect(errors.join('\n')).toContain('changed while the run was in progress');
  });

  it('writes no receipt when a flagged file is rewritten during the run, even though the flag did not move', () => {
    const root = makeRepo();
    git(root, 'update-index', '--assume-unchanged', OTHER_FILE);
    const runner = vi.fn(({ root: where }) => {
      write(where, OTHER_FILE, 'rewritten during the run\n');
      return { status: 0 };
    });

    const { status, errors } = runLocal(root, runner);

    expect(status).toBe(1);
    expect(errors.join('\n')).toContain('NO RECEIPT written');
  });
});

describe('qualify-filters check: the committed verdict and the dirty workspace stay separate', () => {
  function runCheck(root) {
    const logs = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
    const status = check({ root });
    return { status, text: logs.join('\n') };
  }

  it('lists a visibly edited surface source as dirty while giving the committed verdict', () => {
    const root = makeRepo();
    write(root, SURFACE_FILE, 'export const filter = 3;\n');

    const { text } = runCheck(root);

    expect(text).toContain('NOT QUALIFIED');
    expect(text).toContain('these surface files have uncommitted changes');
    expect(text).toContain(SURFACE_FILE);
  });

  it('lists a surface source hidden by an index flag as dirty too, though git status is silent about it', () => {
    const root = makeRepo();
    git(root, 'update-index', '--assume-unchanged', SURFACE_FILE);
    write(root, SURFACE_FILE, 'export const filter = "hidden edit";\n');
    expect(git(root, 'status', '--porcelain=v1').trim()).toBe('');

    const { text } = runCheck(root);

    expect(text).toContain('these surface files have uncommitted changes');
    expect(text).toContain(`${SURFACE_FILE} (assume-unchanged flag hides its state from git status)`);
  });

  // PEWORK-1823: `-z` porcelain puts the source of a rename in a record of its own, staged ("R ") or not (" R").
  it.each(['staged', 'intent-to-add'])('lists both ends of a %s rename that leaves the surface', (how) => {
    const root = makeRepo();
    const moved = 'src/filters/renamed-filter.ts';
    renameSync(join(root, SURFACE_FILE), join(root, moved));
    if (how === 'staged') git(root, 'add', '-A');
    else git(root, 'add', '-N', moved);
    expect(git(root, 'status', '--porcelain=v1').slice(0, 2)).toBe(how === 'staged' ? 'R ' : ' R');

    const { status, errors } = runLocal(root, vi.fn());

    expect(status).toBe(2);
    expect(errors.slice(1)).toEqual([`  ${moved}`, `  ${SURFACE_FILE}`]);
  });

  it('lists nothing as dirty on a clean repository with no flags', () => {
    const root = makeRepo();

    const { text } = runCheck(root);

    expect(text).not.toContain('uncommitted changes');
  });

  it('does not list a flagged non-surface file that matches HEAD', () => {
    const root = makeRepo();
    git(root, 'update-index', '--skip-worktree', OTHER_FILE);

    expect(runCheck(root).text).not.toContain(OTHER_FILE);
  });
});
