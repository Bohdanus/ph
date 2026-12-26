import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  const exportBundle = (changes = {}, extraEnv = {}) =>
    exportRecoveryBundle({ ...inputs, ...changes }, { env: { ...env, ...extraEnv } });
  const importBundle = (bundle, changes = {}, extraEnv = {}) =>
    importRecoveryBundle({ ...inputs, bundle, ...changes }, { env: { ...env, ...extraEnv } });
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
  it('imports only the exact original feature into independent canonical clone while preserving broken old main', () => {
    const repo = fixture();
    const receipt = repo.exportBundle();
    expect(receipt).toMatchObject({
      branch,
      base: repo.inputs.base,
      candidate: repo.inputs.candidate,
      tree: repo.inputs.tree,
    });
    expect(existsSync(receipt.bundle)).toBe(true);
    const imported = repo.importBundle(receipt.bundle);
    expect(imported).toMatchObject({
      branch,
      base: repo.inputs.base,
      candidate: repo.inputs.candidate,
      tree: repo.inputs.tree,
    });
    expect(repo.git(repo.target, 'rev-parse', 'refs/heads/' + branch)).toBe(repo.inputs.candidate);
    expect(repo.git(repo.target, 'rev-parse', 'HEAD')).toBe(repo.inputs.base);
    expect(repo.git(repo.target, 'status', '--porcelain=v1')).toBe('');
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
});
