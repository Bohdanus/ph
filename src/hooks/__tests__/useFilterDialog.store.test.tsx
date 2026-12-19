import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import * as historyAdapter from '../../contexts/history-adapter.ts';
import { useLayers } from '../../contexts/useLayer.ts';
import { getHistoryItemTitle, useHistory } from '../../contexts/useHistory.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { LOCK_LAYER_ACTION, NEW_LAYER_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import { IDENTITY_CURVES, type CurvesAdjustment } from '../../util/curves-adjust.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import {
  forgetFilterDialogParamsForTests,
  initialFilterDialogParams,
  useFilterDialog,
  type PreviewScheduler,
} from '../useFilterDialog.ts';
import {
  discardFilterGalleryDrafts,
  discardFilterGalleryDraftsBeforeLayerCommand,
  filterGalleryDraftPreviews,
} from '../filter-gallery-draft.ts';
import type { RasterCommandResult } from '../raster-command-refusal.ts';
import type { RegisteredFilterType } from '../../filters/filter-registry.ts';
import {
  FilterGpuUnavailableError,
  getGpuState,
  getWebGL2FilterRunner,
  resetWebGL2FilterRunnerForTests,
} from '../../filters/webgl2-filter-runner.ts';
import type { GpuLifecycleSnapshot } from '../../filters/gpu-runner-lifecycle.ts';
import { runFilterAlgorithm } from '../../filters/gpu-filter-dispatch.ts';
import { getFilterDefinition } from '../../filters/filter-registry.ts';
import { GL, fakeGl, installCanvas, type FakeGl } from '../../__tests__/fixtures/fake-webgl2.ts';

/**
 * PEWORK-245 (FLT-06) and PEWORK-246 (FLT-07) through the real store: a filter dialog's session owns only the preview record
 * it installed, previews the latest values once per frame, records nothing until OK, and is treated
 * by the tool switch, the layer commands, export and autosave as a Filter Gallery draft is.
 *
 * `StoreProvider`, `useLayers` and the history run unmocked; the processors are stubbed (jsdom has
 * no pixels) and record the args they ran with. Each run returns a fresh canvas, so a raster that is
 * one of `produced` is a filter run's output. Previews run when the test flushes the frame.
 */

vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

/** When set, every `getCurrentState()` reports this document id and is otherwise the live store: a second document with the same revision, layer and history. */
const documentOverride = vi.hoisted(() => ({ id: null as string | null }));

vi.mock('../../contexts/StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/StoreContext.tsx')>();
  return {
    ...actual,
    useStore: () => {
      const [store, dispatch] = actual.useStore();
      if (documentOverride.id === null) return [store, dispatch] as ReturnType<typeof actual.useStore>;
      const overridden = {
        ...store,
        getCurrentState: () => ({ ...store.getCurrentState(), documentId: documentOverride.id! }),
      };
      return [overridden, dispatch] as ReturnType<typeof actual.useStore>;
    },
  };
});

/** When set, the dialog's commit waits for it before it starts (a commit in flight, for one test). */
const commitGate = vi.hoisted(() => ({ held: null as Promise<void> | null, fault: null as 'before' | 'after' | null }));
vi.mock('../../contexts/useLayer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/useLayer.ts')>();
  return {
    ...actual,
    useLayers: () => {
      const layers = actual.useLayers();
      const gate = commitGate.held;
      const fault = commitGate.fault;
      if (!gate && !fault) return layers;
      return {
        ...layers,
        updateLayerByTool: async (...args: Parameters<typeof layers.updateLayerByTool>) => {
          if (gate) await gate;
          if (fault === 'before') throw new Error('test failure before publication');
          const result = await layers.updateLayerByTool(...args);
          if (fault === 'after') throw new Error('test failure after publication');
          return result;
        },
      };
    },
  };
});

const SIZE = { width: 64, height: 48 };
const lift: CurvesAdjustment = {
  ...IDENTITY_CURVES,
  rgb: [
    [0, 0],
    [0.5, 0.7],
    [1, 1],
  ],
};
const curves = { toolName: 'curves', curves: lift } as ToolArgs;

/** Previews wait here until `flushFrame`, as they would for the next animation frame. */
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
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
  dialog: ReturnType<typeof useFilterDialog> | null;
};
type Harness = { current: Probe };

/**
 * What a test passes the dialog besides the fixed options: the GPU probe, its texture limit and its
 * lifecycle. jsdom has no GPU; a test that does not say otherwise runs with one (`GPU_PRESENT`), since
 * the filters with a GPU form run on the GPU only (PEWORK-1027).
 */
let dialogOptions: {
  gpuAvailable?: () => boolean;
  gpuMaxSide?: () => number | null;
  gpuState?: () => GpuLifecycleSnapshot;
  liveCandidate?: (type: RegisteredFilterType, width: number, height: number) => boolean;
} = {};
const GPU_PRESENT = { gpuAvailable: () => true, gpuMaxSide: () => 16384 };
const NO_LIVE = () => false;
/** The filter the dialog opens for: Gaussian Blur unless a test names another. */
let dialogType: RegisteredFilterType = 'blur.gaussian';

function Dialog({ probeRef }: { probeRef: { current: Probe } }) {
  const dialog = useFilterDialog({
    type: dialogType,
    onClose,
    schedulePreview: scheduler,
    ...GPU_PRESENT,
    liveCandidate: NO_LIVE,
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
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const history = useHistory();
  useLayoutEffect(() => {
    probeRef.current.history = history;
    probeRef.current.store = store;
    probeRef.current.dispatch = dispatch;
    probeRef.current.layers = layers;
  });
  return open ? <Dialog probeRef={probeRef} /> : null;
}

const produced: OffscreenCanvas[] = [];
const runs: ToolArgs[] = [];
let processorSpies: MockInstance[] = [];

beforeEach(() => {
  commitGate.held = null;
  commitGate.fault = null;
  resetWebGL2FilterRunnerForTests();
  dialogOptions = {};
  dialogType = 'blur.gaussian';
  produced.length = 0;
  runs.length = 0;
  frames = [];
  documentOverride.id = null;
  onClose.mockClear();
  forgetFilterDialogParamsForTests();
  processorSpies = (['filter', 'curves'] as const).map((name) =>
    vi.spyOn(toolProcessors[name], 'imageProcessor').mockImplementation(() => (args) => {
      runs.push(args);
      const canvas = new OffscreenCanvas(SIZE.width, SIZE.height);
      produced.push(canvas);
      return [canvas];
    })
  );
});

afterEach(() => {
  for (const spy of processorSpies) spy.mockRestore();
});

/**
 * A white Background with layer A (black) above it, A active (or the Background), and then the
 * dialog opened, as the menu opens it, on the document that exists by then.
 */
function openDialog(options: { lockA?: boolean; activeBackground?: boolean; layerSize?: typeof SIZE } = {}) {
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
      { color: '#000000', opacity: 1, pos: { x: 0, y: 0, ...(options.layerSize ?? SIZE) } },
      false,
      background
    );
  });
  const a = Object.keys(result.current.store.layers).find((id) => id !== background)!;
  act(() => {
    result.current.layers.setActiveLayer(options.activeBackground ? background : a);
  });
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
  const close = () => act(() => rerender(false));
  return { result, a, background, close, rerender, unmount: view.unmount };
}

/** The open dialog. */
const dialog = (result: Harness) => {
  const current = result.current.dialog;
  if (!current) throw new Error('the dialog is not open');
  return current;
};

