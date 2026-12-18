import { describe, expect, it } from 'vitest';

import { exitCodeFor, OUTCOME } from '../lib/publication-guard.mjs';
import {
  describeError,
  describeOutcome,
  describeTransport,
  MAX_FRESH_PREFLIGHTS,
  parseArgs,
  publishMain,
} from '../publish-main.mjs';

/**
 * Independent review of PEWORK-410 (one protected publication command delivers the same pinned candidate to origin/main
 * and mirror/main with ONE gate run). Every case here pins an observable behaviour that a mutation of
 * scripts/publish-main.mjs (or the helpers it uses) left alive against publish-main.test.mjs.
 *
 * Nothing touches git, the network, the home directory or a real lock: git, the lease, the CI wait, the gate and the proof
 * store are all fakes, the same way publish-main.test.mjs does it. The remotes are two numbers (their tips).
 */

const ORIGIN = 'a'.repeat(40);
const MIRROR = 'b'.repeat(40);
const REVIEWED = 'c'.repeat(40);
const ADVANCED = 'd'.repeat(40);
const LANDING = 'e'.repeat(40);
const DELIVERED = '1'.repeat(40);
const PUSH_URL = 'ssh://push.example.invalid/origin.git';
const MIRROR_PUSH_URL = 'ssh://push.example.invalid/mirror.git';
const MAIN = 'refs/heads/main';
const SECRET = 's3cr3tPassw0rd';
const LEAKY = `connection failed https://user:${SECRET}@example.invalid/r.git`;
const SPACE_OK = { ok: true };
const SPACE_LOW = {
  ok: false,
  reason: '/tmp has 12 MiB free, below the 1024 MiB floor; free space or set TMPDIR to a real disk',
};

/** What a failed `git push --porcelain` prints for a ref the server refused, as pinnedGit attaches it to its error. */
const porcelainRejection = (sha = REVIEWED, status = '[remote rejected] (pre-receive hook declined)') =>
  `To ${PUSH_URL}\n!\t${sha}:${MAIN}\t${status}\nDone\n`;
const gitError = (message, { status = 1, stdout = '', stderr = '' } = {}) =>
  Object.assign(new Error(message), { gitStatus: status, gitStdout: stdout, gitStderr: stderr });

/**
 * The unit harness. `git` answers the calls publishMain makes; `intercept(args)` may answer (or throw for) any call first;
 * `lsRemote(remote, n, sinceMirrorPush)` may answer the n-th ls-remote of a push endpoint (n counts from 1;
 * `sinceMirrorPush` counts only the reads made after the mirror push was applied); `onPush` runs just before a push is applied.
 */
