import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useHistory } from '../../contexts/useHistory.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { TOOL_ACTION } from '../../util/constants.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import { forgetFilterDialogParamsForTests, useFilterDialog } from '../useFilterDialog.ts';
import type { RasterCommandResult } from '../raster-command-refusal.ts';
import { getFilterDefinition, type FilterRaster, type RegisteredFilterType } from '../../filters/filter-registry.ts';
import {
  clearPrecomputedFilterResult,
  hasPrecomputedFilterResult,
  takePrecomputedFilterResult,
} from '../../filters/precomputed-filter-result.ts';
import { studioFilterWhole } from '../../filters/studio-bands.ts';
import type { SlicedRunOptions } from '../../filters/sliced-runner.ts';

/**
 * A model of the sliced Apply path of `useFilterDialog` with an independent oracle (PEWORK-1582, PEWORK-1592).
 *
 * The real hook runs under the real store. The scheduler is a list of pending waits the test owns: it wakes
 * a wait, fails it, or leaves it alone. Cancel, close, a layer switch and a failing scheduler are applied
 * at each kind of wait of the path, in order: inside the layer read, before the plan, after the plan, between
 * slices and before the commit (the first wait of a kind stands for the rest; PH_APPLY_MODEL_FULL=1 uses them
 * all). The oracle is written from the contract, not from the code:
 *
 * - a job is disposed exactly once on every path that ends without a commit, and exactly once after a
 *   commit; never twice, never touched after it was disposed;
 * - a run that is left commits nothing, offers nothing, and ends without any scheduler wake;
 * - a wake that arrives after the run ended changes nothing and rejects nothing;
 * - every abort listener a wait installs is removed again;
 * - a run that is not left has the bytes of the whole-raster reference and commits once, at its last wake.
 */

const fixture = vi.hoisted(() => ({ width: 64, height: 48, bandRows: 16 }));

// The default reader reads the layer in bands; three bands here, so the read has two waits of its own.
vi.mock('../filter-layer-raster.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../filter-layer-raster.ts')>();
  return {
    ...actual,
    readLayerFilterRasterInBands: (
      ...[layer, yieldBetween, , signal]: Parameters<typeof actual.readLayerFilterRasterInBands>
    ) => actual.readLayerFilterRasterInBands(layer, yieldBetween, fixture.width * fixture.bandRows, signal),
  };
});

vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const SIZE = { width: fixture.width, height: fixture.height };

/** Reproducible noise with transparent and partly transparent pixels. */
const NOISE = (() => {
  let state = 0x2468ace1;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 24;
  };
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  for (let i = 0; i < SIZE.width * SIZE.height; i++) {
    const kind = next() % 5;
    data.set([next(), next(), next(), kind === 0 ? 0 : kind === 1 ? next() : 255], i * 4);
  }
  return data;
})();
const raster = (): FilterRaster => ({ ...SIZE, data: NOISE.slice() });

/** The layer as the band reader sees it: a canvas that gives back the noise, row by row. */
class ReadbackCanvas {
  getContext() {
    return {
      drawImage() {},
      getImageData(_x: number, y: number, width: number, height: number) {
        return { data: NOISE.slice(y * width * 4, (y + height) * width * 4) };
      },
    };
  }
}

type Spec = Readonly<{
  type: RegisteredFilterType;
  set: Readonly<Record<string, number>>;
  reference: Parameters<typeof studioFilterWhole>[1];
}>;
const SURFACE: Spec = {
  type: 'blur.surface',
  set: { radius: 20, threshold: 30 },
  reference: { kind: 'surface-blur', radius: 20, threshold: 30 },
};
const MEDIAN: Spec = { type: 'noise.median', set: { radius: 3 }, reference: { kind: 'median', radius: 3 } };
const DUST: Spec = {
  type: 'noise.dust-and-scratches',
  set: { radius: 4, threshold: 25 },
  reference: { kind: 'dust-and-scratches', radius: 4, threshold: 25 },
};

const onClose = vi.fn();
const noFrames = (_run: () => void) => () => {};

type Probe = {
  store: ReturnType<typeof useStore>[0];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
  dialog: ReturnType<typeof useFilterDialog> | null;
};
type Harness = { current: Probe };

let dialogOptions: Partial<Parameters<typeof useFilterDialog>[0]> = {};
let dialogType: RegisteredFilterType = 'blur.surface';

