import { describe, expect, it } from 'vitest';
import { describeError, describeOutcome, describeTransport, parseArgs, publishMain } from '../publish-main.mjs';
import { DELIVERY_WAIT, exitCodeFor, OUTCOME } from '../lib/publication-guard.mjs';
import {
  CI_PRECONDITION_VERSION,
  COALESCING_CI_PRECONDITION_VERSION,
  COALESCING_CI_WORKFLOW_BLOB,
  COALESCING_WORKFLOWS_TREE,
  NON_CANCELLING_CI_WORKFLOW_BLOB,
  NON_CANCELLING_WORKFLOWS_TREE,
} from '../lib/publication-batch.mjs';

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
// The delivery wait: a main commit the caller wants delivered, and a live tip that contains it.
const LANDING = 'e'.repeat(40);
const DELIVERED = '1'.repeat(40);

// The temp-space preflight reads the host's disk, which these tests are not about: every harness injects a healthy
// answer by default, and the tests about the preflight inject their own.
const SPACE_OK = { ok: true };
const SPACE_LOW = {
  ok: false,
  reason: '/tmp has 12 MiB free, below the 1024 MiB floor; free space or set TMPDIR to a real disk',
};
/** A tmpSpace that answers from a script, then repeats its last answer, and counts how often it was asked. */
function scripted(...answers) {
  const asked = { n: 0 };
  return { asked, tmpSpace: () => answers[Math.min(asked.n++, answers.length - 1)] };
}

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
    tmpSpace: () => SPACE_OK,
  };
}

