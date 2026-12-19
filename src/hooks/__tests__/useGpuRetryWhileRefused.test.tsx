import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GPU_RETRY_MARGIN_MS, usePreviewWhenGpuBack, useGpuRetryWhileRefused } from '../useGpuRetryWhileRefused.ts';
import { useFilterDialog, type PreviewScheduler } from '../useFilterDialog.ts';
import { useFilterGallery } from '../useFilterGallery.ts';
import { clearCommandStatus } from '../command-status-store.ts';
import type { FilterStack } from '../../filters/filter-stack.ts';
import {
  DEFAULT_GPU_LIFECYCLE_POLICY,
  INITIAL_GPU_LIFECYCLE,
  gpuRetryInMs,
  mayCreateGpuContext,
  type GpuLifecycleSnapshot,
  type GpuRunnerState,
} from '../../filters/gpu-runner-lifecycle.ts';
import {
  getGpuState,
  getWebGL2FilterRunner,
  gpuRetryDueInMs,
  resetWebGL2FilterRunnerForTests,
} from '../../filters/webgl2-filter-runner.ts';
import { fakeGl, installCanvas, type FakeGl } from '../../__tests__/fixtures/fake-webgl2.ts';

/**
 * PEWORK-1036: a GPU refusal left on screen in the `lost` state asks the GPU again once the lifecycle's
 * backoff allows it, and the dialog or the Gallery previews again when it is back. The real runner and
 * lifecycle run on the fake WebGL2 context (`fake-webgl2.ts`), with the lifecycle's clock injected as
 * the fake timers' `Date.now`, so one `advanceTimersByTime` moves both.
 *
 * The expected times are the policy's, computed by hand (DEFAULT_GPU_LIFECYCLE_POLICY: 2 s after a loss
 * and after the first failure, then 4, 8, 16, 30, 30, 30 s; the 8th failure in a row blocks), plus the
 * 50 ms margin. From a loss at t = 0, with every attempt failing, the attempts fall at
 * 2,050; 4,100 (+2,050); 8,150 (+4,050); 16,200 (+8,050); 32,250 (+16,050); 62,300; 92,350; 122,400 (+30,050 each).
 */

const MARGIN = 50;
const ATTEMPTS_FROM_LOSS = [2_050, 4_100, 8_150, 16_200, 32_250, 62_300, 92_350, 122_400];

const tempUpdateLayer = vi.hoisted(() => vi.fn());
const updateLayerByTool = vi.hoisted(() => vi.fn(async () => true));
const cancelLayerPreview = vi.hoisted(() => vi.fn());
const storeState = vi.hoisted(() => {
  const state = {
    layers: {} as Record<string, unknown>,
    activeLayerId: null as string | null,
    selections: [] as unknown[],
    activeSelectionId: null as string | null,
    previewLayers: { current: {} as Record<string, unknown> },
    documentId: 'doc-1',
    documentRevision: 1,
    branchRevision: 0,
    historyIndex: 3,
  };
  return Object.assign(state, { getCurrentState: () => state });
});
vi.mock('../../contexts/StoreContext.tsx', () => ({ useStore: () => [storeState, vi.fn()] }));
vi.mock('../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ updateLayerByTool, tempUpdateLayer, cancelLayerPreview }),
}));

const pos = { x: 0, y: 0, width: 10, height: 10 };
const layer = {
  id: 'a',
  name: 'a',
  bitmap: { width: 10, height: 10 },
  tmpCanvas: null,
  isBedrock: false,
  visible: true,
  locked: false,
  opacity: 1,
  blendMode: 'source-over',
  order: 0,
  pos,
  presentationBounds: null,
  operations: [],
};
const invertStack: FilterStack = { version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: true }] };

const LOST = 'needs the GPU, and the GPU was lost. Try again when it is back. Nothing was changed.';
const LOST_TOO_OFTEN =
  'needs the GPU, and the GPU was lost too often. Reload the page to use it again. Nothing was changed.';

/** The contexts the runner's canvases hand out, in order; `null` is a GPU that gives none. */
let contexts: (FakeGl | null)[] = [];
let canvases: ReturnType<typeof installCanvas> = [];
const getContextCalls = () => canvases.reduce((sum, canvas) => sum + canvas.getContextCalls, 0);