function Dialog({ probeRef }: { probeRef: { current: Probe } }) {
  const dialog = useFilterDialog({
    type: dialogType,
    onClose,
    schedulePreview: noFrames,
    ...dialogOptions,
  });
  useLayoutEffect(() => {
    probeRef.current.dialog = dialog;
  });
  useLayoutEffect(
    () => () => {
      probeRef.current.dialog = null;
    },
    [probeRef]
  );
  return null;
}

function Shell({ open, probeRef }: { open: boolean; probeRef: { current: Probe } }) {
  const [store] = useStore();
  const layers = useLayers();
  const history = useHistory();
  useLayoutEffect(() => {
    probeRef.current.store = store;
    probeRef.current.layers = layers;
    probeRef.current.history = history;
  });
  return open ? <Dialog probeRef={probeRef} /> : null;
}

const runs: ToolArgs[] = [];
const taken: (Uint8ClampedArray | null)[] = [];
let processorSpy: MockInstance;

/** The scheduler: every wait the run starts is parked here until the test wakes it, fails it or forgets it. */
type Wait = { wake: () => void; fail: (error: Error) => void };
let waits: Wait[] = [];
const scheduler = () =>
  new Promise<void>((resolve, reject) => {
    waits.push({ wake: resolve, fail: reject });
  });
const makeClock = () => {
  let tick = 0;
  return () => (tick += 5);
};
/** 5 ms a reading and a 40 ms budget: eight units to a slice, so a few slices and a few waits between them. */
const slicedRun = (): SlicedRunOptions =>
  ({ yieldToEventLoop: scheduler, now: makeClock(), sliceBudgetMs: 40 }) as SlicedRunOptions;

type JobSeen = { units: number; results: number; disposed: number; usedAfterDispose: number };
let jobs: JobSeen[] = [];
let duringPlan: (() => void) | null = null;
let disposeThrows = false;
let planSpy: MockInstance | null = null;
let planFails = false;

/** Wraps the planned job: counts what the runner and the dialog do to it; the job still does the real work. */
function watchJobs(type: RegisteredFilterType) {
  // A second dialog in the same test must wrap the real plan, not the first dialog's wrapper.
  planSpy?.mockRestore();
  const sliced = getFilterDefinition(type).algorithms[1].sliced!;
  const plan = sliced.plan.bind(sliced);
  planSpy = vi.spyOn(sliced, 'plan').mockImplementation((...args) => {
    if (planFails) throw new Error('the plan failed');
    const job = plan(...args);
    const seen: JobSeen = { units: 0, results: 0, disposed: 0, usedAfterDispose: 0 };
    jobs.push(seen);
    const planned = {
      ...job,
      runUnit: (index: number) => {
        if (seen.disposed > 0) seen.usedAfterDispose += 1;
        seen.units += 1;
        job.runUnit(index);
      },
      result: () => {
        if (seen.disposed > 0) seen.usedAfterDispose += 1;
        seen.results += 1;
        return job.result();
      },
      dispose: () => {
        seen.disposed += 1;
        job.dispose();
        if (disposeThrows) throw new Error('release failed');
      },
    };
    duringPlan?.();
    return planned;
  });
}

/** Every abort listener the code adds to a signal, and whether it was taken off again. */
const abortListeners = new Set<unknown>();
/** The wait's own listener, as opposed to one that the test runner or the platform adds to a signal. */
const isWaitListener = (listener: unknown) => typeof listener === 'function' && String(listener).includes('finish');
let abortListenersAdded = 0;
let listenerSpies: MockInstance[] = [];
function watchAbortListeners() {
  const proto = Object.getPrototypeOf(new AbortController().signal) as EventTarget;
  const target = (Object.getPrototypeOf(proto) as EventTarget | null) ?? proto;
  const add = target.addEventListener;
  const remove = target.removeEventListener;
  listenerSpies = [
    vi.spyOn(target, 'addEventListener').mockImplementation(function (
      this: EventTarget,
      ...args: Parameters<EventTarget['addEventListener']>
    ) {
      if (this instanceof AbortSignal && args[0] === 'abort' && isWaitListener(args[1])) {
        abortListeners.add(args[1]);
        abortListenersAdded += 1;
      }
      return add.apply(this, args);
    }),
    vi.spyOn(target, 'removeEventListener').mockImplementation(function (
      this: EventTarget,
      ...args: Parameters<EventTarget['removeEventListener']>
    ) {
      if (this instanceof AbortSignal && args[0] === 'abort') abortListeners.delete(args[1]);
      return remove.apply(this, args);
    }),
  ];
}

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason);
};
let errors: MockInstance;
/** What the dialog itself reported (React's own console noise is not its business). */
const reported = () =>
  errors.mock.calls
    .map((call) => String(call[0]))
    .filter((message) => message.includes(getFilterDefinition(dialogType).label));

