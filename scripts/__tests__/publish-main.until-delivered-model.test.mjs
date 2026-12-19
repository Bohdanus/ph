/**
 * PROPOSED (independent review of PEWORK-953). Goes to scripts/__tests__/publish-main.until-delivered-model.test.mjs.
 * Passes at HEAD 77b23dff8. A model-based sweep of `publishMain --until-delivered`: a small independent oracle of the
 * documented table (docs/PUBLICATION-GUARD.md "Waiting for a delivery") is compared with the real wait on 3 000 seeded random
 * worlds: what the live tips say (neither / origin only / mirror only / both / unreadable / delivered but not confirmed by
 * the endpoint / a push configuration the publication refuses), whether the lease is free, what changes in the instant the
 * lease is won and between polls, and how long each pause really takes (as asked, not at all, exactly the rest of the budget,
 * ten times longer). Hermetic: an in-memory fake git (no repository, no remote), injected clock, sleep and lease, no
 * wall-clock assertion. Needs NO sandbox runner (no lock, HOME or TMPDIR is touched).
 * Registration: test-write-boundaries REVIEWED entry
 *   'publish-main.until-delivered-model.test.mjs': { scope: 'Dependency-injected publishMain over an in-memory fake git, a fake lease and a fake clock; no filesystem, subprocess or network.', patterns: '' }
 * suite-budgets: none (it sets no testTimeout). It also pins the parseArgs refusal of an unknown flag that carries a value.
 */
import { describe, expect, it } from 'vitest';

import { DELIVERY_WAIT, exitCodeFor, OUTCOME } from '../lib/publication-guard.mjs';
import { parseArgs, publishMain } from '../publish-main.mjs';

const ORIGIN = 'a'.repeat(40);
const CANDIDATE = 'c'.repeat(40);
const LANDING = 'e'.repeat(40);
const DELIVERED = '1'.repeat(40);
const ADVANCED = '2'.repeat(40);
const PUSH_URL = 'ssh://push.example.invalid/origin.git';
const MIRROR_PUSH_URL = 'ssh://push.example.invalid/mirror.git';

/**
 * What the two live tips say about the landing commit:
 *   down     the origin push endpoint cannot be read
 *   flaky    both tips contain it, but the push endpoint answers the confirming read with another tip
 *   refused  the publication would refuse the push configuration (two push URLs for origin)
 *   gitfail  git cannot answer whether the landing commit is an ancestor of a tip (an error status, not "no")
 */
const WORLDS = ['neither', 'origin', 'mirror', 'both', 'down', 'flaky', 'refused', 'gitfail'];
const DRIFTS = ['asked', 'asked', 'zero', 'rest', 'big'];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A fake git over two mutable tips; `setWorld` moves them. Only what the delivery wait and a plain publication call. */
function createWorld() {
  const tips = { origin: ORIGIN, mirror: ORIGIN };
  let state = 'neither';
  let originReads = 0;
  const fetched = new Map();
  const pushes = [];
  const gateRuns = [];
  const ancestry = new Set([`${ORIGIN}:${CANDIDATE}`, `${ORIGIN}:${ORIGIN}`, `${LANDING}:${DELIVERED}`]);
  const tipOf = (target) => (target === PUSH_URL ? 'origin' : target === MIRROR_PUSH_URL ? 'mirror' : target);
  return {
    pushes,
    gateRuns,
    setWorld(next) {
      state = next;
      originReads = 0;
      tips.origin = ['origin', 'both', 'flaky'].includes(next) ? DELIVERED : ORIGIN;
      tips.mirror = ['mirror', 'both', 'flaky'].includes(next) ? DELIVERED : ORIGIN;
    },
    destinations: () => ({
      origin: state === 'refused' ? [PUSH_URL, `${PUSH_URL}.second`] : [PUSH_URL],
      mirror: [MIRROR_PUSH_URL],
    }),
    git(args) {
      const [command, first, second] = args;
      if (command === 'rev-parse' && first === '--verify') {
        const name = args[2].replace(/\^\{commit\}$/, '');
        return fetched.get(name) ?? name;
      }
      if (command === 'ls-remote') {
        const which = tipOf(args[2]);
        if (which === 'origin') {
          if (state === 'down') throw new Error('connection reset by peer');
          originReads += 1;
          // `flaky`: the first read of an observation is the tip, the confirming read after it is something else.
          if (state === 'flaky' && originReads % 2 === 0) return `${ADVANCED}\trefs/heads/main`;
        }
        return `${tips[which]}\trefs/heads/main`;
      }
      if (command === 'fetch') {
        const [, ref] = args[4].split(':');
        fetched.set(ref, tips[tipOf(args[3])]);
        return '';
      }
      if (command === 'update-ref') return '';
      if (command === 'push') {
        const which = tipOf(first);
        pushes.push(which);
        tips[which] = second.split(':')[0];
        return '';
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    },
    gitResult(args) {
      if (args[0] === '-c') {
        const match = /^remote\.(.+)\.url=(.+)$/.exec(args[1]);
        return { status: 0, stdout: `${match[1]}\t${match[2]} (push)\n`, stderr: '' };
      }
      if (args[0] === 'ls-remote' && args[1] === '--get-url')
        return { status: 0, stdout: `${args.at(-1)}\n`, stderr: '' };
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
        if (state === 'gitfail' && args[2] === LANDING) return { status: 128, stdout: '', stderr: 'fatal: bad object' };
        return { status: ancestry.has(`${args[2]}:${args[3]}`) ? 0 : 1, stdout: '', stderr: '' };
      }
      throw new Error(`unexpected gitResult call: ${args.join(' ')}`);
    },
  };
}

