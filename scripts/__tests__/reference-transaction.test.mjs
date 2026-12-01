import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const HOOKS_PATH = resolve(import.meta.dirname, '../../.husky');
const roots = [];

function git(root, args, extraEnv = {}) {
  return spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function gitOk(root, ...args) {
  const result = git(root, args);
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || 'git ' + args.join(' ') + ' failed').trim());
  }
  return result.stdout.trim();
}

function createRepo() {
  const root = mkdtempSync(join(tmpdir(), 'ph-reference-transaction-'));
  roots.push(root);
  gitOk(root, 'init', '--quiet', '--initial-branch=main');
  gitOk(root, 'config', 'user.name', 'Orchestration Test');
  gitOk(root, 'config', 'user.email', 'orchestration-test@example.invalid');
  writeFileSync(join(root, 'base.txt'), 'base\\n');
  gitOk(root, 'add', 'base.txt');
  gitOk(root, 'commit', '--quiet', '-m', 'base');
  const base = gitOk(root, 'rev-parse', 'refs/heads/main');

  gitOk(root, 'checkout', '--quiet', '-b', 'task/hook-test');
  writeFileSync(join(root, 'side.txt'), 'side\\n');
  gitOk(root, 'add', 'side.txt');
  gitOk(root, 'commit', '--quiet', '-m', 'side');
  const side = gitOk(root, 'rev-parse', 'refs/heads/task/hook-test');
  gitOk(root, 'checkout', '--quiet', 'main');
  gitOk(root, 'config', 'core.hooksPath', HOOKS_PATH);
  const commonDir = gitOk(root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return { root, commonDir, base, side };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('reference-transaction protection for main', () => {
  it('refuses direct and fast-forward updates while allowing merge abort no-op updates', () => {
    const repo = createRepo();
    const direct = git(repo.root, ['update-ref', 'refs/heads/main', repo.side, repo.base]);
    expect(direct.status).not.toBe(0);
    expect(direct.stderr).toContain('use npm run main:landing -- land');
    expect(gitOk(repo.root, 'rev-parse', 'refs/heads/main')).toBe(repo.base);

    const noOp = git(repo.root, ['update-ref', 'refs/heads/main', repo.base, repo.base]);
    expect(noOp.status).toBe(0);

    const fastForward = git(repo.root, ['merge', '--ff-only', 'task/hook-test']);
    expect(fastForward.status).not.toBe(0);
    expect(gitOk(repo.root, 'rev-parse', 'refs/heads/main')).toBe(repo.base);
  });

  it('refuses a no-ff merge commit but lets merge --abort clear Git operation state', () => {
    const repo = createRepo();
    const merge = git(repo.root, ['merge', '--no-ff', '--no-edit', 'task/hook-test']);
    expect(merge.status).not.toBe(0);
    const mergeHead = gitOk(repo.root, 'rev-parse', '--git-path', 'MERGE_HEAD');
    expect(existsSync(join(repo.root, mergeHead))).toBe(true);
    const abort = git(repo.root, ['merge', '--abort']);
    expect(abort.status).toBe(0);
    expect(gitOk(repo.root, 'rev-parse', 'refs/heads/main')).toBe(repo.base);
    expect(gitOk(repo.root, 'status', '--porcelain=v1')).toBe('');
    const autoMerge = gitOk(repo.root, 'rev-parse', '--git-path', 'AUTO_MERGE');
    expect(existsSync(join(repo.root, mergeHead))).toBe(false);
    expect(existsSync(join(repo.root, autoMerge))).toBe(false);
  });

  it('refuses a squash commit that bypasses commit hooks', () => {
    const repo = createRepo();
    const squash = git(repo.root, ['merge', '--squash', 'task/hook-test']);
    expect(squash.status).toBe(0);
    const commit = git(repo.root, ['commit', '--no-verify', '--quiet', '-m', 'squash']);
    expect(commit.status).not.toBe(0);
    expect(gitOk(repo.root, 'rev-parse', 'refs/heads/main')).toBe(repo.base);
    expect(git(repo.root, ['reset', '--hard', 'HEAD']).status).toBe(0);
    expect(gitOk(repo.root, 'status', '--porcelain=v1')).toBe('');
  });

  it('accepts only a matching one-shot landing token and expected new commit', () => {
    const repo = createRepo();
    const token = '0123456789abcdef0123456789abcdef';
    const tokenDir = join(repo.commonDir, 'ph-landing');
    mkdirSync(tokenDir, { recursive: true });
    writeFileSync(join(tokenDir, 'token'), JSON.stringify({ token, expectedOld: repo.base, expectedNew: repo.side }), {
      mode: 0o600,
    });

    const denied = git(repo.root, ['update-ref', 'refs/heads/main', repo.side, repo.base], {
      PH_LANDING_TOKEN: 'ffffffffffffffffffffffffffffffff',
    });
    expect(denied.status).not.toBe(0);
    expect(gitOk(repo.root, 'rev-parse', 'refs/heads/main')).toBe(repo.base);

    writeFileSync(join(tokenDir, 'token'), JSON.stringify({ token, expectedOld: repo.side, expectedNew: repo.side }), {
      mode: 0o600,
    });
    const wrongOld = git(repo.root, ['update-ref', 'refs/heads/main', repo.side, repo.base], {
      PH_LANDING_TOKEN: token,
    });
    expect(wrongOld.status).not.toBe(0);
    expect(gitOk(repo.root, 'rev-parse', 'refs/heads/main')).toBe(repo.base);

    writeFileSync(join(tokenDir, 'token'), JSON.stringify({ token, expectedOld: repo.base, expectedNew: repo.side }), {
      mode: 0o600,
    });
    const accepted = git(repo.root, ['update-ref', 'refs/heads/main', repo.side, repo.base], {
      PH_LANDING_TOKEN: token,
    });
    expect(accepted.status).toBe(0);
    expect(gitOk(repo.root, 'rev-parse', 'refs/heads/main')).toBe(repo.side);
  });

  it('logs the explicit operator override in the shared Git directory', () => {
    const repo = createRepo();
    const update = git(repo.root, ['update-ref', 'refs/heads/main', repo.side, repo.base], { ALLOW_MAIN_COMMIT: '1' });
    expect(update.status).toBe(0);
    expect(gitOk(repo.root, 'rev-parse', 'refs/heads/main')).toBe(repo.side);
    const log = readFileSync(join(repo.commonDir, 'ph-landing/overrides.log'), 'utf8');
    expect(log).toContain('old=' + repo.base);
    expect(log).toContain('new=' + repo.side);
  });
});