beforeEach(() => {
  dialogOptions = {};
  dialogType = 'blur.surface';
  runs.length = 0;
  taken.length = 0;
  waits = [];
  jobs = [];
  duringPlan = null;
  disposeThrows = false;
  planFails = false;
  unhandled.length = 0;
  abortListeners.clear();
  abortListenersAdded = 0;
  onClose.mockClear();
  clearPrecomputedFilterResult();
  forgetFilterDialogParamsForTests();
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  process.on('unhandledRejection', onUnhandled);
  watchAbortListeners();
  processorSpy = vi.spyOn(toolProcessors.filter, 'imageProcessor').mockImplementation(() => (args) => {
    runs.push(args);
    const { stack } = args as unknown as {
      stack: { filters: { type: RegisteredFilterType; algo: 1; params: never }[] };
    };
    const entry = stack.filters[0]!;
    taken.push(
      takePrecomputedFilterResult(getFilterDefinition(entry.type).algorithms[entry.algo], raster(), entry.params)
    );
    return [new OffscreenCanvas(SIZE.width, SIZE.height)];
  });
});

afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  for (const spy of listenerSpies) spy.mockRestore();
  listenerSpies = [];
  planSpy?.mockRestore();
  planSpy = null;
  processorSpy.mockRestore();
  errors.mockRestore();
  vi.unstubAllGlobals();
  clearPrecomputedFilterResult();
});

function openDialog(spec: Spec, reader: 'banded' | 'injected') {
  // The layers are made with the real canvas; a stand-in from an earlier dialog of the same test is taken away.
  vi.unstubAllGlobals();
  dialogType = spec.type;
  watchJobs(spec.type);
  dialogOptions = {
    slicedRun: slicedRun(),
    ...(reader === 'injected' ? { readRaster: () => raster() } : {}),
  };
  const probeRef = { current: { dialog: null } as unknown as Probe };
  const view = render(
    <StoreProvider>
      <Shell open={false} probeRef={probeRef} />
    </StoreProvider>
  );
  const result: Harness = probeRef;
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  act(() => {
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: SIZE }, true);
  });
  const background = Object.values(result.current.store.layers)[0]!.id;
  act(() => {
    result.current.layers.createBlankLayer(
      { color: '#000000', opacity: 1, pos: { x: 0, y: 0, ...SIZE } },
      false,
      background
    );
  });
  const a = Object.keys(result.current.store.layers).find((id) => id !== background)!;
  act(() => {
    result.current.layers.setActiveLayer(a);
  });
  const rerender = (open: boolean) =>
    view.rerender(
      <StoreProvider>
        <Shell open={open} probeRef={probeRef} />
      </StoreProvider>
    );
  act(() => rerender(true));
  act(() => {
    for (const [key, value] of Object.entries(spec.set)) result.current.dialog!.setParam(key, value);
  });
  // Only now does the canvas hand back pixels: the layers above were made with the real one.
  vi.stubGlobal('OffscreenCanvas', ReadbackCanvas);
  return { result, a, background, close: () => act(() => rerender(false)) };
}
type Opened = ReturnType<typeof openDialog>;

const dialog = (result: Harness) => {
  const current = result.current.dialog;
  if (!current) throw new Error('the dialog is not open');
  return current;
};
const actions = (result: Harness) =>
  result.current.store.history.map((entry) => [entry.actionName, entry.layerId] as const);

const nextTask = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

/** Lets the run's microtasks settle. */
const settle = () =>
  act(async () => {
    await nextTask();
  });

/** OK, started and left running. */
async function startOk(result: Harness) {
  let outcome: RasterCommandResult | undefined;
  const { ok } = dialog(result);
  await act(async () => {
    void ok().then((value) => {
      outcome = value;
    });
    await nextTask();
  });
  return { outcome: () => outcome };
}
type Run = Awaited<ReturnType<typeof startOk>>;

/** Wakes the oldest wait and lets the run go on to its next one. */
async function wakeNext() {
  const wait = waits.shift();
  if (!wait) throw new Error('the run is not waiting');
  await act(async () => {
    wait.wake();
    await nextTask();
  });
}

async function failNext(error = new Error('the scheduler stopped')) {
  const wait = waits.shift();
  if (!wait) throw new Error('the run is not waiting');
  await act(async () => {
    wait.fail(error);
    await nextTask();
  });
}

const codeOf = (outcome: RasterCommandResult | undefined) =>
  outcome === undefined ? 'running' : outcome.ok ? 'ok' : outcome.refusal.code;

