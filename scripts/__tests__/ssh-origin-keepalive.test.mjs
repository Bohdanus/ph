import { describe, expect, it } from 'vitest';

import {
  DEAD_PEER_SECONDS,
  KEEPALIVE_OPTIONS,
  isSshUrl,
  planKeepalive,
  resolveKeepalive,
  sanitizeFailure,
} from '../lib/ssh-origin-keepalive.mjs';
import { KEEPALIVE_SSH_COMMAND } from '../lib/ssh-keepalive.mjs';

/**
 * PEWORK-268 P0: per-invocation SSH keepalives for the origin transport of the protected publisher.
 * This file is the policy, without any git or ssh: which command line Git would run, and what is appended to it.
 */

const SCP = 'git@github.com:drguz69/lightshopy.com.git';
const KEEP = '-o ServerAliveInterval=15 -o ServerAliveCountMax=6';
const plan = (over = {}) =>
  planKeepalive({ url: SCP, env: {}, configuredSshCommand: null, configuredVariant: null, ...over });

describe('the policy', () => {
  it('is 15 s probes and 6 misses, so a dead peer is given up on after 105 s and a live idle one never is', () => {
    expect(KEEPALIVE_OPTIONS).toEqual({ ServerAliveInterval: 15, ServerAliveCountMax: 6 });
    expect(DEAD_PEER_SECONDS).toBe(15 * (6 + 1));
    expect(Object.isFrozen(KEEPALIVE_OPTIONS)).toBe(true);
  });
});

describe('isSshUrl', () => {
  it('is true for the URL shapes Git sends through ssh', () => {
    for (const url of [
      SCP,
      'github.com:o/r.git',
      'git@[2001:db8::1]:o/r.git',
      'ssh://git@github.com/o/r.git',
      'SSH://git@github.com:22/o/r.git',
      'git+ssh://git@github.com/o/r.git',
      'ssh+git://git@github.com/o/r.git',
      'git@fixture-origin:/tmp/a/origin.git',
      // a single-letter host WITH a user is a host, not a drive
      'git@c:repo.git',
    ]) {
      expect(isSshUrl(url), url).toBe(true);
    }
  });

  it('is false for https, git, file and local paths, including a Windows drive letter', () => {
    for (const url of [
      'https://github.com/o/r.git',
      'http://github.com/o/r.git',
      'git://github.com/o/r.git',
      'file:///tmp/r.git',
      '/tmp/r.git',
      './r.git',
      '../x:y/r.git',
      'C:/work/r.git',
      'C:\\work\\r.git',
      'c:r.git',
      'ext::ssh -o x host',
      'foo://git@github.com/o/r.git',
      '',
      undefined,
      null,
      42,
    ]) {
      expect(isSshUrl(url), String(url)).toBe(false);
    }
  });
});

