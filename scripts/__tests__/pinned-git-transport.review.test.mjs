import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { pinnedGit } from '../lib/pinned-git-transport.mjs';

// Each case provisions disposable repositories and runs several real Git commands against local bare repositories.
vi.setConfig({ testTimeout: 60_000 });

/**
 * PEWORK-410 review of the pinned transport: the refusals that need no repository at all, and the isolation facts the
 * original suite does not pin (environment, config keys, fetch ref names, the temporary directory). Everything runs against
 * local bare repositories in a temporary directory; no case contacts a network, and the SSH case uses stub programs.
 */

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'ph-pinned-review-'));
  roots.push(root);
  const cwd = path.join(root, 'work');
  const target = path.join(root, 'target.git');
  const other = path.join(root, 'other.git');
  const hooks = path.join(root, 'hooks');
  const scratch = path.join(root, 'scratch');
  for (const dir of [cwd, hooks, scratch]) mkdirSync(dir);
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
  writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
  return { root, cwd, target, other, hooks, scratch, env, git, sha };
}

describe('pinnedGit refuses before it runs any git', () => {
  // `cwd` does not exist: a refusal that had already started git would fail with ENOENT instead of the refusal.
  const none = { cwd: path.join(tmpdir(), 'ph-pinned-review-missing-dir'), env: { PATH: process.env.PATH } };

  it.each([['status'], ['commit'], ['config'], ['remote'], ['rev-parse'], ['clone']])(
    '%s is not a pinned operation',
    (command) => {
      expect(() => pinnedGit([command, 'x'], none)).toThrow('unsupported pinned Git operation');
    }
  );

  it('a hook remote must be origin or mirror', () => {
    expect(() => pinnedGit(['push', 'x'], { ...none, hookRemote: 'upstream' })).toThrow(
      'invalid publication hook remote'
    );
  });

  it('a hook remote and a publication remote must agree', () => {
    expect(() => pinnedGit(['push', 'x'], { ...none, publicationRemote: 'origin', hookRemote: 'mirror' })).toThrow(
      'conflicting publication remotes'
    );
  });

  it('limits strict transport to remote reads', () => {
    expect(() => pinnedGit(['fetch', 'x'], { ...none, strictRead: true })).toThrow(
      'strict pinned transport only supports ls-remote'
    );
  });

  it.each([
    ['a name that is not origin or mirror', ['push', 'x'], 'upstream'],
    ['an operation that is not a push', ['ls-remote', 'x'], 'origin'],
    ['a push that names no URL', ['push'], 'origin'],
  ])('a publication remote needs a push with a URL and a configured name: %s', (_label, args, remote) => {
    expect(() => pinnedGit(args, { ...none, publicationRemote: remote })).toThrow('invalid publication remote');
  });
});

