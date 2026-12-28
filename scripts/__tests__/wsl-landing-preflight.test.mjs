import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { assertNativeWslCheckout, assertNativeWslDesignation } from '../lib/wsl-task-fleet.mjs';
import { resolvePaths } from '../main-landing.mjs';
import { registerMainWorktree, resolveWorktree } from '../main-worktree-guard.mjs';

// What each check refuses is covered by wsl-checkout-preflight.test.mjs; these cases are about when it runs.
vi.mock('../lib/wsl-task-fleet.mjs', () => ({
  assertNativeWslCheckout: vi.fn(),
  assertNativeWslDesignation: vi.fn(),
  assertNativeWslRoster: vi.fn(),
}));
vi.setConfig({ testTimeout: 30_000 });

const refuse = () => {
  throw new Error('preflight-stop');
};
// The guard hands Git config paths on with forward slashes, on Windows too.
const slashed = (path) => path.replaceAll('\\', '/');

let root;
let repo;
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
const config = () => git('config', '--local', '--list');

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wsl-landing-')));
  repo = join(root, 'repo');
  execFileSync('git', ['init', '-b', 'main', repo], { env });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  vi.mocked(assertNativeWslCheckout).mockReset();
  vi.mocked(assertNativeWslDesignation).mockReset();
});

describe('registering the designated main worktree on WSL', () => {
  it('writes neither Git config nor the identity marker when the preflight refuses', () => {
    vi.mocked(assertNativeWslCheckout).mockImplementation(refuse);
    const before = config();

    expect(registerMainWorktree(repo)).toBe(false);
    expect(() => registerMainWorktree(repo, { required: true })).toThrow(/preflight-stop/);

    expect(assertNativeWslCheckout).toHaveBeenCalledWith(repo, { roster: false });
    expect(config()).toBe(before);
    expect(existsSync(join(repo, '.git', 'kilo-main-worktree-identity'))).toBe(false);
  });
});

describe('a saved registration that reaches Windows', () => {
  const saved = () => join(root, 'foreign');
  // On Windows the guard writes and reads the saved paths through `gitConfigPath`, which turns backslashes into forward
  // slashes, and passes them on in that form. The caller's own path keeps the form the test built it in, so both sides are
  // compared in the forward form (the same text on POSIX).
  const forward = (path) => path.replaceAll('\\', '/');

  it('is replaced by registration without being resolved', () => {
    git('config', '--local', 'ph.mainWorktreePath', saved());
    git('config', '--local', 'ph.mainWorktreeGitDir', join(saved(), '.git'));
    // Only the foreign saved values are refused: registration also checks the checkout's own Git directory.
    vi.mocked(assertNativeWslDesignation).mockImplementation((...paths) => {
      if (paths.some((path) => typeof path === 'string' && slashed(path).startsWith(slashed(saved())))) refuse();
    });

    expect(registerMainWorktree(repo, { required: true })).toBe(true);
    expect(assertNativeWslDesignation).toHaveBeenCalledWith(null, forward(join(saved(), '.git')));
    expect(forward(git('config', '--local', '--get', 'ph.mainWorktreePath'))).toBe(forward(repo));
  });

  it('is only compared as text by the commit guard, which still protects a match', () => {
    git('commit', '--allow-empty', '-m', 'initial');
    git('checkout', '--detach');
    git('config', '--local', 'ph.mainWorktreePath', repo);
    git('config', '--local', 'ph.mainWorktreeGitDir', join(saved(), '.git'));
    vi.mocked(assertNativeWslDesignation).mockImplementation(refuse);

    expect(resolveWorktree(repo)).toMatchObject({ isMainWorktree: false, isDesignatedMainWorktree: true });
    expect(assertNativeWslDesignation).toHaveBeenCalledWith(forward(repo), null);
    git('checkout', 'main');
  });
});

describe('resolving the designated main worktree on WSL', () => {
  it('checks the caller before its first Git call', () => {
    vi.mocked(assertNativeWslCheckout).mockImplementation(refuse);

    // Not a repository: without the preflight this would be Git's own complaint.
    expect(() => resolvePaths(root)).toThrow('preflight-stop');
    expect(assertNativeWslCheckout).toHaveBeenCalledWith(root, { roster: false });
  });

  it('checks the saved registration before probing the saved path', () => {
    const saved = join(root, 'gone');
    git('config', '--local', 'ph.mainWorktreePath', saved);
    git('config', '--local', 'ph.mainWorktreeGitDir', join(saved, '.git'));
    // Without the preflight a path that is gone reads as a registration that cannot be verified.
    expect(() => resolvePaths(repo)).toThrow(/cannot be verified/);

    vi.mocked(assertNativeWslDesignation).mockImplementation(refuse);
    expect(() => resolvePaths(repo)).toThrow('preflight-stop');
    expect(assertNativeWslDesignation).toHaveBeenLastCalledWith(saved, join(saved, '.git'));
  });
});

describe('the landing command on WSL', () => {
  // With no `git` on PATH, anything that reached the land lock would say so instead.
  const land = (preflight) => {
    const directory = join(root, `command-${preflight ? 'refused' : 'passed'}`);
    cpSync(join(import.meta.dirname, '..'), join(directory, 'scripts'), {
      recursive: true,
      filter: (source) => !source.includes('__tests__'),
    });
    writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
    const lib = join(directory, 'scripts', 'lib');
    cpSync(join(lib, 'wsl-task-fleet.mjs'), join(lib, 'wsl-real.mjs'));
    // An explicit export wins over the star, so only the preflight under test is replaced.
    writeFileSync(
      join(lib, 'wsl-task-fleet.mjs'),
      `export * from './wsl-real.mjs';\nexport function assertNativeWslCheckout() {${preflight}}\n`
    );
    const nothing = join(directory, 'no-bin');
    return spawnSync(process.execPath, [join(directory, 'scripts', 'main-landing.mjs'), 'status'], {
      cwd: directory,
      encoding: 'utf8',
      env: { ...env, PATH: nothing, Path: nothing },
    });
  };

  it('checks the siblings before orphan recovery adds a replacement worktree', () => {
    const source = readFileSync(join(import.meta.dirname, '..', 'main-landing.mjs'), 'utf8');
    const check = source.indexOf('assertNativeWslRoster(paths.commonDir);');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(source.indexOf("'worktree', 'add', '--force'"));
  });

  it('checks the checkout before taking the land lock', () => {
    const refused = land("throw new Error('preflight-stop')");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('main-landing: preflight-stop');
    expect(refused.stderr).not.toContain('[ph-land]');

    const passed = land('');
    expect(passed.status).not.toBe(0);
    expect(passed.stderr).not.toContain('preflight-stop');
  });
});
