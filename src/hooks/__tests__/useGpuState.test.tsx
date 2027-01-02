import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createOpenDecodeLane } from '../../contexts/open-decode-lane.ts';
import { openPhysicalScope, pageView, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import type { ImageUploadResponse } from '../../contexts/useFile.tsx';
import * as runnerModule from '../../filters/webgl2-filter-runner.ts';
import { resetWebGL2FilterRunnerForTests } from '../../filters/webgl2-filter-runner.ts';
import { useGpuState } from '../useGpuState.ts';

/** The runner's creating getter, counted and otherwise the real one: the hook asks it, and a test asks the real one itself. */
vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  return { ...actual, getWebGL2FilterRunner: vi.fn(actual.getWebGL2FilterRunner) };
});

/** PEWORK-1027: the GPU lifecycle as React state, and the probe that settles `unknown`. */

const getContext = vi.fn((): unknown => null);

beforeEach(() => {
  getContext.mockClear();
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext = getContext;
    }
  );
  resetWebGL2FilterRunnerForTests();
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetWebGL2FilterRunnerForTests();
});

describe('useGpuState', () => {
  it('without a probe creates no context and reads unknown', () => {
    const { result } = renderHook(() => useGpuState());
    expect(result.current.state).toBe('unknown');
    expect(getContext).not.toHaveBeenCalled();
  });

  it('with a probe asks once, and re-renders with what it learned', () => {
    const { result, rerender } = renderHook(() => useGpuState(true));
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(result.current).toMatchObject({ state: 'blocked', reason: 'no-webgl2' });
    rerender();
    expect(getContext).toHaveBeenCalledTimes(1);
  });

  it('follows the lifecycle: a reset is seen', () => {
    const { result } = renderHook(() => useGpuState(true));
    expect(result.current.state).toBe('blocked');
    act(() => resetWebGL2FilterRunnerForTests());
    // The reset is seen as `unknown`, and the probe asks again.
    expect(getContext).toHaveBeenCalledTimes(2);
    expect(result.current.state).toBe('blocked');
  });
});