type Kind = 'read' | 'before-plan' | 'after-plan' | 'slice' | 'commit';
const READ_WAITS = fixture.height / fixture.bandRows - 1;
/** PH_APPLY_MODEL_FULL=1 leaves the run at every one of its waits, not only the first of each kind. */
const FULL = process.env.PH_APPLY_MODEL_FULL === '1';

/** What each wait of a run is, from the way the path is built: its length is measured, its order is the contract. */
function kindsOf(reader: 'banded' | 'injected', total: number): Kind[] {
  const kinds: Kind[] = [];
  if (reader === 'banded') {
    for (let wait = 0; wait < READ_WAITS; wait++) kinds.push('read');
    kinds.push('before-plan', 'after-plan');
  }
  while (kinds.length < total - 1) kinds.push('slice');
  kinds.push('commit');
  return kinds;
}

const planned = (kind: Kind) => kind === 'after-plan' || kind === 'slice' || kind === 'commit';

const reference = (spec: Spec) => studioFilterWhole(raster(), spec.reference).data;

/** A run nobody leaves: every wait woken in turn. Returns how many waits it had. */
async function runToEnd(run: Run, onEach?: (index: number) => void) {
  let count = 0;
  while (run.outcome() === undefined) {
    expect(waits, `wait ${count}: the run is parked on exactly one wait`).toHaveLength(1);
    onEach?.(count);
    await wakeNext();
    count += 1;
    if (count > 200) throw new Error('the run never ended');
  }
  return count;
}

/** The facts every end of a run shares, whichever way it ended. */
function expectJobsSettled(expectedJobs: number) {
  expect(jobs, 'planned jobs').toHaveLength(expectedJobs);
  for (const [index, seen] of jobs.entries()) {
    expect(seen.disposed, `job ${index} is disposed exactly once`).toBe(1);
    expect(seen.usedAfterDispose, `job ${index} is not used after it was disposed`).toBe(0);
  }
}

async function expectQuiet() {
  // A late wake or a late rejection has had a macrotask to do harm: nothing is left over.
  await settle();
  expect(unhandled, 'no unhandled rejection').toEqual([]);
  expect(abortListeners.size, 'every abort listener a wait added was removed').toBe(0);
}

/**
 * OK again after a run that was left: the run slot is free, so OK starts a new run. After the planned stages the new
 * run goes to its end and commits once; at the others it is started and left again, which is as far as it needs to go.
 */
async function expectOkWorksAgain(
  opened: Opened,
  history: ReturnType<typeof actions>,
  spec: Spec,
  kind: Kind,
  where: string
) {
  waits = [];
  const jobsBefore = jobs.length;
  const retry = await startOk(opened.result);
  if (kind === 'after-plan' || kind === 'commit') {
    await runToEnd(retry);
    expect(codeOf(retry.outcome()), `${where}: OK again`).toBe('ok');
    expectCommitted(opened.result, history, opened.a, spec);
    expectJobsSettled(jobsBefore + 1);
  } else {
    expect(retry.outcome(), `${where}: OK again starts a run`).toBeUndefined();
    expect(waits, `${where}: and it waits for its scheduler`).toHaveLength(1);
    act(() => dialog(opened.result).cancel());
    await settle();
    expect(codeOf(retry.outcome()), `${where}: and can be left again`).toBe('cancelled');
  }
  await expectQuiet();
}

/** The dialog after a full run that was not left. */
function expectCommitted(result: Harness, history: ReturnType<typeof actions>, a: string, spec: Spec) {
  expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
  expect(runs, 'one commit').toHaveLength(1);
  expect(taken, 'the commit took the offered bytes').toHaveLength(1);
  expect([...taken[0]!], 'the bytes are the whole-raster reference').toEqual([...reference(spec)]);
  expect(hasPrecomputedFilterResult(), 'nothing is kept after the commit').toBe(false);
  expect(dialog(result)?.progress ?? null).toBeNull();
}

// ---------------------------------------------------------------------------------------------------------------