const actions = (result: Harness) =>
  result.current.store.history.map((entry) => [entry.actionName, entry.layerId] as const);
const slot = (result: Harness, id: string) => result.current.store.previewLayers.current[id];
const isFiltered = (result: Harness, id: string) => {
  const layer = result.current.store.layers[id]!;
  return produced.includes((layer.tmpCanvas ?? layer.bitmap) as OffscreenCanvas);
};

function flushFrame() {
  const pending = frames;
  frames = [];
  act(() => {
    for (const run of pending) run();
  });
}

async function ok(result: Harness): Promise<RasterCommandResult> {
  const { ok: submit } = dialog(result);
  let returned!: RasterCommandResult;
  await act(async () => {
    returned = await submit();
  });
  return returned;
}

const codeOf = (result: RasterCommandResult) => (result.ok ? null : result.refusal.code);
const radiusOf = (args: ToolArgs | undefined) =>
  (args as { stack?: { filters?: { params?: { radius?: number } }[] } } | undefined)?.stack?.filters?.[0]?.params
    ?.radius;

describe('preview', () => {
  it('previews the opening values on the next frame, through the filter processor, recording nothing', () => {
    const { result, a } = openDialog();
    const history = actions(result);
    expect(slot(result, a), 'nothing runs before the frame').toBeUndefined();

    flushFrame();

    expect(runs).toHaveLength(1);
    expect(slot(result, a)?.toolArgs).toEqual({
      toolName: 'filter',
      stack: {
        version: 2,
        edge: 'clamp',
        filters: [{ id: 'blur.gaussian', type: 'blur.gaussian', algo: 1, enabled: true, params: { radius: 1 } }],
      },
    });
    expect(actions(result), 'a preview is never a history state').toEqual(history);
  });

  it('previews only the latest of a burst of values, once', () => {
    const { result, a } = openDialog();
    flushFrame();
    runs.length = 0;

    act(() => {
      dialog(result).setParam('radius', 2);
      dialog(result).setParam('radius', 3.04);
      dialog(result).setParam('radius', 4.5);
    });
    flushFrame();

    expect(runs.map(radiusOf)).toEqual([4.5]);
    expect(radiusOf(slot(result, a)?.toolArgs)).toBe(4.5);
  });

  it('clamps and snaps what it is given to the schema', () => {
    const { result } = openDialog();
    act(() => dialog(result).setParam('radius', 3.04));
    expect(dialog(result).params).toEqual({ radius: 3 });
    act(() => dialog(result).setParam('radius', 500));
    expect(dialog(result).params).toEqual({ radius: 64 });
  });

  it('drops a pending preview when the dialog is cancelled before its frame', () => {
    const { result, a } = openDialog();
    const history = actions(result);
    act(() => dialog(result).setParam('radius', 6));
    expect(frames, 'a preview is pending').toHaveLength(1);
    act(() => dialog(result).cancel());
    expect(frames, 'closing cancels it').toEqual([]);
    flushFrame();

    expect(runs, 'the stale preview never ran').toEqual([]);
    expect(slot(result, a)).toBeUndefined();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(actions(result)).toEqual(history);
  });

  it('turning Preview off shows the layer’s own pixels; turning it on previews again', () => {
    const { result, a } = openDialog();
    flushFrame();
    expect(isFiltered(result, a) || slot(result, a) !== undefined).toBe(true);

    act(() => dialog(result).setPreview(false));
    flushFrame();
    expect(slot(result, a)).toBeUndefined();
    expect(isFiltered(result, a)).toBe(false);

    act(() => dialog(result).setPreview(true));
    flushFrame();
    expect(slot(result, a)?.toolArgs?.toolName).toBe('filter');
  });

  it('shows identity values as the layer’s own pixels without running the filter', () => {
    const { result, a } = openDialog();
    act(() => dialog(result).setParam('radius', 0.2));
    flushFrame();
    expect(runs).toEqual([]);
    expect(slot(result, a)).toBeUndefined();
  });
});