function createRig({
  origin = ORIGIN,
  mirror = ORIGIN,
  ancestry = [
    [ORIGIN, REVIEWED],
    [ORIGIN, ORIGIN],
  ],
  mergeBase = {},
  gateStatuses = [0],
  destinations,
  pushUrls = {},
  tmpSpace = () => SPACE_OK,
} = {}) {
  const remoteTips = { origin, mirror };
  // The push URL of each remote; a test may reassign one between two runs to model a changed destination.
  const urls = { origin: PUSH_URL, mirror: MIRROR_PUSH_URL, ...pushUrls };
  const remoteOfUrl = (url) => (url === urls.origin ? 'origin' : url === urls.mirror ? 'mirror' : url);
  const fetchedRefs = new Map();
  const pairs = new Set(ancestry.map(([older, newer]) => `${older}:${newer}`));
  const reads = { origin: 0, mirror: 0 };
  const sinceMirrorPush = { origin: 0, mirror: 0 };
  let mirrorPushed = false;
  let stored = null;
  const rig = {
    urls,
    remoteTips,
    fetchedRefs,
    calls: [],
    pushes: [],
    pushOptions: [],
    proofAtPush: [],
    proofLog: [],
    gateRuns: [],
    leases: { calls: 0, releases: 0, candidates: [] },
    ci: { waits: 0, proofAtWait: [] },
    intercept: null,
    lsRemote: null,
    onPush: null,
    onWaitForCi: null,
    leaseAnswer: null,
    tmpSpace,
  };

  rig.git = (args, options = {}) => {
    rig.calls.push({ kind: 'git', args, options });
    const hooked = rig.intercept?.(args, options);
    if (hooked instanceof Error) throw hooked;
    if (hooked !== undefined) return hooked;
    const [command, first, second] = args;
    if (command === 'rev-parse' && first === '--verify' && second.endsWith('^{commit}')) {
      const name = second.slice(0, -'^{commit}'.length);
      return fetchedRefs.get(name) ?? name;
    }
    if (command === 'ls-remote') {
      const remote = remoteOfUrl(args[2]);
      reads[remote] += 1;
      if (mirrorPushed) sinceMirrorPush[remote] += 1;
      const answer = rig.lsRemote?.(remote, reads[remote], sinceMirrorPush[remote]);
      if (answer instanceof Error) throw answer;
      if (answer !== undefined) return answer.includes('\t') || answer === '' ? answer : `${answer}\t${MAIN}`;
      return `${remoteTips[remote]}\t${MAIN}`;
    }
    if (command === 'fetch') {
      fetchedRefs.set(args[4].split(':')[1], remoteTips[remoteOfUrl(args[3])]);
      return '';
    }
    if (command === 'update-ref' && first === '-d') {
      fetchedRefs.delete(second);
      return '';
    }
    if (command === 'push') {
      const remote = remoteOfUrl(first);
      const [sha] = second.split(':');
      rig.pushOptions.push(options);
      rig.proofAtPush.push({ remote, proof: structuredClone(stored) });
      rig.onPush?.({ remote, sha, remoteTips, options });
      // `pushes` lists the pushes that were applied: an onPush that throws is a push that failed without updating the ref.
      rig.pushes.push({ remote, sha });
      remoteTips[remote] = sha;
      if (remote === 'mirror') mirrorPushed = true;
      return '';
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };

  rig.gitResult = (args, options = {}) => {
    rig.calls.push({ kind: 'gitResult', args, options });
    const hooked = rig.interceptResult?.(args);
    if (hooked !== undefined) return hooked;
    if (args[0] === '-c') {
      const match = /^remote\.(.+)\.url=(.+)$/.exec(args[1]);
      return { status: 0, stdout: `${match[1]}\t${match[2]} (push)\n`, stderr: '' };
    }
    if (args[0] === 'ls-remote' && args[1] === '--get-url')
      return { status: 0, stdout: `${args.at(-1)}\n`, stderr: '' };
    if (args.join(' ') === 'remote get-url --push --all origin')
      return { status: 0, stdout: `${urls.origin}\n`, stderr: '' };
    if (args.join(' ') === 'remote get-url --push --all mirror')
      return { status: 0, stdout: `${urls.mirror}\n`, stderr: '' };
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
      const key = `${args[2]}:${args[3]}`;
      if (key in mergeBase) return { stdout: '', stderr: '', ...mergeBase[key] };
      return { status: pairs.has(key) ? 0 : 1, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected gitResult call: ${args.join(' ')}`);
  };

  rig.proof = {
    load: () => stored,
    save: (batch) => {
      stored = structuredClone(batch);
      rig.proofLog.push(structuredClone(batch));
    },
    retire: () => void (stored = null),
  };
  rig.gate = async (sha) => {
    rig.gateRuns.push(sha);
    return { status: gateStatuses[Math.min(rig.gateRuns.length - 1, gateStatuses.length - 1)] };
  };
  rig.guard = {
    lease: async (candidate) => {
      rig.leases.calls += 1;
      rig.leases.candidates.push(candidate);
      const answer = rig.leaseAnswer?.(rig.leases.calls) ?? { ok: true };
      return answer.ok ? { ok: true, release: async () => void (rig.leases.releases += 1) } : answer;
    },
    waitForCi: async (request) => {
      rig.ci.waits += 1;
      rig.ci.proofAtWait.push(structuredClone(stored));
      const answer = await rig.onWaitForCi?.(rig.ci.waits, request);
      return answer ?? { outcome: 'READY' };
    },
  };
  rig.destinations =
    destinations ??
    (() => ({
      origin: [rig.gitResult(['remote', 'get-url', '--push', '--all', 'origin']).stdout.trim()],
      mirror: [rig.gitResult(['remote', 'get-url', '--push', '--all', 'mirror']).stdout.trim()],
    }));
  rig.dependencies = (extra = {}) => ({
    git: rig.git,
    gitResult: rig.gitResult,
    guard: rig.guard,
    proof: rig.proof,
    gate: rig.gate,
    destinations: rig.destinations,
    tree: (sha) => `tree-of-${sha}`,
    tmpSpace: rig.tmpSpace,
    keepalive: () => ({ applied: false, code: 'unit-harness', reason: 'no ssh here' }),
    ...extra,
  });
  rig.publish = (sha = REVIEWED, options = {}) =>
    publishMain(sha, { cwd: '/repo', ...options, dependencies: rig.dependencies(options.dependencies) });
  rig.remoteCalls = () =>
    rig.calls.filter(
      ({ args }) => ['fetch', 'push'].includes(args[0]) || (args[0] === 'ls-remote' && args[1] !== '--get-url')
    );
  return rig;
}

describe('argument handling: the exact 40-hex candidate', () => {
  const bad = [
    ['one digit too many', `${REVIEWED}c`],
    ['one digit too few', REVIEWED.slice(1)],
    ['junk in front of 40 digits', `x${REVIEWED}`],
    ['junk behind 40 digits', `${REVIEWED}x`],
    ['a space in front', ` ${REVIEWED}`],
    ['a newline behind', `${REVIEWED}\n`],
    ['40 characters that are not all hex', `g${REVIEWED.slice(1)}`],
    ['an empty value', ''],
  ];

  it.each(bad)('parseArgs refuses --sha with %s', (_label, value) => {
    expect(() => parseArgs(['--sha', value])).toThrow(/usage:/);
  });

  it.each(bad)('parseArgs refuses --until-delivered with %s', (_label, value) => {
    expect(() => parseArgs(['--sha', REVIEWED, '--until-delivered', value])).toThrow(/usage:/);
  });

  it.each(bad.filter(([, value]) => value !== ''))(
    'publishMain refuses %s before any git call',
    async (_label, value) => {
      const rig = createRig();
      await expect(rig.publish(value)).rejects.toThrow(/provide the full 40-character reviewed commit SHA/);
      expect(rig.calls).toEqual([]);
      expect(rig.leases.calls).toBe(0);
    }
  );

  it('publishMain refuses a missing sha before any git call', async () => {
    const rig = createRig();
    await expect(publishMain(undefined, { cwd: '/repo', dependencies: rig.dependencies() })).rejects.toThrow(
      /40-character/
    );
    expect(rig.calls).toEqual([]);
  });

  it('an upper-case candidate is pinned and pushed in lower case, and reported in lower case', async () => {
    const rig = createRig();
    const result = await rig.publish(REVIEWED.toUpperCase());
    expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, sha: REVIEWED, origin: REVIEWED, mirror: REVIEWED });
    expect(rig.pushes).toEqual([
      { remote: 'origin', sha: REVIEWED },
      { remote: 'mirror', sha: REVIEWED },
    ]);
    expect(rig.leases.candidates).toEqual([REVIEWED]);
    expect(rig.gateRuns).toEqual([REVIEWED]);
  });

  it('an upper-case landing sha of a wait is read as the same commit as its lower-case form', async () => {
    const rig = createRig({ origin: DELIVERED, mirror: DELIVERED, ancestry: [[LANDING, DELIVERED]] });
    const result = await rig.publish(REVIEWED, { untilDelivered: { sha: LANDING.toUpperCase(), waitSec: 60 } });
    expect(result).toMatchObject({ outcome: OUTCOME.ALREADY_DELIVERED, landing: LANDING });
    expect(rig.leases.calls).toBe(0);
  });

  it('a candidate that does not resolve to itself is refused without a wait, before any remote is read or the lease taken', async () => {
    const rig = createRig();
    rig.intercept = (args) => (args[0] === 'rev-parse' && args[2] === `${REVIEWED}^{commit}` ? ADVANCED : undefined);
    await expect(rig.publish()).rejects.toThrow(/does not resolve to that exact commit/);
    expect(rig.remoteCalls()).toEqual([]);
    expect(rig.gateRuns).toEqual([]);
    expect(rig.pushes).toEqual([]);
    expect(rig.leases).toMatchObject({ calls: 1, releases: 1 });
  });

  it('a landing sha that resolves to another commit is refused before the wait begins', async () => {
    const rig = createRig();
    rig.intercept = (args) => (args[0] === 'rev-parse' && args[2] === `${LANDING}^{commit}` ? ADVANCED : undefined);
    await expect(rig.publish(REVIEWED, { untilDelivered: { sha: LANDING, waitSec: 60 } })).rejects.toThrow(
      /--until-delivered SHA does not resolve to that exact commit/
    );
    expect(rig.leases.calls).toBe(0);
    expect(rig.remoteCalls()).toEqual([]);
  });
});

describe('the BUSY lease: nothing runs behind a lease that is not ours (exit 75)', () => {
  const HOLDER = { ok: false, reason: 'another publication request (pid 4242, candidate ccccccccc) holds the lease' };

  it('is BUSY with exit 75 and does nothing at all: no git call, no gate, no proof write, no CI wait, no push', async () => {
    const rig = createRig();
    rig.leaseAnswer = () => HOLDER;
    const result = await rig.publish();
    expect(result.outcome).toBe(OUTCOME.BUSY);
    expect(exitCodeFor(result.outcome)).toBe(75);
    expect(result.reason).toBe(HOLDER.reason);
    expect(result.pushes).toEqual({ origin: 0, mirror: 0 });
    expect(rig.calls).toEqual([]);
    expect(rig.gateRuns).toEqual([]);
    expect(rig.proofLog).toEqual([]);
    expect(rig.ci.waits).toBe(0);
    expect(rig.pushes).toEqual([]);
    expect(rig.leases.candidates).toEqual([REVIEWED]);
  });

  it('the lease is released on every way out: success, a refusal that throws, a failed gate, a deferred CI wait', async () => {
    const outcomes = [];
    const cases = [
      ['success', createRig(), (r) => r.publish()],
      ['refused ancestry', createRig({ ancestry: [[ORIGIN, ORIGIN]] }), (r) => r.publish()],
      ['gate failure', createRig({ gateStatuses: [1] }), (r) => r.publish()],
      [
        'CI deferred',
        createRig(),
        (r) => {
          r.onWaitForCi = () => ({ outcome: OUTCOME.DEFERRED, reason: 'CI busy' });
          return r.publish();
        },
      ],
    ];
    for (const [label, rig, act] of cases) {
      await Promise.resolve(act(rig)).then(
        (value) => outcomes.push([label, value.outcome]),
        () => outcomes.push([label, 'threw'])
      );
      expect([label, rig.leases.calls, rig.leases.releases]).toEqual([label, 1, 1]);
    }
    expect(outcomes.map(([, outcome]) => outcome)).toEqual([OUTCOME.PUBLISHED, 'threw', 'threw', OUTCOME.DEFERRED]);
  });
});

describe('one gate per publication, and nothing is pushed unless it passed', () => {
  it('a successful publication reports exactly one gate run, and the gate was given the candidate', async () => {
    const rig = createRig();
    const result = await rig.publish();
    expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, gateRuns: 1 });
    expect(rig.gateRuns).toEqual([REVIEWED]);
  });

  it('a failing gate stops the publication with the gate phase: no CI wait, no push, no remote written, lease released', async () => {
    const rig = createRig({ gateStatuses: [1] });
    await expect(rig.publish()).rejects.toMatchObject({
      phase: 'gate',
      message: expect.stringContaining('the push gate failed with exit 1; nothing was pushed'),
    });
    expect(rig.pushes).toEqual([]);
    expect(rig.ci.waits).toBe(0);
    expect(rig.remoteTips).toEqual({ origin: ORIGIN, mirror: ORIGIN });
    expect(rig.proof.load()).toBeNull();
    expect(rig.leases).toMatchObject({ calls: 1, releases: 1 });
  });

  it('a gate that defers (exit 75) is DEFERRED with exit 75 and nothing pushed, and it is not counted as a gate run', async () => {
    const rig = createRig({ gateStatuses: [75] });
    const result = await rig.publish();
    expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, phase: 'gate', pushes: { origin: 0, mirror: 0 } });
    expect(result.reason).toContain('deferred (exit 75)');
    expect(result.gateRuns).toBe(0);
    expect(exitCodeFor(result.outcome)).toBe(75);
    expect(rig.pushes).toEqual([]);
    expect(rig.ci.waits).toBe(0);
  });

  it('the gate does not run before the candidate is known to be a fast-forward of both live tips', async () => {
    const rig = createRig({ ancestry: [[ORIGIN, ORIGIN]] });
    await expect(rig.publish()).rejects.toThrow(/origin\/main is not an ancestor/);
    expect(rig.gateRuns).toEqual([]);
  });

  it('a second gate never runs in one invocation, even if the proof store forgets the first proof between preflights', async () => {
    const rig = createRig({
      ancestry: [
        [ORIGIN, REVIEWED],
        [ORIGIN, ORIGIN],
        [ORIGIN, ADVANCED],
        [ADVANCED, REVIEWED],
      ],
    });
    // The proof file vanishes after it was written; the CI wait of the first attempt sees the origin tip move.
    const real = rig.proof.load;
    rig.proof.load = () => (rig.gateRuns.length > 0 ? null : real());
    rig.onWaitForCi = (n) => {
      if (n === 1) rig.remoteTips.origin = ADVANCED;
    };
    const result = await rig.publish();
    expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, phase: 'gate', pushes: { origin: 0, mirror: 0 } });
    expect(result.reason).toContain('a remote moved after the gate passed');
    expect(rig.gateRuns).toEqual([REVIEWED]);
    expect(rig.pushes).toEqual([]);
  });

  it('the CI wait gets the mirror tip the preflight judged, and a proof that is not yet CI-ready', async () => {
    const rig = createRig({ mirror: ORIGIN });
    let request;
    rig.onWaitForCi = (_n, asked) => void (request = asked);
    await rig.publish();
    expect(request).toEqual({ priorMirrorSha: ORIGIN });
    expect(rig.ci.proofAtWait[0]).toMatchObject({ sha: REVIEWED, ciReady: false });
  });

  it('keeps moving through MAX_FRESH_PREFLIGHTS fresh preflights: DEFERRED (75), one gate, one CI wait per attempt, no push', async () => {
    const rig = createRig({
      ancestry: [
        [ORIGIN, REVIEWED],
        [ORIGIN, ORIGIN],
        [ORIGIN, ADVANCED],
        [ADVANCED, REVIEWED],
      ],
    });
    // Each preflight starts with origin back at its first tip, and each CI wait ends with it moved.
    rig.intercept = (args) => {
      if (args[0] === 'rev-parse' && args[2] === `${REVIEWED}^{commit}`) rig.remoteTips.origin = ORIGIN;
      return undefined;
    };
    rig.onWaitForCi = () => void (rig.remoteTips.origin = ADVANCED);
    const result = await rig.publish();
    expect(MAX_FRESH_PREFLIGHTS).toBe(3);
    expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, pushes: { origin: 0, mirror: 0 } });
    expect(result.reason).toContain(`kept moving during ${MAX_FRESH_PREFLIGHTS} fresh preflights`);
    expect(exitCodeFor(result.outcome)).toBe(75);
    expect(rig.ci.waits).toBe(MAX_FRESH_PREFLIGHTS);
    expect(rig.gateRuns).toEqual([REVIEWED]);
    expect(rig.pushes).toEqual([]);
    expect(rig.leases).toMatchObject({ calls: 1, releases: 1 });
  });

  it('a CI wait that does not end READY stops before any push and keeps the reason it gave', async () => {
    const rig = createRig();
    rig.onWaitForCi = () => ({ outcome: OUTCOME.DEFERRED, reason: 'CI is running (queued)' });
    const result = await rig.publish();
    expect(result).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      reason: 'CI is running (queued)',
      origin: ORIGIN,
      mirror: ORIGIN,
    });
    expect(rig.pushes).toEqual([]);
    expect(rig.gateRuns).toEqual([REVIEWED]);
  });

  it('a push destination that changes after the CI wait stops the publication: the mirror too, not only origin', async () => {
    for (const changing of ['origin', 'mirror']) {
      const rig = createRig();
      let moved = false;
      const base = rig.destinations;
      const destinations = () => ({
        ...base(),
        ...(moved ? { [changing]: ['ssh://replacement.invalid/repo.git'] } : {}),
      });
      rig.onWaitForCi = () => void (moved = true);
      await expect(rig.publish(REVIEWED, { dependencies: { destinations } })).rejects.toThrow(
        new RegExp(`push destination of ${changing} changed`)
      );
      expect(rig.pushes, changing).toEqual([]);
    }
  });

  it('a push destination that changes between the last origin read and the origin push stops it, with no push', async () => {
    const rig = createRig();
    let moved = false;
    const base = rig.destinations;
    const destinations = () => ({ ...base(), ...(moved ? { origin: ['ssh://replacement.invalid/repo.git'] } : {}) });
    // The third origin read is the one right before the push (preflight, after the CI wait, then this one).
    rig.lsRemote = (remote, n) => {
      if (remote === 'origin' && n === 3) moved = true;
      return undefined;
    };
    // The refusal is raised inside the push attempt, so it is reported as a deferral of an origin whose state is unknown.
    const result = await rig.publish(REVIEWED, { dependencies: { destinations } });
    expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, disposition: 'UNKNOWN' });
    expect(result.reason).toContain('push destination of origin changed');
    expect(rig.pushes).toEqual([]);
    expect(rig.remoteTips).toEqual({ origin: ORIGIN, mirror: ORIGIN });
  });

  it('the origin tip moving between the post-wait read and the push read stops the push', async () => {
    const rig = createRig();
    rig.lsRemote = (remote, n) => (remote === 'origin' && n === 3 ? ADVANCED : undefined);
    await expect(rig.publish()).rejects.toThrow(/origin\/main moved during preflight; no refs were published/);
    expect(rig.pushes).toEqual([]);
  });
});

describe('what each leg records in the proof, and when', () => {
  it('records the origin leg unknown BEFORE git is invoked, the mirror leg unknown before its push, and both delivered at the end', async () => {
    const rig = createRig();
    await rig.publish();
    const [originPush, mirrorPush] = rig.proofAtPush;
    expect(originPush).toMatchObject({
      remote: 'origin',
      proof: { ciReady: true, legs: { origin: { state: 'unknown' }, mirror: { state: 'pending' } } },
    });
    expect(mirrorPush).toMatchObject({
      remote: 'mirror',
      proof: { ciReady: true, legs: { origin: { state: 'delivered', tip: REVIEWED }, mirror: { state: 'unknown' } } },
    });
    expect(rig.proof.load().legs).toEqual({
      origin: { state: 'delivered', tip: REVIEWED },
      mirror: { state: 'delivered' },
    });
  });

  it('names the proof to the pushes: both legs carry the id of the proof they belong to, and the remote they are for', async () => {
    const rig = createRig();
    await rig.publish();
    const id = rig.proof.load().id;
    expect(id).toEqual(expect.any(String));
    expect(rig.pushOptions.map((o) => [o.publicationRemote, o.env.PH_PUBLICATION_BATCH])).toEqual([
      ['origin', id],
      ['mirror', id],
    ]);
  });

  it('a candidate origin already holds starts with its origin leg delivered, and only the mirror leg is pushed and gated once', async () => {
    const rig = createRig({
      origin: REVIEWED,
      mirror: ORIGIN,
      ancestry: [
        [REVIEWED, REVIEWED],
        [ORIGIN, REVIEWED],
        [ORIGIN, ORIGIN],
      ],
    });
    const result = await rig.publish();
    expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 0, mirror: 1 }, gateRuns: 1 });
    expect(rig.pushes).toEqual([{ remote: 'mirror', sha: REVIEWED }]);
    expect(rig.proofAtPush[0].proof.legs).toEqual({
      origin: { state: 'delivered', tip: REVIEWED },
      mirror: { state: 'unknown' },
    });
  });

  it('a proof left by a refused origin push is reused by the rerun, which waits for CI again before it may push', async () => {
    const rig = createRig();
    rig.onPush = () => {
      throw gitError('remote rejected', { stdout: porcelainRejection() });
    };
    await expect(rig.publish()).rejects.toMatchObject({ phase: 'origin-push' });
    expect(rig.proof.load()).toMatchObject({ ciReady: true, legs: { origin: { state: 'failed' } } });
    rig.onPush = null;
    const second = await rig.publish();
    expect(second).toMatchObject({ outcome: OUTCOME.PUBLISHED, gateRuns: 0, pushes: { origin: 1, mirror: 1 } });
    expect(rig.gateRuns).toEqual([REVIEWED]);
    // The reused proof must not carry the earlier run's CI-ready flag into this run's CI wait.
    expect(rig.ci.proofAtWait.at(-1)).toMatchObject({ ciReady: false });
  });
});

describe('the origin push: what is a rejection, what is unknown, what is accepted (PARTIAL / UNKNOWN are reported)', () => {
  const failOriginWith = (error, { after } = {}) => {
    const rig = createRig();
    rig.onPush = ({ remote, remoteTips }) => {
      if (remote !== 'origin') return;
      after?.(remoteTips);
      throw error;
    };
    return rig;
  };

  it('a porcelain rejection with origin still at its start is a definitive refusal: failed leg, phase origin-push, mirror untouched', async () => {
    const rig = failOriginWith(gitError(`rejected ${LEAKY}`, { stdout: porcelainRejection() }));
    const failure = await rig.publish().catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.phase).toBe('origin-push');
    expect(failure.message).toContain(
      `origin push failed while origin/main remained at ${ORIGIN}; mirror/main was not updated`
    );
    expect(failure.message).not.toContain(SECRET);
    expect(rig.proof.load().legs.origin).toEqual({ state: 'failed' });
    expect(rig.pushes).toEqual([]);
    expect(rig.remoteTips).toEqual({ origin: ORIGIN, mirror: ORIGIN });
  });

  it('the plain "[rejected]" porcelain status is a definitive refusal too', async () => {
    const rig = failOriginWith(gitError('x', { stdout: porcelainRejection(REVIEWED, '[rejected] (fetch first)') }));
    await expect(rig.publish()).rejects.toMatchObject({ phase: 'origin-push' });
    expect(rig.proof.load().legs.origin.state).toBe('failed');
  });

  it.each([
    ['no stdout at all', Object.assign(new Error('Connection reset'), { gitStatus: 1 })],
    ['a status followed by junk', gitError('x', { stdout: porcelainRejection(REVIEWED, '[rejected]junk') })],
    ['a zero exit status', gitError('x', { status: 0, stdout: porcelainRejection() })],
    ['no numeric exit status', Object.assign(new Error('x'), { gitStdout: porcelainRejection() })],
    [
      '[remote failure], which can follow an accepted update',
      gitError('x', { stdout: porcelainRejection(REVIEWED, '[remote failure]') }),
    ],
    ['a row for another candidate', gitError('x', { stdout: porcelainRejection(ADVANCED) })],
    [
      'a row that was accepted, not refused',
      gitError('x', { stdout: `To ${PUSH_URL}\n \t${REVIEWED}:${MAIN}\t[new branch]\nDone\n` }),
    ],
    [
      'a row that is not flagged as a refusal, even with a refusal-looking status',
      gitError('x', { stdout: `To ${PUSH_URL}\n=\t${REVIEWED}:${MAIN}\t[rejected] (up to date)\nDone\n` }),
    ],
    ['two rows', gitError('x', { stdout: `${porcelainRejection()}!\t${REVIEWED}:${MAIN}\t[rejected]\n` })],
    ['an extra column', gitError('x', { stdout: `To ${PUSH_URL}\n!\t${REVIEWED}:${MAIN}\t[rejected]\textra\nDone\n` })],
    [
      'a status that merely contains the word',
      gitError('x', { stdout: porcelainRejection(REVIEWED, 'not [rejected]') }),
    ],
    ['a status glued to the word', gitError('x', { stdout: porcelainRejection(REVIEWED, '[rejectedX]') })],
    ['no rows', gitError('x', { stdout: 'Done\n' })],
  ])(
    'with %s the refusal is NOT definitive: DEFERRED/UNKNOWN, leg unknown, no mirror push, proof kept',
    async (_label, error) => {
      const rig = failOriginWith(error);
      const result = await rig.publish();
      expect(result).toMatchObject({
        outcome: OUTCOME.DEFERRED,
        disposition: 'UNKNOWN',
        phase: 'origin-push',
        origin: ORIGIN,
        pushes: { origin: 1, mirror: 0 },
      });
      expect(result.reason).toContain('may have been accepted and reset');
      expect(exitCodeFor(result.outcome)).toBe(75);
      expect(rig.proof.load().legs.origin).toEqual({ state: 'unknown' });
      expect(rig.pushes).toEqual([]);
    }
  );

  it('an ambiguous origin failure at the unchanged tip carries the push error, with the credentials removed', async () => {
    const rig = failOriginWith(gitError(`Connection reset ${LEAKY}`));
    const result = await rig.publish();
    expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, disposition: 'UNKNOWN', phase: 'origin-push' });
    expect(result.reason).toContain('Git error: Connection reset connection failed https://example.invalid/r.git');
    expect(result.reason).not.toContain(SECRET);
    expect(describeOutcome(result)).not.toContain(SECRET);
  });

  it('a push that failed but moved origin to some other tip is reported as moved, never as accepted, with the leg unknown', async () => {
    const rig = failOriginWith(gitError(`boom ${LEAKY}`, { stdout: porcelainRejection() }), {
      after: (tips) => void (tips.origin = ADVANCED),
    });
    const failure = await rig.publish().catch((error) => error);
    expect(failure.phase).toBe('origin-push');
    expect(failure.message).toContain(`origin/main changed from ${ORIGIN} to ${ADVANCED} while publishing ${REVIEWED}`);
    expect(failure.message).toContain('did not update mirror/main');
    expect(failure.message).not.toContain(SECRET);
    expect(rig.proof.load().legs.origin.state).toBe('unknown');
    expect(rig.pushes).toEqual([]);
  });

  it('an origin push that fails after the update landed is accepted from the readback, and the publication goes on', async () => {
    const rig = failOriginWith(gitError('Connection to origin closed by remote host'), {
      after: (tips) => void (tips.origin = REVIEWED),
    });
    const result = await rig.publish();
    expect(result).toMatchObject({
      outcome: OUTCOME.PUBLISHED,
      pushes: { origin: 1, mirror: 1 },
      origin: REVIEWED,
      mirror: REVIEWED,
    });
  });

  it('an origin push that fails and cannot be read back defers with the push error sanitised and no mirror push', async () => {
    const rig = failOriginWith(gitError(`push failed ${LEAKY}`));
    rig.lsRemote = (remote, n) => (remote === 'origin' && n > 3 ? new Error(`read failed ${LEAKY}`) : undefined);
    const result = await rig.publish();
    expect(result).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      disposition: 'UNKNOWN',
      phase: 'origin-readback-after-push',
      origin: null,
      pushes: { origin: 1, mirror: 0 },
    });
    expect(result.reason).toContain('the origin push failed (');
    expect(result.reason).toContain('so whether it is at');
    expect(result.reason).toContain('UNKNOWN');
    expect(result.reason).not.toContain(SECRET);
    expect(rig.proof.load().legs.origin.state).toBe('unknown');
    expect(rig.pushes).toEqual([]);
  });

  it('an origin push that reports success but cannot be read back defers: the reason says the push "reported success"', async () => {
    const rig = createRig();
    rig.lsRemote = (remote, n) => (remote === 'origin' && n === 4 ? new Error(`read failed ${LEAKY}`) : undefined);
    const result = await rig.publish();
    expect(result).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      disposition: 'UNKNOWN',
      phase: 'origin-readback-after-push',
      origin: null,
      pushes: { origin: 1, mirror: 0 },
    });
    expect(result.reason).toContain('the origin push reported success');
    expect(result.reason).not.toContain(SECRET);
    expect(rig.pushes.map(({ remote }) => remote)).toEqual(['origin']);
  });

  it('with the origin already at the candidate nothing is pushed there, and an unreadable origin says "nothing was pushed"', async () => {
    const rig = createRig({
      origin: REVIEWED,
      mirror: ORIGIN,
      ancestry: [
        [REVIEWED, REVIEWED],
        [ORIGIN, REVIEWED],
        [ORIGIN, ORIGIN],
      ],
    });
    // reads: preflight, after the CI wait, then the confirmation before the mirror leg
    rig.lsRemote = (remote, n) => (remote === 'origin' && n === 3 ? new Error(`read failed ${LEAKY}`) : undefined);
    const result = await rig.publish();
    expect(result).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      disposition: 'UNKNOWN',
      phase: 'origin-readback',
      origin: null,
      pushes: { origin: 0, mirror: 0 },
    });
    expect(result.reason).toContain('nothing was pushed');
    expect(result.reason).not.toContain(SECRET);
    expect(rig.pushes).toEqual([]);
  });

  it.each([
    ['a different commit', ADVANCED],
    ['the old tip (a push that reported success but changed nothing)', ORIGIN],
  ])(
    'an origin push that reports success while the readback shows %s never reaches the mirror',
    async (_label, shown) => {
      const rig = createRig();
      rig.lsRemote = (remote, n) => (remote === 'origin' && n === 4 ? shown : undefined);
      await expect(rig.publish()).rejects.toThrow(`origin/main is ${shown}, expected ${REVIEWED}`);
      expect(rig.pushes.map(({ remote }) => remote)).toEqual(['origin']);
      expect(rig.proof.load().legs.origin.state).toBe('unknown');
      expect(rig.proof.load().legs.mirror.state).toBe('pending');
    }
  );
});

describe('between the legs and at the end: both push endpoints must answer with the candidate before PUBLISHED', () => {
  it('a push destination that changes while the origin push runs is caught by the readback, which defers as UNKNOWN', async () => {
    const rig = createRig();
    let moved = false;
    const base = rig.destinations;
    const destinations = () => ({ ...base(), ...(moved ? { origin: ['ssh://replacement.invalid/repo.git'] } : {}) });
    rig.onPush = ({ remote }) => {
      if (remote === 'origin') moved = true;
    };
    const result = await rig.publish(REVIEWED, { dependencies: { destinations } });
    expect(result).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      disposition: 'UNKNOWN',
      phase: 'origin-readback-after-push',
      origin: null,
      pushes: { origin: 1, mirror: 0 },
    });
    expect(result.reason).toContain('push destination of origin changed');
    expect(rig.pushes.map(({ remote }) => remote)).toEqual(['origin']);
  });

  it('the mirror moving after the origin push leaves it untouched, the origin leg delivered', async () => {
    const rig = createRig();
    rig.onPush = ({ remote, remoteTips }) => {
      if (remote === 'origin') remoteTips.mirror = ADVANCED;
    };
    await expect(rig.publish()).rejects.toThrow(/mirror\/main moved during publication/);
    expect(rig.pushes.map(({ remote }) => remote)).toEqual(['origin']);
    expect(rig.proof.load().legs.origin).toEqual({ state: 'delivered', tip: REVIEWED });
  });

  it('the origin moving after its own readback and before the mirror leg leaves the mirror untouched', async () => {
    const rig = createRig();
    // origin reads: preflight(1), after CI(2), before push(3), readback(4), then the check before the mirror leg(5)
    rig.lsRemote = (remote, n) => (remote === 'origin' && n === 5 ? ADVANCED : undefined);
    await expect(rig.publish()).rejects.toThrow(/origin\/main moved before mirror sync/);
    expect(rig.pushes.map(({ remote }) => remote)).toEqual(['origin']);
  });

  it('a mirror that is not at the candidate after the mirror push is reported, not published', async () => {
    const rig = createRig();
    rig.lsRemote = (remote, _n, since) => (remote === 'mirror' && since === 1 ? ADVANCED : undefined);
    await expect(rig.publish()).rejects.toThrow(`mirror/main is ${ADVANCED}`);
  });

  it('an origin that moved after the mirror push is reported, not published', async () => {
    const rig = createRig();
    rig.lsRemote = (remote, _n, since) => (remote === 'origin' && since === 1 ? ADVANCED : undefined);
    await expect(rig.publish()).rejects.toThrow(/origin\/main moved to/);
  });

  // After the mirror push the reads are: mirror (1), origin (1), then the final confirmation, origin (2) and mirror (2).
  it.each([
    ['origin', 'origin/main did not confirm', OUTCOME.DEFERRED],
    ['mirror', 'mirror/main did not confirm', OUTCOME.MIRROR_PENDING],
  ])(
    'the final confirmation read of %s answering another tip is no PUBLISHED: UNKNOWN, phase final-readback, leg unknown',
    async (remote, _t, outcome) => {
      const rig = createRig();
      rig.lsRemote = (name, _n, since) => (name === remote && since === 2 ? ADVANCED : undefined);
      const result = await rig.publish();
      expect(result).toMatchObject({
        outcome,
        disposition: 'UNKNOWN',
        phase: 'final-readback',
        pushes: { origin: 1, mirror: 1 },
      });
      expect(result.reason).toContain(`push endpoint of ${remote} did not confirm`);
      expect(result.reason).toContain(ADVANCED);
      expect(exitCodeFor(result.outcome)).toBe(75);
      expect(rig.proof.load().legs[remote].state).toBe('unknown');
    }
  );

  it.each(['origin', 'mirror'])(
    'the final confirmation read of %s failing is sanitised and is no PUBLISHED either',
    async (remote) => {
      const rig = createRig();
      rig.lsRemote = (name, _n, since) => (name === remote && since === 2 ? new Error(`down ${LEAKY}`) : undefined);
      const result = await rig.publish();
      expect(result.outcome).toBe(remote === 'origin' ? OUTCOME.DEFERRED : OUTCOME.MIRROR_PENDING);
      expect(result.reason).toContain('did not confirm');
      expect(result.reason).not.toContain(SECRET);
    }
  );

  it('PUBLISHED names both confirmed tips and counts exactly the pushes that ran', async () => {
    const rig = createRig();
    const result = await rig.publish();
    expect(result).toMatchObject({
      outcome: OUTCOME.PUBLISHED,
      sha: REVIEWED,
      origin: REVIEWED,
      mirror: REVIEWED,
      pushes: { origin: 1, mirror: 1 },
      gateRuns: 1,
    });
    expect(exitCodeFor(result.outcome)).toBe(0);
  });
});

describe('an unresolved proof of one candidate blocks another candidate until both remotes have it', () => {
  const NEXT = 'f'.repeat(40);
  const ancestry = [
    [ORIGIN, REVIEWED],
    [ORIGIN, ORIGIN],
    [ORIGIN, NEXT],
    [REVIEWED, NEXT],
  ];

  it('origin delivered and the mirror still pending (PARTIAL): another candidate is refused as UNKNOWN, with no gate', async () => {
    const rig = createRig({ ancestry });
    rig.onPush = ({ remote }) => {
      if (remote === 'mirror') throw gitError('rejected', { stdout: porcelainRejection() });
    };
    expect(await rig.publish()).toMatchObject({ outcome: OUTCOME.MIRROR_PENDING, disposition: 'PARTIAL' });
    rig.onPush = null;

    const second = await rig.publish(NEXT);

    expect(second).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      disposition: 'UNKNOWN',
      phase: 'gate',
      pushes: { origin: 0, mirror: 0 },
    });
    expect(second.reason).toContain('another candidate has an unresolved publication proof');
    expect(rig.gateRuns).toEqual([REVIEWED]);
    expect(rig.pushes.map(({ sha }) => sha)).toEqual([REVIEWED]);
    expect(rig.proof.load().sha).toBe(REVIEWED);
  });

  it('control: once both remotes hold the first candidate, the next candidate gets its own gate and is published', async () => {
    const rig = createRig({ ancestry });
    expect(await rig.publish()).toMatchObject({ outcome: OUTCOME.PUBLISHED });
    const second = await rig.publish(NEXT);
    expect(second).toMatchObject({
      outcome: OUTCOME.PUBLISHED,
      sha: NEXT,
      gateRuns: 1,
      pushes: { origin: 1, mirror: 1 },
    });
    expect(rig.gateRuns).toEqual([REVIEWED, NEXT]);
  });
});

describe('the mirror push: PARTIAL versus UNKNOWN', () => {
  const failMirrorWith = (error, { after } = {}) => {
    const rig = createRig();
    rig.onPush = ({ remote, remoteTips }) => {
      if (remote !== 'mirror') return;
      after?.(remoteTips);
      throw error;
    };
    return rig;
  };

  it('a porcelain rejection at the unchanged mirror tip is PARTIAL (origin published, mirror still pending, leg failed)', async () => {
    const rig = failMirrorWith(
      gitError(`rejected ${LEAKY}`, { stdout: porcelainRejection().replace(PUSH_URL, MIRROR_PUSH_URL) })
    );
    const result = await rig.publish();
    expect(result).toMatchObject({
      outcome: OUTCOME.MIRROR_PENDING,
      disposition: 'PARTIAL',
      origin: REVIEWED,
      mirror: ORIGIN,
      pushes: { origin: 1, mirror: 1 },
    });
    expect(result.reason).toContain('Rerun with the same SHA to push only the mirror leg');
    expect(result.reason).not.toContain(SECRET);
    expect(exitCodeFor(result.outcome)).toBe(75);
    expect(rig.proof.load().legs).toEqual({
      origin: { state: 'delivered', tip: REVIEWED },
      mirror: { state: 'failed' },
    });
  });

  it('an ambiguous failure at the unchanged mirror tip is UNKNOWN, with the proof kept and the leg unknown', async () => {
    const rig = failMirrorWith(gitError(`Connection reset ${LEAKY}`));
    const result = await rig.publish();
    expect(result).toMatchObject({
      outcome: OUTCOME.MIRROR_PENDING,
      disposition: 'UNKNOWN',
      origin: REVIEWED,
      mirror: ORIGIN,
    });
    expect(result.reason).toContain('may have been accepted and reset');
    expect(result.reason).not.toContain(SECRET);
    expect(rig.proof.load().legs.mirror.state).toBe('unknown');
  });

  it('a mirror that cannot be read back after a failed push is UNKNOWN with mirror: null, both error texts sanitised', async () => {
    const rig = failMirrorWith(gitError(`push ${LEAKY}`));
    rig.lsRemote = (remote, n) => (remote === 'mirror' && n >= 4 ? new Error(`read ${LEAKY}`) : undefined);
    const result = await rig.publish();
    expect(result).toMatchObject({
      outcome: OUTCOME.MIRROR_PENDING,
      disposition: 'UNKNOWN',
      origin: REVIEWED,
      mirror: null,
      pushes: { origin: 1, mirror: 1 },
    });
    expect(result.reason).not.toContain(SECRET);
    expect(rig.proof.load().legs.mirror.state).toBe('unknown');
  });

  it('a failed mirror push whose readback shows another tip throws, naming it, and records the leg unknown', async () => {
    const rig = failMirrorWith(gitError(`boom ${LEAKY}`), { after: (tips) => void (tips.mirror = ADVANCED) });
    const failure = await rig.publish().catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toContain(`mirror/main changed from ${ORIGIN} to ${ADVANCED}`);
    expect(failure.message).toContain('never force-push');
    expect(failure.message).toContain('Git error: boom connection failed https://example.invalid/r.git');
    expect(failure.message).not.toContain(SECRET);
    expect(rig.proof.load().legs.mirror.state).toBe('unknown');
  });

  it('a failed mirror push whose readback shows the candidate is accepted: PUBLISHED, with both pushes counted', async () => {
    const rig = failMirrorWith(gitError('Connection closed after the update'), {
      after: (tips) => void (tips.mirror = REVIEWED),
    });
    expect(await rig.publish()).toMatchObject({
      outcome: OUTCOME.PUBLISHED,
      pushes: { origin: 1, mirror: 1 },
      mirror: REVIEWED,
    });
  });

  it('a mirror already containing the candidate (ahead of it) with origin behind is RECONCILE: nothing gated or pushed', async () => {
    const rig = createRig({
      origin: ORIGIN,
      mirror: ADVANCED,
      ancestry: [
        [ORIGIN, REVIEWED],
        [ORIGIN, ORIGIN],
        [REVIEWED, ADVANCED],
      ],
    });
    const result = await rig.publish();
    expect(result).toMatchObject({ outcome: OUTCOME.RECONCILE, pushes: { origin: 0, mirror: 0 } });
    expect(exitCodeFor(result.outcome)).toBe(1);
    expect(rig.gateRuns).toEqual([]);
    expect(rig.pushes).toEqual([]);
    expect(rig.ci.waits).toBe(0);
  });
});

describe('the exact candidate: what the live tips must look like before anything is gated', () => {
  it('a git failure while testing "origin is an ancestor of the candidate" is a refusal, not a pass', async () => {
    const rig = createRig({ mergeBase: { [`${ORIGIN}:${REVIEWED}`]: { status: 128, stderr: 'fatal: bad object' } } });
    await expect(rig.publish()).rejects.toThrow(/bad object/);
    expect(rig.gateRuns).toEqual([]);
    expect(rig.pushes).toEqual([]);
  });

  it('a candidate that does not contain origin/main is refused with exactly the explanation for it (git said "no", not "error")', async () => {
    const rig = createRig({ ancestry: [[ORIGIN, ORIGIN]] });
    const failure = await rig.publish().catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toBe('origin/main is not an ancestor of the reviewed commit');
    expect(rig.gateRuns).toEqual([]);
    expect(rig.pushes).toEqual([]);
    expect(rig.leases.releases).toBe(1);
  });

  it('a candidate that does not contain commits only the mirror has is refused with exactly that explanation, naming the remedy', async () => {
    const rig = createRig({
      mirror: MIRROR,
      ancestry: [
        [ORIGIN, REVIEWED],
        [ORIGIN, ORIGIN],
      ],
    });
    const failure = await rig.publish().catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toBe(
      'mirror/main contains commits that are in neither origin/main nor the reviewed commit; audit mirror-only history and merge it into the candidate before publishing'
    );
    expect(rig.gateRuns).toEqual([]);
    expect(rig.pushes).toEqual([]);
  });

  it('a git failure while testing "mirror is an ancestor of the candidate" is a refusal, with the generic message when git said nothing', async () => {
    const rig = createRig({
      mirror: MIRROR,
      ancestry: [
        [ORIGIN, REVIEWED],
        [ORIGIN, ORIGIN],
      ],
      mergeBase: { [`${MIRROR}:${REVIEWED}`]: { status: 128, stderr: '' } },
    });
    await expect(rig.publish()).rejects.toThrow(/could not verify ancestry: mirror\/main contains commits/);
    expect(rig.gateRuns).toEqual([]);
    expect(rig.pushes).toEqual([]);
  });

  it('a git failure while testing whether a tip already contains the candidate is never read as delivered', async () => {
    const rig = createRig({
      mergeBase: {
        [`${REVIEWED}:${ORIGIN}`]: { status: 128, stderr: 'fatal' },
      },
    });
    const result = await rig.publish();
    expect(result.outcome).not.toBe(OUTCOME.ALREADY_DELIVERED);
    expect(result.outcome).toBe(OUTCOME.PUBLISHED);
    expect(rig.pushes).toHaveLength(2);
  });

  it('a candidate that is an ancestor of both live tips is ALREADY-DELIVERED only when both push endpoints confirm, mirror too', async () => {
    const rig = createRig({
      origin: ADVANCED,
      mirror: ADVANCED,
      ancestry: [[REVIEWED, ADVANCED]],
    });
    // The mirror endpoint answers the first read with the tip, then (the confirmation read) with something else.
    rig.lsRemote = (remote, n) => (remote === 'mirror' && n === 2 ? ORIGIN : undefined);
    const result = await rig.publish();
    expect(result).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      disposition: 'UNKNOWN',
      pushes: { origin: 0, mirror: 0 },
    });
    expect(result.reason).toContain('mirror/main looks delivered, but its push endpoint could not confirm it');
    expect(rig.gateRuns).toEqual([]);
    expect(rig.pushes).toEqual([]);
  });

  it('an ALREADY-DELIVERED confirmation that fails to read says so with the failure sanitised, and delivers nothing', async () => {
    const rig = createRig({ origin: ADVANCED, mirror: ADVANCED, ancestry: [[REVIEWED, ADVANCED]] });
    rig.lsRemote = (remote, n) => (remote === 'origin' && n === 2 ? new Error(`read ${LEAKY}`) : undefined);
    const result = await rig.publish();
    expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, disposition: 'UNKNOWN' });
    expect(result.reason).toContain('origin/main looks delivered');
    expect(result.reason).not.toContain(SECRET);
  });

  it('a git failure while testing whether the waited-for landing commit is in a tip is DEFERRED, never read as "not yet"', async () => {
    const rig = createRig({
      origin: DELIVERED,
      mirror: DELIVERED,
      ancestry: [],
      mergeBase: { [`${LANDING}:${DELIVERED}`]: { status: 128, stderr: 'fatal' } },
    });
    const sleeps = [];
    const result = await rig.publish(REVIEWED, {
      untilDelivered: { sha: LANDING, waitSec: 60 },
      dependencies: {
        sleep: async (ms) => void sleeps.push(ms),
        now: (() => {
          let t = 0;
          return () => (t += 1);
        })(),
      },
    });
    expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, pushes: { origin: 0, mirror: 0 } });
    expect(result.reason).toContain('could not be established');
    expect(rig.leases.calls).toBe(0);
    expect(rig.gateRuns).toEqual([]);
  });
});

describe('the push endpoints are refused before any gate or push', () => {
  const withListing = (stdout) => {
    const rig = createRig();
    rig.interceptResult = (args) =>
      args.join(' ') === 'remote get-url --push --all origin' ? { status: 0, stdout, stderr: '' } : undefined;
    return rig;
  };

  it.each([
    ['an option-looking scp URL', '-ohost:path/repo.git'],
    ['an option that spells a proxy command', '-oProxyCommand=x:repo.git'],
    ['a drive-letter path', 'c:repo'],
    ['a transport-helper URL', 'ext::sh -c touch% /tmp/x'],
  ])('refuses %s as ambiguous', async (_label, url) => {
    const rig = withListing(`${url}\n`);
    await expect(rig.publish()).rejects.toThrow(/ambiguous origin push endpoint/);
    expect(rig.remoteCalls()).toEqual([]);
    expect(rig.gateRuns).toEqual([]);
  });

  it('refuses a push URL that git would rewrite when read (ls-remote --get-url answers another URL)', async () => {
    const rig = createRig();
    rig.interceptResult = (args) =>
      args[0] === 'ls-remote' && args[1] === '--get-url'
        ? { status: 0, stdout: 'ssh://elsewhere.invalid/r.git\n', stderr: '' }
        : undefined;
    await expect(rig.publish()).rejects.toThrow(/cannot be read without further URL rewriting/);
    expect(rig.remoteCalls()).toEqual([]);
  });

  it('refuses a push URL whose read fails', async () => {
    const rig = createRig();
    rig.interceptResult = (args) =>
      args[0] === 'ls-remote' && args[1] === '--get-url' ? { status: 128, stdout: '', stderr: 'fatal' } : undefined;
    await expect(rig.publish()).rejects.toThrow(/cannot be read without further URL rewriting/);
  });

  it('accepts the same push URL listed twice as one URL', async () => {
    const rig = createRig();
    const destinations = () => ({ origin: [PUSH_URL, PUSH_URL], mirror: [MIRROR_PUSH_URL] });
    const result = await rig.publish(REVIEWED, { dependencies: { destinations } });
    expect(result.outcome).toBe(OUTCOME.PUBLISHED);
  });

  it('reads every live tip with ls-remote --exit-code against the pinned push URL, origin and mirror alike', async () => {
    const rig = createRig();
    await rig.publish();
    const reads = rig.calls
      .filter(({ args }) => args[0] === 'ls-remote' && args[1] !== '--get-url')
      .map(({ args }) => args);
    expect(reads.length).toBeGreaterThan(6);
    for (const args of reads) {
      expect(args.slice(0, 2)).toEqual(['ls-remote', '--exit-code']);
      expect([PUSH_URL, MIRROR_PUSH_URL]).toContain(args[2]);
      expect(args[3]).toBe(MAIN);
    }
    expect(new Set(reads.map((args) => args[2]))).toEqual(new Set([PUSH_URL, MIRROR_PUSH_URL]));
  });

  it('pushes the candidate by its full sha to refs/heads/main of the pinned URL with --porcelain, origin first', async () => {
    const rig = createRig();
    await rig.publish();
    const pushes = rig.calls.filter(({ args }) => args[0] === 'push').map(({ args }) => args);
    expect(pushes).toEqual([
      ['push', PUSH_URL, `${REVIEWED}:${MAIN}`, '--porcelain'],
      ['push', MIRROR_PUSH_URL, `${REVIEWED}:${MAIN}`, '--porcelain'],
    ]);
  });

  it('upper-case tips answered by an endpoint are read as the same commit', async () => {
    const rig = createRig();
    rig.lsRemote = (remote) => (remote === 'origin' ? `${rig.remoteTips.origin.toUpperCase()}\t${MAIN}` : undefined);
    const result = await rig.publish();
    expect(result.outcome).toBe(OUTCOME.PUBLISHED);
  });

  it('removes the temporary fetch ref after a refused publication, and does not try to remove one it never created', async () => {
    const refused = createRig({ ancestry: [[ORIGIN, ORIGIN]] });
    await expect(refused.publish()).rejects.toThrow(/not an ancestor/);
    expect([...refused.fetchedRefs]).toEqual([]);

    const failing = createRig();
    failing.intercept = (args) => (args[0] === 'fetch' ? new Error('fetch failed') : undefined);
    await expect(failing.publish()).rejects.toThrow(/fetch failed/);
    expect(failing.calls.filter(({ args }) => args[0] === 'update-ref')).toEqual([]);
  });
});

describe('mirror-only synchronisation (requireOrigin: origin must already hold the candidate)', () => {
  const ancestry = [
    [REVIEWED, ADVANCED],
    [MIRROR, REVIEWED],
    [MIRROR, ADVANCED],
  ];

  it('is refused as RECONCILE, with nothing gated or pushed, when origin does not contain the candidate', async () => {
    const rig = createRig({
      origin: ORIGIN,
      mirror: MIRROR,
      ancestry: [
        [ORIGIN, REVIEWED],
        [MIRROR, REVIEWED],
      ],
    });
    const result = await rig.publish(REVIEWED, { requireOrigin: true });
    expect(result).toMatchObject({
      outcome: OUTCOME.RECONCILE,
      sha: REVIEWED,
      origin: ORIGIN,
      mirror: MIRROR,
      pushes: { origin: 0, mirror: 0 },
    });
    expect(result.reason).toContain(
      'mirror-only sync requires origin/main to contain the target at its push endpoint; nothing was pushed'
    );
    expect(rig.gateRuns).toEqual([]);
    expect(rig.pushes).toEqual([]);
    expect(rig.ci.waits).toBe(0);
    expect(rig.leases.releases).toBe(1);
  });

  it('pushes only the mirror, leaves origin at its own newer tip, and reports that tip as origin (never the candidate)', async () => {
    const rig = createRig({ origin: ADVANCED, mirror: MIRROR, ancestry });
    const result = await rig.publish(REVIEWED, { requireOrigin: true });
    expect(result).toMatchObject({
      outcome: OUTCOME.PUBLISHED,
      sha: REVIEWED,
      origin: ADVANCED,
      mirror: REVIEWED,
      pushes: { origin: 0, mirror: 1 },
    });
    expect(rig.pushes).toEqual([{ remote: 'mirror', sha: REVIEWED }]);
    expect(rig.remoteTips).toEqual({ origin: ADVANCED, mirror: REVIEWED });
    expect(describeOutcome(result)).toBe(
      `PUBLISHED: origin/main at ${ADVANCED}, mirror/main at ${REVIEWED} (pushes: origin 0, mirror 1)`
    );
  });

  it('is not reported published if origin moves away from the tip it was judged on while the mirror leg runs', async () => {
    const rig = createRig({ origin: ADVANCED, mirror: MIRROR, ancestry });
    rig.onPush = ({ remoteTips }) => void (remoteTips.origin = DELIVERED);
    const failure = await rig.publish(REVIEWED, { requireOrigin: true }).catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toBe(
      `mirror/main is published at ${REVIEWED}, but origin/main moved to ${DELIVERED}; review the new origin tip and rerun with its accepted SHA.`
    );
  });
});

describe('the push endpoints the publication accepts', () => {
  it('an absolute-path URL names one definite destination and is accepted (it is not an ambiguous shorthand)', async () => {
    const rig = createRig({ pushUrls: { origin: '/srv/git/origin.git', mirror: '/srv/git/mirror.git' } });
    const result = await rig.publish();
    expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 1, mirror: 1 } });
    expect(rig.calls.filter(({ args }) => args[0] === 'push').map(({ args }) => args[1])).toEqual([
      '/srv/git/origin.git',
      '/srv/git/mirror.git',
    ]);
  });
});

describe('a proof that records the partial delivery decides what a rerun may do', () => {
  const ancestry = [
    [ORIGIN, REVIEWED],
    [ORIGIN, ORIGIN],
    [REVIEWED, REVIEWED],
  ];

  it('a mirror leg refused at the old mirror, then a rerun against a different mirror push URL, pushes nothing and says the destination changed', async () => {
    const rig = createRig({ ancestry });
    rig.onPush = ({ remote }) => {
      if (remote === 'mirror')
        throw gitError('rejected', { stdout: porcelainRejection().replace(PUSH_URL, MIRROR_PUSH_URL) });
    };
    expect(await rig.publish()).toMatchObject({ outcome: OUTCOME.MIRROR_PENDING, disposition: 'PARTIAL' });
    rig.onPush = null;
    const pushesBefore = rig.pushes.length;
    rig.urls.mirror = 'ssh://push.example.invalid/another-mirror.git';

    const second = await rig.publish();

    expect(second).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      disposition: 'UNKNOWN',
      phase: 'gate',
      pushes: { origin: 0, mirror: 0 },
    });
    expect(second.reason).toContain(
      'the push destination changed for an unresolved publication proof; nothing was pushed'
    );
    expect(rig.pushes).toHaveLength(pushesBefore);
    expect(rig.gateRuns).toEqual([REVIEWED]);
    expect(rig.proof.load().legs).toEqual({
      origin: { state: 'delivered', tip: REVIEWED },
      mirror: { state: 'failed' },
    });
  });

  it('control: the same rerun against the original mirror URL pushes only the mirror, with no second gate', async () => {
    const rig = createRig({ ancestry });
    rig.onPush = ({ remote }) => {
      if (remote === 'mirror')
        throw gitError('rejected', { stdout: porcelainRejection().replace(PUSH_URL, MIRROR_PUSH_URL) });
    };
    await rig.publish();
    rig.onPush = null;
    const second = await rig.publish();
    expect(second).toMatchObject({ outcome: OUTCOME.PUBLISHED, gateRuns: 0, pushes: { origin: 0, mirror: 1 } });
    expect(rig.gateRuns).toEqual([REVIEWED]);
  });

  it('a candidate whose origin already holds it is gated once with its origin leg recorded delivered, even if CI then defers', async () => {
    const rig = createRig({ origin: REVIEWED, mirror: ORIGIN, ancestry });
    rig.onWaitForCi = () => ({ outcome: OUTCOME.DEFERRED, reason: 'CI is running (queued)' });
    const result = await rig.publish();
    expect(result).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      reason: 'CI is running (queued)',
      gateRuns: 1,
      pushes: { origin: 0, mirror: 0 },
    });
    expect(rig.proof.load().legs).toEqual({
      origin: { state: 'delivered', tip: REVIEWED },
      mirror: { state: 'pending' },
    });
    expect(rig.pushes).toEqual([]);
  });
});

describe('the low-space refusal protects a gate run and nothing else (PEWORK-945), judged conservatively', () => {
  it('a candidate that origin already holds but the mirror does not still needs a gate: TMP-SPACE-LOW', async () => {
    const rig = createRig({
      origin: REVIEWED,
      mirror: ORIGIN,
      ancestry: [
        [REVIEWED, REVIEWED],
        [ORIGIN, REVIEWED],
        [ORIGIN, ORIGIN],
      ],
      tmpSpace: () => SPACE_LOW,
    });
    const result = await rig.publish();
    expect(result).toMatchObject({
      outcome: OUTCOME.TMP_SPACE_LOW,
      reason: SPACE_LOW.reason,
      pushes: { origin: 0, mirror: 0 },
    });
    expect(rig.leases.calls).toBe(0);
    expect(rig.gateRuns).toEqual([]);
    expect(result.phase).toBeUndefined();
  });

  it('any doubt about delivery (a refused push configuration) under low space is TMP-SPACE-LOW, not that configuration error', async () => {
    const rig = createRig({ tmpSpace: () => SPACE_LOW });
    const destinations = () => ({ origin: [PUSH_URL, MIRROR_PUSH_URL], mirror: [MIRROR_PUSH_URL] });
    const result = await rig.publish(REVIEWED, { dependencies: { destinations } });
    expect(result).toMatchObject({ outcome: OUTCOME.TMP_SPACE_LOW });
    expect(exitCodeFor(result.outcome)).toBe(73);
    expect(rig.leases.calls).toBe(0);
  });

  it('a stored proof for another commit is no exemption from the low-space refusal', async () => {
    const rig = createRig({ tmpSpace: () => SPACE_LOW });
    rig.proof.save({ sha: ADVANCED });
    const result = await rig.publish();
    expect(result.outcome).toBe(OUTCOME.TMP_SPACE_LOW);
  });
});

describe('the SSH keepalive hand-off in the result', () => {
  it('a keepalive resolution that throws is recorded sanitised, and the publication still goes ahead', async () => {
    const rig = createRig();
    const result = await rig.publish(REVIEWED, {
      dependencies: {
        keepalive: () => {
          throw new Error(`spawn failed ${LEAKY}`);
        },
      },
    });
    expect(result.outcome).toBe(OUTCOME.PUBLISHED);
    expect(result.transport.origin.push.code).toBe('resolve-error');
    expect(result.transport.origin.push.reason).not.toContain(SECRET);
  });

  it('carries the effectiveness verdict of the origin push into the transport report', async () => {
    const rig = createRig();
    const effective = { status: 'effective', interval: 15, countMax: 6, basis: 'command line' };
    const result = await rig.publish(REVIEWED, {
      env: { PATH: '/p' },
      dependencies: {
        keepalive: () => ({
          applied: true,
          source: 'default',
          added: ['ServerAliveInterval=15'],
          env: { GIT_SSH_COMMAND: 'ssh -o X=1' },
          effective,
        }),
      },
    });
    expect(result.transport).toEqual({
      origin: { push: { applied: true, source: 'default', added: ['ServerAliveInterval=15'], effective } },
    });
    // origin calls carry the planned variable on top of the environment given; the mirror's calls do not
    const originCalls = rig.pushOptions.filter((o) => o.publicationRemote === 'origin');
    expect(originCalls[0].env).toMatchObject({ PATH: '/p', GIT_SSH_COMMAND: 'ssh -o X=1' });
    expect(rig.pushOptions.find((o) => o.publicationRemote === 'mirror').env.GIT_SSH_COMMAND).toBeUndefined();
  });
});

describe('the one outcome line and the one error line (partial and unknown outcomes are reported, never hidden)', () => {
  const base = { sha: REVIEWED, reason: 'why' };

  it('shows the disposition of a PARTIAL or UNKNOWN outcome in brackets, after the outcome', () => {
    expect(
      describeOutcome({
        ...base,
        outcome: OUTCOME.MIRROR_PENDING,
        disposition: 'PARTIAL',
        pushes: { origin: 1, mirror: 1 },
      })
    ).toBe(`MIRROR-PENDING [PARTIAL]: why (candidate ${REVIEWED.slice(0, 9)}; pushes: origin 1, mirror 1)`);
    expect(
      describeOutcome({
        ...base,
        outcome: OUTCOME.DEFERRED,
        disposition: 'UNKNOWN',
        phase: 'final-readback',
        pushes: { origin: 1, mirror: 1 },
      })
    ).toBe(
      `DEFERRED [UNKNOWN]: why (candidate ${REVIEWED.slice(0, 9)}; pushes: origin 1, mirror 1; phase: final-readback)`
    );
  });

  it('says "none" only when neither leg was pushed, and names a single pushed leg', () => {
    expect(describeOutcome({ ...base, outcome: OUTCOME.DEFERRED, pushes: { origin: 0, mirror: 1 } })).toContain(
      'pushes: origin 0, mirror 1'
    );
    expect(describeOutcome({ ...base, outcome: OUTCOME.DEFERRED, pushes: { origin: 1, mirror: 0 } })).toContain(
      'pushes: origin 1, mirror 0'
    );
    expect(describeOutcome({ ...base, outcome: OUTCOME.DEFERRED })).toContain('pushes: none');
  });

  it('a PUBLISHED line names an origin tip that is not the candidate, and otherwise says both are at the candidate', () => {
    expect(
      describeOutcome({ ...base, outcome: OUTCOME.PUBLISHED, origin: ADVANCED, pushes: { origin: 0, mirror: 1 } })
    ).toBe(`PUBLISHED: origin/main at ${ADVANCED}, mirror/main at ${REVIEWED} (pushes: origin 0, mirror 1)`);
    expect(
      describeOutcome({ ...base, outcome: OUTCOME.PUBLISHED, origin: REVIEWED, pushes: { origin: 1, mirror: 1 } })
    ).toBe(`PUBLISHED: origin/main and mirror/main at ${REVIEWED} (pushes: origin 1, mirror 1)`);
  });

  it('keeps the reason and the abbreviation of the candidate to nine characters', () => {
    const line = describeOutcome({
      ...base,
      outcome: OUTCOME.BUSY,
      reason: 'another publication request holds the lease',
      pushes: { origin: 0, mirror: 0 },
    });
    expect(line).toBe(
      `BUSY: another publication request holds the lease (candidate ${REVIEWED.slice(0, 9)}; pushes: none)`
    );
    expect(REVIEWED.slice(0, 9)).toHaveLength(9);
  });

  it('describeError: no phase prefix when the error names none, an object with a message is still one line', () => {
    expect(describeError(Object.assign(new Error('x'), { phase: '' }))).toBe('publish-main: x');
    expect(describeError(Object.assign(new Error('x'), { phase: 'gate' }))).toBe('publish-main: [gate] x');
  });

  it('describeTransport: names the reason code of a skipped push and the verdict of the keepalive in force', () => {
    expect(describeTransport({ origin: { push: { applied: false, code: 'not-ssh-url', reason: 'r' } } })).toBe(
      'ssh keepalive, origin: push not applied (not-ssh-url)'
    );
    const applied = { applied: true, source: 'default', added: ['ServerAliveInterval=15', 'ServerAliveCountMax=6'] };
    expect(
      describeTransport({
        origin: { push: { ...applied, effective: { status: 'effective', interval: 15, countMax: 6 } } },
      })
    ).toBe(
      'ssh keepalive, origin: push applied (ServerAliveInterval=15, ServerAliveCountMax=6; on default), effective on the command line (15s x 6)'
    );
    expect(
      describeTransport({
        origin: { push: { ...applied, effective: { status: 'ineffective', interval: 0, countMax: null } } },
      })
    ).toBe(
      'ssh keepalive, origin: push applied (ServerAliveInterval=15, ServerAliveCountMax=6; on default), INEFFECTIVE on the command line (interval 0s, count unread): an earlier -o wins'
    );
    expect(
      describeTransport({
        origin: { push: { ...applied, effective: { status: 'unknown', interval: null, countMax: null } } },
      })
    ).toBe(
      'ssh keepalive, origin: push applied (ServerAliveInterval=15, ServerAliveCountMax=6; on default), effectiveness unverified (not settled by the command line)'
    );
    expect(
      describeTransport({
        origin: {
          fetch: { applied: false, code: 'git-ssh-wrapper', reason: 'r' },
          push: { applied: false, code: 'not-openssh', reason: 'r' },
        },
      })
    ).toBe('ssh keepalive, origin: read not applied (git-ssh-wrapper); push not applied (not-openssh)');
  });
});
