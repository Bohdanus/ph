// Goes to: scripts/__tests__/filter-gpu-surface.git.review.test.mjs.
// Registration: a REVIEWED entry in scripts/__tests__/test-write-boundaries.test.mjs with patterns
// `filesystem-write:mkdirSync=1 filesystem-write:mkdtempSync=3 filesystem-write:rmSync=1 filesystem-write:writeFileSync=3 subprocess:execFileSync=1`,
// and the file name in BUDGETED in scripts/__tests__/suite-budgets.test.mjs (it starts git; the file declares its own
// 30 s testTimeout). No Windows skip-map entry (nothing is skipped on any platform).
// Review mutant killed that the existing tests leave alive: G3 (the default revision of readTreeEntries is not HEAD).
// The rest pins, against real git trees, the claims the receipts rely on (content, name and mode decide the digest;
// history, clones, working-tree edits and file times do not; line endings follow the committed blob).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { computeSurfaceDigest, readTreeEntries } from '../lib/filter-gpu-surface.mjs';

vi.setConfig({ testTimeout: 30_000 });

/**
 * The surface digest against REAL git trees (PEWORK-1448 and the code it sits in). The other tests hand the digest
 * hand-written `ls-tree` text; these commit files to disposable repositories under the OS temporary directory and
 * read the digest back through `readTreeEntries`, which is what `qualify:filters:check` and `local` do. They pin the
 * properties the receipts rely on: the digest follows committed content, name and mode, not history, clones,
 * working-tree edits or file times, and it is the same on every operating system because git stores the blob that
 * the line-ending attributes produce.
 */

const LIMITS = 'src/util/raster-limits.ts';
const LIMITS_TEXT = 'export const MAX_CREATABLE_DOCUMENT_PIXELS = 100_000_000;\nexport const OTHER = 1;\n';
const roots = [];
let isolatedConfig = '';

const gitEnv = () => ({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: isolatedConfig,
  GIT_AUTHOR_NAME: 'Surface Test',
  GIT_AUTHOR_EMAIL: 'surface@example.invalid',
  GIT_COMMITTER_NAME: 'Surface Test',
  GIT_COMMITTER_EMAIL: 'surface@example.invalid',
});

function git(root, ...args) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.safecrlf=false', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: gitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function write(root, file, text) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

function commit(root, message) {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--allow-empty', '-m', message);
}

/** A repository whose tree holds two surface files, the size limits, one unselected module and a unit test. */
function makeRepo(attributes) {
  const root = mkdtempSync(join(tmpdir(), 'filter-surface-'));
  roots.push(root);
  git(root, 'init', '-q');
  // A branch name that is neither `main` nor `master`, so nothing here can pass by naming the default branch.
  git(root, 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
  if (attributes !== undefined) write(root, '.gitattributes', attributes);
  write(root, 'src/filters/a.ts', 'export const a = 1;\n');
  write(root, 'src/filters/webgl2-filter-runner.ts', 'export const runner = 1;\n');
  write(root, 'src/filters/__tests__/a.test.ts', 'a unit test\n');
  write(root, LIMITS, LIMITS_TEXT);
  write(root, 'src/util/selection.ts', "import { MAX_CREATABLE_DOCUMENT_PIXELS } from './raster-limits.ts';\n");
  write(root, 'src/util/zip.ts', 'export const zip = 1;\n');
  commit(root, 'base');
  return root;
}

const digestOf = (root, rev = 'HEAD') => computeSurfaceDigest(readTreeEntries(rev, { cwd: root }));

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'filter-surface-config-'));
  roots.push(dir);
  isolatedConfig = join(dir, 'empty-gitconfig');
  writeFileSync(isolatedConfig, '');
});

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop(), { recursive: true, force: true });
});