describe('useGpuState: the probe is asked on a page that admits a producer (PEWORK-1672)', () => {
  const scope = () => openPhysicalScope();
  const watchers = () => pageView().observe().idleWatchers;

  /** Whether the memory the test made owed is still owed: cleared by the test's end, so no debt leaks into the next. */
  const debt = { owed: false };

  beforeEach(() => {
    getContext.mockImplementation(() => null);
    debt.owed = false;
    resetOpenPhysicalScopeForTests();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    debt.owed = false;
    expect(scope().retryUnsettledMemory()).toBe(false);
    resetOpenPhysicalScopeForTests();
  });

  /**
   * The owners of the page, each with how it lets go: a custody token's own release tells nobody (its lane does, so the lane's notice is
   * made here), the other owners' ends announce themselves.
   */
  const OWNERS: ReadonlyArray<{ name: string; take: () => () => void }> = [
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
      name: 'a topology command',
      take: () => {
        const owner = {};
        expect(scope().beginTopology(owner)).toBe(true);
        return () => scope().endTopology(owner);
      },
    },
    {
      name: 'another heavy producer',
      take: () => {
        const release = scope().holdHeavy('a filter');
        if (!release) throw new Error('setup: the heavy hold was refused');
        return () => release();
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
  ];

  it('asks on a page held for the question alone', () => {
    const held: boolean[] = [];
    getContext.mockImplementation(() => {
      held.push(pageView().heavyHeld());
      return null;
    });
    renderHook(() => useGpuState(true));
    expect(held).toEqual([true]);
    expect(pageView().heavyHeld()).toBe(false);
    expect(watchers()).toBe(0);
  });

  it.each(OWNERS)('creates nothing while $name holds the page, and asks once when it lets go', ({ take }) => {
    const end = take();
    const { result } = renderHook(() => useGpuState(true));
    expect(getContext).not.toHaveBeenCalled();
    expect(result.current.state).toBe('unknown');
    expect(watchers()).toBe(1);

    act(() => {
      end();
      // The notice brings the hook back through a render: it asks nothing inside the custody that ended.
      expect(getContext).not.toHaveBeenCalled();
    });
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe('blocked');
    expect(watchers()).toBe(0);
  });

  it('stays waiting, with one watcher, when the notice finds the page held again, and asks once when it is free', () => {
    const token = Symbol('open');
    expect(scope().hold(token)).toBe(true);
    expect(scope().startDecoding(token, 'next.png')).toBe(true);
    renderHook(() => useGpuState(true));

    for (let round = 0; round < 3; round += 1) {
      act(() => scope().notifyIdle({}));
      expect(getContext).not.toHaveBeenCalled();
      expect(watchers()).toBe(1);
    }
    scope().release(token);
    act(() => scope().notifyIdle({}));
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(watchers()).toBe(0);
  });

  it('does not create while memory is owed, and asks once it is settled and the page says so', () => {
    debt.owed = true;
    expect(scope().retire({}, () => !debt.owed)).toBe(false);
    const { result } = renderHook(() => useGpuState(true));
    expect(getContext).not.toHaveBeenCalled();
    expect(result.current.state).toBe('unknown');
    expect(watchers()).toBe(1);

    debt.owed = false;
    act(() => scope().notifyIdle({}));
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(watchers()).toBe(0);
  });

  it('waits for a release that is running to end, and asks then', async () => {
    const endRelease = scope().beginRelease();
    renderHook(() => useGpuState(true));
    expect(getContext).not.toHaveBeenCalled();

    await act(async () => {
      endRelease();
      await Promise.resolve();
    });
    expect(getContext).toHaveBeenCalledTimes(1);
  });

  it('ends the wait when the menu closes, and asks nothing when the page is free afterwards', () => {
    const end = OWNERS[0]!.take();
    const { rerender } = renderHook(({ probe }) => useGpuState(probe), { initialProps: { probe: true } });
    expect(watchers()).toBe(1);

    rerender({ probe: false });
    expect(watchers()).toBe(0);
    act(() => end());
    expect(getContext).not.toHaveBeenCalled();

    // Opening the menu again asks, on the free page.
    rerender({ probe: true });
    expect(getContext).toHaveBeenCalledTimes(1);
  });

  it('ends the wait when the hook unmounts, and asks nothing', () => {
    const end = OWNERS[3]!.take();
    const { unmount } = renderHook(() => useGpuState(true));
    expect(watchers()).toBe(1);
    unmount();
    expect(watchers()).toBe(0);
    act(() => end());
    expect(getContext).not.toHaveBeenCalled();
  });

  it('ends the wait for a running release when the menu closes', () => {
    const real = scope().watchReleaseEnd.bind(scope());
    const disposers: Array<ReturnType<typeof vi.fn>> = [];
    vi.spyOn(scope(), 'watchReleaseEnd').mockImplementation((notify) => {
      const stop = real(notify);
      const disposer = vi.fn(stop);
      disposers.push(disposer);
      return disposer;
    });
    const endRelease = scope().beginRelease();
    const { rerender } = renderHook(({ probe }) => useGpuState(probe), { initialProps: { probe: true } });
    expect(disposers).toHaveLength(1);

    rerender({ probe: false });
    expect(disposers[0]).toHaveBeenCalledTimes(1);
    endRelease();
  });

  // The page's own Open lane, not a raw scope: its real custody ends with the notice this wait relies on.
  it('asks once when the real Open lane finishes a decode that held the page', async () => {
    let settle!: (response: ImageUploadResponse) => void;
    const decode = vi.fn(
      () =>
        new Promise<ImageUploadResponse>((resolve) => {
          settle = resolve;
        })
    );
    const lane = createOpenDecodeLane(
      decode,
      { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), unconfirmed: vi.fn() },
      scope()
    );
    lane.mount();
    let pending!: ReturnType<typeof lane.enter>;
    act(() => {
      pending = lane.enter(new File(['pending'], 'external.png'), () => true);
    });
    try {
      expect(scope().decoding()).toBe('external.png');
      const laneWatchers = watchers();
      const { result } = renderHook(() => useGpuState(true));
      expect(getContext).not.toHaveBeenCalled();
      expect(result.current.state).toBe('unknown');
      expect(watchers(), 'the hook waits with one watcher of its own').toBe(laneWatchers + 1);

      await act(async () => {
        settle({ image: { removeAttribute: vi.fn() } } as unknown as ImageUploadResponse);
        const claim = await pending;
        claim?.release('refused');
      });
      expect(scope().decoding()).toBeNull();
      expect(getContext).toHaveBeenCalledTimes(1);
      expect(result.current.state).toBe('blocked');
    } finally {
      lane.unmount();
    }
    expect(watchers()).toBe(0);
  });

  it('asks nothing when taking the page retried a debt whose cleanup already settled the lifecycle', () => {
    const asked = vi.mocked(runnerModule.getWebGL2FilterRunner);
    let tries = 0;
    // Fails when it is registered; the retry that taking the page makes asks the runner itself, as a cleanup that probed would.
    expect(
      scope().retire({}, () => {
        tries += 1;
        if (tries === 1) return false;
        runnerModule.getWebGL2FilterRunner();
        return true;
      })
    ).toBe(false);
    asked.mockClear();
    const { result } = renderHook(() => useGpuState(true));
    expect(tries).toBe(2);
    expect(result.current.state).toBe('blocked');
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(asked, 'once, by the cleanup; the hook does not ask a lifecycle that is known').toHaveBeenCalledTimes(1);
  });

  it('waits for nothing without a probe, or once the lifecycle is known', () => {
    const end = OWNERS[0]!.take();
    renderHook(() => useGpuState(false));
    expect(watchers()).toBe(0);
    end();

    const { rerender } = renderHook(({ probe }) => useGpuState(probe), { initialProps: { probe: true } });
    expect(getContext).toHaveBeenCalledTimes(1);
    const held = OWNERS[3]!.take();
    // The menu closes and opens again on a lifecycle that is known (blocked): there is nothing to ask, so nothing to wait for.
    rerender({ probe: false });
    rerender({ probe: true });
    expect(watchers()).toBe(0);
    expect(getContext).toHaveBeenCalledTimes(1);
    held();
  });
});
