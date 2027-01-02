import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GPU_RETRY_MARGIN_MS, useGpuRetryWhileRefused } from '../useGpuRetryWhileRefused.ts';
import { openPhysicalScope, pageView, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import {
  getGpuState,
  getWebGL2FilterRunner,
  resetWebGL2FilterRunnerForTests,
} from '../../filters/webgl2-filter-runner.ts';
import { fakeGl, installCanvas, type FakeGl } from '../../__tests__/fixtures/fake-webgl2.ts';

/**
 * PEWORK-2312: the automatic GPU retry of `useGpuRetryWhileRefused` is a native producer, so it must start nothing
 * while a common page owner holds the page (an Open that is decoding, a reservation, a semantic operation, or a
 * retirement that is not confirmed). The owners are the real ones of the app's page scope, taken before the timer is
 * due; the runner and the lifecycle are the real ones on the fake WebGL2 context, and the native work is counted.
 *
 * The retry takes the page for heavy work when it is due and starts nothing while the page is held; the tests under
 * "defects" were `it.fails` until it did. The controls state what has to stay true of an idle page and of the owners.
 */

/** Stands in for a refusing admission in front of the real runner; off except in the one control that needs it. */
const guard = vi.hoisted(() => ({ refuse: false, probes: 0, heldAtProbe: [] as boolean[] }));
vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  return {
    ...actual,
    getWebGL2FilterRunner: () => {
      guard.probes += 1;
      guard.heldAtProbe.push(pageView().heavyHeld());
      return guard.refuse ? null : actual.getWebGL2FilterRunner();
    },
  };
});

/** The policy's first wait after a loss, plus the hook's margin. */
const DUE = 2_000 + GPU_RETRY_MARGIN_MS;

/** The context the next creation gets; `null` is a GPU that gives none. */
let nextContext: () => FakeGl | null = () => null;
let handedOut: FakeGl[] = [];
let canvases: ReturnType<typeof installCanvas> = [];

const totals = () => ({
  contextRequests: canvases.reduce((sum, canvas) => sum + canvas.getContextCalls, 0),
  vertexArrays: handedOut.reduce((sum, gl) => sum + gl.calls.createVertexArray, 0),
  textures: handedOut.reduce((sum, gl) => sum + gl.calls.createTexture, 0),
  shaders: handedOut.reduce((sum, gl) => sum + gl.calls.createShader, 0),
});

/** What the first use and the loss allocated; `native()` counts from here. */
let baseline = totals();
const native = () => {
  const now = totals();
  return {
    contextRequests: now.contextRequests - baseline.contextRequests,
    vertexArrays: now.vertexArrays - baseline.vertexArrays,
    textures: now.textures - baseline.textures,
    shaders: now.shaders - baseline.shaders,
  };
};
const NOTHING = { contextRequests: 0, vertexArrays: 0, textures: 0, shaders: 0 };
const ONE_RUNNER = { contextRequests: 1, vertexArrays: 1, textures: 0, shaders: 0 };

const workingGpu = () => {
  const gl = fakeGl({ maxTextureSize: 16384 });
  handedOut.push(gl);
  return gl;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(1_000_000);
  guard.refuse = false;
  handedOut = [];
  nextContext = workingGpu;
  canvases = installCanvas(() => nextContext());
  resetWebGL2FilterRunnerForTests({ now: () => Date.now() });
  resetOpenPhysicalScopeForTests();

  // A runner that worked, then a context lost from outside: the state the hook retries from.
  expect(getWebGL2FilterRunner()).not.toBeNull();
  handedOut[0]!.options.lost = true;
  void canvases[0]!.fire('webglcontextlost');
  expect(getGpuState().state).toBe('lost');
  baseline = totals();
  guard.probes = 0;
  guard.heldAtProbe = [];
});

afterEach(() => {
  // A page reset does not forget owed retirements, so a debt left by one test would refuse the next one's owner.
  debt.owed = false;
  expect(scope().retryUnsettledMemory()).toBe(false);
  resetOpenPhysicalScopeForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetWebGL2FilterRunnerForTests();
});

const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
/** One `act` per step, so React renders and runs its effects between timers. */
const advanceInSteps = (ms: number, step = GPU_RETRY_MARGIN_MS) => {
  for (let done = 0; done < ms; done += step) advance(Math.min(step, ms - done));
};

type Release = () => void;
type Owner = { name: string; take: () => Release };

const scope = () => openPhysicalScope();

/** The owners that have a release notice; each returns the release as its lane performs it. */
const OWNERS: Owner[] = [
  {
    name: 'an Open that is decoding',
    take: () => {
      const token = Symbol('open');
      expect(scope().hold(token)).toBe(true);
      expect(scope().startDecoding(token, 'next.png')).toBe(true);
      return () => {
        scope().release(token);
        scope().notifyIdle({});
      };
    },
  },
  {
    name: 'a reservation',
    take: () => {
      const token = Symbol('reservation');
      expect(scope().hold(token)).toBe(true);
      return () => {
        scope().release(token);
        scope().notifyIdle({});
      };
    },
  },
  {
    name: 'a semantic operation',
    take: () => {
      const result = scope().holdOperation('History');
      if (!('held' in result)) throw new Error(`setup: the operation was refused (${result.refused})`);
      expect(result.held.ready()).toBe(true);
      return () => result.held.release();
    },
  },
];