describe.each(['banded', 'injected'] as const)('a run that is not left (%s reader)', (reader) => {
  it('commits once, at its last wake, with the reference bytes and one disposal', async () => {
    const opened = openDialog(SURFACE, reader);
    const history = actions(opened.result);
    const run = await startOk(opened.result);
    let runsBeforeLast = -1;
    let waitsSeen = 0;
    await runToEnd(run, (index) => {
      waitsSeen = index + 1;
      runsBeforeLast = runs.length;
    });
    expect(codeOf(run.outcome())).toBe('ok');
    expect(waitsSeen, 'the path has waits of its own').toBeGreaterThanOrEqual(reader === 'banded' ? 6 : 2);
    expect(runsBeforeLast, 'nothing is committed while a wait is open').toBe(0);
    expectCommitted(opened.result, history, opened.a, SURFACE);
    expectJobsSettled(1);
    expect(
      abortListenersAdded,
      'the waits did install abort listeners, so the balance below means something'
    ).toBeGreaterThan(0);
    expect(jobs[0]!.units, 'every unit ran').toBeGreaterThan(8);
    expect(jobs[0]!.results, 'the result was read once').toBe(1);
    await expectQuiet();
  });

  it('commits nothing before the wake that follows the last slice, and the commit needs no further wake', async () => {
    const first = openDialog(SURFACE, reader);
    const run = await startOk(first.result);
    const total = await runToEnd(run);
    expect(codeOf(run.outcome())).toBe('ok');

    // The same run in a new dialog, stopped at its last wait: the job is already disposed and nothing is committed yet.
    runs.length = 0;
    taken.length = 0;
    jobs.length = 0;
    const opened = openDialog(SURFACE, reader);
    const again = await startOk(opened.result);
    for (let wait = 0; wait < total - 1; wait++) await wakeNext();
    expect(again.outcome()).toBeUndefined();
    expect(runs).toEqual([]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ disposed: 1, results: 1 });
    await wakeNext();
    expect(codeOf(again.outcome())).toBe('ok');
    expect(runs).toHaveLength(1);
    await expectQuiet();
  });
});

describe.each(['banded', 'injected'] as const)(
  'Cancel, close and a layer switch at each kind of wait (%s reader)',
  (reader) => {
    type Leave = 'cancel' | 'close' | 'switch';
    // A layer switch ends the session the same way for both readers; the injected one is checked for the other two.
    const LEAVES: readonly Leave[] = reader === 'banded' ? ['cancel', 'close', 'switch'] : ['cancel', 'close'];
    const CODE: Record<Leave, string> = { cancel: 'cancelled', close: 'nothing-to-apply', switch: 'nothing-to-apply' };

    const leave = (how: Leave, opened: Opened) => {
      if (how === 'cancel') act(() => dialog(opened.result).cancel());
      else if (how === 'close') opened.close();
      else act(() => opened.result.current.layers.setActiveLayer(opened.background));
    };

    async function waitCount() {
      const opened = openDialog(SURFACE, reader);
      const run = await startOk(opened.result);
      const total = await runToEnd(run);
      opened.close();
      waits = [];
      jobs = [];
      runs.length = 0;
      taken.length = 0;
      clearPrecomputedFilterResult();
      return total;
    }

    it('ends the run without the wake, disposes the job exactly once, commits nothing, and leaves nothing behind', async () => {
      const total = await waitCount();
      const kinds = kindsOf(reader, total);
      expect(
        kinds.filter((kind) => kind === 'slice').length,
        'a few slices between the first and the last'
      ).toBeGreaterThan(1);

      for (const [index, kind] of kinds.entries()) {
        if (!FULL && kinds.indexOf(kind) !== index) continue; // the first band wait and the first slice wait stand for theirs
        for (const how of LEAVES) {
          const where = `${how} at wait ${index} (${kind})`;
          jobs = [];
          runs.length = 0;
          taken.length = 0;
          waits = [];
          onClose.mockClear();
          const opened = openDialog(SURFACE, reader);
          const history = actions(opened.result);
          const run = await startOk(opened.result);
          for (let wait = 0; wait < index; wait++) await wakeNext();
          expect(run.outcome(), `${where}: still waiting`).toBeUndefined();
          expect(waits, `${where}: parked on one wait`).toHaveLength(1);
          const held = waits.shift()!;

          leave(how, opened);
          await settle();

          // Ended with no wake at all.
          expect(codeOf(run.outcome()), where).toBe(CODE[how]);
          expectJobsSettled(planned(kind) ? 1 : 0);
          if (kind === 'after-plan') expect(jobs[0]!.units, `${where}: nothing ran`).toBe(0);
          if (kind === 'slice') expect(jobs[0]!.units, `${where}: part of the units ran`).toBeGreaterThan(0);
          if (kind === 'commit') expect(jobs[0]!.results, `${where}: the result was read before the wait`).toBe(1);
          else if (planned(kind)) expect(jobs[0]!.results, `${where}: no result was read`).toBe(0);
          expect(runs, `${where}: nothing committed`).toEqual([]);
          expect(taken, where).toEqual([]);
          expect(actions(opened.result), `${where}: no history`).toEqual(history);
          expect(hasPrecomputedFilterResult(), `${where}: nothing offered`).toBe(false);
          if (how === 'cancel') {
            expect(onClose, `${where}: Cancel of a run keeps the dialog`).not.toHaveBeenCalled();
            expect(dialog(opened.result).progress, where).toBeNull();
            expect(dialog(opened.result).status?.code, where).toBe('cancelled');
            expect(dialog(opened.result).params, `${where}: the values stay`).toMatchObject(SURFACE.set);
          } else if (how === 'switch') {
            expect(onClose, `${where}: the session ended once`).toHaveBeenCalledTimes(1);
          }

          // The old wake changes nothing.
          const before = { jobs: structuredClone(jobs), history: actions(opened.result) };
          await act(async () => {
            held.wake();
            await Promise.resolve();
          });
          await expectQuiet();
          expect(jobs, `${where}: a late wake touched a job`).toEqual(before.jobs);
          expect(runs, where).toEqual([]);
          expect(actions(opened.result), where).toEqual(before.history);

          if (how === 'cancel') await expectOkWorksAgain(opened, history, SURFACE, kind, where);
          opened.close();
        }
      }
    });

    it('a second OK is refused while the planned job waits for its first slice, and plans nothing', async () => {
      if (reader === 'injected') return;
      const opened = openDialog(SURFACE, reader);
      const run = await startOk(opened.result);
      for (let wait = 0; wait < READ_WAITS + 1; wait++) await wakeNext();
      expect(jobs).toHaveLength(1);
      let second: RasterCommandResult | undefined;
      await act(async () => {
        second = await dialog(opened.result).ok();
      });
      expect(codeOf(second)).toBe('nothing-to-apply');
      expect(jobs, 'the second press planned nothing').toHaveLength(1);
      await runToEnd(run);
      expect(codeOf(run.outcome())).toBe('ok');
      expectJobsSettled(1);
      expect(runs).toHaveLength(1);
    });
  }
);

