import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useHistory } from '../../contexts/useHistory.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { TOOL_ACTION } from '../../util/constants.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import { forgetFilterDialogParamsForTests, useFilterDialog, type PreviewScheduler } from '../useFilterDialog.ts';
import type { RasterCommandResult } from '../raster-command-refusal.ts';
import type { FilterRaster, RegisteredFilterType } from '../../filters/filter-registry.ts';
import { gateFilterDialogRun, setFilterBudgetProfile } from '../../filters/filter-admission.ts';
import { planFilterPeak } from '../../filters/filter-memory-plan.ts';
import { filterBudgetDigest } from '../../filters/filter-budget-profile.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { installFilterBudgetProfile } from '../../filters/filter-budget-startup.ts';
import { requireGpuForRaster } from '../../filters/gpu-filter-dispatch.ts';
import { resetWebGL2FilterRunnerForTests } from '../../filters/webgl2-filter-runner.ts';
import { FINGERPRINT, RECEIPT, profileFor } from '../../filters/__tests__/filter-budget-fixtures.ts';

/**
 * PEWORK-1033 (FLT-WIRE1) through the real store: a filter dialog asks the admission gate before a preview
 * (purpose 'preview') and before OK commits (purpose 'commit'), passing the texture limit as `null` when it is
 * unknown, never 0, and leaving the replay freeze guard off. A refusal runs nothing, stages nothing, records
 * nothing, replaces the previous status and asks for no other preview. Undo and redo are never refused.
 *
 * The budgets come from a profile installed through the one injection point (`installFilterBudgetProfile`),
 * qualified from the test fixtures; with none installed the budgets are inactive. The processor is stubbed
 * (jsdom has no pixels) and records the args it ran with.
 */

const gate = vi.hoisted(() => ({ spy: null as MockInstance | null }));
vi.mock('../../filters/filter-admission.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/filter-admission.ts')>();
  const spy = vi.fn(actual.gateFilterDialogRun);
  gate.spy = spy as unknown as MockInstance;
  return { ...actual, gateFilterDialogRun: spy };
});

const staging = vi.hoisted(() => ({ spy: null as MockInstance | null, described: null as MockInstance | null }));
vi.mock('../../contexts/presentation-evaluator.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/presentation-evaluator.ts')>();
  const spy = vi.fn(actual.stageProcessorInput);
  const described = vi.fn(actual.describeProcessorStaging);
  staging.spy = spy as unknown as MockInstance;
  staging.described = described as unknown as MockInstance;
  return { ...actual, stageProcessorInput: spy, describeProcessorStaging: described };
});

vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const SIZE = { width: 64, height: 48 };
const N = SIZE.width * SIZE.height;

let frames: (() => void)[] = [];
const scheduler: PreviewScheduler = (run) => {
  frames.push(run);
  return () => {
    frames = frames.filter((pending) => pending !== run);
  };
};

const onClose = vi.fn();
const readRaster = vi.fn((_layer: unknown): FilterRaster => ({ ...SIZE, data: new Uint8ClampedArray(N * 4) }));

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
  dialog: ReturnType<typeof useFilterDialog> | null;
};
type Harness = { current: Probe };

let gpuMaxSide: () => number | null = () => 16384;
let dialogType: RegisteredFilterType = 'adjustment.invert';

function Dialog({ probeRef }: { probeRef: { current: Probe } }) {
  const dialog = useFilterDialog({
    type: dialogType,
    onClose,
    schedulePreview: scheduler,
    gpuAvailable: () => true,
    gpuMaxSide: () => gpuMaxSide(),
    readRaster: readRaster as never,
    slicedRun: { yieldToEventLoop: () => Promise.resolve(), now: () => 0, sliceBudgetMs: 1000 },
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
    probeRef.current.store = store;
    probeRef.current.dispatch = dispatch;
    probeRef.current.layers = layers;
    probeRef.current.history = history;
  });
  return open ? <Dialog probeRef={probeRef} /> : null;
}

const runs: ToolArgs[] = [];
/** When set, the stub processor fails the way the GPU-only processor does with no GPU (a typed refusal). */
let failOnGpu = false;
let processorSpy: MockInstance;