/** The documented table as an executable oracle, written from the doc and the card, not from the code. */
function oracle({ waitSec, world, lease, won, drift }) {
  const budgetMs = waitSec * 1000;
  const maxPolls = Math.ceil(budgetMs / DELIVERY_WAIT.pollMs);
  let polls = 0;
  let elapsed = 0;
  const asks = [];
  let leaseCalls = 0;
  let wins = 0;
  const verdict = (state) =>
    state === 'both'
      ? OUTCOME.ALREADY_DELIVERED
      : state === 'origin'
        ? OUTCOME.MIRROR_PENDING
        : state === 'mirror'
          ? OUTCOME.RECONCILE
          : null;
  const done = (outcome) => ({ outcome, polls, leaseCalls, wins, asks });
  for (;;) {
    const state = world(polls);
    let blocked;
    if (state === 'refused') return done('THROW');
    if (['down', 'flaky', 'gitfail'].includes(state)) blocked = OUTCOME.DEFERRED;
    else if (verdict(state)) return done(verdict(state));
    else {
      leaseCalls += 1;
      if (!lease(leaseCalls)) blocked = OUTCOME.BUSY;
      else {
        wins += 1;
        const under = won(wins);
        if (under === 'refused') return done('THROW');
        if (['down', 'flaky', 'gitfail'].includes(under)) blocked = OUTCOME.DEFERRED;
        else if (verdict(under)) return done(verdict(under));
        else return done(OUTCOME.PUBLISHED);
      }
    }
    const remaining = budgetMs - elapsed;
    if (polls >= maxPolls || remaining <= 0) return done(blocked);
    const asked = Math.min(DELIVERY_WAIT.pollMs, remaining);
    asks.push(asked);
    elapsed += { asked, zero: 0, rest: remaining, big: asked * 10 }[drift(polls)];
    polls += 1;
  }
}

async function runReal({ waitSec, world, lease, won, drift }) {
  const w = createWorld();
  const counters = { leaseCalls: 0, releases: 0, wins: 0, ciWaits: 0, candidates: [] };
  const sleeps = [];
  let elapsed = 0;
  w.setWorld(world(0));
  const guard = {
    lease: async (candidate) => {
      counters.leaseCalls += 1;
      counters.candidates.push(candidate);
      if (!lease(counters.leaseCalls)) return { ok: false, reason: 'another publication request holds the lease' };
      counters.wins += 1;
      w.setWorld(won(counters.wins)); // the world moves in the instant the lease is won
      return { ok: true, release: async () => void (counters.releases += 1) };
    },
    waitForCi: async () => (counters.ciWaits++, { outcome: 'READY' }),
  };
  let stored = null;
  const attempt = publishMain(CANDIDATE, {
    cwd: '/repo',
    untilDelivered: { sha: LANDING, waitSec },
    dependencies: {
      git: (args) => w.git(args),
      gitResult: (args) => w.gitResult(args),
      keepalive: () => ({ applied: false, code: 'unit-harness', reason: 'no ssh' }),
      gate: async (sha) => (w.gateRuns.push(sha), { status: 0 }),
      proof: {
        load: () => stored,
        save: (batch) => void (stored = structuredClone(batch)),
        retire: () => void (stored = null),
      },
      tree: (sha) => `tree-of-${sha}`,
      destinations: () => w.destinations(),
      tmpSpace: () => ({ ok: true }),
      guard,
      now: () => 1_000_000 + elapsed,
      sleep: async (ms) => {
        const remaining = waitSec * 1000 - elapsed;
        elapsed += { asked: ms, zero: 0, rest: remaining, big: ms * 10 }[drift(sleeps.length)];
        sleeps.push(ms);
        if (sleeps.length > 130) throw new Error('unbounded wait');
        w.setWorld(world(sleeps.length));
      },
    },
  });
  const result = await attempt.then(
    (value) => value,
    (error) => ({ outcome: 'THROW', error })
  );
  return { result, w, counters, sleeps };
}