/** The first context handed out: the one a test loses. */
let firstContext: FakeGl | null = null;

/** A context now, then a loss from outside at the current time; returns when it was lost. */
function createThenLose(): number {
  contexts = [fakeGl({ maxTextureSize: 16384 })];
  expect(getWebGL2FilterRunner()).not.toBeNull();
  act(() => {
    firstContext!.options.lost = true;
    void canvases.at(-1)!.fire('webglcontextlost');
  });
  expect(getGpuState().state).toBe('lost');
  return Date.now();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(1_000_000);
  contexts = [];
  firstContext = null;
  canvases = installCanvas(() => {
    const next = contexts.length > 0 ? contexts.shift()! : null;
    if (next && !firstContext) firstContext = next;
    return next;
  });
  resetWebGL2FilterRunnerForTests({ now: () => Date.now() });
  tempUpdateLayer.mockReset();
  // Each preview writes a new record into the slot, as the store's does.
  tempUpdateLayer.mockImplementation(({ id, toolArgs }: { id: string; toolArgs: unknown }) => {
    storeState.previewLayers.current = { ...storeState.previewLayers.current, [id]: { toolArgs } };
    return true;
  });
  cancelLayerPreview.mockReset();
  cancelLayerPreview.mockImplementation((id: string) => {
    const { [id]: _removed, ...rest } = storeState.previewLayers.current;
    storeState.previewLayers.current = rest;
  });
  clearCommandStatus();
  storeState.layers = { a: layer };
  storeState.activeLayerId = 'a';
  storeState.previewLayers.current = {};
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetWebGL2FilterRunnerForTests();
  clearCommandStatus();
});

/** Advances the fake clock and timers by `ms`, inside `act`. */
const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
/** Advances by `ms` in 50 ms steps, each its own `act`, so React renders and runs its effects between timers. */
const advanceInSteps = (ms: number) => {
  for (let done = 0; done < ms; done += 50) advance(Math.min(50, ms - done));
};

describe('gpuRetryInMs (pure)', () => {
  const lost = (changes: Partial<GpuLifecycleSnapshot>): GpuLifecycleSnapshot =>
    ({
      ...INITIAL_GPU_LIFECYCLE,
      state: 'lost',
      reason: 'context-lost',
      creations: [0],
      ...changes,
    }) as GpuLifecycleSnapshot;

  it.each([
    // [failedCreations, lastAttemptAt, now, expected]: the wait is 2,000 for 0 or 1 failures, then doubles to 30,000.
    [0, 1_000, 1_000, 2_000],
    [0, 1_000, 2_500, 500],
    [0, 1_000, 3_000, 0],
    [1, 1_000, 1_000, 2_000],
    [2, 1_000, 1_000, 4_000],
    [3, 1_000, 2_000, 7_000],
    [4, 1_000, 1_000, 16_000],
    [5, 1_000, 1_000, 30_000],
    [7, 1_000, 31_001, 0],
    // A clock that went backwards waits longer, as mayCreateGpuContext does.
    [0, 5_000, 4_000, 3_000],
  ])('%i failures, last attempt at %i, now %i: %i ms', (failedCreations, lastAttemptAt, now, expected) => {
    expect(gpuRetryInMs(lost({ failedCreations, lastAttemptAt }), now)).toBe(expected);
  });

  it.each(['unknown', 'available', 'restoring', 'blocked'] as const)('is null in %s', (state) => {
    expect(gpuRetryInMs(lost({ state, lastAttemptAt: 0 }), 100_000)).toBeNull();
  });

  it('is null for a clock that is not a finite number, or a loss recorded at one', () => {
    expect(gpuRetryInMs(lost({ lastAttemptAt: 0 }), Number.NaN)).toBeNull();
    expect(gpuRetryInMs(lost({ lastAttemptAt: Number.POSITIVE_INFINITY }), 1_000)).toBeNull();
  });

  it('is null when the budget leaves no creation, and 0 with no attempt recorded', () => {
    expect(gpuRetryInMs(lost({ creations: [1, 2, 3], lastAttemptAt: 0 }), 10_000)).toBeNull();
    expect(gpuRetryInMs(lost({ lastAttemptAt: null }), 10_000)).toBe(0);
  });

  it('is 0 exactly when mayCreateGpuContext allows an attempt', () => {
    for (let failedCreations = 0; failedCreations < 8; failedCreations++) {
      for (let now = 0; now <= 40_000; now += 250) {
        const snapshot = lost({ failedCreations, lastAttemptAt: 1_000 });
        const due = gpuRetryInMs(snapshot, now, DEFAULT_GPU_LIFECYCLE_POLICY);
        expect(due === 0, `${failedCreations} failures at ${now}`).toBe(mayCreateGpuContext(snapshot, now));
      }
    }
  });
});

