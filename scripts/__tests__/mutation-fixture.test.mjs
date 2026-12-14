/**
 * PEWORK-355, incident 1538: a reviewer's scratch setup failed and its next command mutated the real
 * repository. These tests run only on disposable repositories this file creates (a source, a sentinel that
 * stands for the real checkout, and the fixtures), never on a real checkout, and prove what the fixture
 * module promises: a failed or unverifiable setup starts no mutating child and leaves the sentinel
 * byte-identical, and a valid fixture still runs the intended mutation, in the clone only.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  disposeFixture,
  FixtureRefusal,
  FIXTURE_DIRECTORY_PREFIX,
  isInside,
  prepareFixture,
  runInFixture,
  scrubbedGitEnvironment,
  verifyIsolation,
  withMutationFixture,
} from '../lib/mutation-fixture.mjs';

// Spawning git and Node against disposable repositories is bounded by spawn cost, so the budget is declared here.
vi.setConfig({ testTimeout: 60_000 });

const made = [];
const temp = (label) => {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), `mf-test-${label}-`)));
  made.push(directory);
  return directory;
};
afterEach(() => {
  for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const CLEAN = scrubbedGitEnvironment(process.env);
const gitIn = (cwd, ...args) => {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd,
      env: CLEAN,
      encoding: 'utf8',
    }
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};

function repoWithOneCommit(label) {
  const directory = temp(label);
  gitIn(directory, 'init', '--quiet');
  writeFileSync(join(directory, 'a.txt'), 'one\n');
  gitIn(directory, 'add', 'a.txt');
  gitIn(directory, 'commit', '--quiet', '-m', 'one');
  return { directory, sha: gitIn(directory, 'rev-parse', 'HEAD') };
}

/** The sentinel stands for the real checkout: its config, refs, HEAD and a marker, hashed byte for byte. */
function sentinel(label) {
  const { directory } = repoWithOneCommit(label);
  gitIn(directory, 'config', 'designation.branch', 'main');
  writeFileSync(join(directory, 'MARKER'), 'untouched\n');
  return directory;
}

function snapshot(directory) {
  const entries = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) entries[path] = `-> ${readlinkSync(path)}`;
      else if (entry.isDirectory()) walk(path);
      else entries[path] = createHash('sha256').update(readFileSync(path)).digest('hex');
    }
  };
  walk(directory);
  return entries;
}

/** A spawn that records every child it starts and then really starts it. */
function spy(override) {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, cwd: options?.cwd });
    return override ? override(command, args, options) : spawnSync(command, args, options);
  };
  return { calls, deps: { spawnSync: spawn } };
}

/** Read-only queries the verifier is allowed to make; anything else started is a mutating child. */
const readOnlyQuery = ({ command, args }) =>
  command === 'git' &&
  ((args[0] === 'rev-parse' && args.length > 1) ||
    (args[0] === 'remote' && args.length === 1) ||
    (args[0] === 'config' && (args.includes('--get') || args.includes('--list'))));
const mutatingStarts = (calls) => calls.filter((call) => !readOnlyQuery(call));

const linkType = process.platform === 'win32' ? 'junction' : 'dir';
const refusal = (action) => {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(FixtureRefusal);
    return error;
  }
  throw new Error('expected the fixture to be refused');
};

const hostileGitEnvironment = (target) => ({
  ...process.env,
  GIT_DIR: join(target, '.git'),
  GIT_WORK_TREE: target,
  GIT_COMMON_DIR: join(target, '.git'),
  GIT_INDEX_FILE: join(target, '.git', 'index'),
  GIT_OBJECT_DIRECTORY: join(target, '.git', 'objects'),
  GIT_ALTERNATE_OBJECT_DIRECTORIES: join(target, '.git', 'objects'),
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: join(target, 'hooks'),
  GIT_CONFIG_PARAMETERS: "'core.fsmonitor=false'",
  GIT_NAMESPACE: 'elsewhere',
});

/** A prepared fixture over a fresh source, with the sentinel measured first. */
function healthy(overrides = {}) {
  const source = repoWithOneCommit('source');
  const probe = spy();
  const base = temp('base');
  const guard = sentinel('sentinel');
  const before = snapshot(guard);
  const fixture = prepareFixture({
    source: source.directory,
    revision: source.sha,
    scratchBase: base,
    productionCommonDirs: [join(guard, '.git')],
    deps: probe.deps,
    ...overrides,
  });
  return { fixture, source, base, guard, before, probe };
}

