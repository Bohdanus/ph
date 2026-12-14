import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { exitCodeFor, OUTCOME } from '../lib/publication-guard.mjs';
import { describeTransport, publishMain } from '../publish-main.mjs';
import {
  destinationArgs,
  planKeepalive,
  probeSshConfig,
  resolveKeepalive,
  verifyEffectiveKeepalive,
} from '../lib/ssh-origin-keepalive.mjs';

vi.setConfig({ testTimeout: 120000 });

/**
 * PEWORK-268 P0: the protected publisher's origin SSH push carries per-invocation keepalives, through the REAL code path.
 *
 * Nothing about Git is simulated. `publishMain` runs with its real git runner against disposable repositories whose
 * remotes are scp-style SSH URLs (git@fixture-origin:/tmp/.../origin.git). `ssh` is a stub earlier on PATH that records
 * its argv and then serves the request from the local bare repository, so Git itself builds the SSH command line and
 * the stub sees exactly what OpenSSH would. It can also drop the connection before or after the ref is updated, and
 * fail reads, which is how the ambiguous outcomes are exercised. Only the CI wait is replaced (it needs GitHub); every
 * other part of the guard, and the push protocol, is the real one. The stub is POSIX-only, so these cases are skipped
 * on Windows; the policy itself is covered on every platform in ssh-origin-keepalive.test.mjs.
 */

const ORIGIN_HOST = 'git@fixture-origin';
const MIRROR_HOST = 'git@fixture-mirror';
const KEEP_INTERVAL = 'ServerAliveInterval=15';
const KEEP_COUNT = 'ServerAliveCountMax=6';
const SECOND_HOST = 'git@fixture-second';
const READ_HOST = 'git@fixture-read';
const HAS_OPENSSH = spawnSync('ssh', ['-V'], { encoding: 'utf8' }).status === 0;

const FAKE_SSH = String.raw`
const fs = require('node:fs');
const cp = require('node:child_process');
const dir = process.env.FAKE_SSH_DIR;
const argv = process.argv.slice(2);
const withArg = new Set(['-o', '-i', '-p', '-F', '-l', '-J', '-L', '-R', '-D', '-E', '-b', '-c', '-m', '-O', '-Q', '-S', '-W', '-w', '-B', '-I', '-e']);
let host = null;
let command = null;
const opts = [];
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (host === null && arg.startsWith('-')) {
    if (arg === '-o') opts.push(argv[++i]);
    else if (arg.startsWith('-o')) opts.push(arg.slice(2));
    else if (withArg.has(arg)) i += 1;
    continue;
  }
  if (host === null) {
    host = arg;
    continue;
  }
  command = argv.slice(i).join(' ');
  break;
}
fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify({ argv, host, opts, command }) + '\n');
if (argv.includes('-G')) {
  // Like OpenSSH, the FIRST value given wins. Git's own variant probe and the publisher's effectiveness probe both land here.
  const first = (re, fallback) => {
    for (const option of opts) {
      const match = re.exec(String(option));
      if (match) return match[1];
    }
    return fallback;
  };
  process.stdout.write('hostname ' + host + '\nserveraliveinterval ' + first(/^\s*serveraliveinterval[ =]+(\d+)/i, '0') + '\nserveralivecountmax ' + first(/^\s*serveralivecountmax[ =]+(\d+)/i, '3') + '\n');
  process.exit(0);
}
if (command === null) process.exit(0);
const mode = JSON.parse(fs.readFileSync(dir + '/mode.json', 'utf8'));
const isPush = command.startsWith('git-receive-pack');
const isRead = command.startsWith('git-upload-pack');
const pushedFlag = dir + '/pushed-' + host;
if (isPush && mode.pushDrop === 'before' && (!mode.pushDropHost || mode.pushDropHost === host)) {
  fs.writeFileSync(pushedFlag, '1'); // the attempt is what a later failing read keys on
  process.stderr.write((mode.pushDropMessage || 'Connection reset by peer') + '\n');
  process.exit(255);
}
if (isRead && ((mode.readsFail && (!mode.readsFailHost || mode.readsFailHost === host)) || (mode.readsFailAfterPush && fs.existsSync(pushedFlag)))) {
  process.stderr.write('Connection closed by remote host\n');
  process.exit(255);
}
const dropAfter = isPush && mode.pushDrop === 'after' && (!mode.pushDropHost || mode.pushDropHost === host);
const child = cp.spawn('sh', ['-c', command], { stdio: ['pipe', 'pipe', 'inherit'] });
let clientSpoke = false;
process.stdin.on('data', (chunk) => {
  clientSpoke = true;
  child.stdin.write(chunk);
});
process.stdin.on('end', () => child.stdin.end());
// A drop AFTER the update: the server applies the push, but its answer never reaches the client.
child.stdout.on('data', (chunk) => {
  if (!dropAfter || !clientSpoke) process.stdout.write(chunk);
});
child.on('close', (code) => {
  if (isPush) fs.writeFileSync(pushedFlag, '1');
  if (dropAfter) {
    process.stderr.write('Connection to fixture closed by remote host.\n');
    process.exit(255);
  }
  process.exit(code === null ? 1 : code);
});
`;

const roots = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop(), { recursive: true, force: true });
});

