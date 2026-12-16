import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { pinnedGit } from '../lib/pinned-git-transport.mjs';
import { runCli } from '../publication-push-check.mjs';

// Each case provisions disposable repositories and runs several real Git commands.
vi.setConfig({ testTimeout: 30_000 });

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'ph-pinned-test-'));
  roots.push(root);
  const cwd = path.join(root, 'work');
  const target = path.join(root, 'target.git');
  const other = path.join(root, 'other.git');
  const hooks = path.join(root, 'hooks');
  mkdirSync(cwd);
  mkdirSync(hooks);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(root, 'empty-config'),
    GIT_TERMINAL_PROMPT: '0',
  };
  writeFileSync(env.GIT_CONFIG_GLOBAL, '');
  function git(args, dir = cwd) {
    const result = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  }
  git(['init', '-q', '--bare', target], root);
  git(['init', '-q', '--bare', other], root);
  git(['init', '-q']);
  git(['config', 'user.name', 'Fixture']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'core.hooksPath', hooks]);
  git(['commit', '-q', '--allow-empty', '-m', 'candidate']);
  const sha = git(['rev-parse', 'HEAD']);
  return { root, cwd, target, other, hooks, env, git, sha };
}

describe('pinned Git transport', () => {
  it('ignores a rewrite added to the source after the endpoint was pinned and still runs its gate', () => {
    const { cwd, target, other, hooks, root, env, git, sha } = fixture();
    const receipt = path.join(root, 'hook-receipt');
    writeFileSync(
      path.join(hooks, 'pre-push'),
      `#!/bin/sh\nprintf '%s\\n' "$1" "$2" > "${receipt}.args"\ncat > "${receipt}"\ngit config "url.${other}.insteadOf" "${target}"\ngit config "url.${other}.pushInsteadOf" "${target}"\n`,
      { mode: 0o755 }
    );
    expect(git(['ls-remote', '--get-url', target])).toBe(target);
    pinnedGit(['push', target, `${sha}:refs/heads/main`], { cwd, env, hookRemote: 'origin' });
    expect(
      readFileSync(receipt + '.args', 'utf8')
        .trim()
        .split('\n')
    ).toEqual(['origin', target]);
    expect(git(['ls-remote', '--get-url', target])).toBe(other);
    expect(git(['--git-dir', target, 'rev-parse', 'main'])).toBe(sha);
    expect(() => git(['--git-dir', other, 'rev-parse', '--verify', 'main'])).toThrow();
    expect(readFileSync(receipt, 'utf8')).toContain(sha);
    expect(pinnedGit(['ls-remote', '--exit-code', target, 'refs/heads/main'], { cwd, env })).toContain(sha);
    const verdict = runCli(['mirror', target], {
      cwd,
      input: '',
      write: () => {},
      check: ({ gitResult }) => {
        const read = gitResult(['ls-remote', '--exit-code', '--', target, 'refs/heads/main']);
        return read.status === 0 && read.stdout.includes(sha)
          ? { kind: 'verified', sha }
          : { kind: 'refuse', reason: 'wrong endpoint' };
      },
    });
    expect(verdict).toBe(0);
  });

  it('ignores caller system and global Git rewrites in the isolated transport', () => {
    const { cwd, target, other, hooks, root, env, git, sha } = fixture();
    writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
    const systemConfig = path.join(root, 'system.gitconfig');
    const globalConfig = path.join(root, 'global.gitconfig');
    git(['config', '--file', systemConfig, `url.${other}.insteadOf`, target], root);
    git(['config', '--file', globalConfig, `url.${other}.pushInsteadOf`, target], root);
    const hostileEnv = {
      ...env,
      GIT_CONFIG_NOSYSTEM: '0',
      GIT_CONFIG_SYSTEM: systemConfig,
      GIT_CONFIG_GLOBAL: globalConfig,
    };

    pinnedGit(['push', target, `${sha}:refs/heads/main`], { cwd, env: hostileEnv });

    expect(git(['--git-dir', target, 'rev-parse', 'main'])).toBe(sha);
    expect(() => git(['--git-dir', other, 'rev-parse', '--verify', 'main'])).toThrow();
  });

  it.skipIf(process.platform === 'win32')('resolves a relative SSH command from the source checkout', () => {
    const { cwd, target, env, git, sha } = fixture();
    git(['push', target, `${sha}:refs/heads/main`]);
    writeFileSync(path.join(cwd, 'relative-ssh'), '#!/bin/sh\nfor arg do last="$arg"; done\nexec sh -c "$last"\n', {
      mode: 0o755,
    });
    git(['config', 'core.sshCommand', './relative-ssh']);
    expect(
      pinnedGit(['ls-remote', '--exit-code', `ssh://fixture${target}`, 'refs/heads/main'], {
        cwd,
        env: { ...env, GIT_SSH_VARIANT: 'ssh' },
      })
    ).toContain(sha);
  });

  it('fails closed when the original pre-push gate rejects or is missing', () => {
    const { cwd, target, hooks, env, git, sha } = fixture();
    expect(() => pinnedGit(['push', target, `${sha}:refs/heads/main`], { cwd, env })).toThrow();
    writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect(() => pinnedGit(['push', target, `${sha}:refs/heads/main`], { cwd, env })).toThrow();
    expect(() => git(['--git-dir', target, 'rev-parse', '--verify', 'main'])).toThrow();
  });

  it('passes the verified logical remote and pinned URL to the original gate', () => {
    const { cwd, target, other, hooks, root, env, git, sha } = fixture();
    const receipt = path.join(root, 'hook-arguments');
    git(['remote', 'add', 'origin', target]);
    writeFileSync(
      path.join(hooks, 'pre-push'),
      '#!/bin/sh\nprintf "%s\\n" "$@" > "' + receipt + '"\ncat > /dev/null\n',
      {
        mode: 0o755,
      }
    );
    expect(() =>
      pinnedGit(['push', other, sha + ':refs/heads/main'], { cwd, env, publicationRemote: 'origin' })
    ).toThrow('does not match');
    expect(() =>
      pinnedGit(['push', target, sha + ':refs/heads/main'], { cwd, env, publicationRemote: 'other' })
    ).toThrow('invalid publication remote');
    pinnedGit(['push', target, sha + ':refs/heads/main'], { cwd, env, publicationRemote: 'origin' });
    expect(readFileSync(receipt, 'utf8').trim().split('\n')).toEqual(['origin', target]);
    expect(git(['--git-dir', target, 'rev-parse', 'main'])).toBe(sha);
  });

  it('retains the Git exit status and porcelain output on transport failure', () => {
    const { cwd, target, env } = fixture();
    try {
      pinnedGit(['ls-remote', '--exit-code', target, 'refs/heads/missing'], { cwd, env });
      throw new Error('expected transport failure');
    } catch (error) {
      expect(error.gitStatus).toBe(2);
      expect(error.gitStdout).toBe('');
    }
  });

  it('imports a previously unknown fetched tip without changing source refs other than the requested ref', () => {
    const { cwd, target, root, env, git, sha } = fixture();
    git(['push', target, `${sha}:refs/heads/main`]);
    const separate = path.join(root, 'separate');
    git(['clone', '-q', '--branch', 'main', target, separate], root);
    git([
      '-C',
      separate,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'remote',
    ]);
    git(['-C', separate, 'push', '-q', 'origin', 'HEAD:refs/heads/main']);
    const remoteSha = git(['--git-dir', target, 'rev-parse', 'main']);
    const ref = 'refs/codex/publish-main/test/origin';
    pinnedGit(['fetch', '--no-tags', '--no-write-fetch-head', target, `refs/heads/main:${ref}`], { cwd, env });
    expect(git(['rev-parse', ref])).toBe(remoteSha);
    expect(git(['rev-parse', 'HEAD'])).toBe(sha);
  });
});
