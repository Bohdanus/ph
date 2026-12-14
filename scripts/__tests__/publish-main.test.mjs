import { describe, expect, it } from 'vitest';
import { describeError, describeOutcome, describeTransport, parseArgs, publishMain } from '../publish-main.mjs';
import { OUTCOME } from '../lib/publication-guard.mjs';

/** A guard that never touches the network or the lease: the existing cases are about the push protocol. */
const readyGuard = {
  lease: async () => ({ ok: true, release: async () => {} }),
  waitForCi: async () => ({ outcome: 'READY' }),
};

const ORIGIN = 'a'.repeat(40);
const MIRROR = 'b'.repeat(40);
const REVIEWED = 'c'.repeat(40);
const ADVANCED = 'd'.repeat(40);

function createHarness({
  origin = ORIGIN,
  mirror = ORIGIN,
  ancestry = [
    [ORIGIN, REVIEWED],
    [ORIGIN, ORIGIN],
  ],
  onPush,
} = {}) {
  const remoteTips = { origin, mirror };
  const fetchedRefs = new Map();
  const calls = [];
  const pushes = [];
  const ancestryPairs = new Set(ancestry.map(([older, newer]) => `${older}:${newer}`));

  const git = (args, { cwd } = {}) => {
    calls.push({ args, cwd });
    const [command, first, second] = args;
    if (command === 'rev-parse' && args[1] === '--verify') {
      const ref = args[2];
      if (ref.endsWith('^{commit}')) {
        const name = ref.slice(0, -'^{commit}'.length);
        return fetchedRefs.get(name) ?? name;
      }
    }
    if (command === 'ls-remote') {
      const remote = args[2];
      return `${remoteTips[remote]}\trefs/heads/main`;
    }
    if (command === 'fetch') {
      const remote = args[3];
      const [, ref] = args[4].split(':');
      fetchedRefs.set(ref, remoteTips[remote]);
      return '';
    }
    if (command === 'update-ref' && first === '-d') {
      fetchedRefs.delete(second);
      return '';
    }
    if (command === 'push') {
      const remote = first;
      const [sha, ref] = second.split(':');
      pushes.push({ remote, sha, ref });
      if (onPush) onPush({ remote, sha, remoteTips, pushes });
      remoteTips[remote] = sha;
      return '';
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };

  const gitResult = (args) => {
    calls.push({ args });
    if (args[0] !== 'merge-base' || args[1] !== '--is-ancestor') {
      throw new Error(`unexpected gitResult call: ${args.join(' ')}`);
    }
    return { status: ancestryPairs.has(`${args[2]}:${args[3]}`) ? 0 : 1, stdout: '', stderr: '' };
  };

  // No ssh here: the unit harness has no transport to resolve. scripts/__tests__/publish-main-ssh.test.mjs runs the real one.
  const keepalive = () => ({ applied: false, code: 'unit-harness', reason: 'the unit harness has no ssh transport' });

  return { calls, fetchedRefs, git, gitResult, pushes, remoteTips, guard: readyGuard, keepalive };
}

describe('parseArgs', () => {
  it('accepts only a full reviewed commit SHA', () => {
    expect(parseArgs(['--sha', REVIEWED])).toEqual({ sha: REVIEWED });
    expect(parseArgs(['--sha', REVIEWED.toUpperCase()])).toEqual({ sha: REVIEWED });
    expect(() => parseArgs(['--sha', 'abc123'])).toThrow(/usage:/);
    expect(() => parseArgs(['--sha', REVIEWED, '--force'])).toThrow(/usage:/);
  });
});

describe('publishMain', () => {
  it('publishes the pinned SHA to origin before mirror and verifies both', async () => {
    const harness = createHarness();

    await expect(publishMain(REVIEWED, { cwd: '/repo', dependencies: harness })).resolves.toMatchObject({
      outcome: OUTCOME.PUBLISHED,
      sha: REVIEWED,
      origin: REVIEWED,
      mirror: REVIEWED,
      pushes: { origin: 1, mirror: 1 },
    });

    expect(harness.pushes).toEqual([
      { remote: 'origin', sha: REVIEWED, ref: 'refs/heads/main' },
      { remote: 'mirror', sha: REVIEWED, ref: 'refs/heads/main' },
    ]);
    expect([...harness.fetchedRefs]).toEqual([]);
  });

  it('does nothing when both live remotes already contain the reviewed SHA', async () => {
    const harness = createHarness({
      origin: REVIEWED,
      mirror: REVIEWED,
      ancestry: [[REVIEWED, REVIEWED]],
    });

    await expect(publishMain(REVIEWED, { dependencies: harness })).resolves.toMatchObject({
      outcome: OUTCOME.ALREADY_DELIVERED,
      sha: REVIEWED,
      origin: REVIEWED,
      mirror: REVIEWED,
      pushes: { origin: 0, mirror: 0 },
    });
    expect(harness.pushes).toEqual([]);
  });

  it('refuses mirror-only history before any push', async () => {
    const harness = createHarness({
      mirror: MIRROR,
      ancestry: [[ORIGIN, REVIEWED]],
    });

    await expect(publishMain(REVIEWED, { dependencies: harness })).rejects.toThrow(/mirror\/main contains commits/);
    expect(harness.pushes).toEqual([]);
  });

  it('refuses a reviewed SHA that does not contain live origin/main', async () => {
    const harness = createHarness({ ancestry: [[ORIGIN, ORIGIN]] });

    await expect(publishMain(REVIEWED, { dependencies: harness })).rejects.toThrow(/origin\/main is not an ancestor/);
    expect(harness.pushes).toEqual([]);
  });

  it('refuses when a remote changes between live-tip read and fetch', async () => {
    let fetches = 0;
    const harness = createHarness();
    const git = (args, options) => {
      if (args[0] === 'fetch' && ++fetches === 1) {
        harness.remoteTips.origin = ADVANCED;
        harness.remoteTips.mirror = ADVANCED;
      }
      return harness.git(args, options);
    };

    await expect(publishMain(REVIEWED, { dependencies: { ...harness, git } })).rejects.toThrow(
      /changed between ls-remote and fetch/
    );
    expect(harness.pushes).toEqual([]);
  });

  it('does not update mirror when the origin push fails', async () => {
    const harness = createHarness();
    const git = (args, options) => {
      if (args[0] === 'push' && args[1] === 'origin') throw new Error('permission denied');
      return harness.git(args, options);
    };

    await expect(publishMain(REVIEWED, { dependencies: { ...harness, git } })).rejects.toThrow(/origin push failed/);
    expect(harness.pushes).toEqual([]);
    expect(harness.remoteTips).toEqual({ origin: ORIGIN, mirror: ORIGIN });
  });

  it('leaves mirror untouched if its live tip moves after the origin push', async () => {
    const harness = createHarness({
      onPush: ({ remote, remoteTips }) => {
        if (remote === 'origin') remoteTips.mirror = ADVANCED;
      },
    });

    await expect(publishMain(REVIEWED, { dependencies: harness })).rejects.toThrow(
      /mirror\/main moved during publication/
    );
    expect(harness.pushes.map(({ remote }) => remote)).toEqual(['origin']);
    expect(harness.remoteTips).toEqual({ origin: REVIEWED, mirror: ADVANCED });
  });
});

describe('the SSH keepalive hand-off (PEWORK-268)', () => {
  /** A harness whose git records the options of every call, and a keepalive that records what it was asked. */
  const recording = (keepalive) => {
    const harness = createHarness();
    const seen = [];
    const asked = [];
    const git = (args, options) => {
      seen.push({ args, options });
      return harness.git(args, options);
    };
    return {
      harness,
      seen,
      asked,
      dependencies: { ...harness, git, keepalive: (...a) => (asked.push(a.join(':')), keepalive(...a)) },
    };
  };
  const remoteOf = (args) =>
    args[0] === 'push' ? args[1] : args[0] === 'ls-remote' ? args[2] : args[0] === 'fetch' ? args[3] : null;
  const plan = (remote, operation) => ({
    applied: true,
    source: 'default',
    added: ['ServerAliveInterval=15'],
    env: { GIT_SSH_COMMAND: `ssh ${operation}` },
  });

  it('gives origin ls-remote, fetch and push the planned environment merged over the one it was given, and nothing else anything', async () => {
    const { seen, asked, dependencies } = recording(plan);

    await publishMain(REVIEWED, { cwd: '/repo', env: { PATH: '/p' }, dependencies });

    const remoteCalls = seen.filter(({ args }) => remoteOf(args) !== null);
    expect(remoteCalls.length).toBeGreaterThan(6);
    for (const { args, options } of remoteCalls) {
      const remote = remoteOf(args);
      if (remote === 'mirror') {
        expect(options, args.join(' ')).toEqual({ cwd: '/repo' });
      } else {
        const operation = args[0] === 'push' ? 'push' : 'fetch';
        expect(options, args.join(' ')).toEqual({
          cwd: '/repo',
          env: { PATH: '/p', GIT_SSH_COMMAND: `ssh ${operation}` },
        });
      }
    }
    for (const { args, options } of seen.filter(({ args }) => remoteOf(args) === null)) {
      expect(options.env, args.join(' ')).toBeUndefined();
    }
    // Resolved once per operation, never for the mirror, however many calls follow.
    expect(asked.sort()).toEqual(['origin:fetch', 'origin:push']);
  });

  it('leaves every call as it was when nothing applies', async () => {
    const { seen, dependencies } = recording(() => ({ applied: false, code: 'not-ssh-url', reason: 'x' }));

    const result = await publishMain(REVIEWED, { cwd: '/repo', dependencies });

    for (const { options } of seen) expect(options).toEqual({ cwd: '/repo' });
    expect(result.transport).toEqual({
      origin: {
        fetch: { applied: false, code: 'not-ssh-url', reason: 'x' },
        push: { applied: false, code: 'not-ssh-url', reason: 'x' },
      },
    });
  });

  it('never lets a keepalive that cannot be worked out stop a publication', async () => {
    const { harness, dependencies } = recording(() => {
      throw new Error('spawn git ENOENT');
    });

    const result = await publishMain(REVIEWED, { cwd: '/repo', dependencies });

    expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 1, mirror: 1 } });
    expect(result.transport.origin.push).toEqual({ applied: false, code: 'resolve-error', reason: 'spawn git ENOENT' });
    expect(harness.pushes).toHaveLength(2);
  });

  it('reads the origin ref back once after a push that failed but was accepted, and carries on from that read', async () => {
    const harness = createHarness();
    let pushed = false;
    let readsAfterPush = 0;
    const git = (args, options) => {
      if (args[0] === 'push' && args[1] === 'origin') {
        harness.git(args, options);
        pushed = true;
        throw new Error('connection lost after the update');
      }
      if (pushed && args[0] === 'ls-remote' && args[2] === 'origin') {
        readsAfterPush += 1;
        // The first read after the push is the readback; the next one is the ordinary check before the mirror leg.
        if (readsAfterPush === 2) throw new Error('origin ls-remote down');
      }
      return harness.git(args, options);
    };

    // The readback already proved the update was accepted, so a failure of the NEXT read is not "unknown whether the
    // push worked" and is not reported as a push that "reported success": it is the plain read failure it always was.
    await expect(publishMain(REVIEWED, { cwd: '/repo', dependencies: { ...harness, git } })).rejects.toThrow(
      /origin ls-remote down/
    );
    expect(harness.pushes.map(({ remote }) => remote)).toEqual(['origin']);
    expect(harness.remoteTips).toEqual({ origin: REVIEWED, mirror: ORIGIN });
  });

  it('reports the outcome with the pushes that actually ran, and the phase when there is one', () => {
    const base = { sha: REVIEWED, reason: 'why' };
    expect(describeOutcome({ ...base, outcome: OUTCOME.PUBLISHED, pushes: { origin: 1, mirror: 1 } })).toBe(
      `PUBLISHED: origin/main and mirror/main at ${REVIEWED} (pushes: origin 1, mirror 1)`
    );
    expect(describeOutcome({ ...base, outcome: OUTCOME.BUSY, pushes: { origin: 0, mirror: 0 } })).toBe(
      `BUSY: why (candidate ${REVIEWED.slice(0, 9)}; pushes: none)`
    );
    expect(
      describeOutcome({
        ...base,
        outcome: OUTCOME.DEFERRED,
        pushes: { origin: 1, mirror: 0 },
        phase: 'origin-readback-after-push',
      })
    ).toBe(
      `DEFERRED: why (candidate ${REVIEWED.slice(0, 9)}; pushes: origin 1, mirror 0; phase: origin-readback-after-push)`
    );
    // A mirror leg that failed after origin was published is not "none".
    expect(describeOutcome({ ...base, outcome: OUTCOME.MIRROR_PENDING, pushes: { origin: 1, mirror: 1 } })).toContain(
      'pushes: origin 1, mirror 1'
    );
  });

  it('reports an error as one line, with the phase when it names one', () => {
    const phased = Object.assign(new Error('origin push failed'), { phase: 'origin-push' });
    expect(describeError(phased)).toBe('publish-main: [origin-push] origin push failed');
    expect(describeError(new Error('plain'))).toBe('publish-main: plain');
    expect(describeError('text')).toBe('publish-main: text');
    expect(describeError(undefined)).toBe('publish-main: undefined');
  });

  it('reports the transport on one line, and nothing when origin was never contacted', () => {
    expect(describeTransport({})).toBeNull();
    expect(describeTransport(undefined)).toBeNull();
    expect(
      describeTransport({
        origin: {
          push: {
            applied: true,
            source: 'core.sshCommand',
            added: ['ServerAliveInterval=15', 'ServerAliveCountMax=6'],
          },
          fetch: { applied: false, code: 'not-ssh-url', reason: 'x' },
        },
      })
    ).toBe(
      'ssh keepalive, origin: read not applied (not-ssh-url); push applied (ServerAliveInterval=15, ServerAliveCountMax=6; on core.sshCommand)'
    );
  });
});