describe('a session the store moves past with no render in between', () => {
  it('between the last slice and the commit: the dialog closes once and nothing is committed', async () => {
    const opened = openDialog(SURFACE, 'banded');
    const history = actions(opened.result);
    const run = await startOk(opened.result);
    // Wake the run until its job is done and disposed: the wait that is left is the one before the commit.
    for (let wait = 0; wait < 50 && !(jobs.length === 1 && jobs[0]!.disposed === 1); wait++) await wakeNext();
    expect(jobs[0]).toMatchObject({ disposed: 1, results: 1 });
    expect(run.outcome()).toBeUndefined();
    const held = waits.shift()!;
    // The store changes and the wait ends in one act: React renders (and its layout check runs) only at the end of
    // it, so the run's own last check is the only thing that can see the change.
    await act(async () => {
      opened.result.current.layers.setActiveLayer(opened.background);
      held.wake();
      for (let tick = 0; tick < 30; tick++) await Promise.resolve();
    });
    await settle();
    expect(codeOf(run.outcome())).toBe('nothing-to-apply');
    expect(onClose, 'the session ended once').toHaveBeenCalledTimes(1);
    expect(runs).toEqual([]);
    expect(actions(opened.result)).toEqual(history);
    expect(hasPrecomputedFilterResult()).toBe(false);
    expectJobsSettled(1);
    await expectQuiet();
  });
});

describe('a failing scheduler at each kind of wait of the banded path', () => {
  it('fails the run as before, disposes what was planned exactly once, and a Cancel that came first wins', async () => {
    const opened0 = openDialog(SURFACE, 'banded');
    const total = await runToEnd(await startOk(opened0.result));
    opened0.close();
    const kinds = kindsOf('banded', total);

    for (const [index, kind] of kinds.entries()) {
      if (!FULL && kinds.indexOf(kind) !== index) continue; // the first band wait and the first slice wait stand for theirs
      for (const cancelFirst of [false, true]) {
        const where = `${cancelFirst ? 'Cancel, then a failure' : 'a failure'} at wait ${index} (${kind})`;
        jobs = [];
        runs.length = 0;
        taken.length = 0;
        waits = [];
        errors.mockClear();
        onClose.mockClear();
        const opened = openDialog(SURFACE, 'banded');
        const history = actions(opened.result);
        const run = await startOk(opened.result);
        for (let wait = 0; wait < index; wait++) await wakeNext();
        expect(run.outcome(), where).toBeUndefined();
        const held = waits.shift()!;

        if (cancelFirst) act(() => dialog(opened.result).cancel());
        await act(async () => {
          held.fail(new Error('the scheduler stopped'));
          await Promise.resolve();
        });
        await settle();

        const failedCode = kind === 'slice' || kind === 'commit' ? 'commit-refused' : 'stage-failed';
        expect(codeOf(run.outcome()), where).toBe(cancelFirst ? 'cancelled' : failedCode);
        expectJobsSettled(planned(kind) ? 1 : 0);
        expect(runs, where).toEqual([]);
        expect(actions(opened.result), where).toEqual(history);
        expect(hasPrecomputedFilterResult(), where).toBe(false);
        expect(dialog(opened.result).progress, where).toBeNull();
        expect(onClose, where).not.toHaveBeenCalled();
        // The failure is reported when it is the run's end, and not at all when Cancel got there first.
        expect(reported().length > 0, `${where}: reported`).toBe(!cancelFirst);
        await expectQuiet();

        await expectOkWorksAgain(opened, history, SURFACE, kind, where);
        opened.close();
      }
    }
  });
});

