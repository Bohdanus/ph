import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportRecoveryBundle, importRecoveryBundle } from '../recovery-bundle.mjs';

vi.setConfig({ testTimeout: 60_000 });
const roots = [];
const branch = 'task/local-reviewed';
const digest = (value) => createHash('sha256').update(value).digest('hex');

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ph-recovery-bundle-test-')));
  roots.push(root);
  const old = join(root, 'old');
  const source = join(root, 'source');
  const target = join(root, 'target');
  const origin = join(root, 'origin.git');
  const mirror = join(root, 'mirror.git');
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  const git = (cwd, ...args) =>
    execFileSync('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    }).trim();
  git(root, 'init', '-q', '--template=', '-b', 'main', old);
  git(old, 'config', 'user.name', 'Fixture');
  git(old, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(old, 'base.txt'), 'base\n');
  git(old, 'add', '.');
  git(old, 'commit', '-qm', 'base');
  const base = git(old, 'rev-parse', 'HEAD');
  for (const endpoint of [origin, mirror]) {
    git(root, 'init', '-q', '--bare', '--template=', endpoint);
    git(old, 'push', '-q', endpoint, 'main');
  }
  git(root, 'clone', '-q', '--no-local', '--single-branch', '--branch', 'main', '--template=', origin, target);
  git(target, 'remote', 'add', 'mirror', mirror);
  git(old, 'worktree', 'add', '-qb', branch, source);
  writeFileSync(join(source, 'feature.txt'), 'unpublished reviewed candidate\n');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'candidate');
  const candidate = git(source, 'rev-parse', 'HEAD');
  const tree = git(source, 'rev-parse', 'HEAD^{tree}');
  writeFileSync(join(old, 'base.txt'), 'staged\n');
  git(old, 'add', 'base.txt');
  writeFileSync(join(old, 'base.txt'), 'unstaged\n');
  writeFileSync(join(old, 'untracked.txt'), 'untracked\n');
  writeFileSync(join(old, '.git', 'MERGE_HEAD'), candidate + '\n');
  writeFileSync(join(old, '.git', 'refs', 'heads', 'main'), 'broken main ref\n');

  const snapshot = () => ({
    old: ['base.txt', 'untracked.txt', '.git/index', '.git/MERGE_HEAD', '.git/refs/heads/main'].map((path) =>
      readFileSync(join(old, path))
    ),
    source: git(source, 'rev-parse', 'HEAD'),
    origin: git(origin, 'show-ref'),
    mirror: git(mirror, 'show-ref'),
  });
  const before = snapshot();
  const inputs = {
    scratch: root,
    source,
    target,
    branch,
    candidate,
    base,
    tree,
    originDigest: digest(origin),
    mirrorDigest: digest(mirror),
  };
  const exportBundle = (changes = {}, extraEnv = {}, runtime = {}) =>
    exportRecoveryBundle({ ...inputs, ...changes }, { env: { ...env, ...extraEnv }, ...runtime });
  const importBundle = (bundle, changes = {}, extraEnv = {}, runtime = {}) =>
    importRecoveryBundle({ ...inputs, bundle, ...changes }, { env: { ...env, ...extraEnv }, ...runtime });
  const preserved = () => expect(snapshot()).toEqual(before);
  const targetUnchanged = () => {
    expect(git(target, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(target, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('refs/heads/main');
    expect(git(target, '--no-optional-locks', 'status', '--porcelain=v1')).toBe('');
    preserved();
  };
  return {
    root,
    old,
    source,
    target,
    origin,
    mirror,
    inputs,
    git,
    exportBundle,
    importBundle,
    preserved,
    targetUnchanged,
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('local-only reviewed candidate bundle recovery', () => {
  it('reports the created branch even when verifier cleanup fails after commit', () => {
    const repo = fixture();
    const { bundle } = repo.exportBundle();
    const fault = Object.assign(new Error('verifier busy'), { code: 'EBUSY' });
    let verifier;
    const imported = repo.importBundle(
      bundle,
      {},
      {},
      {
        removeVerifier(path) {
          verifier = path;
          throw fault;
        },
      }
    );
    expect(imported).toMatchObject({
      target: repo.target,
      branch,
      base: repo.inputs.base,
      candidate: repo.inputs.candidate,
      tree: repo.inputs.tree,
      cleanupPending: { path: verifier, message: 'Verifier cleanup failed' },
    });
    expect(verifier).toBeTruthy();
    expect(existsSync(verifier)).toBe(true);
    expect(repo.git(repo.target, 'rev-parse', 'refs/heads/' + branch)).toBe(repo.inputs.candidate);
    expect(repo.git(repo.target, 'rev-parse', 'HEAD')).toBe(repo.inputs.base);
    repo.preserved();
  });

  it('reports an unknown branch outcome if update-ref completes but its result is lost', () => {
    const repo = fixture();
    const { bundle } = repo.exportBundle();
    const run = (command, args, options) => {
      const actual = spawnSync(command, args, options);
      if (args.includes('update-ref') && options.cwd === repo.target && actual.status === 0) {
        return { ...actual, status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) };
      }
      return actual;
    };
    expect(() => repo.importBundle(bundle, {}, {}, { run })).toThrow(/outcome unknown.*inspect/i);
    expect(repo.git(repo.target, 'rev-parse', 'refs/heads/' + branch)).toBe(repo.inputs.candidate);
    expect(repo.git(repo.target, 'rev-parse', 'HEAD')).toBe(repo.inputs.base);
    repo.preserved();
  });

  it('imports only the exact original feature into independent canonical clone while preserving broken old main', () => {
    const repo = fixture();
    const runtime = { wslOptions: { wsl: true, mountInfo: '1 0 0:1 / /mnt/c rw - drvfs C: rw' } };
    const receipt = repo.exportBundle({}, {}, runtime);
    expect(receipt).toMatchObject({
      branch,
      base: repo.inputs.base,
      candidate: repo.inputs.candidate,
      tree: repo.inputs.tree,
    });
    expect(existsSync(receipt.bundle)).toBe(true);
    const imported = repo.importBundle(receipt.bundle, {}, {}, runtime);
    expect(imported).toMatchObject({
      branch,
      base: repo.inputs.base,
      candidate: repo.inputs.candidate,
      tree: repo.inputs.tree,
    });
    expect(repo.git(repo.target, 'rev-parse', 'refs/heads/' + branch)).toBe(repo.inputs.candidate);
    expect(repo.git(repo.target, 'rev-parse', 'HEAD')).toBe(repo.inputs.base);
    expect(repo.git(repo.target, 'status', '--porcelain=v1')).toBe('');
    expect(existsSync(join(repo.target, '.git', 'FETCH_HEAD'))).toBe(false);
    repo.preserved();
    // Never re-use or overwrite an already imported branch.
    expect(() => repo.importBundle(receipt.bundle)).toThrow(/fresh independent/);
  });

  it('refuses wrong pins, branch, endpoint, inherited routing and source scratch inside old clone', () => {
    const repo = fixture();
    for (const changes of [
      { candidate: 'd'.repeat(40) },
      { tree: 'd'.repeat(40) },
      { base: 'd'.repeat(40) },
      { branch: 'main' },
      { scratch: repo.old },
    ]) {
      expect(() => repo.exportBundle(changes)).toThrow();
    }
    expect(() => repo.exportBundle({}, { GIT_DIR: join(repo.old, '.git') })).toThrow(/clean Git routing/);
    const { bundle } = repo.exportBundle();
    for (const changes of [
      { candidate: 'd'.repeat(40) },
      { tree: 'd'.repeat(40) },
      { base: 'd'.repeat(40) },
      { branch: 'task/wrong' },
      { originDigest: 'd'.repeat(64) },
    ]) {
      expect(() => repo.importBundle(bundle, changes)).toThrow();
      repo.targetUnchanged();
    }
    expect(() => repo.importBundle(bundle, {}, { GIT_OBJECT_DIRECTORY: join(repo.old, '.git', 'objects') })).toThrow(
      /clean Git routing/
    );
    repo.targetUnchanged();
  });

  it('rejects incremental, extra-ref and truncated bundles before creating a target branch', () => {
    const repo = fixture();
    const incremental = join(repo.root, 'incremental.bundle');
    repo.git(repo.source, 'bundle', 'create', incremental, repo.inputs.base + '..refs/heads/' + branch);
    expect(() => repo.importBundle(incremental)).toThrow(/self-contained bundle verification/);
    repo.targetUnchanged();
    const multiple = join(repo.root, 'multiple.bundle');
    repo.git(repo.source, 'branch', 'task/another', repo.inputs.candidate);
    repo.git(repo.source, 'bundle', 'create', multiple, 'refs/heads/' + branch, 'refs/heads/task/another');
    expect(() => repo.importBundle(multiple)).toThrow(/exactly the reviewed candidate ref/);
    repo.targetUnchanged();
    const { bundle } = repo.exportBundle();
    const truncated = join(repo.root, 'truncated.bundle');
    const bytes = readFileSync(bundle);
    writeFileSync(truncated, bytes.subarray(0, bytes.length - 20));
    expect(() => repo.importBundle(truncated)).toThrow();
    repo.targetUnchanged();
  });

  it('distinguishes a different endpoint whose path ends with a space', () => {
    const repo = fixture();
    const { bundle } = repo.exportBundle();
    const alternate = repo.origin + ' ';
    repo.git(repo.root, 'clone', '-q', '--bare', '--no-local', '--template=', repo.origin, alternate);
    repo.git(repo.target, 'remote', 'set-url', 'origin', alternate);
    expect(repo.git(alternate, 'rev-parse', 'refs/heads/main')).toBe(repo.inputs.base);
    expect(() => repo.importBundle(bundle)).toThrow(/approved origin endpoint changed/);
    repo.targetUnchanged();
  });

  it('refuses a shallow source and a fresh target with a pending Git operation', () => {
    const repo = fixture();
    const shallow = join(repo.root, 'shallow');
    repo.git(
      repo.root,
      'clone',
      '-q',
      '--no-local',
      '--depth=1',
      '--branch',
      'main',
      '--template=',
      repo.origin,
      shallow
    );
    repo.git(shallow, 'switch', '-qc', branch);
    const candidate = repo.git(shallow, 'rev-parse', 'HEAD');
    const tree = repo.git(shallow, 'rev-parse', 'HEAD^{tree}');
    expect(() => repo.exportBundle({ source: shallow, candidate, tree })).toThrow(/complete history/);
    const { bundle } = repo.exportBundle();
    writeFileSync(join(repo.target, '.git', 'MERGE_HEAD'), repo.inputs.base + '\n');
    expect(() => repo.importBundle(bundle)).toThrow(/fresh independent/);
    expect(repo.git(repo.target, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('refs/heads/main');
    repo.preserved();
  });

  it('refuses a source whose reviewed tree object is physically missing', () => {
    const repo = fixture();
    const tree = repo.inputs.tree;
    rmSync(join(repo.old, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
    expect(() => repo.exportBundle()).toThrow();
    repo.targetUnchanged();
  });

  it('refuses foreign lexical paths and symlink aliases for all recovery inputs before entering the mount', () => {
    const repo = fixture();
    const { bundle } = repo.exportBundle();
    const alias = join(repo.root, 'foreign-alias');
    const foreign = '/mnt/c/private/recovery';
    const probe = vi.fn((path) => {
      expect(path).not.toMatch(/^\/mnt\/c(?:\/|$)/);
      return path === alias ? { isSymbolicLink: () => true } : lstatSync(path);
    });
    const run = vi.fn();
    const wslOptions = {
      wsl: true,
      mountInfo: '1 0 0:1 / /mnt/c rw - drvfs C: rw',
      io: { lstatSync: probe, readlinkSync: (path) => (path === alias ? foreign : readlinkSync(path)) },
    };
    for (const path of [foreign, alias]) {
      for (const key of ['scratch', 'source']) {
        expect(() => repo.exportBundle({ [key]: path }, {}, { wslOptions, run })).toThrow(/Windows-mounted/);
      }
      for (const key of ['scratch', 'target', 'bundle']) {
        expect(() => repo.importBundle(bundle, { [key]: path }, {}, { wslOptions, run })).toThrow(/Windows-mounted/);
      }
    }
    expect(run).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledWith(alias);
    repo.targetUnchanged();
  });

  it.each(['branch', 'dirty', 'operation', 'endpoint'])(
    'rechecks the target after verification for %s changes',
    (change) => {
      const repo = fixture();
      const { bundle } = repo.exportBundle();
      const ref = 'refs/heads/' + branch;
      const run = (command, args, options) => {
        const result = spawnSync(command, args, options);
        if (args.includes('fsck') && result.status === 0) {
          if (change === 'branch') repo.git(repo.target, 'branch', branch, repo.inputs.base);
          if (change === 'dirty') writeFileSync(join(repo.target, 'base.txt'), 'intervening edit\n');
          if (change === 'operation') writeFileSync(join(repo.target, '.git', 'MERGE_HEAD'), repo.inputs.base + '\n');
          if (change === 'endpoint') repo.git(repo.target, 'remote', 'set-url', 'mirror', repo.origin);
        }
        return result;
      };
      expect(() => repo.importBundle(bundle, {}, {}, { run })).toThrow(
        /fresh independent|approved mirror endpoint changed/
      );
      if (change === 'branch') expect(repo.git(repo.target, 'rev-parse', ref)).toBe(repo.inputs.base);
      else expect(repo.git(repo.target, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('refs/heads/main');
      if (change === 'dirty') expect(readFileSync(join(repo.target, 'base.txt'), 'utf8')).toBe('intervening edit\n');
      if (change === 'operation')
        expect(readFileSync(join(repo.target, '.git', 'MERGE_HEAD'), 'utf8')).toBe(repo.inputs.base + '\n');
      repo.preserved();
    }
  );

  it.each(['branch', 'symbolic branch', 'tracked base'])(
    'atomically refuses a changed %s after the final recheck',
    (change) => {
      const repo = fixture();
      const { bundle } = repo.exportBundle();
      const ref = 'refs/heads/' + branch;
      const run = (command, args, options) => {
        if (args.includes('update-ref') && options.cwd === repo.target) {
          if (change === 'branch') repo.git(repo.target, 'branch', branch, repo.inputs.base);
          if (change === 'symbolic branch') repo.git(repo.target, 'symbolic-ref', ref, 'refs/heads/missing');
          if (change === 'tracked base')
            repo.git(repo.target, 'update-ref', 'refs/remotes/origin/main', repo.inputs.candidate);
        }
        return spawnSync(command, args, options);
      };
      expect(() => repo.importBundle(bundle, {}, {}, { run })).toThrow(/create absent reviewed branch/);
      if (change === 'branch') expect(repo.git(repo.target, 'rev-parse', ref)).toBe(repo.inputs.base);
      if (change === 'symbolic branch') expect(repo.git(repo.target, 'symbolic-ref', ref)).toBe('refs/heads/missing');
      if (change === 'tracked base') {
        expect(repo.git(repo.target, 'rev-parse', 'refs/remotes/origin/main')).toBe(repo.inputs.candidate);
        expect(repo.git(repo.target, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('refs/heads/main');
      }
      expect(repo.git(repo.target, 'rev-parse', 'HEAD')).toBe(repo.inputs.base);
      expect(existsSync(join(repo.target, '.git', 'FETCH_HEAD'))).toBe(false);
      repo.preserved();
    }
  );
});
