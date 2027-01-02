import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import { prepareRecoveryClone } from '../lib/landing/recovery-clone.mjs';

vi.setConfig({ testTimeout: 30_000 });

const roots = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'ph-recovery-clone-'));
  roots.push(root);
  const source = path.join(root, 'author');
  const origin = path.join(root, 'canonical.git');
  const mirror = path.join(root, 'mirror with spaces.git');
  const target = path.join(root, 'recovery');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: path.join(root, 'unused-global-config'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (cwd, ...args) => {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr || String(result.error));
    return result.stdout.trim();
  };

  git(root, 'init', '-q', '--template=', '-b', 'main', source);
  git(source, 'config', 'user.name', 'Fixture');
  git(source, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(path.join(source, 'photo.txt'), 'canonical main');
  git(source, 'add', 'photo.txt');
  git(source, 'commit', '-qm', 'main');
  const base = git(source, 'rev-parse', 'HEAD');
  for (const endpoint of [origin, mirror]) {
    git(root, 'init', '-q', '--template=', '--bare', endpoint);
    git(source, 'push', '-q', endpoint, 'main');
  }

  const branch = 'task/reviewed';
  git(source, 'checkout', '-qb', branch);
  writeFileSync(path.join(source, 'photo.txt'), 'reviewed candidate');
  git(source, 'commit', '-qam', 'candidate');
  const candidate = git(source, 'rev-parse', 'HEAD');
  const tree = git(source, 'rev-parse', 'HEAD^{tree}');
  git(source, 'push', '-q', mirror, branch);
  const pins = { origin, mirror, candidateRemote: 'mirror', branch, candidate, tree, base, target };
  return { root, git, source, pins };
}

it('imports only the reviewed branch from an approved remote and checks out canonical main independently', () => {
  const { root, git, source, pins } = fixture();
  const old = path.join(root, 'missing-old-clone');
  vi.stubEnv('GIT_DIR', path.join(old, '.git'));
  vi.stubEnv('GIT_COMMON_DIR', path.join(old, '.git'));
  vi.stubEnv('GIT_ALTERNATE_OBJECT_DIRECTORIES', path.join(old, 'objects'));
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', 'core.hooksPath');
  vi.stubEnv('GIT_CONFIG_VALUE_0', old);

  const receipt = prepareRecoveryClone(pins);
  expect(receipt).toMatchObject({
    branch: pins.branch,
    base: pins.base,
    candidate: pins.candidate,
    tree: pins.tree,
    candidateRemote: 'mirror',
    endpointDigests: {
      origin: expect.stringMatching(/^[a-f0-9]{64}$/),
      mirror: expect.stringMatching(/^[a-f0-9]{64}$/),
    },
  });
  const { path: clone, gitDir } = receipt;
  expect(git(clone, 'rev-parse', 'HEAD')).toBe(pins.base);
  expect(git(clone, 'rev-parse', `refs/heads/${pins.branch}`)).toBe(pins.candidate);
  expect(git(clone, 'status', '--porcelain')).toBe('');
  expect(readFileSync(path.join(clone, 'photo.txt'), 'utf8')).toBe('canonical main');
  expect(existsSync(path.join(gitDir, 'objects', 'info', 'alternates'))).toBe(false);
  expect(JSON.stringify(receipt)).not.toContain(pins.origin);
  expect(JSON.stringify(receipt)).not.toContain(pins.mirror);
  expect(git(pins.origin, 'rev-parse', 'refs/heads/main')).toBe(pins.base);
  expect(git(pins.mirror, 'rev-parse', 'refs/heads/main')).toBe(pins.base);
  expect(git(source, 'rev-parse', 'HEAD')).toBe(pins.candidate);
  expect(git(source, 'status', '--porcelain')).toBe('');
  expect(existsSync(old)).toBe(false);
});

it.each([
  [{ candidate: '1'.repeat(40) }, /differs from the reviewed commit/],
  [{ tree: '2'.repeat(40) }, /differs from the reviewed tree/],
  [{ base: '3'.repeat(40) }, /canonical main differs/],
  [{ branch: 'task/missing' }, /candidate fetch failed/],
])('refuses incorrect review input %j', (overrides, error) => {
  const { git, pins } = fixture();
  expect(() => prepareRecoveryClone({ ...pins, ...overrides })).toThrow(error);
  expect(git(pins.origin, 'rev-parse', 'refs/heads/main')).toBe(pins.base);
  expect(git(pins.mirror, 'rev-parse', 'refs/heads/main')).toBe(pins.base);
});

it('refuses a correctly pinned candidate without reviewed base ancestry', () => {
  const { git, source, pins } = fixture();
  const candidate = git(source, 'commit-tree', pins.tree, '-m', 'unrelated candidate');
  git(source, 'push', '-q', pins.mirror, `${candidate}:refs/heads/task/unrelated`);
  expect(() => prepareRecoveryClone({ ...pins, candidate, branch: 'task/unrelated' })).toThrow(/base ancestry failed/);
});

it('refuses a preexisting checkout and a branch or endpoint outside the preparation contract', () => {
  const { git, source, pins } = fixture();
  expect(() => prepareRecoveryClone({ ...pins, target: source })).toThrow();
  expect(() => prepareRecoveryClone({ ...pins, branch: 'main' })).toThrow(/non-main/);
  expect(() => prepareRecoveryClone({ ...pins, origin: 'ext::unexpected' })).toThrow(/approved Git endpoints/);
  expect(git(source, 'rev-parse', 'HEAD')).toBe(pins.candidate);
  expect(existsSync(pins.target)).toBe(false);
});