describe('publishMain --until-delivered against an independent model of the documented table', () => {
  it('agrees with the oracle on 3 000 seeded worlds: outcome, exit code, lease attempts, pauses, lease releases, and that only a won, still-open lease ever gates or pushes', async () => {
    const random = mulberry32(953);
    const pick = (items) => items[Math.floor(random() * items.length)];
    const seen = new Map();
    for (let n = 0; n < 3000; n += 1) {
      const waitSec = pick([1, 30, 60, 61, 150, 300, 7200]);
      const worlds = Array.from({ length: 14 }, () => pick(['neither', 'neither', 'neither', ...WORLDS]));
      const leases = Array.from({ length: 14 }, () => random() < 0.45);
      const wons = Array.from({ length: 14 }, () => pick(['neither', 'neither', 'neither', ...WORLDS]));
      const drifts = Array.from({ length: 14 }, () => pick(DRIFTS));
      const scenario = {
        waitSec,
        world: (step) => worlds[Math.min(step, worlds.length - 1)],
        lease: (call) => leases[Math.min(call - 1, leases.length - 1)],
        won: (win) => wons[Math.min(win - 1, wons.length - 1)],
        drift: (step) => drifts[Math.min(step, drifts.length - 1)],
      };
      const expected = oracle(scenario);
      const { result, w, counters, sleeps } = await runReal(scenario);
      const label = `scenario ${n} ${JSON.stringify({ waitSec, worlds, leases, wons, drifts })}`;

      expect(result.outcome, `${label} :: ${result.reason ?? result.error}`).toBe(expected.outcome);
      expect(sleeps, label).toEqual(expected.asks);
      expect(counters.leaseCalls, label).toBe(expected.leaseCalls);
      // The lease is only ever taken for the candidate, and every lease we won is given back, published or not.
      expect(
        counters.candidates.every((candidate) => candidate === CANDIDATE),
        label
      ).toBe(true);
      expect(counters.releases, label).toBe(expected.wins);
      if (result.outcome === OUTCOME.MIRROR_PENDING) expect(result.disposition, label).toBe('PARTIAL');
      const published = result.outcome === OUTCOME.PUBLISHED;
      expect(w.pushes, label).toEqual(published ? ['origin', 'mirror'] : []);
      expect(w.gateRuns, label).toEqual(published ? [CANDIDATE] : []);
      expect(counters.ciWaits, label).toBe(published ? 1 : 0);
      if (result.outcome !== 'THROW') {
        const exits = {
          [OUTCOME.PUBLISHED]: 0,
          [OUTCOME.ALREADY_DELIVERED]: 0,
          [OUTCOME.MIRROR_PENDING]: 75,
          [OUTCOME.RECONCILE]: 1,
          [OUTCOME.BUSY]: 75,
          [OUTCOME.DEFERRED]: 75,
        };
        expect(exitCodeFor(result.outcome), label).toBe(exits[result.outcome]);
        expect(result.pushes, label).toEqual(published ? { origin: 1, mirror: 1 } : { origin: 0, mirror: 0 });
      }
      seen.set(result.outcome, (seen.get(result.outcome) ?? 0) + 1);
    }
    // The sweep is not vacuous: every outcome of the table, and the refused configuration, is reached many times.
    for (const outcome of [
      OUTCOME.PUBLISHED,
      OUTCOME.ALREADY_DELIVERED,
      OUTCOME.MIRROR_PENDING,
      OUTCOME.RECONCILE,
      OUTCOME.BUSY,
      OUTCOME.DEFERRED,
      'THROW',
    ]) {
      expect(seen.get(outcome) ?? 0, outcome).toBeGreaterThan(20);
    }
  });
});

describe('parseArgs refuses a flag it does not know even when that flag carries a value', () => {
  it.each([
    ['--bogus', 'x'],
    ['--force', 'true'],
    ['--wait', '5'],
  ])('%s %s', (flag, value) => {
    expect(() => parseArgs(['--sha', CANDIDATE, flag, value])).toThrow(/usage:/);
    expect(() => parseArgs(['--sha', CANDIDATE, '--until-delivered', LANDING, flag, value])).toThrow(/usage:/);
  });
});
