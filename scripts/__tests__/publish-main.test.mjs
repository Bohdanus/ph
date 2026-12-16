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
const PUSH_URL = 'ssh://push.example.invalid/origin.git';
const MIRROR_URL = 'ssh://mirror.example.invalid/repo.git';
const ADVANCED = 'd'.repeat(40);

function createHarness({
  origin = ORIGIN,
  mirror = ORIGIN,
  ancestry = [
    [ORIGIN, REVIEWED],
    [ORIGIN, ORIGIN],
  ],
  onPush,
  pushUrlListing = null,
  pushEndpoints = {},
} = {}) {
  const remoteTips = { origin, mirror };
  // What an exact push URL answers; by default the default push URL is another name for origin's repository.
  const remoteName = (target) => (target === PUSH_URL ? 'origin' : target === MIRROR_URL ? 'mirror' : target);
  const tipOf = (target) => {
    if (target in pushEndpoints && pushes.length > 0) return pushEndpoints[target];
    return target === PUSH_URL
      ? remoteTips.origin
      : target === MIRROR_URL
        ? remoteTips.mirror
        : (remoteTips[target] ?? remoteTips.origin);
  };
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
      const named = tipOf(remote);
      if (named instanceof Error) throw named;
      return `${named}\trefs/heads/main`;
    }
    if (command === 'fetch') {
      const remote = remoteName(args[3]);
      const [, ref] = args[4].split(':');
      fetchedRefs.set(ref, remoteTips[remote]);
      return '';
    }
    if (command === 'update-ref' && first === '-d') {
      fetchedRefs.delete(second);
      return '';
    }
    if (command === 'push') {
      const remote = remoteName(first);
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
    if (args[0] === '-c') {
      const match = /^remote\.(.+)\.url=(.+)$/.exec(args[1]);
      return { status: 0, stdout: `${match[1]}\t${match[2]} (push)` };
    }
    if (args[0] === 'ls-remote' && args[1] === '--get-url') return { status: 0, stdout: args[2] };
    if (args[0] === 'remote' && args[1] === 'get-url') {
      const remote = args.at(-1);
      const url = remote === 'origin' ? PUSH_URL : MIRROR_URL;
      return (remote === 'origin' ? pushUrlListing : null) ?? { status: 0, stdout: `${url}\n`, stderr: '' };
    }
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
  it.each([
    ['the same single endpoint', { origin: [PUSH_URL], mirror: [PUSH_URL] }],
    ['a partially overlapping endpoint list', { origin: [PUSH_URL, MIRROR_URL], mirror: [MIRROR_URL] }],
  ])('refuses %s before any network call or gate', async (_label, endpoints) => {
    const harness = createHarness();
    const gateRuns = [];
    const guard = {
      ...readyGuard,
      waitForCi: async (...args) => {
        gateRuns.push(args);
        return { outcome: 'READY' };
      },
    };
    const gitResult = (args, options) => {
      if (args[0] === 'remote' && args[1] === 'get-url') {
        const remote = args.at(-1);
        return { status: 0, stdout: `${endpoints[remote].join('\n')}\n`, stderr: '' };
      }
      return harness.gitResult(args, options);
    };
    await expect(publishMain(REVIEWED, { dependencies: { ...harness, guard, gitResult } })).rejects.toThrow(
      /distinct push URLs/
    );
    expect(
      harness.calls.some(
        ({ args }) => ['fetch', 'push'].includes(args[0]) || (args[0] === 'ls-remote' && args[1] !== '--get-url')
      )
    ).toBe(false);
    expect(gateRuns).toEqual([]);
  });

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
      if (args[0] === 'push' && args[1] === PUSH_URL) throw new Error('permission denied');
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
  const remoteOf = (args) => {
    const target =
      args[0] === 'push' ? args[1] : args[0] === 'ls-remote' ? args[2] : args[0] === 'fetch' ? args[3] : null;
    return target === MIRROR_URL ? 'mirror' : target;
  };
  const plan = (remote, operation) => ({
    applied: true,
    source: 'default',
    added: ['ServerAliveInterval=15'],
    env: { GIT_SSH_COMMAND: `ssh ${operation}` },
  });

  it('uses the push transport for endpoint reads and the fetch transport for fetch', async () => {
    const { seen, asked, dependencies } = recording(plan);

    await publishMain(REVIEWED, { cwd: '/repo', env: { PATH: '/p' }, dependencies });

    const remoteCalls = seen.filter(({ args }) => remoteOf(args) !== null);
    expect(remoteCalls.length).toBeGreaterThan(6);
    for (const { args, options } of remoteCalls) {
      const remote = remoteOf(args);
      if (remote === 'mirror' || remote === MIRROR_URL) {
        expect(options, args.join(' ')).toEqual({ cwd: '/repo' });
      } else {
        const operation = 'push';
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
    expect(asked.sort()).toEqual(['origin:push']);
  });

  it('leaves every call as it was when nothing applies', async () => {
    const { seen, dependencies } = recording(() => ({ applied: false, code: 'not-ssh-url', reason: 'x' }));

    const result = await publishMain(REVIEWED, { cwd: '/repo', dependencies });

    for (const { options } of seen) expect(options).toEqual({ cwd: '/repo' });
    expect(result.transport).toEqual({
      origin: {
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

  it('reads the exact push endpoint back once after a push that failed but was accepted, and carries on from that read', async () => {
    const harness = createHarness();
    let pushed = false;
    const reads = [];
    const git = (args, options) => {
      if (args[0] === 'push' && args[1] === PUSH_URL) {
        harness.git(args, options);
        pushed = true;
        throw new Error('connection lost after the update');
      }
      if (pushed && args[0] === 'ls-remote') {
        reads.push(args[2]);
        // The first read after the push is the readback, of the push URL; the next is the ordinary check of `origin`.
        if (args[2] === MIRROR_URL) throw new Error('origin ls-remote down');
      }
      return harness.git(args, options);
    };

    // The readback already proved the update was accepted, so a failure of the NEXT read is not "unknown whether the
    // push worked" and is not reported as a push that "reported success": it is the plain read failure it always was.
    await expect(publishMain(REVIEWED, { cwd: '/repo', dependencies: { ...harness, git } })).rejects.toThrow(
      /origin ls-remote down/
    );
    expect(reads).toEqual([PUSH_URL, MIRROR_URL]);
    expect(harness.pushes.map(({ remote }) => remote)).toEqual(['origin']);
    expect(harness.remoteTips).toEqual({ origin: REVIEWED, mirror: ORIGIN });
  });

  describe('publication endpoint provenance', () => {
    it('reads and fetches the push endpoint even when the fetch remote points elsewhere', async () => {
      const harness = createHarness();
      await publishMain(REVIEWED, { dependencies: harness });
      const calls = harness.calls.map(({ args }) => args);
      expect(calls.filter((args) => args[0] === 'fetch').map((args) => args[3])).toEqual([PUSH_URL, MIRROR_URL]);
      expect(calls.filter((args) => args[0] === 'push').map((args) => args[1])).toEqual([PUSH_URL, MIRROR_URL]);
      expect(calls.some((args) => args[0] === 'ls-remote' && args[1] === '--exit-code' && args[2] === 'origin')).toBe(
        false
      );
    });

    it('refuses an endpoint change while waiting even when the new endpoint has the same tip', async () => {
      const harness = createHarness();
      let moved = false;
      const gitResult = (args, options) => {
        if (moved && args[0] === 'remote' && args.at(-1) === 'origin') {
          return { status: 0, stdout: 'ssh://replacement.invalid/repo.git\n' };
        }
        return harness.gitResult(args, options);
      };
      const guard = { ...readyGuard, waitForCi: async () => ((moved = true), { outcome: 'READY' }) };
      await expect(publishMain(REVIEWED, { dependencies: { ...harness, gitResult, guard } })).rejects.toThrow(
        /endpoints changed/
      );
      expect(harness.pushes).toEqual([]);
    });

    it('refuses split push endpoints before any push', async () => {
      const second = 'ssh://other.invalid/repo.git';
      const harness = createHarness({
        pushUrlListing: { status: 0, stdout: `${PUSH_URL}\n${second}\n` },
        pushEndpoints: { [second]: REVIEWED },
      });
      const git = (args, options) =>
        args[0] === 'ls-remote' && args[1] === '--exit-code' && args[2] === second
          ? `${REVIEWED}\trefs/heads/main`
          : harness.git(args, options);
      await expect(publishMain(REVIEWED, { dependencies: { ...harness, git } })).rejects.toThrow(/disagree/);
      expect(harness.pushes).toEqual([]);
    });

    it.each(['foo', 'ext::command', 'custom::target'])('refuses ambiguous or helper endpoint %s', async (url) => {
      const harness = createHarness({ pushUrlListing: { status: 0, stdout: `${url}\n` } });
      await expect(publishMain(REVIEWED, { dependencies: harness })).rejects.toThrow(/ambiguous/);
      expect(harness.pushes).toEqual([]);
    });

    it('refuses URLs that Git would rewrite for push', async () => {
      const harness = createHarness();
      const gitResult = (args, options) =>
        args[0] === '-c' ? { status: 0, stdout: 'different (push)' } : harness.gitResult(args, options);
      await expect(publishMain(REVIEWED, { dependencies: { ...harness, gitResult } })).rejects.toThrow(/URL rewriting/);
      expect(harness.pushes).toEqual([]);
    });

    it.each([
      ['an unreadable ref', ''],
      ['a malformed ref', 'short\trefs/heads/main'],
      ['another ref', `${REVIEWED}\trefs/heads/other`],
    ])('defers when %s is returned after a failed push', async (_label, answer) => {
      const harness = createHarness();
      let attempted = false;
      const git = (args, options) => {
        if (args[0] === 'push' && args[1] === PUSH_URL) {
          attempted = true;
          throw new Error('connection lost');
        }
        if (attempted && args[0] === 'ls-remote' && args[1] === '--exit-code' && args[2] === PUSH_URL) return answer;
        return harness.git(args, options);
      };
      const result = await publishMain(REVIEWED, { dependencies: { ...harness, git } });
      expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, origin: null, pushes: { origin: 1, mirror: 0 } });
    });

    it('accepts a failed push only when the exact endpoint reads back the candidate', async () => {
      const harness = createHarness();
      const git = (args, options) => {
        const result = harness.git(args, options);
        if (args[0] === 'push' && args[1] === PUSH_URL) throw new Error('connection lost');
        return result;
      };
      await expect(publishMain(REVIEWED, { dependencies: { ...harness, git } })).resolves.toMatchObject({
        outcome: OUTCOME.PUBLISHED,
        pushes: { origin: 1, mirror: 1 },
      });
    });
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
        },
      })
    ).toBe('ssh keepalive, origin: push applied (ServerAliveInterval=15, ServerAliveCountMax=6; on core.sshCommand)');
  });
});
