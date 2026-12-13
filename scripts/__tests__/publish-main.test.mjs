import { describe, expect, it } from 'vitest';
import { parseArgs, publishMain } from '../publish-main.mjs';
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

  return { calls, fetchedRefs, git, gitResult, pushes, remoteTips, guard: readyGuard };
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