describe('the plan itself', () => {
  it.each([
    ['Cancel', 'cancelled'],
    ['closing', 'nothing-to-apply'],
    ['a layer switch', 'nothing-to-apply'],
  ] as const)('%s while the plan is being made still disposes the job once and starts no slice', async (how, code) => {
    const opened = openDialog(SURFACE, 'banded');
    const history = actions(opened.result);
    duringPlan = () => {
      duringPlan = null;
      if (how === 'Cancel') dialog(opened.result).cancel();
      else if (how === 'closing') opened.close();
      else opened.result.current.layers.setActiveLayer(opened.background);
    };
    const run = await startOk(opened.result);
    for (let wait = 0; wait < READ_WAITS + 1 && run.outcome() === undefined; wait++) await wakeNext();
    // The wait after the plan, if it was reached at all, ends without its wake.
    await settle();
    waits = [];
    expect(codeOf(run.outcome())).toBe(code);
    if (how === 'a layer switch') expect(onClose, 'the session ended once, before any render').toHaveBeenCalledTimes(1);
    expectJobsSettled(1);
    expect(jobs[0]!.units).toBe(0);
    expect(runs).toEqual([]);
    expect(actions(opened.result)).toEqual(history);
    expect(hasPrecomputedFilterResult()).toBe(false);
    await expectQuiet();
  });

  it('a plan that fails leaves nothing to dispose and says the layer could not be read', async () => {
    const opened = openDialog(SURFACE, 'banded');
    const history = actions(opened.result);
    planFails = true;
    const run = await startOk(opened.result);
    for (let wait = 0; wait < READ_WAITS + 1 && run.outcome() === undefined; wait++) await wakeNext();
    await settle();
    waits = [];
    expect(codeOf(run.outcome())).toBe('stage-failed');
    expect(jobs).toEqual([]);
    expect(actions(opened.result)).toEqual(history);
    const messages = reported();
    expect(messages.some((message) => message.includes('cannot read the active layer'))).toBe(true);
    expect(
      messages.filter((message) => message.includes('could not release')),
      'there was no job to release'
    ).toEqual([]);
    planFails = false;
    const retry = await startOk(opened.result);
    await runToEnd(retry);
    expect(codeOf(retry.outcome())).toBe('ok');
    expectCommitted(opened.result, history, opened.a, SURFACE);
  });

  it('a job that cannot be released is reported, and Cancel still ends the run and frees it for a retry', async () => {
    const opened = openDialog(SURFACE, 'banded');
    const history = actions(opened.result);
    disposeThrows = true;
    const run = await startOk(opened.result);
    for (let wait = 0; wait < READ_WAITS + 1; wait++) await wakeNext();
    expect(jobs).toHaveLength(1);
    const parked = waits.splice(0);
    act(() => dialog(opened.result).cancel());
    await settle();
    expect(parked, 'the run was parked on the wait after the plan').toHaveLength(1);
    expect(codeOf(run.outcome()), 'the failed release does not escape OK').toBe('cancelled');
    expect(jobs[0]!.disposed).toBe(1);
    expect(reported().filter((message) => message.includes('could not release a job that never ran'))).toHaveLength(1);
    expect(actions(opened.result)).toEqual(history);
    disposeThrows = false;
    const retry = await startOk(opened.result);
    await runToEnd(retry);
    expect(codeOf(retry.outcome())).toBe('ok');
    expectCommitted(opened.result, history, opened.a, SURFACE);
    await expectQuiet();
  });
});

