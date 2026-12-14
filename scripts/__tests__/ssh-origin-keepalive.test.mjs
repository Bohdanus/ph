import { describe, expect, it } from 'vitest';

import {
  DEAD_PEER_SECONDS,
  KEEPALIVE_OPTIONS,
  destinationArgs,
  isSshUrl,
  parseEffectiveKeepalive,
  planKeepalive,
  resolveKeepalive,
  sanitizeFailure,
  verifyEffectiveKeepalive,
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
      'git+ssh://git@github.com/o/r.git',
      'ssh+git://git@github.com/o/r.git',
      'git@fixture-origin:/tmp/a/origin.git',
      // a single-letter host WITH a user is a host, not a drive
      'git@c:repo.git',
    ]) {
      expect(isSshUrl(url, { platform: 'linux' }), url).toBe(true);
    }
  });

  it('follows Git, which only reads a drive letter as a local path on Windows (probed with git ls-remote, git 2.50)', () => {
    const drive = ['c:r.git', 'C:/work/r.git', 'C:\\work\\r.git', 'h:/abs', 'x:y/z', 'a:b', 'C:'];
    for (const url of drive) {
      expect(isSshUrl(url, { platform: 'darwin' }), `darwin ${url}`).toBe(true);
      expect(isSshUrl(url, { platform: 'linux' }), `linux ${url}`).toBe(true);
      expect(isSshUrl(url, { platform: 'win32' }), `win32 ${url}`).toBe(false);
    }
    // a user in front makes it a host everywhere
    expect(isSshUrl('u@c:repo.git', { platform: 'win32' })).toBe(true);
  });

  it('is true for the odd scp-like shapes Git also hands to ssh: a colon before any slash is all it asks', () => {
    for (const url of ['git@host::path', 'a@b@host:path', 'user@:path', 'ho st:path', 'host:', ':path']) {
      expect(isSshUrl(url, { platform: 'linux' }), url).toBe(true);
    }
  });

  it('is false for a scheme Git does not know in that spelling: the scheme is case-sensitive, and ::helpers are not ssh', () => {
    for (const url of [
      'SSH://git@github.com/o/r.git',
      'GIT+SSH://h/r.git',
      'Ssh://h/r',
      'foo::bar',
      'ssh::x:y',
      '-oProxyCommand=x:y',
      '--upload-pack=x:y',
    ]) {
      expect(isSshUrl(url, { platform: 'linux' }), url).toBe(false);
    }
  });

  it('is false for https, git, file and local paths', () => {
    for (const url of [
      'https://github.com/o/r.git',
      'http://github.com/o/r.git',
      'git://github.com/o/r.git',
      'file:///tmp/r.git',
      '/tmp/r.git',
      './r.git',
      '../x:y/r.git',
      'ext::ssh -o x host',
      'foo://git@github.com/o/r.git',
      '',
      undefined,
      null,
      42,
    ]) {
      expect(isSshUrl(url, { platform: 'linux' }), String(url)).toBe(false);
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

  it('appends after the base verbatim, so no byte of an original word is ever lost (a trailing escaped blank, an NBSP)', () => {
    for (const base of [
      'ssh -4   \t ',
      'ssh -i /keys/my\\ ',
      'ssh -i /keys/my\\\t',
      'ssh -i /keys/my\u00a0',
      'ssh -i /keys/my\u3000',
      'ssh -i /keys/my\u2003',
      'ssh -i /keys/my\ufeff',
      'ssh -i /keys/my\u000b',
      'ssh -i /keys/my\u000c',
      "ssh -i '/keys/my '",
    ]) {
      const result = plan({ env: { GIT_SSH_COMMAND: base } });
      expect(result.applied, JSON.stringify(base)).toBe(true);
      expect(result.env.GIT_SSH_COMMAND, JSON.stringify(base)).toBe(`${base} ${KEEP}`);
    }
  });

  it('only counts an option the command itself sets: one inside a quoted ProxyCommand is a different ssh', () => {
    const jump = 'ProxyCommand="ssh -o ServerAliveInterval=30 -o ServerAliveCountMax=3 jump -W %h:%p"';
    const both = plan({ env: { GIT_SSH_COMMAND: `ssh -o ${jump}` } });
    expect(both.added).toEqual(['ServerAliveInterval=15', 'ServerAliveCountMax=6']);
    expect(both.env.GIT_SSH_COMMAND).toBe(`ssh -o ${jump} ${KEEP}`);

    const one = plan({ env: { GIT_SSH_COMMAND: `ssh -o ${jump} -o ServerAliveCountMax=9` } });
    expect(one.added).toEqual(['ServerAliveInterval=15']);

    const nested = plan({ env: { GIT_SSH_COMMAND: "ssh -o 'ProxyCommand=ssh -oServerAliveInterval=30 j' -4" } });
    expect(nested.added).toEqual(['ServerAliveInterval=15', 'ServerAliveCountMax=6']);

    // the same two settings, set by the command itself, still count in every spelling
    expect(
      plan({ env: { GIT_SSH_COMMAND: `ssh ${'-o ServerAliveInterval=30 -oServerAliveCountMax=2'} -4` } })
    ).toMatchObject({ applied: false, code: 'already-configured' });
  });

  it("composes with the gate install's repo-local keepalive command: nothing is added to it", () => {
    // scripts/lib/ssh-keepalive.mjs writes this as core.sshCommand when none is configured.
    expect(plan({ configuredSshCommand: KEEPALIVE_SSH_COMMAND })).toEqual({
      applied: false,
      code: 'already-configured',
      reason: expect.stringContaining('ServerAlive'),
      command: KEEPALIVE_SSH_COMMAND,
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
      command: base,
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
      'remote get-url --push --all origin': SCP,
      'config --get core.sshCommand': none,
      'config --get ssh.variant': none,
    });
    expect(push.calls[0].args).toEqual(['remote', 'get-url', '--push', '--all', 'origin']);
    expect(push.result.applied).toBe(true);
    const read = run({ 'remote get-url --all origin': 'https://github.com/o/r.git' }, { operation: 'fetch' });
    expect(read.calls[0].args).toEqual(['remote', 'get-url', '--all', 'origin']);
    expect(read.result).toMatchObject({ applied: false, code: 'not-ssh-url' });
  });

  it('reads core.sshCommand and ssh.variant from the repository, but not when the environment already decides', () => {
    const answers = {
      'remote get-url --push --all origin': SCP,
      'config --get core.sshCommand': 'ssh -i /k/core',
      'config --get ssh.variant': none,
    };
    expect(run(answers).result.env.GIT_SSH_COMMAND).toBe(`ssh -i /k/core ${KEEP}`);
    const fromEnv = run(
      { 'remote get-url --push --all origin': SCP, 'config --get ssh.variant': none },
      { env: { GIT_SSH_COMMAND: 'ssh -i /k/env' } }
    );
    expect(fromEnv.result.env.GIT_SSH_COMMAND).toBe(`ssh -i /k/env ${KEEP}`);
    expect(fromEnv.calls.map((c) => c.args.join(' '))).not.toContain('config --get core.sshCommand');
  });

  it('passes the given environment and directory to every git call', () => {
    const env = { GIT_CONFIG_GLOBAL: '/dev/null' };
    const { calls } = run(
      {
        'remote get-url --push --all origin': SCP,
        'config --get core.sshCommand': none,
        'config --get ssh.variant': none,
      },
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
        'remote get-url --push --all origin': listing,
        'config --get core.sshCommand': none,
        'config --get ssh.variant': none,
      });
      expect(result.applied, listing).toBe(true);
    }
    const noneSsh = run({ 'remote get-url --push --all origin': 'https://a.invalid/r.git\n/tmp/r.git' });
    expect(noneSsh.result).toMatchObject({ applied: false, code: 'not-ssh-url' });
  });

  it('takes a configured ssh.variant into account', () => {
    const { result } = run({
      'remote get-url --push --all origin': SCP,
      'config --get core.sshCommand': none,
      'config --get ssh.variant': 'putty',
    });
    expect(result).toMatchObject({ applied: false, code: 'variant-not-ssh' });
  });

  it('is not applied, and does not throw, when the URL cannot be read or git fails', () => {
    expect(
      run({ 'remote get-url --push --all origin': { status: 2, stdout: '', stderr: 'fatal: No such remote' } }).result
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

  it('does not throw for a missing or malformed argument either', () => {
    for (const input of [undefined, null, {}, { remote: 'origin', operation: 'push' }, { gitResult: 'no' }]) {
      expect(resolveKeepalive(input), JSON.stringify(input)).toMatchObject({ applied: false, code: 'resolve-error' });
    }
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
    for (const secret of ['ghp_0123', 'deploy:', 's3cret', 'abc.def.ghi', 'hunter2', 'xyz', 'github_pat_11']) {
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
    expect(sanitizeFailure('Authorization: Digest username="u", realm="r", response="deadbeef"\nnext line')).toBe(
      'Authorization: [redacted] | next line'
    );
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

  it('removes a secret whatever is written in front of its name: GITHUB_TOKEN, client_secret, id_token, --password', () => {
    const cases = [
      ['GITHUB_TOKEN=abc123xyz', 'abc123xyz'],
      ['client_secret=x1y2z3', 'x1y2z3'],
      ['MY_PASSWORD=hunter2', 'hunter2'],
      ['GH_API_KEY=k3y9k3y', 'k3y9k3y'],
      ['refresh_token=r3fr3sh', 'r3fr3sh'],
      ['id_token: j4tj4t', 'j4tj4t'],
      ['auth_token=a7a7a7', 'a7a7a7'],
      ['{"password":"hunter2"}', 'hunter2'],
      ["{'secret': 'hunter2'}", 'hunter2'],
      ['git push --password hunter2 origin', 'hunter2'],
      ['git push --token=hunter2 origin', 'hunter2'],
      ['password="a b c d" after', 'b c d'],
      ["password='p q r' after", 'q r'],
      ['https://u:p@ss@host/o/r.git', 'p@ss'],
      ['x_ghp_0123456789abcdefghijklmnopqrstuv', 'ghp_0123'],
      ['Proxy-Authorization: Basic Zm9vOmJhcg==', 'Zm9vOmJhcg'],
    ];
    for (const [raw, secret] of cases) {
      const clean = sanitizeFailure(`fatal: ${raw}`);
      expect(clean, raw).not.toContain(secret);
      expect(clean, raw).toContain('fatal:');
    }
    expect(sanitizeFailure('https://u:p@ss@host/o/r.git')).toBe('https://host/o/r.git');
  });

  it('leaves ordinary words alone: a bearer or a token that is only mentioned is not a credential', () => {
    expect(sanitizeFailure('bearer token was rejected by the server')).toBe('bearer token was rejected by the server');
    expect(sanitizeFailure('fatal: Authentication failed for the remote')).toBe(
      'fatal: Authentication failed for the remote'
    );
    expect(sanitizeFailure('Host key verification failed.')).toBe('Host key verification failed.');
  });

  it('removes every escape sequence and control character, and a lone carriage return starts a new line', () => {
    expect(sanitizeFailure('a\u001b[?25lb\u001b]0;title\u0007c\u001b]8;;http://x\u001b\\d\u0007e\u0000f')).toBe(
      'abcdef'
    );
    expect(sanitizeFailure('Counting objects: 10%\rCounting objects: 100%\r\nfatal: gone')).toBe(
      'Counting objects: 10% | Counting objects: 100% | fatal: gone'
    );
  });

  it('never cuts a surrogate pair in half when it bounds the length', () => {
    const out = sanitizeFailure('\u{1F600}'.repeat(400));
    expect(out.length).toBeLessThanOrEqual(600);
    expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    expect(out).not.toMatch(/(?<![\ud800-\udbff])[\udc00-\udfff]/);
    expect(out.endsWith('…')).toBe(true);
  });

  it('is linear in the size of the text: a very long hostile line is bounded before any pattern runs', () => {
    for (const hostile of [
      'a-'.repeat(40000),
      'a'.repeat(100000) + '://',
      'password='.repeat(20000),
      'Bearer '.repeat(20000),
    ]) {
      const start = performance.now();
      const out = sanitizeFailure(hostile);
      expect(performance.now() - start).toBeLessThan(1000);
      expect(out.length).toBeLessThanOrEqual(600);
    }
  });

  it('is never thrown off by an Error whose message cannot be read', () => {
    const bad = new Error('x');
    Object.defineProperty(bad, 'message', {
      get() {
        throw new Error('no message');
      },
    });
    expect(sanitizeFailure(bad)).toBe('');
  });

  it('accepts an Error, and tolerates nothing at all', () => {
    expect(sanitizeFailure(new Error('boom: https://u:p@h/r'))).toBe('boom: https://h/r');
    for (const value of [undefined, null, '', 0, {}]) expect(sanitizeFailure(value)).toBe('');
  });
});

describe('is the keepalive effective? (PEWORK-268 acceptance: prove it, do not assume it)', () => {
  const OUT = (interval, count) =>
    `host x\nserveraliveinterval ${interval}\nserveralivecountmax ${count}\ntcpkeepalive yes\n`;
  const probeOf = (answers) => {
    const asked = [];
    const probe = (input) => {
      asked.push(input);
      return typeof answers === 'function' ? answers(input) : answers;
    };
    return { probe, asked };
  };

  it('reads the two settings out of ssh -G output, and says null for a line that is not there', () => {
    expect(parseEffectiveKeepalive(OUT(15, 6))).toEqual({ interval: 15, countMax: 6 });
    expect(parseEffectiveKeepalive('ServerAliveInterval 30\r\nServerAliveCountMax 4\r\n')).toEqual({
      interval: 30,
      countMax: 4,
    });
    expect(parseEffectiveKeepalive('serveraliveinterval 15\n')).toEqual({ interval: 15, countMax: null });
    for (const bad of ['', 'nothing here', undefined, null, 5, 'serveraliveinterval abc']) {
      expect(parseEffectiveKeepalive(bad), String(bad)).toEqual({ interval: null, countMax: null });
    }
    // a value glued to other text is not a value
    expect(parseEffectiveKeepalive('xserveraliveinterval 15\nserveralivecountmax 6 extra')).toEqual({
      interval: null,
      countMax: null,
    });
  });

  it('gives ssh the destination Git would: [user@]host, the port of an ssh:// URL, a bracketed IPv6 host without brackets', () => {
    expect(destinationArgs('git@github.com:o/r.git')).toEqual(['git@github.com']);
    expect(destinationArgs('github.com:o/r.git')).toEqual(['github.com']);
    expect(destinationArgs('git@[2001:db8::1]:o/r.git')).toEqual(['git@2001:db8::1']);
    expect(destinationArgs('ssh://git@github.com/o/r.git')).toEqual(['git@github.com']);
    expect(destinationArgs('ssh://git@github.com:2222/o/r.git')).toEqual(['-p', '2222', 'git@github.com']);
    expect(destinationArgs('git+ssh://deploy@h.example:2022/o/r')).toEqual(['-p', '2022', 'deploy@h.example']);
    expect(destinationArgs('ssh+git://h.example/r')).toEqual(['h.example']);
    expect(destinationArgs('ssh://u@[2001:db8::1]:65535/r')).toEqual(['-p', '65535', 'u@2001:db8::1']);
    expect(destinationArgs('ssh://[::1]:22/r')).toEqual(['-p', '22', '::1']);
    for (const none of ['https://h/r', '/tmp/r', 'ext::x', '', undefined, 7, 'ssh:///r']) {
      expect(destinationArgs(none), String(none)).toBeNull();
    }
  });

  it('says nothing, rather than something else, for every shape where Git builds the destination in its own way', () => {
    // each of these was found to differ between the URL standard's reading and what Git hands to ssh (real git, 1550 shapes)
    for (const odd of [
      'ssh://u:pw@host/r', // userinfo with a colon is passed whole, not split
      'ssh://u:pw@host:2200/r',
      'ssh://:pw@host/r',
      'ssh://@host/r', // an empty user is kept as `@host`
      'ssh://u@/r',
      'ssh://host:022/r', // a port with a leading zero is passed as written
      'ssh://host:0/r',
      'ssh://host:+22/r',
      'ssh://host:/r',
      'ssh://host:99999/r', // not a port: part of the host name
      'ssh://host:65536/r',
      'ssh://host:22:33/r',
      'ssh://host%2e/r', // percent-decoded by Git
      'ssh://u%40x@host/r',
      'ssh://host%00/r',
      'ssh://host%0a/r',
      'ssh://h\u00e9st/r', // not ASCII
      'ssh://ho st/r',
      'ssh://[::1/r',
      'ssh://[fe80::1%25en0]/r', // a zone
      'ssh://-x/r', // Git refuses these before running ssh
      'ssh://-x@host/r',
      'ssh://x@-host/r',
      'ssh://host', // no path: Git does not run ssh
      'a@b@host:p', // scp-like with two @
      '-x@host:p',
    ]) {
      expect(destinationArgs(odd), odd).toBeNull();
    }
  });

  it('is effective only when ssh itself reports a positive interval and a positive miss count', () => {
    const { probe, asked } = probeOf({ status: 0, stdout: OUT(15, 6) });
    expect(verifyEffectiveKeepalive({ command: 'ssh -4', urls: [SCP], env: { A: '1' }, probe })).toEqual({
      status: 'effective',
      interval: 15,
      countMax: 6,
    });
    // what ssh is asked: the command Git will run, the destination, and the environment Git will run it in
    expect(asked).toEqual([
      { command: 'ssh -4', args: ['git@github.com'], env: { A: '1' }, cwd: undefined, timeoutMs: 10_000 },
    ]);
  });

  it('is INEFFECTIVE when an earlier setting wins: a zero interval, or a zero miss count, whatever was appended', () => {
    for (const [interval, count] of [
      [0, 6],
      [15, 0],
      [0, 0],
    ]) {
      const { probe } = probeOf({ status: 0, stdout: OUT(interval, count) });
      expect(verifyEffectiveKeepalive({ command: 'ssh', urls: [SCP], env: {}, probe }), `${interval}/${count}`).toEqual(
        {
          status: 'ineffective',
          interval,
          countMax: count,
        }
      );
    }
  });

  it('with several endpoints, one without keepalive makes the whole thing ineffective; duplicates are asked once', () => {
    const urls = [SCP, 'git@second.example:o/r.git', SCP];
    const { probe, asked } = probeOf(({ args }) => ({
      status: 0,
      stdout: args[0] === 'git@second.example' ? OUT(0, 3) : OUT(15, 6),
    }));
    expect(verifyEffectiveKeepalive({ command: 'ssh', urls, env: {}, probe })).toMatchObject({
      status: 'ineffective',
      interval: 0,
    });
    expect(asked.map((a) => a.args[0])).toEqual(['git@github.com', 'git@second.example']);

    // a zero miss count on a LATER endpoint counts as much as a zero interval
    const later = probeOf(({ args }) => ({
      status: 0,
      stdout: args[0] === 'git@second.example' ? OUT(15, 0) : OUT(15, 6),
    }));
    expect(
      verifyEffectiveKeepalive({
        command: 'ssh',
        urls: [SCP, 'git@second.example:o/r.git'],
        env: {},
        probe: later.probe,
      })
    ).toEqual({ status: 'ineffective', interval: 15, countMax: 0 });
  });

  it('asks from the directory Git runs in, and gives every probe what is left of one shared budget: a hang cannot hold the lease', () => {
    const urls = Array.from({ length: 4 }, (_, i) => `git@host${i}.example:o/r.git`);
    let clock = 1_000;
    const asked = [];
    const probe = (input) => {
      asked.push(input);
      clock += 6_000; // each answer takes six seconds
      return { status: 0, stdout: OUT(15, 6) };
    };
    const result = verifyEffectiveKeepalive({ command: 'ssh', urls, env: {}, cwd: '/repo', probe, now: () => clock });
    // 15 s in all: 10 s for the first (the per-probe bound), 9 s, 3 s, and none for the fourth, which is not asked
    expect(asked.map((a) => a.timeoutMs)).toEqual([10_000, 9_000, 3_000]);
    expect(asked.every((a) => a.cwd === '/repo')).toBe(true);
    expect(result).toEqual({ status: 'unknown', interval: null, countMax: null });
  });

  it('asks about at most four distinct endpoints: the report is a verdict, not an inventory', () => {
    const urls = Array.from({ length: 7 }, (_, i) => `git@host${i}.example:o/r.git`);
    const { probe, asked } = probeOf({ status: 0, stdout: OUT(15, 6) });
    expect(verifyEffectiveKeepalive({ command: 'ssh', urls, env: {}, probe }).status).toBe('effective');
    expect(asked.map((a) => a.args[0])).toEqual([
      'git@host0.example',
      'git@host1.example',
      'git@host2.example',
      'git@host3.example',
    ]);
  });

  it('is unknown, never a claim, when ssh cannot say: a failed probe, no such lines, no destination, a throw, no endpoints', () => {
    const unknown = { status: 'unknown', interval: null, countMax: null };
    const ask = (probe, urls = [SCP]) => verifyEffectiveKeepalive({ command: 'ssh', urls, env: {}, probe });
    expect(ask(() => ({ status: 255, stdout: OUT(15, 6) }))).toEqual(unknown);
    expect(ask(() => ({ status: null, stdout: '' }))).toEqual(unknown);
    expect(ask(() => ({ status: 0, stdout: 'hostname x\n' }))).toEqual(unknown);
    expect(ask(() => ({ status: 0, stdout: OUT(15, 6) }), ['https://h/r'])).toEqual(unknown);
    expect(ask(() => ({ status: 0, stdout: OUT(15, 6) }), [])).toEqual(unknown);
    expect(
      ask(() => {
        throw new Error('spawn sh ENOENT');
      })
    ).toEqual(unknown);
  });

  describe('as part of resolveKeepalive', () => {
    const none = { status: 1, stdout: '', stderr: '' };
    const answers = (over = {}) => ({
      'remote get-url --push --all origin': SCP,
      'config --get core.sshCommand': none,
      'config --get ssh.variant': none,
      ...over,
    });
    const resolve = (map, extra = {}) =>
      resolveKeepalive({
        remote: 'origin',
        operation: 'push',
        cwd: '/repo',
        env: {},
        gitResult: (args) => {
          const key = args.join(' ');
          if (!(key in map)) throw new Error(`unexpected git call: ${key}`);
          const value = map[key];
          return typeof value === 'object' ? value : { status: 0, stdout: `${value}\n`, stderr: '' };
        },
        ...extra,
      });

    it('adds the verdict to an extended command, and to one that already had both settings, but never the command text', () => {
      const { probe, asked } = probeOf({ status: 0, stdout: OUT(15, 6) });
      const extended = resolve(answers(), { probe });
      expect(extended).toMatchObject({ applied: true, effective: { status: 'effective', interval: 15, countMax: 6 } });
      expect(asked[0].command).toBe(`ssh ${KEEP}`);
      expect(asked[0].cwd).toBe('/repo');

      const had = resolve(answers({ 'config --get core.sshCommand': KEEPALIVE_SSH_COMMAND }), { probe });
      expect(had).toMatchObject({ applied: false, code: 'already-configured', effective: { status: 'effective' } });
      expect(asked[1].command).toBe(KEEPALIVE_SSH_COMMAND);
      for (const result of [extended, had]) expect('command' in result).toBe(false);
    });

    it('does not ask ssh anything when nothing was decided about ssh: a non-SSH URL, a wrapper, a variant, no probe given', () => {
      const { probe, asked } = probeOf({ status: 0, stdout: OUT(15, 6) });
      expect(
        resolve(answers({ 'remote get-url --push --all origin': 'https://h/r.git' }), { probe })
      ).not.toHaveProperty('effective');
      expect(resolve(answers({ 'config --get ssh.variant': 'putty' }), { probe })).not.toHaveProperty('effective');
      expect(resolve(answers(), { env: { GIT_SSH: '/w/wrapper' }, probe })).not.toHaveProperty('effective');
      expect(asked).toEqual([]);
      expect(resolve(answers())).not.toHaveProperty('effective');
    });

    it('asks about every SSH push URL, and a probe that throws is an unknown verdict, not a failure', () => {
      const { probe, asked } = probeOf({ status: 0, stdout: OUT(15, 6) });
      resolve(answers({ 'remote get-url --push --all origin': `https://h/r.git\n${SCP}\ngit@b.example:o/r.git` }), {
        probe,
      });
      expect(asked.map((a) => a.args[0])).toEqual(['git@github.com', 'git@b.example']);
      const thrown = resolve(answers(), {
        probe: () => {
          throw new Error('boom');
        },
      });
      expect(thrown).toMatchObject({ applied: true, effective: { status: 'unknown' } });
    });
  });
});