const debt = { owed: false };

/** The owners above, and the two whose release is told by other paths: a heavy producer and a topology command. */
const MORE_OWNERS: Owner[] = [
  {
    name: 'another heavy producer',
    take: () => {
      const release = scope().holdHeavy('a filter');
      if (!release) throw new Error('setup: the heavy producer was refused');
      return () => release();
    },
  },
  {
    name: 'a topology command',
    take: () => {
      const owner = {};
      expect(scope().beginTopology(owner)).toBe(true);
      return () => scope().endTopology(owner);
    },
  },
];

/** A failed exact retirement: it has no release notice, and is settled by whoever retries it. */
const DEBT: Owner = {
  name: 'an unsettled retirement',
  take: () => {
    debt.owed = true;
    expect(scope().retire({}, () => !debt.owed)).toBe(false);
    expect(scope().hasUnsettledMemory()).toBe(true);
    return () => {
      debt.owed = false;
      expect(scope().retryUnsettledMemory()).toBe(false);
    };
  },
};

describe('the automatic GPU retry and the page owners (PEWORK-2312)', () => {
  describe('controls', () => {
    it('on an idle page: one context and one vertex array when due, then no timer', () => {
      renderHook(() => useGpuRetryWhileRefused(true));
      expect(vi.getTimerCount()).toBe(1);
      advance(DUE - 1);
      expect(native()).toEqual(NOTHING);
      advance(1);
      expect(native()).toEqual(ONE_RUNNER);
      expect(getGpuState().state).toBe('available');
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([...OWNERS, DEBT])('$name is a real owner: another heavy producer is refused until it ends', ({ take }) => {
      const release = take();
      expect(scope().holdHeavy('another producer')).toBeNull();
      renderHook(() => useGpuRetryWhileRefused(true));
      advance(DUE - 1);
      expect(native()).toEqual(NOTHING);
      expect(vi.getTimerCount()).toBe(1);
      act(release);
      const heavy = scope().holdHeavy('another producer');
      expect(heavy).not.toBeNull();
      heavy!();
    });

    it('a dialog closed while an Open holds leaves no timer, and nothing starts after the release', () => {
      const release = OWNERS[0]!.take();
      const { unmount } = renderHook(() => useGpuRetryWhileRefused(true));
      advance(DUE - 1);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
      act(release);
      advance(600_000);
      expect(native()).toEqual(NOTHING);
    });

    it('two consumers on an idle page share one runner: one context', () => {
      renderHook(() => useGpuRetryWhileRefused(true));
      renderHook(() => useGpuRetryWhileRefused(true));
      advance(DUE);
      expect(native()).toEqual(ONE_RUNNER);
      expect(vi.getTimerCount()).toBe(0);
    });

    // A hazard this fix avoids, pinned so that an admission put in front of the runner instead is not mistaken for one:
    // a refusal that only makes the probe return null, changing no lifecycle state, is asked again every margin for as
    // long as it lasts.
    it('a refusal in front of the runner alone would be polled every margin', () => {
      guard.refuse = true;
      renderHook(() => useGpuRetryWhileRefused(true));
      advance(DUE);
      expect(guard.probes).toBe(1);
      advanceInSteps(20 * GPU_RETRY_MARGIN_MS);
      expect(guard.probes).toBe(21);
      expect(native()).toEqual(NOTHING);
      expect(getGpuState().failedCreations).toBe(0);
      expect(vi.getTimerCount()).toBe(1);
    });
  });

  describe('while the page is held', () => {
    for (const { name, take } of [...OWNERS, ...MORE_OWNERS]) {
      it(`while ${name} holds the page the retry starts nothing, and recovers once after it`, () => {
        const release = take();
        renderHook(() => useGpuRetryWhileRefused(true));
        advance(DUE);
        advanceInSteps(20 * GPU_RETRY_MARGIN_MS);
        expect(native()).toEqual(NOTHING);
        expect(getGpuState().state).toBe('lost');
        // Not polled: the runner is not asked and no timer runs while the page is held; the page's notice is what is waited for.
        expect(guard.probes).toBe(0);
        expect(vi.getTimerCount()).toBe(0);

        // PEWORK-1036 as it is: the refusal on screen still recovers by itself once the page is free.
        act(release);
        advanceInSteps(60_000, 1_000);
        expect(native()).toEqual(ONE_RUNNER);
        expect(getGpuState().state).toBe('available');
        expect(vi.getTimerCount()).toBe(0);
        expect(guard.probes).toBe(1);
        // The page was held for the start alone: it is free again, and another producer is admitted.
        expect(guard.heldAtProbe).toEqual([true]);
        const next = scope().holdHeavy('another producer');
        expect(next).not.toBeNull();
        next!();
      });
    }

    it(`while ${DEBT.name} is owed the retry starts nothing`, () => {
      DEBT.take();
      renderHook(() => useGpuRetryWhileRefused(true));
      advance(DUE);
      advanceInSteps(20 * GPU_RETRY_MARGIN_MS);
      expect(native()).toEqual(NOTHING);
      expect(getGpuState().state).toBe('lost');
    });

    it('memory owed has no notice: the next producer to take the page and let it go ends the wait, once', () => {
      const release = DEBT.take();
      renderHook(() => useGpuRetryWhileRefused(true));
      advance(DUE);
      advanceInSteps(20 * GPU_RETRY_MARGIN_MS);
      expect(native()).toEqual(NOTHING);
      expect(guard.probes).toBe(0);
      // Settled by a retry, which tells nobody: the hook is not woken by it.
      release();
      advanceInSteps(60_000, 1_000);
      expect(native()).toEqual(NOTHING);
      // Whoever takes the page next and lets it go says the page is idle.
      const other = scope().holdHeavy('another producer');
      expect(other).not.toBeNull();
      act(() => other!());
      advanceInSteps(60_000, 1_000);
      expect(native()).toEqual(ONE_RUNNER);
      expect(getGpuState().state).toBe('available');
      expect(guard.probes).toBe(1);
    });

    it('a dialog closed while it waits for the page stops listening: the release starts nothing', () => {
      const watchers = () => scope().observe().idleWatchers;
      const idleWatchers = watchers();
      const release = OWNERS[0]!.take();
      const { unmount } = renderHook(() => useGpuRetryWhileRefused(true));
      advance(DUE);
      expect(watchers()).toBe(idleWatchers + 1);
      unmount();
      expect(watchers()).toBe(idleWatchers);
      act(release);
      advanceInSteps(60_000, 1_000);
      expect(native()).toEqual(NOTHING);
      expect(guard.probes).toBe(0);
    });

    it('a dialog that stops being active while it waits for the page stops listening', () => {
      const watchers = () => scope().observe().idleWatchers;
      const idleWatchers = watchers();
      const release = OWNERS[0]!.take();
      const { rerender } = renderHook(({ active }) => useGpuRetryWhileRefused(active), {
        initialProps: { active: true },
      });
      advance(DUE);
      expect(watchers()).toBe(idleWatchers + 1);
      rerender({ active: false });
      expect(watchers()).toBe(idleWatchers);
      act(release);
      advanceInSteps(60_000, 1_000);
      expect(native()).toEqual(NOTHING);
    });

    it('a wait ends with no watcher left, whether the retry then starts or is refused again', () => {
      const watchers = () => scope().observe().idleWatchers;
      const idleWatchers = watchers();
      const first = OWNERS[0]!.take();
      renderHook(() => useGpuRetryWhileRefused(true));
      advance(DUE);
      expect(watchers()).toBe(idleWatchers + 1);
      // The page is free for a moment and taken again before the retry's timer fires: it asks, is refused, and waits again.
      act(first);
      expect(watchers()).toBe(idleWatchers);
      const second = OWNERS[1]!.take();
      advance(GPU_RETRY_MARGIN_MS);
      expect(native()).toEqual(NOTHING);
      expect(guard.probes).toBe(0);
      expect(watchers()).toBe(idleWatchers + 1);
      act(second);
      advanceInSteps(60_000, 1_000);
      expect(native()).toEqual(ONE_RUNNER);
      expect(guard.probes).toBe(1);
      expect(watchers()).toBe(idleWatchers);
    });

    it('memory owed that settles before the retry is due is settled by the retry itself, which then starts', () => {
      DEBT.take();
      renderHook(() => useGpuRetryWhileRefused(true));
      advance(DUE - GPU_RETRY_MARGIN_MS);
      // Settled without a retry of its own: the page finds it settled when the retry asks.
      debt.owed = false;
      advance(GPU_RETRY_MARGIN_MS);
      expect(native()).toEqual(ONE_RUNNER);
      expect(getGpuState().state).toBe('available');
      expect(guard.heldAtProbe).toEqual([true]);
    });

    it('a retry refused for a page owner is not counted as a GPU failure and moves no backoff', () => {
      nextContext = () => null;
      const before = getGpuState();
      OWNERS[0]!.take();
      renderHook(() => useGpuRetryWhileRefused(true));
      advance(DUE);
      expect({
        failedCreations: getGpuState().failedCreations,
        lastAttemptAt: getGpuState().lastAttemptAt,
      }).toEqual({ failedCreations: before.failedCreations, lastAttemptAt: before.lastAttemptAt });
    });
  });
});