describe.each([
  ['Median', MEDIAN, 'cancel'],
  ['Dust & Scratches', DUST, 'close'],
] as const)('%s: the same waits end the same way', (_name, spec, how) => {
  it(`${how} after the plan and before the commit`, async () => {
    for (const where of ['after-plan', 'commit'] as const) {
      jobs = [];
      runs.length = 0;
      taken.length = 0;
      waits = [];
      const first = openDialog(spec, 'banded');
      const total = await runToEnd(await startOk(first.result));
      first.close();
      const kinds = kindsOf('banded', total);
      const index = kinds.indexOf(where);
      jobs = [];
      runs.length = 0;
      taken.length = 0;
      waits = [];
      const opened = openDialog(spec, 'banded');
      const history = actions(opened.result);
      const run = await startOk(opened.result);
      for (let wait = 0; wait < index; wait++) await wakeNext();
      expect(run.outcome(), where).toBeUndefined();
      const held = waits.shift()!;
      if (how === 'cancel') act(() => dialog(opened.result).cancel());
      else opened.close();
      await settle();
      expect(codeOf(run.outcome()), where).toBe(how === 'cancel' ? 'cancelled' : 'nothing-to-apply');
      expectJobsSettled(1);
      expect(runs).toEqual([]);
      expect(actions(opened.result)).toEqual(history);
      held.wake();
      await expectQuiet();
      if (how === 'cancel') {
        const retry = await startOk(opened.result);
        await runToEnd(retry);
        expect(codeOf(retry.outcome()), `${where}: retry`).toBe('ok');
        expectCommitted(opened.result, history, opened.a, spec);
      }
      opened.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------

/** A small deterministic generator, so a seed names one sequence of events. */
function generator(seed: number) {
  let state = seed >>> 0 || 1;
  return (bound: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % bound;
  };
}

const SEEDS = Number(process.env.PH_APPLY_MODEL_SEEDS ?? 12);

describe('seeded sequences of events (PH_APPLY_MODEL_SEEDS sets how many, 12 by default)', () => {
  it('whatever happens to a run, a job is disposed once, nothing partial commits, and OK works again', async () => {
    const specs = [SURFACE, MEDIAN, DUST];
    for (let seed = 1; seed <= SEEDS; seed++) {
      const pick = generator(seed * 7919);
      const spec = specs[pick(specs.length)]!;
      const reader = pick(2) === 0 ? 'banded' : 'injected';
      const where = `seed ${seed} (${spec.type}, ${reader})`;
      jobs = [];
      runs.length = 0;
      taken.length = 0;
      waits = [];
      errors.mockClear();
      onClose.mockClear();
      const opened = openDialog(spec, reader);
      const history = actions(opened.result);
      const run = await startOk(opened.result);
      const events: string[] = [];
      for (let step = 0; step < 40 && run.outcome() === undefined; step++) {
        const roll = pick(10);
        const held = waits[0];
        if (!held) break;
        if (roll < 6) {
          events.push('wake');
          await wakeNext();
        } else if (roll === 6) {
          events.push('cancel');
          act(() => dialog(opened.result).cancel());
          await settle();
        } else if (roll === 7) {
          events.push('fail');
          await failNext();
        } else if (roll === 8) {
          events.push('switch');
          act(() => opened.result.current.layers.setActiveLayer(opened.background));
          await settle();
        } else {
          events.push('second ok');
          await act(async () => {
            await dialog(opened.result).ok();
          });
        }
      }
      // Whatever was left parked is woken now; a run that has ended must not care.
      while (waits.length > 0) await wakeNext();
      await expectQuiet();
      const how = `${where}: ${events.join(',')}`;
      expect(run.outcome(), `${how}: the run ended`).toBeDefined();
      const commits = runs.length;
      expect(commits, how).toBeLessThanOrEqual(1);
      for (const [index, seen] of jobs.entries()) {
        expect(seen.disposed, `${how}: job ${index}`).toBe(1);
        expect(seen.usedAfterDispose, `${how}: job ${index}`).toBe(0);
      }
      if (codeOf(run.outcome()) === 'ok') {
        expect(commits, how).toBe(1);
        expect([...taken[0]!], how).toEqual([...reference(spec)]);
        expect(actions(opened.result), how).toEqual([...history, [TOOL_ACTION, opened.a]]);
      } else {
        expect(commits, `${how}: a run that did not succeed commits nothing`).toBe(0);
        expect(actions(opened.result), how).toEqual(history);
      }
      expect(hasPrecomputedFilterResult(), how).toBe(false);
      opened.close();
    }
  });
});