function git(cwd, args, env) {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/** A work repository with a reviewed candidate one commit ahead of two bare remotes, both reached over "SSH". */
function createFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'ph-publish-ssh-'));
  roots.push(root);
  const bin = path.join(root, 'bin');
  const state = path.join(root, 'state');
  const hooks = path.join(root, 'no-hooks');
  const home = path.join(root, 'home');
  for (const dir of [bin, state, hooks, home]) mkdirSync(dir);
  writeFileSync(path.join(bin, 'ssh'), `#!${process.execPath}\n${FAKE_SSH}`);
  chmodSync(path.join(bin, 'ssh'), 0o755);
  writeFileSync(path.join(state, 'mode.json'), '{}');
  writeFileSync(
    path.join(home, 'gitconfig'),
    `[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\thooksPath = ${hooks}\n`
  );
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: home,
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    FAKE_SSH_DIR: state,
  };
  const originGit = path.join(root, 'origin.git');
  const mirrorGit = path.join(root, 'mirror.git');
  const work = path.join(root, 'work');
  git(root, ['init', '-q', '--bare', originGit], env);
  git(root, ['init', '-q', '--bare', mirrorGit], env);
  git(root, ['init', '-q', work], env);
  git(work, ['commit', '-q', '--allow-empty', '-m', 'base'], env);
  const base = git(work, ['rev-parse', 'HEAD'], env);
  git(work, ['push', '-q', originGit, 'HEAD:refs/heads/main'], env);
  git(work, ['push', '-q', mirrorGit, 'HEAD:refs/heads/main'], env);
  git(work, ['commit', '-q', '--allow-empty', '-m', 'reviewed candidate'], env);
  const candidate = git(work, ['rev-parse', 'HEAD'], env);
  git(work, ['remote', 'add', 'origin', `${ORIGIN_HOST}:${originGit}`], env);
  git(work, ['remote', 'add', 'mirror', `${MIRROR_HOST}:${mirrorGit}`], env);

  const fixture = {
    base,
    candidate,
    env,
    work,
    originGit,
    mirrorGit,
    setMode: (mode) => writeFileSync(path.join(state, 'mode.json'), JSON.stringify(mode)),
    git: (args) => git(work, args, env),
    tip: (remote) => git(root, ['--git-dir', remote === 'origin' ? originGit : mirrorGit, 'rev-parse', 'main'], env),
    calls: () => {
      const file = path.join(state, 'calls.jsonl');
      return existsSync(file)
        ? readFileSync(file, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];
    },
    wrapperLog: () => {
      const file = path.join(state, 'wrapper.log');
      return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
    },
    bin,
  };
  fixture.guard = createGuard(fixture);
  return fixture;
}

/** The guard's two decisions, with counters; it records how many pushes had run when CI was "proven idle". */
function createGuard(fixture) {
  const guard = {
    leases: 0,
    releases: 0,
    ciWaits: 0,
    pushesBeforeCi: [],
    lease: async () => {
      guard.leases += 1;
      return { ok: true, release: async () => void (guard.releases += 1) };
    },
    waitForCi: async () => {
      guard.ciWaits += 1;
      guard.pushesBeforeCi.push(
        pushesTo(fixture.calls(), ORIGIN_HOST).length + pushesTo(fixture.calls(), MIRROR_HOST).length
      );
      return { outcome: 'READY' };
    },
  };
  return guard;
}

const run = (fixture, over = {}) =>
  publishMain(fixture.candidate, {
    cwd: fixture.work,
    env: over.env ?? fixture.env,
    dependencies: { guard: over.guard ?? fixture.guard, ...(over.probe ? { probe: over.probe } : {}) },
  });

const onHost = (calls, host) => calls.filter((call) => call.host === host);
const pushesTo = (calls, host) => onHost(calls, host).filter((call) => call.command?.startsWith('git-receive-pack'));
const keepaliveOptions = (call) => call.opts.filter((option) => /^serveralive/i.test(option));
const KEEPALIVE = [KEEP_INTERVAL, KEEP_COUNT];

describe.skipIf(process.platform === 'win32')('resolveKeepalive against a real repository', () => {
  const realGit = (cwd, env) => (args, options) => {
    const result = spawnSync('git', args, { cwd, env: { ...env, ...options.env }, encoding: 'utf8' });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };

  it('sees an SSH URL that is the SECOND push URL of origin: git push goes to both', () => {
    const fixture = createFixture();
    const { work, env } = fixture;
    git(work, ['remote', 'set-url', 'origin', 'https://example.invalid/r.git'], env);
    git(work, ['remote', 'set-url', '--push', 'origin', 'https://a.example.invalid/r.git'], env);
    git(work, ['remote', 'set-url', '--add', '--push', 'origin', `${ORIGIN_HOST}:${fixture.originGit}`], env);

    const resolve = (operation) =>
      resolveKeepalive({ remote: 'origin', operation, cwd: work, env: {}, gitResult: realGit(work, env) });

    expect(resolve('push')).toMatchObject({ applied: true, source: 'default' });
    // a plain read still uses the fetch URL, which here is not SSH
    expect(resolve('fetch')).toMatchObject({ applied: false, code: 'not-ssh-url' });
  });
});