describe('useGpuRetryWhileRefused', () => {
  it('the margin is the documented 50 ms', () => {
    expect(GPU_RETRY_MARGIN_MS).toBe(MARGIN);
  });

  it('schedules one timer for the rest of the backoff plus the margin, probes once, and stops when the GPU is back', () => {
    const lostAt = createThenLose();
    const calls = getContextCalls();
    // 500 ms pass before the refusal shows: the wait is what is left of the 2 s, not 2 s again.
    advance(500);
    expect(gpuRetryDueInMs()).toBe(1_500);
    contexts = [fakeGl({ maxTextureSize: 16384 })];
    renderHook(() => useGpuRetryWhileRefused(true));
    expect(vi.getTimerCount()).toBe(1);
    advance(1_500 + MARGIN - 1);
    expect(getContextCalls(), 'nothing before the backoff and margin').toBe(calls);
    expect(getGpuState().state).toBe('lost');
    advance(1);
    expect(Date.now() - lostAt).toBe(2_000 + MARGIN);
    expect(getContextCalls()).toBe(calls + 1);
    expect(getGpuState().state).toBe('available');
    expect(vi.getTimerCount(), 'no timer once available').toBe(0);
    advance(600_000);
    expect(getContextCalls()).toBe(calls + 1);
  });

  it('a GPU that never comes back: the attempts back off as the policy says and stop at blocked', () => {
    const lostAt = createThenLose();
    const calls = getContextCalls();
    contexts = [];
    renderHook(() => useGpuRetryWhileRefused(true));
    const seen: number[] = [];
    for (let elapsed = 0; elapsed <= 200_000; elapsed += 50) {
      const before = getContextCalls();
      expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
      advance(50);
      if (getContextCalls() > before) seen.push(Date.now() - lostAt);
    }
    expect(seen).toEqual(ATTEMPTS_FROM_LOSS);
    expect(getContextCalls()).toBe(calls + 8);
    expect(getGpuState()).toMatchObject({ state: 'blocked', reason: 'context-lost', failedCreations: 8 });
    expect(vi.getTimerCount(), 'blocked: no timer').toBe(0);
  });

  it('a failure re-schedules with the doubled wait, then a success ends it', () => {
    createThenLose();
    renderHook(() => useGpuRetryWhileRefused(true));
    contexts = [null, fakeGl({ maxTextureSize: 16384 })];
    advance(2_000 + MARGIN);
    expect(getGpuState()).toMatchObject({ state: 'lost', failedCreations: 1 });
    expect(vi.getTimerCount()).toBe(1);
    expect(gpuRetryDueInMs(), 'after the first failure the wait is 2 s again').toBe(2_000);
    contexts = [null, fakeGl({ maxTextureSize: 16384 })];
    advance(2_000 + MARGIN);
    expect(getGpuState()).toMatchObject({ state: 'lost', failedCreations: 2 });
    expect(gpuRetryDueInMs(), 'after the second, 4 s').toBe(4_000);
    contexts = [fakeGl({ maxTextureSize: 16384 })];
    advance(4_000 + MARGIN - 1);
    expect(getGpuState().state).toBe('lost');
    advance(1);
    expect(getGpuState()).toMatchObject({ state: 'available', failedCreations: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sets no timer and probes nothing while not active, and clears its timer when it stops being active', () => {
    createThenLose();
    const calls = getContextCalls();
    const { rerender } = renderHook(({ active }) => useGpuRetryWhileRefused(active), {
      initialProps: { active: false },
    });
    expect(vi.getTimerCount()).toBe(0);
    advance(600_000);
    expect(getContextCalls()).toBe(calls);
    expect(getGpuState().state).toBe('lost');
    rerender({ active: true });
    expect(vi.getTimerCount()).toBe(1);
    rerender({ active: false });
    expect(vi.getTimerCount()).toBe(0);
    advance(600_000);
    expect(getContextCalls()).toBe(calls);
  });

  it('clears its timer on unmount: nothing fires after', () => {
    createThenLose();
    const calls = getContextCalls();
    const { unmount } = renderHook(() => useGpuRetryWhileRefused(true));
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    advance(600_000);
    expect(getContextCalls()).toBe(calls);
  });

  it('a re-render while waiting keeps one timer, not two', () => {
    createThenLose();
    const { rerender } = renderHook(() => useGpuRetryWhileRefused(true));
    rerender();
    rerender();
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each(['unknown', 'available', 'restoring', 'blocked'] as const)('sets no timer while the GPU is %s', (state) => {
    if (state === 'available') {
      contexts = [fakeGl({ maxTextureSize: 16384 })];
      getWebGL2FilterRunner();
    } else if (state === 'restoring') {
      createThenLose();
      act(() => void canvases[0]!.fire('webglcontextrestored'));
    } else if (state === 'blocked') {
      // No context on first use: no WebGL2, blocked at once.
      getWebGL2FilterRunner();
    }
    expect(getGpuState().state).toBe(state);
    const calls = getContextCalls();
    renderHook(() => useGpuRetryWhileRefused(true));
    expect(vi.getTimerCount()).toBe(0);
    advance(600_000);
    expect(getContextCalls()).toBe(calls);
    expect(getGpuState().state).toBe(state);
  });

  it('a timer that fires early by the lifecycle’s clock probes nothing new and waits for the rest', () => {
    // A lifecycle clock running at 0.9 of the timers' pace: at the first fire (2,050 ms by the timers)
    // it reads 1,845 ms since the loss, so no attempt is allowed; the rest is 155 ms (+50), and at that
    // fire it reads 1,845 + 184.5 = 2,029.5 ms: the attempt is made.
    const start = Date.now();
    resetWebGL2FilterRunnerForTests({ now: () => start + (Date.now() - start) * 0.9 });
    contexts = [fakeGl({ maxTextureSize: 16384 })];
    getWebGL2FilterRunner();
    firstContext!.options.lost = true;
    act(() => void canvases.at(-1)!.fire('webglcontextlost'));
    const calls = getContextCalls();
    contexts = [fakeGl({ maxTextureSize: 16384 })];
    renderHook(() => useGpuRetryWhileRefused(true));
    advance(2_000 + MARGIN);
    expect(getContextCalls(), 'too early by the lifecycle: no attempt').toBe(calls);
    expect(vi.getTimerCount(), 'and one timer for the rest').toBe(1);
    advance(155 + MARGIN - 1);
    expect(getGpuState().state).toBe('lost');
    advance(1);
    expect(getContextCalls()).toBe(calls + 1);
    expect(getGpuState().state).toBe('available');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('usePreviewWhenGpuBack', () => {
  const run = (initial: { active: boolean; state: GpuRunnerState }) => {
    const preview = vi.fn();
    const view = renderHook(({ active, state }) => usePreviewWhenGpuBack(active, state, preview), {
      initialProps: initial,
    });
    return { preview, rerender: view.rerender };
  };

  it.each([
    ['lost', 'available'],
    ['lost', 'restoring'],
    ['restoring', 'available'],
  ] as const)('previews once when, while active, the state moves from %s to %s', (from, to) => {
    const { preview, rerender } = run({ active: true, state: from });
    expect(preview).not.toHaveBeenCalled();
    rerender({ active: true, state: to });
    expect(preview).toHaveBeenCalledTimes(1);
    rerender({ active: true, state: to });
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['unknown', 'available'],
    ['available', 'lost'],
    ['lost', 'blocked'],
    ['available', 'available'],
  ] as const)('asks nothing for %s to %s', (from, to) => {
    const { preview, rerender } = run({ active: true, state: from });
    rerender({ active: true, state: to });
    expect(preview).not.toHaveBeenCalled();
  });

  it('asks nothing when not active, and not later for a change it already saw', () => {
    const { preview, rerender } = run({ active: false, state: 'lost' });
    rerender({ active: false, state: 'available' });
    rerender({ active: true, state: 'available' });
    expect(preview).not.toHaveBeenCalled();
  });
});

describe('the Gaussian Blur dialog left on the lost refusal', () => {
  let frames: (() => void)[] = [];
  const scheduler: PreviewScheduler = (run) => {
    frames.push(run);
    return () => {
      frames = frames.filter((pending) => pending !== run);
    };
  };
  const flushFrame = () => {
    const pending = frames;
    frames = [];
    act(() => {
      for (const run of pending) run();
    });
  };
  const onClose = vi.fn();

  /** The dialog opened with a GPU, its first preview run, then the context lost from outside and that preview refused. */
  function openThenLose(type: 'blur.gaussian' | 'other.fringe-reduction' = 'blur.gaussian', label = 'Gaussian Blur') {
    contexts = [fakeGl({ maxTextureSize: 16384 })];
    const view = renderHook(() => useFilterDialog({ type, onClose, schedulePreview: scheduler }));
    flushFrame();
    expect(tempUpdateLayer).toHaveBeenCalledTimes(1);
    expect(view.result.current.status).toBeNull();
    firstContext!.options.lost = true;
    act(() => void canvases[0]!.fire('webglcontextlost'));
    flushFrame();
    expect(view.result.current.status?.message).toBe(`${label} ${LOST}`);
    expect(tempUpdateLayer).toHaveBeenCalledTimes(1);
    expect(frames).toEqual([]);
    return view;
  }

  beforeEach(() => {
    frames = [];
    onClose.mockClear();
  });

  it('recovers by itself after the backoff: one probe, one preview, the refusal gone', () => {
    const { result } = openThenLose();
    expect(vi.getTimerCount()).toBe(1);
    contexts = [fakeGl({ maxTextureSize: 16384 })];
    advance(2_000 + MARGIN - 1);
    expect(frames).toEqual([]);
    expect(result.current.status?.message).toBe(`Gaussian Blur ${LOST}`);
    advance(1);
    expect(getGpuState().state).toBe('available');
    expect(frames, 'the state change from outside asks for one preview').toHaveLength(1);
    flushFrame();
    expect(tempUpdateLayer).toHaveBeenCalledTimes(2);
    expect(result.current.status).toBeNull();
    expect(storeState.previewLayers.current.a).toBeDefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(frames).toEqual([]);
  });

  // PEWORK-1039 (DF-5): the hook is the dialog's, whatever the filter: Reduce Color Fringing recovers the same way.
  it('Reduce Color Fringing recovers by itself after the backoff too, in its own name', () => {
    const { result } = openThenLose('other.fringe-reduction', 'Reduce Color Fringing');
    expect(vi.getTimerCount()).toBe(1);
    contexts = [fakeGl({ maxTextureSize: 16384 })];
    advance(2_000 + MARGIN);
    expect(getGpuState().state).toBe('available');
    expect(frames).toHaveLength(1);
    flushFrame();
    expect(tempUpdateLayer).toHaveBeenCalledTimes(2);
    expect(tempUpdateLayer.mock.calls[1]![0]).toMatchObject({
      toolArgs: { stack: { filters: [{ type: 'other.fringe-reduction', params: { purpleAmount: 100, reach: 4 } }] } },
    });
    expect(result.current.status).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a GPU that never comes back: no preview per failure, then the blocked reason once, and no timer', () => {
    const { result } = openThenLose();
    contexts = [];
    advanceInSteps(130_000);
    expect(getGpuState()).toMatchObject({ state: 'blocked', failedCreations: 8 });
    // Seven failures kept the state and the reason: they asked for nothing. Blocked asked for one preview.
    expect(frames).toHaveLength(1);
    flushFrame();
    expect(result.current.status?.message).toBe(`Gaussian Blur ${LOST_TOO_OFTEN}`);
    expect(tempUpdateLayer).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closing the dialog clears the timer: no probe after', () => {
    const { unmount } = openThenLose();
    const calls = getContextCalls();
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    advance(600_000);
    expect(getContextCalls()).toBe(calls);
    expect(getGpuState().state).toBe('lost');
  });

  it('a refusal that is not the GPU’s (a locked layer) sets no timer', () => {
    storeState.layers = { a: { ...layer, locked: true } };
    contexts = [fakeGl({ maxTextureSize: 16384 })];
    getWebGL2FilterRunner();
    firstContext!.options.lost = true;
    act(() => void canvases[0]!.fire('webglcontextlost'));
    const { result } = renderHook(() =>
      useFilterDialog({ type: 'blur.gaussian', onClose, schedulePreview: scheduler })
    );
    flushFrame();
    expect(result.current.status?.code).toBe('locked');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the Filter Gallery left on the lost refusal', () => {
  function previewThenLose() {
    contexts = [fakeGl({ maxTextureSize: 16384 })];
    const view = renderHook(() => useFilterGallery());
    act(() => void view.result.current.previewStack(invertStack));
    expect(tempUpdateLayer).toHaveBeenCalledTimes(1);
    expect(view.result.current.status).toBeNull();
    firstContext!.options.lost = true;
    act(() => void canvases[0]!.fire('webglcontextlost'));
    expect(vi.getTimerCount(), 'no refusal on screen yet: no timer').toBe(0);
    // The next edit is refused while the backoff runs.
    act(() => void view.result.current.previewStack(invertStack));
    expect(view.result.current.status?.message).toBe(`Filter Gallery ${LOST}`);
    expect(tempUpdateLayer).toHaveBeenCalledTimes(1);
    return view;
  }

  it('recovers by itself after the backoff: the draft previews again and the refusal goes', () => {
    const { result } = previewThenLose();
    expect(vi.getTimerCount()).toBe(1);
    contexts = [fakeGl({ maxTextureSize: 16384 })];
    advance(2_000 + MARGIN - 1);
    expect(tempUpdateLayer).toHaveBeenCalledTimes(1);
    advance(1);
    expect(getGpuState().state).toBe('available');
    expect(tempUpdateLayer).toHaveBeenCalledTimes(2);
    expect(tempUpdateLayer).toHaveBeenLastCalledWith({ id: 'a', toolArgs: { toolName: 'filter', stack: invertStack } });
    expect(result.current.status).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    advance(600_000);
    expect(tempUpdateLayer).toHaveBeenCalledTimes(2);
  });

  it('a GPU that never comes back ends blocked, with Apply disabled by that reason, and previews nothing', () => {
    const { result } = previewThenLose();
    contexts = [];
    advanceInSteps(130_000);
    expect(getGpuState().state).toBe('blocked');
    expect(result.current.refusal?.message).toBe(`Filter Gallery ${LOST_TOO_OFTEN}`);
    expect(tempUpdateLayer).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an Apply that brings the GPU back after the backoff is due, before the timer fires, commits once and previews nothing', async () => {
    const { result } = previewThenLose();
    contexts = [fakeGl({ maxTextureSize: 16384 })];
    // Due at 2,000 ms after the loss; the timer fires at 2,050. Apply lands at 2,010.
    advance(2_010);
    expect(getGpuState().state).toBe('lost');
    const commits = updateLayerByTool.mock.calls.length;
    let release!: (committed: boolean) => void;
    updateLayerByTool.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        })
    );
    let applied!: Promise<unknown>;
    act(() => {
      applied = result.current.applyStack(invertStack);
    });
    // Apply's own GPU check created the context; React rendered and ran its effects while the commit is pending.
    expect(getGpuState().state).toBe('available');
    expect(tempUpdateLayer, 'no re-preview while Apply runs').toHaveBeenCalledTimes(1);
    await act(async () => {
      release(true);
      await applied;
    });
    await expect(applied).resolves.toMatchObject({ ok: true });
    expect(updateLayerByTool.mock.calls.length - commits).toBe(1);
    expect(tempUpdateLayer).toHaveBeenCalledTimes(1);
    // The commit consumed the draft: it was not replaced, so a second Apply has nothing to apply.
    let again!: unknown;
    await act(async () => {
      again = await result.current.applyStack(invertStack);
    });
    expect(again).toMatchObject({ ok: false, refusal: { code: 'nothing-to-apply' } });
    expect(vi.getTimerCount()).toBe(0);
    advance(600_000);
    expect(tempUpdateLayer).toHaveBeenCalledTimes(1);
    expect(updateLayerByTool.mock.calls.length - commits).toBe(1);
  });

  it('unmounting the Gallery clears the timer', () => {
    const { unmount } = previewThenLose();
    const calls = getContextCalls();
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    advance(600_000);
    expect(getContextCalls()).toBe(calls);
  });
});
