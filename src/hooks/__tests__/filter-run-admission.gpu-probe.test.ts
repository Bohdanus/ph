/**
 * The GPU questions of a filter run are asked on a page that admits a producer when they could create a runner (PEWORK-2306), are not
 * asked of the runner at all where they could not, and are only a look at what is in hand where a runner is there already. The page is
 * the real one of the app's scope; the lifecycle's state is the caller's and the backoff of a lost runner is decided here, since what
 * they answer decides whether a question can create anything. What the real runner and clock do is in
 * `filter-run-admission.gpu-probe.lifecycle`; the mounted Gallery and dialog cases are in `filter-cold-gpu-admission.store`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openPhysicalScope, pageView, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import { gpuProbeOnAdmittedPage, type GpuQuestions } from '../filter-run-admission.ts';

/** What the lifecycle says is left of a lost runner's backoff: 0 when an attempt is due, null when none will become due. */
const backoff = vi.hoisted(() => ({ ms: 0 as number | null }));
vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  return { ...actual, gpuRetryDueInMs: () => backoff.ms };
});

const scope = () => openPhysicalScope();
const LABEL = 'Gaussian Blur';
type State = 'unknown' | 'available' | 'lost' | 'restoring' | 'blocked';
const NO_RUNNER = { available: false, maxSide: null };
const AVAILABLE = { available: true, maxSide: 4096 };

/**
 * The questions as a caller injects them, counted, with what the page looked like while the runner was asked or looked at. The runner
 * answers `runner` to the asking questions and to the look alike.
 */
function questions(state: State, runner: { available: boolean; maxSide: number | null } = AVAILABLE) {
  const heldWhenAsked: boolean[] = [];
  const heldWhenPeeked: boolean[] = [];
  const gpuAvailable = vi.fn(() => {
    heldWhenAsked.push(pageView().heavyHeld());
    return runner.available;
  });
  const gpuMaxSide = vi.fn(() => runner.maxSide);
  const gpuPeek = vi.fn(() => {
    heldWhenPeeked.push(pageView().heavyHeld());
    return runner.available ? { available: true, maxSide: runner.maxSide } : NO_RUNNER;
  });
  const live: GpuQuestions = { gpuState: () => ({ state }), gpuAvailable, gpuMaxSide, gpuPeek };
  const calls = () => ({
    asked: gpuAvailable.mock.calls.length + gpuMaxSide.mock.calls.length,
    peeked: gpuPeek.mock.calls.length,
  });
  return { live, gpuAvailable, gpuMaxSide, gpuPeek, heldWhenAsked, heldWhenPeeked, calls };
}

/** The owners of the page that a producer must wait for, each with the way it lets go. */
const OWNERS: ReadonlyArray<{ name: string; take: () => () => void }> = [
  {
    name: 'an Open that is decoding',
    take: () => {
      const token = Symbol('open');
      expect(scope().hold(token)).toBe(true);
      expect(scope().startDecoding(token, 'next.png')).toBe(true);
      return () => scope().release(token);
    },
  },
  {
    name: 'a reservation',
    take: () => {
      const token = Symbol('reservation');
      expect(scope().hold(token)).toBe(true);
      return () => scope().release(token);
    },
  },
  {
    name: 'a semantic operation',
    take: () => {
      const result = scope().holdOperation('History');
      if (!('held' in result)) throw new Error(`setup: the operation was refused (${result.refused})`);
      return () => result.held.release();
    },
  },
  {
    name: 'another heavy producer',
    take: () => {
      const release = scope().holdHeavy('a filter');
      if (!release) throw new Error('setup: the heavy producer was refused');
      return () => release();
    },
  },
];

const debt = { owed: false };

beforeEach(() => {
  backoff.ms = 0;
  debt.owed = false;
  resetOpenPhysicalScopeForTests();
});

afterEach(() => {
  debt.owed = false;
  expect(scope().retryUnsettledMemory()).toBe(false);
  resetOpenPhysicalScopeForTests();
});

/** The lifecycles where a question can create or rebuild a runner; `lost` only once its retry is due. */
const STARTING: ReadonlyArray<{ name: string; state: State; ms: number | null }> = [
  { name: 'unknown', state: 'unknown', ms: 0 },
  { name: 'restoring', state: 'restoring', ms: null },
  { name: 'lost with its retry due', state: 'lost', ms: 0 },
  { name: 'lost with no attempt that will become due', state: 'lost', ms: null },
];

/** Where the runner is not asked at all: a lost one is still waiting out its backoff. */
const NOTHING_TO_ASK: ReadonlyArray<{ name: string; state: State; ms: number | null }> = [
  { name: 'lost, waiting out its backoff', state: 'lost', ms: 1_500 },
  { name: 'lost, a tenth of a millisecond from due', state: 'lost', ms: 0.1 },
];

