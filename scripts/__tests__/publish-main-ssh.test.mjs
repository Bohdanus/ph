import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { exitCodeFor, OUTCOME } from '../lib/publication-guard.mjs';
import { publishMain } from '../publish-main.mjs';
import { resolveKeepalive } from '../lib/ssh-origin-keepalive.mjs';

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
if (command === null) process.exit(0); // a -G probe of the variant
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
    dependencies: { guard: over.guard ?? fixture.guard },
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
      expect(result.transport).toEqual({
        origin: {
          fetch: { applied: true, source: 'default', added: KEEPALIVE },
          push: { applied: true, source: 'default', added: KEEPALIVE },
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
        `ssh keepalive, origin: read applied (${KEEPALIVE.join(', ')}; on default)`,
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
      expect(result.transport.origin.push).toEqual({ applied: true, source: 'GIT_SSH_COMMAND', added: [KEEP_COUNT] });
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
      expect(pushCalls.map((call) => call.command.split(' ')[0])).toEqual(['git-receive-pack']);
      expect(keepaliveOptions(pushCalls[0])).toEqual(KEEPALIVE);

      const fetchOnly = createFixture();
      fetchOnly.git(['config', 'remote.origin.pushurl', fetchOnly.originGit]);
      const fetchResult = await run(fetchOnly);
      expect(fetchResult.outcome).toBe(OUTCOME.PUBLISHED);
      expect(fetchResult.transport.origin.fetch.applied).toBe(true);
      expect(fetchResult.transport.origin.push).toMatchObject({ applied: false, code: 'not-ssh-url' });
      const reads = onHost(fetchOnly.calls(), ORIGIN_HOST);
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