describe('planKeepalive: what is appended, and to what', () => {
  it('uses plain ssh when nothing configures Git, and says so', () => {
    expect(plan()).toMatchObject({
      applied: true,
      source: 'default',
      added: ['ServerAliveInterval=15', 'ServerAliveCountMax=6'],
      env: { GIT_SSH_COMMAND: `ssh ${KEEP}` },
    });
  });

  it('keeps the configured command exactly as its prefix: binary, identity, proxy and host-key options survive', () => {
    const base =
      'ssh -i "/home/me/my keys/id" -F /etc/ssh/ph_config -o ProxyCommand="nc -X 5 %h %p" -o StrictHostKeyChecking=yes';
    const result = plan({ env: { GIT_SSH_COMMAND: base } });
    expect(result.source).toBe('GIT_SSH_COMMAND');
    expect(result.env.GIT_SSH_COMMAND).toBe(`${base} ${KEEP}`);
  });

  it('takes the same precedence Git does: GIT_SSH_COMMAND, then core.sshCommand, then (never) GIT_SSH', () => {
    expect(plan({ configuredSshCommand: 'ssh -i /k/core' }).env.GIT_SSH_COMMAND).toBe(`ssh -i /k/core ${KEEP}`);
    expect(plan({ configuredSshCommand: 'ssh -i /k/core' }).source).toBe('core.sshCommand');
    expect(
      plan({ env: { GIT_SSH_COMMAND: 'ssh -i /k/env' }, configuredSshCommand: 'ssh -i /k/core' }).env.GIT_SSH_COMMAND
    ).toBe(`ssh -i /k/env ${KEEP}`);
    expect(plan({ env: { GIT_SSH: '/opt/w/ssh' }, configuredSshCommand: 'ssh -i /k/core' }).source).toBe(
      'core.sshCommand'
    );
  });

  it('applies to a quoted Windows path, and to ssh.exe', () => {
    const base = '"C:\\Program Files\\Git\\usr\\bin\\ssh.exe" -i "C:\\Users\\me\\.ssh\\id"';
    expect(plan({ env: { GIT_SSH_COMMAND: base } }).env.GIT_SSH_COMMAND).toBe(`${base} ${KEEP}`);
    expect(plan({ env: { GIT_SSH_COMMAND: '/usr/bin/ssh' } }).applied).toBe(true);
    expect(plan({ env: { GIT_SSH_COMMAND: 'SSH.EXE -4' } }).applied).toBe(true);
  });

  it('ignores trailing whitespace on the base but does not rewrite anything before it', () => {
    const result = plan({ env: { GIT_SSH_COMMAND: 'ssh -4   \t ' } });
    expect(result.env.GIT_SSH_COMMAND).toBe(`ssh -4 ${KEEP}`);
  });

  it("composes with the gate install's repo-local keepalive command: nothing is added to it", () => {
    // scripts/lib/ssh-keepalive.mjs writes this as core.sshCommand when none is configured.
    expect(plan({ configuredSshCommand: KEEPALIVE_SSH_COMMAND })).toEqual({
      applied: false,
      code: 'already-configured',
      reason: expect.stringContaining('ServerAlive'),
    });
  });

  it('does not touch settings the command already carries, in any spelling ssh accepts', () => {
    for (const [base, added] of [
      ['ssh -o ServerAliveInterval=30', ['ServerAliveCountMax=6']],
      ['ssh -oServerAliveInterval=30', ['ServerAliveCountMax=6']],
      ['ssh -o serveraliveinterval=30', ['ServerAliveCountMax=6']],
      ['ssh -o "ServerAliveInterval 30"', ['ServerAliveCountMax=6']],
      ['ssh -o ServerAliveInterval=0', ['ServerAliveCountMax=6']],
      ['ssh -o ServerAliveCountMax=90', ['ServerAliveInterval=15']],
      ['ssh -oServerAliveCountMax=90', ['ServerAliveInterval=15']],
    ]) {
      const result = plan({ env: { GIT_SSH_COMMAND: base } });
      expect(result.added, base).toEqual(added);
      expect(result.env.GIT_SSH_COMMAND, base).toBe(`${base} ${added.map((o) => `-o ${o}`).join(' ')}`);
    }
  });

  it('adds nothing, and returns no env, when both settings are already there', () => {
    const base = 'ssh -o ServerAliveInterval=30 -o ServerAliveCountMax=90';
    expect(plan({ env: { GIT_SSH_COMMAND: base } })).toEqual({
      applied: false,
      code: 'already-configured',
      reason: expect.stringContaining('ServerAlive'),
    });
  });
});