// POSIX only: the caller-environment, rewrite-config and TMPDIR cases rely on how git and Node read TMPDIR, quoting and
// hook scripts on POSIX, and nothing here can prove them on a Windows runner.
describe.skipIf(process.platform === 'win32')('pinnedGit isolation', () => {
  it.skipIf(process.platform === 'win32')('turns redirects off for a strict read, whatever the source says', () => {
    const { root, cwd, env, git } = fixture();
    const seen = path.join(root, 'ssh-env');
    const ssh = path.join(root, 'record-ssh');
    writeFileSync(ssh, `#!/bin/sh\nenv > '${seen}'\nexit 1\n`, { mode: 0o700 });
    git(['config', 'core.sshCommand', `'${ssh}'`]);
    git(['config', 'http.followRedirects', 'true']);
    git(['config', 'http.https://example.invalid/.followRedirects', 'true']);
    const childEnv = (strictRead) => {
      const args = ['ls-remote', 'ssh://example.invalid/repo.git', 'refs/heads/main'];
      expect(() => pinnedGit(args, { cwd, env, strictRead })).toThrow();
      const vars = new Map(
        readFileSync(seen, 'utf8')
          .split('\n')
          .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
      );
      const redirects = [...vars]
        .filter(([name, value]) => name.startsWith('GIT_CONFIG_KEY_') && /followredirects$/i.test(value))
        .map(([name]) => vars.get(name.replace('KEY', 'VALUE')));
      return { redirects, protocols: vars.get('GIT_ALLOW_PROTOCOL') };
    };
    expect(childEnv(false).redirects).toEqual(['true', 'true']);
    expect(childEnv(false).protocols).toBeUndefined();
    expect(childEnv(true)).toEqual({ redirects: ['false'], protocols: 'https:ssh:file' });
  });

  it('ignores config injected through the caller environment (GIT_CONFIG_PARAMETERS), which would otherwise rewrite the URL', () => {
    const { cwd, target, other, env, git, sha } = fixture();
    git(['push', target, `${sha}:refs/heads/main`]);
    const hostile = { ...env, GIT_CONFIG_PARAMETERS: `'url.${other}.insteadOf'='${target}'` };
    // The hostile variable really does rewrite an ordinary git call ...
    expect(
      spawnSync('git', ['ls-remote', target, 'refs/heads/main'], { cwd, env: hostile, encoding: 'utf8' }).stdout
    ).toBe('');
    // ... and it does not reach the pinned one.
    expect(pinnedGit(['ls-remote', '--exit-code', target, 'refs/heads/main'], { cwd, env: hostile })).toContain(sha);
  });

  it('ignores URL rewrites in the source repository itself, for reads and for the push', () => {
    const { cwd, target, other, env, git, sha } = fixture();
    git(['push', target, `${sha}:refs/heads/main`]);
    git(['config', `url.${other}.insteadOf`, target]);
    git(['config', `url.${other}.pushInsteadOf`, target]);
    expect(spawnSync('git', ['ls-remote', target, 'refs/heads/main'], { cwd, env, encoding: 'utf8' }).stdout).toBe('');
    expect(pinnedGit(['ls-remote', '--exit-code', target, 'refs/heads/main'], { cwd, env })).toContain(sha);
    expect(
      pinnedGit(['ls-remote', '--exit-code', '--', target, 'refs/heads/main'], { cwd, env, strictRead: true })
    ).toBe(sha + '\trefs/heads/main');

    git(['commit', '-q', '--allow-empty', '-m', 'next']);
    const next = git(['rev-parse', 'HEAD']);
    pinnedGit(['push', target, `${next}:refs/heads/main`], { cwd, env, hookRemote: 'origin' });
    expect(git(['--git-dir', target, 'rev-parse', 'main'])).toBe(next);
    expect(() => git(['--git-dir', other, 'rev-parse', '--verify', 'main'])).toThrow();
  });

  it.skipIf(process.platform === 'win32')(
    'carries GIT_SSH_COMMAND (the keepalive) into the isolated transport, and not another ssh',
    () => {
      const { cwd, target, root, env, git, sha } = fixture();
      git(['push', target, `${sha}:refs/heads/main`]);
      const bin = path.join(root, 'bin');
      mkdirSync(bin);
      const receipt = path.join(root, 'ssh-receipt');
      // The command Git was told to run serves the request from the local bare repository ...
      const wanted = path.join(root, 'wanted-ssh');
      writeFileSync(
        wanted,
        `#!/bin/sh\necho wanted >> "${receipt}"\nfor arg do last="$arg"; done\nexec sh -c "$last"\n`,
        { mode: 0o755 }
      );
      // ... and a plain `ssh` earlier on PATH would fail it.
      writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\necho plain >> "${receipt}"\nexit 255\n`, { mode: 0o755 });
      chmodSync(path.join(bin, 'ssh'), 0o755);
      const out = pinnedGit(['ls-remote', '--exit-code', `ssh://fixture${target}`, 'refs/heads/main'], {
        cwd,
        env: { ...env, PATH: `${bin}${path.delimiter}${env.PATH}`, GIT_SSH_COMMAND: wanted, GIT_SSH_VARIANT: 'ssh' },
        strictRead: true,
      });
      expect(out).toContain(sha);
      expect(readFileSync(receipt, 'utf8').trim().split('\n')).toEqual(['wanted']);
    }
  );

  it('writes no source ref outside refs/codex/publish-main/ when asked to fetch into another name', () => {
    const { cwd, target, env, git, sha } = fixture();
    git(['push', target, `${sha}:refs/heads/main`]);
    expect(() =>
      pinnedGit(['fetch', '--no-tags', '--no-write-fetch-head', target, 'refs/heads/main:refs/heads/imported'], {
        cwd,
        env,
      })
    ).toThrow('invalid publication fetch ref');
    expect(() => git(['rev-parse', '--verify', 'refs/heads/imported'])).toThrow();
  });

  it('removes its temporary directory after a read, after a failed read and after a push', () => {
    const { cwd, target, scratch, env, git, sha } = fixture();
    const before = process.env.TMPDIR;
    process.env.TMPDIR = scratch;
    try {
      pinnedGit(['push', target, `${sha}:refs/heads/main`], { cwd, env, hookRemote: 'origin' });
      pinnedGit(['ls-remote', '--exit-code', target, 'refs/heads/main'], { cwd, env });
      expect(() => pinnedGit(['ls-remote', '--exit-code', target, 'refs/heads/missing'], { cwd, env })).toThrow();
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
    expect(git(['--git-dir', target, 'rev-parse', 'main'])).toBe(sha);
    expect(readdirSync(scratch)).toEqual([]);
    expect(existsSync(scratch)).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('the pre-push gate cannot be skipped by a pinned push', () => {
  // The ssh program is a stub that serves the request from the local bare repository and leaves a receipt, so a test can tell
  // whether git even connected to the remote.
  function sshFixture() {
    const f = fixture();
    const receipt = path.join(f.root, 'ssh-receipt');
    const stub = path.join(f.root, 'stub-ssh');
    writeFileSync(
      stub,
      `#!/bin/sh\necho connected >> "${receipt}"\nfor arg do last="$arg"; done\nexec sh -c "$last"\n`,
      { mode: 0o755 }
    );
    const url = `ssh://fixture${f.target}`;
    const env = { ...f.env, GIT_SSH_COMMAND: stub, GIT_SSH_VARIANT: 'ssh' };
    return {
      ...f,
      receipt,
      url,
      env,
      push: () => pinnedGit(['push', url, `${f.sha}:refs/heads/main`], { cwd: f.cwd, env, hookRemote: 'origin' }),
    };
  }
  const targetHasNoMain = ({ git, target }) =>
    expect(() => git(['--git-dir', target, 'rev-parse', '--verify', 'main'])).toThrow();

  it('a source repository without a pre-push hook refuses the push before it connects to the remote', () => {
    const f = sshFixture();
    rmSync(path.join(f.hooks, 'pre-push'));
    expect(f.push).toThrow(/pre-push/);
    expect(existsSync(f.receipt)).toBe(false);
    targetHasNoMain(f);
  });

  it('a pre-push hook that is not executable refuses the push before it connects to the remote', () => {
    const f = sshFixture();
    chmodSync(path.join(f.hooks, 'pre-push'), 0o644);
    expect(f.push).toThrow(/pre-push/);
    expect(existsSync(f.receipt)).toBe(false);
    targetHasNoMain(f);
  });

  it('control: with an executable hook the same push connects and goes through', () => {
    const f = sshFixture();
    f.push();
    expect(existsSync(f.receipt)).toBe(true);
    expect(f.git(['--git-dir', f.target, 'rev-parse', 'main'])).toBe(f.sha);
  });
});