describe.skipIf(process.platform === 'win32')(
  'the destination the probe asks about is the one Git passes to ssh (real git)',
  () => {
    /** What Git put on ssh's command line for this URL, between its own `-o SendEnv=GIT_PROTOCOL` and the remote command. */
    const gitDestination = (fixture, url) => {
      const before = fixture.calls().length;
      spawnSync('git', ['-c', 'ssh.variant=ssh', 'ls-remote', url], {
        cwd: fixture.work,
        env: fixture.env,
        encoding: 'utf8',
      });
      const made = fixture.calls().slice(before);
      if (made.length === 0) return null; // Git refused the URL before any ssh call
      const argv = [...made.at(-1).argv];
      if (argv[0] === '-o' && argv[1] === 'SendEnv=GIT_PROTOCOL') argv.splice(0, 2);
      return argv.slice(0, -1); // the last word is the remote command
    };

    const COMMON = [
      'git@github.com:o/r.git',
      'github.com:o/r.git',
      'git@[2001:db8::1]:o/r.git',
      '[::1]:r',
      'ssh://git@github.com/o/r.git',
      'ssh://git@github.com:2222/o/r.git',
      'ssh://github.com/o/r.git',
      'ssh://[::1]:2200/r',
      'ssh://u@[2001:db8::1]/r',
      'git+ssh://deploy@h.example:2022/r',
      'ssh+git://h.example/r',
      'user@host.example.com:path/to/repo.git',
    ];
    // Shapes where the WHATWG URL parser, or a naive split, disagrees with what Git hands to ssh.
    const AWKWARD = [
      'ssh://u:pw@host/r',
      'ssh://u:pw@host:2200/r',
      'ssh://u:@host/r',
      'ssh://:pw@host/r',
      'ssh://@host/r',
      'ssh://u@/r',
      'ssh://host:022/r',
      'ssh://host:+22/r',
      'ssh://host:0/r',
      'ssh://host:/r',
      'ssh://host:99999/r',
      'ssh://host:65536/r',
      'ssh://host:22:33/r',
      'ssh://host%2e/r',
      'ssh://u%40x@host/r',
      'ssh://u%3Ap@host/r',
      'ssh://host%00/r',
      'ssh://host%0a/r',
      'ssh://h\u00e9st/r',
      'ssh://ho st/r',
      'ssh://[::1/r',
      'ssh://[fe80::1%25en0]/r',
      'ssh://-x/r',
      'ssh://-x@host/r',
      'ssh://x@-host/r',
      'ssh://HOST.Example:2200/r',
      'ssh://host',
      'ssh://u@h@host/r',
      'a@b@host:p',
      'host:',
      'u:@host:p',
      '[::1]:',
    ];

    it('is the very destination Git builds, or says nothing: never another one (the probe must ask about the real Host block)', () => {
      const fixture = createFixture();
      for (const url of [...COMMON, ...AWKWARD]) {
        const mine = destinationArgs(url);
        if (mine === null) continue;
        expect(mine, url).toEqual(gitDestination(fixture, url));
      }
    });

    it('still answers for every ordinary URL shape: the property above is not satisfied by saying nothing', () => {
      const fixture = createFixture();
      for (const url of COMMON) {
        expect(destinationArgs(url), url).not.toBeNull();
        expect(gitDestination(fixture, url), url).not.toBeNull();
      }
    });
  }
);

