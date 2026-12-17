import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { classifyCitationRange } from '../lib/citations/range.mjs';

// The suite spawns git/node children, so a test costs spawn count, not computation; the 5s default is a coin flip on a loaded runner.
vi.setConfig({ testTimeout: 30_000 });

// PEWORK-342: on a repository_dispatch the workflow checks out a pinned source SHA but defaults the
// citation baseline to the moving origin/main. Once origin/main equals or passes the pinned SHA, the
// checker's `base...HEAD` range is empty and a prohibited citation in the batch goes unseen.
const CHECKER = join(import.meta.dirname, '..', 'check-new-line-citations.mjs');
const PROHIBITED = '// see src/other.ts:42 for the helper\n';
const ALLOWED = '// see [the helper heading](docs/helper.md#the-helper)\n';

const directories = [];
afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop(), { recursive: true, force: true });
});

function repository() {
  const root = mkdtempSync(join(tmpdir(), 'pinned-citation-'));
  directories.push(root);
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'T',
    GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 'T',
    GIT_COMMITTER_EMAIL: 't@example.invalid',
  };
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const write = (name, content) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  };
  const commit = (message, files) => {
    for (const [name, content] of Object.entries(files)) write(name, content);
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  return { root, git, commit, env };
}

/** A -> B where B adds `addition` to a.ts, then C on top of B. The pinned checkout is B. */
function batch(addition) {
  const repo = repository();
  const A = repo.commit('A', { 'a.ts': 'export {};\n' });
  const B = repo.commit('B', { 'a.ts': `export {};\n${addition}` });
  const C = repo.commit('C', { 'c.ts': 'export {};\n' });
  repo.git('checkout', '-q', '--detach', B);
  return { ...repo, A, B, C };
}

/**
 * A has a citation in a.ts that is already history. The base D is a sibling of the batch commit B: it branched from A and
 * deleted that citation, so D is neither an ancestor nor a descendant of B. The pinned checkout is B.
 */
function diverged(batchFiles) {
  const repo = repository();
  const A = repo.commit('A', { 'a.ts': `export {};\n${PROHIBITED}` });
  repo.git('checkout', '-q', '-b', 'other');
  const D = repo.commit('D', { 'a.ts': 'export {};\n' });
  repo.git('checkout', '-q', '--detach', A);
  const B = repo.commit('B', batchFiles);
  return { ...repo, A, B, D };
}

const setOriginMain = (repo, sha) => repo.git('update-ref', 'refs/remotes/origin/main', sha);