describe('OK and Cancel', () => {
  it('Cancel removes the preview and records nothing', () => {
    const { result, a } = openDialog();
    const history = actions(result);
    flushFrame();
    expect(slot(result, a)).toBeDefined();

    act(() => dialog(result).cancel());

    expect(slot(result, a)).toBeUndefined();
    expect(isFiltered(result, a)).toBe(false);
    expect(actions(result)).toEqual(history);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('OK records one state on the layer, named for the filter, with the values the dialog holds', async () => {
    const { result, a } = openDialog();
    const history = actions(result);
    act(() => dialog(result).setParam('radius', 2.3));
    flushFrame();

    expect(await ok(result)).toEqual({ ok: true });

    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
    const entry = result.current.store.history.at(-1)!;
    expect(radiusOf(entry.args as ToolArgs)).toBe(2.3);
    expect(getHistoryItemTitle(entry)).toBe('Gaussian Blur');
    expect(slot(result, a), 'the preview is replaced by the commit').toBeUndefined();
    expect(runs.map(radiusOf), 'the preview, then the commit').toEqual([2.3, 2.3]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('OK commits the latest values even when their preview has not run yet', async () => {
    const { result } = openDialog();
    flushFrame();
    act(() => dialog(result).setParam('radius', 9));

    expect(await ok(result)).toEqual({ ok: true });
    expect(radiusOf(result.current.store.history.at(-1)!.args as ToolArgs)).toBe(9);
    flushFrame();
    expect(frames).toEqual([]);
  });

  it('OK with Preview off still commits', async () => {
    const { result, a } = openDialog();
    const history = actions(result);
    act(() => dialog(result).setPreview(false));
    flushFrame();

    expect(await ok(result)).toEqual({ ok: true });
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
  });

  it('OK with identity values records nothing and closes', async () => {
    const { result, a } = openDialog();
    const history = actions(result);
    act(() => dialog(result).setParam('radius', 0.1));
    flushFrame();

    expect(await ok(result)).toEqual({ ok: true });
    expect(actions(result)).toEqual(history);
    expect(slot(result, a)).toBeUndefined();
    expect(runs).toEqual([]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('works on the Background, in place', async () => {
    const { result, background } = openDialog({ activeBackground: true });
    const history = actions(result);
    flushFrame();
    expect(slot(result, background)?.toolArgs?.toolName).toBe('filter');

    expect(await ok(result)).toEqual({ ok: true });
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, background]]);
    expect(result.current.store.layers[background]!.isBedrock).toBe(true);
  });

  it('takes a 24 megapixel layer whole on the GPU path: the preview runs and OK records one state', async () => {
    dialogOptions = { gpuAvailable: () => true };
    const { result, a } = openDialog({ layerSize: { width: 6000, height: 4000 } });
    flushFrame();

    expect(dialog(result).status).toBeNull();
    expect(slot(result, a)).toBeDefined();
    expect(codeOf(await ok(result))).toBeNull();
  });

  it('with the runner’s own probe finding no WebGL2 (jsdom), a 24 megapixel layer is refused, not run on the CPU', async () => {
    // The dialog's own defaults: the runner and its lifecycle, not `GPU_PRESENT`.
    resetWebGL2FilterRunnerForTests();
    dialogOptions = { gpuAvailable: undefined, gpuMaxSide: undefined };
    const { result, a } = openDialog({ layerSize: { width: 6000, height: 4000 } });
    runs.length = 0;
    flushFrame();
    expect(runs).toEqual([]);
    expect(slot(result, a)).toBeUndefined();
    expect(dialog(result).status?.code).toBe('needs-gpu');
    const history = actions(result);
    expect(codeOf(await ok(result))).toBe('needs-gpu');
    expect(actions(result)).toEqual(history);
  });

  it('refuses a 24 megapixel layer inside a selection with the mask limit: no preview, and OK records nothing', async () => {
    const { result, a } = openDialog({ layerSize: { width: 6000, height: 4000 } });
    act(() => {
      result.current.dispatch({
        type: 'SET_SELECTIONS',
        payload: [
          {
            id: 'sel',
            isActive: true,
            pos: { x: 0, y: 0, width: 10, height: 10 },
            points: [
              [
                { x: 0, y: 0 },
                { x: 10, y: 0 },
                { x: 10, y: 10 },
              ],
            ],
          } as never,
        ],
      });
    });
    const history = actions(result);
    flushFrame();

    expect(dialog(result).status?.code).toBe('selection-over-pixel-limit');
    expect(dialog(result).status?.message).toBe(
      'Gaussian Blur inside a selection works on layers up to 16,777,216 pixels. This layer has 24,000,000 pixels. Deselect to apply it to the whole layer.'
    );
    expect(slot(result, a)).toBeUndefined();
    expect(codeOf(await ok(result))).toBe('selection-over-pixel-limit');
    expect(actions(result)).toEqual(history);
  });

  it('refuses a locked layer with its reason: no preview, and OK records nothing', async () => {
    const { result, a } = openDialog({ lockA: true });
    const history = actions(result);
    flushFrame();

    expect(dialog(result).status?.code).toBe('locked');
    expect(dialog(result).status?.message).toBe(
      'Gaussian Blur cannot change a locked layer. Unlock it in the Layers panel first.'
    );
    expect(slot(result, a)).toBeUndefined();
    expect(codeOf(await ok(result))).toBe('locked');
    expect(actions(result)).toEqual(history);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('remembers the values of the last OK per filter, not of a Cancel', async () => {
    expect(initialFilterDialogParams('blur.gaussian')).toEqual({ radius: 1 });
    const first = openDialog();
    act(() => dialog(first.result).setParam('radius', 5));
    expect(await ok(first.result)).toEqual({ ok: true });
    first.unmount();
    expect(initialFilterDialogParams('blur.gaussian')).toEqual({ radius: 5 });

    const second = openDialog();
    expect(dialog(second.result).params).toEqual({ radius: 5 });
    act(() => dialog(second.result).setParam('radius', 7));
    act(() => dialog(second.result).cancel());
    expect(initialFilterDialogParams('blur.gaussian')).toEqual({ radius: 5 });
  });
});

describe('the session owns only the preview it installed', () => {
  it.each(['Cancel, then OK', 'OK, then Cancel'] as const)(
    'a newer preview in the same slot survives the old session’s %s and the unmount; nothing is recorded',
    async (order) => {
      const { result, a, close } = openDialog();
      flushFrame();
      const installed = slot(result, a);
      const history = actions(result);
      const stale = dialog(result);

      // Written through `tempUpdateLayer` exactly as Curves would write it.
      act(() => {
        expect(result.current.layers.tempUpdateLayer({ id: a, toolArgs: curves })).toBe(true);
      });
      const newer = slot(result, a);
      expect(newer).not.toBe(installed);

      let applied!: RasterCommandResult;
      const submit = async () => {
        await act(async () => {
          applied = await stale.ok();
        });
      };
      if (order === 'Cancel, then OK') {
        act(() => stale.cancel());
        await submit();
      } else {
        await submit();
        act(() => stale.cancel());
      }
      close();

      expect(codeOf(applied)).toBe('nothing-to-apply');
      expect(slot(result, a), 'the newer preview is still there').toBe(newer);
      expect(actions(result)).toEqual(history);
      expect(onClose).toHaveBeenCalledTimes(1);
    }
  );

  it('control: while the session owns the slot, the unmount removes its preview', () => {
    const { result, a, close } = openDialog();
    flushFrame();
    expect(slot(result, a)).toBeDefined();
    close();
    expect(slot(result, a)).toBeUndefined();
  });

  // PEWORK-1027: there is no CPU tier any more. The former gate ran the CPU reference up to 65,536
  // pixels; a 1 x 1 and a 64 x 48 layer (3,072 pixels, which it took) are refused alike.
  it.each([
    { width: 1, height: 1 },
    { width: 64, height: 48 },
  ])(
    'without a GPU a $width x $height raster is refused with its reason: nothing runs, OK records nothing',
    async (layerSize) => {
      dialogOptions = { gpuAvailable: () => false };
      const { result, a } = openDialog({ layerSize });
      runs.length = 0;
      flushFrame();
      expect(runs).toEqual([]);
      expect(slot(result, a)).toBeUndefined();
      expect(dialog(result).status?.code).toBe('needs-gpu');
      expect(dialog(result).status?.message).toBe(
        'Gaussian Blur needs the GPU (WebGL2), and it is not available in this browser. This filter does not run without a GPU. Nothing was changed.'
      );
      const history = actions(result);
      expect(codeOf(await ok(result))).toBe('needs-gpu');
      expect(runs).toEqual([]);
      expect(actions(result)).toEqual(history);
      expect(onClose).not.toHaveBeenCalled();
    }
  );

  it('a GPU blocked after repeated losses is refused with that reason', () => {
    dialogOptions = {
      gpuAvailable: () => false,
      gpuState: () => ({ ...getGpuState(), state: 'blocked', reason: 'context-lost' }),
    };
    const { result } = openDialog();
    flushFrame();
    expect(dialog(result).status).toEqual({
      code: 'needs-gpu',
      message:
        'Gaussian Blur needs the GPU, and the GPU was lost too often. Reload the page to use it again. Nothing was changed.',
    });
  });

  // PEWORK-325 (review of PEWORK-245): WebGL2 is available, but the layer has a side over the GPU's texture limit, so
  // the runner would hand it to the CPU reference on the main thread. It is refused like a missing WebGL2.
  it('with WebGL2 a raster with a side over the GPU texture limit is refused: nothing runs, OK records nothing', async () => {
    dialogOptions = { gpuAvailable: () => true, gpuMaxSide: () => 50 };
    const { result, a } = openDialog({ layerSize: { width: 64, height: 48 } });
    runs.length = 0;
    flushFrame();
    expect(runs).toEqual([]);
    expect(slot(result, a)).toBeUndefined();
    expect(dialog(result).status?.code).toBe('needs-gpu');
    const history = actions(result);
    expect(codeOf(await ok(result))).toBe('needs-gpu');
    expect(actions(result)).toEqual(history);
  });

  it('with WebGL2 a raster whose sides fit the GPU texture limit still previews', () => {
    dialogOptions = { gpuAvailable: () => true, gpuMaxSide: () => 64 };
    const { result, a } = openDialog({ layerSize: { width: 64, height: 48 } });
    flushFrame();
    expect(slot(result, a)).toBeDefined();
    expect(dialog(result).status).toBeNull();
  });

  it('losing WebGL2 while the dialog is open refuses the next preview and removes the stale one', () => {
    let gpu = true;
    dialogOptions = { gpuAvailable: () => gpu };
    const { result, a } = openDialog();
    flushFrame();
    expect(slot(result, a)).toBeDefined();
    gpu = false;
    act(() => dialog(result).setParam('radius', 6));
    flushFrame();
    expect(slot(result, a)).toBeUndefined();
    expect(dialog(result).status?.code).toBe('needs-gpu');
    gpu = true;
    act(() => dialog(result).setParam('radius', 7));
    flushFrame();
    expect(slot(result, a)).toBeDefined();
    expect(dialog(result).status).toBeNull();
  });

  it('another layer becoming active ends the session: its preview goes, nothing is recorded', () => {
    const { result, a, background } = openDialog();
    flushFrame();
    const history = actions(result);
    act(() => result.current.layers.setActiveLayer(background));
    expect(slot(result, a)).toBeUndefined();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(actions(result)).toEqual(history);
  });
});

/**
 * Review of PEWORK-1027, finding 1 and 7: the dialog against the REAL lifecycle and runner, on a fake
 * WebGL2 context (`fake-webgl2.ts`); the processor stub runs Gaussian Blur through the real dispatcher.
 * A GPU state change from outside asks for one preview; a failure the dialog's own run causes, or a
 * failure count alone, asks for none, so a failing preview never asks for itself again.
 */
describe('the real GPU lifecycle', () => {
  const gaussianAlgorithm = getFilterDefinition('blur.gaussian').algorithms[1]!;
  let now = 0;
  let canvases: ReturnType<typeof installCanvas> = [];
  let gl: FakeGl;

  /** The processor stub, running the filter on the real runner as the processor would. */
  const runOnGpu = () =>
    processorSpies[0]!.mockImplementation(() => (args: ToolArgs) => {
      runs.push(args);
      runFilterAlgorithm(
        gaussianAlgorithm,
        { width: 2, height: 2, data: new Uint8ClampedArray(16) },
        { radius: 1 },
        'clamp'
      );
      const canvas = new OffscreenCanvas(SIZE.width, SIZE.height);
      produced.push(canvas);
      return [canvas];
    });

  beforeEach(() => {
    now = 0;
    gl = fakeGl({ maxTextureSize: 16384 });
    const RealCanvas = globalThis.OffscreenCanvas;
    canvases = installCanvas(() => gl);
    // Only the runner's canvas is the fake; the store and the stub keep jsdom's.
    const FakeCanvas = globalThis.OffscreenCanvas;
    vi.stubGlobal(
      'OffscreenCanvas',
      new Proxy(RealCanvas, {
        construct: (target, argsList: [number, number]) =>
          argsList[0] === 1 && argsList[1] === 1
            ? new (FakeCanvas as unknown as new () => object)()
            : new (target as unknown as new (w: number, h: number) => object)(...argsList),
      })
    );
    resetWebGL2FilterRunnerForTests({ now: () => now });
    dialogOptions = { gpuAvailable: undefined, gpuMaxSide: undefined };
    runOnGpu();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetWebGL2FilterRunnerForTests();
  });

  it('the first open creates the context inside its own preview, and that is one preview, not two', () => {
    const { result, a } = openDialog();
    expect(getGpuState().state).toBe('unknown');
    flushFrame();
    expect(getGpuState().state).toBe('available');
    expect(runs).toHaveLength(1);
    expect(frames, 'the creation it caused asked for nothing').toEqual([]);
    expect(slot(result, a)).toBeDefined();
    expect(dialog(result).status).toBeNull();
  });

  it('a preview that runs out of GPU memory is refused once, and does not ask for itself again', () => {
    gl.options.readPixelsError = GL.OUT_OF_MEMORY;
    const { result, a } = openDialog();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    flushFrame();
    expect(runs).toHaveLength(1);
    expect(getGpuState()).toMatchObject({ state: 'available', runFailures: 1, lastRunFailure: 'out-of-memory' });
    expect(frames, 'the failure count changed, nothing else: no new preview').toEqual([]);
    expect(slot(result, a)).toBeUndefined();
    expect(dialog(result).status?.message).toBe(
      'Gaussian Blur needs more GPU memory than is free for a layer this size. Try a smaller layer or close other tabs. Nothing was changed.'
    );
    flushFrame();
    expect(runs).toHaveLength(1);
    // One run per change of value, however often it fails.
    act(() => dialog(result).setParam('radius', 6));
    flushFrame();
    flushFrame();
    expect(runs).toHaveLength(2);
    expect(frames).toEqual([]);
    errors.mockRestore();
  });

  it('a refused OK previews once more, and that failing preview does not loop', async () => {
    gl.options.readPixelsError = GL.OUT_OF_MEMORY;
    const { result } = openDialog();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    flushFrame();
    expect(runs).toHaveLength(1);
    const refused = await ok(result);
    expect(refused.ok ? null : refused.refusal.message).toContain('needs more GPU memory');
    expect(runs).toHaveLength(2);
    flushFrame();
    flushFrame();
    expect(runs).toHaveLength(3);
    expect(frames).toEqual([]);
    errors.mockRestore();
  });

  it('lost and then restored from outside: one preview for each change, and the restored GPU previews', () => {
    const { result, a } = openDialog();
    flushFrame();
    expect(runs).toHaveLength(1);

    gl.options.lost = true;
    act(() => void canvases[0]!.fire('webglcontextlost'));
    expect(getGpuState().state).toBe('lost');
    expect(frames).toHaveLength(1);
    flushFrame();
    // Within the backoff there is no new context: refused with the loss, nothing run.
    expect(runs).toHaveLength(1);
    expect(slot(result, a)).toBeUndefined();
    expect(dialog(result).status?.message).toBe(
      'Gaussian Blur needs the GPU, and the GPU was lost. Try again when it is back. Nothing was changed.'
    );
    expect(frames).toEqual([]);

    gl.options.lost = false;
    act(() => void canvases[0]!.fire('webglcontextrestored'));
    expect(getGpuState().state).toBe('restoring');
    expect(frames).toHaveLength(1);
    flushFrame();
    // The rebuild inside the preview made it `available`: its own news, so no further preview.
    expect(getGpuState().state).toBe('available');
    expect(runs).toHaveLength(2);
    expect(frames).toEqual([]);
    expect(slot(result, a)).toBeDefined();
    expect(dialog(result).status).toBeNull();
  });

  it('a change of reason alone, from outside, asks for one preview', () => {
    const { result } = openDialog();
    flushFrame();
    gl.options.lost = true;
    act(() => void canvases[0]!.fire('webglcontextlost'));
    flushFrame();
    expect(getGpuState()).toMatchObject({ state: 'lost', reason: 'context-lost' });
    expect(frames).toEqual([]);
    // Another caller's attempt, after the backoff, builds nothing on a context with no vertex array.
    gl = fakeGl({ maxTextureSize: 16384, vertexArray: false });
    now += 2_000;
    act(() => void getWebGL2FilterRunner());
    expect(getGpuState()).toMatchObject({ state: 'lost', reason: 'gl-error' });
    expect(frames).toHaveLength(1);
    expect(dialog(result).status?.code).toBe('needs-gpu');
  });

  it('a failure count alone, from another run, asks for no preview', () => {
    const { result } = openDialog();
    flushFrame();
    gl.options.readPixelsError = GL.OUT_OF_MEMORY;
    expect(() =>
      runFilterAlgorithm(
        gaussianAlgorithm,
        { width: 2, height: 2, data: new Uint8ClampedArray(16) },
        { radius: 1 },
        'clamp'
      )
    ).toThrow(FilterGpuUnavailableError);
    expect(getGpuState().runFailures).toBe(1);
    expect(frames).toEqual([]);
    expect(dialog(result).status).toBeNull();
  });

  it('an OK refused for another reason is not blamed on a GPU failure of another run during its await', async () => {
    const { result } = openDialog();
    flushFrame();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    processorSpies[0]!.mockImplementation(() => () => {
      // While the commit awaits, some other run fails on the GPU.
      queueMicrotask(() => {
        gl.options.readPixelsError = GL.OUT_OF_MEMORY;
        try {
          runFilterAlgorithm(
            gaussianAlgorithm,
            { width: 2, height: 2, data: new Uint8ClampedArray(16) },
            { radius: 1 },
            'clamp'
          );
        } catch {
          // Its own failure.
        }
      });
      throw new Error('this commit fails for a reason of its own');
    });
    const refused = await ok(result);
    errors.mockRestore();
    expect(getGpuState().runFailures).toBe(1);
    expect(refused.ok ? null : refused.refusal.code).toBe('commit-refused');
  });

  it('a preview asked for while the commit is in flight does nothing', async () => {
    let release!: () => void;
    // Set before the dialog renders, so the callbacks it holds are the gated ones.
    commitGate.held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { result, a } = openDialog();
    flushFrame();
    const before = runs.length;
    let settled!: Promise<RasterCommandResult>;
    // OK starts and its commit waits at the gate; meanwhile a value changes and its frame comes due.
    act(() => {
      settled = dialog(result).ok();
    });
    act(() => dialog(result).setParam('radius', 9));
    flushFrame();
    expect(runs.length - before, 'no preview ran mid-commit').toBe(0);
    expect(slot(result, a), 'no temp preview was installed mid-commit').toBeUndefined();
    release();
    await act(async () => {
      await settled;
    });
    expect(runs.length - before, 'then the commit ran the filter once').toBe(1);
    commitGate.held = null;
  });
});

describe('another document with the same revision, layer and history', () => {
  it('ends the session once, leaves the other document’s slot alone and records nothing; returning to the first document does not revive it', async () => {
    const { result, a, rerender } = openDialog();
    flushFrame();
    const installed = slot(result, a);
    expect(installed).toBeDefined();
    const history = actions(result);
    const stale = dialog(result);
    const openDocumentId = result.current.store.getCurrentState().documentId;

    // Document B: only the id differs; the revisions, the layer, its base object and the history position are A's.
    const before = result.current.store.getCurrentState();
    documentOverride.id = `${openDocumentId}-b`;
    act(() => rerender(true));
    const after = result.current.store.getCurrentState();
    expect(after.documentId).not.toBe(before.documentId);
    expect(after.documentRevision).toBe(before.documentRevision);
    expect(after.layers[a]).toBe(before.layers[a]);
    expect(after.historyIndex).toBe(before.historyIndex);
    expect(onClose).toHaveBeenCalledTimes(1);
    // Releasing is by ownership: the session does not own a slot in another document, so it removes nothing there.
    expect(slot(result, a), 'the dialog does not touch the other document’s slot').toBe(installed);
    expect(actions(result)).toEqual(history);

    documentOverride.id = null;
    act(() => rerender(true));
    expect(onClose, 'back on the first document: still closed, not closed again').toHaveBeenCalledTimes(1);
    expect(slot(result, a)).toBe(installed);
    let returned!: RasterCommandResult;
    await act(async () => {
      returned = await stale.ok();
    });
    expect(codeOf(returned)).toBe('nothing-to-apply');
    expect(actions(result)).toEqual(history);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('the dialog’s preview is a filter draft to the rest of the app', () => {
  it('the tool switch’s discard ends the session and removes its preview', () => {
    const { result, a } = openDialog();
    flushFrame();
    const history = actions(result);
    act(() => discardFilterGalleryDrafts());
    expect(slot(result, a)).toBeUndefined();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(actions(result)).toEqual(history);
  });

  it('a layer command discards it first: only the command is recorded', () => {
    const { result, a, background } = openDialog();
    flushFrame();
    const history = actions(result);
    act(() => {
      discardFilterGalleryDraftsBeforeLayerCommand();
      result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 0, pos: { x: 0, y: 0, ...SIZE } }, false, a);
    });
    expect(slot(result, a)).toBeUndefined();
    expect(isFiltered(result, a)).toBe(false);
    expect(actions(result)).toEqual([...history, [NEW_LAYER_ACTION, expect.any(String)]]);
    expect(onClose).toHaveBeenCalledTimes(1);
    void background;
  });

  // PEWORK-261: the case above calls the discard by hand; this one places a bitmap through the real createLayerFromBitmap
  // and pins the behaviour: nothing of the preview is recorded and the session ends. It is a behavioural pin, NOT proof of
  // the discard call in createLayerFromBitmap: with that call removed this test still passes, because PEWORK-262's skip of
  // draft previews in commitDirtyTool and the stale-draft cleanup produce the same result. The call there is defensive.
  it('placing a bitmap as a layer records nothing of the draft preview and ends its session', async () => {
    const { result, a } = openDialog();
    flushFrame();
    const history = actions(result);
    expect(slot(result, a)).toBeDefined();
    const bitmap = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
    try {
      await act(async () => {
        await result.current.layers.createLayerFromBitmap({
          bitmap,
          name: 'Placed.png',
          pos: { x: 0, y: 0, width: 12, height: 8 },
        });
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(slot(result, a)).toBeUndefined();
    expect(isFiltered(result, a)).toBe(false);
    expect(actions(result).length).toBe(history.length + 1);
    expect(actions(result).some(([kind]) => kind === TOOL_ACTION)).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('the export flush leaves it out and keeps it previewing; OK then commits it once', async () => {
    const { result, a } = openDialog();
    flushFrame();
    const installed = slot(result, a);
    const history = actions(result);
    expect([...filterGalleryDraftPreviews()]).toEqual([installed]);

    let returned!: ReturnType<Harness['current']['layers']['commitDirtyTool']>;
    act(() => {
      returned = result.current.layers.commitDirtyTool();
    });

    const exported = returned?.[a];
    expect(produced.includes((exported?.tmpCanvas ?? exported?.bitmap) as OffscreenCanvas)).toBe(false);
    expect(actions(result), 'export records nothing').toEqual(history);
    expect(slot(result, a)).toBe(installed);
    expect(await ok(result)).toEqual({ ok: true });
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
  });

  it('the autosave snapshot leaves it out and keeps it previewing', () => {
    const { result, a } = openDialog();
    flushFrame();
    const installed = slot(result, a);
    const history = actions(result);

    let snapshot!: ReturnType<Harness['current']['layers']['getLayersForAutosave']>;
    act(() => {
      snapshot = result.current.layers.getLayersForAutosave();
    });

    const saved = snapshot?.[a];
    expect(produced.includes((saved?.tmpCanvas ?? saved?.bitmap) as OffscreenCanvas)).toBe(false);
    expect(slot(result, a)).toBe(installed);
    expect(actions(result)).toEqual(history);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('Unsharp Mask and High Pass through the same session', () => {
  /** The stored params of the one filter in a run's or a state's args. */
  const paramsOf = (args: ToolArgs | undefined) =>
    (args as { stack?: { filters?: { params?: Record<string, number> }[] } } | undefined)?.stack?.filters?.[0]?.params;

  describe('Unsharp Mask', () => {
    beforeEach(() => {
      dialogType = 'sharpen.unsharp-mask';
    });

    it('opens on Amount 100, Radius 1 and Threshold 0 and previews them as one version 2 entry', () => {
      const { result, a } = openDialog();
      expect(dialog(result).params).toEqual({ amount: 100, radius: 1, threshold: 0 });
      flushFrame();
      expect(slot(result, a)?.toolArgs).toEqual({
        toolName: 'filter',
        stack: {
          version: 2,
          edge: 'clamp',
          filters: [
            {
              id: 'sharpen.unsharp-mask',
              type: 'sharpen.unsharp-mask',
              algo: 1,
              enabled: true,
              params: { amount: 100, radius: 1, threshold: 0 },
            },
          ],
        },
      });
    });

    it('clamps and snaps each value to its own schema: whole percents and levels, tenths of a pixel', () => {
      const { result } = openDialog();
      act(() => {
        dialog(result).setParam('amount', 600);
        dialog(result).setParam('threshold', 300);
        dialog(result).setParam('radius', 3.04);
      });
      expect(dialog(result).params).toEqual({ amount: 500, radius: 3, threshold: 255 });
      act(() => {
        dialog(result).setParam('amount', 12.7);
        dialog(result).setParam('threshold', -4);
        dialog(result).setParam('radius', 0);
      });
      expect(dialog(result).params).toEqual({ amount: 13, radius: 0.1, threshold: 0 });
      act(() => dialog(result).setParam('amount', 0));
      expect(dialog(result).params.amount).toBe(1);
    });

    it('previews again when only the Threshold or only the Amount changes', () => {
      const { result } = openDialog();
      flushFrame();
      runs.length = 0;
      act(() => dialog(result).setParam('threshold', 7));
      flushFrame();
      act(() => dialog(result).setParam('amount', 250));
      flushFrame();
      expect(runs.map(paramsOf)).toEqual([
        { amount: 100, radius: 1, threshold: 7 },
        { amount: 250, radius: 1, threshold: 7 },
      ]);
    });

    it('OK records one state named Unsharp Mask with all three values, and remembers them for the session', async () => {
      const { result, a } = openDialog();
      const history = actions(result);
      act(() => {
        dialog(result).setParam('amount', 250);
        dialog(result).setParam('radius', 2.5);
        dialog(result).setParam('threshold', 4);
      });
      flushFrame();

      expect(await ok(result)).toEqual({ ok: true });

      expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
      const entry = result.current.store.history.at(-1)!;
      expect(paramsOf(entry.args as ToolArgs)).toEqual({ amount: 250, radius: 2.5, threshold: 4 });
      expect(getHistoryItemTitle(entry)).toBe('Unsharp Mask');
      expect(initialFilterDialogParams('sharpen.unsharp-mask')).toEqual({ amount: 250, radius: 2.5, threshold: 4 });
      expect(initialFilterDialogParams('blur.gaussian'), 'another filter’s values are its own').toEqual({ radius: 1 });
      expect(initialFilterDialogParams('other.high-pass')).toEqual({ radius: 1 });
    });

    it.each([0.1, 0.2])(
      'at Radius %s the Gaussian is the identity: nothing previews and OK records nothing',
      async (radius) => {
        const { result, a } = openDialog();
        const history = actions(result);
        act(() => {
          dialog(result).setParam('amount', 500);
          dialog(result).setParam('radius', radius);
        });
        flushFrame();
        expect(runs).toEqual([]);
        expect(slot(result, a)).toBeUndefined();

        expect(await ok(result)).toEqual({ ok: true });
        expect(actions(result)).toEqual(history);
        expect(runs).toEqual([]);
        expect(onClose).toHaveBeenCalledTimes(1);
      }
    );

    it('is refused without a GPU, in its own name', async () => {
      dialogOptions = { gpuAvailable: () => false };
      const { result, a } = openDialog();
      runs.length = 0;
      flushFrame();
      expect(runs).toEqual([]);
      expect(slot(result, a)).toBeUndefined();
      expect(dialog(result).status).toMatchObject({ code: 'needs-gpu' });
      expect(dialog(result).status?.message).toContain('Unsharp Mask needs the GPU (WebGL2)');
      const history = actions(result);
      expect(codeOf(await ok(result))).toBe('needs-gpu');
      expect(actions(result)).toEqual(history);
    });
  });

  describe('High Pass', () => {
    beforeEach(() => {
      dialogType = 'other.high-pass';
    });

    it('opens on Radius 1 and previews it as one version 2 entry', () => {
      const { result, a } = openDialog();
      expect(dialog(result).params).toEqual({ radius: 1 });
      flushFrame();
      expect(slot(result, a)?.toolArgs).toEqual({
        toolName: 'filter',
        stack: {
          version: 2,
          edge: 'clamp',
          filters: [{ id: 'other.high-pass', type: 'other.high-pass', algo: 1, enabled: true, params: { radius: 1 } }],
        },
      });
    });

    it.each([0.1, 0.2])(
      'at Radius %s it still previews and commits: its result is 128 grey, never the layer’s own',
      async (radius) => {
        const { result, a } = openDialog();
        const history = actions(result);
        act(() => dialog(result).setParam('radius', radius));
        flushFrame();
        expect(runs.map(paramsOf)).toEqual([{ radius }]);
        expect(slot(result, a)?.toolArgs?.toolName).toBe('filter');

        expect(await ok(result)).toEqual({ ok: true });
        expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
        const entry = result.current.store.history.at(-1)!;
        expect(paramsOf(entry.args as ToolArgs)).toEqual({ radius });
        expect(getHistoryItemTitle(entry)).toBe('High Pass');
      }
    );

    it('is refused without a GPU, in its own name', async () => {
      dialogOptions = { gpuAvailable: () => false };
      const { result } = openDialog();
      runs.length = 0;
      flushFrame();
      expect(runs).toEqual([]);
      expect(dialog(result).status?.message).toContain('High Pass needs the GPU (WebGL2)');
      const history = actions(result);
      expect(codeOf(await ok(result))).toBe('needs-gpu');
      expect(actions(result)).toEqual(history);
    });
  });
});

/**
 * PEWORK-1039 (DF-4, DF-5): Reduce Color Fringing through the same session. Its four integer controls, its identity
 * (both amounts 0: nothing previews or records), one history state named for it, and the needs-GPU refusal at any
 * layer size, with the document and the history untouched.
 */
describe('Reduce Color Fringing through the same session', () => {
  const DEFAULTS = { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 };
  const paramsOf = (args: ToolArgs | undefined) =>
    (args as { stack?: { filters?: { params?: Record<string, number> }[] } } | undefined)?.stack?.filters?.[0]?.params;

  beforeEach(() => {
    dialogType = 'other.fringe-reduction';
  });

  it('opens on the contract defaults and previews them as one version 2 entry, algo 1', () => {
    const { result, a } = openDialog();
    expect(dialog(result).params).toEqual(DEFAULTS);
    expect(initialFilterDialogParams('other.fringe-reduction')).toEqual(DEFAULTS);
    flushFrame();
    expect(slot(result, a)?.toolArgs).toEqual({
      toolName: 'filter',
      stack: {
        version: 2,
        edge: 'clamp',
        filters: [
          { id: 'other.fringe-reduction', type: 'other.fringe-reduction', algo: 1, enabled: true, params: DEFAULTS },
        ],
      },
    });
  });

  it('clamps each control to its own range and to whole numbers', () => {
    const { result } = openDialog();
    act(() => {
      dialog(result).setParam('purpleAmount', 140);
      dialog(result).setParam('greenAmount', -3);
      dialog(result).setParam('fringeWidth', 4);
      dialog(result).setParam('reach', 9);
    });
    expect(dialog(result).params).toEqual({ purpleAmount: 100, greenAmount: 0, fringeWidth: 3, reach: 8 });
    act(() => {
      dialog(result).setParam('purpleAmount', 12.5);
      dialog(result).setParam('fringeWidth', 1.4);
      dialog(result).setParam('reach', 0);
    });
    expect(dialog(result).params).toEqual({ purpleAmount: 13, greenAmount: 0, fringeWidth: 1, reach: 1 });
  });

  it('previews again on a change of any one control, with the latest values', () => {
    const { result } = openDialog();
    flushFrame();
    runs.length = 0;
    act(() => dialog(result).setParam('reach', 6));
    flushFrame();
    act(() => dialog(result).setParam('greenAmount', 30));
    flushFrame();
    expect(runs.map(paramsOf)).toEqual([
      { ...DEFAULTS, reach: 6 },
      { ...DEFAULTS, reach: 6, greenAmount: 30 },
    ]);
  });

  it('OK records one state named Reduce Color Fringing with all four values, and remembers them', async () => {
    const { result, a } = openDialog();
    const history = actions(result);
    act(() => {
      dialog(result).setParam('purpleAmount', 70);
      dialog(result).setParam('fringeWidth', 2);
    });
    flushFrame();
    expect(await ok(result)).toEqual({ ok: true });
    expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
    const entry = result.current.store.history.at(-1)!;
    expect(paramsOf(entry.args as ToolArgs)).toEqual({ ...DEFAULTS, purpleAmount: 70, fringeWidth: 2 });
    expect(getHistoryItemTitle(entry)).toBe('Reduce Color Fringing');
    expect(slot(result, a), 'the preview is replaced by the commit').toBeUndefined();
    expect(runs.map(paramsOf), 'the preview, then the commit').toHaveLength(2);
    expect(initialFilterDialogParams('other.fringe-reduction')).toEqual({
      ...DEFAULTS,
      purpleAmount: 70,
      fringeWidth: 2,
    });
  });

  it('Cancel removes its preview and records nothing', () => {
    const { result, a } = openDialog();
    const history = actions(result);
    flushFrame();
    expect(slot(result, a)).toBeDefined();
    act(() => dialog(result).cancel());
    expect(slot(result, a)).toBeUndefined();
    expect(isFiltered(result, a)).toBe(false);
    expect(actions(result)).toEqual(history);
  });

  it('both amounts 0 is the identity: nothing previews, and OK records nothing', async () => {
    const { result, a } = openDialog();
    const history = actions(result);
    act(() => {
      dialog(result).setParam('purpleAmount', 0);
      dialog(result).setParam('greenAmount', 0);
      dialog(result).setParam('reach', 8);
    });
    flushFrame();
    expect(runs).toEqual([]);
    expect(slot(result, a)).toBeUndefined();
    expect(await ok(result)).toEqual({ ok: true });
    expect(actions(result)).toEqual(history);
    expect(runs).toEqual([]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([[{ purpleAmount: 50, greenAmount: 0 }], [{ purpleAmount: 0, greenAmount: 1 }]])(
    'one amount alone (%o) is not the identity: it previews and commits',
    async (amounts) => {
      const { result, a } = openDialog();
      const history = actions(result);
      act(() => {
        dialog(result).setParam('purpleAmount', amounts.purpleAmount);
        dialog(result).setParam('greenAmount', amounts.greenAmount);
      });
      flushFrame();
      expect(runs.map(paramsOf)).toEqual([{ ...DEFAULTS, ...amounts }]);
      expect(await ok(result)).toEqual({ ok: true });
      expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
    }
  );

  it.each([
    ['a 1 x 1 layer', { width: 1, height: 1 }],
    ['a 64 x 48 layer', { width: 64, height: 48 }],
    ['a 4000 x 3000 layer', { width: 4000, height: 3000 }],
  ])('without a GPU it is refused at any size (%s): nothing runs, OK records nothing', async (_label, layerSize) => {
    dialogOptions = { gpuAvailable: () => false };
    const { result, a } = openDialog({ layerSize });
    runs.length = 0;
    flushFrame();
    expect(runs).toEqual([]);
    expect(slot(result, a)).toBeUndefined();
    expect(dialog(result).status).toEqual({
      code: 'needs-gpu',
      message:
        'Reduce Color Fringing needs the GPU (WebGL2), and it is not available in this browser. This filter does not run without a GPU. Nothing was changed.',
    });
    const history = actions(result);
    expect(codeOf(await ok(result))).toBe('needs-gpu');
    expect(actions(result)).toEqual(history);
    expect(slot(result, a)).toBeUndefined();
    expect(isFiltered(result, a)).toBe(false);
    expect(runs).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    [
      'lost',
      { state: 'lost', reason: 'context-lost' },
      'Reduce Color Fringing needs the GPU, and the GPU was lost. Try again when it is back. Nothing was changed.',
    ],
    [
      'blocked',
      { state: 'blocked', reason: 'context-lost' },
      'Reduce Color Fringing needs the GPU, and the GPU was lost too often. Reload the page to use it again. Nothing was changed.',
    ],
  ] as const)('with the GPU %s it is refused with that sentence', (_label, gpu, message) => {
    dialogOptions = { gpuAvailable: () => false, gpuState: () => ({ ...getGpuState(), ...gpu }) };
    const { result } = openDialog();
    flushFrame();
    expect(runs).toEqual([]);
    expect(dialog(result).status).toEqual({ code: 'needs-gpu', message });
  });
});

describe('automatic filter sessions', () => {
  it('keeps other field changes suspended until the final invalid draft is corrected', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      dialogOptions = { liveCandidate: () => true };
      const { result, a, unmount } = openDialog();
      const before = result.current.store.history.length;
      act(() => dialog(result).setParam('radius', 3));
      flushFrame();
      expect(slot(result, a)).toBeTruthy();
      act(() => {
        dialog(result).setDraftValidity('radius', false);
        dialog(result).setDraftValidity('other', false);
        dialog(result).setParam('radius', 5);
      });
      flushFrame();
      expect(slot(result, a)).toBeUndefined();
      expect((await ok(result)).ok).toBe(false);
      expect(onClose).not.toHaveBeenCalled();
      act(() => dialog(result).setDraftValidity('radius', true));
      flushFrame();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(result.current.store.history).toHaveLength(before);
      act(() => dialog(result).setDraftValidity('other', true));
      flushFrame();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(result.current.store.history).toHaveLength(before + 1);
      expect(radiusOf(result.current.store.history.at(-1)!.args as ToolArgs)).toBe(5);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])('restores an opening preview after invalid input (live=%s)', async (live) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      dialogOptions = { liveCandidate: () => live };
      const { result, a, unmount } = openDialog();
      const before = result.current.store.history.length;
      flushFrame();
      expect(slot(result, a)).toBeTruthy();
      act(() => dialog(result).setDraftValidity('radius', false));
      expect(slot(result, a)).toBeUndefined();
      act(() => dialog(result).setDraftValidity('radius', true));
      flushFrame();
      expect(slot(result, a)).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(result.current.store.history).toHaveLength(before);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('suspends pending settlement while any numeric draft is invalid and resumes after correction', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      dialogOptions = { liveCandidate: () => true };
      const { result, unmount } = openDialog();
      const before = result.current.store.history.length;
      act(() => dialog(result).setParam('radius', 3));
      flushFrame();
      act(() => {
        dialog(result).setDraftValidity('radius', false);
        dialog(result).setDraftValidity('amount', false);
      });
      flushFrame();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(result.current.store.history).toHaveLength(before);
      act(() => dialog(result).setDraftValidity('radius', true));
      flushFrame();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(result.current.store.history).toHaveLength(before);
      act(() => dialog(result).setDraftValidity('amount', true));
      flushFrame();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(result.current.store.history).toHaveLength(before + 1);
      expect(radiusOf(result.current.store.history.at(-1)!.args as ToolArgs)).toBe(3);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not flush a pending value on close while a numeric draft is invalid', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      dialogOptions = { liveCandidate: () => true };
      const { result, unmount } = openDialog();
      const before = result.current.store.history.length;
      act(() => dialog(result).setParam('radius', 3));
      flushFrame();
      act(() => dialog(result).setDraftValidity('radius', false));
      await act(async () => {
        dialog(result).cancel();
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(result.current.store.history).toHaveLength(before);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles without OK and replaces its own tail after a second adjustment', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      dialogOptions = { liveCandidate: () => true };
      const { result, a, unmount } = openDialog();
      const before = result.current.store.history.length;
      act(() => dialog(result).setParam('radius', 3));
      flushFrame();
      expect(result.current.store.history).toHaveLength(before);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      const first = result.current.store.history.at(-1)!;
      expect(first.layerId).toBe(a);
      expect(radiusOf(first.args as ToolArgs)).toBe(3);
      expect(result.current.store.history).toHaveLength(before + 1);
      const firstInput = processorSpies[0]!.mock.calls.at(-1)![0] as { bitmap: unknown };
      act(() => dialog(result).setParam('radius', 5));
      flushFrame();
      const secondInput = processorSpies[0]!.mock.calls.at(-1)![0] as { bitmap: unknown };
      expect(secondInput.bitmap).not.toBe(firstInput.bitmap);
      const convert = vi.spyOn(historyAdapter, 'convertLegacyHistorySafely');
      convert.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      const second = result.current.store.history.at(-1)!;
      expect(second.id).toBe(first.id);
      expect(radiusOf(second.args as ToolArgs)).toBe(5);
      expect(result.current.store.durableStatus).toBe('current');
      expect(convert).not.toHaveBeenCalled();
      expect(result.current.store.durableDocument?.history.at(-1)?.id).toBe(first.id);
      convert.mockRestore();
      expect(result.current.store.history).toHaveLength(before + 1);
      act(() => dialog(result).setParam('radius', 7));
      flushFrame();
      const thirdInput = processorSpies[0]!.mock.calls.at(-1)![0] as { bitmap: unknown };
      expect(thirdInput.bitmap).toBe(secondInput.bitmap);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(radiusOf(result.current.store.history.at(-1)!.args as ToolArgs)).toBe(7);
      expect(result.current.store.history).toHaveLength(before + 1);
      expect(await ok(result)).toEqual({ ok: true });
      expect(result.current.store.history).toHaveLength(before + 1);
      await act(async () => {
        await result.current.history.undo();
      });
      expect(result.current.store.historyIndex).toBe(before - 1);
      await act(async () => {
        await result.current.history.redo();
      });
      expect(result.current.store.historyIndex).toBe(before);
      expect(radiusOf(result.current.store.history[before]!.args as ToolArgs)).toBe(7);
      expect(radiusOf(runs.at(-1))).toBe(7);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes the latest pending value on Done and does not apply an opening default', async () => {
    dialogOptions = { liveCandidate: () => true };
    const { result, unmount } = openDialog();
    const before = result.current.store.history.length;
    flushFrame();
    expect(await ok(result)).toEqual({ ok: true });
    expect(result.current.store.history).toHaveLength(before);
    unmount();
    const opened = openDialog();
    act(() => dialog(opened.result).setParam('radius', 8));
    expect(await ok(opened.result)).toEqual({ ok: true });
    expect(radiusOf(opened.result.current.store.history.at(-1)!.args as ToolArgs)).toBe(8);
    opened.unmount();
  });

  it('does not publish a scheduled result after an unrelated layer edit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      dialogOptions = { liveCandidate: () => true };
      const { result, a, unmount } = openDialog();
      act(() => dialog(result).setParam('radius', 3));
      flushFrame();
      act(() => result.current.layers.updateLayer(a, { locked: true }, LOCK_LAYER_ACTION));
      const after = result.current.store.history.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(result.current.store.history).toHaveLength(after);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('automatic session boundaries', () => {
  it('restores the original baseline when a settled filter returns to identity', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      dialogOptions = { liveCandidate: () => true };
      const { result, unmount } = openDialog();
      const before = result.current.store.history.length;
      act(() => dialog(result).setParam('radius', 3));
      flushFrame();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      const first = result.current.store.history.at(-1)!;
      act(() => dialog(result).setParam('radius', 0.1));
      flushFrame();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      const reset = result.current.store.history.at(-1)!;
      expect(reset.id).toBe(first.id);
      expect(radiusOf(reset.args as ToolArgs)).toBe(0.1);
      expect(result.current.store.history).toHaveLength(before + 1);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps explicit Apply available when the settled interaction exceeds the budget', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      dialogOptions = { liveCandidate: () => true };
      const { result, unmount } = openDialog();
      const before = result.current.store.history.length;
      act(() => dialog(result).setParam('radius', 3));
      flushFrame();
      expect(dialog(result).live).toBe(true);
      clock.mockReturnValue(1200);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(dialog(result).live).toBe(false);
      expect(result.current.store.history).toHaveLength(before);
      expect(await ok(result)).toEqual({ ok: true });
      expect(radiusOf(result.current.store.history.at(-1)!.args as ToolArgs)).toBe(3);
      unmount();
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('automatic publication failures', () => {
  it('reconciles an error after publication without appending a duplicate', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      dialogOptions = { liveCandidate: () => true };
      const { result, unmount } = openDialog();
      const before = result.current.store.history.length;
      commitGate.fault = 'after';
      act(() => dialog(result).setParam('radius', 3));
      flushFrame();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      const entry = result.current.store.history.at(-1)!;
      expect(result.current.store.history).toHaveLength(before + 1);
      expect(radiusOf(entry.args as ToolArgs)).toBe(3);
      commitGate.fault = null;
      act(() => dialog(result).setParam('radius', 5));
      flushFrame();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(result.current.store.history.at(-1)?.id).toBe(entry.id);
      expect(radiusOf(result.current.store.history.at(-1)?.args as ToolArgs)).toBe(5);
      expect(result.current.store.history).toHaveLength(before + 1);
      unmount();
    } finally {
      error.mockRestore();
      vi.useRealTimers();
    }
  });

  it('offers explicit Apply after a failed Done and allows a safe retry', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      dialogOptions = { liveCandidate: () => true };
      const { result, unmount } = openDialog();
      const before = result.current.store.history.length;
      commitGate.fault = 'before';
      act(() => dialog(result).setParam('radius', 3));
      flushFrame();
      expect(codeOf(await ok(result))).toBe('commit-refused');
      expect(dialog(result).live).toBe(false);
      expect(result.current.store.history).toHaveLength(before);
      commitGate.fault = null;
      // Refresh the callback after the injected failure is removed.
      act(() => dialog(result).setParam('radius', 4));
      expect(await ok(result)).toEqual({ ok: true });
      expect(result.current.store.history).toHaveLength(before + 1);
      unmount();
    } finally {
      error.mockRestore();
    }
  });
});