describe.skipIf(process.platform === 'win32' || !HAS_OPENSSH)(
  'real OpenSSH answers ssh -G (the effectiveness proof)',
  () => {
    /** A directory with an ssh_config; the returned verdict is what the REAL ssh on this machine says. */
    const verdict = (config, command, url = 'git@example.invalid:o/r.git') => {
      const root = mkdtempSync(path.join(tmpdir(), 'ph-ssh-g-'));
      roots.push(root);
      const dir = path.join(root, 'dir with space');
      mkdirSync(dir);
      const file = path.join(dir, 'config');
      writeFileSync(file, config);
      const base = command.replace('<CONFIG>', `"${file}"`);
      const plan = planKeepalive({ url, env: { GIT_SSH_COMMAND: base } });
      const effective = plan.applied ? plan.env.GIT_SSH_COMMAND : plan.command;
      return {
        plan,
        verdict: verifyEffectiveKeepalive({ command: effective, urls: [url], env: process.env, probe: probeSshConfig }),
      };
    };

    it('a config that turns the keepalive off does not beat the options appended on the command line', () => {
      const { plan, verdict: v } = verdict(
        'Host *\n  ServerAliveInterval 0\n  ServerAliveCountMax 1\n',
        'ssh -F <CONFIG>'
      );
      expect(plan.applied).toBe(true);
      expect(v).toEqual({ status: 'effective', interval: 15, countMax: 6 });
    });

    it('a host-specific config block does not either', () => {
      const { v } = { v: verdict('Host example.invalid\n  ServerAliveInterval 7\n', 'ssh -F <CONFIG>').verdict };
      expect(v).toEqual({ status: 'effective', interval: 15, countMax: 6 });
    });

    it('an EARLIER value in the same command wins over what is appended: proven ineffective, not assumed', () => {
      const { plan, verdict: v } = verdict('', 'ssh -F <CONFIG> -o ServerAliveInterval=0');
      expect(plan).toMatchObject({ applied: true, added: [KEEP_COUNT] });
      expect(v).toEqual({ status: 'ineffective', interval: 0, countMax: 6 });
    });

    it('the repository-local command the gate install writes is effective as it stands, and nothing is appended', () => {
      const { plan, verdict: v } = verdict('', 'ssh -F <CONFIG> -o ServerAliveInterval=30 -o ServerAliveCountMax=40');
      expect(plan).toMatchObject({ applied: false, code: 'already-configured' });
      expect(v).toEqual({ status: 'effective', interval: 30, countMax: 40 });
    });

    it('the destination is the one Git passes: user, host and the port of an ssh:// URL', () => {
      const root = mkdtempSync(path.join(tmpdir(), 'ph-ssh-g-'));
      roots.push(root);
      const file = path.join(root, 'config');
      writeFileSync(file, '');
      const answer = probeSshConfig({
        command: `ssh -F "${file}"`,
        args: ['-p', '2222', 'deploy@example.invalid'],
        env: process.env,
      });
      expect(answer.status).toBe(0);
      expect(answer.stdout).toMatch(/^user deploy$/m);
      expect(answer.stdout).toMatch(/^hostname example\.invalid$/m);
      expect(answer.stdout).toMatch(/^port 2222$/m);
    });

    it('runs from the directory Git runs in: a relative -F names the same file, from anywhere else it names none', () => {
      const root = mkdtempSync(path.join(tmpdir(), 'ph-ssh-g-'));
      roots.push(root);
      writeFileSync(path.join(root, 'rel.cfg'), 'Host *\n  ServerAliveCountMax 9\n');
      const input = { command: 'ssh -F rel.cfg', args: ['git@example.invalid'], env: process.env };
      expect(probeSshConfig({ ...input, cwd: root }).status).toBe(0);
      expect(probeSshConfig({ ...input, cwd: tmpdir() }).status).not.toBe(0);
    });

    it("evaluates the user's own Match exec for -G, as a connection would: said in the docs, so pinned here", () => {
      const root = mkdtempSync(path.join(tmpdir(), 'ph-ssh-g-'));
      roots.push(root);
      const marker = path.join(root, 'ran');
      const file = path.join(root, 'config');
      writeFileSync(file, `Match exec "touch ${marker}"\n  ServerAliveInterval 3\n`);
      expect(
        probeSshConfig({ command: `ssh -F "${file}"`, args: ['git@example.invalid'], env: process.env }).status
      ).toBe(0);
      expect(existsSync(marker)).toBe(true);
    });

    it('is unknown, not effective, when ssh itself refuses: an unreadable config file', () => {
      const { v } = { v: verdict('', 'ssh -F "/nonexistent/dir/config"').verdict };
      expect(v).toEqual({ status: 'unknown', interval: null, countMax: null });
    });
  }
);