beforeEach(() => {
  resetWebGL2FilterRunnerForTests();
  setFilterBudgetProfile(null);
  gpuMaxSide = () => 16384;
  dialogType = 'adjustment.invert';
  failOnGpu = false;
  runs.length = 0;
  frames = [];
  onClose.mockClear();
  readRaster.mockClear();
  gate.spy!.mockClear();
  staging.spy!.mockClear();
  staging.described!.mockClear();
  forgetFilterDialogParamsForTests();
  processorSpy = vi.spyOn(toolProcessors.filter, 'imageProcessor').mockImplementation(() => (args) => {
    // jsdom has no WebGL2: this throws the typed `no-webgl2` refusal, as the real processor's precheck does.
    if (failOnGpu) requireGpuForRaster(SIZE.width, SIZE.height);
    runs.push(args);
    return [new OffscreenCanvas(SIZE.width, SIZE.height)];
  });
});

afterEach(() => {
  processorSpy.mockRestore();
  setFilterBudgetProfile(null);
});

function openDialog() {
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
  act(() =>
    view.rerender(
      <StoreProvider>
        <Shell open probeRef={probeRef} />
      </StoreProvider>
    )
  );
  return { result, a };
}

const dialog = (result: Harness) => {
  const current = result.current.dialog;
  if (!current) throw new Error('the dialog is not open');
  return current;
};
const slot = (result: Harness, id: string) => result.current.store.previewLayers.current[id];
const actions = (result: Harness) => result.current.store.history.map((entry) => [entry.actionName, entry.layerId]);
const codeOf = (result: RasterCommandResult) => (result.ok ? null : result.refusal.code);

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

/** Installs a profile qualified from the fixtures, with `limits` overriding theirs, through the one injection point. */
function install(limits: Record<string, number>) {
  const base = profileFor([RECEIPT]);
  const profile = { ...base, limits: { ...base.limits, ...limits } };
  const installed = installFilterBudgetProfile({
    profile,
    expectedDigest: filterBudgetDigest(profile),
    receipts: [RECEIPT],
    observedFingerprint: FINGERPRINT,
  });
  if (!installed.installed) throw new Error(`${installed.kind}: ${installed.detail}`);
}

type GateCall = Record<string, unknown>;
const gateCalls = (): GateCall[] => gate.spy!.mock.calls.map((call) => call[0] as GateCall);

// Hand-computed plan of Invert (v2) on 64 x 48, no selection, from the plan's tables (brief "The plan"):
// GPU source 4N + target 4N + pack 4N = 12N; CPU processor 12N (canvas, ImageData, staging) + readback 4N = 16N.
const INVERT_GPU = 12 * N; // 36,864
const INVERT_CPU = 16 * N; // 49,152
// The reference fixture's model: processorFixedMs 4.3 + MP x processorBaseMsPerMp 4.5; Invert adds 0 ms/MP.
const INVERT_MS = 4.3 + (N / 1e6) * 4.5; // 4.313824

describe('the oracle figures match the planner (so the boundaries below are where the plan says)', () => {
  it('Invert 64 x 48 plans 12N GPU bytes and 16N CPU bytes', () => {
    const plan = planFilterPeak({
      type: 'adjustment.invert',
      params: {},
      ...SIZE,
      hasSelection: false,
      stackLength: 1,
    });
    expect(plan).toMatchObject({ ok: true, gpuBytes: INVERT_GPU, cpuBytes: INVERT_CPU });
  });
});

