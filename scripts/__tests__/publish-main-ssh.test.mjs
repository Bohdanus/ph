import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { exitCodeFor, OUTCOME } from '../lib/publication-guard.mjs';
import { describeTransport, publishMain as publishMainOnHostDisk } from '../publish-main.mjs';
import { commandLineKeepalive, resolveKeepalive } from '../lib/ssh-origin-keepalive.mjs';

vi.setConfig({ testTimeout: 120000 });

// The temp-space preflight reads the free space of the host's disk, which this suite is not about: every publication
// here gets a healthy answer by default, so the suite passes on a nearly full disk. A test that is about the
// preflight passes its own `tmpSpace` in `dependencies`, which wins.
const publishMain = (sha, options = {}) =>
  publishMainOnHostDisk(sha, { ...options, dependencies: { tmpSpace: () => ({ ok: true }), ...options.dependencies } });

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
// The gate has its own suite (publication-batch.test.mjs); this one is about the SSH transport.
const passingGate = async () => ({ status: 0 });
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
    PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
    HOME: home,
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    FAKE_SSH_DIR: state,
  };
  const originGit = path.join(root, 'origin.git');
  const mirrorGit = path.join(root, 'mirror.git');
  const work = path.join(root, 'work');
  const prePushArgs = path.join(state, 'pre-push-args');
  const prePushInput = path.join(state, 'pre-push-input');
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
  // Exercise the real isolated transport's source-hook handoff without running the full gate.
  writeFileSync(
    path.join(hooks, 'pre-push'),
    `#!/bin/sh\nprintf '%s\\n' "$1" "$2" >> "${prePushArgs}"\ncat >> "${prePushInput}"\n`,
    { mode: 0o755 }
  );

  const fixture = {
    base,
    candidate,
    env,
    state,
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
    dependencies: { guard: over.guard ?? fixture.guard, gate: passingGate },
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

// Two skip conditions, declared one per describe so the Windows inventory in e2e-timeout-contract sees the platform one:
// no POSIX ssh stub or real ssh runs on Windows, and a machine with no OpenSSH client has no oracle to ask.
describe.skipIf(process.platform === 'win32')(
  'the reading of the command line, against real OpenSSH as the oracle',
  () => {
    describe.skipIf(!HAS_OPENSSH)('with an OpenSSH client on PATH', () => {
      // The module judges from the command line alone and executes nothing. Here, and only here, the real ssh is run with
      // `-G` against an ssh_config of the test's own (no Match exec) that contradicts the command on purpose, to see whether
      // that reading is true: the first value on the command line is what ssh uses.
      const HOSTILE =
        'Host *\n  ServerAliveInterval 0\n  ServerAliveCountMax 1\nHost example.invalid\n  ServerAliveInterval 7\n';
      const config = () => {
        const root = mkdtempSync(path.join(tmpdir(), 'ph-ssh-g-'));
        roots.push(root);
        const dir = path.join(root, 'dir with space');
        mkdirSync(dir);
        const file = path.join(dir, 'config');
        writeFileSync(file, HOSTILE);
        return file;
      };
      /** What the real ssh reports for the command, or null when it refuses it. */
      const asked = (command) => {
        const result = spawnSync('sh', ['-c', `${command} -G "$@"`, 'sh', 'git@example.invalid'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (result.status !== 0) return null;
        const read = (key) => Number(new RegExp(`^${key} (\\d+)$`, 'm').exec(result.stdout)?.[1]);
        return { interval: read('serveraliveinterval'), countMax: read('serveralivecountmax') };
      };
      /** What the module says and what ssh says; the module must never say anything ssh does not bear out. */
      const compare = (file, body) => {
        const command = `ssh -F "${file}" ${body}`;
        const verdict = commandLineKeepalive(command);
        const truth = asked(command);
        if (truth !== null) {
          if (verdict.interval !== null) expect(truth.interval, command).toBe(verdict.interval);
          if (verdict.countMax !== null) expect(truth.countMax, command).toBe(verdict.countMax);
          if (verdict.status === 'effective') expect(truth.interval > 0 && truth.countMax > 0, command).toBe(true);
          if (verdict.status === 'ineffective')
            expect(truth.interval === 0 || truth.countMax === 0, command).toBe(true);
        }
        return { verdict, truth };
      };

      it.each([
        [
          'both on the command line: no Host block of the configuration can override them',
          '-o ServerAliveInterval=15 -o ServerAliveCountMax=6',
          'effective',
        ],
        ['glued to -o', '-oServerAliveInterval=15 -oServerAliveCountMax=6', 'effective'],
        ['in the space and spaced = forms', `-o "ServerAliveInterval 15" -o 'ServerAliveCountMax = 6'`, 'effective'],
        ['in any case', '-o serveraliveinterval=9 -o SERVERALIVECOUNTMAX=2', 'effective'],
        [
          'behind other flags',
          '-4 -vq -i /dev/null -p 22 -o ServerAliveInterval=15 -o ServerAliveCountMax=6',
          'effective',
        ],
        [
          'an earlier zero wins over what is appended',
          '-o ServerAliveInterval=0 -o ServerAliveInterval=15 -o ServerAliveCountMax=6',
          'ineffective',
        ],
        [
          'the first value wins in the other order too',
          '-o ServerAliveInterval=15 -o ServerAliveInterval=0 -o ServerAliveCountMax=6',
          'effective',
        ],
        [
          'an earlier zero miss count',
          '-o ServerAliveCountMax=0 -o ServerAliveInterval=15 -o ServerAliveCountMax=6',
          'ineffective',
        ],
        [
          'an earlier zero inside a flag cluster',
          '-4o ServerAliveInterval=0 -o ServerAliveInterval=15 -o ServerAliveCountMax=6',
          'ineffective',
        ],
        ['a lone zero interval', '-o ServerAliveInterval=0', 'ineffective'],
        [
          'only the interval: the configuration still decides the miss count, so nothing is claimed',
          '-o ServerAliveInterval=15',
          'unknown',
        ],
        ['nothing: the configuration decides', '', 'unknown'],
        [
          'a time with a unit, which ssh accepts and the reader does not read',
          '-o ServerAliveInterval=15s -o ServerAliveCountMax=6',
          'unknown',
        ],
      ])('%s', (_name, body, status) => {
        const { verdict, truth } = compare(config(), body);
        expect(verdict.status).toBe(status);
        expect(truth).not.toBeNull();
      });

      it('the configuration does decide what the command line leaves open (so unknown was the honest answer)', () => {
        const { verdict, truth } = compare(config(), '-o ServerAliveInterval=15');
        expect(verdict.status).toBe('unknown');
        expect(truth).toEqual({ interval: 15, countMax: 1 });
      });

      it('is never contradicted by ssh over 150 generated command lines, and says something about most of them', () => {
        const file = config();
        let seed = 20261214;
        const random = (n) => {
          seed = (seed * 1103515245 + 12345) % 2147483648;
          return seed % n;
        };
        const number = () => ['0', '1', '5', '15', '30', '40'][random(6)];
        const parts = [
          () => `-o ServerAliveInterval=${number()}`,
          () => `-oServerAliveCountMax=${number()}`,
          () => `-o "ServerAliveInterval ${number()}"`,
          () => `-o serveralivecountmax=${number()}`,
          () => `-4o ServerAliveInterval=${number()}`,
          () => `-o ServerAliveInterval=${number()}s`,
          () => '-4',
          () => '-vq',
          () => '-i /dev/null',
          () => '-p 22',
          () => '-o StrictHostKeyChecking=no',
          () => '-oBatchMode=yes',
        ];
        let said = 0;
        for (let n = 0; n < 150; n += 1) {
          const body = Array.from({ length: 1 + random(5) }, () => parts[random(parts.length)]()).join(' ');
          const { verdict } = compare(file, body);
          if (verdict.status !== 'unknown') said += 1;
        }
        expect(said).toBeGreaterThan(30);
      });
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

      const hookArgs = readFileSync(path.join(fixture.state, 'pre-push-args'), 'utf8').trim().split(/\r?\n/);
      expect(hookArgs).toHaveLength(4);
      expect(hookArgs).toContain(`${ORIGIN_HOST}:${fixture.originGit}`);
      expect(hookArgs).toContain(`${MIRROR_HOST}:${fixture.mirrorGit}`);
      const hookInput = readFileSync(path.join(fixture.state, 'pre-push-input'), 'utf8');
      expect(hookInput).toContain(fixture.candidate);
      expect(hookInput).toContain('refs/heads/main');

      // The report says what was done, and nothing that could carry a secret.
      const verdict = { status: 'effective', interval: 15, countMax: 6, basis: 'command line' };
      expect(result.transport).toEqual({
        origin: {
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
        dependencies: { guard: fixture.guard, gate: passingGate },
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
      fixture.git(['push', '--no-verify', '-q', 'origin', `${fixture.candidate}:refs/heads/main`]);
      fixture.git(['push', '--no-verify', '-q', 'mirror', `${fixture.candidate}:refs/heads/main`]);
      const before = pushesTo(fixture.calls(), ORIGIN_HOST).length;

      const result = await run(fixture);

      expect(result).toMatchObject({ outcome: OUTCOME.ALREADY_DELIVERED, pushes: { origin: 0, mirror: 0 } });
      expect(pushesTo(fixture.calls(), ORIGIN_HOST)).toHaveLength(before);
      expect(fixture.guard).toMatchObject({ leases: 1, ciWaits: 0 });
    });

    it('prints one outcome line and one transport line from the command line, with exit status 0', () => {
      const fixture = createFixture();
      fixture.git(['push', '--no-verify', '-q', 'origin', `${fixture.candidate}:refs/heads/main`]);
      fixture.git(['push', '--no-verify', '-q', 'mirror', `${fixture.candidate}:refs/heads/main`]);

      // A real child process reads the real disk: a zero floor keeps this about the output, not the host's free space.
      const cli = spawnSync(process.execPath, [path.resolve('scripts/publish-main.mjs'), '--sha', fixture.candidate], {
        cwd: fixture.work,
        env: { ...fixture.env, PH_PUBLISH_TMP_FLOOR_BYTES: '0' },
        encoding: 'utf8',
      });

      expect(cli.status).toBe(0);
      expect(cli.stderr).toBe('');
      expect(cli.stdout.trim().split('\n')).toEqual([
        `ALREADY-DELIVERED: origin/main and mirror/main both contain the reviewed commit (candidate ${fixture.candidate.slice(0, 9)}; pushes: none)`,
        // The push transport is named too: an already delivered answer is confirmed at the push endpoint.
        `ssh keepalive, origin: ${['push']
          .map(
            (label) => `${label} applied (${KEEPALIVE.join(', ')}; on default), effective on the command line (15s x 6)`
          )
          .join('; ')}`,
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
        effective: { status: 'effective', interval: 30, countMax: 6, basis: 'command line' },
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
      // The mirror leg is the ordinary SSH one, unchanged.
      expect(pushesTo(fixture.calls(), MIRROR_HOST)).toHaveLength(1);
      for (const call of onHost(fixture.calls(), MIRROR_HOST)) expect(keepaliveOptions(call)).toEqual([]);
    });

    it('uses the push URL for all reads and pushes, even when the fetch URL has another transport', async () => {
      const pushOnly = createFixture();
      pushOnly.git(['remote', 'set-url', 'origin', pushOnly.originGit]);
      pushOnly.git(['remote', 'set-url', '--push', 'origin', `${ORIGIN_HOST}:${pushOnly.originGit}`]);
      const pushResult = await run(pushOnly);
      expect(pushResult.outcome).toBe(OUTCOME.PUBLISHED);
      expect(pushResult.transport.origin.push.applied).toBe(true);
      const pushCalls = onHost(pushOnly.calls(), ORIGIN_HOST);
      expect(pushCalls.some((call) => call.command?.startsWith('git-receive-pack'))).toBe(true);
      expect(pushCalls.some((call) => call.command?.startsWith('git-upload-pack'))).toBe(true);
      for (const call of pushCalls) expect(keepaliveOptions(call)).toEqual(KEEPALIVE);

      const fetchOnly = createFixture();
      fetchOnly.git(['config', 'remote.origin.pushurl', fetchOnly.originGit]);
      const fetchResult = await run(fetchOnly);
      expect(fetchResult.outcome).toBe(OUTCOME.PUBLISHED);
      expect(fetchResult.transport.origin.push).toMatchObject({ applied: false, code: 'not-ssh-url' });
      expect(onHost(fetchOnly.calls(), ORIGIN_HOST)).toEqual([]);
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

  describe('whether the keepalive is effective, judged from the command line (PEMSG-1466/1638, 1832)', () => {
    it('an earlier setting in the same command wins: reported INEFFECTIVE, with the values, and the publication still goes ahead', async () => {
      const fixture = createFixture();

      const result = await run(fixture, { env: { ...fixture.env, GIT_SSH_COMMAND: 'ssh -o ServerAliveInterval=0' } });

      expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 1, mirror: 1 } });
      expect(result.transport.origin.push).toEqual({
        applied: true,
        source: 'GIT_SSH_COMMAND',
        added: [KEEP_COUNT],
        effective: { status: 'ineffective', interval: 0, countMax: 6, basis: 'command line' },
      });
      expect(describeTransport(result.transport)).toContain('INEFFECTIVE on the command line (interval 0s, count 6)');
    });

    it('says "unread" for a value the command line did not reach, never null or undefined', () => {
      const transport = {
        origin: {
          push: {
            applied: true,
            source: 'GIT_SSH_COMMAND',
            added: [],
            effective: { status: 'ineffective', interval: null, countMax: 0, basis: 'command line' },
          },
        },
      };
      expect(describeTransport(transport)).toContain('INEFFECTIVE on the command line (interval unread, count 0)');
    });

    it('a command line that does not settle it is reported as unverified, never as effective', async () => {
      const fixture = createFixture();

      const result = await run(fixture, { env: { ...fixture.env, GIT_SSH_COMMAND: 'ssh -Z' } });

      expect(result.outcome).toBe(OUTCOME.PUBLISHED);
      expect(result.transport.origin.push.effective).toEqual({
        status: 'unknown',
        interval: null,
        countMax: null,
        basis: 'command line',
      });
      expect(describeTransport(result.transport)).toContain('effectiveness unverified');
    });

    it('judges without running ssh: every ssh call of the whole publication is an operation of its own, none a -G or a bare probe', async () => {
      const fixture = createFixture();

      await run(fixture);

      const calls = fixture.calls();
      expect(calls.length).toBeGreaterThan(4);
      for (const call of calls) {
        expect(call.argv, call.argv.join(' ')).not.toContain('-G');
        expect(call.command, call.argv.join(' ')).not.toBeNull();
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

      const result = await run(fixture);

      expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, disposition: 'UNKNOWN', phase: 'origin-push' });
      expect(result.reason).toContain('Connection reset by peer');
      expect(result.reason).toContain('may have been accepted and reset');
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
      // Preflight and readback all use the same push endpoint (PEWORK-410).
      expect(readbacks.length).toBeGreaterThan(2);
      for (const readback of readbacks) expect(keepaliveOptions(readback)).toEqual(KEEPALIVE);
    });

    it('refuses two push endpoints before a gate or push', async () => {
      const fixture = createFixture();
      const secondGit = path.join(path.dirname(fixture.work), 'second.git');
      git(path.dirname(fixture.work), ['init', '-q', '--bare', secondGit], fixture.env);
      git(fixture.work, ['push', '--no-verify', '-q', secondGit, `${fixture.base}:refs/heads/main`], fixture.env);
      fixture.git(['remote', 'set-url', '--push', 'origin', `${ORIGIN_HOST}:${fixture.originGit}`]);
      fixture.git(['remote', 'set-url', '--add', '--push', 'origin', `${SECOND_HOST}:${secondGit}`]);

      await expect(run(fixture)).rejects.toThrow(/exactly one push URL/);
      expect(fixture.tip('origin')).toBe(fixture.base);
      expect(fixture.tip('mirror')).toBe(fixture.base);
      expect(pushesTo(fixture.calls(), ORIGIN_HOST)).toHaveLength(0);
      expect(fixture.guard).toMatchObject({ leases: 1, releases: 1, ciWaits: 0 });
    });

    it('with credentials in what Git printed, records the failure without them', async () => {
      const fixture = createFixture();
      fixture.setMode({
        pushDrop: 'before',
        pushDropMessage:
          "fatal: unable to access 'https://deploy:ghp_0123456789abcdefghijklmnopqrstuvwxyz12@example.invalid/r.git/': Connection reset by peer",
      });

      const result = await run(fixture);

      expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, disposition: 'UNKNOWN' });
      expect(result.reason).toContain('Connection reset by peer');
      expect(result.reason).not.toContain('ghp_0123');
      expect(result.reason).not.toContain('deploy:');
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