describe('gpuProbeOnAdmittedPage', () => {
  describe.each(STARTING)('with a lifecycle in $name, where a question can create a runner', ({ state, ms }) => {
    beforeEach(() => {
      backoff.ms = ms;
    });

    it('asks on a page held for the questions alone, and gives it back after them', () => {
      const asked = questions(state);
      expect(gpuProbeOnAdmittedPage(LABEL, asked.live)).toEqual({ ok: true, value: AVAILABLE });
      expect(asked.heldWhenAsked).toEqual([true]);
      expect(asked.calls().peeked, 'it asks, and does not only look').toBe(0);
      expect(pageView().heavyHeld()).toBe(false);
      const next = scope().holdHeavy('another producer');
      expect(next).not.toBeNull();
      next!();
    });

    it('asks for the texture limit only of a runner that is there', () => {
      const asked = questions(state, { available: false, maxSide: 4096 });
      expect(gpuProbeOnAdmittedPage(LABEL, asked.live)).toEqual({ ok: true, value: NO_RUNNER });
      expect(asked.gpuMaxSide).not.toHaveBeenCalled();
    });

    it.each(OWNERS)('refuses as busy, and asks nothing, while $name holds the page', ({ take }) => {
      const release = take();
      const asked = questions(state);
      const probed = gpuProbeOnAdmittedPage(LABEL, asked.live);
      expect(asked.calls()).toEqual({ asked: 0, peeked: 0 });
      expect(probed.ok).toBe(false);
      if (!probed.ok) expect(probed.refusal.code).toBe('busy');
      release();
      expect(gpuProbeOnAdmittedPage(LABEL, asked.live).ok).toBe(true);
    });

    it('refuses, and asks nothing, inside a release callback', () => {
      const asked = questions(state);
      const probed = pageView().runRelease(() => gpuProbeOnAdmittedPage(LABEL, asked.live));
      expect(asked.calls()).toEqual({ asked: 0, peeked: 0 });
      expect(probed.ok).toBe(false);
    });

    it('refuses with its own words while memory is still owed, and asks once it is settled', () => {
      debt.owed = true;
      expect(scope().retire({}, () => !debt.owed)).toBe(false);
      const asked = questions(state);
      const refused = gpuProbeOnAdmittedPage(LABEL, asked.live);
      expect(asked.calls()).toEqual({ asked: 0, peeked: 0 });
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.refusal.code).toBe('over-memory-budget');
        expect(refused.refusal.message).toContain('earlier operation');
      }
      debt.owed = false;
      expect(gpuProbeOnAdmittedPage(LABEL, asked.live).ok).toBe(true);
    });

    it('gives the page back when a question throws, and lets the error through', () => {
      const asked = questions(state);
      asked.gpuAvailable.mockImplementationOnce(() => {
        throw new Error('no runner');
      });
      expect(() => gpuProbeOnAdmittedPage(LABEL, asked.live)).toThrow('no runner');
      expect(pageView().heavyHeld()).toBe(false);
    });
  });

  describe.each(['available', 'blocked'] as const)(
    'with a lifecycle that is %s, where a question only looks',
    (state) => {
      // A blocked lifecycle has no runner and can make none: the answer is the look's, and the page is not asked.
      const runner = state === 'available' ? AVAILABLE : NO_RUNNER;

      it.each(OWNERS)(
        'looks at what is in hand, without taking the page or asking the runner, while $name holds it',
        ({ take }) => {
          const release = take();
          const held = pageView().heavyHeld();
          const asked = questions(state, runner);
          expect(gpuProbeOnAdmittedPage(LABEL, asked.live)).toEqual({ ok: true, value: runner });
          expect(asked.heldWhenPeeked).toEqual([held]);
          expect(asked.calls()).toEqual({ asked: 0, peeked: 1 });
          release();
        }
      );

      it('takes the answer of the one look, whatever the runner would say to a question', () => {
        const asked = questions(state, runner);
        asked.gpuAvailable.mockReturnValue(!runner.available);
        expect(gpuProbeOnAdmittedPage(LABEL, asked.live)).toEqual({ ok: true, value: runner });
      });
    }
  );

  describe.each(NOTHING_TO_ASK)('with a lifecycle in $name, where no question can create a runner', ({ state, ms }) => {
    beforeEach(() => {
      backoff.ms = ms;
    });

    it('answers that there is no runner from the lifecycle alone: the runner is not asked, on a free page or a held one', () => {
      const asked = questions(state);
      expect(gpuProbeOnAdmittedPage(LABEL, asked.live)).toEqual({ ok: true, value: NO_RUNNER });
      for (const { take } of OWNERS) {
        const release = take();
        expect(gpuProbeOnAdmittedPage(LABEL, asked.live)).toEqual({ ok: true, value: NO_RUNNER });
        release();
      }
      expect(asked.calls(), 'neither asked nor looked at').toEqual({ asked: 0, peeked: 0 });
      expect(pageView().heavyHeld()).toBe(false);
    });
  });
});