describe('where the dialog asks the gate', () => {
  it('a preview asks as a preview and OK as a commit, with the texture limit, and no freeze guard', async () => {
    const { result } = openDialog();
    flushFrame();
    expect(gateCalls()).toEqual([
      {
        type: 'adjustment.invert',
        params: {},
        ...SIZE,
        hasSelection: false,
        purpose: 'preview',
        gpuState: 'available',
        maxTextureSize: 16384,
      },
    ]);
    gate.spy!.mockClear();
    expect(await ok(result)).toEqual({ ok: true });
    expect(gateCalls().map((call) => call.purpose)).toEqual(['commit']);
    expect(gateCalls()[0]).not.toHaveProperty('freezeGuard');
    expect(gateCalls()[0]).not.toHaveProperty('hasCheckpoint');
  });

  it('an unknown texture limit is passed as null, never 0, and the preview runs', () => {
    gpuMaxSide = () => null;
    const { result, a } = openDialog();
    flushFrame();
    expect(gateCalls()[0]).toMatchObject({ maxTextureSize: null });
    expect(slot(result, a)).toBeDefined();
    expect(dialog(result).status).toBeNull();
  });

  it('identity values close OK without asking the gate as a commit', async () => {
    dialogType = 'blur.gaussian';
    install({ maxLiveSide: 1 });
    const { result } = openDialog();
    act(() => dialog(result).setParam('radius', 0));
    gate.spy!.mockClear();
    expect(await ok(result)).toEqual({ ok: true });
    expect(gateCalls()).toEqual([]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a texture limit the runner reports as garbage (NaN) reads as the preview or commit failing, and runs nothing', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    gpuMaxSide = () => Number.NaN;
    const { result, a } = openDialog();
    flushFrame();
    expect(dialog(result).status?.code).toBe('preview-failed');
    expect(slot(result, a)).toBeUndefined();
    const history = actions(result);
    expect(codeOf(await ok(result))).toBe('commit-refused');
    expect(runs).toEqual([]);
    expect(actions(result)).toEqual(history);
    logged.mockRestore();
  });
});

describe('no profile: the budgets are inactive', () => {
  it('previews and commits whatever the GPU can take', async () => {
    const { result, a } = openDialog();
    flushFrame();
    expect(slot(result, a)).toBeDefined();
    expect(await ok(result)).toEqual({ ok: true });
    expect(result.current.store.history.at(-1)).toMatchObject({ actionName: TOOL_ACTION, layerId: a });
  });
});

/**
 * A limit equal to the need admits; one less refuses. The preview and OK are asked separately: a refused
 * preview runs nothing and leaves no preview; a refused OK records nothing and keeps the dialog open.
 */
describe.each([
  { limit: 'maxGpuBytesPerRun', need: INVERT_GPU, code: 'over-memory-budget' },
  { limit: 'maxCpuBytesPerRun', need: INVERT_CPU, code: 'over-memory-budget' },
  { limit: 'maxLiveSide', need: SIZE.width, code: 'over-memory-budget' },
  { limit: 'maxRunMs', need: INVERT_MS, code: 'over-time-budget' },
])('$limit at the budget boundary, through the dialog', ({ limit, need, code }) => {
  const below = limit === 'maxRunMs' ? need - 0.001 : need - 1;
  const above = limit === 'maxRunMs' ? need + 0.001 : need + 1;

  it(`budget - 1 refuses the preview and OK with ${code}: nothing runs, nothing is recorded`, async () => {
    install({ [limit]: below });
    const { result, a } = openDialog();
    flushFrame();
    expect(runs).toEqual([]);
    expect(slot(result, a)).toBeUndefined();
    expect(dialog(result).status?.code).toBe(code);
    expect(dialog(result).status?.message).toMatch(/estimate/);
    expect(dialog(result).status?.message).toMatch(/estimate[^]*Nothing was changed\.$/);
    expect(frames, 'a refusal asks for no other preview').toEqual([]);
    const history = actions(result);
    const refused = await ok(result);
    expect(codeOf(refused)).toBe(code);
    expect(runs).toEqual([]);
    expect(actions(result)).toEqual(history);
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    ['budget', need],
    ['budget + 1', above],
  ])('%s admits: the preview runs and OK commits one state', async (_name, value) => {
    install({ [limit]: value });
    const { result, a } = openDialog();
    flushFrame();
    expect(runs).toHaveLength(1);
    expect(slot(result, a)).toBeDefined();
    expect(dialog(result).status).toBeNull();
    const length = result.current.store.history.length;
    expect(await ok(result)).toEqual({ ok: true });
    expect(result.current.store.history).toHaveLength(length + 1);
  });
});

describe('OK asks again, as a commit', () => {
  it('a profile installed after the preview refuses OK: nothing is recorded, the reason is shown', async () => {
    const { result } = openDialog();
    flushFrame();
    expect(runs).toHaveLength(1);
    install({ maxGpuBytesPerRun: INVERT_GPU - 1 });
    const history = actions(result);
    const refused = await ok(result);
    expect(refused).toMatchObject({ ok: false, refusal: { code: 'over-memory-budget' } });
    expect(dialog(result).status).toEqual((refused as { refusal: unknown }).refusal);
    expect(runs, 'the commit never ran the processor').toHaveLength(1);
    expect(actions(result)).toEqual(history);
    expect(gateCalls().at(-1)).toMatchObject({ purpose: 'commit' });
  });
});

describe('review fixes', () => {
  it('OK refused for values whose preview was still pending previews them, so the older preview goes', async () => {
    dialogType = 'blur.gaussian';
    const { result, a } = openDialog();
    flushFrame();
    expect(slot(result, a), 'radius 1 previewed').toBeDefined();
    act(() => dialog(result).setParam('radius', 5));
    install({ maxLiveSide: SIZE.width - 1 });
    const history = actions(result);
    expect(codeOf(await ok(result))).toBe('over-memory-budget');
    expect(actions(result)).toEqual(history);
    expect(frames, 'the refused values are previewed on the next frame').toHaveLength(1);
    flushFrame();
    expect(slot(result, a), 'no preview of the older values under the refusal').toBeUndefined();
    expect(dialog(result).status?.code).toBe('over-memory-budget');
    expect(frames, 'and nothing loops').toEqual([]);
  });

  it('identity values preview the layer without asking admission: no budget refusal for a run that runs nothing', () => {
    dialogType = 'blur.gaussian';
    install({ maxLiveSide: 1 });
    const { result, a } = openDialog();
    flushFrame();
    expect(dialog(result).status?.code, 'radius 1 runs, and is refused').toBe('over-memory-budget');
    act(() => dialog(result).setParam('radius', 0));
    gate.spy!.mockClear();
    flushFrame();
    expect(gateCalls()).toEqual([]);
    expect(dialog(result).status).toBeNull();
    expect(slot(result, a)).toBeUndefined();
    expect(runs).toEqual([]);
  });
});

describe('a sliced filter (Surface Blur) is admitted on its CPU plan', () => {
  it('a budget below its plan shows the reason before OK, and OK refuses before the layer is read', async () => {
    dialogType = 'blur.surface';
    install({ maxCpuBytesPerRun: 1 });
    const { result } = openDialog();
    flushFrame();
    expect(dialog(result).status?.code).toBe('over-memory-budget');
    const history = actions(result);
    expect(codeOf(await ok(result))).toBe('over-memory-budget');
    expect(readRaster, 'nothing was read or allocated for the run').not.toHaveBeenCalled();
    expect(runs).toEqual([]);
    expect(actions(result)).toEqual(history);
    expect(gateCalls().map((call) => call.gpuState)).not.toContain('available');
  });

  it('with no profile it runs', async () => {
    dialogType = 'blur.surface';
    const { result } = openDialog();
    flushFrame();
    expect(dialog(result).status).toBeNull();
    expect(await ok(result)).toEqual({ ok: true });
    expect(readRaster).toHaveBeenCalledTimes(1);
  });
});

describe('the status follows the latest answer, and nothing loops', () => {
  it('a GPU failure, then a budget refusal, then an admitted preview: each replaces the one before', () => {
    dialogType = 'blur.gaussian';
    failOnGpu = true;
    const { result, a } = openDialog();
    flushFrame();
    expect(dialog(result).status?.code).toBe('needs-gpu');
    expect(frames, "the GPU failure the dialog's own preview caused asks for nothing").toEqual([]);

    failOnGpu = false;
    // The GPU is back: the lifecycle forgets the loss the failing run caused, as the injected availability already does.
    resetWebGL2FilterRunnerForTests();
    install({ maxLiveSide: SIZE.width - 1 });
    act(() => dialog(result).setParam('radius', 3));
    flushFrame();
    expect(dialog(result).status?.code).toBe('over-memory-budget');
    expect(slot(result, a)).toBeUndefined();
    expect(frames).toEqual([]);
    const asked = gateCalls().length;
    flushFrame();
    expect(gateCalls(), 'a refused preview does not ask again by itself').toHaveLength(asked);

    installFilterBudgetProfile(null);
    act(() => dialog(result).setParam('radius', 4));
    flushFrame();
    expect(dialog(result).status).toBeNull();
    expect(slot(result, a)).toBeDefined();
    expect(frames).toEqual([]);
  });

  it('a refused preview removes the preview the dialog showed before', () => {
    dialogType = 'blur.gaussian';
    const { result, a } = openDialog();
    flushFrame();
    expect(slot(result, a)).toBeDefined();
    install({ maxGpuBytesPerRun: 1 });
    act(() => dialog(result).setParam('radius', 5));
    flushFrame();
    expect(slot(result, a), 'no preview of values the dialog can no longer run').toBeUndefined();
    expect(dialog(result).status?.code).toBe('over-memory-budget');
  });
});

describe('replay is never refused', () => {
  it('undo and redo of a committed filter step run under a profile that refuses every live run', async () => {
    const { result, a } = openDialog();
    flushFrame();
    expect(await ok(result)).toEqual({ ok: true });
    const index = result.current.store.historyIndex;
    expect(result.current.store.history.at(-1)).toMatchObject({ actionName: TOOL_ACTION, layerId: a });

    install({ maxGpuBytesPerRun: 1, maxCpuBytesPerRun: 1, maxLiveSide: 1, maxRunMs: 0.001, maxStackMs: 0.001 });
    expect(
      gateFilterDialogRun({
        type: 'adjustment.invert',
        params: {},
        ...SIZE,
        hasSelection: false,
        purpose: 'commit',
        gpuState: 'available',
        maxTextureSize: 16384,
      }),
      'the same run, live, is refused now (control)'
    ).toMatchObject({ ok: false, code: 'over-memory-budget' });
    gate.spy!.mockClear();
    const ran = runs.length;

    await act(async () => {
      await result.current.history.undo();
    });
    expect(result.current.store.historyIndex).toBe(index - 1);
    await act(async () => {
      await result.current.history.redo();
    });
    expect(result.current.store.historyIndex).toBe(index);
    expect(runs.length, 'redo replayed the step through the processor').toBeGreaterThan(ran);
    expect(gateCalls(), 'replay never asks the gate').toEqual([]);
  });
});

const SELECTION = {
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
};
const select = (result: Harness) =>
  act(() => {
    result.current.dispatch({ type: 'SET_SELECTIONS', payload: [SELECTION as never] });
  });

// With a selection the planner adds the mask and building it: Invert 64 x 48 needs 67,584 CPU bytes instead of 49,152, so a budget
// equal to the no-selection need admits the run without a selection and refuses it with one. A gate that is never
// told about the selection under-estimates every selected run.
describe('the selection is part of what the dialog asks the gate (PEWORK-1033 review)', () => {
  const plan = (hasSelection: boolean) =>
    planFilterPeak({ type: 'adjustment.invert', params: {}, ...SIZE, hasSelection, stackLength: 1 });

  it('a run inside a selection is planned and admitted WITH its mask, as a preview and as OK', async () => {
    const plain = plan(false);
    const masked = plan(true);
    if (!plain.ok || !masked.ok) throw new Error('the planner refused the oracle run');
    expect([plain.cpuBytes, masked.cpuBytes]).toEqual([49_152, 67_584]);

    install({ maxCpuBytesPerRun: plain.cpuBytes });
    const { result, a } = openDialog();
    flushFrame();
    expect(dialog(result).status, 'no selection: the budget is exactly met').toBeNull();
    expect(slot(result, a)).toBeDefined();
    expect(gateCalls().at(-1)).toMatchObject({ hasSelection: false, purpose: 'preview' });

    select(result);
    gate.spy!.mockClear();
    act(() => dialog(result).setPreview(false));
    act(() => dialog(result).setPreview(true));
    flushFrame();
    expect(gateCalls().at(-1)).toMatchObject({ hasSelection: true, purpose: 'preview' });
    expect(dialog(result).status?.code).toBe('over-memory-budget');
    expect(slot(result, a), 'no preview of a run the budget refuses').toBeUndefined();

    const history = actions(result);
    expect(codeOf(await ok(result))).toBe('over-memory-budget');
    expect(gateCalls().at(-1)).toMatchObject({ hasSelection: true, purpose: 'commit' });
    expect(actions(result)).toEqual(history);
  });

  // PEWORK-2114: a packed mask is decoded whole, however much of it lies off the layer.
  it('a raster selection is admitted with its mask dimensions, and their decoded bytes count', async () => {
    const side = 256;
    const packed = encodeRasterSelectionMask(new Uint8Array(side * side).fill(1), side, side, {
      x: 0,
      y: 0,
      width: side,
      height: side,
    })!;
    const masked = plan(true);
    if (!masked.ok) throw new Error('the planner refused the oracle run');
    install({ maxCpuBytesPerRun: masked.cpuBytes });
    const { result, a } = openDialog();
    flushFrame();
    act(() => {
      result.current.dispatch({ type: 'SET_SELECTIONS', payload: [{ ...SELECTION, rasterMask: packed } as never] });
    });
    gate.spy!.mockClear();
    act(() => dialog(result).setPreview(false));
    act(() => dialog(result).setPreview(true));
    flushFrame();
    expect(gateCalls().at(-1)).toMatchObject({ rasterMask: { width: side, height: side }, purpose: 'preview' });
    expect(dialog(result).status?.code).toBe('over-memory-budget');
    expect(slot(result, a)).toBeUndefined();

    gate.spy!.mockClear();
    expect(codeOf(await ok(result))).toBe('over-memory-budget');
    expect(gateCalls().at(-1)).toMatchObject({ rasterMask: { width: side, height: side }, purpose: 'commit' });
  });

  it('a refused preview stages nothing: the selection is not staged for a run the gate has turned down', () => {
    install({ maxLiveSide: SIZE.width - 1 });
    const { result } = openDialog();
    select(result);
    flushFrame();
    expect(dialog(result).status?.code).toBe('over-memory-budget');
    expect(gateCalls().at(-1)).toMatchObject({ hasSelection: true });
    expect(staging.described, 'the gate answered before the layer was measured').not.toHaveBeenCalled();
    expect(staging.spy, 'and nothing was staged').not.toHaveBeenCalled();
    expect(runs).toEqual([]);
  });

  it('an admitted preview inside a selection does stage it, once (control for the test above)', () => {
    const { result } = openDialog();
    select(result);
    flushFrame();
    expect(dialog(result).status).toBeNull();
    expect(staging.described).toHaveBeenCalledTimes(1);
    expect(staging.spy, 'the hook stages no raster of its own').not.toHaveBeenCalled();
    expect(runs).toHaveLength(1);
  });
});

describe('a sliced filter asks as a preview before OK and as a commit at OK (PEWORK-1033 review)', () => {
  it('Surface Blur: the reason shown before OK is a preview ask, OK asks again as a commit', async () => {
    dialogType = 'blur.surface';
    install({ maxCpuBytesPerRun: 1 });
    const { result } = openDialog();
    flushFrame();
    expect(gateCalls().map((call) => call.purpose)).toEqual(['preview']);
    expect(dialog(result).status?.code).toBe('over-memory-budget');
    gate.spy!.mockClear();
    expect(codeOf(await ok(result))).toBe('over-memory-budget');
    expect(gateCalls().map((call) => call.purpose)).toEqual(['commit']);
  });
});

describe('valid input is unchanged by admission (regression, PEWORK-1033 review)', () => {
  it.each([
    ['no profile installed', false],
    ['a qualified profile that fits', true],
  ] as const)(
    'Gaussian blur on a small layer under %s: previews, then OK records exactly one history row',
    async (_name, withProfile) => {
      dialogType = 'blur.gaussian';
      if (withProfile) install({});
      const { result, a } = openDialog();
      flushFrame();
      expect(dialog(result).status).toBeNull();
      expect(slot(result, a)).toBeDefined();
      expect(runs).toHaveLength(1);

      const history = actions(result);
      expect(await ok(result)).toEqual({ ok: true });
      expect(actions(result)).toEqual([...history, [TOOL_ACTION, a]]);
      expect(result.current.store.history.at(-1)?.args).toMatchObject({ toolName: 'filter' });
      expect(slot(result, a), 'OK leaves no preview behind').toBeUndefined();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(dialog(result).status).toBeNull();
      if (withProfile) expect(gateCalls().map((call) => call.purpose)).toContain('commit');
    }
  );
});