describe('planKeepalive: when it leaves the transport alone, and why', () => {
  const untouched = (result, code) => {
    expect(result).toMatchObject({ applied: false, code });
    expect(result).not.toHaveProperty('env');
    expect(typeof result.reason).toBe('string');
  };

  it('does not touch a non-SSH URL, however the command is configured', () => {
    for (const url of ['https://github.com/o/r.git', '/tmp/r.git', 'file:///r.git', 'git://h/r.git']) {
      untouched(plan({ url, env: { GIT_SSH_COMMAND: 'ssh -4' } }), 'not-ssh-url');
    }
  });

  it('does not replace a GIT_SSH wrapper program: it takes no extra arguments we can know are supported', () => {
    untouched(plan({ env: { GIT_SSH: '/opt/corp/ssh-wrapper' } }), 'git-ssh-wrapper');
    untouched(plan({ env: { GIT_SSH: '/usr/bin/ssh' } }), 'git-ssh-wrapper');
    untouched(plan({ env: { GIT_SSH: '' } }), 'git-ssh-wrapper');
  });

  it('does not touch a command whose program is not OpenSSH ssh', () => {
    for (const base of [
      'plink -batch',
      'plink.exe',
      'tortoiseplink.exe -batch',
      '/opt/corp/ssh-with-proxy -i k',
      'my-ssh',
      'sshpass -p x ssh',
      'ssh2',
      '/usr/bin/ssh-wrapper.sh',
      'FOO=bar ssh',
      '"C:\\Program Files\\PuTTY\\plink.exe" -ssh',
    ]) {
      untouched(plan({ env: { GIT_SSH_COMMAND: base } }), 'not-openssh');
    }
  });

  it('does not touch a transport Git has been told is not the ssh variant', () => {
    for (const variant of ['putty', 'plink', 'tortoiseplink', 'simple', 'weird']) {
      untouched(plan({ configuredVariant: variant }), 'variant-not-ssh');
      untouched(plan({ env: { GIT_SSH_VARIANT: variant } }), 'variant-not-ssh');
    }
    expect(plan({ configuredVariant: 'ssh' }).applied).toBe(true);
    expect(plan({ configuredVariant: 'auto' }).applied).toBe(true);
    expect(plan({ env: { GIT_SSH_VARIANT: 'SSH' } }).applied).toBe(true);
    // The environment overrides the config, as in Git.
    untouched(plan({ configuredVariant: 'ssh', env: { GIT_SSH_VARIANT: 'putty' } }), 'variant-not-ssh');
    expect(plan({ configuredVariant: 'putty', env: { GIT_SSH_VARIANT: 'ssh' } }).applied).toBe(true);
  });

  it('does not append to a command a shell would not simply extend', () => {
    for (const base of [
      'ssh -4; echo hi',
      'ssh -4 && true',
      'ssh -4 || true',
      'ssh -4 | cat',
      'ssh -4 &',
      'ssh -4 > /tmp/log',
      'ssh -4 < /dev/null',
      'ssh -4 # no comment',
      '(ssh -4)',
      'ssh `id`',
      'ssh -4 \\',
      'ssh -4\nsh',
      'ssh -o "ProxyCommand=nc %h %p',
      "ssh -o 'ProxyCommand=nc %h %p",
    ]) {
      untouched(plan({ env: { GIT_SSH_COMMAND: base } }), 'unsafe-command');
    }
  });

  it('keeps shell metacharacters that sit inside quotes from counting', () => {
    const base = 'ssh -o "ProxyCommand=nc -X 5 %h %p ; true" -o \'ProxyJump=a|b\' -i "/p/#1"';
    expect(plan({ env: { GIT_SSH_COMMAND: base } }).env.GIT_SSH_COMMAND).toBe(`${base} ${KEEP}`);
  });

  it('does not touch an empty command: Git would run it as is', () => {
    untouched(plan({ env: { GIT_SSH_COMMAND: '' } }), 'ssh-command-empty');
    untouched(plan({ env: { GIT_SSH_COMMAND: '   ' } }), 'ssh-command-empty');
    untouched(plan({ configuredSshCommand: '' }), 'ssh-command-empty');
  });

  it('never changes what it was given', () => {
    const env = Object.freeze({ GIT_SSH_COMMAND: 'ssh -4', PATH: '/bin' });
    const result = plan({ env });
    expect(env).toEqual({ GIT_SSH_COMMAND: 'ssh -4', PATH: '/bin' });
    expect(result.env).toEqual({ GIT_SSH_COMMAND: `ssh -4 ${KEEP}` });
    expect(result.env).not.toBe(env);
  });
});

describe('resolveKeepalive: reads the facts Git itself would use', () => {
  const run = (answers, over = {}) => {
    const calls = [];
    const gitResult = (args, options) => {
      calls.push({ args, env: options.env, cwd: options.cwd });
      const key = args.join(' ');
      if (!(key in answers)) throw new Error(`unexpected git call: ${key}`);
      const value = answers[key];
      return typeof value === 'object' ? value : { status: 0, stdout: `${value}\n`, stderr: '' };
    };
    const result = resolveKeepalive({ remote: 'origin', operation: 'push', cwd: '/repo', env: {}, gitResult, ...over });
    return { result, calls };
  };
  const none = { status: 1, stdout: '', stderr: '' };

  it('asks for the push URL for a push and the fetch URL for a read, since the two can differ', () => {
    const push = run({
      'remote get-url --push origin': SCP,
      'config --get core.sshCommand': none,
      'config --get ssh.variant': none,
    });
    expect(push.calls[0].args).toEqual(['remote', 'get-url', '--push', 'origin']);
    expect(push.result.applied).toBe(true);
    const read = run({ 'remote get-url origin': 'https://github.com/o/r.git' }, { operation: 'fetch' });
    expect(read.calls[0].args).toEqual(['remote', 'get-url', 'origin']);
    expect(read.result).toMatchObject({ applied: false, code: 'not-ssh-url' });
  });

  it('reads core.sshCommand and ssh.variant from the repository, but not when the environment already decides', () => {
    const answers = {
      'remote get-url --push origin': SCP,
      'config --get core.sshCommand': 'ssh -i /k/core',
      'config --get ssh.variant': none,
    };
    expect(run(answers).result.env.GIT_SSH_COMMAND).toBe(`ssh -i /k/core ${KEEP}`);
    const fromEnv = run(
      { 'remote get-url --push origin': SCP, 'config --get ssh.variant': none },
      { env: { GIT_SSH_COMMAND: 'ssh -i /k/env' } }
    );
    expect(fromEnv.result.env.GIT_SSH_COMMAND).toBe(`ssh -i /k/env ${KEEP}`);
    expect(fromEnv.calls.map((c) => c.args.join(' '))).not.toContain('config --get core.sshCommand');
  });

  it('passes the given environment and directory to every git call', () => {
    const env = { GIT_CONFIG_GLOBAL: '/dev/null' };
    const { calls } = run(
      { 'remote get-url --push origin': SCP, 'config --get core.sshCommand': none, 'config --get ssh.variant': none },
      { env }
    );
    for (const call of calls) {
      expect(call.env).toBe(env);
      expect(call.cwd).toBe('/repo');
    }
  });

  it('decides on the SSH URL when a push has several push URLs, wherever it is listed', () => {
    for (const listing of [`https://example.invalid/r.git\n${SCP}`, `${SCP}\nhttps://example.invalid/r.git`]) {
      const { result } = run({
        'remote get-url --push origin': listing,
        'config --get core.sshCommand': none,
        'config --get ssh.variant': none,
      });
      expect(result.applied, listing).toBe(true);
    }
    const noneSsh = run({ 'remote get-url --push origin': 'https://a.invalid/r.git\n/tmp/r.git' });
    expect(noneSsh.result).toMatchObject({ applied: false, code: 'not-ssh-url' });
  });

  it('takes a configured ssh.variant into account', () => {
    const { result } = run({
      'remote get-url --push origin': SCP,
      'config --get core.sshCommand': none,
      'config --get ssh.variant': 'putty',
    });
    expect(result).toMatchObject({ applied: false, code: 'variant-not-ssh' });
  });

  it('is not applied, and does not throw, when the URL cannot be read or git fails', () => {
    expect(
      run({ 'remote get-url --push origin': { status: 2, stdout: '', stderr: 'fatal: No such remote' } }).result
    ).toMatchObject({
      applied: false,
      code: 'url-unresolved',
    });
    const boom = resolveKeepalive({
      remote: 'origin',
      operation: 'push',
      cwd: '/repo',
      env: {},
      gitResult: () => {
        throw new Error('spawn git ENOENT');
      },
    });
    expect(boom).toMatchObject({ applied: false, code: 'resolve-error', reason: expect.stringContaining('ENOENT') });
  });
});