function run(repo, base, extra = []) {
  const result = spawnSync(process.execPath, [CHECKER, '--base', base, ...extra], {
    cwd: repo.root,
    env: repo.env,
    encoding: 'utf8',
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

describe('the baseline of a pinned checkout', () => {
  it('sees the prohibited citation when the baseline is the attributed batch base A', () => {
    const repo = batch(PROHIBITED);
    const result = run(repo, repo.A);
    expect(result.status).toBe(1);
    expect(result.out).toContain('a.ts:2 adds src/other.ts:42');
    expect(result.out).not.toMatch(/UNVERIFIED/);
  });

  it('passes the allowed heading-link control with a verified range', () => {
    const repo = batch(ALLOWED);
    const result = run(repo, repo.A, ['--strict-range']);
    expect(result.status).toBe(0);
    expect(result.out).not.toMatch(/UNVERIFIED/);
  });

  it.each([
    ['equals the pinned HEAD (origin/main = B)', 'B'],
    ['has moved past the pinned HEAD (origin/main = C)', 'C'],
  ])('labels the comparison UNVERIFIED when the moving baseline %s', (_label, which) => {
    const repo = batch(PROHIBITED);
    setOriginMain(repo, repo[which]);
    // The false-green this ticket is about: an empty range means no finding...
    const lenient = run(repo, 'origin/main');
    expect(lenient.status).toBe(0);
    expect(lenient.out).not.toMatch(/Line-number citations are prohibited/);
    // ...so it must say so, and the strict mode must refuse it.
    expect(lenient.out).toMatch(/UNVERIFIED/);
    const strict = run(repo, 'origin/main', ['--strict-range']);
    expect(strict.status).toBe(3);
    expect(strict.out).toMatch(/UNVERIFIED/);
  });

  it('is not green for a base that is unknown or has no common history with HEAD', () => {
    const repo = batch(PROHIBITED);
    const unknown = run(repo, 'origin/does-not-exist', ['--strict-range']);
    expect(unknown.status).toBe(3);
    expect(unknown.out).toMatch(/UNVERIFIED.*not a commit in this checkout/);
    expect(run(repo, 'origin/does-not-exist').status).not.toBe(0);
    // An unrelated root commit.
    const orphan = repository();
    orphan.commit('unrelated', { 'z.ts': 'export {};\n' });
    execFileSync('git', ['-C', repo.root, 'fetch', '-q', orphan.root, 'main:refs/heads/unrelated'], { env: repo.env });
    const unrelated = run(repo, 'unrelated', ['--strict-range']);
    expect(unrelated.status).toBe(3);
    expect(unrelated.out).toMatch(/no common history/);
    expect(run(repo, 'unrelated').status).not.toBe(0);
  });

  it('verifies a pull-request merge commit against its base, with the finding intact', () => {
    // GitHub checks out a merge commit whose first parent is the base tip.
    const repo = repository();
    const base = repo.commit('base', { 'a.ts': 'export {};\n' });
    repo.git('checkout', '-q', '-b', 'feature');
    const feature = repo.commit('feature', { 'a.ts': `export {};\n${PROHIBITED}` });
    repo.git('checkout', '-q', '--detach', base);
    repo.git('merge', '--no-ff', '-q', '-m', 'merge', feature);
    const result = run(repo, base, ['--strict-range']);
    expect(result.status).toBe(1);
    expect(result.out).toContain('a.ts:2 adds src/other.ts:42');
    expect(result.out).not.toMatch(/UNVERIFIED/);
  });

  it('leaves a push before-sha and a pull-request base exactly as before', () => {
    const repo = batch(PROHIBITED);
    // A push: `before` is the commit before the pushed head, an ancestor of HEAD.
    const push = run(repo, repo.A, ['--strict-range']);
    expect(push.status).toBe(1);
    expect(push.out).toContain('a.ts:2 adds src/other.ts:42');
    // A pull request: base.sha is the target branch tip, also an ancestor of the merge commit checked out.
    const clean = batch(ALLOWED);
    expect(run(clean, clean.A, ['--strict-range']).status).toBe(0);
    expect(run(clean, clean.A).out).toBe('');
  });
});

describe('a base that has diverged from HEAD', () => {
  // The range is the merge-base diff (`base...HEAD`): only what the HEAD side added since the common ancestor. A
  // two-dot diff would also show what the base side deleted as if the batch had added it.
  it('does not blame the batch for a citation the base side deleted, and still passes --strict-range', () => {
    const repo = diverged({ 'c.ts': `export {};\n${ALLOWED}` });
    const result = run(repo, repo.D, ['--strict-range']);
    expect(result.status).toBe(0);
    expect(result.out).toBe('');
  });

  it('reports only what the HEAD side added since the merge base', () => {
    const repo = diverged({ 'c.ts': `export {};\n${PROHIBITED}` });
    const result = run(repo, repo.D, ['--strict-range']);
    expect(result.status).toBe(1);
    expect(result.out).toContain('c.ts:2 adds src/other.ts:42');
    expect(result.out).not.toContain('a.ts');
    expect(result.out).not.toMatch(/UNVERIFIED/);
  });
});

describe('classifyCitationRange', () => {
  const git = (repo) => (args) => execFileSync('git', ['-C', repo.root, ...args], { env: repo.env, encoding: 'utf8' });

  it('is verified only when the base precedes HEAD, and reports the merge base', () => {
    const repo = batch(PROHIBITED);
    expect(classifyCitationRange(git(repo), repo.A, 'HEAD')).toMatchObject({ status: 'verified', mergeBase: repo.A });
    expect(classifyCitationRange(git(repo), repo.B, 'HEAD')).toMatchObject({ status: 'unverified' });
    expect(classifyCitationRange(git(repo), repo.C, 'HEAD')).toMatchObject({ status: 'unverified' });
    expect(classifyCitationRange(git(repo), 'nope', 'HEAD')).toMatchObject({ status: 'unverified' });
  });

  it('verifies a base that has diverged from HEAD, with the common ancestor as the merge base', () => {
    const repo = diverged({ 'c.ts': `export {};\n${ALLOWED}` });
    expect(classifyCitationRange(git(repo), repo.D, 'HEAD')).toEqual({
      status: 'verified',
      baseSha: repo.D,
      headSha: repo.B,
      mergeBase: repo.A,
    });
  });

  it('is unverified, naming the head and not the base, when the head is not a commit', () => {
    const repo = batch(PROHIBITED);
    expect(classifyCitationRange(git(repo), repo.A, 'no-such-head')).toEqual({
      status: 'unverified',
      reason: 'no-such-head is not a commit in this checkout',
    });
  });

  it('names the reason, so the label says what to supply', () => {
    const repo = batch(PROHIBITED);
    expect(classifyCitationRange(git(repo), repo.C, 'HEAD').reason).toMatch(/ancestor of the base/);
    expect(classifyCitationRange(git(repo), repo.B, 'HEAD').reason).toMatch(/equals HEAD/);
    expect(classifyCitationRange(git(repo), 'nope', 'HEAD').reason).toMatch(/not a commit/);
  });
});
