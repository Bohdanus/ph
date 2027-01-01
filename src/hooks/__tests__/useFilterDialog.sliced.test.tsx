import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { getHistoryItemTitle, useHistory } from '../../contexts/useHistory.ts';
import { stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import * as filterDispatch from '../../filters/gpu-filter-dispatch.ts';
import { filter as realFilter } from '../../tools/filter.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { LOCK_LAYER_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import { forgetFilterDialogParamsForTests, useFilterDialog, type PreviewScheduler } from '../useFilterDialog.ts';
import type { RasterCommandResult } from '../raster-command-refusal.ts';
import { getFilterDefinition, type FilterRaster, type RegisteredFilterType } from '../../filters/filter-registry.ts';
import {
  clearPrecomputedFilterResult,
  hasPrecomputedFilterResult,
  takePrecomputedFilterResult,
} from '../../filters/precomputed-filter-result.ts';
import { studioFilterWhole } from '../../filters/studio-bands.ts';
import type { SlicedRunOptions } from '../../filters/sliced-runner.ts';
import { pageView } from '../../contexts/open-physical-scope.ts';

// The default reader (no `readRaster` injected) reads the layer in bands with a yield between them; the test gives it two
// bands so the run has a point at which OK has been pressed and nothing has been planned yet (PEWORK-248 follow-up).
const banded = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../filter-layer-raster.ts', () => ({ readLayerFilterRasterInBands: banded.read }));

/**
 * PEWORK-248 (FLT-09) through the real store: Median, Surface Blur and Dust & Scratches have no
 * live preview. OK runs them in slices with progress, Cancel stops the run and records nothing, and
 * the finished bytes reach the one history state through the ordinary `filter` processor, which
 * takes them (here: a stand-in processor that does what the real one does with an entry, and
 * records what it took).
 *
 * `StoreProvider`, `useLayers` and the history run unmocked. The run's scheduler is a gate the test
 * opens one slice at a time, and its clock advances 5 ms per reading, so a slice is two units.
 */

vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const SIZE = { width: 64, height: 48 };

/** Reproducible noise with transparent and partly transparent pixels. */
const NOISE = (() => {
  let state = 0x1234abcd;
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
const readRaster = vi.fn((_layer: unknown) => raster());

/** Frames never run: a sliced dialog does not preview, and a test that sees one run has found a bug. */
let frames: (() => void)[] = [];
const scheduler: PreviewScheduler = (run) => {
  frames.push(run);
  return () => {
    frames = frames.filter((pending) => pending !== run);
  };
};

const onClose = vi.fn();

type Probe = {
  store: ReturnType<typeof useStore>[0];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
  dialog: ReturnType<typeof useFilterDialog> | null;
};
type Harness = { current: Probe };

let dialogOptions: Parameters<typeof useFilterDialog>[0] extends infer T
  ? Partial<Omit<NonNullable<T>, 'type' | 'onClose'>>
  : never = {};
let dialogType: RegisteredFilterType = 'blur.surface';

function Dialog({ probeRef }: { probeRef: { current: Probe } }) {
  const dialog = useFilterDialog({
    type: dialogType,
    onClose,
    schedulePreview: scheduler,
    readRaster: readRaster as never,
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
/** What the stand-in processor took from `precomputed-filter-result.ts` on each run, or null for a miss. */
const taken: (Uint8ClampedArray | null)[] = [];
let processorSpy: MockInstance;

/** The gate behind the run's scheduler: each yield waits here until the test opens it. */
let gates: (() => void)[] = [];
let yieldCount = 0;
const gatedYield = () => {
  yieldCount += 1;
  return new Promise<void>((resolve) => {
    gates.push(resolve);
  });
};
const freeYield = () => {
  yieldCount += 1;
  return Promise.resolve();
};
/** 5 ms per reading: with a 10 ms budget a slice is two units. */
const makeClock = () => {
  let tick = 0;
  return () => (tick += 5);
};
const slicedRun = (yieldToEventLoop: () => Promise<void>): SlicedRunOptions =>
  ({ yieldToEventLoop, now: makeClock(), sliceBudgetMs: 10 }) as SlicedRunOptions;

beforeEach(() => {
  dialogOptions = { slicedRun: slicedRun(freeYield) };
  dialogType = 'blur.surface';
  runs.length = 0;
  taken.length = 0;
  frames = [];
  gates = [];
  yieldCount = 0;
  readRaster.mockClear();
  onClose.mockClear();
  clearPrecomputedFilterResult();
  forgetFilterDialogParamsForTests();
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
  processorSpy.mockRestore();
  clearPrecomputedFilterResult();
});

function openDialog(options: { lockA?: boolean; noActive?: boolean } = {}) {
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
  if (options.noActive) {
    act(() => {
      result.current.layers.setActiveLayer(null);
    });
  }
  if (options.lockA) {
    act(() => {
      result.current.layers.updateLayer(a, { locked: true }, LOCK_LAYER_ACTION);
    });
  }
  const rerender = (open: boolean) =>
    view.rerender(
      <StoreProvider>
        <Shell open={open} probeRef={probeRef} />
      </StoreProvider>
    );
  act(() => rerender(true));
  return { result, a, background, close: () => act(() => rerender(false)), unmount: view.unmount };
}

const dialog = (result: Harness) => {
  const current = result.current.dialog;
  if (!current) throw new Error('the dialog is not open');
  return current;
};
const actions = (result: Harness) =>
  result.current.store.history.map((entry) => [entry.actionName, entry.layerId] as const);

/** Lets the run's microtasks settle. */
const settle = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });

/** OK, started and left running: `release()` opens the next slice's gate, `done` is OK's result. */
async function startOk(result: Harness) {
  let outcome: RasterCommandResult | undefined;
  const { ok } = dialog(result);
  await act(async () => {
    void ok().then((value) => {
      outcome = value;
    });
    await Promise.resolve();
  });
  await settle();
  return {
    outcome: () => outcome,
    gates: () => gates.length,
    async release() {
      const gate = gates.shift();
      if (!gate) throw new Error('the run is not waiting at a slice boundary');
      await act(async () => {
        gate();
        await Promise.resolve();
      });
      await settle();
    },
  };
}

async function okToEnd(result: Harness): Promise<RasterCommandResult> {
  let returned!: RasterCommandResult;
  const { ok } = dialog(result);
  await act(async () => {
    returned = await ok();
  });
  return returned;
}

const codeOf = (outcome: RasterCommandResult | undefined) =>
  outcome === undefined ? 'running' : outcome.ok ? 'ok' : outcome.refusal.code;

const SURFACE = { radius: 20, threshold: 30 };
/** The number of units a Surface Blur at SURFACE makes of the test raster. */
const unitCount = () =>
  getFilterDefinition('blur.surface').algorithms[1].sliced!.plan(raster(), SURFACE, 'clamp').unitCount;

function setSurface(result: Harness) {
  act(() => {
    dialog(result).setParam('radius', SURFACE.radius);
    dialog(result).setParam('threshold', SURFACE.threshold);
  });
}

describe('no live preview', () => {
  it('reports itself as sliced, previews nothing on any frame, and says why only when it cannot run', () => {
    const { result, a } = openDialog();
    expect(dialog(result).sliced).toBe(true);
    act(() => {
      for (const run of frames.splice(0)) run();
    });
    setSurface(result);
    act(() => {
      for (const run of frames.splice(0)) run();
    });
    expect(result.current.store.previewLayers.current[a], 'no preview is installed').toBeUndefined();
    expect(readRaster, 'the raster is read by OK, not by the dialog').not.toHaveBeenCalled();
    expect(runs, 'the processor never runs for a preview').toEqual([]);
    expect(dialog(result).status).toBeNull();
  });

  it('a filter that does not run in slices says so', () => {
    dialogType = 'blur.gaussian';
    const { result } = openDialog();
    expect(dialog(result).sliced).toBe(false);
    expect(dialog(result).progress).toBeNull();
    expect(dialog(result).estimateMs).toBeNull();
  });

  it('states why it cannot run on a locked layer, before OK, without reading the raster', async () => {
    const { result } = openDialog({ lockA: true });
    act(() => {
      for (const run of frames.splice(0)) run();
    });
    expect(dialog(result).status?.code).toBe('locked');
    expect(codeOf(await okToEnd(result))).toBe('locked');
    expect(readRaster).not.toHaveBeenCalled();
    expect(runs).toEqual([]);
  });

  it('refuses values outside the caps: the radius is clamped to this app’s cap and to whole pixels', () => {
    for (const [type, cap] of [
      ['noise.median', 100],
      ['blur.surface', 64],
      ['noise.dust-and-scratches', 16],
    ] as const) {
      dialogType = type;
      const { result, unmount } = openDialog();
      act(() => dialog(result).setParam('radius', 5000));
      expect(dialog(result).params.radius, type).toBe(cap);
      act(() => dialog(result).setParam('radius', -4));
      expect(dialog(result).params.radius, type).toBe(1);
      act(() => dialog(result).setParam('radius', 2.6));
      expect(dialog(result).params.radius, type).toBe(3);
      act(() => dialog(result).setParam('radius', Number.NaN));
      expect(dialog(result).params.radius, 'not a number is the default').toBe(
        getFilterDefinition(type).params[0]!.default
      );
      unmount();
    }
  });

  it('gives no size and no estimate when there is no layer to run on', () => {
    const { result } = openDialog({ noActive: true });
    expect(dialog(result).pixelCount).toBe(0);
    expect(dialog(result).estimateMs, 'no pixels, so no time to promise').toBeNull();
  });

  it('gives the layer’s size and an estimate that grows with the radius', () => {
    const { result } = openDialog();
    expect(dialog(result).pixelCount).toBe(SIZE.width * SIZE.height);
    const small = dialog(result).estimateMs!;
    expect(small).toBeGreaterThan(0);
    act(() => dialog(result).setParam('radius', 30));
    expect(dialog(result).estimateMs!).toBeGreaterThan(small);
  });
});

describe('OK', () => {
  it('runs in slices, then records one state through the filter processor, which takes the computed bytes', async () => {
    const { result, a } = openDialog();
    setSurface(result);
    const history = actions(result);

    expect(await okToEnd(result)).toEqual({ ok: true });

    expect(unitCount(), 'the run is really sliced').toBeGreaterThan(4);
    expect(yieldCount, 'it yielded between slices').toBeGreaterThan(1);
    expect(readRaster).toHaveBeenCalledTimes(1);
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
    expect(runs, 'the processor ran once, for the commit').toHaveLength(1);
    expect(runs[0]).toMatchObject({
      toolName: 'filter',
      stack: {
        version: 2,
        edge: 'clamp',
        filters: [{ type: 'blur.surface', algo: 1, enabled: true, params: SURFACE }],
      },
    });
    // What it took is exactly the whole-raster reference.
    expect(taken).toHaveLength(1);
    const expected = studioFilterWhole(raster(), { kind: 'surface-blur', ...SURFACE }).data;
    expect([...taken[0]!]).toEqual([...expected]);
    expect([...taken[0]!]).not.toEqual([...NOISE]);
    expect(hasPrecomputedFilterResult(), 'nothing is kept after the commit').toBe(false);
    expect(getHistoryItemTitle(result.current.store.history.at(-1)!)).toBe('Surface Blur');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(dialog(result)?.progress ?? null).toBeNull();
  });

  it('commits Median and Dust & Scratches the same way, with their own stored parameters', async () => {
    for (const [type, set, params, spec] of [
      ['noise.median', { radius: 3 }, { radius: 3 }, { kind: 'median', radius: 3 }],
      [
        'noise.dust-and-scratches',
        { radius: 4, threshold: 25 },
        { radius: 4, threshold: 25 },
        { kind: 'dust-and-scratches', radius: 4, threshold: 25 },
      ],
    ] as const) {
      dialogType = type;
      runs.length = 0;
      taken.length = 0;
      const { result, a, unmount } = openDialog();
      act(() => {
        for (const [key, value] of Object.entries(set)) dialog(result).setParam(key, value);
      });
      const history = actions(result);
      expect(await okToEnd(result), type).toEqual({ ok: true });
      expect(actions(result), type).toEqual([...history, [TOOL_ACTION, a]]);
      expect(runs[0], type).toMatchObject({ stack: { filters: [{ type, algo: 1, params }] } });
      expect([...taken[0]!], type).toEqual([...studioFilterWhole(raster(), spec).data]);
      unmount();
    }
  });

  it('reports progress in whole percents, rising to 100, with the time left once 5 % is done, and none after', async () => {
    // One unit a slice, so the first report is below 5 % and no time left is guessed yet.
    dialogOptions = { slicedRun: { ...slicedRun(gatedYield), sliceBudgetMs: 1 } };
    const { result } = openDialog();
    setSurface(result);
    const percents: (number | null)[] = [];
    const etas: (number | null)[] = [];
    const started = await startOk(result);
    const sample = () => {
      const progress = dialog(result).progress;
      percents.push(progress ? progress.percent : null);
      etas.push(progress ? progress.etaMs : null);
    };
    sample();
    while (started.outcome() === undefined && started.gates() > 0) {
      await started.release();
      sample();
    }
    await settle();
    expect(codeOf(started.outcome())).toBe('ok');
    const shown = percents.filter((percent): percent is number => percent !== null);
    // The first slice (one unit) has run by the time the first gate is reached.
    expect(unitCount()).toBeGreaterThan(20);
    expect(shown[0], 'the bar shows the first slice').toBe(Math.floor(100 / unitCount()));
    expect(shown.length).toBeGreaterThan(3);
    for (let i = 1; i < shown.length; i++) expect(shown[i]!).toBeGreaterThanOrEqual(shown[i - 1]!);
    for (const percent of shown) expect(Number.isInteger(percent) && percent >= 0 && percent <= 100).toBe(true);
    expect(Math.max(...shown)).toBeGreaterThanOrEqual(90);
    // No time left is guessed before 5 % is done; from 5 % until the run is done, one is given.
    expect(etas[0]).toBeNull();
    percents.forEach((percent, index) => {
      if (percent === null) return;
      const eta = etas[index]!;
      if (percent < 5 || percent >= 100) expect(eta, `${percent} %`).toBeNull();
      else expect(eta !== null && eta > 0, `${percent} %`).toBe(true);
    });
    expect(
      shown.some((percent) => percent >= 5 && percent < 50),
      'a sample between 5 % and half'
    ).toBe(true);
    expect(dialog(result).progress, 'the bar goes away when the run ends').toBeNull();
  });

  it('shows a percent once: a slice that moves it by less than a whole percent changes nothing', async () => {
    // 64 x 48 at radius 64: units a few pixels wide, a few hundred of them, one per slice.
    dialogOptions = { slicedRun: { ...slicedRun(gatedYield), sliceBudgetMs: 1 } };
    const { result } = openDialog();
    act(() => {
      dialog(result).setParam('radius', 64);
      dialog(result).setParam('threshold', 30);
    });
    const started = await startOk(result);
    const samples: NonNullable<ReturnType<typeof dialog>['progress']>[] = [];
    while (started.outcome() === undefined && started.gates() > 0) {
      const progress = dialog(result).progress;
      if (progress) samples.push(progress);
      await started.release();
    }
    expect(samples.length, 'more slices than percents').toBeGreaterThan(150);
    let repeats = 0;
    for (let i = 1; i < samples.length; i++) {
      if (samples[i]!.percent !== samples[i - 1]!.percent) continue;
      repeats += 1;
      expect(samples[i], `slice ${i} says the same again, so it is the same state`).toBe(samples[i - 1]);
    }
    expect(repeats).toBeGreaterThan(50);
  });

  it('ignores a second OK while it runs: one run, one state', async () => {
    dialogOptions = { slicedRun: slicedRun(gatedYield) };
    const { result } = openDialog();
    setSurface(result);
    const history = actions(result);
    const first = await startOk(result);
    expect(first.gates()).toBe(1);

    const second = await okToEnd(result);
    expect(codeOf(second)).toBe('nothing-to-apply');
    expect(readRaster, 'the second press did not start a second run').toHaveBeenCalledTimes(1);

    while (first.outcome() === undefined) await first.release();
    expect(codeOf(first.outcome())).toBe('ok');
    expect(actions(result)).toHaveLength(history.length + 1);
    expect(runs).toHaveLength(1);
  });

  it('does not queue a sliced run for parameter changes while OK is held, and retries with the latest value', async () => {
    dialogOptions = { slicedRun: slicedRun(gatedYield) };
    const { result } = openDialog();
    setSurface(result);
    const history = actions(result);
    const started = await startOk(result);
    expect(started.gates()).toBe(1);

    for (let radius = 4; radius <= 24; radius++) {
      act(() => dialog(result).setParam('radius', radius));
    }
    await okToEnd(result);
    expect(started.gates()).toBe(1);
    expect(readRaster).toHaveBeenCalledTimes(1);
    expect(runs).toEqual([]);

    act(() => dialog(result).cancel());
    await started.release();
    expect(codeOf(started.outcome())).toBe('cancelled');
    expect(actions(result)).toEqual(history);
    expect(hasPrecomputedFilterResult()).toBe(false);

    const retry = await startOk(result);
    for (let step = 0; step < 100 && retry.outcome() === undefined; step++) await retry.release();
    expect(codeOf(retry.outcome())).toBe('ok');
    expect(readRaster).toHaveBeenCalledTimes(2);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ stack: { filters: [{ params: { radius: 24 } }] } });
  });

  // Desired live commit contract. Historical replay can still compute on a miss.
  it.fails(
    'refuses a live sliced commit when its offered result disappears instead of recomputing synchronously',
    async () => {
      stubPixelOffscreenCanvas();
      const dispatch = vi.spyOn(filterDispatch, 'runFilterAlgorithm');
      try {
        const { result } = openDialog();
        setSurface(result);
        const history = actions(result);
        const offers: boolean[] = [];
        processorSpy.mockImplementation((params) => (args: ToolArgs) => {
          offers.push(hasPrecomputedFilterResult());
          clearPrecomputedFilterResult();
          return realFilter(params)(args);
        });

        const outcome = await okToEnd(result);
        expect({
          hadOffer: offers,
          committed: outcome.ok,
          synchronousRuns: dispatch.mock.calls.length,
          historyUnchanged: JSON.stringify(actions(result)) === JSON.stringify(history),
          slotEmpty: !hasPrecomputedFilterResult(),
        }).toEqual({
          hadOffer: [true],
          committed: false,
          synchronousRuns: 0,
          historyUnchanged: true,
          slotEmpty: true,
        });
      } finally {
        dispatch.mockRestore();
        vi.unstubAllGlobals();
      }
    }
  );

  it('remembers the values for the next time, as the other filter dialogs do', async () => {
    const { result, unmount } = openDialog();
    setSurface(result);
    await okToEnd(result);
    unmount();
    const next = openDialog();
    expect(dialog(next.result).params).toEqual(SURFACE);
  });

  it('is not refused for want of a GPU: it has no GPU form and runs in slices (PEWORK-1027 leaves it alone)', async () => {
    dialogOptions = { slicedRun: slicedRun(freeYield), gpuAvailable: () => false };
    const { result } = openDialog();
    expect(await okToEnd(result)).toEqual({ ok: true });
    dialogType = 'blur.gaussian';
    const gaussian = openDialog();
    expect(codeOf(await okToEnd(gaussian.result)), 'the GPU filters are').toBe('needs-gpu');
  });
});

describe('Cancel', () => {
  it('while it runs, at every slice boundary: stops, keeps the dialog open with its values, records nothing', async () => {
    const boundaries = Math.ceil(unitCount() / 2) - 1;
    expect(boundaries).toBeGreaterThan(3);
    for (let boundary = 1; boundary <= boundaries; boundary++) {
      dialogOptions = { slicedRun: slicedRun(gatedYield) };
      gates = [];
      runs.length = 0;
      readRaster.mockClear();
      const { result, a, unmount } = openDialog();
      setSurface(result);
      const history = actions(result);
      const started = await startOk(result);
      for (let slice = 1; slice < boundary; slice++) await started.release();
      expect(started.outcome(), `still running at boundary ${boundary}`).toBeUndefined();

      act(() => dialog(result).cancel());
      expect(onClose, 'a Cancel that stops a run does not close the dialog').not.toHaveBeenCalled();
      await started.release();

      expect(codeOf(started.outcome()), `boundary ${boundary}`).toBe('cancelled');
      expect(actions(result), `boundary ${boundary}`).toEqual(history);
      expect(runs, 'the processor never ran').toEqual([]);
      expect(hasPrecomputedFilterResult()).toBe(false);
      expect(result.current.store.previewLayers.current[a]).toBeUndefined();
      expect(dialog(result).params).toEqual(SURFACE);
      expect(dialog(result).progress).toBeNull();
      expect(dialog(result).status).toMatchObject({
        code: 'cancelled',
        message: 'Surface Blur was cancelled. Nothing was changed.',
      });
      expect(onClose).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('OK can be pressed again after a Cancel, and records one state', async () => {
    dialogOptions = { slicedRun: slicedRun(gatedYield) };
    const { result, a } = openDialog();
    setSurface(result);
    const history = actions(result);
    const first = await startOk(result);
    act(() => dialog(result).cancel());
    await first.release();
    expect(codeOf(first.outcome())).toBe('cancelled');

    expect(dialog(result).status?.code, 'the cancelled run left its word').toBe('cancelled');
    const second = await startOk(result);
    expect(dialog(result).status, 'a new run starts with no word about the old one').toBeNull();
    while (second.outcome() === undefined) await second.release();
    expect(codeOf(second.outcome())).toBe('ok');
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
    expect(runs).toHaveLength(1);
    expect(taken[0]).not.toBeNull();
  });

  describe('with the default reader, which reads the layer in bands', () => {
    beforeEach(() => {
      banded.read.mockReset();
      banded.read.mockImplementation(async (_layer: unknown, yieldBetween: () => Promise<void>) => {
        await yieldBetween();
        return raster();
      });
    });

    it('records one state, after a yield for the read, one for the plan and the slices', async () => {
      dialogOptions = { readRaster: undefined, slicedRun: slicedRun(freeYield) };
      const { result } = openDialog();
      setSurface(result);
      const history = actions(result);
      const run = await startOk(result);
      while (run.outcome() === undefined) await run.release();
      expect(codeOf(run.outcome())).toBe('ok');
      expect(banded.read).toHaveBeenCalledTimes(1);
      expect(actions(result)).toHaveLength(history.length + 1);
      expect(runs).toHaveLength(1);
      expect(taken[0], 'the bytes the bands read are the ones the processor takes').not.toBeNull();
    });

    it('Cancel while the layer is being read ends the run as cancelled and records nothing', async () => {
      banded.read.mockImplementation(
        async (_layer: unknown, yieldBetween: () => Promise<void>, _budget: unknown, signal: AbortSignal) => {
          await yieldBetween();
          signal.throwIfAborted();
          return raster();
        }
      );
      dialogOptions = { readRaster: undefined, slicedRun: slicedRun(gatedYield) };
      const { result } = openDialog();
      setSurface(result);
      const history = actions(result);
      const started = await startOk(result);
      expect(started.gates(), 'the run waits inside the read').toBe(1);
      act(() => dialog(result).cancel());
      expect(onClose, 'it cancels the run, it does not close the dialog').not.toHaveBeenCalled();
      while (started.outcome() === undefined) await started.release();
      expect(codeOf(started.outcome())).toBe('cancelled');
      expect(actions(result)).toEqual(history);
      expect(runs).toEqual([]);
      expect(hasPrecomputedFilterResult()).toBe(false);
      const retry = await startOk(result);
      while (retry.outcome() === undefined) await retry.release();
      expect(codeOf(retry.outcome())).toBe('ok');
      expect(actions(result)).toHaveLength(history.length + 1);
      expect(runs).toHaveLength(1);
    });

    it('closing while reading discards the run without publishing', async () => {
      banded.read.mockImplementation(
        async (_layer: unknown, yieldBetween: () => Promise<void>, _budget: unknown, signal: AbortSignal) => {
          await yieldBetween();
          signal.throwIfAborted();
          return raster();
        }
      );
      dialogOptions = { readRaster: undefined, slicedRun: slicedRun(gatedYield) };
      const { result, close } = openDialog();
      setSurface(result);
      const history = actions(result);
      const started = await startOk(result);
      close();
      await started.release();
      expect(codeOf(started.outcome())).toBe('nothing-to-apply');
      expect(actions(result)).toEqual(history);
      expect(runs).toEqual([]);
      expect(hasPrecomputedFilterResult()).toBe(false);
    });

    it('stops the real band reader when the dialog is cancelled and allows a retry', async () => {
      const actual = await vi.importActual<typeof import('../filter-layer-raster.ts')>('../filter-layer-raster.ts');
      class ReadbackCanvas {
        getContext() {
          return {
            drawImage() {},
            getImageData(_x: number, _y: number, width: number, height: number) {
              return { data: new Uint8ClampedArray(width * height * 4) };
            },
          };
        }
      }
      dialogOptions = { readRaster: undefined, slicedRun: slicedRun(gatedYield) };
      const { result } = openDialog();
      setSurface(result);
      vi.stubGlobal('OffscreenCanvas', ReadbackCanvas);
      try {
        banded.read.mockImplementation((layer, yieldBetween, _budget, signal) =>
          actual.readLayerFilterRasterInBands(layer, yieldBetween, SIZE.width * 4, signal)
        );
        const history = actions(result);
        const started = await startOk(result);
        expect(started.gates()).toBe(1);
        act(() => dialog(result).cancel());
        await started.release();
        expect(codeOf(started.outcome())).toBe('cancelled');
        expect(actions(result)).toEqual(history);
        expect(runs).toEqual([]);
        expect(hasPrecomputedFilterResult()).toBe(false);
        const retry = await startOk(result);
        for (let step = 0; step < 100 && retry.outcome() === undefined; step++) await retry.release();
        expect(codeOf(retry.outcome())).toBe('ok');
        expect(actions(result)).toHaveLength(history.length + 1);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('reports cancellation if the next scheduler task rejects with a different error', async () => {
      banded.read.mockImplementation(async () => raster());
      let rejectYield!: (error: Error) => void;
      const yieldTask = () =>
        new Promise<void>((_resolve, reject) => {
          rejectYield = reject;
        });
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        dialogOptions = { readRaster: undefined, slicedRun: slicedRun(yieldTask) };
        const { result } = openDialog();
        setSurface(result);
        const history = actions(result);
        const started = await startOk(result);
        expect(rejectYield).toBeTypeOf('function');
        act(() => dialog(result).cancel());
        await act(async () => rejectYield(new Error('scheduler stopped')));
        await settle();
        expect(codeOf(started.outcome())).toBe('cancelled');
        expect(actions(result)).toEqual(history);
        expect(runs).toEqual([]);
        expect(log).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });

    it('a session moved past during a cancelled read ends as stale before the next render', async () => {
      banded.read.mockImplementation(
        async (_layer: unknown, yieldBetween: () => Promise<void>, _budget: unknown, signal: AbortSignal) => {
          await yieldBetween();
          signal.throwIfAborted();
          return raster();
        }
      );
      dialogOptions = { readRaster: undefined, slicedRun: slicedRun(gatedYield) };
      const { result } = openDialog();
      setSurface(result);
      const history = actions(result);
      const started = await startOk(result);
      await act(async () => {
        dialog(result).cancel();
        await result.current.history.undo();
        gates.shift()!();
        for (let tick = 0; tick < 30; tick++) await Promise.resolve();
      });
      await settle();
      expect(codeOf(started.outcome())).toBe('nothing-to-apply');
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(actions(result)).toEqual(history);
      expect(runs).toEqual([]);
      expect(hasPrecomputedFilterResult()).toBe(false);
    });

    it('a second OK while the layer is being read is refused: one read, one run', async () => {
      dialogOptions = { readRaster: undefined, slicedRun: slicedRun(gatedYield) };
      const { result } = openDialog();
      setSurface(result);
      const first = await startOk(result);
      expect(first.gates()).toBe(1);
      const second = await okToEnd(result);
      expect(codeOf(second)).toBe('nothing-to-apply');
      expect(banded.read).toHaveBeenCalledTimes(1);
      while (first.outcome() === undefined) await first.release();
      expect(codeOf(first.outcome())).toBe('ok');
      expect(runs).toHaveLength(1);
    });
  });

  it('during the pause between the last slice and the commit, still cancels: nothing is committed', async () => {
    dialogOptions = { slicedRun: slicedRun(gatedYield) };
    const { result } = openDialog();
    setSurface(result);
    const history = actions(result);
    const started = await startOk(result);
    // Every slice boundary, then the one gate left is the pause before the commit.
    const slices = Math.ceil(unitCount() / 2);
    for (let slice = 1; slice < slices; slice++) await started.release();
    expect(started.gates(), 'the run waits at the pause before the commit').toBe(1);
    expect(started.outcome()).toBeUndefined();
    expect(runs, 'nothing has been committed yet').toEqual([]);

    act(() => dialog(result).cancel());
    expect(onClose, 'it cancels the run, it does not close the dialog').not.toHaveBeenCalled();
    await started.release();
    expect(codeOf(started.outcome())).toBe('cancelled');
    expect(actions(result)).toEqual(history);
    expect(runs).toEqual([]);
    expect(hasPrecomputedFilterResult()).toBe(false);
    expect(dialog(result).status?.code).toBe('cancelled');
  });

  it('with nothing running, closes the dialog as it always has', () => {
    const { result } = openDialog();
    act(() => dialog(result).cancel());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closing the dialog mid-run stops the run, and OK records nothing', async () => {
    dialogOptions = { slicedRun: slicedRun(gatedYield) };
    const { result, close } = openDialog();
    setSurface(result);
    const history = actions(result);
    const started = await startOk(result);
    close();
    await started.release();
    expect(codeOf(started.outcome()), 'a dialog that is gone has nothing to apply, it was not "cancelled"').toBe(
      'nothing-to-apply'
    );
    expect(actions(result)).toEqual(history);
    expect(runs).toEqual([]);
    expect(hasPrecomputedFilterResult()).toBe(false);
  });

  it('a session the store has moved past mid-run ends: nothing is recorded and the dialog closes', async () => {
    dialogOptions = { slicedRun: slicedRun(gatedYield) };
    const { result, background } = openDialog();
    setSurface(result);
    const history = actions(result);
    const started = await startOk(result);
    await started.release();
    act(() => result.current.layers.setActiveLayer(background));
    expect(onClose, 'the layout check ended the session').toHaveBeenCalledTimes(1);
    await started.release();
    expect(codeOf(started.outcome())).toBe('nothing-to-apply');
    expect(actions(result)).toEqual(history);
    expect(runs).toEqual([]);
    expect(hasPrecomputedFilterResult()).toBe(false);
  });

  it('a session the store moves past between the last slice and the commit, before any render, still commits nothing', async () => {
    dialogOptions = { slicedRun: slicedRun(gatedYield) };
    const { result } = openDialog();
    setSurface(result);
    const started = await startOk(result);
    const slices = Math.ceil(unitCount() / 2);
    for (let slice = 1; slice < slices; slice++) await started.release();
    expect(started.gates(), 'the run waits at the pause before the commit').toBe(1);
    const history = actions(result);
    // The store changes and the pause ends in one act: React renders (and its layout check runs) only
    // at the end of it, so the run's own last check is the only thing that can see the change.
    await act(async () => {
      await result.current.history.undo();
      gates.shift()!();
      for (let tick = 0; tick < 30; tick++) await Promise.resolve();
    });
    await settle();
    expect(codeOf(started.outcome())).toBe('nothing-to-apply');
    expect(runs, 'the computed bytes were not committed onto a layer that is gone').toEqual([]);
    expect(actions(result), 'an undo moves the index and keeps the entries; the run added none').toEqual(history);
    expect(hasPrecomputedFilterResult()).toBe(false);
  });
});

describe('failures', () => {
  it('a raster that cannot be read is reported and leaves the dialog open and usable', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    readRaster.mockImplementationOnce(() => {
      throw new Error('no pixels');
    });
    const { result } = openDialog();
    const history = actions(result);
    expect(codeOf(await okToEnd(result))).toBe('stage-failed');
    expect(actions(result)).toEqual(history);
    expect(onClose).not.toHaveBeenCalled();
    expect(String(error.mock.calls[0]?.[0])).toContain('Surface Blur');
    expect(await okToEnd(result), 'a second try works').toEqual({ ok: true });
    error.mockRestore();
  });

  it('a run that throws is reported, releases the run, and can be retried', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let fail = true;
    dialogOptions = {
      slicedRun: slicedRun(() => {
        if (fail) {
          fail = false;
          return Promise.reject(new Error('scheduler gone'));
        }
        return Promise.resolve();
      }),
    };
    const { result } = openDialog();
    setSurface(result);
    const history = actions(result);
    expect(codeOf(await okToEnd(result))).toBe('commit-refused');
    expect(actions(result)).toEqual(history);
    expect(hasPrecomputedFilterResult()).toBe(false);
    expect(dialog(result).progress).toBeNull();
    expect(await okToEnd(result)).toEqual({ ok: true });
    expect(actions(result)).toHaveLength(history.length + 1);
    error.mockRestore();
  });

  it('a commit that throws leaves no result behind and records nothing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result } = openDialog();
    setSurface(result);
    processorSpy.mockImplementation(() => () => {
      throw new Error('commit failed');
    });
    const history = actions(result);
    await act(async () => {
      await dialog(result)
        .ok()
        .catch(() => undefined);
    });
    expect(actions(result)).toEqual(history);
    expect(hasPrecomputedFilterResult(), 'the entry is cleared whatever the commit did').toBe(false);
    error.mockRestore();
  });
});

describe('history', () => {
  it('is one state; undo and redo move over it', async () => {
    const { result, a } = openDialog();
    setSurface(result);
    const before = result.current.store.historyIndex;
    const length = result.current.store.history.length;
    await okToEnd(result);
    expect(result.current.store.history).toHaveLength(length + 1);
    expect(result.current.store.historyIndex).toBe(before + 1);
    expect(result.current.store.history.at(-1)).toMatchObject({ actionName: TOOL_ACTION, layerId: a });

    await act(async () => {
      await result.current.history.undo();
    });
    expect(result.current.store.historyIndex).toBe(before);
    expect(result.current.store.history, 'undo keeps the state for redo').toHaveLength(length + 1);

    await act(async () => {
      await result.current.history.redo();
    });
    expect(result.current.store.historyIndex).toBe(before + 1);
    expect(result.current.store.history).toHaveLength(length + 1);
    // Redo replays by the stored parameters alone: the processor ran again with the same args, and
    // there was no entry to take, so it would have computed the reference.
    const last = runs.at(-1) as unknown as { stack: { filters: { params: unknown }[] } };
    expect(last.stack.filters[0]!.params).toEqual(SURFACE);
    expect(taken.at(-1), 'replay runs the reference, it has nothing to take').toBeNull();
  });
});

/** Counts what happens to each planned job; the job itself does its real work. */
function watchJobs() {
  const sliced = getFilterDefinition('blur.surface').algorithms[1].sliced!;
  const plan = sliced.plan.bind(sliced);
  const jobs: { units: number; disposed: number }[] = [];
  const spy = vi.spyOn(sliced, 'plan').mockImplementation((...args) => {
    const job = plan(...args);
    const seen = { units: 0, disposed: 0 };
    jobs.push(seen);
    return {
      ...job,
      runUnit: (index: number) => {
        seen.units += 1;
        job.runUnit(index);
      },
      dispose: () => {
        seen.disposed += 1;
        job.dispose();
      },
    };
  });
  return { jobs, restore: () => spy.mockRestore() };
}

/** Lets the run go on for as long as it is waiting at a gate. */
async function releaseAll(run: Awaited<ReturnType<typeof startOk>>) {
  while (run.outcome() === undefined && run.gates() > 0) await run.release();
}

describe('a job that was planned and has not started', () => {
  let watched: ReturnType<typeof watchJobs>;
  beforeEach(() => {
    watched = watchJobs();
    banded.read.mockReset();
    banded.read.mockImplementation(
      async (_layer: unknown, yieldBetween: () => Promise<void>, _budget: unknown, signal: AbortSignal) => {
        await yieldBetween();
        signal.throwIfAborted();
        return raster();
      }
    );
  });
  afterEach(() => watched.restore());

  /** To the wait that follows the plan: after the read's own wait and the one before the plan. */
  async function startToPlanned(yieldToEventLoop = gatedYield) {
    dialogOptions = { readRaster: undefined, slicedRun: slicedRun(yieldToEventLoop) };
    const opened = openDialog();
    setSurface(opened.result);
    const history = actions(opened.result);
    const run = await startOk(opened.result);
    await run.release();
    await run.release();
    return { ...opened, history, run };
  }

  it.each([
    ['inside the read', 0],
    ['before the plan', 1],
  ] as const)('Cancel ends a wait %s at once, and nothing is planned', async (_where, woken) => {
    dialogOptions = { readRaster: undefined, slicedRun: slicedRun(gatedYield) };
    const { result } = openDialog();
    setSurface(result);
    const history = actions(result);
    const run = await startOk(result);
    for (let wake = 0; wake < woken; wake++) await run.release();
    expect(run.outcome()).toBeUndefined();
    act(() => dialog(result).cancel());
    await settle();
    expect(codeOf(run.outcome())).toBe('cancelled');
    expect(watched.jobs).toEqual([]);
    expect(actions(result)).toEqual(history);
  });

  it('is not started when the layer changes and the wake arrives before the next render', async () => {
    const { result, background, run } = await startToPlanned();
    const wake = gates.shift()!;
    await act(async () => {
      result.current.layers.setActiveLayer(background);
      wake();
      await Promise.resolve();
    });
    await settle();
    await releaseAll(run);
    expect(codeOf(run.outcome())).toBe('nothing-to-apply');
    expect(watched.jobs).toEqual([{ units: 0, disposed: 1 }]);
    expect(runs).toEqual([]);
  });

  it.each([
    ['Cancel', 'cancelled', (result: Harness) => act(() => dialog(result).cancel())],
    ['closing', 'nothing-to-apply', (_result: Harness, close: () => void) => close()],
  ] as const)('%s ends it at once, without the wake, and disposes it once', async (_how, code, leave) => {
    const { result, history, run, close } = await startToPlanned();
    expect(watched.jobs).toEqual([{ units: 0, disposed: 0 }]);
    leave(result, close);
    await settle();
    expect(codeOf(run.outcome())).toBe(code);
    expect(watched.jobs).toEqual([{ units: 0, disposed: 1 }]);
    expect(actions(result)).toEqual(history);
    expect(runs).toEqual([]);
    expect(hasPrecomputedFilterResult()).toBe(false);
  });

  it('is disposed, with nothing run, when the active layer changes before it starts', async () => {
    const { result, background, run } = await startToPlanned();
    act(() => {
      result.current.layers.setActiveLayer(background);
    });
    const history = actions(result);
    await releaseAll(run);
    expect(codeOf(run.outcome())).toBe('nothing-to-apply');
    expect(watched.jobs).toEqual([{ units: 0, disposed: 1 }]);
    expect(actions(result)).toEqual(history);
    expect(runs).toEqual([]);
  });

  it('is disposed when the wait after the plan fails', async () => {
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {});
    let waits = 0;
    const thirdFails = () => (++waits === 3 ? Promise.reject(new Error('the scheduler stopped')) : Promise.resolve());
    dialogOptions = { readRaster: undefined, slicedRun: slicedRun(thirdFails) };
    const { result } = openDialog();
    setSurface(result);
    const history = actions(result);
    expect(codeOf(await okToEnd(result))).toBe('stage-failed');
    expect(watched.jobs).toEqual([{ units: 0, disposed: 1 }]);
    expect(actions(result)).toEqual(history);
    failed.mockRestore();
  });

  it('is left to the runner once it starts, which disposes it once', async () => {
    const { result, history, run } = await startToPlanned();
    await releaseAll(run);
    expect(codeOf(run.outcome())).toBe('ok');
    expect(watched.jobs).toHaveLength(1);
    expect(watched.jobs[0]!.units).toBeGreaterThan(0);
    expect(watched.jobs[0]!.disposed).toBe(1);
    expect(actions(result)).toHaveLength(history.length + 1);
  });
});

describe('the wait between the last slice and the commit', () => {
  /** Every gate inside the run is opened; the one left is the wait before the commit. */
  async function startToCommit() {
    const inRun = Math.ceil(unitCount() / 2) - 1;
    dialogOptions = { slicedRun: slicedRun(gatedYield) };
    const opened = openDialog();
    setSurface(opened.result);
    const history = actions(opened.result);
    const run = await startOk(opened.result);
    for (let slice = 0; slice < inRun; slice++) await run.release();
    expect(run.outcome()).toBeUndefined();
    expect(run.gates()).toBe(1);
    return { ...opened, history, run };
  }

  it('Cancel ends the run without the wake, a retry works, and the old wake changes nothing', async () => {
    const { result, history, run } = await startToCommit();
    const held = gates.shift()!;
    act(() => dialog(result).cancel());
    await settle();
    expect(codeOf(run.outcome())).toBe('cancelled');
    expect(dialog(result).progress).toBeNull();
    expect(actions(result)).toEqual(history);
    expect(runs).toEqual([]);
    expect(hasPrecomputedFilterResult()).toBe(false);

    const retry = await startOk(result);
    await releaseAll(retry);
    expect(codeOf(retry.outcome())).toBe('ok');
    await act(async () => {
      held();
      await Promise.resolve();
    });
    await settle();
    expect(actions(result)).toHaveLength(history.length + 1);
    expect(runs).toHaveLength(1);
  });

  it('closing ends the run without the wake and publishes nothing', async () => {
    const { result, history, run, close } = await startToCommit();
    close();
    await settle();
    expect(codeOf(run.outcome())).toBe('nothing-to-apply');
    expect(actions(result)).toEqual(history);
    expect(runs).toEqual([]);
    expect(hasPrecomputedFilterResult()).toBe(false);
  });

  it.each([
    ['before any Cancel is a failed run', false, 'commit-refused'],
    ['after a Cancel is ignored', true, 'cancelled'],
  ] as const)('a scheduler failure %s', async (_name, cancelFirst, code) => {
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {});
    const inRun = Math.ceil(unitCount() / 2) - 1;
    let waits = 0;
    let fail!: (error: Error) => void;
    const lastHeld = () => {
      waits += 1;
      if (waits <= inRun) return Promise.resolve();
      return new Promise<void>((_resolve, reject) => {
        fail = reject;
      });
    };
    dialogOptions = { slicedRun: slicedRun(lastHeld) };
    const { result } = openDialog();
    setSurface(result);
    const history = actions(result);
    const run = await startOk(result);
    expect(run.outcome()).toBeUndefined();
    if (cancelFirst) act(() => dialog(result).cancel());
    await act(async () => {
      fail(new Error('the scheduler stopped'));
      await Promise.resolve();
    });
    await settle();
    expect(codeOf(run.outcome())).toBe(code);
    expect(actions(result)).toEqual(history);
    expect(runs).toEqual([]);
    failed.mockRestore();
  });
});

describe('the page a sliced OK holds (PEWORK-2058)', () => {
  /** Whether something else could start a full-frame job now. */
  const othersRefused = () => {
    const other = pageView().holdHeavy('another full-frame job');
    other?.();
    return other === null;
  };

  it('is held from before the first read until the commit has settled, and free after', async () => {
    dialogOptions = { slicedRun: slicedRun(gatedYield) };
    const { result } = openDialog();
    setSurface(result);
    const held: boolean[] = [];
    readRaster.mockImplementationOnce(() => {
      held.push(othersRefused());
      return raster();
    });
    const real = processorSpy.getMockImplementation()!;
    processorSpy.mockImplementation((params: unknown) => (args: ToolArgs) => {
      held.push(othersRefused());
      return (real(params) as (value: ToolArgs) => unknown)(args);
    });
    expect(othersRefused()).toBe(false);

    const run = await startOk(result);
    held.push(othersRefused());
    while (run.outcome() === undefined) await run.release();

    expect(codeOf(run.outcome())).toBe('ok');
    expect(held, 'at the read, between slices, in the commit').toEqual([true, true, true]);
    expect(othersRefused()).toBe(false);
  });

  it('refuses OK, with nothing read, while other work holds the page, and runs once that has ended', async () => {
    const { result } = openDialog();
    setSurface(result);
    const history = actions(result);
    const other = pageView().holdHeavy('another full-frame job')!;

    const refused = await okToEnd(result);

    expect(codeOf(refused)).toBe('busy');
    expect(dialog(result).status?.message).toContain('cannot start while other work is running');
    expect(readRaster).not.toHaveBeenCalled();
    expect(actions(result)).toEqual(history);
    expect(onClose).not.toHaveBeenCalled();

    other();
    expect(codeOf(await okToEnd(result))).toBe('ok');
  });

  it('refuses a second OK made from inside the commit: one run, one state', async () => {
    const { result } = openDialog();
    setSurface(result);
    const history = actions(result);
    let nested: Promise<RasterCommandResult> | undefined;
    const real = processorSpy.getMockImplementation()!;
    processorSpy.mockImplementation((params: unknown) => (args: ToolArgs) => {
      nested ??= dialog(result).ok();
      return (real(params) as (value: ToolArgs) => unknown)(args);
    });

    expect(codeOf(await okToEnd(result))).toBe('ok');

    expect(codeOf(await nested)).toBe('nothing-to-apply');
    expect(readRaster).toHaveBeenCalledTimes(1);
    expect(actions(result)).toHaveLength(history.length + 1);
  });

  it.each(['cancel', 'close', 'unmount'] as const)('is free after a %s mid-run', async (how) => {
    dialogOptions = { slicedRun: slicedRun(gatedYield) };
    const { result, close, unmount } = openDialog();
    setSurface(result);
    const run = await startOk(result);
    expect(othersRefused()).toBe(true);

    if (how === 'cancel') act(() => dialog(result).cancel());
    else if (how === 'close') close();
    else act(() => unmount());
    await settle();
    // A job already planned is let go when its scheduler wakes; the page stays held until then.
    while (run.outcome() === undefined) await run.release();

    expect(othersRefused()).toBe(false);
  });

  it.each(['read', 'commit'] as const)('is free after the %s throws', async (where) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result } = openDialog();
    setSurface(result);
    const fail = () => {
      throw new Error(`${where} failed`);
    };
    if (where === 'read') readRaster.mockImplementationOnce(fail);
    else processorSpy.mockImplementation(() => fail);

    await act(async () => {
      await dialog(result)
        .ok()
        .catch(() => undefined);
    });

    expect(othersRefused()).toBe(false);
    error.mockRestore();
  });
});