describe('sanitizeFailure', () => {
  it('removes credentials from URLs and tokens from the text before it is recorded', () => {
    const raw = [
      "fatal: unable to access 'https://deploy:ghp_0123456789abcdefghijklmnopqrstuvwxyz12@github.com/o/r.git/': The requested URL returned error: 403",
      'remote: Invalid username or token. Authorization: Bearer abc.def.ghi',
      'ssh://git:s3cret@host:2222/o/r.git password=hunter2 token=xyz github_pat_11AAAAAA0abcdefghijklmnop_qrstuvwxyz0123456789',
    ].join('\n');
    const clean = sanitizeFailure(raw);
    for (const secret of ['ghp_0123', 'deploy:', 's3cret', 'abc.def.ghi', 'hunter2', 'token=xyz', 'github_pat_11']) {
      expect(clean, secret).not.toContain(secret);
    }
    expect(clean).toContain('github.com/o/r.git');
    expect(clean).toContain('host:2222/o/r.git');
    expect(clean).toContain('The requested URL returned error: 403');
  });

  it('removes an Authorization header of any scheme, and a bare Bearer value that has no header in front of it', () => {
    expect(sanitizeFailure('Authorization: Basic dXNlcjpwYXNzd29yZA== sent')).toBe('Authorization: [redacted] sent');
    expect(sanitizeFailure('remote said: Bearer abc.def.ghi is invalid')).toBe(
      'remote said: Bearer [redacted] is invalid'
    );
    expect(sanitizeFailure('authorization: token abc123')).toBe('authorization: [redacted]');
  });

  it('keeps the part that names the failure: ssh and git drop messages survive unchanged', () => {
    const raw =
      'Connection to github.com closed by remote host.\nsend-pack: unexpected disconnect while reading sideband packet\nfatal: the remote end hung up unexpectedly';
    expect(sanitizeFailure(raw)).toBe(
      'Connection to github.com closed by remote host. | send-pack: unexpected disconnect while reading sideband packet | fatal: the remote end hung up unexpectedly'
    );
  });

  it('strips terminal escapes, collapses blank lines, and bounds the length', () => {
    expect(sanitizeFailure('\u001b[31mfatal:\u001b[0m x\n\n\n  y  \r\n')).toBe('fatal: x | y');
    const long = sanitizeFailure('x'.repeat(5000));
    expect(long.length).toBeLessThanOrEqual(600);
    expect(long.endsWith('…')).toBe(true);
    expect(sanitizeFailure('a'.repeat(600))).toBe('a'.repeat(600));
  });

  it('accepts an Error, and tolerates nothing at all', () => {
    expect(sanitizeFailure(new Error('boom: https://u:p@h/r'))).toBe('boom: https://h/r');
    for (const value of [undefined, null, '', 0, {}]) expect(sanitizeFailure(value)).toBe('');
  });
});
