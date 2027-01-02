import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { classifyCitationRange } from '../lib/citations/range.mjs';

// The suite spawns git/node children, so a test costs spawn count, not computation; the 5s default is a coin flip on a loaded runner.
vi.setConfig({ testTimeout: 30_000 });

// PEWORK-342: a repository_dispatch checks out a pinned source SHA. Against a moving origin/main that equals or has
// passed it, the checker's `base...HEAD` range is empty and a prohibited citation in the batch goes unseen.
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
  // Inherited GIT_DIR and friends (set under a git hook) would point fixture git at the real repository.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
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

// PEWORK-1173: the workflow step itself, run as GitHub runs `shell: bash`, over the event inputs it declares.
const workflow = parseYaml(readFileSync(join(import.meta.dirname, '../../.github/workflows/ci.yml'), 'utf8'));
const step = workflow.jobs['ci-checks'].steps.find(({ name }) => name === 'Reject new line-number citations');

// A Windows `bash` may be a WSL launcher that has no git or node, or drops the environment: skip, do not fail.
const hasBash =
  spawnSync('bash', ['-c', '[[ "$PROBE" == 1 ]] && git --version && node --version'], {
    env: { ...process.env, PROBE: '1' },
  }).status === 0;

function runStep(repo, event, { prBase = '', before = '', source } = {}) {
  const expressions = {
    '${{ github.event.pull_request.base.sha }}': prBase,
    '${{ steps.push-base.outputs.base }}': before,
    '${{ needs.validate-dispatch.outputs.source_sha }}': source ?? repo.git('rev-parse', 'HEAD'),
  };
  const env = { ...repo.env, GITHUB_EVENT_NAME: event };
  for (const [name, expression] of Object.entries(step.env)) {
    if (!(expression in expressions)) throw new Error(`Unexpected step input: ${expression}`);
    env[name] = expressions[expression];
  }
  // A link, so the step's relative script path resolves and the checker's imports resolve from this repository.
  symlinkSync(join(import.meta.dirname, '..'), join(repo.root, 'scripts'), 'junction');
  try {
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
      cwd: repo.root,
      env,
      encoding: 'utf8',
    });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  } finally {
    rmSync(join(repo.root, 'scripts'), { recursive: true, force: true });
  }
}

const FOUND = 'a.ts:2 adds src/other.ts:42';
const ZERO = '0'.repeat(40);

describe.skipIf(!hasBash)('the citation step of ci.yml', () => {
  it('checks the checked-out commit in strict mode', () => {
    expect(step.shell).toBe('bash');
    expect(step.if).toBeUndefined();
    expect(step['continue-on-error']).toBeUndefined();
    expect(step.run).toContain('--strict-range');
    expect(step.run).not.toContain('${{');
  });

  it('finds the citation a push added in A to B although origin/main has moved past it', () => {
    const repo = batch(PROHIBITED);
    setOriginMain(repo, repo.C);
    const result = runStep(repo, 'push', { before: repo.A });
    expect(result.status).toBe(1);
    expect(result.out).toContain(FOUND);
  });

  it('finds a citation from an earlier commit of a multi-commit push', () => {
    const repo = batch(PROHIBITED);
    repo.git('checkout', '-q', '--detach', repo.C);
    const result = runStep(repo, 'push', { before: repo.A });
    expect(result.status).toBe(1);
    expect(result.out).toContain(FOUND);
  });

  it('passes an ordinary heading link', () => {
    const repo = batch(ALLOWED);
    expect(runStep(repo, 'push', { before: repo.A })).toEqual({ status: 0, out: '' });
  });

  it('checks a pull-request merge commit against its base', () => {
    for (const [addition, status] of [
      [PROHIBITED, 1],
      [ALLOWED, 0],
    ]) {
      const repo = batch(addition);
      repo.git('checkout', '-q', '--detach', repo.A);
      repo.git('merge', '--no-ff', '-q', '-m', 'merge', repo.B);
      const result = runStep(repo, 'pull_request', { prBase: repo.A });
      expect(result.status, result.out).toBe(status);
    }
  });

  it.each([
    ['is not in the checkout', () => 'f'.repeat(40), /not in this checkout/],
    ['is empty', () => '', /supplied no base commit/],
    ['equals HEAD', (repo) => repo.B, /equals HEAD/],
    ['is past HEAD', (repo) => repo.C, /not an ancestor/],
    ['has diverged from HEAD', (repo) => repo.D, /not an ancestor/],
  ])('does not pass when the event base %s', (_label, baseOf, message) => {
    const repo = batch(PROHIBITED);
    repo.git('checkout', '-q', '-b', 'side', repo.A);
    repo.D = repo.commit('D', { 'd.ts': 'export {};\n' });
    repo.git('checkout', '-q', '--detach', repo.B);
    const base = baseOf(repo);
    for (const [event, inputs] of [
      ['push', { before: base }],
      ['pull_request', { prBase: base }],
    ]) {
      const result = runStep(repo, event, inputs);
      expect(result.status, result.out).not.toBe(0);
      expect(result.out).toMatch(message);
    }
  });

  it.each([
    ['an all-zero push before', 'push', { before: ZERO }],
    ['a repository_dispatch', 'repository_dispatch', {}],
  ])('derives the base from origin/main for %s, or refuses', (_label, event, inputs) => {
    const repo = batch(PROHIBITED);
    const missing = runStep(repo, event, inputs);
    expect(missing.status).not.toBe(0);
    expect(missing.out).toMatch(/no merge base with origin\/main/);

    // origin/main diverged after A: the merge base is A, so the branch's own additions are checked.
    repo.git('checkout', '-q', '-b', 'side', repo.A);
    setOriginMain(repo, repo.commit('D', { 'd.ts': 'export {};\n' }));
    repo.git('checkout', '-q', '--detach', repo.B);
    const derived = runStep(repo, event, inputs);
    expect(derived.status).toBe(1);
    expect(derived.out).toContain(FOUND);

    // A dispatch of a commit main already holds has no batch of its own; a push in that state still refuses.
    for (const contained of [repo.B, repo.C]) {
      setOriginMain(repo, contained);
      const result = runStep(repo, event, inputs);
      if (event === 'repository_dispatch') {
        expect(result.status, result.out).toBe(0);
        expect(result.out).toMatch(/::notice::No line-number citation check/);
      } else {
        expect(result.status).not.toBe(0);
        expect(result.out).toMatch(/already contained in origin\/main/);
      }
    }
  });

  it('accepts a dispatch source SHA written in upper case', () => {
    const repo = batch(ALLOWED);
    setOriginMain(repo, repo.A);
    const result = runStep(repo, 'repository_dispatch', { source: repo.B.toUpperCase() });
    expect(result).toEqual({ status: 0, out: '' });
  });

  it('does not pass when the checkout is not the source commit, or the event is unknown', () => {
    const repo = batch(ALLOWED);
    const other = runStep(repo, 'push', { before: repo.A, source: repo.C });
    expect(other.status).not.toBe(0);
    expect(other.out).toMatch(/checked out/);
    const unknown = runStep(repo, 'schedule', { before: repo.A });
    expect(unknown.status).not.toBe(0);
    expect(unknown.out).toMatch(/no batch base is defined/);
  });
});
