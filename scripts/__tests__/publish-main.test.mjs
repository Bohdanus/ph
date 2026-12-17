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
const MIRROR_PUSH_URL = 'ssh://push.example.invalid/mirror.git';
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
  const tipOf = (target) => {
    if (target in pushEndpoints) return pushEndpoints[target];
    if (target === PUSH_URL) return remoteTips.origin;
    return target === MIRROR_PUSH_URL ? remoteTips.mirror : remoteTips[target];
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
      const remote = args[3];
      const [, ref] = args[4].split(':');
      fetchedRefs.set(ref, tipOf(remote));
      return '';
    }
    if (command === 'update-ref' && first === '-d') {
      fetchedRefs.delete(second);
      return '';
    }
    if (command === 'push') {
      const remote = first === PUSH_URL ? 'origin' : first === MIRROR_PUSH_URL ? 'mirror' : first;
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
      return {
        status: 0,
        stdout: `${match[1]}	${match[2]} (push)
`,
        stderr: '',
      };
    }
    if (args[0] === 'ls-remote' && args[1] === '--get-url') {
      return { status: 0, stdout: args.at(-1) + '\n', stderr: '' };
    }
    if (args.join(' ') === 'remote get-url --push --all origin') {
      return pushUrlListing ?? { status: 0, stdout: `${PUSH_URL}\n`, stderr: '' };
    }
    if (args.join(' ') === 'remote get-url --push --all mirror') {
      return { status: 0, stdout: `${MIRROR_PUSH_URL}\n`, stderr: '' };
    }
    if (args[0] !== 'merge-base' || args[1] !== '--is-ancestor') {
      throw new Error(`unexpected gitResult call: ${args.join(' ')}`);
    }
    return { status: ancestryPairs.has(`${args[2]}:${args[3]}`) ? 0 : 1, stdout: '', stderr: '' };
  };

  // No ssh here: the unit harness has no transport to resolve. scripts/__tests__/publish-main-ssh.test.mjs runs the real one.
  const keepalive = () => ({ applied: false, code: 'unit-harness', reason: 'the unit harness has no ssh transport' });

  // The gate and its proof have their own suites (publication-batch.test.mjs); here they are counted stand-ins.
  const gateRuns = [];
  const gate = async (sha) => {
    gateRuns.push(sha);
    return { status: 0 };
  };
  let stored = null;
  const proof = {
    load: () => stored,
    save: (batch) => void (stored = structuredClone(batch)),
    retire: () => void (stored = null),
  };
  const destinations = () => {
    const urls = {};
    for (const remote of ['origin', 'mirror']) {
      const result = gitResult(['remote', 'get-url', '--push', '--all', remote]);
      if (result.status !== 0) throw new Error(`could not list the push URLs of ${remote}: ${result.stderr}`);
      urls[remote] = result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
    return urls;
  };
  const tree = (sha) => `tree-of-${sha}`;

  return {
    calls,
    fetchedRefs,
    git,
    gitResult,
    pushes,
    remoteTips,
    guard: readyGuard,
    keepalive,
    gate,
    gateRuns,
    proof,
    destinations,
    tree,
  };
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
    ['the same single endpoint', { origin: [PUSH_URL], mirror: [PUSH_URL] }, /distinct push URLs/],
    [
      'a partially overlapping endpoint list',
      { origin: [PUSH_URL, MIRROR_PUSH_URL], mirror: [MIRROR_PUSH_URL] },
      /exactly one push URL/,
    ],
  ])('refuses %s before any network call or gate', async (_label, endpoints, reason) => {
    const harness = createHarness();
    await expect(
      publishMain(REVIEWED, { dependencies: { ...harness, destinations: () => endpoints } })
    ).rejects.toThrow(reason);
    expect(
      harness.calls.some(
        ({ args }) => ['fetch', 'push'].includes(args[0]) || (args[0] === 'ls-remote' && args[1] !== '--get-url')
      )
    ).toBe(false);
    expect(harness.gateRuns).toEqual([]);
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

    await expect(publishMain(REVIEWED, { dependencies: { ...harness, git } })).resolves.toMatchObject({
      outcome: OUTCOME.DEFERRED,
      disposition: 'UNKNOWN',
      pushes: { origin: 1, mirror: 0 },
    });
    expect(harness.pushes).toEqual([]);
    expect(harness.remoteTips).toEqual({ origin: ORIGIN, mirror: ORIGIN });
  });

  it('sanitizes an ambiguous mirror transport failure', async () => {
    const harness = createHarness({
      onPush: ({ remote }) => {
        if (remote === 'mirror') throw new Error('failed https://user:secret@example.invalid/repo');
      },
    });
    const result = await publishMain(REVIEWED, { dependencies: harness });
    expect(result).toMatchObject({ outcome: OUTCOME.MIRROR_PENDING, disposition: 'UNKNOWN' });
    expect(result.reason).not.toContain('secret');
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

  // The re-read after the bounded CI wait is what stops a stale push. Each remote needs its own case: the
  // check compares both live tips, and a comparison that drops one leaves the other half green.
  it.each(['origin', 'mirror'])(
    'the %s tip moving during the CI wait defers before any push, and the one gate is not repeated',
    async (moving) => {
      // The tip moves from ORIGIN to ADVANCED, a fast-forward that is still an ancestor of the candidate, so a
      // fresh preflight alone would accept it. Only the re-read after the wait notices that the judged tips are stale.
      const harness = createHarness({
        ancestry: [
          [ORIGIN, REVIEWED],
          [ORIGIN, ORIGIN],
          [ORIGIN, ADVANCED],
          [ADVANCED, REVIEWED],
        ],
      });
      const guard = {
        ...readyGuard,
        waitForCi: async () => {
          harness.remoteTips[moving] = ADVANCED;
          return { outcome: 'READY' };
        },
      };

      const result = await publishMain(REVIEWED, { cwd: '/repo', dependencies: { ...harness, guard } });

      expect(result).toMatchObject({
        outcome: OUTCOME.DEFERRED,
        disposition: 'UNKNOWN',
        phase: 'gate',
        pushes: { origin: 0, mirror: 0 },
      });
      expect(result.reason).toContain(`${moving}/main moved`);
      expect(harness.pushes).toEqual([]);
      expect(harness.gateRuns).toEqual([REVIEWED]);
    }
  );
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
      // A push also names its batch, so the leg's hook can check it against the proof (PEWORK-410).
      const batch = args[0] === 'push' ? { PH_PUBLICATION_BATCH: expect.any(String) } : {};
      if (remote === 'mirror' || remote === MIRROR_PUSH_URL) {
        expect(options, args.join(' ')).toEqual(
          args[0] === 'push'
            ? { cwd: '/repo', publicationRemote: 'mirror', env: { PATH: '/p', ...batch } }
            : { cwd: '/repo' }
        );
      } else {
        const operation = args[0] === 'push' || remote === PUSH_URL ? 'push' : 'fetch';
        expect(options, args.join(' ')).toEqual({
          cwd: '/repo',
          ...(args[0] === 'push' ? { publicationRemote: 'origin' } : {}),
          env: { PATH: '/p', GIT_SSH_COMMAND: `ssh ${operation}`, ...batch },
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

    for (const { args, options } of seen) {
      expect(options, args.join(' ')).toEqual(
        args[0] === 'push'
          ? {
              cwd: '/repo',
              publicationRemote: args[1] === PUSH_URL ? 'origin' : 'mirror',
              env: { ...process.env, PH_PUBLICATION_BATCH: expect.any(String) },
            }
          : { cwd: '/repo' }
      );
    }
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
        if (args[2] === PUSH_URL && reads.length > 1) throw new Error('origin ls-remote down');
      }
      return harness.git(args, options);
    };

    // The readback already proved the update was accepted, so a failure of the NEXT read is not "unknown whether the
    // push worked" and is not reported as a push that "reported success": it is the plain read failure it always was.
    await expect(publishMain(REVIEWED, { cwd: '/repo', dependencies: { ...harness, git } })).rejects.toThrow(
      /origin ls-remote down/
    );
    expect(reads).toEqual([PUSH_URL, MIRROR_PUSH_URL, PUSH_URL]);
    expect(harness.pushes.map(({ remote }) => remote)).toEqual(['origin']);
    expect(harness.remoteTips).toEqual({ origin: REVIEWED, mirror: ORIGIN });
  });

  it('uses the pinned URL for every network operation and the named leg for the hook', async () => {
    const harness = createHarness();
    const seen = [];
    const networkGit = (args, options) => {
      seen.push({ args, options });
      return harness.git(args, options);
    };
    await publishMain(REVIEWED, { dependencies: { ...harness, networkGit } });
    expect(
      seen.filter(({ args }) => args[0] === 'push').map(({ args, options }) => [args[1], options.publicationRemote])
    ).toEqual([
      [PUSH_URL, 'origin'],
      [MIRROR_PUSH_URL, 'mirror'],
    ]);
    expect(seen.filter(({ args }) => args[0] === 'fetch').map(({ args }) => args[3])).toEqual([
      PUSH_URL,
      MIRROR_PUSH_URL,
    ]);
  });

  it.each(['foo', 'ext::command', 'custom::target'])('refuses ambiguous or helper endpoint %s', async (url) => {
    const harness = createHarness({
      pushUrlListing: {
        status: 0,
        stdout: `${url}
`,
      },
    });
    await expect(publishMain(REVIEWED, { dependencies: harness })).rejects.toThrow(/ambiguous/);
    expect(harness.pushes).toEqual([]);
    expect(harness.gateRuns).toEqual([]);
  });

  it('refuses URLs that Git would rewrite for push', async () => {
    const harness = createHarness();
    const gitResult = (args, options) =>
      args[0] === '-c' ? { status: 0, stdout: 'different (push)' } : harness.gitResult(args, options);
    await expect(publishMain(REVIEWED, { dependencies: { ...harness, gitResult } })).rejects.toThrow(/URL rewriting/);
    expect(harness.pushes).toEqual([]);
  });

  it('refuses an endpoint change while waiting even when the new endpoint has the same tip', async () => {
    const harness = createHarness();
    let moved = false;
    const destinations = () => ({
      ...harness.destinations(),
      ...(moved ? { origin: ['ssh://replacement.invalid/repo.git'] } : {}),
    });
    const guard = { ...readyGuard, waitForCi: async () => ((moved = true), { outcome: 'READY' }) };
    await expect(publishMain(REVIEWED, { dependencies: { ...harness, destinations, guard } })).rejects.toThrow(
      /push destination of origin changed/
    );
    expect(harness.pushes).toEqual([]);
  });

  describe('the readback after a push that failed reads every push endpoint, never the fetch URL (PEMSG-1466/1638)', () => {
    const OTHER_PUSH_URL = 'git@second.example.invalid:o/r.git';
    /** A harness whose origin push always "fails", so the readback decides. */
    const failing = (options = {}) => {
      const harness = createHarness(options);
      const git = (args, o) => {
        const result = harness.git(args, o);
        if (args[0] === 'push' && args[1] === PUSH_URL) throw new Error('Connection to origin closed by remote host.');
        return result;
      };
      return { harness, dependencies: { ...harness, git } };
    };

    it('lists them with `remote get-url --push --all origin`, reads each exact URL, and does not read the fetch URL back', async () => {
      const { harness, dependencies } = failing();
      await publishMain(REVIEWED, { cwd: '/repo', dependencies }).catch(() => undefined);
      expect(harness.calls.some(({ args }) => args.join(' ') === 'remote get-url --push --all origin')).toBe(true);
      const readsAfterPush = harness.calls
        .map(({ args }) => args)
        .slice(harness.calls.findIndex(({ args }) => args[0] === 'push'))
        .filter((args) => args[0] === 'ls-remote' && args[1] === '--exit-code');
      expect(readsAfterPush[0]).toEqual(['ls-remote', '--exit-code', PUSH_URL, 'refs/heads/main']);
    });

    it.each([ORIGIN, REVIEWED])('refuses multiple push URLs before any push, second tip %s', async (tip) => {
      const { harness, dependencies } = failing({
        pushUrlListing: { status: 0, stdout: `${PUSH_URL}\n${OTHER_PUSH_URL}\n`, stderr: '' },
        pushEndpoints: { [OTHER_PUSH_URL]: tip },
      });
      await expect(publishMain(REVIEWED, { cwd: '/repo', dependencies })).rejects.toThrow(/exactly one push URL/);
      expect(harness.pushes).toEqual([]);
      expect(harness.gateRuns).toEqual([]);
    });

    it.each([
      [
        'the URL list cannot be read',
        { status: 128, stdout: '', stderr: 'fatal: No such remote' },
        /could not list the push URLs/,
      ],
      ['the list is empty', { status: 0, stdout: '\n', stderr: '' }, /exactly one push URL/],
    ])('%s: no gate or push', async (_name, pushUrlListing, reason) => {
      const { harness, dependencies } = failing({ pushUrlListing });
      await expect(publishMain(REVIEWED, { cwd: '/repo', dependencies })).rejects.toThrow(reason);
      expect(harness.pushes).toEqual([]);
      expect(harness.gateRuns).toEqual([]);
    });

    it('an endpoint that cannot be read after a push defers without the mirror', async () => {
      const harness = createHarness();
      let attempted = false;
      const wrapped = (args, options) => {
        if (attempted && args[0] === 'ls-remote' && args[2] === PUSH_URL)
          throw new Error('Connection closed by remote host');
        if (args[0] === 'push' && args[1] === PUSH_URL) {
          attempted = true;
          throw new Error('Connection reset');
        }
        return harness.git(args, options);
      };
      const result = await publishMain(REVIEWED, { cwd: '/repo', dependencies: { ...harness, git: wrapped } });
      expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, origin: null, pushes: { origin: 1, mirror: 0 } });
      expect(result.reason).toContain('Connection closed by remote host');
    });

    it.each([
      ['two rows', `${ORIGIN}\trefs/heads/main\n${REVIEWED}\trefs/heads/main`],
      ['another ref', `${REVIEWED}\trefs/heads/other`],
      ['a short sha', 'cccc\trefs/heads/main'],
      ['nothing', ''],
    ])('an endpoint that answers with %s is unknown too: deferred, no second push', async (_name, answer) => {
      const harness = createHarness();
      const git = (args, o) => {
        if (args[0] === 'push' && args[1] === PUSH_URL) {
          harness.git(args, o);
          throw new Error('Connection reset by peer');
        }
        if (harness.pushes.length && args[0] === 'ls-remote' && args[2] === PUSH_URL) return answer;
        return harness.git(args, o);
      };
      const result = await publishMain(REVIEWED, { cwd: '/repo', dependencies: { ...harness, git } });
      expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, origin: null, pushes: { origin: 1, mirror: 0 } });
      expect(result.reason).toContain('did not return exactly one valid refs/heads/main ref');
      expect(harness.pushes.map(({ remote }) => remote)).toEqual(['origin']);
    });

    it('an endpoint at the old tip after a transport failure remains unknown', async () => {
      const harness = createHarness({ pushEndpoints: { [PUSH_URL]: ORIGIN } });
      const git = (args, o) => {
        if (args[0] === 'push' && args[1] === PUSH_URL) throw new Error('Connection reset by peer');
        return harness.git(args, o);
      };
      const result = await publishMain(REVIEWED, { cwd: '/repo', dependencies: { ...harness, git } });
      expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, disposition: 'UNKNOWN', phase: 'origin-push' });
      expect(result.reason).toContain('may have been accepted and reset');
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