describe('the digest of a committed tree', () => {
  it('selects the real files, is the same for a revision named three ways, and has no unmatched surface file', () => {
    const root = makeRepo();
    const head = git(root, 'rev-parse', 'HEAD').trim();
    const surface = digestOf(root);
    expect(surface.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(surface.entries.map((entry) => entry.path)).toEqual([
      'src/filters/a.ts',
      'src/filters/webgl2-filter-runner.ts',
      LIMITS,
      'src/util/selection.ts',
    ]);
    expect(digestOf(root, head).digest).toBe(surface.digest);
    expect(computeSurfaceDigest(readTreeEntries(undefined, { cwd: root })).digest, 'the default revision is HEAD').toBe(
      surface.digest
    );
    expect(digestOf(root, head.slice(0, 12)).digest).toBe(surface.digest);
  });

  it('follows the size limits: a committed edit changes it, an uncommitted one does not, and reverting restores it', () => {
    const root = makeRepo();
    const before = digestOf(root).digest;

    write(root, LIMITS, LIMITS_TEXT.replace('100_000_000', '100_000_001'));
    expect(digestOf(root).digest, 'a working-tree edit is not in HEAD').toBe(before);
    commit(root, 'raise the limit by one');
    expect(digestOf(root).digest).not.toBe(before);

    write(root, LIMITS, LIMITS_TEXT);
    commit(root, 'put it back');
    expect(digestOf(root).digest, 'the digest is of the content, not of the history').toBe(before);
  });

  it('ignores an unselected module, a unit test, a committed receipt and a document', () => {
    const root = makeRepo();
    const before = digestOf(root).digest;
    write(root, 'src/util/zip.ts', 'export const zip = 2;\n');
    write(root, 'src/filters/__tests__/a.test.ts', 'another unit test\n');
    write(root, `qualification/filters/${before}.test-box.json`, '{}\n');
    write(root, 'docs/notes.md', 'notes\n');
    commit(root, 'things outside the surface');
    expect(digestOf(root).digest).toBe(before);
  });

  it('changes when a surface file is added, renamed, removed or made executable', () => {
    const root = makeRepo();
    const before = digestOf(root).digest;
    const step = (name, change) => {
      change();
      expect(digestOf(root).digest, name).not.toBe(before);
      git(root, 'reset', '-q', '--hard', 'HEAD~1');
      expect(digestOf(root).digest, `${name}, undone`).toBe(before);
    };
    step('add', () => {
      write(root, 'src/filters/b.ts', 'export const b = 1;\n');
      commit(root, 'add');
    });
    step('rename', () => {
      git(root, 'mv', LIMITS, 'src/util/raster-limits-renamed.ts');
      commit(root, 'rename');
    });
    step('remove', () => {
      git(root, 'rm', '-q', LIMITS);
      commit(root, 'remove');
    });
    step('mode', () => {
      // Through the index, so that the result does not depend on whether this file system keeps an executable bit.
      git(root, 'update-index', '--chmod=+x', LIMITS);
      git(root, 'commit', '-q', '-m', 'mode');
    });
  });

  it('reports a surface pattern that no longer selects anything after its file is renamed', () => {
    const root = makeRepo();
    const unmatchedBefore = digestOf(root).unmatchedPatterns;
    expect(unmatchedBefore).not.toContain(LIMITS);
    git(root, 'mv', LIMITS, 'src/util/raster-limits-renamed.ts');
    commit(root, 'rename');
    expect(digestOf(root).unmatchedPatterns).toContain(LIMITS);
  });

  it('is the same in a clone, on another branch, under another commit message and date, and after a file-time change', () => {
    const root = makeRepo();
    const before = digestOf(root).digest;
    const clone = mkdtempSync(join(tmpdir(), 'filter-surface-clone-'));
    roots.push(clone);
    git(root, 'clone', '-q', root, clone);
    expect(digestOf(clone).digest).toBe(before);

    git(root, 'checkout', '-q', '-b', 'topic');
    commit(root, 'an empty commit with another message');
    git(root, 'commit', '-q', '--allow-empty', '--date=2001-01-01T00:00:00', '-m', 'dated');
    expect(digestOf(root).digest).toBe(before);
    writeFileSync(join(root, LIMITS), LIMITS_TEXT);
    expect(digestOf(root).digest).toBe(before);
  });
});

describe('line endings: the digest is of the committed blob, which the attributes decide', () => {
  const crlf = (text) => text.replace(/\n/g, '\r\n');

  it('is unchanged when a CRLF working file is committed under `* text=auto`, because git stores the LF blob', () => {
    const root = makeRepo('* text=auto\n');
    const before = digestOf(root).digest;
    write(root, LIMITS, crlf(LIMITS_TEXT));
    commit(root, 'the same file with Windows line endings');
    expect(git(root, 'cat-file', '-p', `HEAD:${LIMITS}`)).not.toContain('\r');
    expect(digestOf(root).digest).toBe(before);
  });

  it('is unchanged by a CRLF working tree over LF blobs that is not committed (a Windows checkout)', () => {
    const root = makeRepo('* text=auto\n');
    const before = digestOf(root).digest;
    write(root, LIMITS, crlf(LIMITS_TEXT));
    write(root, 'src/util/selection.ts', crlf("import { MAX_CREATABLE_DOCUMENT_PIXELS } from './raster-limits.ts';\n"));
    expect(digestOf(root).digest).toBe(before);
  });

  it('changes when a CRLF blob really is committed (attributes that do not convert): the bytes are the identity', () => {
    const root = makeRepo('* -text\n');
    const before = digestOf(root).digest;
    write(root, LIMITS, crlf(LIMITS_TEXT));
    commit(root, 'a CRLF blob that git does not convert');
    expect(git(root, 'cat-file', '-p', `HEAD:${LIMITS}`)).toContain('\r\n');
    expect(digestOf(root).digest).not.toBe(before);
  });
});