describe('parseArgs', () => {
  it('accepts only a full reviewed commit SHA', () => {
    expect(parseArgs(['--sha', REVIEWED])).toEqual({ sha: REVIEWED });
    expect(parseArgs(['--sha', REVIEWED.toUpperCase()])).toEqual({ sha: REVIEWED });
    expect(() => parseArgs(['--sha', 'abc123'])).toThrow(/usage:/);
    expect(() => parseArgs(['--sha', REVIEWED, '--force'])).toThrow(/usage:/);
  });

  it('without the wait flags returns exactly what it always did', () => {
    expect(parseArgs(['--sha', REVIEWED])).toStrictEqual({ sha: REVIEWED });
    expect(() => parseArgs([])).toThrow(/usage:/);
    expect(() => parseArgs(['--sha'])).toThrow(/usage:/);
    expect(() => parseArgs([REVIEWED])).toThrow(/usage:/);
  });

  describe('--until-delivered and --wait-sec', () => {
    it('accepts a landing SHA with the default budget, in any flag order, normalised to lower case', () => {
      expect(parseArgs(['--sha', REVIEWED, '--until-delivered', LANDING])).toStrictEqual({
        sha: REVIEWED,
        untilDelivered: LANDING,
        waitSec: DELIVERY_WAIT.defaultSec,
      });
      expect(
        parseArgs(['--until-delivered', LANDING.toUpperCase(), '--sha', REVIEWED.toUpperCase(), '--wait-sec', '90'])
      ).toStrictEqual({ sha: REVIEWED, untilDelivered: LANDING, waitSec: 90 });
    });

    it('accepts the whole budget range and nothing past it', () => {
      const withWait = (value) => parseArgs(['--sha', REVIEWED, '--until-delivered', LANDING, '--wait-sec', value]);
      expect(withWait('1').waitSec).toBe(1);
      expect(withWait(String(DELIVERY_WAIT.maxSec)).waitSec).toBe(DELIVERY_WAIT.maxSec);
      expect(DELIVERY_WAIT).toMatchObject({ pollMs: 60_000, defaultSec: 1800, maxSec: 7200 });
      for (const bad of [
        '0',
        'abc',
        '',
        '-5',
        '1.5',
        '1e3',
        '0x10',
        '010',
        ' 5',
        '5 ',
        String(DELIVERY_WAIT.maxSec + 1),
      ]) {
        expect(() => withWait(bad), `--wait-sec ${JSON.stringify(bad)}`).toThrow(/usage:.*whole number of seconds/);
      }
    });

    it.each([
      ['a missing landing SHA', ['--sha', REVIEWED, '--until-delivered']],
      ['a landing SHA that is not 40 hex digits', ['--sha', REVIEWED, '--until-delivered', 'abc123']],
      ['a landing value that is another flag', ['--sha', REVIEWED, '--until-delivered', '--wait-sec', '5']],
      ['a missing --wait-sec value', ['--sha', REVIEWED, '--until-delivered', LANDING, '--wait-sec']],
      ['--wait-sec without --until-delivered', ['--sha', REVIEWED, '--wait-sec', '60']],
      ['--until-delivered without --sha', ['--until-delivered', LANDING]],
      ['a repeated --sha', ['--sha', REVIEWED, '--sha', REVIEWED, '--until-delivered', LANDING]],
      ['a repeated --until-delivered', ['--sha', REVIEWED, '--until-delivered', LANDING, '--until-delivered', LANDING]],
      [
        'a repeated --wait-sec',
        ['--sha', REVIEWED, '--until-delivered', LANDING, '--wait-sec', '5', '--wait-sec', '6'],
      ],
      ['an unknown flag beside the new ones', ['--sha', REVIEWED, '--until-delivered', LANDING, '--force']],
      ['a stray positional', ['--sha', REVIEWED, '--until-delivered', LANDING, LANDING]],
    ])('rejects %s', (_label, argv) => {
      expect(() => parseArgs(argv)).toThrow(/usage:/);
    });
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

describe('publishMain temp-space preflight: it protects a gate run, never a no-op (PEWORK-945)', () => {
  const countingGuard = () => {
    const leases = { calls: 0, releases: 0 };
    return {
      leases,
      guard: {
        ...readyGuard,
        lease: async () => (leases.calls++, { ok: true, release: async () => void leases.releases++ }),
      },
    };
  };
  const run = (harness, { tmpSpace, guard }) =>
    publishMain(REVIEWED, { cwd: '/repo', dependencies: { ...harness, guard, tmpSpace } });

  it('an already-delivered candidate is ALREADY-DELIVERED (exit 0) however low the space is: no gate, no push', async () => {
    const harness = createHarness({ origin: REVIEWED, mirror: REVIEWED, ancestry: [[REVIEWED, REVIEWED]] });
    const { leases, guard } = countingGuard();

    const result = await run(harness, { guard, tmpSpace: scripted(SPACE_LOW).tmpSpace });

    expect(result).toMatchObject({
      outcome: OUTCOME.ALREADY_DELIVERED,
      sha: REVIEWED,
      pushes: { origin: 0, mirror: 0 },
    });
    expect(exitCodeFor(result.outcome)).toBe(0);
    expect(harness.gateRuns).toEqual([]);
    expect(harness.pushes).toEqual([]);
    expect(leases).toEqual({ calls: 1, releases: 1 });
  });

  it('a delivery that its push endpoint does not confirm is no exemption: still TMP-SPACE-LOW (73), before the lease', async () => {
    const harness = createHarness({ origin: REVIEWED, mirror: REVIEWED, ancestry: [[REVIEWED, REVIEWED]] });
    let reads = 0;
    // Every second read of the origin push URL (the confirming read-back) answers with a different tip.
    const git = (args, options) =>
      args[0] === 'ls-remote' && args[2] === PUSH_URL && ++reads % 2 === 0
        ? `${ADVANCED}\trefs/heads/main`
        : harness.git(args, options);
    const { leases, guard } = countingGuard();

    const result = await run({ ...harness, git }, { guard, tmpSpace: scripted(SPACE_LOW).tmpSpace });

    expect(result).toMatchObject({ outcome: OUTCOME.TMP_SPACE_LOW, reason: SPACE_LOW.reason });
    expect(exitCodeFor(result.outcome)).toBe(73);
    expect(leases.calls).toBe(0);
    expect(harness.gateRuns).toEqual([]);
  });

  it('a candidate that must run the gate is TMP-SPACE-LOW (73) at once when the space is low: no lease, gate or push', async () => {
    const harness = createHarness();
    const { leases, guard } = countingGuard();

    const result = await run(harness, { guard, tmpSpace: scripted(SPACE_LOW).tmpSpace });

    expect(result).toMatchObject({ outcome: OUTCOME.TMP_SPACE_LOW, sha: REVIEWED, pushes: { origin: 0, mirror: 0 } });
    expect(result.reason).toBe(SPACE_LOW.reason);
    expect(exitCodeFor(result.outcome)).toBe(73);
    expect(leases.calls).toBe(0);
    expect(harness.gateRuns).toEqual([]);
    expect(harness.pushes).toEqual([]);
  });

  it('asks again right before the gate: space that was fine at the start but is low once the lease is won refuses the gate', async () => {
    const harness = createHarness();
    const { leases, guard } = countingGuard();
    const space = scripted(SPACE_OK, SPACE_LOW);

    const result = await run(harness, { guard, tmpSpace: space.tmpSpace });

    expect(result).toMatchObject({
      outcome: OUTCOME.TMP_SPACE_LOW,
      phase: 'gate',
      reason: SPACE_LOW.reason,
      pushes: { origin: 0, mirror: 0 },
    });
    expect(exitCodeFor(result.outcome)).toBe(73);
    expect(space.asked.n).toBe(2);
    expect(leases).toEqual({ calls: 1, releases: 1 });
    expect(harness.gateRuns).toEqual([]);
    expect(harness.pushes).toEqual([]);
  });

  describe('the CI wait and exact workflow precondition', () => {
    const exactTree = '040000 tree ' + NON_CANCELLING_WORKFLOWS_TREE + '\t.github/workflows\n';
    const exactEntry = '100644 blob ' + NON_CANCELLING_CI_WORKFLOW_BLOB + '\t.github/workflows/ci.yml\n';
    const asks = async (treeEntries, ciOutcome = { outcome: 'READY' }) => {
      const harness = createHarness();
      const treeRefs = [];
      const waits = [];
      const entries = Array.isArray(treeEntries) ? treeEntries : [treeEntries];
      const gitResult = (args, options) =>
        args[0] === 'ls-tree'
          ? (treeRefs.push(args), entries[treeRefs.length - 1] ?? { status: 128, stdout: '' })
          : harness.gitResult(args, options);
      const guard = {
        ...readyGuard,
        waitForCi: async (request) => (waits.push(request), ciOutcome),
      };
      const result = await run({ ...harness, gitResult }, { guard, tmpSpace: () => SPACE_OK });
      return { harness, treeRefs, waits, result };
    };

    it('skips hosted CI only for the exact reviewed regular-file workflow blob and records a local receipt', async () => {
      const { harness, treeRefs, waits, result } = await asks([
        { status: 0, stdout: exactTree },
        { status: 0, stdout: exactEntry },
      ]);
      expect(treeRefs).toEqual([
        ['ls-tree', REVIEWED, '--', '.github/workflows'],
        ['ls-tree', REVIEWED, '--', '.github/workflows/ci.yml'],
      ]);
      expect(waits).toEqual([]);
      expect(result.outcome).toBe(OUTCOME.PUBLISHED);
      expect(result.priorMirrorSha).toBe(ORIGIN);
      expect(harness.proof.load()).toMatchObject({
        ciReady: false,
        ciPrecondition: {
          version: CI_PRECONDITION_VERSION,
          kind: 'non-cancelling-ci',
          workflowBlob: NON_CANCELLING_CI_WORKFLOW_BLOB,
          workflowTree: NON_CANCELLING_WORKFLOWS_TREE,
        },
      });
    });

    const coalescingTree = '040000 tree ' + COALESCING_WORKFLOWS_TREE + '\t.github/workflows\n';
    const coalescingEntry = '100644 blob ' + COALESCING_CI_WORKFLOW_BLOB + '\t.github/workflows/ci.yml\n';

    it('records the coalescing workflow under its own version and kind', async () => {
      const { harness, waits, result } = await asks([
        { status: 0, stdout: coalescingTree },
        { status: 0, stdout: coalescingEntry },
      ]);
      expect(waits).toEqual([]);
      expect(result.outcome).toBe(OUTCOME.PUBLISHED);
      expect(harness.proof.load().ciPrecondition).toEqual({
        version: COALESCING_CI_PRECONDITION_VERSION,
        kind: 'pending-coalescing-ci',
        workflowBlob: COALESCING_CI_WORKFLOW_BLOB,
        workflowTree: COALESCING_WORKFLOWS_TREE,
      });
    });

    it.each([
      [
        'the coalescing tree with the legacy CI blob',
        [
          { status: 0, stdout: coalescingTree },
          { status: 0, stdout: exactEntry },
        ],
      ],
      [
        'the legacy tree with the coalescing CI blob',
        [
          { status: 0, stdout: exactTree },
          { status: 0, stdout: coalescingEntry },
        ],
      ],
      [
        'a changed workflows directory',
        [
          { status: 0, stdout: '040000 tree ' + 'd'.repeat(40) + '\t.github/workflows\n' },
          { status: 0, stdout: exactEntry },
        ],
      ],
      [
        'a changed CI blob inside the approved tree',
        [
          { status: 0, stdout: exactTree },
          { status: 0, stdout: '100644 blob ' + 'd'.repeat(40) + '\t.github/workflows/ci.yml\n' },
        ],
      ],
      [
        'an executable CI entry',
        [
          { status: 0, stdout: exactTree },
          { status: 0, stdout: '100755 blob ' + NON_CANCELLING_CI_WORKFLOW_BLOB + '\t.github/workflows/ci.yml\n' },
        ],
      ],
      [
        'a symlink CI entry',
        [
          { status: 0, stdout: exactTree },
          { status: 0, stdout: '120000 blob ' + NON_CANCELLING_CI_WORKFLOW_BLOB + '\t.github/workflows/ci.yml\n' },
        ],
      ],
      ['a missing workflow directory', { status: 0, stdout: '' }],
      ['an unreadable workflow tree', { status: 128, stdout: '' }],
      [
        'a malformed multi-entry CI listing',
        [
          { status: 0, stdout: exactTree },
          {
            status: 0,
            stdout:
              '100644 blob ' +
              NON_CANCELLING_CI_WORKFLOW_BLOB +
              '\t.github/workflows/ci.yml\n100644 blob ' +
              NON_CANCELLING_CI_WORKFLOW_BLOB +
              '\t.github/workflows/ci.yml\n',
          },
        ],
      ],
    ])('keeps the full hosted-CI wait for %s', async (_name, treeEntry) => {
      const deferred = { outcome: OUTCOME.DEFERRED, reason: 'CI registration unavailable' };
      const { treeRefs, waits, result, harness } = await asks(treeEntry, deferred);
      expect(treeRefs.length).toBeGreaterThanOrEqual(1);
      expect(waits).toEqual([{ priorMirrorSha: ORIGIN }]);
      expect(result.outcome).toBe(OUTCOME.DEFERRED);
      expect(harness.pushes).toEqual([]);
    });
  });

  describe('with a proof from an earlier run of the same candidate', () => {
    const afterGateButBeforePush = async (harness) => {
      const guard = { ...readyGuard, waitForCi: async () => ({ outcome: OUTCOME.DEFERRED, reason: 'CI busy' }) };
      const first = await run(harness, { guard, tmpSpace: () => SPACE_OK });
      expect(first.outcome).toBe(OUTCOME.DEFERRED);
      expect(harness.gateRuns).toEqual([REVIEWED]);
    };

    it('a proof that still holds makes the gate a no-op, so low space does not refuse it: published with no second gate', async () => {
      const harness = createHarness();
      await afterGateButBeforePush(harness);

      const result = await run(harness, { guard: readyGuard, tmpSpace: scripted(SPACE_LOW).tmpSpace });

      expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 1, mirror: 1 } });
      expect(harness.gateRuns).toEqual([REVIEWED]);
    });

    it('clears a stale local receipt before reusing a version-2 proof and rechecks the full CI wait', async () => {
      const harness = createHarness();
      await afterGateButBeforePush(harness);
      harness.proof.save({
        ...harness.proof.load(),
        ciPrecondition: {
          version: CI_PRECONDITION_VERSION,
          kind: 'non-cancelling-ci',
          workflowBlob: NON_CANCELLING_CI_WORKFLOW_BLOB,
          workflowTree: NON_CANCELLING_WORKFLOWS_TREE,
        },
      });
      const waits = [];
      const guard = {
        ...readyGuard,
        waitForCi: async (request) => {
          waits.push(request);
          expect(harness.proof.load()).toMatchObject({ ciReady: false, ciPrecondition: null });
          return { outcome: 'READY' };
        },
      };

      const result = await run(harness, { guard, tmpSpace: () => SPACE_OK });

      expect(result.outcome).toBe(OUTCOME.PUBLISHED);
      expect(waits).toEqual([{ priorMirrorSha: ORIGIN }]);
      expect(harness.proof.load()).toMatchObject({ ciReady: true, ciPrecondition: null });
      expect(harness.gateRuns).toEqual([REVIEWED]);
    });

    it('a proof that no longer holds needs a new gate, and low space refuses that gate (73) without discarding the proof', async () => {
      const harness = createHarness();
      await afterGateButBeforePush(harness);
      harness.proof.save({ ...harness.proof.load(), passedAtMs: 0 });
      const kept = harness.proof.load();

      const result = await run(harness, { guard: readyGuard, tmpSpace: scripted(SPACE_LOW).tmpSpace });

      expect(result).toMatchObject({ outcome: OUTCOME.TMP_SPACE_LOW, phase: 'gate', pushes: { origin: 0, mirror: 0 } });
      expect(exitCodeFor(result.outcome)).toBe(73);
      expect(harness.gateRuns).toEqual([REVIEWED]);
      expect(harness.pushes).toEqual([]);
      expect(harness.proof.load()).toEqual(kept);
    });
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

describe('publishMain --until-delivered: waiting is opt-in and never publishes by itself', () => {
  const HOLDER = { ok: false, reason: 'another publication request (pid 4242, candidate ccccccccc) holds the lease' };
  const free = { ok: true };

  /**
   * The unit harness plus scripted lease answers (`lease(n)` answers the n-th acquisition), a fake clock and a
   * recording sleep. `onSleep(n, harness)` moves the remotes between polls. `clock` is 'follows-sleep' (each pause
   * takes as long as asked), 'frozen' (time never moves) or a number of ms each pause really takes. The sleep stub
   * refuses to run unboundedly, so a missing cap fails fast instead of hanging the suite.
   */
  function waitRig({ lease = () => HOLDER, onSleep, clock = 'follows-sleep', wrapGit, ...options } = {}) {
    const {
      ancestry = [
        [ORIGIN, REVIEWED],
        [ORIGIN, ORIGIN],
      ],
      ...rest
    } = options;
    const harness = createHarness({ ancestry: [...ancestry, [LANDING, DELIVERED]], ...rest });
    const leases = { calls: 0, releases: 0, candidates: [] };
    const ci = { waits: 0 };
    const guard = {
      lease: async (candidate) => {
        leases.calls += 1;
        leases.candidates.push(candidate);
        const answer = lease(leases.calls);
        return answer.ok ? { ok: true, release: async () => void (leases.releases += 1) } : answer;
      },
      waitForCi: async () => (ci.waits++, { outcome: 'READY' }),
    };
    const time = { t: 1_000_000 };
    const sleeps = [];
    const sleep = async (ms) => {
      sleeps.push(ms);
      if (sleeps.length > 300) throw new Error('unbounded wait: the poll cap was not applied');
      if (clock === 'follows-sleep') time.t += ms;
      else if (typeof clock === 'number') time.t += clock;
      onSleep?.(sleeps.length, harness);
    };
    const git = wrapGit ? wrapGit(harness.git) : harness.git;
    const dependencies = { ...harness, git, guard, sleep, now: () => time.t };
    const run = ({ waitSec = DELIVERY_WAIT.defaultSec, sha = REVIEWED, landing = LANDING } = {}) =>
      publishMain(sha, { cwd: '/repo', untilDelivered: { sha: landing, waitSec }, dependencies });
    const fetches = () => harness.calls.filter(({ args }) => args[0] === 'fetch').length;
    return { harness, dependencies, leases, ci, sleeps, run, fetches };
  }

  /** Nothing of the publication ran: no lease won, gate, push or CI wait. */
  const expectNoPublication = (rig) => {
    expect(rig.harness.gateRuns).toEqual([]);
    expect(rig.harness.pushes).toEqual([]);
    expect(rig.ci.waits).toBe(0);
    expect(rig.leases.releases).toBe(0);
  };

  it('is ALREADY-DELIVERED (0) on the first read when both live tips contain the landing commit: no lease, gate, push, CI poll or sleep', async () => {
    const rig = waitRig({ origin: DELIVERED, mirror: DELIVERED });

    const result = await rig.run();

    expect(result).toMatchObject({
      outcome: OUTCOME.ALREADY_DELIVERED,
      sha: REVIEWED,
      origin: DELIVERED,
      mirror: DELIVERED,
      pushes: { origin: 0, mirror: 0 },
    });
    expect(exitCodeFor(result.outcome)).toBe(0);
    expect(result.reason).toContain(LANDING);
    expect(result.reason).toContain(REVIEWED);
    expect(rig.leases.calls).toBe(0);
    expect(rig.sleeps).toEqual([]);
    expectNoPublication(rig);
    // The ancestry test needs the objects: both tips were fetched from their push destinations.
    expect(rig.fetches()).toBe(2);
  });

  it('counts a tip that is the landing commit itself, or a later one, as containing it', async () => {
    const rig = waitRig({ origin: LANDING, mirror: DELIVERED });
    await expect(rig.run()).resolves.toMatchObject({ outcome: OUTCOME.ALREADY_DELIVERED });
    expect(rig.leases.calls).toBe(0);
  });

  it.each([
    ['origin only', OUTCOME.MIRROR_PENDING, 75, { origin: DELIVERED, mirror: ORIGIN }],
    ['the mirror only', OUTCOME.RECONCILE, 1, { origin: ORIGIN, mirror: DELIVERED }],
  ])(
    'the landing commit on %s is %s (exit %i) at once: no wait, lease, gate or push',
    async (_label, outcome, exit, tips) => {
      const rig = waitRig({ ...tips, lease: () => free });

      const result = await rig.run();

      expect(result).toMatchObject({ outcome, sha: REVIEWED, pushes: { origin: 0, mirror: 0 } });
      expect(exitCodeFor(result.outcome)).toBe(exit);
      expect(result.reason).toContain(LANDING);
      expect(rig.leases.calls).toBe(0);
      expect(rig.sleeps).toEqual([]);
      expectNoPublication(rig);
    }
  );

  it('BUSY twice, then a free lease: the one normal publication runs, after a fresh read of both tips before every attempt', async () => {
    const rig = waitRig({ lease: (n) => (n <= 2 ? HOLDER : free) });

    const result = await rig.run();

    expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, sha: REVIEWED, pushes: { origin: 1, mirror: 1 } });
    expect(rig.sleeps).toEqual([DELIVERY_WAIT.pollMs, DELIVERY_WAIT.pollMs]);
    expect(rig.leases).toMatchObject({ calls: 3, releases: 1, candidates: [REVIEWED, REVIEWED, REVIEWED] });
    expect(rig.harness.gateRuns).toEqual([REVIEWED]);
    expect(rig.harness.pushes.map(({ remote }) => remote)).toEqual(['origin', 'mirror']);
    expect(rig.ci.waits).toBe(1);
    // Three attempts each read both tips fresh (2 fetches each), the won lease reads them once more, and the
    // publication then reads its own pair.
    expect(rig.fetches()).toBe(3 * 2 + 2 + 2);
  });

  it('BUSY until the budget ends: BUSY (75) that says the wait budget ended, no publication, a bounded number of sleeps', async () => {
    const rig = waitRig();

    const result = await rig.run({ waitSec: 150 });

    expect(result).toMatchObject({ outcome: OUTCOME.BUSY, sha: REVIEWED, pushes: { origin: 0, mirror: 0 } });
    expect(exitCodeFor(result.outcome)).toBe(75);
    expect(result.reason).toContain('wait budget of 150 s ended');
    expect(result.reason).toContain(HOLDER.reason);
    expect(result.reason).toContain(LANDING);
    // The last pause is only what is left of the budget, and one more attempt follows it.
    expect(rig.sleeps).toEqual([60_000, 60_000, 30_000]);
    expect(rig.leases.calls).toBe(4);
    expectNoPublication(rig);
  });

  it('caps the number of polls from the budget even when the clock never moves', async () => {
    const rig = waitRig({ clock: 'frozen' });

    const result = await rig.run({ waitSec: 180 });

    expect(result.outcome).toBe(OUTCOME.BUSY);
    expect(rig.sleeps).toEqual([60_000, 60_000, 60_000]);
    expect(rig.leases.calls).toBe(4);
  });

  it('keeps the largest budget to 120 polls however the clock behaves', async () => {
    const rig = waitRig({ clock: 'frozen' });

    const result = await rig.run({ waitSec: DELIVERY_WAIT.maxSec });

    expect(result.outcome).toBe(OUTCOME.BUSY);
    expect(rig.sleeps).toHaveLength(Math.ceil((DELIVERY_WAIT.maxSec * 1000) / DELIVERY_WAIT.pollMs));
    expect(rig.sleeps).toHaveLength(120);
  });

  it('ends the wait on the clock when a pause took far longer than asked, before the poll cap', async () => {
    const rig = waitRig({ clock: 1_000_000 });

    const result = await rig.run({ waitSec: 180 });

    expect(result.outcome).toBe(OUTCOME.BUSY);
    expect(rig.sleeps).toEqual([60_000]);
    expect(rig.leases.calls).toBe(2);
  });

  it('the landing commit delivered while waiting ends the wait with ALREADY-DELIVERED: both tips are re-read fresh after every BUSY', async () => {
    const rig = waitRig({
      onSleep: (n, harness) => {
        if (n === 2) Object.assign(harness.remoteTips, { origin: DELIVERED, mirror: DELIVERED });
      },
    });

    const result = await rig.run();

    expect(result).toMatchObject({
      outcome: OUTCOME.ALREADY_DELIVERED,
      origin: DELIVERED,
      mirror: DELIVERED,
      pushes: { origin: 0, mirror: 0 },
    });
    expect(rig.sleeps).toHaveLength(2);
    // No lease attempt once the third read showed the delivery.
    expect(rig.leases.calls).toBe(2);
    expect(rig.fetches()).toBe(3 * 2);
    expectNoPublication(rig);
  });

  it('origin getting the landing commit during the wait ends it with MIRROR-PENDING: the mirror leg is not waited for', async () => {
    const rig = waitRig({
      onSleep: (n, harness) => {
        if (n === 1) harness.remoteTips.origin = DELIVERED;
      },
    });

    const result = await rig.run();

    expect(result).toMatchObject({ outcome: OUTCOME.MIRROR_PENDING, disposition: 'PARTIAL' });
    expect(exitCodeFor(result.outcome)).toBe(75);
    expect(rig.sleeps).toHaveLength(1);
    expectNoPublication(rig);
  });

  it('a tip that cannot be read is neither delivery nor permission: no lease attempt that round, retried at the next poll', async () => {
    const pushEndpoints = { [PUSH_URL]: new Error('Connection reset by peer') };
    const rig = waitRig({
      pushEndpoints,
      lease: () => free,
      onSleep: () => void delete pushEndpoints[PUSH_URL],
    });

    const result = await rig.run();

    expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 1, mirror: 1 } });
    expect(rig.sleeps).toEqual([60_000]);
    expect(rig.leases.calls).toBe(1);
    expect(rig.harness.gateRuns).toEqual([REVIEWED]);
  });

  it('tips that stay unreadable until the budget ends are DEFERRED (75) with the failure sanitised, and the lease is never taken', async () => {
    const rig = waitRig({
      pushEndpoints: { [PUSH_URL]: new Error('Connection reset by peer https://user:secret@example.invalid/r') },
      lease: () => free,
    });

    const result = await rig.run({ waitSec: 120 });

    expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, pushes: { origin: 0, mirror: 0 } });
    expect(exitCodeFor(result.outcome)).toBe(75);
    expect(result.reason).toContain('wait budget of 120 s ended');
    expect(result.reason).toContain('Connection reset by peer');
    expect(result.reason).not.toContain('secret');
    expect(rig.sleeps).toEqual([60_000, 60_000]);
    expect(rig.leases.calls).toBe(0);
    expectNoPublication(rig);
  });

  it('a delivery its push endpoint does not confirm is never claimed', async () => {
    let reads = 0;
    const rig = waitRig({
      origin: DELIVERED,
      mirror: DELIVERED,
      lease: () => free,
      // Every second read of the origin push URL (the confirming read-back) answers with a different tip.
      wrapGit: (inner) => (args, options) =>
        args[0] === 'ls-remote' && args[2] === PUSH_URL && ++reads % 2 === 0
          ? `${ADVANCED}\trefs/heads/main`
          : inner(args, options),
    });

    const result = await rig.run({ waitSec: 120 });

    expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, pushes: { origin: 0, mirror: 0 } });
    expect(result.reason).toContain('could not confirm');
    expect(rig.leases.calls).toBe(0);
    expectNoPublication(rig);
  });

  it('after the wait, with the landing commit still undelivered, the normal publication still refuses a candidate that does not contain origin, and releases the lease', async () => {
    const rig = waitRig({ lease: (n) => (n === 1 ? HOLDER : free), ancestry: [[ORIGIN, ORIGIN]] });

    await expect(rig.run()).rejects.toThrow(/origin\/main is not an ancestor/);

    expect(rig.sleeps).toHaveLength(1);
    expect(rig.leases).toMatchObject({ calls: 2, releases: 1 });
    // Two reads before the lease, one under it, then the publication's own.
    expect(rig.fetches()).toBe(2 * 2 + 2 + 2);
    expect(rig.harness.gateRuns).toEqual([]);
    expect(rig.harness.pushes).toEqual([]);
  });

  describe('the landing commit delivered between the last read and winning the lease (the lease makes the tips stable)', () => {
    /** The first lease is won at the very moment another publisher's delivery lands: `delivery` sets what the remotes then hold. */
    const landsWhileWinning = (delivery, extra = {}) => {
      let rig;
      rig = waitRig({
        lease: () => {
          Object.assign(rig.harness.remoteTips, delivery);
          return free;
        },
        ...extra,
      });
      return rig;
    };

    it('both tips contain it: ALREADY-DELIVERED (0), the lease released, and no gate, push or CI wait', async () => {
      const rig = landsWhileWinning({ origin: DELIVERED, mirror: DELIVERED });

      const result = await rig.run();

      expect(result).toMatchObject({
        outcome: OUTCOME.ALREADY_DELIVERED,
        sha: REVIEWED,
        origin: DELIVERED,
        mirror: DELIVERED,
        pushes: { origin: 0, mirror: 0 },
      });
      expect(exitCodeFor(result.outcome)).toBe(0);
      expect(result.reason).toContain(LANDING);
      expect(rig.leases).toMatchObject({ calls: 1, releases: 1 });
      expect(rig.sleeps).toEqual([]);
      expect(rig.harness.gateRuns).toEqual([]);
      expect(rig.harness.pushes).toEqual([]);
      expect(rig.ci.waits).toBe(0);
      // One read before the lease and one under it.
      expect(rig.fetches()).toBe(2 * 2);
    });

    it.each([
      ['only origin has it: MIRROR-PENDING (75)', OUTCOME.MIRROR_PENDING, 75, { origin: DELIVERED, mirror: ORIGIN }],
      ['only the mirror has it: RECONCILE (1)', OUTCOME.RECONCILE, 1, { origin: ORIGIN, mirror: DELIVERED }],
    ])('%s, the lease released, nothing published', async (_label, outcome, exit, tips) => {
      const rig = landsWhileWinning(tips);

      const result = await rig.run();

      expect(result).toMatchObject({ outcome, sha: REVIEWED, pushes: { origin: 0, mirror: 0 } });
      expect(exitCodeFor(result.outcome)).toBe(exit);
      expect(rig.leases).toMatchObject({ calls: 1, releases: 1 });
      expect(rig.harness.gateRuns).toEqual([]);
      expect(rig.harness.pushes).toEqual([]);
      expect(rig.ci.waits).toBe(0);
    });

    it('a tip that cannot be read under the lease: the lease is released, that round is blocked, and the next poll publishes normally', async () => {
      const pushEndpoints = {};
      const rig = waitRig({
        pushEndpoints,
        lease: (n) => {
          if (n === 1) pushEndpoints[PUSH_URL] = new Error('Connection reset by peer');
          return free;
        },
        onSleep: () => void delete pushEndpoints[PUSH_URL],
      });

      const result = await rig.run();

      expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 1, mirror: 1 } });
      expect(rig.sleeps).toEqual([60_000]);
      // The first win was given back unused; the second one carried the one publication.
      expect(rig.leases).toMatchObject({ calls: 2, releases: 2 });
      expect(rig.harness.gateRuns).toEqual([REVIEWED]);
    });

    it('a tip that stays unreadable under the lease to the end of the budget is DEFERRED (75), never published, every lease released', async () => {
      const pushEndpoints = {};
      const rig = waitRig({
        pushEndpoints,
        lease: () => {
          pushEndpoints[PUSH_URL] = new Error('Connection reset by peer https://user:secret@example.invalid/r');
          return free;
        },
      });

      const result = await rig.run({ waitSec: 120 });

      // Once the endpoint fails, the pre-lease read fails too, so only the first round reached the lease.
      expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, pushes: { origin: 0, mirror: 0 } });
      expect(exitCodeFor(result.outcome)).toBe(75);
      expect(result.reason).toContain('wait budget of 120 s ended');
      expect(result.reason).toContain('Connection reset by peer');
      expect(result.reason).not.toContain('secret');
      expect(rig.leases.releases).toBe(rig.leases.calls);
      expect(rig.leases.calls).toBe(1);
      expect(rig.harness.gateRuns).toEqual([]);
      expect(rig.harness.pushes).toEqual([]);
    });

    it('a delivery its push endpoint does not confirm under the lease is never claimed: the lease is released and the round is DEFERRED', async () => {
      let windowReads = null;
      const rig = landsWhileWinning(
        { origin: DELIVERED, mirror: DELIVERED },
        {
          // From the moment the lease is won, every second read of the origin push URL (the confirming read) differs.
          wrapGit: (inner) => (args, options) =>
            windowReads !== null && args[0] === 'ls-remote' && args[2] === PUSH_URL && ++windowReads % 2 === 0
              ? `${ADVANCED}\trefs/heads/main`
              : inner(args, options),
        }
      );
      const grant = rig.dependencies.guard.lease;
      rig.dependencies.guard.lease = async (candidate) => {
        const answer = await grant(candidate);
        windowReads ??= 0;
        return answer;
      };

      const result = await rig.run({ waitSec: 120 });

      expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, pushes: { origin: 0, mirror: 0 } });
      expect(result.reason).toContain('could not confirm');
      expect(rig.leases).toMatchObject({ calls: 1, releases: 1 });
      expect(rig.harness.gateRuns).toEqual([]);
      expect(rig.ci.waits).toBe(0);
    });

    it('a push configuration the publication would refuse, met under the lease, throws and still releases the lease', async () => {
      const rig = waitRig({ lease: () => free });
      const destinations = rig.dependencies.destinations;
      let listings = 0;
      rig.dependencies.destinations = () => {
        if (++listings === 2) return { origin: [PUSH_URL, MIRROR_PUSH_URL], mirror: [MIRROR_PUSH_URL] };
        return destinations();
      };

      await expect(rig.run()).rejects.toThrow(/exactly one push URL/);

      expect(rig.leases).toMatchObject({ calls: 1, releases: 1 });
      expect(rig.harness.gateRuns).toEqual([]);
      expect(rig.harness.pushes).toEqual([]);
    });
  });

  describe('the temp-space preflight around a wait', () => {
    it('a landing commit already delivered ends the wait with ALREADY-DELIVERED (0) even when the space is low', async () => {
      const rig = waitRig({ origin: DELIVERED, mirror: DELIVERED });
      rig.dependencies.tmpSpace = scripted(SPACE_LOW).tmpSpace;

      const result = await rig.run();

      expect(result).toMatchObject({ outcome: OUTCOME.ALREADY_DELIVERED, pushes: { origin: 0, mirror: 0 } });
      expect(exitCodeFor(result.outcome)).toBe(0);
      expect(rig.leases.calls).toBe(0);
      expectNoPublication(rig);
    });

    it('nothing delivered and the space low is TMP-SPACE-LOW (73) before any wait or lease', async () => {
      const rig = waitRig({ lease: () => free });
      rig.dependencies.tmpSpace = scripted(SPACE_LOW).tmpSpace;

      const result = await rig.run();

      expect(result).toMatchObject({ outcome: OUTCOME.TMP_SPACE_LOW, pushes: { origin: 0, mirror: 0 } });
      expect(exitCodeFor(result.outcome)).toBe(73);
      expect(rig.sleeps).toEqual([]);
      expect(rig.leases.calls).toBe(0);
      expectNoPublication(rig);
    });

    it('space that was fine before the wait but is low once the lease is won refuses the gate (73), with the lease released', async () => {
      const rig = waitRig({ lease: (n) => (n === 1 ? HOLDER : free) });
      const space = scripted(SPACE_OK, SPACE_LOW);
      rig.dependencies.tmpSpace = space.tmpSpace;

      const result = await rig.run();

      expect(result).toMatchObject({
        outcome: OUTCOME.TMP_SPACE_LOW,
        sha: REVIEWED,
        phase: 'gate',
        pushes: { origin: 0, mirror: 0 },
      });
      expect(exitCodeFor(result.outcome)).toBe(73);
      expect(space.asked.n).toBe(2);
      expect(rig.sleeps).toHaveLength(1);
      expect(rig.leases).toMatchObject({ calls: 2, releases: 1 });
      expect(rig.harness.gateRuns).toEqual([]);
      expect(rig.harness.pushes).toEqual([]);
      expect(rig.ci.waits).toBe(0);
    });
  });

  it('refuses a candidate SHA this repository does not have before it waits, reads a remote or takes the lease', async () => {
    const rig = waitRig({
      lease: () => free,
      wrapGit: (inner) => (args, options) => {
        if (args[0] === 'rev-parse' && args[2] === `${REVIEWED}^{commit}`) throw new Error('fatal: bad object');
        return inner(args, options);
      },
    });

    await expect(rig.run()).rejects.toThrow(/bad object/);

    expect(rig.sleeps).toEqual([]);
    expect(rig.fetches()).toBe(0);
    expect(rig.leases.calls).toBe(0);
    expectNoPublication(rig);
  });

  it('refuses a candidate SHA that resolves to another commit before it waits or takes the lease', async () => {
    const rig = waitRig({
      lease: () => free,
      wrapGit: (inner) => (args, options) =>
        args[0] === 'rev-parse' && args[2] === `${REVIEWED}^{commit}` ? ADVANCED : inner(args, options),
    });

    await expect(rig.run()).rejects.toThrow(/does not resolve to that exact commit/);

    expect(rig.fetches()).toBe(0);
    expect(rig.leases.calls).toBe(0);
  });

  it.each([
    ['a landing SHA that is not 40 hex digits', { sha: 'abc' }],
    ['a zero budget', { sha: LANDING, waitSec: 0 }],
    ['a fractional budget', { sha: LANDING, waitSec: 1.5 }],
    ['a budget over the maximum', { sha: LANDING, waitSec: DELIVERY_WAIT.maxSec + 1 }],
    ['a budget that is text', { sha: LANDING, waitSec: '60' }],
  ])('refuses %s before any git call', async (_label, untilDelivered) => {
    const rig = waitRig();

    await expect(publishMain(REVIEWED, { dependencies: rig.dependencies, untilDelivered })).rejects.toThrow(
      /--until-delivered|--wait-sec/
    );

    expect(rig.harness.calls).toEqual([]);
    expect(rig.leases.calls).toBe(0);
  });

  it('refuses a landing SHA this repository does not have before it reads a remote or takes the lease', async () => {
    const rig = waitRig({
      lease: () => free,
      wrapGit: (inner) => (args, options) => {
        if (args[0] === 'rev-parse' && args[2] === `${LANDING}^{commit}`) throw new Error('fatal: bad object');
        return inner(args, options);
      },
    });

    await expect(rig.run()).rejects.toThrow(/bad object/);

    expect(rig.fetches()).toBe(0);
    expect(rig.leases.calls).toBe(0);
    expectNoPublication(rig);
  });

  it('without the flag a BUSY lease is returned at once: no tip read, no sleep, the reason untouched', async () => {
    const rig = waitRig();

    const result = await publishMain(REVIEWED, { cwd: '/repo', dependencies: rig.dependencies });

    expect(result).toStrictEqual({
      outcome: OUTCOME.BUSY,
      sha: REVIEWED,
      reason: HOLDER.reason,
      pushes: { origin: 0, mirror: 0 },
    });
    expect(rig.sleeps).toEqual([]);
    expect(rig.leases.calls).toBe(1);
    expect(rig.harness.calls).toEqual([]);
  });
});
