// A refusal about the checkout's own identity marker (a link into a Windows mount, or a FIFO) stops registration before
// the marker is read or written (PEWORK-1501). The helper is replaced by a stand-in that refuses exactly when asked about
// the caller's own Git directory, which is what the real check does for such a marker.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { assertNativeWslDesignation } from '../lib/wsl-task-fleet.mjs';
import { registerMainWorktree, resolveWorktree } from '../main-worktree-guard.mjs';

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

  const MARKER = 'kilo-main-worktree-identity';
  const gitIn = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  function checkout(name) {
    const repo = join(root, name);
    execFileSync('git', ['init', '-b', 'main', repo], { env });
    const gitDir = realpathSync(join(repo, '.git'));
    const config = () => readFileSync(join(gitDir, 'config'), 'utf8');
    return { repo, gitDir, marker: join(gitDir, MARKER), config };
  }
  const nativeHelper = () => vi.mocked(assertNativeWslDesignation).mockReset();

  it.each([
    [
      'link',
      (marker) => {
        writeFileSync(`${marker}.target`, 'other\n');
        symlinkSync(`${marker}.target`, marker);
      },
    ],
    ['pipe', (marker) => execFileSync('mkfifo', [marker])],
    ['directory', (marker) => mkdirSync(marker)],
    ['oversized-file', (marker) => writeFileSync(marker, 'x'.repeat(8193))],
  ])('refuses a registered checkout whose marker became a %s, writing nothing', (kind, plant) => {
    nativeHelper();
    const { repo, marker, config } = checkout(`refused-${kind}`);
    expect(registerMainWorktree(repo, { required: true })).toBe(true);
    rmSync(marker);
    plant(marker);
    const before = config();
    const planted = lstatSync(marker);

    expect(registerMainWorktree(repo)).toBe(false);
    expect(() => registerMainWorktree(repo, { required: true })).toThrow(
      `the identity marker is not a small regular file: ${marker}`
    );
    expect(config()).toBe(before);
    expect(lstatSync(marker).ino).toBe(planted.ino);
    // Only the link has a target, and nothing may have been written through it.
    const target = `${marker}.target`;
    expect(existsSync(target) ? readFileSync(target, 'utf8') : null).toBe(kind === 'link' ? 'other\n' : null);
  });

  // A linked worktree keeps its private Git directory when it moves, so only the marker can still say it is main.
  function movedDetachedMain(name) {
    const { repo } = checkout(name);
    gitIn(repo, '-c', 'user.name=t', '-c', 'user.email=t@t.test', 'commit', '--allow-empty', '-m', 'initial');
    gitIn(repo, 'checkout', '-b', 'other');
    const first = join(root, `${name}-linked`);
    gitIn(repo, 'worktree', 'add', first, 'main');
    expect(registerMainWorktree(first, { required: true })).toBe(true);
    const moved = join(root, `${name}-moved`);
    gitIn(first, 'checkout', '--detach');
    gitIn(repo, 'worktree', 'move', first, moved);
    const gitDir = gitIn(moved, 'rev-parse', '--absolute-git-dir');
    return { repo, moved, marker: join(gitDir, MARKER) };
  }
  const register = (path) => registerMainWorktree(path, { allowDetached: true });

  it('accepts a moved detached main by its marker, and not with another token', () => {
    nativeHelper();
    const { repo, moved, marker } = movedDetachedMain('moved');
    const token = readFileSync(marker, 'utf8');
    writeFileSync(marker, 'another-token\n');
    expect(register(moved)).toBe(false);
    writeFileSync(marker, token);
    expect(register(moved)).toBe(true);
    expect(gitIn(repo, 'config', '--local', 'ph.mainWorktreePath')).toBe(moved);
  });

  it('does not register through a linked marker, and the commit guard keeps protecting that checkout', () => {
    nativeHelper();
    const { repo, moved, marker } = movedDetachedMain('guarded');
    writeFileSync(`${marker}.target`, readFileSync(marker, 'utf8'));
    rmSync(marker);
    symlinkSync(`${marker}.target`, marker);
    const saved = gitIn(repo, 'config', '--local', 'ph.mainWorktreePath');
    expect(register(moved)).toBe(false);
    expect(gitIn(repo, 'config', '--local', 'ph.mainWorktreePath')).toBe(saved);
    expect(resolveWorktree(moved)).toMatchObject({ isDesignatedMainWorktree: true });
  });

  it('writes a missing marker, keeps an ordinary one, and accepts it detached', () => {
    nativeHelper();
    const { repo, gitDir, marker } = checkout('ordinary');
    expect(registerMainWorktree(repo, { required: true })).toBe(true);
    const token = readFileSync(marker, 'utf8');
    expect(token.trim()).toMatch(/^[0-9a-f-]{36}$/);
    gitIn(repo, '-c', 'user.name=t', '-c', 'user.email=t@t.test', 'commit', '--allow-empty', '-m', 'initial');
    gitIn(repo, 'checkout', '--detach');
    expect(registerMainWorktree(repo, { required: true, allowDetached: true })).toBe(true);
    expect(readFileSync(marker, 'utf8')).toBe(token);
    expect(readdirSync(gitDir).filter((entry) => entry.startsWith(MARKER))).toEqual([MARKER]);
  });

  it('rotates to this checkout when the saved one is gone', () => {
    nativeHelper();
    const { repo, gitDir, marker } = checkout('rotation');
    gitIn(repo, 'config', '--local', 'ph.mainWorktreeGitDir', join(root, 'gone', '.git'));
    gitIn(repo, 'config', '--local', 'ph.mainWorktreeIdentity', 'old-token');
    expect(registerMainWorktree(repo, { required: true })).toBe(true);
    expect(gitIn(repo, 'config', '--local', 'ph.mainWorktreeGitDir')).toBe(gitDir);
    expect(readFileSync(marker, 'utf8').trim()).toBe(gitIn(repo, 'config', '--local', 'ph.mainWorktreeIdentity'));
  });

  // The second look at the checkout's own Git directory is the one just before the write.
  function beforeTheWrite(gitDir, change) {
    let calls = 0;
    vi.mocked(assertNativeWslDesignation).mockImplementation((path, savedGitDir) => {
      if (savedGitDir === gitDir && path === null && ++calls === 2) change();
    });
    return () => calls;
  }

  it('replaces a link that appeared after the marker was read, without writing through it', () => {
    const { repo, gitDir, marker } = checkout('late-link');
    const victim = join(root, 'victim');
    writeFileSync(victim, 'other\n');
    const calls = beforeTheWrite(gitDir, () => symlinkSync(victim, marker));
    expect(registerMainWorktree(repo, { required: true })).toBe(true);
    expect(calls()).toBe(2);
    expect(readFileSync(victim, 'utf8')).toBe('other\n');
    expect(lstatSync(marker).isFile()).toBe(true);
  });

  it('writes nothing into a Git directory that was swapped between the checks and the write', () => {
    const { repo, gitDir, config } = checkout('swapped');
    const elsewhere = checkout('elsewhere');
    const before = config();
    const theirs = elsewhere.config();
    const calls = beforeTheWrite(gitDir, () => {
      renameSync(gitDir, join(repo, '.git-moved'));
      symlinkSync(elsewhere.gitDir, gitDir);
    });
    expect(() => registerMainWorktree(repo, { required: true })).toThrow(/replaced during registration/);
    expect(calls()).toBe(2);
    expect(existsSync(elsewhere.marker)).toBe(false);
    expect(readFileSync(join(repo, '.git-moved', 'config'), 'utf8')).toBe(before);
    // Git now reaches this one through the swapped path, so an early config write would land here.
    expect(elsewhere.config()).toBe(theirs);
  });
});
