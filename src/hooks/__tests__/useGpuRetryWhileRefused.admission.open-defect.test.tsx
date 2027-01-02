import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GPU_RETRY_MARGIN_MS, useGpuRetryWhileRefused } from '../useGpuRetryWhileRefused.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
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
 * `it.fails` states correct behaviour that does not hold today. The ordinary tests are controls.
 */

/** Stands in for a refusing admission in front of the real runner; off except in the one control that needs it. */
const guard = vi.hoisted(() => ({ refuse: false, probes: 0 }));
vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  return {
    ...actual,
    getWebGL2FilterRunner: () => {
      guard.probes += 1;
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

    // A hazard for the fix, not behaviour of today's app: nothing refuses the probe today. A refusal that only makes
    // the probe return null, changing no lifecycle state, is asked again every margin for as long as it lasts.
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

  describe('defects', () => {
    for (const { name, take } of OWNERS) {
      it.fails(`while ${name} holds the page the retry starts nothing, and recovers once after it`, () => {
        const release = take();
        renderHook(() => useGpuRetryWhileRefused(true));
        advance(DUE);
        advanceInSteps(20 * GPU_RETRY_MARGIN_MS);
        expect(native()).toEqual(NOTHING);
        expect(getGpuState().state).toBe('lost');

        // PEWORK-1036 as it is: the refusal on screen still recovers by itself once the page is free.
        act(release);
        advanceInSteps(60_000, 1_000);
        expect(native()).toEqual(ONE_RUNNER);
        expect(getGpuState().state).toBe('available');
        expect(vi.getTimerCount()).toBe(0);
      });
    }

    it.fails(`while ${DEBT.name} is owed the retry starts nothing`, () => {
      DEBT.take();
      renderHook(() => useGpuRetryWhileRefused(true));
      advance(DUE);
      advanceInSteps(20 * GPU_RETRY_MARGIN_MS);
      expect(native()).toEqual(NOTHING);
      expect(getGpuState().state).toBe('lost');
    });

    it.fails('a retry refused for a page owner is not counted as a GPU failure and moves no backoff', () => {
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
