/**
 * The GPU questions of a filter run are asked on a page that admits a producer when they could create a runner (PEWORK-2306). The
 * page is the real one of the app's scope; the lifecycle's state is the caller's and its backoff is decided here, since what they
 * answer decides whether a question can create anything. What the real runner does in each state is in
 * `filter-run-admission.gpu-probe.lifecycle`; the mounted Gallery and dialog cases are in `filter-cold-gpu-admission.store`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openPhysicalScope, pageView, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import { gpuProbeOnAdmittedPage } from '../filter-run-admission.ts';

/** What the lifecycle says is left of a lost runner's backoff: 0 when an attempt is due, null when none will become due. */
const backoff = vi.hoisted(() => ({ ms: 0 as number | null }));
vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  return { ...actual, gpuRetryDueInMs: () => backoff.ms };
});

const scope = () => openPhysicalScope();
const LABEL = 'Gaussian Blur';
type State = 'unknown' | 'available' | 'lost' | 'restoring' | 'blocked';
const asked = (state: State) => ({ state });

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

/** The lifecycles where a question can create or rebuild a runner; `lost` only once its backoff is over. */
const STARTING: ReadonlyArray<{ name: string; state: State; ms: number | null }> = [
  { name: 'unknown', state: 'unknown', ms: 0 },
  { name: 'restoring', state: 'restoring', ms: null },
  { name: 'lost with its backoff over', state: 'lost', ms: 0 },
  { name: 'lost with no attempt that will become due', state: 'lost', ms: null },
];

/** Where a question only reads: a runner is in hand, nothing more may be created, or a lost one is still waiting. */
const READING: ReadonlyArray<{ name: string; state: State; ms: number | null }> = [
  { name: 'available', state: 'available', ms: null },
  { name: 'blocked', state: 'blocked', ms: null },
  { name: 'lost, waiting out its backoff', state: 'lost', ms: 1_500 },
];

describe('gpuProbeOnAdmittedPage', () => {
  describe.each(STARTING)('with a lifecycle in $name, where a question can create a runner', ({ state, ms }) => {
    beforeEach(() => {
      backoff.ms = ms;
    });

    it('asks on a page held for the questions alone, and gives it back after them', () => {
      const read = vi.fn(() => ({ heldWhileAsking: pageView().heavyHeld() }));
      const probed = gpuProbeOnAdmittedPage(LABEL, asked(state), read);
      expect(probed).toEqual({ ok: true, value: { heldWhileAsking: true } });
      expect(read).toHaveBeenCalledOnce();
      expect(pageView().heavyHeld()).toBe(false);
      const next = scope().holdHeavy('another producer');
      expect(next).not.toBeNull();
      next!();
    });

    it.each(OWNERS)('refuses as busy, and asks nothing, while $name holds the page', ({ take }) => {
      const release = take();
      const read = vi.fn(() => true);
      const probed = gpuProbeOnAdmittedPage(LABEL, asked(state), read);
      expect(read).not.toHaveBeenCalled();
      expect(probed.ok).toBe(false);
      if (!probed.ok) expect(probed.refusal.code).toBe('busy');
      release();
      expect(gpuProbeOnAdmittedPage(LABEL, asked(state), read)).toEqual({ ok: true, value: true });
    });

    it('refuses, and asks nothing, inside a release callback', () => {
      const read = vi.fn(() => true);
      const probed = pageView().runRelease(() => gpuProbeOnAdmittedPage(LABEL, asked(state), read));
      expect(read).not.toHaveBeenCalled();
      expect(probed.ok).toBe(false);
    });

    it('refuses with its own words while memory is still owed, and asks once it is settled', () => {
      debt.owed = true;
      expect(scope().retire({}, () => !debt.owed)).toBe(false);
      const read = vi.fn(() => 'asked');
      const refused = gpuProbeOnAdmittedPage(LABEL, asked(state), read);
      expect(read).not.toHaveBeenCalled();
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.refusal.code).toBe('over-memory-budget');
        expect(refused.refusal.message).toContain('earlier operation');
      }
      debt.owed = false;
      expect(gpuProbeOnAdmittedPage(LABEL, asked(state), read)).toEqual({ ok: true, value: 'asked' });
    });

    it('gives the page back when the question throws, and lets the error through', () => {
      expect(() =>
        gpuProbeOnAdmittedPage(LABEL, asked(state), () => {
          throw new Error('no runner');
        })
      ).toThrow('no runner');
      expect(pageView().heavyHeld()).toBe(false);
    });
  });

  describe.each(READING)('with a lifecycle in $name, where a question only reads', ({ state, ms }) => {
    beforeEach(() => {
      backoff.ms = ms;
    });

    it.each(OWNERS)('reads as it is, without taking the page, while $name holds it', ({ take }) => {
      const release = take();
      const held = pageView().heavyHeld();
      const read = vi.fn(() => ({ heldWhileAsking: pageView().heavyHeld() }));
      const probed = gpuProbeOnAdmittedPage(LABEL, asked(state), read);
      expect(probed).toEqual({ ok: true, value: { heldWhileAsking: held } });
      expect(read).toHaveBeenCalledOnce();
      release();
    });
  });
});
