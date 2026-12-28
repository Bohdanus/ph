// A refusal about the checkout's own identity marker stops registration (found in the review of PEWORK-1501).
//
// The saved-registration check looks at the saved Git directory and the identity marker inside it. When the saved Git
// directory is the caller's own (the normal case), a refusal caused by that marker (a link into a Windows mount, or a
// FIFO) must not be read as "only comparable as text": registration would then read the marker and write a new token
// through it.
//
// The helper is replaced by a stand-in that refuses exactly when asked about the caller's own Git directory, which is
// what the real check does for such a marker.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { assertNativeWslDesignation } from '../lib/wsl-task-fleet.mjs';
import { registerMainWorktree } from '../main-worktree-guard.mjs';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('../lib/wsl-task-fleet.mjs', () => ({
  assertNativeWslCheckout: vi.fn(),
  assertNativeWslDesignation: vi.fn(),
  assertNativeWslRoster: vi.fn(),
}));

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[name];

let root;
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wsl-marker-')));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe.skipIf(process.platform === 'win32')('the identity marker of the checkout being registered', () => {
  it('is left alone when the helper refuses it', () => {
    const repo = join(root, 'repo');
    execFileSync('git', ['init', '-b', 'main', repo], { env });
    const gitDir = realpathSync(join(repo, '.git'));
    // What the marker leads to stands for a file on a Windows mount.
    const target = join(root, 'target');
    writeFileSync(target, 'other\n');
    symlinkSync(target, join(gitDir, 'kilo-main-worktree-identity'));
    execFileSync('git', ['config', '--local', 'ph.mainWorktreePath', repo], { cwd: repo, env });
    execFileSync('git', ['config', '--local', 'ph.mainWorktreeGitDir', gitDir], { cwd: repo, env });
    execFileSync('git', ['config', '--local', 'ph.mainWorktreeIdentity', 'token'], { cwd: repo, env });
    vi.mocked(assertNativeWslDesignation).mockImplementation((path, savedGitDir) => {
      if (savedGitDir === gitDir) throw new Error('refused: the identity marker reaches a Windows mount');
    });

    registerMainWorktree(repo);

    expect(readFileSync(target, 'utf8')).toBe('other\n');
  });
});