// POSIX links and `sh` hooks: the Windows runner does not run these (see the inventory in e2e-timeout-contract.test.mjs).
describe.skipIf(process.platform === 'win32')('mutation fixture isolation (PEWORK-355)', () => {
  describe('a healthy fixture', () => {
    it('is an independent clone that still runs the intended mutation, in the clone only', () => {
      const { fixture, source, guard, before } = healthy();
      const sourceBefore = snapshot(source.directory);

      expect(verifyIsolation(fixture, { full: true })).toEqual({ root: fixture.root, repo: fixture.repo });
      expect(lstatSync(join(fixture.repo, '.git')).isDirectory()).toBe(true);
      expect(existsSync(join(fixture.repo, '.git', 'objects', 'info', 'alternates'))).toBe(false);
      expect(gitIn(fixture.repo, 'remote')).toBe('');
      expect(gitIn(fixture.repo, 'rev-parse', '--git-common-dir')).toBe('.git');
      // the commit asked for is checked out detached, with its files
      expect(gitIn(fixture.repo, 'rev-parse', 'HEAD')).toBe(source.sha);
      expect(spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: fixture.repo, env: CLEAN }).status).toBe(1);
      expect(readFileSync(join(fixture.repo, 'a.txt'), 'utf8')).toBe('one\n');
      // its objects are copies, not hard links into the source's object store
      const objectFile = (root) => {
        const fan = readdirSync(join(root, '.git', 'objects')).find((name) => /^[0-9a-f]{2}$/.test(name));
        return join(root, '.git', 'objects', fan, readdirSync(join(root, '.git', 'objects', fan))[0]);
      };
      expect(lstatSync(objectFile(fixture.repo)).ino).not.toBe(lstatSync(objectFile(source.directory)).ino);

      const commit = runInFixture(fixture, [
        'git',
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '-m',
        'a mutant',
      ]);
      expect(commit.status).toBe(0);
      expect(gitIn(fixture.repo, 'rev-list', '--count', 'HEAD')).toBe('2');
      // the source and the sentinel know nothing of it
      expect(gitIn(source.directory, 'rev-list', '--count', 'HEAD')).toBe('1');
      expect(snapshot(source.directory)).toEqual(sourceBefore);
      expect(snapshot(guard)).toEqual(before);

      writeFileSync(join(fixture.repo, 'a.txt'), 'mutated\n');
      expect(readFileSync(join(source.directory, 'a.txt'), 'utf8')).toBe('one\n');
      expect(fixture.starts).toBe(1);
      disposeFixture(fixture);
    });

    it('gives its children no GIT_ variable of the caller, no system or global config, no prompts and no hooks', () => {
      const { fixture } = healthy({ environment: { ...process.env, GIT_SSH_COMMAND: 'touch x', GIT_EDITOR: 'false' } });
      expect(
        Object.keys(fixture.env)
          .filter((key) => /^GIT_/i.test(key))
          .sort()
      ).toEqual(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT']);
      expect(fixture.env.GIT_CONFIG_GLOBAL).toBe(devNull);
      expect(gitIn(fixture.repo, 'config', '--local', '--get', 'core.hooksPath')).toBe(fixture.hooksDirectory);
      expect(readdirSync(fixture.hooksDirectory)).toEqual([]);
    });

    it('does not run a hook planted in the clone', () => {
      const { fixture, guard, before } = healthy();
      const marker = join(guard, 'HOOK-RAN');
      const hook = join(fixture.repo, '.git', 'hooks', 'pre-commit');
      mkdirSync(join(fixture.repo, '.git', 'hooks'), { recursive: true });
      writeFileSync(hook, `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 });

      const commit = runInFixture(fixture, [
        'git',
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        'commit',
        '--allow-empty',
        '-m',
        'm',
      ]);

      expect(commit.status).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(snapshot(guard)).toEqual(before);
    });

    it('passes argv as data: nothing in it is run by a shell', () => {
      const { fixture, guard } = healthy();
      const marker = join(guard, 'SHELL-RAN');

      const result = runInFixture(fixture, [
        'node',
        '-e',
        'process.stdout.write(process.argv[1])',
        `a; touch ${marker}`,
      ]);

      expect(result.stdout).toBe(`a; touch ${marker}`);
      expect(existsSync(marker)).toBe(false);
    });

    it('is removed with the root it made, even when the body throws, and the body only runs for a verified fixture', async () => {
      const source = repoWithOneCommit('source');
      const base = temp('base');
      let seen;
      await expect(
        withMutationFixture({ source: source.directory, revision: source.sha, scratchBase: base }, (fixture) => {
          seen = fixture.root;
          throw new Error('the body failed');
        })
      ).rejects.toThrow('the body failed');
      expect(seen.startsWith(join(base, FIXTURE_DIRECTORY_PREFIX))).toBe(true);
      expect(existsSync(seen)).toBe(false);

      let ran = false;
      await expect(
        withMutationFixture({ source: join(base, 'no-such-source'), revision: source.sha, scratchBase: base }, () => {
          ran = true;
        })
      ).rejects.toMatchObject({ code: 'clone-failed' });
      expect(ran).toBe(false);
      expect(readdirSync(base)).toEqual([]);
    });
  });

  describe('a setup that fails starts nothing that mutates and leaves the sentinel byte-identical', () => {
    it.each([
      ['a scratch base that does not exist', (base) => join(base, 'missing'), 'scratch-base'],
      [
        'a scratch base that is a file',
        (base) => {
          const file = join(base, 'file');
          writeFileSync(file, 'x');
          return file;
        },
        'scratch-base',
      ],
    ])('%s: refused before any child starts', (_label, makeBase, code) => {
      const source = repoWithOneCommit('source');
      const guard = sentinel('sentinel');
      const before = snapshot(guard);
      const probe = spy();

      const error = refusal(() =>
        prepareFixture({
          source: source.directory,
          revision: source.sha,
          scratchBase: makeBase(temp('base')),
          deps: probe.deps,
        })
      );

      expect(error.code).toBe(code);
      expect(probe.calls).toEqual([]);
      expect(snapshot(guard)).toEqual(before);
    });

    it('a scratch base inside a repository is refused, not used as a fallback', () => {
      const source = repoWithOneCommit('source');
      const guard = sentinel('sentinel');
      const before = snapshot(guard);
      const inside = join(guard, 'scratch');
      mkdirSync(inside);
      const probe = spy();

      const error = refusal(() =>
        prepareFixture({ source: source.directory, revision: source.sha, scratchBase: inside, deps: probe.deps })
      );

      expect(error.code).toBe('scratch-inside-repository');
      expect(probe.calls).toEqual([]);
      expect(readdirSync(inside)).toEqual([]);
      expect(snapshot(guard)).toEqual({ ...before });
    });

    it.each([
      ['a relative source', (source) => ({ source: 'relative/path', revision: source.sha })],
      ['a revision that is a ref name', (source) => ({ source: source.directory, revision: 'main' })],
      ['a revision that is an option', (source) => ({ source: source.directory, revision: '--upload-pack=touch x' })],
      ['an abbreviated revision', (source) => ({ source: source.directory, revision: source.sha.slice(0, 12) })],
    ])('%s is refused before any child starts', (_label, inputs) => {
      const source = repoWithOneCommit('source');
      const probe = spy();
      const base = temp('base');

      const error = refusal(() => prepareFixture({ ...inputs(source), scratchBase: base, deps: probe.deps }));

      expect(error.code).toBe('bad-input');
      expect(probe.calls).toEqual([]);
      expect(readdirSync(base)).toEqual([]);
    });

    it('a clone that fails removes the root it made and starts nothing after it', () => {
      const source = repoWithOneCommit('source');
      const base = temp('base');
      const probe = spy((command, args) =>
        args[0] === 'clone' ? { status: 128, stdout: '', stderr: 'fatal: boom' } : { status: 0, stdout: '', stderr: '' }
      );

      const error = refusal(() =>
        prepareFixture({ source: source.directory, revision: source.sha, scratchBase: base, deps: probe.deps })
      );

      expect(error.code).toBe('clone-failed');
      expect(probe.calls.map((call) => call.args[0])).toEqual(['clone']);
      expect(readdirSync(base)).toEqual([]);
    });

    it('a git that cannot start is a refusal, not a fallback to another directory', () => {
      const source = repoWithOneCommit('source');
      const base = temp('base');
      const probe = spy(() => ({ status: null, error: new Error('spawn git ENOENT'), stdout: '', stderr: '' }));

      const error = refusal(() =>
        prepareFixture({ source: source.directory, revision: source.sha, scratchBase: base, deps: probe.deps })
      );

      expect(error.code).toBe('clone-failed');
      expect(error.message).toContain('could not start');
      expect(probe.calls).toHaveLength(1);
      expect(readdirSync(base)).toEqual([]);
    });

    it('a commit the source does not have is refused after the clone and the root is removed', () => {
      const source = repoWithOneCommit('source');
      const base = temp('base');

      const error = refusal(() =>
        prepareFixture({ source: source.directory, revision: '0'.repeat(40), scratchBase: base })
      );

      expect(error.code).toBe('revision-missing');
      expect(readdirSync(base)).toEqual([]);
    });
  });

  describe('a fixture that is not isolated is refused, and nothing that mutates is started', () => {
    it('a linked worktree that shares the source metadata', () => {
      const source = repoWithOneCommit('source');
      const base = temp('base');
      const guard = sentinel('sentinel');
      const before = snapshot(guard);
      const root = realpathSync.native(mkdtempSync(join(base, FIXTURE_DIRECTORY_PREFIX)));
      gitIn(source.directory, 'worktree', 'add', '--detach', join(root, 'repo'));
      const probe = spy();
      const fixture = {
        root,
        scratchBase: realpathSync.native(base),
        repo: join(root, 'repo'),
        hooksDirectory: join(root, 'hooks'),
        productionCommonDirs: [],
        env: CLEAN,
        deps: probe.deps,
        starts: 0,
      };

      expect(refusal(() => verifyIsolation(fixture)).code).toBe('linked-worktree');
      expect(refusal(() => runInFixture(fixture, ['git', 'commit', '--allow-empty', '-m', 'x'])).code).toBe(
        'linked-worktree'
      );
      expect(probe.calls).toEqual([]);
      expect(fixture.starts).toBe(0);
      expect(gitIn(source.directory, 'rev-list', '--all', '--count')).toBe('1');
      expect(snapshot(guard)).toEqual(before);
    });

    it('a link out of the clone, in the work tree, in .git, or dangling', () => {
      const { fixture, guard, before } = healthy();
      const marker = join(guard, 'ESCAPED');

      for (const [place, target] of [
        [join(fixture.repo, 'escape'), guard],
        [join(fixture.repo, '.git', 'escape'), guard],
        [join(fixture.repo, 'dangling'), join(fixture.root, 'does-not-exist-anywhere')],
      ]) {
        symlinkSync(target, place, linkType);
        const error = refusal(() => verifyIsolation(fixture));
        expect(error.code).toBe('symlink-escape');
        const calls = fixture.starts;
        expect(
          refusal(() =>
            runInFixture(fixture, ['node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`])
          ).code
        ).toBe('symlink-escape');
        expect(fixture.starts).toBe(calls);
        rmSync(place, { force: true });
      }

      expect(existsSync(marker)).toBe(false);
      expect(snapshot(guard)).toEqual(before);
      // the same fixture is usable again once the links are gone: the refusal was about the links
      expect(verifyIsolation(fixture)).toEqual({ root: fixture.root, repo: fixture.repo });
    });

    it('a link inside the object store is found by the full check made at preparation, not by the quick per-start check', () => {
      const { fixture, guard } = healthy();
      symlinkSync(guard, join(fixture.repo, '.git', 'objects', 'escape'), linkType);

      expect(verifyIsolation(fixture)).toEqual({ root: fixture.root, repo: fixture.repo });
      expect(refusal(() => verifyIsolation(fixture, { full: true })).code).toBe('symlink-escape');
    });

    it('a sibling directory that merely shares the root name as a prefix is outside it', () => {
      expect(isInside('/scratch/mutation-fixture-a', '/scratch/mutation-fixture-a/repo')).toBe(true);
      expect(isInside('/scratch/mutation-fixture-a', '/scratch/mutation-fixture-a-evil/repo')).toBe(false);
      expect(isInside('/scratch/mutation-fixture-a', '/scratch/mutation-fixture-a')).toBe(false);
      expect(isInside('/scratch/mutation-fixture-a', '/scratch/mutation-fixture-a/../elsewhere')).toBe(false);

      const { fixture } = healthy();
      const evil = healthy().fixture;
      // the evil root is a different directory under the same base only by prefix in a real attack; here it is simply
      // another fixture's clone passed off as this fixture's repo
      const crafted = { ...fixture, repo: evil.repo };
      expect(refusal(() => verifyIsolation(crafted)).code).toBe('outside-root');
      const swapped = { ...fixture, root: evil.root };
      expect(['outside-root', 'repo-missing']).toContain(refusal(() => verifyIsolation(swapped)).code);
    });

    it('the production common directory itself, or a link to it', () => {
      const { fixture } = healthy();
      const own = join(fixture.repo, '.git');
      const alias = join(temp('alias'), 'prod-git');
      symlinkSync(own, alias, linkType);

      expect(refusal(() => verifyIsolation({ ...fixture, productionCommonDirs: [own] })).code).toBe(
        'production-identity'
      );
      expect(refusal(() => verifyIsolation({ ...fixture, productionCommonDirs: [alias] })).code).toBe(
        'production-identity'
      );
      // a production repository that is somewhere else does not matter
      expect(verifyIsolation({ ...fixture, productionCommonDirs: [join(sentinel('other'), '.git')] }).repo).toBe(
        fixture.repo
      );
    });

    it('a production directory that is the clone under another name, which only device and inode reveal', () => {
      const { fixture, guard } = healthy();
      const elsewhere = join(guard, '.git');
      const same = { dev: 7, ino: 42 };
      // a bind mount or a subst drive cannot be made here: the identity source is told they are one directory
      const deps = {
        ...fixture.deps,
        statSync: (path) => (path === elsewhere || path === join(fixture.repo, '.git') ? same : statSync(path)),
      };

      expect(refusal(() => verifyIsolation({ ...fixture, deps, productionCommonDirs: [elsewhere] })).code).toBe(
        'production-identity'
      );
      // different identities, same two paths: fine
      expect(verifyIsolation({ ...fixture, deps: fixture.deps, productionCommonDirs: [elsewhere] }).repo).toBe(
        fixture.repo
      );
    });

    it('a scratch root that sits inside the work tree of a production repository', () => {
      const { fixture, base } = healthy();
      // `.git` appears above the root only after the fixture exists, as a repository could be made around it
      mkdirSync(join(base, '.git'));

      expect(refusal(() => verifyIsolation({ ...fixture, productionCommonDirs: [join(base, '.git')] })).code).toBe(
        'production-identity'
      );
    });

    it('shared object alternates', () => {
      const { fixture, guard } = healthy();
      mkdirSync(join(fixture.repo, '.git', 'objects', 'info'), { recursive: true });
      writeFileSync(join(fixture.repo, '.git', 'objects', 'info', 'alternates'), `${join(guard, '.git', 'objects')}\n`);

      expect(refusal(() => verifyIsolation(fixture)).code).toBe('alternates');
      expect(refusal(() => runInFixture(fixture, ['git', 'status'])).code).toBe('alternates');
      expect(fixture.starts).toBe(0);
    });

    it('a clone whose .git was swapped for a pointer at another repository after it was verified', () => {
      const { fixture, guard, before, probe } = healthy();
      const startsBefore = probe.calls.length;
      renameSync(join(fixture.repo, '.git'), join(fixture.root, 'git-moved'));
      writeFileSync(join(fixture.repo, '.git'), `gitdir: ${join(guard, '.git')}\n`);

      const error = refusal(() =>
        runInFixture(fixture, [
          'git',
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@t',
          'commit',
          '--allow-empty',
          '-m',
          'x',
        ])
      );

      expect(error.code).toBe('linked-worktree');
      expect(fixture.starts).toBe(0);
      expect(mutatingStarts(probe.calls.slice(startsBefore))).toEqual([]);
      expect(snapshot(guard)).toEqual(before);
    });

    it.each([
      // empty, so only its being outside the root can condemn it
      [
        'hooks switched to an empty directory outside the root',
        (f) => gitIn(f.repo, 'config', 'core.hooksPath', temp('hooks')),
      ],
      [
        'hooks switched to a directory outside the root that is not empty',
        (f, guard) => gitIn(f.repo, 'config', 'core.hooksPath', guard),
      ],
      [
        'hooks switched to a directory that is not empty',
        (f) => {
          writeFileSync(join(f.hooksDirectory, 'pre-commit'), '#!/bin/sh\n');
        },
      ],
      ['hooks unset', (f) => gitIn(f.repo, 'config', '--unset', 'core.hooksPath')],
      ['a remote', (f, guard) => gitIn(f.repo, 'remote', 'add', 'origin', guard)],
    ])('%s', (_label, tamper) => {
      const { fixture, guard } = healthy();
      tamper(fixture, guard);
      const error = refusal(() => verifyIsolation(fixture));
      expect(['hooks-enabled', 'remote-present']).toContain(error.code);
      expect(refusal(() => runInFixture(fixture, ['git', 'status'])).code).toBe(error.code);
      expect(fixture.starts).toBe(0);
    });

    it.each([
      // Git's own answer about the top level is checked first, so this one is caught as routing, a step earlier.
      ['core.worktree', (guard) => guard, 'git-routing'],
      ['core.fsmonitor', () => 'touch FSMONITOR-RAN', 'config-routing'],
      ['core.sshCommand', () => 'touch SSH-RAN', 'config-routing'],
      ['alias.mutate', () => '!touch ALIAS-RAN', 'config-routing'],
      ['include.path', (guard) => join(guard, '.git', 'config'), 'config-routing'],
      ['filter.evil.clean', () => 'touch FILTER-RAN', 'config-routing'],
      ['credential.helper', () => '!touch CREDENTIAL-RAN', 'config-routing'],
    ])('a local config key that can start a program or reach outside: %s', (key, value, code) => {
      const { fixture, guard } = healthy();
      gitIn(fixture.repo, 'config', '--local', key, value(guard));

      expect(refusal(() => verifyIsolation(fixture)).code).toBe(code);
      expect(fixture.starts).toBe(0);
    });
  });

  describe('inherited Git routing cannot reach another repository', () => {
    it('a hostile caller environment is dropped: the clone is built and mutated, the sentinel never is', () => {
      const guard = sentinel('sentinel');
      const before = snapshot(guard);
      const { fixture } = healthy({
        environment: hostileGitEnvironment(guard),
        productionCommonDirs: [join(guard, '.git')],
      });

      const commit = runInFixture(fixture, [
        'git',
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        'commit',
        '--allow-empty',
        '-m',
        'in the clone',
      ]);
      const config = runInFixture(fixture, ['git', 'config', 'mutant.touched', 'yes']);

      expect([commit.status, config.status]).toEqual([0, 0]);
      expect(gitIn(fixture.repo, 'config', '--local', '--get', 'mutant.touched')).toBe('yes');
      expect(gitIn(fixture.repo, 'rev-list', '--count', 'HEAD')).toBe('2');
      expect(snapshot(guard)).toEqual(before);
    });

    it('the environment the child really runs with, not only the one recorded, has none of the process routing', () => {
      const guard = sentinel('sentinel');
      const kept = { ...process.env };
      Object.assign(process.env, {
        GIT_ALTERNATE_OBJECT_DIRECTORIES: join(guard, '.git', 'objects'),
        GIT_OBJECT_DIRECTORY: join(guard, '.git', 'objects'),
        GIT_NAMESPACE: 'elsewhere',
      });
      try {
        const { fixture } = healthy({ environment: undefined, productionCommonDirs: [join(guard, '.git')] });
        const printed = runInFixture(fixture, [
          'node',
          '-e',
          'process.stdout.write(JSON.stringify(Object.keys(process.env)))',
        ]);
        const keys = JSON.parse(printed.stdout);
        expect(keys.filter((key) => /^GIT_/i.test(key)).sort()).toEqual([
          'GIT_CONFIG_GLOBAL',
          'GIT_CONFIG_NOSYSTEM',
          'GIT_OPTIONAL_LOCKS',
          'GIT_TERMINAL_PROMPT',
        ]);
      } finally {
        for (const key of Object.keys(process.env)) if (!(key in kept)) delete process.env[key];
      }
    });

    it('is a real hazard: the same environment handed to git unscrubbed does change the sentinel', () => {
      // The control that makes the test above mean something: with the routing variables left in, a command meant for
      // "the clone" lands in the sentinel, so the byte comparison is able to fail.
      const guard = sentinel('control');
      const before = snapshot(guard);
      const elsewhere = temp('elsewhere');

      spawnSync('git', ['config', 'mutant.touched', 'yes'], {
        cwd: elsewhere,
        env: { ...hostileGitEnvironment(guard), GIT_CONFIG_PARAMETERS: '', GIT_CONFIG_COUNT: '0' },
        encoding: 'utf8',
      });

      expect(snapshot(guard)).not.toEqual(before);
    });

    it.each([
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_COMMON_DIR',
      'GIT_INDEX_FILE',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      'GIT_CONFIG_PARAMETERS',
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
      'GIT_CONFIG',
      'GIT_NAMESPACE',
      'GIT_SSH_COMMAND',
      'GIT_EXEC_PATH',
      'git_dir',
    ])('%s is not passed on, and the rest of the environment is', (name) => {
      const scrubbed = scrubbedGitEnvironment({ [name]: '/somewhere', PATH: '/bin', KEEP: 'yes' }, { home: '/h' });

      expect(
        Object.keys(scrubbed).filter(
          (key) => key.toLowerCase() === name.toLowerCase() && scrubbed[key] === '/somewhere'
        )
      ).toEqual([]);
      expect(scrubbed).toMatchObject({
        PATH: '/bin',
        KEEP: 'yes',
        HOME: '/h',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: devNull,
      });
    });
  });

  describe('every start is explicit', () => {
    it.each([
      ['a shell string', 'git status; touch x'],
      ['an empty argv', []],
      ['an argv with a non-string', ['git', 5]],
      ['an argv with an empty part', ['git', '']],
    ])('%s is refused', (_label, argv) => {
      const { fixture } = healthy();
      expect(refusal(() => runInFixture(fixture, argv)).code).toBe('bad-input');
      expect(fixture.starts).toBe(0);
    });

    it('a working directory that is relative, missing, the root, or outside the clone is refused', () => {
      const { fixture, guard } = healthy();
      for (const cwd of ['repo', '.', join(fixture.root, 'nowhere'), fixture.root, guard, join(fixture.repo, '..')]) {
        expect(refusal(() => runInFixture(fixture, ['git', 'status'], { cwd })).code).toBe('cwd-outside');
      }
      expect(fixture.starts).toBe(0);
      mkdirSync(join(fixture.repo, 'sub'));
      expect(
        runInFixture(fixture, ['git', 'rev-parse', '--show-toplevel'], { cwd: join(fixture.repo, 'sub') }).stdout.trim()
      ).toBe(fixture.repo);
    });
  });

  describe('disposal removes only what the fixture made', () => {
    it('a fixture root that is not a fixture root under its base is left alone', () => {
      const guard = sentinel('sentinel');
      const before = snapshot(guard);
      const base = temp('base');
      const strange = join(base, 'not-a-fixture');
      mkdirSync(strange);
      writeFileSync(join(strange, 'keep'), 'x');

      disposeFixture({ root: guard, scratchBase: base });
      disposeFixture({ root: strange, scratchBase: base });
      const lookalike = join(temp('other'), `${FIXTURE_DIRECTORY_PREFIX}x`);
      mkdirSync(lookalike);
      writeFileSync(join(lookalike, 'keep'), 'x');
      disposeFixture({ root: lookalike, scratchBase: base });

      expect(snapshot(guard)).toEqual(before);
      expect(existsSync(join(strange, 'keep'))).toBe(true);
      expect(existsSync(join(lookalike, 'keep'))).toBe(true);
    });

    it('removes its own root and nothing beside it', () => {
      const { fixture, base } = healthy();
      const sibling = join(base, 'sibling');
      mkdirSync(sibling);

      disposeFixture(fixture);

      expect(existsSync(fixture.root)).toBe(false);
      expect(existsSync(sibling)).toBe(true);
    });
  });
});