describe.skipIf(process.platform === 'win32')('the real publisher against SSH remotes', () => {
  describe('with nothing configured', () => {
    it('gives every origin SSH call, the push included, the keepalives, and leaves every mirror call as it was', async () => {
      const fixture = createFixture();

      const result = await run(fixture);

      expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 1, mirror: 1 } });
      expect(fixture.tip('origin')).toBe(fixture.candidate);
      expect(fixture.tip('mirror')).toBe(fixture.candidate);

      const calls = fixture.calls();
      const origin = onHost(calls, ORIGIN_HOST);
      expect(origin.length).toBeGreaterThan(4);
      for (const call of origin) expect(keepaliveOptions(call), call.command).toEqual(KEEPALIVE);
      expect(pushesTo(calls, ORIGIN_HOST)).toHaveLength(1);
      const mirror = onHost(calls, MIRROR_HOST);
      expect(mirror.length).toBeGreaterThan(2);
      for (const call of mirror) expect(keepaliveOptions(call), call.command).toEqual([]);
      expect(pushesTo(calls, MIRROR_HOST)).toHaveLength(1);

      // The report says what was done, and nothing that could carry a secret.
      const verdict = { status: 'effective', interval: 15, countMax: 6 };
      expect(result.transport).toEqual({
        origin: {
          fetch: { applied: true, source: 'default', added: KEEPALIVE, effective: verdict },
          push: { applied: true, source: 'default', added: KEEPALIVE, effective: verdict },
        },
      });
      expect(JSON.stringify(result)).not.toContain('GIT_SSH_COMMAND');
    });

    it('runs every Git call it makes in the environment it was given, not in the process environment', async () => {
      const fixture = createFixture();
      // Only the given environment says where the repository is; the directory it runs in is not one.
      const elsewhere = path.join(path.dirname(fixture.work), 'not-a-repository');
      mkdirSync(elsewhere);

      const result = await publishMain(fixture.candidate, {
        cwd: elsewhere,
        env: { ...fixture.env, GIT_DIR: path.join(fixture.work, '.git') },
        dependencies: { guard: fixture.guard },
      });

      expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 1, mirror: 1 } });
      expect(fixture.tip('origin')).toBe(fixture.candidate);
      for (const call of onHost(fixture.calls(), ORIGIN_HOST)) expect(keepaliveOptions(call)).toEqual(KEEPALIVE);
    });

    it('is the same guard as before: one lease, one CI wait that precedes every push, the lease released', async () => {
      const fixture = createFixture();

      await run(fixture);

      expect(fixture.guard).toMatchObject({ leases: 1, releases: 1, ciWaits: 1, pushesBeforeCi: [0] });
    });

    it('does nothing at all, and polls no CI, when both remotes already hold the candidate', async () => {
      const fixture = createFixture();
      fixture.git(['push', '-q', 'origin', `${fixture.candidate}:refs/heads/main`]);
      fixture.git(['push', '-q', 'mirror', `${fixture.candidate}:refs/heads/main`]);
      const before = pushesTo(fixture.calls(), ORIGIN_HOST).length;

      const result = await run(fixture);

      expect(result).toMatchObject({ outcome: OUTCOME.ALREADY_DELIVERED, pushes: { origin: 0, mirror: 0 } });
      expect(pushesTo(fixture.calls(), ORIGIN_HOST)).toHaveLength(before);
      expect(fixture.guard).toMatchObject({ leases: 1, ciWaits: 0 });
    });

    it('prints one outcome line and one transport line from the command line, with exit status 0', () => {
      const fixture = createFixture();
      fixture.git(['push', '-q', 'origin', `${fixture.candidate}:refs/heads/main`]);
      fixture.git(['push', '-q', 'mirror', `${fixture.candidate}:refs/heads/main`]);

      const cli = spawnSync(process.execPath, [path.resolve('scripts/publish-main.mjs'), '--sha', fixture.candidate], {
        cwd: fixture.work,
        env: fixture.env,
        encoding: 'utf8',
      });

      expect(cli.status).toBe(0);
      expect(cli.stderr).toBe('');
      expect(cli.stdout.trim().split('\n')).toEqual([
        `ALREADY-DELIVERED: origin/main and mirror/main both contain the reviewed commit (candidate ${fixture.candidate.slice(0, 9)}; pushes: none)`,
        `ssh keepalive, origin: read applied (${KEEPALIVE.join(', ')}; on default), effective per ssh -G (15s x 6)`,
      ]);
    });
  });

  describe('with a configured transport', () => {
    it('appends to the configured SSH command and keeps all of it: identity, host-key option, and a ServerAlive setting the command already carries', async () => {
      const fixture = createFixture();
      const base = 'ssh -i /fixture/keys/id -o StrictHostKeyChecking=yes -o ServerAliveInterval=30';

      const result = await run(fixture, { env: { ...fixture.env, GIT_SSH_COMMAND: base } });

      expect(result.outcome).toBe(OUTCOME.PUBLISHED);
      const origin = onHost(fixture.calls(), ORIGIN_HOST);
      for (const call of origin) {
        expect(call.argv.slice(0, 8), call.command).toEqual([
          '-i',
          '/fixture/keys/id',
          '-o',
          'StrictHostKeyChecking=yes',
          '-o',
          'ServerAliveInterval=30',
          '-o',
          KEEP_COUNT,
        ]);
        expect(keepaliveOptions(call)).toEqual(['ServerAliveInterval=30', KEEP_COUNT]);
      }
      // The same configured command, untouched, still serves the mirror.
      for (const call of onHost(fixture.calls(), MIRROR_HOST)) {
        expect(call.argv.slice(0, 6)).toEqual([
          '-i',
          '/fixture/keys/id',
          '-o',
          'StrictHostKeyChecking=yes',
          '-o',
          'ServerAliveInterval=30',
        ]);
        expect(keepaliveOptions(call)).toEqual(['ServerAliveInterval=30']);
      }
      expect(result.transport.origin.push).toEqual({
        applied: true,
        source: 'GIT_SSH_COMMAND',
        added: [KEEP_COUNT],
        effective: { status: 'effective', interval: 30, countMax: 6 },
      });
    });

    it('uses core.sshCommand from the repository when the environment sets none, and still leaves the mirror alone', async () => {
      const fixture = createFixture();
      fixture.git(['config', 'core.sshCommand', 'ssh -i /fixture/keys/core']);

      const result = await run(fixture);

      expect(result.outcome).toBe(OUTCOME.PUBLISHED);
      for (const call of onHost(fixture.calls(), ORIGIN_HOST)) {
        expect(call.argv.slice(0, 6), call.command).toEqual([
          '-i',
          '/fixture/keys/core',
          '-o',
          KEEP_INTERVAL,
          '-o',
          KEEP_COUNT,
        ]);
      }
      for (const call of onHost(fixture.calls(), MIRROR_HOST)) {
        expect(call.argv.slice(0, 2), call.command).toEqual(['-i', '/fixture/keys/core']);
        expect(keepaliveOptions(call)).toEqual([]);
      }
      expect(result.transport.origin.push.source).toBe('core.sshCommand');
    });

    it('runs a GIT_SSH wrapper exactly as configured: no keepalive, no replacement', async () => {
      const fixture = createFixture();
      const wrapper = path.join(fixture.bin, 'corp-ssh');
      writeFileSync(wrapper, '#!/bin/sh\necho "$@" >> "$FAKE_SSH_DIR/wrapper.log"\nexec ssh "$@"\n');
      chmodSync(wrapper, 0o755);

      const result = await run(fixture, { env: { ...fixture.env, GIT_SSH: wrapper } });

      expect(result.outcome).toBe(OUTCOME.PUBLISHED);
      expect(fixture.wrapperLog().length).toBeGreaterThan(4);
      for (const call of fixture.calls().filter((c) => c.host))
        expect(keepaliveOptions(call), call.command).toEqual([]);
      expect(result.transport.origin).toEqual({
        fetch: { applied: false, code: 'git-ssh-wrapper', reason: expect.any(String) },
        push: { applied: false, code: 'git-ssh-wrapper', reason: expect.any(String) },
      });
    });
  });

  describe('which URL decides', () => {
    it.each([
      ['a local path', (f) => f.originGit],
      ['a file:// URL', (f) => `file://${f.originGit}`],
    ])('origin over %s makes no SSH call at all and says why', async (_name, url) => {
      const fixture = createFixture();
      fixture.git(['remote', 'set-url', 'origin', url(fixture)]);

      const result = await run(fixture);

      expect(result.outcome).toBe(OUTCOME.PUBLISHED);
      expect(fixture.tip('origin')).toBe(fixture.candidate);
      expect(onHost(fixture.calls(), ORIGIN_HOST)).toEqual([]);
      expect(result.transport.origin.push).toMatchObject({ applied: false, code: 'not-ssh-url' });
      expect(result.transport.origin.fetch).toMatchObject({ applied: false, code: 'not-ssh-url' });
      // The mirror leg is the ordinary SSH one, unchanged.
      expect(pushesTo(fixture.calls(), MIRROR_HOST)).toHaveLength(1);
      for (const call of onHost(fixture.calls(), MIRROR_HOST)) expect(keepaliveOptions(call)).toEqual([]);
    });

    it('applies to the push when only the push URL is SSH, and to the reads when only the fetch URL is', async () => {
      const pushOnly = createFixture();
      pushOnly.git(['remote', 'set-url', 'origin', pushOnly.originGit]);
      pushOnly.git(['remote', 'set-url', '--push', 'origin', `${ORIGIN_HOST}:${pushOnly.originGit}`]);
      const pushResult = await run(pushOnly);
      expect(pushResult.outcome).toBe(OUTCOME.PUBLISHED);
      expect(pushResult.transport.origin.fetch).toMatchObject({ applied: false, code: 'not-ssh-url' });
      expect(pushResult.transport.origin.push.applied).toBe(true);
      const pushCalls = onHost(pushOnly.calls(), ORIGIN_HOST);
      expect(pushCalls.filter((call) => call.command).map((call) => call.command.split(' ')[0])).toEqual([
        'git-receive-pack',
      ]);
      expect(keepaliveOptions(pushCalls[0])).toEqual(KEEPALIVE);

      const fetchOnly = createFixture();
      fetchOnly.git(['config', 'remote.origin.pushurl', fetchOnly.originGit]);
      const fetchResult = await run(fetchOnly);
      expect(fetchResult.outcome).toBe(OUTCOME.PUBLISHED);
      expect(fetchResult.transport.origin.fetch.applied).toBe(true);
      expect(fetchResult.transport.origin.push).toMatchObject({ applied: false, code: 'not-ssh-url' });
      const reads = onHost(fetchOnly.calls(), ORIGIN_HOST).filter((call) => call.command);
      expect(reads.length).toBeGreaterThan(3);
      for (const call of reads) {
        expect(call.command.startsWith('git-upload-pack'), call.command).toBe(true);
        expect(keepaliveOptions(call)).toEqual(KEEPALIVE);
      }
      expect(fetchOnly.tip('origin')).toBe(fetchOnly.candidate);
    });

    it('follows insteadOf, since the URL Git really uses is the one that counts', async () => {
      const fixture = createFixture();
      fixture.git(['remote', 'set-url', 'origin', `fixture-gh:${fixture.originGit}`]);
      fixture.git(['config', 'url.git@fixture-origin:.insteadOf', 'fixture-gh:']);

      const result = await run(fixture);

      expect(result.outcome).toBe(OUTCOME.PUBLISHED);
      expect(result.transport.origin.push.applied).toBe(true);
      expect(keepaliveOptions(pushesTo(fixture.calls(), ORIGIN_HOST)[0])).toEqual(KEEPALIVE);
    });
  });

  describe('whether the keepalive is effective, said by ssh -G (PEMSG-1466/1638)', () => {
    it('an earlier setting in the same command wins: reported INEFFECTIVE, with the values, and the publication still goes ahead', async () => {
      const fixture = createFixture();

      const result = await run(fixture, { env: { ...fixture.env, GIT_SSH_COMMAND: 'ssh -o ServerAliveInterval=0' } });

      expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 1, mirror: 1 } });
      expect(result.transport.origin.push).toEqual({
        applied: true,
        source: 'GIT_SSH_COMMAND',
        added: [KEEP_COUNT],
        effective: { status: 'ineffective', interval: 0, countMax: 6 },
      });
      expect(describeTransport(result.transport)).toContain('INEFFECTIVE per ssh -G (interval 0s, count 6)');
    });

    it('a probe that cannot answer is reported as unverified, never as effective', async () => {
      const fixture = createFixture();

      const result = await run(fixture, { probe: () => ({ status: 255, stdout: '' }) });

      expect(result.outcome).toBe(OUTCOME.PUBLISHED);
      expect(result.transport.origin.push.effective).toEqual({ status: 'unknown', interval: null, countMax: null });
      expect(describeTransport(result.transport)).toContain('effectiveness unverified');
    });

    it('asks ssh -G with the command Git runs and the destination Git uses, and never connects to do it', async () => {
      const fixture = createFixture();

      await run(fixture);

      const probes = fixture.calls().filter((call) => call.argv.includes('-G') && call.host === ORIGIN_HOST);
      expect(probes.length).toBeGreaterThanOrEqual(2);
      for (const probe of probes) {
        expect(probe.command).toBeNull();
        expect(keepaliveOptions(probe)).toEqual(KEEPALIVE);
      }
    });

    it('does not ask when a GIT_SSH wrapper runs the transport: nothing was decided about ssh', async () => {
      const fixture = createFixture();
      const wrapper = path.join(fixture.bin, 'wrapper.sh');
      writeFileSync(wrapper, `#!/bin/sh\nexec "$(dirname "$0")/ssh" "$@"\n`);
      chmodSync(wrapper, 0o755);

      const result = await run(fixture, { env: { ...fixture.env, GIT_SSH: wrapper } });

      expect(result.outcome).toBe(OUTCOME.PUBLISHED);
      expect(result.transport.origin.push).not.toHaveProperty('effective');
      for (const call of fixture.calls()) expect(keepaliveOptions(call), call.argv.join(' ')).toEqual([]);
    });
  });

  describe('a connection that drops', () => {
    it('before the ref is updated: one push, origin unchanged, the mirror untouched, an error that names the phase', async () => {
      const fixture = createFixture();
      fixture.setMode({ pushDrop: 'before' });

      const failure = await run(fixture).catch((error) => error);

      expect(failure).toBeInstanceOf(Error);
      expect(failure.phase).toBe('origin-push');
      expect(failure.message).toMatch(/origin push failed while origin\/main remained at/);
      expect(failure.message).toContain('Connection reset by peer');
      // The raw Git failure stays attached for whoever needs more than the sanitized line.
      expect(failure.cause).toBeInstanceOf(Error);
      expect(failure.cause.message).toContain('Connection reset by peer');
      expect(fixture.tip('origin')).toBe(fixture.base);
      expect(fixture.tip('mirror')).toBe(fixture.base);
      expect(pushesTo(fixture.calls(), ORIGIN_HOST)).toHaveLength(1);
      expect(pushesTo(fixture.calls(), MIRROR_HOST)).toHaveLength(0);
      expect(keepaliveOptions(pushesTo(fixture.calls(), ORIGIN_HOST)[0])).toEqual(KEEPALIVE);
      expect(fixture.guard).toMatchObject({ leases: 1, releases: 1 });
    });

    it('after the ref is updated: the readback shows it was accepted, so it carries on to the mirror and pushes origin once', async () => {
      const fixture = createFixture();
      fixture.setMode({ pushDrop: 'after', pushDropHost: ORIGIN_HOST });

      const result = await run(fixture);

      expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 1, mirror: 1 } });
      expect(fixture.tip('origin')).toBe(fixture.candidate);
      expect(fixture.tip('mirror')).toBe(fixture.candidate);
      expect(pushesTo(fixture.calls(), ORIGIN_HOST)).toHaveLength(1);
    });

    it('after the update, with a fetch URL that is another endpoint: the readback goes to the PUSH endpoint', async () => {
      const fixture = createFixture();
      fixture.git(['remote', 'set-url', 'origin', `${READ_HOST}:${fixture.originGit}`]);
      fixture.git(['remote', 'set-url', '--push', 'origin', `${ORIGIN_HOST}:${fixture.originGit}`]);
      fixture.setMode({ pushDrop: 'after', pushDropHost: ORIGIN_HOST });

      const result = await run(fixture);

      expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 1, mirror: 1 } });
      const onPushHost = fixture.calls().filter((call) => call.host === ORIGIN_HOST && call.command);
      const pushAt = onPushHost.findIndex((call) => call.command.startsWith('git-receive-pack'));
      expect(onPushHost.slice(pushAt + 1).some((call) => call.command.startsWith('git-upload-pack'))).toBe(true);
      expect(pushesTo(fixture.calls(), ORIGIN_HOST)).toHaveLength(1);
    });

    it('the endpoint readback carries the keepalive of the PUSH transport, even when the fetch URL is not SSH at all', async () => {
      const fixture = createFixture();
      fixture.git(['remote', 'set-url', 'origin', fixture.originGit]);
      fixture.git(['remote', 'set-url', '--push', 'origin', `${ORIGIN_HOST}:${fixture.originGit}`]);
      fixture.setMode({ pushDrop: 'after', pushDropHost: ORIGIN_HOST });

      const result = await run(fixture);

      expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 1 } });
      const readbacks = onHost(fixture.calls(), ORIGIN_HOST).filter((call) =>
        call.command?.startsWith('git-upload-pack')
      );
      expect(readbacks).toHaveLength(1);
      expect(keepaliveOptions(readbacks[0])).toEqual(KEEPALIVE);
    });

    it('with two push endpoints that end up different (one accepted, one dropped before): a split result, deferred, no second push', async () => {
      const fixture = createFixture();
      const secondGit = path.join(path.dirname(fixture.work), 'second.git');
      git(path.dirname(fixture.work), ['init', '-q', '--bare', secondGit], fixture.env);
      git(fixture.work, ['push', '-q', secondGit, `${fixture.base}:refs/heads/main`], fixture.env);
      fixture.git(['remote', 'set-url', '--push', 'origin', `${ORIGIN_HOST}:${fixture.originGit}`]);
      fixture.git(['remote', 'set-url', '--add', '--push', 'origin', `${SECOND_HOST}:${secondGit}`]);
      fixture.setMode({ pushDrop: 'before', pushDropHost: SECOND_HOST });

      const result = await run(fixture);

      expect(result).toMatchObject({
        outcome: OUTCOME.DEFERRED,
        origin: null,
        pushes: { origin: 1, mirror: 0 },
        phase: 'origin-readback-after-push',
      });
      expect(result.reason).toContain('disagree');
      expect(fixture.tip('origin')).toBe(fixture.candidate);
      expect(fixture.tip('mirror')).toBe(fixture.base);
      expect(git(fixture.work, ['--git-dir', secondGit, 'rev-parse', 'main'], fixture.env)).toBe(fixture.base);
      expect(pushesTo(fixture.calls(), ORIGIN_HOST)).toHaveLength(1);
      expect(fixture.guard).toMatchObject({ leases: 1, releases: 1 });
    });

    it('with credentials in what Git printed, records the failure without them', async () => {
      const fixture = createFixture();
      fixture.setMode({
        pushDrop: 'before',
        pushDropMessage:
          "fatal: unable to access 'https://deploy:ghp_0123456789abcdefghijklmnopqrstuvwxyz12@example.invalid/r.git/': Connection reset by peer",
      });

      const failure = await run(fixture).catch((error) => error);

      expect(failure.message).toContain('Connection reset by peer');
      expect(failure.message).not.toContain('ghp_0123');
      expect(failure.message).not.toContain('deploy:');
    });

    it.each([
      ['dropped after the update', { pushDrop: 'after' }, 'candidate', 'the origin push failed'],
      ['reported success', {}, 'candidate', 'the origin push reported success'],
      ['dropped before the update', { pushDrop: 'before' }, 'base', 'the origin push failed'],
    ])(
      'push %s and the readback then fails: unknown, deferred, no second push, the mirror untouched',
      async (_name, mode, expectedTip, wording) => {
        const fixture = createFixture();
        fixture.setMode({ ...mode, pushDropHost: ORIGIN_HOST, readsFailAfterPush: true });

        const result = await run(fixture);

        expect(result).toMatchObject({
          outcome: OUTCOME.DEFERRED,
          origin: null,
          pushes: { origin: 1, mirror: 0 },
          phase: 'origin-readback-after-push',
        });
        expect(exitCodeFor(result.outcome)).toBe(75);
        expect(result.reason).toContain(wording);
        expect(result.reason).toContain('UNKNOWN');
        expect(result.reason).toContain('No further push was made');
        expect(pushesTo(fixture.calls(), ORIGIN_HOST)).toHaveLength(1);
        expect(pushesTo(fixture.calls(), MIRROR_HOST)).toHaveLength(0);
        // The server's real state, which the client could not read: accepted or not, as the drop dictates.
        expect(fixture.tip('origin')).toBe(expectedTip === 'candidate' ? fixture.candidate : fixture.base);
        expect(fixture.tip('mirror')).toBe(fixture.base);
        expect(fixture.guard).toMatchObject({ leases: 1, releases: 1 });
      }
    );

    it('and a rerun once reads work again reads the live tip first: it pushes the mirror only, never origin again', async () => {
      const fixture = createFixture();
      fixture.setMode({ pushDrop: 'after', pushDropHost: ORIGIN_HOST, readsFailAfterPush: true });
      const first = await run(fixture);
      expect(first.outcome).toBe(OUTCOME.DEFERRED);

      fixture.setMode({});
      const second = await run(fixture);

      expect(second).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 0, mirror: 1 } });
      expect(pushesTo(fixture.calls(), ORIGIN_HOST)).toHaveLength(1);
      expect(pushesTo(fixture.calls(), MIRROR_HOST)).toHaveLength(1);
      expect(fixture.tip('mirror')).toBe(fixture.candidate);
    });

    it('a read that fails BEFORE any push is the old behaviour: it throws, and nothing was pushed', async () => {
      const fixture = createFixture();
      fixture.setMode({ readsFail: true, readsFailHost: ORIGIN_HOST });

      const failure = await run(fixture).catch((error) => error);

      expect(failure.message).toContain('Connection closed by remote host');
      expect(pushesTo(fixture.calls(), ORIGIN_HOST)).toHaveLength(0);
      expect(pushesTo(fixture.calls(), MIRROR_HOST)).toHaveLength(0);
      expect(fixture.guard).toMatchObject({ leases: 1, releases: 1, ciWaits: 0 });
    });
  });
});
